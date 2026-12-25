import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdtemp, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Real git and real files under the OS temp directory. runExec is the real
// implementation behind a spy so single calls can be answered with the
// outcomes real git does not give on demand (a timeout).
vi.mock("./exec.js", async () => {
  const actual = await vi.importActual<typeof import("./exec.js")>("./exec.js");
  return { ...actual, runExec: vi.fn(actual.runExec) };
});
// readlink is real except where a test makes it fail after the open of the
// compose file has reported a symlink. lstat is real except where a test
// needs the check to look at a path that is not what it finds on disk.
vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  return { ...actual, readlink: vi.fn(actual.readlink), lstat: vi.fn(actual.lstat) };
});

import { runExec } from "./exec.js";
import { checkComposeDrift, COMPOSE_DRIFT_CHECK_NAME } from "./compose-drift.js";
import { runPreflightChecks } from "./preflight.js";
import type { RelayConfig } from "../config/relay.js";

const { runExec: realRunExec } = await vi.importActual<typeof import("./exec.js")>("./exec.js");
const mockRunExec = vi.mocked(runExec);
const mockReadlink = vi.mocked(readlink);
const mockLstat = vi.mocked(lstat);
const { readlink: realReadlink, lstat: realLstat } =
  await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

const REAL_GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "relay-test",
  GIT_AUTHOR_EMAIL: "relay-test@example.invalid",
  GIT_COMMITTER_NAME: "relay-test",
  GIT_COMMITTER_EMAIL: "relay-test@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20_000,
    killSignal: "SIGKILL",
  }).trim();
}

function commitAll(repo: string, message: string): string {
  git(repo, "add", "-A");
  git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

const COMMITTED = "services:\n  app:\n    image: committed:1\n";
const PLANTED = "services:\n  app:\n    image: planted:666\n    privileged: true\n";
const TIMEOUT_MS = 30_000;

const baseConfig: RelayConfig = {
  name: "app",
  health: "/health",
  compose_file: "docker-compose.yml",
  pre_update: [],
  post_update: [],
  rollback: true,
};

let root: string;
let repo: string;

beforeEach(async () => {
  mockRunExec.mockReset();
  mockRunExec.mockImplementation(realRunExec);
  mockReadlink.mockReset();
  mockReadlink.mockImplementation(realReadlink);
  mockLstat.mockReset();
  mockLstat.mockImplementation(realLstat);
  root = await mkdtemp(resolve(tmpdir(), "agent-relay-compose-drift-"));
  repo = resolve(root, "apps", "app");
  await mkdir(repo, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "symbolic-ref", "HEAD", "refs/heads/main");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// The check as the deploy battery runs it: alone, post-pull, with or without
// force. `passed` is what decides whether the build runs.
async function gate(force: boolean, config: RelayConfig = baseConfig, dir: string = repo) {
  const report = await runPreflightChecks({
    appDir: dir,
    config,
    phase: "post-pull",
    only: [COMPOSE_DRIFT_CHECK_NAME],
    force,
  });
  expect(report.checks).toHaveLength(1);
  return { passed: report.passed, check: report.checks[0]! };
}

// git's GIT_TEST_ASSUME_DIFFERENT_OWNER only shows the refusal when no
// safe.directory entry allows the path; CI runners set safe.directory = *
// in their global config, so the global and system config are hidden here.
// runExec does not pass that variable on, so a `git` script first on PATH sets
// it and runs the real git.
async function asAnotherOwner<T>(fn: () => Promise<T>): Promise<T> {
  const bin = join(root, "another-owner-bin");
  await mkdir(bin, { recursive: true });
  const script = `#!/bin/sh\nGIT_TEST_ASSUME_DIFFERENT_OWNER=1 exec '${REAL_GIT}' "$@"\n`;
  await writeFile(join(bin, "git"), script, { mode: 0o755 });
  const keys = ["PATH", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"] as const;
  const previous = keys.map((key) => process.env[key]);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  try {
    return await fn();
  } finally {
    keys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
  }
}

describe("compose_drift against a real checkout", { timeout: TIMEOUT_MS }, () => {
  for (const force of [false, true]) {
    describe(`force: ${force}`, () => {
      it("equal: tracked and unchanged passes", async () => {
        await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
        const sha = commitAll(repo, "add compose");
        const { passed, check } = await gate(force);
        expect(passed).toBe(true);
        expect(check).toEqual({
          name: "compose_drift",
          passed: true,
          message: `docker-compose.yml matches commit ${sha.slice(0, 12)}`,
          critical: true,
        });
      });

      it("drifted: tracked and changed in the working tree is refused, critical, and force does not override it", async () => {
        await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
        commitAll(repo, "add compose");
        await writeFile(join(repo, "docker-compose.yml"), PLANTED);
        const { passed, check } = await gate(force);
        expect(passed).toBe(false);
        expect(check.passed).toBe(false);
        expect(check.critical).toBe(true);
        expect(check.message).toContain("differs from commit");
        expect(check.message).toContain("--force does not override");
        // The content of either side is never quoted.
        expect(check.message).not.toContain("planted");
        expect(check.message).not.toContain("committed:1");
      });

      it("untracked: warns and does not block", async () => {
        await writeFile(join(repo, "README"), "x\n");
        const sha = commitAll(repo, "no compose");
        await writeFile(join(repo, "docker-compose.yml"), PLANTED);
        const { passed, check } = await gate(force);
        expect(passed).toBe(true);
        expect(check.passed).toBe(true);
        expect(check.message).toBe(
          `WARNING: docker-compose.yml is not tracked at commit ${sha.slice(0, 12)}, so it is not compared ` +
            `with the commit and docker reads it as it is on disk`,
        );
      });

      it("git error: a directory that is not a repository is refused, critical", async () => {
        const plain = resolve(root, "apps", "plain");
        await mkdir(plain);
        await writeFile(join(plain, "docker-compose.yml"), COMMITTED);
        const { passed, check } = await gate(force, baseConfig, plain);
        expect(passed).toBe(false);
        expect(check.critical).toBe(true);
        expect(check.message).toContain("not-a-repository");
      });
    });
  }

  it("git error: dubious ownership is named and refused", async () => {
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    commitAll(repo, "add compose");
    await asAnotherOwner(async () => {
      const { passed, check } = await gate(true);
      expect(passed).toBe(false);
      expect(check.message).toContain("dubious-ownership");
    });
  });

  it("git error: a checkout without a commit is refused as no-head", async () => {
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("no-head");
  });

  it("git error: a git killed by its timeout is refused", async () => {
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    commitAll(repo, "add compose");
    mockRunExec.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1, killReason: "timeout" });
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("timeout");
  });

  it("git error: a git killed by its timeout while reading the committed file is refused", async () => {
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    commitAll(repo, "add compose");
    mockRunExec.mockImplementationOnce(realRunExec);
    mockRunExec.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1, killReason: "timeout" });
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("timeout");
  });

  it("compares the compose file the config names, in a subdirectory", async () => {
    await mkdir(join(repo, "deploy"));
    await writeFile(join(repo, "deploy", "prod.yml"), COMMITTED);
    commitAll(repo, "add compose");
    const config = { ...baseConfig, compose_file: "deploy/prod.yml" };
    expect((await gate(false, config)).passed).toBe(true);
    await writeFile(join(repo, "deploy", "prod.yml"), PLANTED);
    expect((await gate(true, config)).passed).toBe(false);
  });

  it("a compose file that was tracked and is now missing from the working tree is refused", async () => {
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    commitAll(repo, "add compose");
    await rm(join(repo, "docker-compose.yml"));
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("is missing from the working tree");
    expect(check.message).not.toContain("If git shows no change");
  });

  it("a tracked file replaced by a directory is refused", async () => {
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    commitAll(repo, "add compose");
    await rm(join(repo, "docker-compose.yml"));
    await mkdir(join(repo, "docker-compose.yml"));
    expect((await gate(true)).passed).toBe(false);
  });

  it("a tracked file replaced by a symlink to a different file is refused", async () => {
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    commitAll(repo, "add compose");
    const target = resolve(root, "apps", "elsewhere.yml");
    await writeFile(target, COMMITTED);
    await rm(join(repo, "docker-compose.yml"));
    await symlink(target, join(repo, "docker-compose.yml"));
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("is a symlink in the working tree but a file at commit");
  });

  it("a committed symlink whose target matches passes and names the target it was compared as", async () => {
    await writeFile(join(repo, "real.yml"), COMMITTED);
    await symlink("real.yml", join(repo, "docker-compose.yml"));
    const sha = commitAll(repo, "add compose link");
    const { passed, check } = await gate(false);
    expect(passed).toBe(true);
    expect(check.message).toBe(
      `docker-compose.yml (through a committed symlink, compared as real.yml) matches commit ${sha.slice(0, 12)}`,
    );
  });

  it("a compose file outside the app checkout warns and is not compared", async () => {
    await writeFile(join(repo, "README"), "x\n");
    commitAll(repo, "readme");
    const sibling = resolve(root, "apps", "other");
    await mkdir(sibling);
    await writeFile(join(sibling, "docker-compose.yml"), PLANTED);
    const { passed, check } = await gate(false, { ...baseConfig, compose_file: "../other/docker-compose.yml" });
    expect(passed).toBe(true);
    expect(check.message).toContain("is outside the app checkout");
  });

  it("a committed compose file over 1 MiB is refused without reading the working tree", async () => {
    await writeFile(join(repo, "docker-compose.yml"), "#".repeat(1024 * 1024 + 1));
    commitAll(repo, "add big compose");
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("the committed file is larger than 1 MiB");
  });

  it("a tracked file the relay cannot read is refused, not passed", async () => {
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    commitAll(repo, "add compose");
    await chmod(join(repo, "docker-compose.yml"), 0o000);
    try {
      const { passed, check } = await gate(true);
      // Running as root can read it anyway, and then the content is equal.
      if (process.getuid?.() === 0) expect(passed).toBe(true);
      else {
        expect(passed).toBe(false);
        expect(check.message).toContain("reading it failed");
      }
    } finally {
      await chmod(join(repo, "docker-compose.yml"), 0o644);
    }
  });

  it("runs git read-only under LC_ALL=C and reads no working-tree file through git", async () => {
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    commitAll(repo, "add compose");
    mockRunExec.mockClear();
    await checkComposeDrift(repo, "docker-compose.yml");
    const calls = mockRunExec.mock.calls.map(([command, args]) => [command, ...args.slice(0, 3)]);
    expect(calls).toEqual([
      ["env", "LC_ALL=C", "git", "rev-parse"],
      ["env", "LC_ALL=C", "git", "ls-tree"],
      ["env", "LC_ALL=C", "git", "cat-file"],
      ["env", "LC_ALL=C", "git", "cat-file"],
    ]);
  });

  it("a tracked file that grew past 1 MiB in the working tree is refused, critical", async () => {
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    commitAll(repo, "add compose");
    await writeFile(join(repo, "docker-compose.yml"), "#".repeat(1024 * 1024 + 1));
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.critical).toBe(true);
    expect(check.message).toContain("is larger than 1 MiB in the working tree");
  });

  it("a symlink whose link cannot be read refuses", async () => {
    await writeFile(join(repo, "real.yml"), COMMITTED);
    await symlink("real.yml", join(repo, "docker-compose.yml"));
    commitAll(repo, "add compose link");
    mockReadlink.mockRejectedValue(Object.assign(new Error("gone"), { code: "ENOENT" }));
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.critical).toBe(true);
    expect(check.message).toContain("reading the link failed (ENOENT)");
  });
});

