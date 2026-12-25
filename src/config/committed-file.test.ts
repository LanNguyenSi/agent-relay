import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Real git against repositories created under the OS temp directory. runExec
// is the real implementation wrapped in a spy, so the tests can assert both
// what git answered and which git commands ran (and which did not). The few
// outcomes real git cannot be made to produce on demand (a timeout, a size
// line that is not a number, a read cut off at the buffer cap) stub single
// calls.
vi.mock("../deploy/exec.js", async () => {
  const actual = await vi.importActual<typeof import("../deploy/exec.js")>("../deploy/exec.js");
  return { ...actual, runExec: vi.fn(actual.runExec) };
});

import { runExec } from "../deploy/exec.js";
import { COMPOSE_QUERY_TIMEOUT_MS } from "../deploy/timeouts.js";
import { isFullCommitSha, readCommittedFile, resolveHeadCommit } from "./committed-file.js";
import { GIT_EXCERPT_MAX_CHARS } from "./git-failure.js";
import {
  loadCommittedRelayConfig,
  loadHeadRelayConfig,
  loadRelayConfig,
  RelayConfigError,
  RELAY_CONFIG_MAX_BYTES,
} from "./relay.js";

const { runExec: realRunExec } = await vi.importActual<typeof import("../deploy/exec.js")>(
  "../deploy/exec.js",
);
const mockRunExec = vi.mocked(runExec);

// Setup commands only: the code under test runs git through runExec with the
// process environment. The identity and the config isolation keep the fixture
// commits independent of the machine's own git configuration.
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
    // A fixture git call that hangs must fail the test, not stall the run.
    timeout: 20_000,
    killSignal: "SIGKILL",
  }).trim();
}

