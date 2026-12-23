/**
 * End to end over a real git checkout: what a deploy and a rollback execute
 * comes from the commit, not from the working tree.
 *
 * Real services, real engine, real config loaders and real `git` (rev-parse,
 * cat-file, pull, reset) against repositories created under the OS temp
 * directory. Only three things are stubbed: `docker` (answers like a healthy
 * stack), `runShell` (records the command and runs nothing, so a planted hook
 * that slipped through would be visible but harmless), and the pre-flight
 * battery (always passes, which also stands in for a forced deploy over a
 * dirty tree).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** The git argv of a call, with the `env LC_ALL=C git` prefix cut off; undefined when the call is not git. */
const gitArgv = vi.hoisted(() => (command: string, args: string[]): string[] | undefined => {
  if (command === "git") return args;
  if (command === "env" && args[0] === "LC_ALL=C" && args[1] === "git") return args.slice(2);
  return undefined;
});

const hooks = vi.hoisted(() => ({
  /** Runs right after a real git command returned, before the caller sees its result. */
  afterGit: undefined as undefined | ((args: string[], cwd: string) => Promise<void>),
}));

vi.mock("../deploy/exec.js", async () => {
  const actual = await vi.importActual<typeof import("../deploy/exec.js")>("../deploy/exec.js");
  const ok = (stdout: string) => ({ stdout, stderr: "", exitCode: 0 });
  return {
    ...actual,
    runExec: vi.fn(async (command: string, args: string[], cwd: string, opts?: import("../deploy/exec.js").ExecOptions) => {
      // The relay's read-only git queries run as `env LC_ALL=C git ...`.
      const gitArgs = gitArgv(command, args);
      if (gitArgs !== undefined) {
        const result = await actual.runExec(command, args, cwd, opts);
        await hooks.afterGit?.(gitArgs, cwd);
        return result;
      }
      if (command === "docker") {
        if (args.includes("--services")) return ok("app\n");
        if (args.includes("node") && args.includes("-e")) return ok("HTTP_STATUS=200\n");
        return ok("ok");
      }
      throw new Error(`unexpected command in this test: ${command}`);
    }),
    runShell: vi.fn(async () => ok("ok")),
  };
});

vi.mock("../deploy/preflight.js", async () => {
  const actual = await vi.importActual<typeof import("../deploy/preflight.js")>("../deploy/preflight.js");
  return { ...actual, runPreflightChecks: vi.fn(async () => ({ passed: true, checks: [] })) };
});

import { deployApp, deployAppStreaming, getAppDetail, listApps, rollbackApp } from "./apps.js";
import { env } from "../config/env.js";
import { RelayConfigError } from "../config/relay.js";
import { runExec, runShell } from "../deploy/exec.js";
import { resetOperationLockForTests } from "../deploy/engine.js";

const mockRunExec = vi.mocked(runExec);
const mockRunShell = vi.mocked(runShell);

const TIMEOUT_MS = 60_000;

// Fixture commits are made with a fixed identity and without the machine's
// git configuration.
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

function relayYml(fields: {
  health?: string;
  compose_file?: string;
  command?: string;
  pre_update?: string[];
  post_update?: string[];
}): string {
  const lines = ["name: myapp", `health: ${fields.health ?? "/health"}`];
  if (fields.compose_file) lines.push(`compose_file: ${fields.compose_file}`);
  if (fields.command) lines.push(`command: ${fields.command}`);
  for (const key of ["pre_update", "post_update"] as const) {
    const values = fields[key];
    if (values && values.length > 0) {
      lines.push(`${key}:`);
      for (const value of values) lines.push(`  - ${value}`);
    }
  }
  return lines.join("\n") + "\n";
}

const PLANTED = relayYml({
  health: "/planted-health",
  compose_file: "planted-compose.yml",
  pre_update: ["touch PLANTED-pre"],
  post_update: ["touch PLANTED-post"],
});
const PLANTED_COMMAND = relayYml({ command: "touch PLANTED-command" });

function shellCommands(): string[] {
  return mockRunShell.mock.calls.map(([command]) => command);
}

function gitSubcommands(): string[] {
  return mockRunExec.mock.calls.flatMap(([command, args]) => {
    const gitArgs = gitArgv(command, args);
    return gitArgs === undefined ? [] : [gitArgs[0]!];
  });
}

function composeFilesUsed(): string[] {
  return mockRunExec.mock.calls
    .filter(([command, args]) => command === "docker" && args.includes("compose"))
    .map(([, args]) => args[args.indexOf("-f") + 1]!);
}