// Every path a suggested command carries, and every command a message puts
// between backticks.
function hintPaths(message: string): string[] {
  return [...message.matchAll(/`git (?:diff|checkout) -- ([^`]*)`/g)].map((match) => match[1] as string);
}

function backtickSpans(message: string): string[] {
  return [...message.matchAll(/`([^`]*)`/g)].map((match) => match[1] as string);
}

function isOnePrintableLine(message: string): boolean {
  return [...message].every((char) => {
    const code = char.codePointAt(0) as number;
    return code >= 0x20 && code !== 0x7f;
  });
}

function gitCalls(): string[][] {
  return mockRunExec.mock.calls.map(([command, args]) => [command, ...args]);
}

describe("compose_drift and line endings", { timeout: TIMEOUT_MS }, () => {
  const CRLF = (text: string) => text.replace(/\n/g, "\r\n");

  async function commitComposeLf(attributes?: string): Promise<string> {
    if (attributes !== undefined) await writeFile(join(repo, ".gitattributes"), attributes);
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    return commitAll(repo, "add compose");
  }

  // Let git write the file again, with whatever conversion the checkout has.
  async function checkOutAgain(): Promise<string> {
    await rm(join(repo, "docker-compose.yml"));
    git(repo, "checkout", "--", "docker-compose.yml");
    return readFile(join(repo, "docker-compose.yml"), "utf8");
  }

  for (const force of [false, true]) {
    it(`core.autocrlf=true: the CRLF file git checks out passes with a warning (force: ${force})`, async () => {
      const sha = await commitComposeLf();
      git(repo, "config", "core.autocrlf", "true");
      expect(await checkOutAgain()).toBe(CRLF(COMMITTED));
      expect(git(repo, "status", "--porcelain")).toBe("");
      const { passed, check } = await gate(force);
      expect(passed).toBe(true);
      expect(check.critical).toBe(true);
      expect(check.message).toBe(
        `WARNING: docker-compose.yml differs from commit ${sha.slice(0, 12)} only in its line endings ` +
          `(CRLF against LF), as a checkout that converts line endings writes it (core.autocrlf, an eol ` +
          `attribute); apart from the line endings its content is the committed one`,
      );
    });

    it(`an eol=crlf attribute: the CRLF file git checks out passes with a warning (force: ${force})`, async () => {
      await commitComposeLf("*.yml text eol=crlf\n");
      expect(await checkOutAgain()).toBe(CRLF(COMMITTED));
      const { passed, check } = await gate(force);
      expect(passed).toBe(true);
      expect(check.message).toMatch(/^WARNING: .*only in its line endings/);
    });

    it(`a hand edit written with CRLF differs beyond the line endings and is refused (force: ${force})`, async () => {
      await commitComposeLf();
      git(repo, "config", "core.autocrlf", "true");
      await writeFile(join(repo, "docker-compose.yml"), CRLF(PLANTED));
      const { passed, check } = await gate(force);
      expect(passed).toBe(false);
      expect(check.critical).toBe(true);
      expect(check.message).toContain("differs from commit");
      expect(hintPaths(check.message)).toEqual(["docker-compose.yml", "docker-compose.yml"]);
    });

    it(`an ident attribute written into the working tree does not excuse an edited $Id$ line (force: ${force})`, async () => {
      await writeFile(join(repo, "docker-compose.yml"), 'services:\n  app: {image: nginx, labels: ["rev=$Id$"]}\n');
      commitAll(repo, "add compose");
      await writeFile(join(repo, ".gitattributes"), "docker-compose.yml ident\n");
      await writeFile(
        join(repo, "docker-compose.yml"),
        'services:\n  app: {image: nginx, labels: ["rev=$Id: "], privileged: true, x: [" $"]}\n',
      );
      const { passed, check } = await gate(force);
      expect(passed).toBe(false);
      expect(check.critical).toBe(true);
      expect(check.message).toContain("differs from commit");
    });

    it(`a working-tree-encoding attribute does not excuse a re-encoded file (force: ${force})`, async () => {
      await commitComposeLf();
      await writeFile(join(repo, ".gitattributes"), "docker-compose.yml working-tree-encoding=UTF-16LE\n");
      await writeFile(join(repo, "docker-compose.yml"), Buffer.from(COMMITTED, "utf16le"));
      const { passed, check } = await gate(force);
      expect(passed).toBe(false);
      expect(check.critical).toBe(true);
      expect(check.message).toContain("differs from commit");
    });
  }

  it("CRLF against LF passes with the warning whatever the checkout is configured to do", async () => {
    await commitComposeLf();
    await writeFile(join(repo, "docker-compose.yml"), CRLF(COMMITTED));
    const { passed, check } = await gate(false);
    expect(passed).toBe(true);
    expect(check.message).toMatch(/^WARNING: .*only in its line endings/);
  });

  it("LF in the working tree against a committed CRLF file passes with the warning", async () => {
    await writeFile(join(repo, "docker-compose.yml"), CRLF(COMMITTED));
    commitAll(repo, "add compose with CRLF");
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    const { passed, check } = await gate(false);
    expect(passed).toBe(true);
    expect(check.message).toMatch(/^WARNING: .*only in its line endings/);
  });

  it("a lone CR is not a line-ending conversion and is refused", async () => {
    await commitComposeLf();
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED.replace(/\n/g, "\r"));
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("differs from commit");
  });

  it("the $Id$ expansion of a committed ident attribute is drift", async () => {
    await writeFile(join(repo, ".gitattributes"), "docker-compose.yml ident\n");
    await writeFile(join(repo, "docker-compose.yml"), "# $Id$\n" + COMMITTED);
    commitAll(repo, "add compose with ident");
    expect(await checkOutAgain()).toMatch(/^# \$Id: [0-9a-f]{40} \$\n/);
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("differs from commit");
  });

  it("the output of a smudge filter is drift", async () => {
    await commitComposeLf("docker-compose.yml filter=stamp\n");
    git(repo, "config", "filter.stamp.smudge", "sed s/committed:1/smudged:2/");
    git(repo, "config", "filter.stamp.clean", "sed s/smudged:2/committed:1/");
    expect(await checkOutAgain()).toContain("image: smudged:2");
    expect(git(repo, "status", "--porcelain")).toBe("");
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("differs from commit");
    // git status is clean here, so the message has to say why the file is still refused.
    expect(check.message).toContain(
      "If git shows no change, the checkout rewrites the file through an ident, working-tree-encoding or filter attribute",
    );
  });

  it("decides a byte difference without asking git again and without a second read", async () => {
    const sha = await commitComposeLf();
    await writeFile(join(repo, "docker-compose.yml"), CRLF(COMMITTED));
    mockRunExec.mockClear();
    await checkComposeDrift(repo, "docker-compose.yml");
    const object = `${sha}:./docker-compose.yml`;
    expect(gitCalls()).toEqual([
      ["env", "LC_ALL=C", "git", "rev-parse", "--verify", "-q", "HEAD"],
      ["env", "LC_ALL=C", "git", "ls-tree", "-z", sha, "--", "./docker-compose.yml"],
      ["env", "LC_ALL=C", "git", "cat-file", "-s", object],
      ["env", "LC_ALL=C", "git", "cat-file", "blob", object],
    ]);
  });
});

