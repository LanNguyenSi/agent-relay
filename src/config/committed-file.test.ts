import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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

function gitCalls(): string[][] {
  return mockRunExec.mock.calls.filter(([command]) => command === "git").map(([, args]) => args);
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

  it("runs exactly two argv-only git cat-file calls, size first, both bounded", async () => {
    await readCommittedFile(repo, sha, ".relay.yml", { maxBytes: MAX });
    expect(mockRunExec.mock.calls).toEqual([
      ["git", ["cat-file", "-s", `${sha}:./.relay.yml`], repo, { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS }],
      [
        "git",
        ["cat-file", "blob", `${sha}:./.relay.yml`],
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
    await expect(readCommittedFile(repo, sha, "untracked.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "missing",
    });
  });

  it("neither committed nor on disk: missing", async () => {
    await expect(readCommittedFile(repo, sha, "nope.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "missing",
    });
  });

  it("staged but not committed: missing", async () => {
    await writeFile(join(repo, "staged.yml"), "name: staged\nhealth: /staged\n");
    git(repo, "add", "staged.yml");
    await expect(readCommittedFile(repo, sha, "staged.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "missing",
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
    ).resolves.toEqual({ kind: "missing" });
  });

  it("a directory that is not a git repository: missing", async () => {
    const plain = resolve(root, "plain");
    await mkdir(plain);
    await writeFile(join(plain, ".relay.yml"), COMMITTED);
    await expect(readCommittedFile(plain, sha, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "missing",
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
    await expect(readCommittedFile(repo, withDir, "dir.yml", { maxBytes: 4096 })).resolves.toEqual({
      kind: "unreadable",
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
      });
    });
  }

  it("a size query killed by its timeout is unreadable even with exit code 0", async () => {
    mockRunExec.mockResolvedValueOnce({ stdout: "10\n", stderr: "", exitCode: 0, killReason: "timeout" });
    await expect(readCommittedFile(root, SHA, ".relay.yml", { maxBytes: MAX })).resolves.toEqual({
      kind: "unreadable",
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
    });
  });
});

describe("resolveHeadCommit", { timeout: TIMEOUT_MS }, () => {
  it("returns the full SHA of the checked-out commit", async () => {
    const repo = await initRepo(root, "app");
    await writeFile(join(repo, "f"), "x\n");
    const sha = commitAll(repo, "first");
    mockRunExec.mockClear();

    await expect(resolveHeadCommit(repo)).resolves.toBe(sha);
    expect(mockRunExec.mock.calls).toEqual([
      ["git", ["rev-parse", "--verify", "HEAD"], repo, { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS }],
    ]);
  });

  it("returns null for a directory that is not a git repository", async () => {
    const plain = resolve(root, "plain");
    await mkdir(plain);
    await expect(resolveHeadCommit(plain)).resolves.toBeNull();
  });

  it("returns null for a repository without a commit", async () => {
    const repo = await initRepo(root, "empty");
    await expect(resolveHeadCommit(repo)).resolves.toBeNull();
  });

  it("returns null when git exits non-zero, even with a SHA on stdout", async () => {
    mockRunExec.mockResolvedValueOnce({
      stdout: "0123456789abcdef0123456789abcdef01234567\n",
      stderr: "",
      exitCode: 128,
    });
    await expect(resolveHeadCommit(root)).resolves.toBeNull();
  });

  for (const stdout of ["HEAD\n", "abc123\n", `${"0".repeat(64)}\n`, ""]) {
    it(`returns null when git prints ${JSON.stringify(stdout)} instead of a full SHA`, async () => {
      mockRunExec.mockResolvedValueOnce({ stdout, stderr: "", exitCode: 0 });
      await expect(resolveHeadCommit(root)).resolves.toBeNull();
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
      ["rev-parse", "--verify", "HEAD"],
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
