import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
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
// compose file has reported a symlink.
vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  return { ...actual, readlink: vi.fn(actual.readlink) };
});

import { runExec } from "./exec.js";
import { checkComposeDrift, COMPOSE_DRIFT_CHECK_NAME } from "./compose-drift.js";
import { runPreflightChecks } from "./preflight.js";
import type { RelayConfig } from "../config/relay.js";

const { runExec: realRunExec } = await vi.importActual<typeof import("./exec.js")>("./exec.js");
const mockRunExec = vi.mocked(runExec);
const mockReadlink = vi.mocked(readlink);
const { readlink: realReadlink } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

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
    const previous = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
    try {
      const { passed, check } = await gate(true);
      expect(passed).toBe(false);
      expect(check.message).toContain("dubious-ownership");
    } finally {
      if (previous === undefined) delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
      else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = previous;
    }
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
    expect(check.message).toContain("is a symlink that differs from");
  });

  it("a committed symlink that is unchanged passes, and says its target is not compared", async () => {
    await writeFile(join(repo, "real.yml"), COMMITTED);
    await symlink("real.yml", join(repo, "docker-compose.yml"));
    commitAll(repo, "add compose link");
    const { passed, check } = await gate(false);
    expect(passed).toBe(true);
    expect(check.message).toContain("the content of its target is not compared");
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

  it("a symlink whose link cannot be read after the open reported it is refused", async () => {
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

describe("compose_drift and checkout conversion", { timeout: TIMEOUT_MS }, () => {
  const CRLF = (text: string) => text.replace(/\n/g, "\r\n");

  async function commitComposeLf(attributes?: string): Promise<string> {
    if (attributes !== undefined) await writeFile(join(repo, ".gitattributes"), attributes);
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    return commitAll(repo, "add compose");
  }

  for (const force of [false, true]) {
    it(`core.autocrlf=true: a CRLF checkout of the committed content passes with a warning (force: ${force})`, async () => {
      const sha = await commitComposeLf();
      git(repo, "config", "core.autocrlf", "true");
      await writeFile(join(repo, "docker-compose.yml"), CRLF(COMMITTED));
      const { passed, check } = await gate(force);
      expect(passed).toBe(true);
      expect(check.critical).toBe(true);
      expect(check.message).toMatch(/^WARNING: /);
      expect(check.message).toContain(`commit ${sha.slice(0, 12)}`);
      expect(check.message).toContain("checkout conversion");
      expect(check.message).toContain("the committed one");
    });

    it(`an eol=crlf attribute: a CRLF checkout of the committed content passes with a warning (force: ${force})`, async () => {
      await commitComposeLf("*.yml text eol=crlf\n");
      await writeFile(join(repo, "docker-compose.yml"), CRLF(COMMITTED));
      const { passed, check } = await gate(force);
      expect(passed).toBe(true);
      expect(check.message).toMatch(/^WARNING: .*checkout conversion/);
    });
  }

  it("a hand edit written with CRLF under conversion is still drift", async () => {
    await commitComposeLf();
    git(repo, "config", "core.autocrlf", "true");
    await writeFile(join(repo, "docker-compose.yml"), CRLF(PLANTED));
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.critical).toBe(true);
    expect(check.message).toContain("differs from commit");
  });

  it("CRLF without any conversion configured is drift", async () => {
    await commitComposeLf();
    await writeFile(join(repo, "docker-compose.yml"), CRLF(COMMITTED));
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("differs from commit");
  });

  it("a git that fails while naming the committed blob refuses", async () => {
    await commitComposeLf();
    await writeFile(join(repo, "docker-compose.yml"), CRLF(COMMITTED));
    // head, cat-file -s, cat-file blob run for real; the fourth call is the blob id.
    for (let i = 0; i < 3; i++) mockRunExec.mockImplementationOnce(realRunExec);
    mockRunExec.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1, killReason: "timeout" });
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.critical).toBe(true);
    expect(check.message).toContain("git could not say whether a checkout conversion explains it");
    expect(check.message).toContain("timeout");
  });

  it("a git that fails while hashing the working-tree file refuses", async () => {
    await commitComposeLf();
    await writeFile(join(repo, "docker-compose.yml"), CRLF(COMMITTED));
    for (let i = 0; i < 4; i++) mockRunExec.mockImplementationOnce(realRunExec);
    mockRunExec.mockResolvedValueOnce({
      stdout: "",
      stderr: "fatal: could not hash",
      exitCode: 128,
    });
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("git could not say whether a checkout conversion explains it");
    expect(check.message).toContain("could not hash");
  });

  it("a hash-object answer that is not an object id refuses", async () => {
    await commitComposeLf();
    await writeFile(join(repo, "docker-compose.yml"), CRLF(COMMITTED));
    for (let i = 0; i < 4; i++) mockRunExec.mockImplementationOnce(realRunExec);
    mockRunExec.mockResolvedValueOnce({ stdout: "not-an-id\n", stderr: "", exitCode: 0 });
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("git could not say whether a checkout conversion explains it");
  });

  it("a blob-id answer that is not an object id refuses", async () => {
    await commitComposeLf();
    await writeFile(join(repo, "docker-compose.yml"), CRLF(COMMITTED));
    for (let i = 0; i < 3; i++) mockRunExec.mockImplementationOnce(realRunExec);
    mockRunExec.mockResolvedValueOnce({ stdout: "garbage\n", stderr: "", exitCode: 0 });
    const { passed, check } = await gate(true);
    expect(passed).toBe(false);
    expect(check.message).toContain("git could not say whether a checkout conversion explains it");
  });

  it("asks git with the compose path, as a bare argument after --", async () => {
    await commitComposeLf();
    await writeFile(join(repo, "docker-compose.yml"), CRLF(COMMITTED));
    mockRunExec.mockClear();
    await checkComposeDrift(repo, "docker-compose.yml");
    const hash = mockRunExec.mock.calls.map(([, args]) => args).find((args) => args.includes("hash-object"));
    expect(hash).toEqual([
      "LC_ALL=C",
      "git",
      "hash-object",
      "--path=docker-compose.yml",
      "--",
      expect.stringMatching(/docker-compose\.yml$/),
    ]);
  });
});