describe("compose_drift and symlinks on the compose path", { timeout: TIMEOUT_MS }, () => {
  const inDeploy = { ...baseConfig, compose_file: "deploy/compose.yml" };
  const linked = { ...baseConfig, compose_file: "link/c.yml" };
  // ESC, a line break, a command substitution and backticks in one name.
  const HOSTILE = "x\u001b[31m$(touch pwned)\nfake`git checkout -- evil`";
  const HOSTILE_SHOWN = "x\\x1b[31m$(touch pwned)\\nfake\\x60git checkout -- evil\\x60";
  const SAFE_COMMANDS = ["git status", "git diff"];

  async function commitDeployDir(): Promise<string> {
    await mkdir(join(repo, "deploy"));
    await writeFile(join(repo, "deploy", "compose.yml"), COMMITTED);
    return commitAll(repo, "add compose in a directory");
  }

  // `link -> real`, both committed, the compose file is real/c.yml.
  async function commitLinkedLayout(target: string = "real"): Promise<string> {
    await mkdir(join(repo, "real"));
    await writeFile(join(repo, "real", "c.yml"), COMMITTED);
    await symlink(target, join(repo, "link"));
    return commitAll(repo, "add compose behind a directory symlink");
  }

  async function replaceDeployWithLinkTo(target: string): Promise<void> {
    await rm(join(repo, "deploy"), { recursive: true });
    await symlink(target, join(repo, "deploy"));
  }

  for (const force of [false, true]) {
    describe(`force: ${force}`, () => {
      it("a tracked directory replaced by a symlink to an untracked directory in the checkout is refused", async () => {
        const sha = await commitDeployDir();
        await mkdir(join(repo, "evil"));
        await writeFile(join(repo, "evil", "compose.yml"), PLANTED);
        await replaceDeployWithLinkTo("evil");
        const { passed, check } = await gate(force, inDeploy);
        expect(passed).toBe(false);
        expect(check.critical).toBe(true);
        expect(check.message).toBe(
          `deploy/compose.yml cannot be built: deploy is a symlink in the working tree (to evil) but not at ` +
            `commit ${sha.slice(0, 12)}. A directory on the compose path is not the committed one, so the build ` +
            `is refused (--force does not override this). Review the working tree with \`git status\` in the ` +
            `app directory, then commit the change or restore the committed state.`,
        );
      });

      it("a tracked directory replaced by a symlink that leads outside the checkout is refused", async () => {
        await commitDeployDir();
        const outside = resolve(root, "apps", "outside");
        await mkdir(outside);
        await writeFile(join(outside, "compose.yml"), PLANTED);
        await replaceDeployWithLinkTo(outside);
        const { passed, check } = await gate(force, inDeploy);
        expect(passed).toBe(false);
        expect(check.critical).toBe(true);
        expect(check.message).toContain("deploy is a symlink in the working tree");
        expect(check.message).not.toContain("WARNING");
      });

      it("a symlink target with control characters, shell syntax and backticks is escaped and reaches no command", async () => {
        await commitDeployDir();
        await mkdir(join(repo, HOSTILE));
        await writeFile(join(repo, HOSTILE, "compose.yml"), PLANTED);
        await replaceDeployWithLinkTo(HOSTILE);
        const { passed, check } = await gate(force, inDeploy);
        expect(passed).toBe(false);
        expect(check.critical).toBe(true);
        expect(check.message).toContain(`deploy is a symlink in the working tree (to ${HOSTILE_SHOWN}) but not at`);
        expect(isOnePrintableLine(check.message)).toBe(true);
        expect(hintPaths(check.message)).toEqual([]);
        expect(backtickSpans(check.message)).toEqual(["git status"]);
      });

      it("a drifted file behind a committed directory symlink is refused", async () => {
        const sha = await commitLinkedLayout();
        await writeFile(join(repo, "real", "c.yml"), PLANTED);
        const { passed, check } = await gate(force, linked);
        expect(passed).toBe(false);
        expect(check.critical).toBe(true);
        expect(check.message).toBe(
          `link/c.yml (through a committed symlink, compared as real/c.yml) differs from commit ` +
            `${sha.slice(0, 12)}. The compose file in the working tree is not the committed one, so the build ` +
            `is refused (--force does not override this). Review the change with \`git status\` and ` +
            `\`git diff\` in the app directory, then commit it or restore the committed file. If git shows ` +
            `no change, the checkout rewrites the file through an ident, working-tree-encoding or filter ` +
            `attribute; only a line-ending conversion is accepted, so take that attribute off the compose file.`,
        );
      });

      it("a committed directory symlink that now points elsewhere is refused", async () => {
        await commitLinkedLayout();
        await mkdir(join(repo, "evil"));
        await writeFile(join(repo, "evil", "c.yml"), PLANTED);
        await rm(join(repo, "link"));
        await symlink("evil", join(repo, "link"));
        const { passed, check } = await gate(force, linked);
        expect(passed).toBe(false);
        expect(check.critical).toBe(true);
        expect(check.message).toContain("link is a symlink (to evil) that differs from the one committed at commit");
      });

      it("a committed directory symlink replaced by a real directory is refused", async () => {
        await commitLinkedLayout();
        await rm(join(repo, "link"));
        await mkdir(join(repo, "link"));
        await writeFile(join(repo, "link", "c.yml"), PLANTED);
        const { passed, check } = await gate(force, linked);
        expect(passed).toBe(false);
        expect(check.critical).toBe(true);
        expect(check.message).toContain("link is a symlink at commit");
        expect(check.message).toContain("but not in the working tree");
      });
    });
  }

  it("an unchanged file behind a committed directory symlink passes, compared with the committed target", async () => {
    const sha = await commitLinkedLayout();
    const { passed, check } = await gate(false, linked);
    expect(passed).toBe(true);
    expect(check.message).toBe(
      `link/c.yml (through a committed symlink, compared as real/c.yml) matches commit ${sha.slice(0, 12)}`,
    );
  });

  it("a committed directory symlink that was deleted is refused", async () => {
    await commitLinkedLayout();
    await rm(join(repo, "link"));
    const { passed, check } = await gate(true, linked);
    expect(passed).toBe(false);
    expect(check.message).toContain("link is a symlink at commit");
  });

  it("an untracked file behind a committed directory symlink is a warning that names where it was looked for", async () => {
    await mkdir(join(repo, "real"));
    await writeFile(join(repo, "real", "keep"), "x\n");
    await symlink("real", join(repo, "link"));
    commitAll(repo, "link without compose");
    await writeFile(join(repo, "real", "c.yml"), PLANTED);
    const { passed, check } = await gate(false, linked);
    expect(passed).toBe(true);
    expect(check.message).toMatch(
      /^WARNING: link\/c\.yml \(through a committed symlink, compared as real\/c\.yml\) is not tracked at commit/,
    );
  });

  it("an untracked file behind a symlink that is not committed is refused, not warned about", async () => {
    await mkdir(join(repo, "real"));
    await writeFile(join(repo, "README"), "x\n");
    commitAll(repo, "readme");
    await writeFile(join(repo, "real", "c.yml"), PLANTED);
    await symlink("real", join(repo, "link"));
    const { passed, check } = await gate(true, linked);
    expect(passed).toBe(false);
    expect(check.message).toContain("link is a symlink in the working tree (to real) but not at");
  });

  it("a committed symlink that leads outside the checkout is a warning that names the symlink", async () => {
    const outside = resolve(root, "apps", "outside");
    await mkdir(outside);
    await writeFile(join(outside, "c.yml"), PLANTED);
    await symlink("../outside", join(repo, "out"));
    await symlink(outside, join(repo, "abs"));
    commitAll(repo, "links that lead out");
    for (const name of ["out", "abs"]) {
      const { passed, check } = await gate(false, { ...baseConfig, compose_file: `${name}/c.yml` });
      expect(passed).toBe(true);
      expect(check.message).toBe(
        `WARNING: ${name}/c.yml leads outside the app checkout through the committed symlink ${name}, ` +
          `so it is not compared with the commit`,
      );
    }
  });

  it("a committed symlink with an absolute target inside the checkout is followed from the app directory", async () => {
    await mkdir(join(repo, "real"));
    await mkdir(join(repo, "sub"));
    await writeFile(join(repo, "real", "c.yml"), COMMITTED);
    await symlink(join(repo, "real"), join(repo, "sub", "link"));
    commitAll(repo, "an absolute link below a directory");
    const config = { ...baseConfig, compose_file: "sub/link/c.yml" };
    const equal = await gate(false, config);
    expect(equal.passed).toBe(true);
    expect(equal.check.message).toContain("compared as real/c.yml) matches commit");
    await writeFile(join(repo, "real", "c.yml"), PLANTED);
    const drifted = await gate(true, config);
    expect(drifted.passed).toBe(false);
    expect(drifted.check.message).toContain("differs from commit");
  });

  it("a committed symlink to the app directory itself is followed, not treated as outside", async () => {
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    await symlink(repo, join(repo, "self"));
    commitAll(repo, "a link to the checkout");
    const config = { ...baseConfig, compose_file: "self/docker-compose.yml" };
    const equal = await gate(false, config);
    expect(equal.passed).toBe(true);
    expect(equal.check.message).toContain("compared as docker-compose.yml) matches commit");
    await writeFile(join(repo, "docker-compose.yml"), PLANTED);
    expect((await gate(true, config)).passed).toBe(false);
  });

  it("a committed regular file replaced by a symlink with the file's content as its target is refused", async () => {
    await writeFile(join(repo, "deploy"), "evil");
    commitAll(repo, "a file whose content names a directory");
    await mkdir(join(repo, "evil"));
    await writeFile(join(repo, "evil", "compose.yml"), PLANTED);
    await rm(join(repo, "deploy"));
    await symlink("evil", join(repo, "deploy"));
    const { passed, check } = await gate(true, inDeploy);
    expect(passed).toBe(false);
    expect(check.message).toContain("deploy is a symlink in the working tree (to evil) but not at");
  });

  it("a committed symlink whose absolute target only shares a name prefix with the checkout leads outside", async () => {
    const sibling = `${repo}-sibling`;
    await mkdir(sibling);
    await writeFile(join(sibling, "c.yml"), PLANTED);
    await symlink(sibling, join(repo, "link"));
    commitAll(repo, "link to a sibling");
    const { passed, check } = await gate(false, linked);
    expect(passed).toBe(true);
    expect(check.message).toContain("leads outside the app checkout through the committed symlink link");
  });

  it("a chain of committed symlinks, with .. in a link text, is followed to the committed file", async () => {
    await mkdir(join(repo, "real"));
    await mkdir(join(repo, "sub"));
    await writeFile(join(repo, "real", "c.yml"), COMMITTED);
    await symlink("../real", join(repo, "sub", "inner"));
    await symlink("sub/./inner", join(repo, "link"));
    commitAll(repo, "a chain");
    const equal = await gate(false, linked);
    expect(equal.passed).toBe(true);
    expect(equal.check.message).toContain("compared as real/c.yml) matches commit");
    await writeFile(join(repo, "real", "c.yml"), PLANTED);
    expect((await gate(true, linked)).passed).toBe(false);
  });

  it("a symlink below a committed one that is not committed is refused and named by its real location", async () => {
    await mkdir(join(repo, "real", "sub"), { recursive: true });
    await writeFile(join(repo, "real", "sub", "c.yml"), COMMITTED);
    await symlink("real", join(repo, "link"));
    commitAll(repo, "two levels");
    await mkdir(join(repo, "evil"));
    await writeFile(join(repo, "evil", "c.yml"), PLANTED);
    await rm(join(repo, "real", "sub"), { recursive: true });
    await symlink("../evil", join(repo, "real", "sub"));
    const { passed, check } = await gate(true, { ...baseConfig, compose_file: "link/sub/c.yml" });
    expect(passed).toBe(false);
    expect(check.message).toContain("real/sub is a symlink in the working tree (to ../evil) but not at");
  });

  it("a loop of committed symlinks is refused after 8 links", async () => {
    await symlink("b", join(repo, "a"));
    await symlink("a", join(repo, "b"));
    commitAll(repo, "a loop");
    mockRunExec.mockClear();
    const { passed, check } = await gate(true, { ...baseConfig, compose_file: "a/c.yml" });
    expect(passed).toBe(false);
    expect(check.critical).toBe(true);
    expect(check.message).toContain("its path passes through more than 8 symlinks");
    // 9 links looked up (ls-tree, cat-file -s, cat-file blob each) after the head.
    expect(mockRunExec.mock.calls).toHaveLength(1 + 9 * 3);
  });

  it("a committed symlink whose name needs escaping is escaped in every message and reaches no command", async () => {
    await mkdir(join(repo, HOSTILE));
    await writeFile(join(repo, HOSTILE, "c.yml"), COMMITTED);
    await symlink(HOSTILE, join(repo, "link"));
    commitAll(repo, "a hostile name");
    const equal = await gate(false, linked);
    expect(equal.passed).toBe(true);
    expect(equal.check.message).toContain(`compared as ${HOSTILE_SHOWN}/c.yml) matches commit`);
    expect(isOnePrintableLine(equal.check.message)).toBe(true);

    await writeFile(join(repo, HOSTILE, "c.yml"), PLANTED);
    const drifted = await gate(true, linked);
    expect(drifted.passed).toBe(false);
    expect(drifted.check.message).toContain(`compared as ${HOSTILE_SHOWN}/c.yml) differs from commit`);
    expect(isOnePrintableLine(drifted.check.message)).toBe(true);
    expect(hintPaths(drifted.check.message)).toEqual([]);
    expect(backtickSpans(drifted.check.message)).toEqual(SAFE_COMMANDS);
  });

  it("git's own words about a committed path that needs escaping bring no backtick into a message", async () => {
    // The committed path behind the link is a directory, so git fails on it and names it.
    await mkdir(join(repo, HOSTILE, "c.yml"), { recursive: true });
    await writeFile(join(repo, HOSTILE, "c.yml", "keep"), "x\n");
    await symlink(HOSTILE, join(repo, "link"));
    commitAll(repo, "a hostile name above a directory");
    const { passed, check } = await gate(true, linked);
    expect(passed).toBe(false);
    expect(check.message).toContain("git said: fatal: git cat-file");
    expect(check.message).toContain("fake\\x60git checkout -- evil\\x60/c.yml: bad file");
    expect(isOnePrintableLine(check.message)).toBe(true);
    expect(backtickSpans(check.message)).toEqual([]);
  });

  it("the commands a plain refusal suggests carry the configured compose_file only", async () => {
    await commitDeployDir();
    await writeFile(join(repo, "deploy", "compose.yml"), PLANTED);
    const { check } = await gate(true, inDeploy);
    expect(hintPaths(check.message)).toEqual(["deploy/compose.yml", "deploy/compose.yml"]);
    expect(backtickSpans(check.message)).toEqual([
      "git diff -- deploy/compose.yml",
      "git checkout -- deploy/compose.yml",
    ]);
  });

  it("asks the commit about each directory on the path, literally and under LC_ALL=C", async () => {
    const sha = await commitDeployDir();
    mockRunExec.mockClear();
    await checkComposeDrift(repo, "deploy/compose.yml");
    const object = `${sha}:./deploy/compose.yml`;
    expect(gitCalls()).toEqual([
      ["env", "LC_ALL=C", "git", "rev-parse", "--verify", "-q", "HEAD"],
      ["env", "LC_ALL=C", "git", "ls-tree", "-z", sha, "--", "./deploy"],
      ["env", "LC_ALL=C", "git", "ls-tree", "-z", sha, "--", "./deploy/compose.yml"],
      ["env", "LC_ALL=C", "git", "cat-file", "-s", object],
      ["env", "LC_ALL=C", "git", "cat-file", "blob", object],
    ]);
  });

  it("a committed symlink whose name starts with a colon is still found in the commit", async () => {
    await mkdir(join(repo, "real"));
    await writeFile(join(repo, "real", "c.yml"), COMMITTED);
    await symlink("real", join(repo, ":odd"));
    await symlink(":odd", join(repo, "link"));
    commitAll(repo, "a name git could read as pathspec magic");
    const equal = await gate(false, linked);
    expect(equal.passed).toBe(true);
    expect(equal.check.message).toContain("compared as real/c.yml) matches commit");
  });

  it("a git that fails while looking up a directory refuses", async () => {
    await commitDeployDir();
    mockRunExec.mockImplementationOnce(realRunExec);
    mockRunExec.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1, killReason: "timeout" });
    const { passed, check } = await gate(true, inDeploy);
    expect(passed).toBe(false);
    expect(check.critical).toBe(true);
    expect(check.message).toContain("git could not look up deploy: timeout");
  });

  it("a directory lookup that does not answer with one tree entry refuses", async () => {
    await commitDeployDir();
    for (const stdout of ["garbage\u0000", "040000 tree 0\tdeploy\u0000040000 tree 0\tdeploy2\u0000"]) {
      mockRunExec.mockImplementationOnce(realRunExec);
      mockRunExec.mockResolvedValueOnce({ stdout, stderr: "", exitCode: 0 });
      const { passed, check } = await gate(true, inDeploy);
      expect(passed).toBe(false);
      expect(check.message).toContain("git could not look up deploy: git did not answer with one tree entry");
    }
  });

  it("a git that fails while reading a committed link text refuses", async () => {
    await commitLinkedLayout();
    // head and ls-tree run for real; the third call is the size of the link blob.
    for (let i = 0; i < 2; i++) mockRunExec.mockImplementationOnce(realRunExec);
    mockRunExec.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1, killReason: "timeout" });
    const { passed, check } = await gate(true, linked);
    expect(passed).toBe(false);
    expect(check.message).toContain("reading the committed symlink link failed: timeout");
  });

  it("a committed link text over 4096 bytes refuses", async () => {
    await commitLinkedLayout();
    for (let i = 0; i < 2; i++) mockRunExec.mockImplementationOnce(realRunExec);
    mockRunExec.mockResolvedValueOnce({ stdout: "4097\n", stderr: "", exitCode: 0 });
    const { passed, check } = await gate(true, linked);
    expect(passed).toBe(false);
    expect(check.message).toContain("reading the committed symlink link failed: its link text is longer than 4096 bytes");
  });

  it("a directory symlink whose link text is not valid UTF-8 refuses", async () => {
    await commitLinkedLayout();
    mockReadlink.mockResolvedValueOnce(Buffer.from([0x72, 0x65, 0x61, 0x6c, 0xff]) as never);
    const { passed, check } = await gate(true, linked);
    expect(passed).toBe(false);
    expect(check.critical).toBe(true);
    expect(check.message).toContain("link is a symlink whose link text is not valid UTF-8");
  });

  it("a compose file symlink whose link text is not valid UTF-8 refuses", async () => {
    await writeFile(join(repo, "real.yml"), COMMITTED);
    await symlink("real.yml", join(repo, "docker-compose.yml"));
    commitAll(repo, "add compose link");
    mockReadlink.mockResolvedValueOnce(Buffer.from([0x72, 0xff]) as never);
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("its link text is not valid UTF-8");
  });

  it("a directory that cannot be looked at refuses", async () => {
    await mkdir(join(repo, "a", "b"), { recursive: true });
    await writeFile(join(repo, "a", "b", "c.yml"), COMMITTED);
    commitAll(repo, "nested compose");
    await chmod(join(repo, "a"), 0o000);
    try {
      const { passed, check } = await gate(true, { ...baseConfig, compose_file: "a/b/c.yml" });
      // Running as root can look into it anyway, and then the content is equal.
      if (process.getuid?.() === 0) expect(passed).toBe(true);
      else {
        expect(passed).toBe(false);
        expect(check.message).toContain("looking at a/b failed (EACCES)");
      }
    } finally {
      await chmod(join(repo, "a"), 0o755);
    }
  });

  it("a compose file symlink where the commit holds a regular file with the same text is refused", async () => {
    await writeFile(join(repo, "docker-compose.yml"), "real.yml");
    await writeFile(join(repo, "real.yml"), PLANTED);
    commitAll(repo, "a file whose content is a path");
    await rm(join(repo, "docker-compose.yml"));
    await symlink("real.yml", join(repo, "docker-compose.yml"));
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("is a symlink in the working tree but a file at commit");
  });

  it("a committed compose file symlink that now points elsewhere is refused", async () => {
    await writeFile(join(repo, "real.yml"), COMMITTED);
    await writeFile(join(repo, "evil.yml"), PLANTED);
    await symlink("real.yml", join(repo, "docker-compose.yml"));
    commitAll(repo, "add compose link");
    await rm(join(repo, "docker-compose.yml"));
    await symlink("evil.yml", join(repo, "docker-compose.yml"));
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("is a symlink that differs from");
  });

  it("a git that fails while looking up a compose file symlink refuses", async () => {
    await writeFile(join(repo, "real.yml"), COMMITTED);
    await symlink("real.yml", join(repo, "docker-compose.yml"));
    commitAll(repo, "add compose link");
    // Only the head runs for real; the second call is the lookup of the link.
    mockRunExec.mockImplementationOnce(realRunExec);
    mockRunExec.mockResolvedValueOnce({ stdout: "", stderr: "fatal: broken", exitCode: 128 });
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("git could not look it up: other (git failed); git said: fatal: broken");
  });

  it("a checkout reached through a symlinked app directory compares as before", async () => {
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    const sha = commitAll(repo, "add compose");
    const alias = resolve(root, "apps", "alias");
    await symlink(repo, alias);
    const equal = await gate(false, baseConfig, alias);
    expect(equal.passed).toBe(true);
    expect(equal.check.message).toBe(`docker-compose.yml matches commit ${sha.slice(0, 12)}`);
    await writeFile(join(repo, "docker-compose.yml"), PLANTED);
    expect((await gate(true, baseConfig, alias)).passed).toBe(false);
  });

  it("a tracked file whose directory was removed is refused as missing", async () => {
    await commitDeployDir();
    await rm(join(repo, "deploy"), { recursive: true });
    const { passed, check } = await gate(true, inDeploy);
    expect(passed).toBe(false);
    expect(check.message).toContain("is missing from the working tree");
  });

  it("a tracked file whose directory was replaced by a file is refused", async () => {
    await commitDeployDir();
    await rm(join(repo, "deploy"), { recursive: true });
    await writeFile(join(repo, "deploy"), "x\n");
    const { passed, check } = await gate(true, inDeploy);
    expect(passed).toBe(false);
    expect(check.message).toContain("reading it failed (ENOTDIR)");
  });

  it("an untracked file in a directory that does not exist is a warning", async () => {
    await writeFile(join(repo, "README"), "x\n");
    commitAll(repo, "readme");
    const { passed, check } = await gate(true, { ...baseConfig, compose_file: "nodir/c.yml" });
    expect(passed).toBe(true);
    expect(check.message).toContain("is not tracked");
  });

  it("an untracked compose path below a regular file is a warning", async () => {
    await writeFile(join(repo, "nodir"), "x\n");
    commitAll(repo, "a file");
    const { passed, check } = await gate(true, { ...baseConfig, compose_file: "nodir/sub/c.yml" });
    expect(passed).toBe(true);
    expect(check.message).toMatch(/^WARNING: nodir\/sub\/c\.yml is not tracked at commit/);
  });

  it("an untracked file in an untracked directory is a warning", async () => {
    await writeFile(join(repo, "README"), "x\n");
    commitAll(repo, "readme");
    await mkdir(join(repo, "local"));
    await writeFile(join(repo, "local", "c.yml"), PLANTED);
    const { passed, check } = await gate(false, { ...baseConfig, compose_file: "local/c.yml" });
    expect(passed).toBe(true);
    expect(check.message).toMatch(/^WARNING: local\/c\.yml is not tracked at commit/);
  });
});