function commitAll(repo: string, message: string): string {
  git(repo, "add", "-A");
  git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

async function initRepo(root: string, name: string): Promise<string> {
  const repo = resolve(root, name);
  await mkdir(repo, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "symbolic-ref", "HEAD", "refs/heads/main");
  return repo;
}

// git runs through `env LC_ALL=C git ...` so its messages are untranslated;
// this returns the git argv of those calls, the `env LC_ALL=C git` prefix cut off.
function gitCalls(): string[][] {
  return mockRunExec.mock.calls
    .filter(([command, args]) => command === "env" && args[0] === "LC_ALL=C" && args[1] === "git")
    .map(([, args]) => args.slice(2));
}

const MAX = 64;
const COMMITTED = "name: committed-app\nhealth: /committed\n";
const TIMEOUT_MS = 30_000;

let root: string;

beforeEach(async () => {
  mockRunExec.mockReset();
  mockRunExec.mockImplementation(realRunExec);
  root = await mkdtemp(resolve(tmpdir(), "agent-relay-committed-file-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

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

describe("isFullCommitSha", () => {
  it("accepts a full lowercase 40-hex id and nothing else", () => {
    expect(isFullCommitSha("0123456789abcdef0123456789abcdef01234567")).toBe(true);
    expect(isFullCommitSha("0123456789ABCDEF0123456789ABCDEF01234567")).toBe(false);
    expect(isFullCommitSha("0123456789abcdef0123456789abcdef0123456")).toBe(false);
    expect(isFullCommitSha("0123456789abcdef0123456789abcdef012345678")).toBe(false);
    expect(isFullCommitSha("HEAD")).toBe(false);
    expect(isFullCommitSha("")).toBe(false);
  });
});

describe("readCommittedFile (real git)", { timeout: TIMEOUT_MS }, () => {
  let repo: string;
  let sha: string;

  beforeEach(async () => {
    repo = await initRepo(root, "app");
    await writeFile(join(repo, ".relay.yml"), COMMITTED);
    sha = commitAll(repo, "add config");
    mockRunExec.mockClear();
  });

  it("reads the file as committed", async () => {
    await expect(readCommittedFile(repo, sha, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "content",
      content: COMMITTED,
    });
  });

  it("runs exactly two argv-only git cat-file calls under LC_ALL=C, size first, both bounded", async () => {
    await readCommittedFile(repo, sha, ".relay.yml", { maxBytes: MAX });
    expect(mockRunExec.mock.calls).toEqual([
      [
        "env",
        ["LC_ALL=C", "git", "cat-file", "-s", `${sha}:./.relay.yml`],
        repo,
        { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS },
      ],
      [
        "env",
        ["LC_ALL=C", "git", "cat-file", "blob", `${sha}:./.relay.yml`],
        repo,
        { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS, maxBufferBytes: MAX },
      ],
    ]);
  });

  // The four combinations of "in the commit" and "in the working tree": the
  // commit always decides, the working tree is never consulted.
  it("committed and edited in the working tree: returns the committed text", async () => {
    await writeFile(join(repo, ".relay.yml"), "name: planted\nhealth: /planted\n");
    await expect(readCommittedFile(repo, sha, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "content",
      content: COMMITTED,
    });
  });

  it("committed and deleted from the working tree: returns the committed text", async () => {
    await rm(join(repo, ".relay.yml"));
    await expect(readCommittedFile(repo, sha, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "content",
      content: COMMITTED,
    });
  });

  it("only in the working tree (untracked): missing", async () => {
    await writeFile(join(repo, "untracked.yml"), "name: planted\nhealth: /planted\n");
    await expect(readCommittedFile(repo, sha, "untracked.yml", { maxBytes: MAX })).resolves.toMatchObject({
      kind: "missing",
      failure: { kind: "unknown-object" },
    });
  });

  it("neither committed nor on disk: missing", async () => {
    await expect(readCommittedFile(repo, sha, "nope.yml", { maxBytes: MAX })).resolves.toMatchObject({
      kind: "missing",
      failure: { kind: "unknown-object" },
    });
  });

  it("staged but not committed: missing", async () => {
    await writeFile(join(repo, "staged.yml"), "name: staged\nhealth: /staged\n");
    git(repo, "add", "staged.yml");
    await expect(readCommittedFile(repo, sha, "staged.yml", { maxBytes: MAX })).resolves.toMatchObject({
      kind: "missing",
      failure: { kind: "unknown-object" },
    });
  });

  it("reads the version of the named commit, not of a later one", async () => {
    await writeFile(join(repo, ".relay.yml"), "name: second\nhealth: /second\n");
    const second = commitAll(repo, "change config");
    await expect(readCommittedFile(repo, sha, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "content",
      content: COMMITTED,
    });
    await expect(readCommittedFile(repo, second, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "content",
      content: "name: second\nhealth: /second\n",
    });
  });

  it("a well-formed SHA that names no commit in the repository: missing", async () => {
    await expect(
      readCommittedFile(repo, "0123456789abcdef0123456789abcdef01234567", ".relay.yml", { maxBytes: MAX }),
    ).resolves.toMatchObject({ kind: "missing", failure: { kind: "unknown-object" } });
  });

  it("a directory that is not a git repository: unreadable, named not-a-repository", async () => {
    const plain = resolve(root, "plain");
    await mkdir(plain);
    await writeFile(join(plain, ".relay.yml"), COMMITTED);
    await expect(readCommittedFile(plain, sha, ".relay.yml", { maxBytes: MAX })).resolves.toMatchObject({
      kind: "unreadable",
      failure: { kind: "not-a-repository" },
    });
  });

  it("resolves the path relative to the directory, not to the repository root", async () => {
    await mkdir(join(repo, "nested"));
    await writeFile(join(repo, "nested", ".relay.yml"), "name: nested\nhealth: /nested\n");
    const withNested = commitAll(repo, "add nested config");
    await expect(
      readCommittedFile(join(repo, "nested"), withNested, ".relay.yml", { maxBytes: MAX }),
    ).resolves.toEqual({ kind: "content", content: "name: nested\nhealth: /nested\n" });
  });

  it("accepts an object of exactly maxBytes", async () => {
    await writeFile(join(repo, "exact.yml"), "a".repeat(MAX));
    const withExact = commitAll(repo, "add exact");
    await expect(readCommittedFile(repo, withExact, "exact.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "content",
      content: "a".repeat(MAX),
    });
  });

  it("refuses an object of maxBytes + 1 from its size alone, without reading it", async () => {
    await writeFile(join(repo, "over.yml"), "a".repeat(MAX + 1));
    const withOver = commitAll(repo, "add over");
    mockRunExec.mockClear();

    await expect(readCommittedFile(repo, withOver, "over.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "too_large",
    });
    expect(gitCalls()).toEqual([["cat-file", "-s", `${withOver}:./over.yml`]]);
  });

  it("refuses a directory at the path as unreadable", async () => {
    await mkdir(join(repo, "dir.yml"));
    await writeFile(join(repo, "dir.yml", "inner"), "x\n");
    const withDir = commitAll(repo, "add dir");
    // A cap well above git's one-line error: the buffer cap of the read also
    // bounds stderr, and a cap below that line would report too_large instead.
    await expect(readCommittedFile(repo, withDir, "dir.yml", { maxBytes: 4096 })).resolves.toMatchObject({
      kind: "unreadable",
      failure: { kind: "other" },
    });
  });

  it("returns the link text of a committed symlink and never its target's content", async () => {
    const target = resolve(root, "host-secret.yml");
    await writeFile(target, "name: leaked-name\nhealth: /leaked\n");
    await symlink(target, join(repo, "link.yml"));
    const withLink = commitAll(repo, "add symlink");

    const outcome = await readCommittedFile(repo, withLink, "link.yml", { maxBytes: 4096 });
    expect(outcome).toEqual({ kind: "content", content: target });
  });
});

describe("readCommittedFile: revision shape", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const refused = [
    "HEAD",
    "main",
    "HEAD~1",
    "refs/heads/main",
    SHA.slice(0, 7),
    SHA.slice(0, 39),
    `${SHA}0`,
    SHA.toUpperCase(),
    `${SHA}\n`,
    ` ${SHA}`,
    `${SHA}^`,
    `${SHA}:../other`,
    "g".repeat(40),
    "0".repeat(64),
    "--help",
    "-s",
    "",
  ];

  for (const rev of refused) {
    it(`refuses ${JSON.stringify(rev)} before git runs`, async () => {
      await expect(readCommittedFile(root, rev, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
        kind: "invalid_rev",
      });
      expect(mockRunExec).not.toHaveBeenCalled();
    });
  }
});

describe("readCommittedFile: git answers that real git does not give on demand", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const ok = (stdout: string) => ({ stdout, stderr: "", exitCode: 0 });

  it("a size query killed by its timeout is unreadable, and nothing is read", async () => {
    mockRunExec.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1, killReason: "timeout" });
    await expect(readCommittedFile(root, SHA, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "unreadable",
      failure: { kind: "timeout", excerpt: "" },
    });
    expect(mockRunExec).toHaveBeenCalledTimes(1);
  });

  for (const sizeLine of ["", "abc\n", "12 34\n", "-5\n", "1e3\n", "0x10\n"]) {
    it(`a size line of ${JSON.stringify(sizeLine)} is unreadable, and nothing is read`, async () => {
      mockRunExec.mockResolvedValueOnce(ok(sizeLine));
      await expect(readCommittedFile(root, SHA, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
        kind: "unreadable",
      });
      expect(mockRunExec).toHaveBeenCalledTimes(1);
    });
  }

  it("a size far beyond the number range is too large, and nothing is read", async () => {
    mockRunExec.mockResolvedValueOnce(ok(`${"9".repeat(400)}\n`));
    await expect(readCommittedFile(root, SHA, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "too_large",
    });
    expect(mockRunExec).toHaveBeenCalledTimes(1);
  });

  it("a read cut off at the buffer cap is too large", async () => {
    mockRunExec
      .mockResolvedValueOnce(ok("10\n"))
      .mockResolvedValueOnce({ stdout: "a".repeat(MAX), stderr: "", exitCode: 1, killReason: "maxbuffer" });
    await expect(readCommittedFile(root, SHA, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "too_large",
    });
  });

  // The kill decides on its own: a killed read is not content even if the
  // exit code were 0, so both forms of the answer are checked.
  for (const exitCode of [1, 0]) {
    it(`a read killed by its timeout is unreadable (exit code ${exitCode})`, async () => {
      mockRunExec
        .mockResolvedValueOnce(ok("10\n"))
        .mockResolvedValueOnce({ stdout: "partial", stderr: "", exitCode, killReason: "timeout" });
      await expect(readCommittedFile(root, SHA, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
        kind: "unreadable",
        failure: { kind: "timeout", excerpt: "" },
      });
    });
  }

  it("a size query killed by its timeout is unreadable even with exit code 0", async () => {
    mockRunExec.mockResolvedValueOnce({ stdout: "10\n", stderr: "", exitCode: 0, killReason: "timeout" });
    await expect(readCommittedFile(root, SHA, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "unreadable",
      failure: { kind: "timeout", excerpt: "" },
    });
    expect(mockRunExec).toHaveBeenCalledTimes(1);
  });

  it("a read cut off at the buffer cap is too large even with exit code 0", async () => {
    mockRunExec
      .mockResolvedValueOnce(ok("10\n"))
      .mockResolvedValueOnce({ stdout: "a".repeat(MAX), stderr: "", exitCode: 0, killReason: "maxbuffer" });
    await expect(readCommittedFile(root, SHA, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "too_large",
    });
  });

  it("a read that exits non-zero is unreadable, whatever it printed", async () => {
    mockRunExec
      .mockResolvedValueOnce(ok("10\n"))
      .mockResolvedValueOnce({ stdout: "name: x\nhealth: /h\n", stderr: "fatal: bad file", exitCode: 128 });
    await expect(readCommittedFile(root, SHA, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "unreadable",
      failure: { kind: "other", excerpt: "fatal: bad file" },
    });
  });
});

describe("resolveHeadCommit", { timeout: TIMEOUT_MS }, () => {
  it("returns the full SHA of the checked-out commit", async () => {
    const repo = await initRepo(root, "app");
    await writeFile(join(repo, "f"), "x\n");
    const sha = commitAll(repo, "first");
    mockRunExec.mockClear();

    await expect(resolveHeadCommit(repo)).resolves.toEqual({ kind: "sha", sha });
    expect(mockRunExec.mock.calls).toEqual([
      [
        "env",
        ["LC_ALL=C", "git", "rev-parse", "--verify", "-q", "HEAD"],
        repo,
        { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS },
      ],
    ]);
  });

  it("names a directory that is not a git repository", async () => {
    const plain = resolve(root, "plain");
    await mkdir(plain);
    await expect(resolveHeadCommit(plain)).resolves.toMatchObject({
      kind: "failed",
      failure: { kind: "not-a-repository", excerpt: expect.stringContaining("not a git repository") },
    });
  });

  it("names a repository without a commit by exit status, with no message to read", async () => {
    const repo = await initRepo(root, "empty");
    await expect(resolveHeadCommit(repo)).resolves.toEqual({
      kind: "failed",
      failure: { kind: "no-head", excerpt: "" },
    });
  });

  it("names a repository owned by another user as dubious ownership", async () => {
    const repo = await initRepo(root, "owned");
    await writeFile(join(repo, "f"), "x\n");
    commitAll(repo, "first");
    // git's own switch for exactly this refusal; a fixture cannot chown to another user.
    await asAnotherOwner(async () => {
      await expect(resolveHeadCommit(repo)).resolves.toMatchObject({
        kind: "failed",
        failure: { kind: "dubious-ownership", excerpt: expect.stringContaining("dubious ownership") },
      });
    });
  });

  it("names a git that was killed by its timeout, whatever the exit status", async () => {
    mockRunExec.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1, killReason: "timeout" });
    await expect(resolveHeadCommit(root)).resolves.toEqual({
      kind: "failed",
      failure: { kind: "timeout", excerpt: "" },
    });
  });

  it("does not take exit status 1 for an empty checkout when git printed a message", async () => {
    mockRunExec.mockResolvedValueOnce({ stdout: "", stderr: "spawn env ENOENT", exitCode: 1 });
    await expect(resolveHeadCommit(root)).resolves.toEqual({
      kind: "failed",
      failure: { kind: "other", excerpt: "spawn env ENOENT" },
    });
  });

  it("names any other non-zero exit as other, even with a SHA on stdout", async () => {
    mockRunExec.mockResolvedValueOnce({
      stdout: "0123456789abcdef0123456789abcdef01234567\n",
      stderr: "fatal: something else",
      exitCode: 128,
    });
    await expect(resolveHeadCommit(root)).resolves.toEqual({
      kind: "failed",
      failure: { kind: "other", excerpt: "fatal: something else" },
    });
  });

  for (const stdout of ["HEAD\n", "abc123\n", `${"0".repeat(64)}\n`, ""]) {
    it(`fails when git prints ${JSON.stringify(stdout)} instead of a full SHA`, async () => {
      mockRunExec.mockResolvedValueOnce({ stdout, stderr: "", exitCode: 0 });
      await expect(resolveHeadCommit(root)).resolves.toMatchObject({
        kind: "failed",
        failure: { kind: "other" },
      });
    });
  }
});