describe("compose_drift through symlinked directories", { timeout: TIMEOUT_MS }, () => {
  async function commitLinkedLayout(): Promise<string> {
    await mkdir(join(repo, "real"));
    await writeFile(join(repo, "real", "c.yml"), COMMITTED);
    await symlink("real", join(repo, "link"));
    return commitAll(repo, "add compose behind a directory symlink");
  }
  const linked = { ...baseConfig, compose_file: "link/c.yml" };

  it("an unchanged file behind a committed directory symlink passes and says it was reached through a symlink", async () => {
    await commitLinkedLayout();
    const { passed, check } = await gate(false, linked);
    expect(passed).toBe(true);
    expect(check.message).toContain("reached through a symlink");
    expect(check.message).toContain("real/c.yml");
    expect(check.message).toContain("matches commit");
  });

  it("a drifted file behind a committed directory symlink is refused, force or not", async () => {
    await commitLinkedLayout();
    await writeFile(join(repo, "real", "c.yml"), PLANTED);
    for (const force of [false, true]) {
      const { passed, check } = await gate(force, linked);
      expect(passed).toBe(false);
      expect(check.critical).toBe(true);
      expect(check.message).toContain("reached through a symlink");
      expect(check.message).toContain("differs from commit");
      expect(check.message).toContain("`git diff -- real/c.yml`");
      expect(check.message).toContain("`git checkout -- real/c.yml`");
    }
  });

  it("an untracked file behind a directory symlink is a warning that names the symlink", async () => {
    await mkdir(join(repo, "real"));
    await writeFile(join(repo, "README"), "x\n");
    commitAll(repo, "readme");
    await writeFile(join(repo, "real", "c.yml"), PLANTED);
    await symlink("real", join(repo, "link"));
    const { passed, check } = await gate(false, linked);
    expect(passed).toBe(true);
    expect(check.message).toMatch(/^WARNING: link\/c\.yml \(reached through a symlink, resolved to real\/c\.yml\) is not tracked/);
  });

  it("a directory symlink that leads outside the checkout is a warning, not compared", async () => {
    await writeFile(join(repo, "README"), "x\n");
    commitAll(repo, "readme");
    const outside = resolve(root, "apps", "outside");
    await mkdir(outside);
    await writeFile(join(outside, "c.yml"), PLANTED);
    await symlink(outside, join(repo, "out"));
    const { passed, check } = await gate(false, { ...baseConfig, compose_file: "out/c.yml" });
    expect(passed).toBe(true);
    expect(check.message).toContain("leads outside the app checkout through a symlink");
  });

  it("a checkout reached through a symlinked app directory compares as before", async () => {
    await writeFile(join(repo, "docker-compose.yml"), COMMITTED);
    commitAll(repo, "add compose");
    const alias = resolve(root, "apps", "alias");
    await symlink(repo, alias);
    const equal = await gate(false, baseConfig, alias);
    expect(equal.passed).toBe(true);
    expect(equal.check.message).not.toContain("reached through a symlink");
    await writeFile(join(repo, "docker-compose.yml"), PLANTED);
    expect((await gate(true, baseConfig, alias)).passed).toBe(false);
  });

  it("a tracked file whose directory was removed is refused as missing", async () => {
    await mkdir(join(repo, "deploy"));
    await writeFile(join(repo, "deploy", "prod.yml"), COMMITTED);
    commitAll(repo, "add compose");
    await rm(join(repo, "deploy"), { recursive: true });
    const { passed, check } = await gate(true, { ...baseConfig, compose_file: "deploy/prod.yml" });
    expect(passed).toBe(false);
    expect(check.message).toContain("is missing from the working tree");
  });

  it("an untracked file in a directory that does not exist is a warning", async () => {
    await writeFile(join(repo, "README"), "x\n");
    commitAll(repo, "readme");
    const { passed, check } = await gate(true, { ...baseConfig, compose_file: "nodir/c.yml" });
    expect(passed).toBe(true);
    expect(check.message).toContain("is not tracked");
  });
});