describe("deploy and rollback over a real git checkout", { timeout: TIMEOUT_MS }, () => {
  let root: string;
  let seed: string;
  let appDir: string;
  let originalAppsDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  // The relay's own git calls (pull included) run with the process
  // environment; keep the machine's git configuration out of them.
  beforeAll(() => {
    for (const [key, value] of [
      ["GIT_CONFIG_GLOBAL", "/dev/null"],
      ["GIT_CONFIG_NOSYSTEM", "1"],
      ["GIT_TERMINAL_PROMPT", "0"],
    ] as const) {
      savedEnv[key] = process.env[key];
      process.env[key] = value;
    }
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /**
   * `seed` is where the test authors commits, `origin.git` is the remote the
   * app pulls from, and `apps/myapp` is the checkout the relay deploys.
   */
  async function createApp(firstCommit: Record<string, string>): Promise<string> {
    seed = resolve(root, "seed");
    await mkdir(seed, { recursive: true });
    git(seed, "init", "-q");
    git(seed, "symbolic-ref", "HEAD", "refs/heads/main");
    for (const [name, content] of Object.entries(firstCommit)) await writeFile(join(seed, name), content);
    const first = commitAll(seed, "first");
    const origin = resolve(root, "origin.git");
    git(root, "clone", "-q", "--bare", seed, origin);
    git(seed, "remote", "add", "origin", origin);
    const apps = resolve(root, "apps");
    await mkdir(apps, { recursive: true });
    git(apps, "clone", "-q", origin, "myapp");
    appDir = await realpath(resolve(apps, "myapp"));
    env.APPS_DIR = apps;
    return first;
  }

  async function publish(files: Record<string, string>, message: string): Promise<string> {
    for (const [name, content] of Object.entries(files)) await writeFile(join(seed, name), content);
    const sha = commitAll(seed, message);
    git(seed, "push", "-q", "origin", "main");
    return sha;
  }

  beforeEach(async () => {
    root = await mkdtemp(resolve(tmpdir(), "agent-relay-committed-deploy-"));
    originalAppsDir = env.APPS_DIR;
    hooks.afterGit = undefined;
    resetOperationLockForTests();
    mockRunExec.mockClear();
    mockRunShell.mockClear();
  });

  afterEach(async () => {
    hooks.afterGit = undefined;
    env.APPS_DIR = originalAppsDir;
    resetOperationLockForTests();
    await rm(root, { recursive: true, force: true });
  });

  it("runs the committed pre_update and post_update while an edited, uncommitted .relay.yml sits in the working tree", async () => {
    const first = await createApp({
      ".relay.yml": relayYml({ pre_update: ["echo committed-pre"], post_update: ["echo committed-post"] }),
      "app.txt": "v1\n",
    });
    const second = await publish({ "app.txt": "v2\n" }, "second");
    await writeFile(join(appDir, ".relay.yml"), PLANTED);

    const result = await deployApp("myapp");

    expect(result.success).toBe(true);
    expect(result.commitBefore).toBe(first);
    expect(result.commitAfter).toBe(second);
    expect(shellCommands()).toEqual(["echo committed-pre", "echo committed-post"]);
    expect(new Set(composeFilesUsed())).toEqual(new Set(["docker-compose.yml"]));
    // The planted file was there for the whole deploy and still is.
    expect(await readFile(join(appDir, ".relay.yml"), "utf8")).toBe(PLANTED);
    expect(await readFile(join(appDir, "app.txt"), "utf8")).toBe("v2\n");
  });

  it("takes post_update from the pulled commit, and ignores a .relay.yml planted right after the pull", async () => {
    await createApp({
      ".relay.yml": relayYml({ pre_update: ["echo committed-pre-v1"], post_update: ["echo committed-post-v1"] }),
    });
    await publish(
      {
        ".relay.yml": relayYml({
          health: "/health-v2",
          compose_file: "compose.v2.yml",
          pre_update: ["echo committed-pre-v2"],
          post_update: ["echo committed-post-v2"],
        }),
      },
      "second",
    );
    hooks.afterGit = async (args, cwd) => {
      if (args[0] === "pull") await writeFile(join(cwd, ".relay.yml"), PLANTED);
    };

    const result = await deployAppStreaming("myapp");

    expect(result.success).toBe(true);
    // pre_update from the commit checked out before the pull, post_update
    // from the pulled one; nothing from the file planted in between.
    expect(shellCommands()).toEqual(["echo committed-pre-v1", "echo committed-post-v2"]);
    expect(new Set(composeFilesUsed())).toEqual(new Set(["compose.v2.yml"]));
    const probe = mockRunExec.mock.calls.find(
      ([command, args]) => command === "docker" && args.includes("node") && args.includes("-e"),
    );
    expect(probe?.[1].at(-1) ?? "").toContain("/health-v2");
    expect(await readFile(join(appDir, ".relay.yml"), "utf8")).toBe(PLANTED);
  });

  // The config is read from the commit first; HEAD is broken right after, so
  // only the engine's own commit read fails, with real git's answer.
  it("stops at read commit, before any hook or pull, when git cannot read HEAD at the start of a deploy", async () => {
    await createApp({ ".relay.yml": relayYml({ pre_update: ["echo committed-pre"] }) });
    hooks.afterGit = async (args, cwd) => {
      if (args.includes("--abbrev-ref")) await writeFile(join(cwd, ".git", "HEAD"), "ref: refs/heads/gone\n");
    };

    const result = await deployApp("myapp");

    expect(result.success).toBe(false);
    expect(result.steps.map((s) => s.name)).toEqual(["read commit"]);
    expect(result.steps[0]!.output).toContain("git rev-parse exited with status 128: fatal: ambiguous argument 'HEAD'");
    expect(shellCommands()).toEqual([]);
    expect(gitSubcommands()).not.toContain("pull");
    expect(mockRunExec.mock.calls.filter(([command]) => command === "docker")).toEqual([]);
  });

  it("command mode: runs the committed command, not the planted one", async () => {
    await createApp({ ".relay.yml": relayYml({ command: "echo committed-command" }) });
    await writeFile(join(appDir, ".relay.yml"), PLANTED_COMMAND);

    const result = await deployApp("myapp");

    expect(result.success).toBe(true);
    expect(shellCommands()).toEqual(["echo committed-command"]);
    expect(result.steps.find((s) => s.name === "reload .relay.yml")?.status).toBe("success");
  });

  it("refuses to deploy an untracked .relay.yml before any hook, pull or docker call, while list and detail still read it", async () => {
    await createApp({ "app.txt": "v1\n" });
    await writeFile(join(appDir, ".relay.yml"), PLANTED);

    for (const run of [() => deployApp("myapp"), () => deployAppStreaming("myapp")]) {
      mockRunExec.mockClear();
      const err = await run().then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(RelayConfigError);
      expect((err as Error).message).toMatch(/not committed/);
      expect(mockRunShell).not.toHaveBeenCalled();
      expect(mockRunExec.mock.calls.filter(([command]) => command === "docker")).toEqual([]);
      // Only the two read-only queries ran: no pull, no reset.
      expect(gitSubcommands()).toEqual(["rev-parse", "cat-file"]);
    }

    // The read-only views are unchanged: they show the file on disk.
    const listed = await listApps();
    expect(listed).toEqual([expect.objectContaining({ name: "myapp", configured: true, health: "/planted-health" })]);
    const detail = await getAppDetail("myapp");
    expect(detail.config.health).toBe("/planted-health");
  });

  it("refuses to deploy a .relay.yml that is staged but not committed", async () => {
    await createApp({ "app.txt": "v1\n" });
    await writeFile(join(appDir, ".relay.yml"), PLANTED);
    git(appDir, "add", ".relay.yml");

    await expect(deployApp("myapp")).rejects.toThrow(/not committed/);
    expect(mockRunShell).not.toHaveBeenCalled();
  });

  it("rejects an invalid branch with no exec at all, not even the config read", async () => {
    await createApp({ ".relay.yml": relayYml({ pre_update: ["echo committed-pre"] }) });
    mockRunExec.mockClear();

    await expect(deployApp("myapp", { branch: "--prune" })).rejects.toThrow("Invalid branch name");
    await expect(deployAppStreaming("myapp", { branch: "--prune" })).rejects.toThrow("Invalid branch name");
    expect(mockRunExec).not.toHaveBeenCalled();
    expect(mockRunShell).not.toHaveBeenCalled();
  });

  it("rollback: rebuilds with the compose_file committed in the target commit, and ignores a .relay.yml planted right after the reset", async () => {
    const first = await createApp({ ".relay.yml": relayYml({ compose_file: "compose.v1.yml" }) });
    const second = await publish({ ".relay.yml": relayYml({ compose_file: "compose.v2.yml" }) }, "second");
    git(appDir, "pull", "-q", "origin", "main");
    expect(git(appDir, "rev-parse", "HEAD")).toBe(second);
    hooks.afterGit = async (args, cwd) => {
      if (args[0] === "reset") await writeFile(join(cwd, ".relay.yml"), PLANTED);
    };

    const result = await rollbackApp("myapp");

    expect(result.success).toBe(true);
    expect(result.commitBefore).toBe(second);
    expect(result.commitAfter).toBe(first);
    expect(composeFilesUsed()).toEqual(["compose.v1.yml", "compose.v1.yml"]);
    expect(await readFile(join(appDir, ".relay.yml"), "utf8")).toBe(PLANTED);
  });

  it("rollback: fails after the reset, with no build, when the target commit has no committed .relay.yml", async () => {
    await createApp({ "app.txt": "v1\n" });
    await publish({ ".relay.yml": relayYml({}) }, "add config");
    git(appDir, "pull", "-q", "origin", "main");
    hooks.afterGit = async (args, cwd) => {
      if (args[0] === "reset") await writeFile(join(cwd, ".relay.yml"), PLANTED);
    };

    const err = await rollbackApp("myapp").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(RelayConfigError);
    expect((err as Error).message).toMatch(/not committed/);
    expect(mockRunExec.mock.calls.filter(([command]) => command === "docker")).toEqual([]);
  });
});