describe("loadCommittedRelayConfig (real git)", { timeout: TIMEOUT_MS }, () => {
  const COMMITTED_CONFIG = [
    "name: committed-app",
    "health: /committed",
    "pre_update:",
    "  - echo committed-pre",
    "post_update:",
    "  - echo committed-post",
    "",
  ].join("\n");
  const PLANTED_CONFIG = [
    "name: planted-app",
    "health: /planted",
    "command: touch PLANTED-command",
    "pre_update:",
    "  - touch PLANTED-pre",
    "post_update:",
    "  - touch PLANTED-post",
    "",
  ].join("\n");

  let appsDir: string;
  let repo: string;

  beforeEach(async () => {
    appsDir = resolve(root, "apps");
    repo = await initRepo(appsDir, "my-app");
  });

  it("returns the committed hooks while the working tree holds planted ones", async () => {
    await writeFile(join(repo, ".relay.yml"), COMMITTED_CONFIG);
    const sha = commitAll(repo, "add config");
    await writeFile(join(repo, ".relay.yml"), PLANTED_CONFIG);

    const committed = await loadCommittedRelayConfig(repo, sha);
    expect(committed.name).toBe("committed-app");
    expect(committed.health).toBe("/committed");
    expect(committed.command).toBeUndefined();
    expect(committed.pre_update).toEqual(["echo committed-pre"]);
    expect(committed.post_update).toEqual(["echo committed-post"]);

    // The working-tree loader (list, detail, logs) still sees the file on disk.
    const workingTree = await loadRelayConfig(repo);
    expect(workingTree.name).toBe("planted-app");
    expect(workingTree.pre_update).toEqual(["touch PLANTED-pre"]);
  });

  it("still loads the committed config when the working-tree file was deleted", async () => {
    await writeFile(join(repo, ".relay.yml"), COMMITTED_CONFIG);
    const sha = commitAll(repo, "add config");
    await rm(join(repo, ".relay.yml"));

    await expect(loadCommittedRelayConfig(repo, sha)).resolves.toMatchObject({ name: "committed-app" });
    await expect(loadRelayConfig(repo)).rejects.toThrow(/No \.relay\.yml found/);
  });

  it("refuses an untracked .relay.yml as not committed, without quoting it", async () => {
    await writeFile(join(repo, "README"), "x\n");
    const sha = commitAll(repo, "no config");
    await writeFile(join(repo, ".relay.yml"), PLANTED_CONFIG);

    const err = await loadCommittedRelayConfig(repo, sha).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RelayConfigError);
    const message = (err as RelayConfigError).message;
    expect(message).toMatch(/not committed/);
    expect(message).toContain(sha.slice(0, 12));
    expect(message).not.toContain("PLANTED");
    expect(message).not.toContain("planted-app");

    // The working tree view is unchanged: the file on disk is a valid config.
    await expect(loadRelayConfig(repo)).resolves.toMatchObject({ name: "planted-app" });
  });

  it("refuses a staged but uncommitted .relay.yml as not committed", async () => {
    await writeFile(join(repo, "README"), "x\n");
    const sha = commitAll(repo, "no config");
    await writeFile(join(repo, ".relay.yml"), PLANTED_CONFIG);
    git(repo, "add", ".relay.yml");

    await expect(loadCommittedRelayConfig(repo, sha)).rejects.toThrow(/not committed/);
  });

  it("refuses when neither the commit nor the working tree has a .relay.yml", async () => {
    await writeFile(join(repo, "README"), "x\n");
    const sha = commitAll(repo, "no config");
    await expect(loadCommittedRelayConfig(repo, sha)).rejects.toThrow(/not committed/);
  });

  for (const rev of ["HEAD", "refs/heads/injected-ref", "abc1234", "--help"]) {
    it(`refuses the revision ${JSON.stringify(rev)} before git runs, without echoing it`, async () => {
      await writeFile(join(repo, ".relay.yml"), COMMITTED_CONFIG);
      commitAll(repo, "add config");
      mockRunExec.mockClear();

      const err = await loadCommittedRelayConfig(repo, rev).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(RelayConfigError);
      expect((err as RelayConfigError).message).toMatch(/not a full 40-character commit SHA/);
      expect((err as RelayConfigError).message).not.toContain("injected-ref");
      expect(mockRunExec).not.toHaveBeenCalled();
    });
  }

  it("refuses a committed .relay.yml over 256 KiB from its size, without reading it", async () => {
    const valid = "name: big\nhealth: /h\n";
    const padding = "#".repeat(RELAY_CONFIG_MAX_BYTES + 1 - valid.length - 1) + "\n";
    await writeFile(join(repo, ".relay.yml"), valid + padding);
    const sha = commitAll(repo, "add oversize config");
    mockRunExec.mockClear();

    await expect(loadCommittedRelayConfig(repo, sha)).rejects.toThrow(/larger than 256 KiB/);
    expect(gitCalls()).toEqual([["cat-file", "-s", `${sha}:./.relay.yml`]]);
  });

  it("accepts a committed .relay.yml of exactly 256 KiB", async () => {
    const valid = "name: big\nhealth: /h\n";
    const content = valid + "#".repeat(RELAY_CONFIG_MAX_BYTES - valid.length - 1) + "\n";
    expect(Buffer.byteLength(content)).toBe(RELAY_CONFIG_MAX_BYTES);
    await writeFile(join(repo, ".relay.yml"), content);
    const sha = commitAll(repo, "add config at the cap");

    await expect(loadCommittedRelayConfig(repo, sha)).resolves.toMatchObject({ name: "big" });
  });

  it("refuses a directory named .relay.yml in the commit", async () => {
    await mkdir(join(repo, ".relay.yml"));
    await writeFile(join(repo, ".relay.yml", "inner"), "x\n");
    const sha = commitAll(repo, "add dir");
    await expect(loadCommittedRelayConfig(repo, sha)).rejects.toThrow(/not a regular file in that commit/);
  });

  it("does not follow a committed .relay.yml symlink to a host file", async () => {
    const target = resolve(root, "host-secret.yml");
    await writeFile(target, "name: leaked-name\nhealth: /leaked\n");
    await symlink(target, join(repo, ".relay.yml"));
    const sha = commitAll(repo, "add symlinked config");

    const err = await loadCommittedRelayConfig(repo, sha).then(
      (config) => config,
      (e: unknown) => e,
    );
    // The object holds the link text (a path, so a YAML scalar), never the
    // target's content: the load fails as an invalid config.
    expect(err).toBeInstanceOf(RelayConfigError);
    expect((err as RelayConfigError).message).not.toContain("leaked-name");
  });

  it("reports committed invalid YAML with line and column but not the file text", async () => {
    await writeFile(join(repo, ".relay.yml"), "name: app\nhealth: [secretmarker\n");
    const sha = commitAll(repo, "add broken config");

    const err = await loadCommittedRelayConfig(repo, sha).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RelayConfigError);
    expect((err as RelayConfigError).message).toMatch(/line \d+, column \d+/);
    expect((err as RelayConfigError).message).not.toContain("secretmarker");
  });

  it("applies the compose_file containment check to the committed config", async () => {
    await writeFile(
      join(repo, ".relay.yml"),
      "name: app\nhealth: /h\ncompose_file: ../../outside/docker-compose.yml\n",
    );
    const sha = commitAll(repo, "add escaping config");
    await expect(loadCommittedRelayConfig(repo, sha)).rejects.toThrow(/outside the apps directory/);
  });
});