// The last component of the compose path follows the same rule as a directory
// on the way: a committed symlink is followed by its committed link text, and
// the file compared is the one its target holds.
describe("compose_drift and a compose file that is a committed file symlink", { timeout: TIMEOUT_MS }, () => {
  const NAMED = "docker-compose.yml (through a committed symlink, compared as target.yml)";
  const REFUSED =
    "The compose file in the working tree is not the committed one, so the build is refused " +
    "(--force does not override this). Review the change with `git status` and `git diff` in the app " +
    "directory, then commit it or restore the committed file. If git shows no change, the checkout " +
    "rewrites the file through an ident, working-tree-encoding or filter attribute; only a line-ending " +
    "conversion is accepted, so take that attribute off the compose file.";
  const CRLF = (text: string) => text.replace(/\n/g, "\r\n");

  // docker-compose.yml -> target.yml, both committed, the target holds `text`.
  async function commitFileLink(text: string = COMMITTED): Promise<string> {
    await writeFile(join(repo, "target.yml"), text);
    await symlink("target.yml", join(repo, "docker-compose.yml"));
    return commitAll(repo, "add compose as a link to a file");
  }

  for (const force of [false, true]) {
    it(`a committed file symlink whose target was edited is refused (force: ${force})`, async () => {
      const sha = await commitFileLink();
      await writeFile(join(repo, "target.yml"), PLANTED);
      const { passed, check } = await gate(force);
      expect(passed).toBe(false);
      expect(check.critical).toBe(true);
      expect(check.message).toBe(`${NAMED} differs from commit ${sha.slice(0, 12)}. ${REFUSED}`);
      expect(check.message).not.toContain("planted");
      expect(hintPaths(check.message)).toEqual([]);
      expect(backtickSpans(check.message)).toEqual(["git status", "git diff"]);
    });

    it(`a committed file symlink whose target was deleted is refused (force: ${force})`, async () => {
      await commitFileLink();
      await rm(join(repo, "target.yml"));
      const { passed, check } = await gate(force);
      expect(passed).toBe(false);
      expect(check.critical).toBe(true);
      expect(check.message).toContain(`${NAMED} is missing from the working tree but is tracked at commit`);
    });

    it(`a committed file symlink whose target was replaced by a directory is refused (force: ${force})`, async () => {
      await commitFileLink();
      await rm(join(repo, "target.yml"));
      await mkdir(join(repo, "target.yml"));
      const { passed, check } = await gate(force);
      expect(passed).toBe(false);
      expect(check.critical).toBe(true);
      expect(check.message).toContain(NAMED);
    });

    it(`a committed file symlink whose target became an uncommitted symlink is refused (force: ${force})`, async () => {
      await commitFileLink();
      await rm(join(repo, "target.yml"));
      await writeFile(join(repo, "evil.yml"), PLANTED);
      await symlink("evil.yml", join(repo, "target.yml"));
      const { passed, check } = await gate(force);
      expect(passed).toBe(false);
      expect(check.critical).toBe(true);
      expect(check.message).toContain(`${NAMED} is a symlink in the working tree but a file at commit`);
      expect(hintPaths(check.message)).toEqual([]);
    });
  }

  it("a committed file symlink whose target differs only in its line endings passes with a warning", async () => {
    const sha = await commitFileLink();
    await writeFile(join(repo, "target.yml"), CRLF(COMMITTED));
    const { passed, check } = await gate(false);
    expect(passed).toBe(true);
    expect(check.message).toBe(
      `WARNING: ${NAMED} differs from commit ${sha.slice(0, 12)} only in its line endings (CRLF against LF), ` +
        `as a checkout that converts line endings writes it (core.autocrlf, an eol attribute); apart from ` +
        `the line endings its content is the committed one`,
    );
  });

  it("a committed file symlink whose target is not tracked warns and names the target", async () => {
    await writeFile(join(repo, ".gitignore"), "target.yml\n");
    await writeFile(join(repo, "target.yml"), PLANTED);
    await symlink("target.yml", join(repo, "docker-compose.yml"));
    const sha = commitAll(repo, "add a link to an ignored file");
    const { passed, check } = await gate(false);
    expect(passed).toBe(true);
    expect(check.message).toBe(
      `WARNING: ${NAMED} is not tracked at commit ${sha.slice(0, 12)}, so it is not compared with the ` +
        `commit and docker reads it as it is on disk`,
    );
  });

  it("a committed file symlink that leads above the app directory warns and names the link", async () => {
    await writeFile(join(repo, "README"), "x\n");
    commitAll(repo, "readme");
    await writeFile(resolve(root, "apps", "outside.yml"), PLANTED);
    await symlink("../outside.yml", join(repo, "docker-compose.yml"));
    commitAll(repo, "a link above the checkout");
    const { passed, check } = await gate(false);
    expect(passed).toBe(true);
    expect(check.message).toBe(
      "WARNING: docker-compose.yml leads outside the app checkout through the committed symlink " +
        "docker-compose.yml, so it is not compared with the commit",
    );
  });

  it("a committed file symlink with an absolute target inside the checkout is followed", async () => {
    await mkdir(join(repo, "sub"));
    await writeFile(join(repo, "sub", "x.yml"), COMMITTED);
    await symlink(join(repo, "sub", "x.yml"), join(repo, "docker-compose.yml"));
    const sha = commitAll(repo, "an absolute link to a file");
    const equal = await gate(false);
    expect(equal.passed).toBe(true);
    expect(equal.check.message).toContain("compared as sub/x.yml) matches commit");
    expect(equal.check.message).toContain(sha.slice(0, 12));
    await writeFile(join(repo, "sub", "x.yml"), PLANTED);
    const drifted = await gate(true);
    expect(drifted.passed).toBe(false);
    expect(drifted.check.message).toContain("docker-compose.yml (through a committed symlink, compared as sub/x.yml)");
    expect(drifted.check.message).toContain("differs from commit");
  });

  it("a committed file symlink with an absolute target outside the checkout warns", async () => {
    await writeFile(join(repo, "README"), "x\n");
    commitAll(repo, "readme");
    await writeFile(resolve(root, "apps", "elsewhere.yml"), PLANTED);
    await symlink(resolve(root, "apps", "elsewhere.yml"), join(repo, "docker-compose.yml"));
    commitAll(repo, "an absolute link above the checkout");
    const { passed, check } = await gate(false);
    expect(passed).toBe(true);
    expect(check.message).toBe(
      "WARNING: docker-compose.yml leads outside the app checkout through the committed symlink " +
        "docker-compose.yml, so it is not compared with the commit",
    );
  });

  it("a chain of two committed file symlinks is followed to the file it stands for", async () => {
    await writeFile(join(repo, "real.yml"), COMMITTED);
    await symlink("real.yml", join(repo, "mid.yml"));
    await symlink("mid.yml", join(repo, "docker-compose.yml"));
    const sha = commitAll(repo, "a chain of file links");
    const equal = await gate(false);
    expect(equal.passed).toBe(true);
    expect(equal.check.message).toBe(
      `docker-compose.yml (through a committed symlink, compared as real.yml) matches commit ${sha.slice(0, 12)}`,
    );
    await writeFile(join(repo, "real.yml"), PLANTED);
    const drifted = await gate(true);
    expect(drifted.passed).toBe(false);
    expect(drifted.check.message).toContain(
      "docker-compose.yml (through a committed symlink, compared as real.yml) differs from commit",
    );
  });

  it("a relative file link in a subdirectory resolves against the link's directory, not the root", async () => {
    await mkdir(join(repo, "sub"));
    await writeFile(join(repo, "sub", "t.yml"), COMMITTED);
    await writeFile(join(repo, "t.yml"), COMMITTED);
    await symlink("t.yml", join(repo, "sub", "c.yml"));
    commitAll(repo, "a relative link in a subdirectory");
    const config = { ...baseConfig, compose_file: "sub/c.yml" };
    expect((await gate(false, config)).passed).toBe(true);
    await writeFile(join(repo, "sub", "t.yml"), PLANTED);
    const { passed, check } = await gate(true, config);
    expect(passed).toBe(false);
    expect(check.message).toContain("sub/c.yml (through a committed symlink, compared as sub/t.yml) differs from commit");
  });

  it("an absolute file link in a subdirectory resolves against the app directory, not the link's directory", async () => {
    await mkdir(join(repo, "sub"));
    await writeFile(join(repo, "sub", "t.yml"), COMMITTED);
    await writeFile(join(repo, "t.yml"), COMMITTED);
    await symlink(join(repo, "t.yml"), join(repo, "sub", "c.yml"));
    commitAll(repo, "an absolute link in a subdirectory");
    const config = { ...baseConfig, compose_file: "sub/c.yml" };
    expect((await gate(false, config)).passed).toBe(true);
    await writeFile(join(repo, "t.yml"), PLANTED);
    const { passed, check } = await gate(true, config);
    expect(passed).toBe(false);
    expect(check.message).toContain("sub/c.yml (through a committed symlink, compared as t.yml) differs from commit");
  });

  it("a relative file link that climbs out of its subdirectory is followed to the parent's file", async () => {
    await mkdir(join(repo, "sub"));
    await writeFile(join(repo, "t.yml"), COMMITTED);
    await symlink("../t.yml", join(repo, "sub", "c.yml"));
    commitAll(repo, "a link that climbs one directory");
    const config = { ...baseConfig, compose_file: "sub/c.yml" };
    expect((await gate(false, config)).passed).toBe(true);
    await writeFile(join(repo, "t.yml"), PLANTED);
    const { passed, check } = await gate(true, config);
    expect(passed).toBe(false);
    expect(check.message).toContain("sub/c.yml (through a committed symlink, compared as t.yml) differs from commit");
  });

  for (const force of [false, true]) {
    it(`a committed file symlink replaced by a regular file holding its link text is refused (force: ${force})`, async () => {
      await commitFileLink();
      await rm(join(repo, "docker-compose.yml"));
      await writeFile(join(repo, "docker-compose.yml"), "target.yml");
      const { passed, check } = await gate(force);
      expect(passed).toBe(false);
      expect(check.critical).toBe(true);
      expect(check.message).toContain("docker-compose.yml is a symlink at commit");
      expect(check.message).toContain("but not in the working tree");
    });

    it(`a middle link of a chain replaced by a regular file is refused (force: ${force})`, async () => {
      await writeFile(join(repo, "real.yml"), COMMITTED);
      await symlink("real.yml", join(repo, "mid.yml"));
      await symlink("mid.yml", join(repo, "docker-compose.yml"));
      commitAll(repo, "a chain of file links");
      await rm(join(repo, "mid.yml"));
      await writeFile(join(repo, "mid.yml"), "real.yml");
      const { passed, check } = await gate(force);
      expect(passed).toBe(false);
      expect(check.critical).toBe(true);
      expect(check.message).toContain("mid.yml is a symlink at commit");
      expect(check.message).toContain("but not in the working tree");
    });
  }

  it("a loop of committed file symlinks is refused after 8 links", async () => {
    await symlink("b.yml", join(repo, "a.yml"));
    await symlink("a.yml", join(repo, "b.yml"));
    commitAll(repo, "a loop of file links");
    const { passed, check } = await gate(true, { ...baseConfig, compose_file: "a.yml" });
    expect(passed).toBe(false);
    expect(check.critical).toBe(true);
    expect(check.message).toContain("its path passes through more than 8 symlinks");
  });

  it("the link budget is shared by directory links and file links", async () => {
    await mkdir(join(repo, "real"));
    await writeFile(join(repo, "real", "target.yml"), COMMITTED);
    await symlink("target.yml", join(repo, "real", "c.yml"));
    await symlink("real", join(repo, "d8"));
    for (let i = 7; i >= 1; i--) await symlink(`d${i + 1}`, join(repo, `d${i}`));
    commitAll(repo, "eight directory links above a file link");
    // 8 links to the directory plus the file link is one more than the budget.
    const { passed, check } = await gate(true, { ...baseConfig, compose_file: "d1/c.yml" });
    expect(passed).toBe(false);
    expect(check.critical).toBe(true);
    expect(check.message).toContain("its path passes through more than 8 symlinks");
  });

  it("a git that fails while reading the committed link text of a compose file symlink refuses", async () => {
    await commitFileLink();
    // The head and the lookup of the link run for real; the next call is the size of the link blob.
    for (let i = 0; i < 2; i++) mockRunExec.mockImplementationOnce(realRunExec);
    mockRunExec.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1, killReason: "timeout" });
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.critical).toBe(true);
    expect(check.message).toContain("reading the committed symlink docker-compose.yml failed: timeout");
  });

  it("a committed compose file symlink whose link text names no path is refused", async () => {
    await writeFile(join(repo, "README"), "x\n");
    await symlink(".", join(repo, "docker-compose.yml"));
    commitAll(repo, "a link to the directory it sits in");
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.critical).toBe(true);
    expect(check.message).toContain(
      "docker-compose.yml is a symlink that names no path below the app directory",
    );
  });

  it("a target whose name needs escaping is escaped in every message and reaches no command", async () => {
    // ESC, a line break, a command substitution and backticks in one name.
    const HOSTILE = "x\u001b[31m$(touch pwned)\nfake`git checkout -- evil`";
    const HOSTILE_SHOWN = "x\\x1b[31m$(touch pwned)\\nfake\\x60git checkout -- evil\\x60";
    await writeFile(join(repo, HOSTILE), COMMITTED);
    await symlink(HOSTILE, join(repo, "docker-compose.yml"));
    commitAll(repo, "a link to a hostile name");
    const equal = await gate(false);
    expect(equal.passed).toBe(true);
    expect(equal.check.message).toContain(`compared as ${HOSTILE_SHOWN}) matches commit`);
    expect(isOnePrintableLine(equal.check.message)).toBe(true);

    await writeFile(join(repo, HOSTILE), PLANTED);
    const drifted = await gate(true);
    expect(drifted.passed).toBe(false);
    expect(drifted.check.message).toContain(`compared as ${HOSTILE_SHOWN}) differs from commit`);
    expect(isOnePrintableLine(drifted.check.message)).toBe(true);
    expect(hintPaths(drifted.check.message)).toEqual([]);
    expect(backtickSpans(drifted.check.message)).toEqual(["git status", "git diff"]);
  });

  it("a compose file that turns into a symlink while it is being read is refused, not compared", async () => {
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    await writeFile(join(repo, "planted.yml"), PLANTED);
    commitAll(repo, "add compose and another file");
    await rm(join(repo, "docker-compose.yml"));
    await symlink("planted.yml", join(repo, "docker-compose.yml"));
    // The check looks at the path and is told it is a file, then opens the
    // link that stands there. Nothing is compared, so nothing may pass.
    mockLstat.mockResolvedValueOnce({ isSymbolicLink: () => false } as never);
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.critical).toBe(true);
    expect(check.message).toContain("although it was read as a file");
    expect(check.message).not.toContain("planted");
  });
});