describe("loadHeadRelayConfig (real git)", { timeout: TIMEOUT_MS }, () => {
  let repo: string;

  beforeEach(async () => {
    repo = await initRepo(resolve(root, "apps"), "my-app");
  });

  it("loads the config of the checked-out commit and follows HEAD to the next one", async () => {
    await writeFile(join(repo, ".relay.yml"), "name: first\nhealth: /first\n");
    const first = commitAll(repo, "first");
    mockRunExec.mockClear();
    await expect(loadHeadRelayConfig(repo)).resolves.toMatchObject({ name: "first" });
    expect(gitCalls()).toEqual([
      ["rev-parse", "--verify", "-q", "HEAD"],
      ["cat-file", "-s", `${first}:./.relay.yml`],
      ["cat-file", "blob", `${first}:./.relay.yml`],
    ]);

    await writeFile(join(repo, ".relay.yml"), "name: second\nhealth: /second\n");
    commitAll(repo, "second");
    await expect(loadHeadRelayConfig(repo)).resolves.toMatchObject({ name: "second" });

    git(repo, "reset", "-q", "--hard", first);
    await expect(loadHeadRelayConfig(repo)).resolves.toMatchObject({ name: "first" });
  });

  it("ignores an uncommitted edit of .relay.yml", async () => {
    await writeFile(join(repo, ".relay.yml"), "name: committed\nhealth: /h\n");
    commitAll(repo, "add config");
    await writeFile(join(repo, ".relay.yml"), "name: planted\nhealth: /h\npre_update:\n  - touch PLANTED\n");

    const config = await loadHeadRelayConfig(repo);
    expect(config.name).toBe("committed");
    expect(config.pre_update).toEqual([]);
  });

  it("refuses a directory that is not a git checkout, even with a valid .relay.yml on disk", async () => {
    const plain = resolve(root, "apps", "plain-app");
    await mkdir(plain, { recursive: true });
    await writeFile(join(plain, ".relay.yml"), "name: plain\nhealth: /h\n");

    await expect(loadHeadRelayConfig(plain)).rejects.toThrow(RelayConfigError);
    await expect(loadHeadRelayConfig(plain)).rejects.toThrow(/could not name the checked-out commit/);
  });

  it("refuses a repository without a commit", async () => {
    await writeFile(join(repo, ".relay.yml"), "name: uncommitted\nhealth: /h\n");
    await expect(loadHeadRelayConfig(repo)).rejects.toThrow(/could not name the checked-out commit/);
  });
});

// What a deployer reads when the committed `.relay.yml` cannot be loaded: the
// message names the failure kind and carries git's own words as a bounded,
// escaped, single-line excerpt. Real git where it can be made to fail on
// demand, a stubbed answer for the rest.
describe("load errors name the git failure kind", { timeout: TIMEOUT_MS }, () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const EXCERPT_AT = "git said: ";

  async function messageOf(promise: Promise<unknown>): Promise<string> {
    const err = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RelayConfigError);
    return (err as RelayConfigError).message;
  }

  function excerptOf(message: string): string {
    const at = message.indexOf(EXCERPT_AT);
    expect(at).toBeGreaterThan(-1);
    return message.slice(at + EXCERPT_AT.length);
  }

  let repo: string;

  beforeEach(async () => {
    repo = await initRepo(resolve(root, "apps"), "my-app");
  });

  it("no HEAD: a checkout without a commit", async () => {
    await writeFile(join(repo, ".relay.yml"), "name: uncommitted\nhealth: /h\n");
    const message = await messageOf(loadHeadRelayConfig(repo));
    expect(message).toContain("no-head (the checkout has no commit yet)");
    expect(message).not.toContain(EXCERPT_AT);
  });

  it("unknown object: the path is not in the commit, with git's own words", async () => {
    await writeFile(join(repo, "README"), "x\n");
    const sha = commitAll(repo, "no config");
    const message = await messageOf(loadCommittedRelayConfig(repo, sha));
    expect(message).toContain("unknown-object");
    expect(excerptOf(message)).toMatch(/^fatal: path '\.relay\.yml' (does not exist in|exists on disk, but not in) /);
  });

  it("dubious ownership: a checkout owned by another user", async () => {
    await writeFile(join(repo, ".relay.yml"), "name: owned\nhealth: /h\n");
    commitAll(repo, "add config");
    await asAnotherOwner(async () => {
      const message = await messageOf(loadHeadRelayConfig(repo));
      expect(message).toContain("dubious-ownership");
      expect(excerptOf(message)).toContain("fatal: detected dubious ownership in repository at");
    });
  });

  // docs/operations.md says what a deploy prints for a checkout git refuses
  // as dubious; the text the code produces must be the text the doc quotes.
  it("dubious ownership: the text docs/operations.md quotes is the text the deploy path prints", async () => {
    await writeFile(join(repo, ".relay.yml"), "name: owned\nhealth: /h\n");
    commitAll(repo, "add config");
    const message = await asAnotherOwner(() => messageOf(loadHeadRelayConfig(repo)));
    const quoted = message.slice(0, message.indexOf(EXCERPT_AT) + EXCERPT_AT.length).replace(repo, "<dir>");
    const operations = await readFile(
      fileURLToPath(new URL("../../docs/operations.md", import.meta.url)),
      "utf8",
    );
    expect(quoted).toMatch(/^Cannot read \.relay\.yml from a commit in <dir>: git could not name the checked-out commit: dubious-ownership \(/);
    expect(operations).toContain(quoted);
    expect(operations).toContain(`${EXCERPT_AT}fatal: detected dubious ownership in repository at '<dir>'`);
    expect(excerptOf(message)).toContain("fatal: detected dubious ownership in repository at '");
  });

  it("not a repository: a plain directory", async () => {
    const plain = resolve(root, "apps", "plain-app");
    await mkdir(plain, { recursive: true });
    const message = await messageOf(loadHeadRelayConfig(plain));
    expect(message).toContain("not-a-repository");
    expect(excerptOf(message)).toContain("not a git repository");
  });

  it("timeout: git killed while naming the commit", async () => {
    mockRunExec.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1, killReason: "timeout" });
    const message = await messageOf(loadHeadRelayConfig(repo));
    expect(message).toContain("timeout (git did not answer within 30 seconds)");
  });

  it("timeout: git killed while reading the committed file", async () => {
    mockRunExec.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1, killReason: "timeout" });
    const message = await messageOf(loadCommittedRelayConfig(repo, SHA));
    expect(message).toContain("timeout (git did not answer within 30 seconds)");
  });

  it("other: an unrecognised failure of the commit lookup", async () => {
    mockRunExec.mockResolvedValueOnce({ stdout: "", stderr: "fatal: something unexpected\n", exitCode: 128 });
    const message = await messageOf(loadHeadRelayConfig(repo));
    expect(message).toContain("other (git failed)");
    expect(excerptOf(message)).toBe("fatal: something unexpected");
  });

  it("other: an unrecognised failure of the file read", async () => {
    mockRunExec.mockResolvedValueOnce({ stdout: "", stderr: "fatal: something unexpected\n", exitCode: 128 });
    const message = await messageOf(loadCommittedRelayConfig(repo, SHA));
    expect(message).toContain("other (git failed)");
    expect(excerptOf(message)).toBe("fatal: something unexpected");
  });

  it("an stderr with a line break, an escape sequence and 10 KiB of text gives one line within the bound", async () => {
    const stderr = `fatal: first line\n\u001b[31mred\u001b[0m\r\n${"x".repeat(10 * 1024)}\n`;
    mockRunExec.mockResolvedValueOnce({ stdout: "", stderr, exitCode: 128 });
    const message = await messageOf(loadHeadRelayConfig(repo));

    // eslint-disable-next-line no-control-regex
    expect(message).not.toMatch(/[\u0000-\u001f\u007f]/);
    const excerpt = excerptOf(message);
    expect(excerpt.length).toBeLessThanOrEqual(GIT_EXCERPT_MAX_CHARS);
    expect(excerpt.startsWith("fatal: first line\\n\\x1b[31mred\\x1b[0m\\r\\nxxx")).toBe(true);
    expect(excerpt.endsWith("...")).toBe(true);
    expect(message.length).toBeLessThan(repo.length + 600);
  });
});
