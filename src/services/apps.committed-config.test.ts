/**
 * End to end over a real git checkout: what a deploy and a rollback execute
 * comes from the commit, not from the working tree, and which ref of the
 * remote a deploy takes a branch name for.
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
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * The git argv of a call from its subcommand on, with the `env LC_ALL=C git`
 * prefix and `-c` overrides cut off; undefined when the call is not git.
 */
const gitArgv = vi.hoisted(() => (command: string, args: string[]): string[] | undefined => {
  if (command === "env" && args[0] === "LC_ALL=C" && args[1] === "git") return args.slice(2);
  if (command !== "git") return undefined;
  let start = 0;
  while (args[start] === "-c") start += 2;
  return args.slice(start);
});

const hooks = vi.hoisted(() => ({
  /** Runs right after a real git command returned, before the caller sees its result. */
  afterGit: undefined as undefined | ((args: string[], cwd: string) => Promise<void>),
  /**
   * When it answers a git argv with a result, that git command is not run: the
   * answer stands in for one that never got an answer (a lookup cut off by its
   * time limit or output limit). Return undefined to let the real command run.
   */
  forceKill: undefined as undefined | ((gitArgs: string[]) => { stdout: string; stderr: string; exitCode: number; killReason: "timeout" | "maxbuffer" } | undefined),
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
        const forced = hooks.forceKill?.(gitArgs);
        if (forced) return forced;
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
import { clearUpstreamCache, upstreamTuning } from "./upstream.js";
import { api } from "../api/routes.js";
import { env } from "../config/env.js";
import { RelayConfigError } from "../config/relay.js";
import { runExec, runShell } from "../deploy/exec.js";
import { resetOperationLockForTests, type DeployResult } from "../deploy/engine.js";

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
      // Local remotes only: nothing here may reach the network.
      ["GIT_ALLOW_PROTOCOL", "file"],
      // With an identity git could complete a merge or a rebase, if asked to.
      ["GIT_AUTHOR_NAME", "relay-test"],
      ["GIT_AUTHOR_EMAIL", "relay-test@example.invalid"],
      ["GIT_COMMITTER_NAME", "relay-test"],
      ["GIT_COMMITTER_EMAIL", "relay-test@example.invalid"],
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
    hooks.forceKill = undefined;
    resetOperationLockForTests();
    clearUpstreamCache();
    mockRunExec.mockClear();
    mockRunShell.mockClear();
  });

  afterEach(async () => {
    hooks.afterGit = undefined;
    hooks.forceKill = undefined;
    env.APPS_DIR = originalAppsDir;
    resetOperationLockForTests();
    await rm(root, { recursive: true, force: true });
  });

  function request(path: string, init: RequestInit = {}) {
    const headers = { Authorization: `Bearer ${env.AUTH_TOKEN}`, "Content-Type": "application/json" };
    return api.fetch(new Request(`http://test${path}`, { ...init, headers }));
  }

  function postDeploy(body: object, stream: boolean, app = "myapp") {
    const query = stream ? "?stream=true" : "";
    return request(`/apps/${app}/deploy${query}`, { method: "POST", body: JSON.stringify(body) });
  }

  /** The DeployResult of a 200 answer: the `result` field, or the stream's `done` event. */
  async function deployResult(res: Response, stream: boolean): Promise<DeployResult> {
    if (!stream) return ((await res.json()) as { result: DeployResult }).result;
    const done = (await res.text()).split("\n\n").find((block) => block.startsWith("event: done\n"));
    return JSON.parse(done!.split("\ndata: ")[1]!);
  }

  async function upstreamOfApp() {
    const res = await request("/apps/myapp");
    return ((await res.json()) as { app: { upstream: unknown } }).app.upstream;
  }

  it.each([
    { mode: "plain", stream: false, given: "no branch", body: {} },
    { mode: "plain", stream: false, given: "branch main", body: { branch: "main" } },
    { mode: "stream", stream: true, given: "no branch", body: {} },
    { mode: "stream", stream: true, given: "branch main", body: { branch: "main" } },
  ])("a tag named main on the remote: a $mode deploy with $given takes the branch's commit and hooks", async ({ stream, body }) => {
    await createApp({ ".relay.yml": relayYml({}) });
    const onBranch = await publish({ ".relay.yml": relayYml({ post_update: ["echo branch-post"] }) }, "on main");
    git(seed, "checkout", "-q", "-b", "side");
    await writeFile(join(seed, ".relay.yml"), relayYml({ post_update: ["echo tag-post"] }));
    commitAll(seed, "on the tag");
    git(seed, "tag", "main");
    git(seed, "push", "-q", "origin", "refs/tags/main");

    expect(await upstreamOfApp()).toMatchObject({ branch: "main", remoteHead: onBranch, state: "behind" });

    const res = await postDeploy(body, stream);

    expect(res.status).toBe(200);
    expect(await deployResult(res, stream)).toMatchObject({ success: true, commitAfter: onBranch });
    expect(git(appDir, "rev-parse", "HEAD")).toBe(onBranch);
    expect(shellCommands()).toEqual(["echo branch-post"]);
  });

  // With such a tag, git's abbreviated name of HEAD reads `heads/main`.
  it("a tag named main in the checkout: upstream and deploy still follow the branch main", async () => {
    await createApp({ ".relay.yml": relayYml({}) });
    git(appDir, "tag", "main");
    const second = await publish({ "app.txt": "v2\n" }, "second");

    expect(await upstreamOfApp()).toMatchObject({ branch: "main", remoteHead: second, state: "behind" });

    const res = await postDeploy({}, false);

    expect(await deployResult(res, false)).toMatchObject({ success: true, commitAfter: second });
  });

  const hookApp = { ".relay.yml": relayYml({ pre_update: ["echo committed-pre"] }) };
  const commandApp = { ".relay.yml": relayYml({ command: "echo committed-command" }) };
  const branchCases = [
    { what: "a full ref", config: hookApp, app: "myapp", branch: "refs/heads/main", status: 400, error: /^Invalid branch name: .*not a full ref/ },
    { what: "a name the remote does not have", config: hookApp, app: "myapp", branch: "nope", status: 400, error: /^No branch 'nope' on remote origin$/ },
    { what: "the name of a tag", config: hookApp, app: "myapp", branch: "v1", status: 400, error: /^No branch 'v1' on remote origin$/ },
    // `ls-remote` also lists refs that only end in the one asked for.
    { what: "missing, with a tag named refs/heads/nope", config: hookApp, app: "myapp", branch: "nope", status: 400, error: /^No branch 'nope' on remote origin$/, tags: ["refs/heads/nope"] },
    { what: "a name git cannot use for a ref", config: hookApp, app: "myapp", branch: "a..b", status: 400, error: /^No branch 'a\.\.b' on remote origin$/ },
    { what: "a missing name, in command mode", config: commandApp, app: "myapp", branch: "nope", status: 400, error: /^No branch 'nope' on remote origin$/ },
    { what: "a missing name, for an unknown app", config: hookApp, app: "ghost", branch: "nope", status: 404, error: /ghost/ },
    { what: "a missing name, with an uncommitted config", config: { "app.txt": "v1\n" }, app: "myapp", branch: "nope", status: 404, error: /not committed/ },
    { what: "a branch of the remote", config: hookApp, app: "myapp", branch: "main", status: 200, error: undefined },
  ];

  it.each(
    [false, true].flatMap((stream) => branchCases.map((c) => ({ ...c, stream, mode: stream ? "stream" : "plain" }))),
  )("$mode deploy, branch is $what: answers $status", async ({ config, app, branch, status, error, stream, tags = [] }) => {
    const first = await createApp(config);
    if (!(".relay.yml" in config)) await writeFile(join(appDir, ".relay.yml"), PLANTED);
    for (const tag of ["v1", ...tags]) {
      git(seed, "tag", tag);
      git(seed, "push", "-q", "origin", `refs/tags/${tag}`);
    }
    mockRunExec.mockClear();

    const res = await postDeploy({ branch }, stream, app);

    expect(res.status).toBe(status);
    if (error === undefined) {
      expect(await deployResult(res, stream)).toMatchObject({ success: true });
      expect(shellCommands()).toEqual(["echo committed-pre"]);
      return;
    }
    expect(((await res.json()) as { error: string }).error).toMatch(error);
    expect(shellCommands()).toEqual([]);
    expect(gitSubcommands()).not.toContain("pull");
    // A full ref is refused from the value alone.
    if (branch.startsWith("refs/")) expect(gitSubcommands()).toEqual([]);
    expect(mockRunExec.mock.calls.filter(([command]) => command === "docker")).toEqual([]);
    expect(git(appDir, "rev-parse", "HEAD")).toBe(first);
  });

  // Only a definite "not there" refuses with a 400; everything else is left to
  // the pull step, which takes nothing without a commit from its own lookup.
  const unrefused = [
    { what: "origin is unreachable", body: { branch: "main" }, gone: "origin", says: /git ls-remote failed/ },
    { what: "the branch lookup times out", body: { branch: "main" }, gone: "none", says: /timed out/ },
    { what: "the lookup of the checked-out branch times out", body: {}, gone: "none", says: /timed out/ },
    // Without a requested branch there is no check before the deploy.
    { what: "no branch is given and origin lost the checked-out one", body: {}, gone: "branch", says: /not found on remote origin/ },
  ];

  it.each(
    [false, true].flatMap((stream) => unrefused.map((c) => ({ ...c, stream, mode: stream ? "stream" : "plain" }))),
  )("$mode deploy when $what: no 400, the pull step fails", async ({ body, gone, says, stream }) => {
    const first = await createApp(hookApp);
    const origin = resolve(root, "origin.git");
    // A newer commit that only refs ending in the branch's full name still hold.
    await publish({ "app.txt": "v2\n" }, "second");
    if (gone === "origin") await rm(origin, { recursive: true, force: true });
    if (gone === "branch") {
      // The last one reads like `refs/heads/main` to a split at any white space.
      const nearMisses = [
        "refs/tags/refs/heads/main",
        "refs/heads/refs/heads/main",
        "refs/refs/heads/main",
        "refs/heads/main\u00a0z/refs/heads/main",
      ];
      for (const ref of nearMisses) {
        git(origin, "update-ref", ref, "refs/heads/main");
      }
      git(origin, "update-ref", "-d", "refs/heads/main");
    }
    const lookupTimeout = upstreamTuning.lsRemoteTimeoutMs;
    if (gone === "none") upstreamTuning.lsRemoteTimeoutMs = 1;
    mockRunExec.mockClear();
    try {
      const res = await postDeploy(body, stream);

      expect(res.status).toBe(200);
      const result = await deployResult(res, stream);
      expect(result.success).toBe(false);
      expect(result.steps.at(-1)).toMatchObject({ name: "git pull", status: "failure", output: expect.stringMatching(says) });
      expect(gitSubcommands()).not.toContain("pull");
      expect(git(appDir, "rev-parse", "HEAD")).toBe(first);
      if (gone === "none") {
        const lookup = mockRunExec.mock.calls.findIndex(([, args]) => args[0] === "ls-remote");
        expect(await mockRunExec.mock.results[lookup]!.value).toMatchObject({ killReason: "timeout" });
      }
    } finally {
      upstreamTuning.lsRemoteTimeoutMs = lookupTimeout;
    }
  });

  // What the checkout's git configuration can ask of a pull. `on` is the branch
  // checked out, whose `rebase` and `mergeOptions` git reads. A row with
  // `requested` names `main` in the request: its checkout has no branch a deploy
  // could take by itself.
  const pullConfigs: { key: string; value: string; on: string; detached?: boolean; requested?: boolean }[] = [
    { key: "pull.rebase", value: "true", on: "main" },
    { key: "pull.ff", value: "false", on: "main" },
    { key: "merge.ff", value: "false", on: "main" },
    { key: "branch.main.rebase", value: "true", on: "main" },
    { key: "branch.main.mergeOptions", value: "--squash", on: "main" },
    { key: "branch.main.mergeOptions", value: "--no-ff", on: "main" },
    { key: "branch.main.mergeOptions", value: "-s ours", on: "main" },
    { key: "branch.Release/v1.x.mergeOptions", value: "-s ours", on: "Release/v1.x" },
    { key: "pull.twohead", value: "ours", on: "main" },
    // On a detached checkout git reads the `mergeOptions` of `HEAD`.
    { key: "branch.HEAD.mergeOptions", value: "-s ours", on: "main", detached: true, requested: true },
    // White space outside ASCII is part of a branch name.
    { key: "branch.topic\u00a0.mergeOptions", value: "-s ours", on: "topic\u00a0", requested: true },
  ];

  /** The app on `branch`, with one newer commit on that branch of the remote. */
  async function createBehind(branch: string, detached = false): Promise<{ first: string; pushed: string }> {
    const first = await createApp(hookApp);
    if (branch !== "main") git(appDir, "checkout", "-q", "-b", branch);
    if (detached) git(appDir, "checkout", "-q", "--detach");
    const pushed = await publish({ "app.txt": "v2\n" }, "second");
    if (branch !== "main") git(seed, "push", "-q", "origin", `main:refs/heads/${branch}`);
    return { first, pushed };
  }

  /** A failed pull step is the last step: nothing of a deploy ran after it, and no rollback. */
  async function expectRefused(res: Response, head: string, says: RegExp): Promise<void> {
    const result = await deployResult(res, false);
    expect(result).toMatchObject({ success: false, commitBefore: head, commitAfter: head });
    expect(result.steps.map((s) => s.name)).toEqual(["preflight (pre-pull)", "pre_update: echo committed-pre", "git pull"]);
    expect(result.steps.at(-1)).toMatchObject({ status: "failure", output: expect.stringMatching(says) });
    expect(mockRunExec.mock.calls.filter(([command]) => command === "docker")).toEqual([]);
    expect(git(appDir, "rev-parse", "HEAD")).toBe(head);
    expect(git(appDir, "status", "--porcelain")).toBe("");
  }

  it.each(pullConfigs)("with $key = $value, a checkout behind the branch is fast-forwarded to it", async ({ key, value, on, detached, requested }) => {
    const { pushed } = await createBehind(on, detached);
    git(appDir, "config", key, value);

    const res = await postDeploy(requested ? { branch: "main" } : {}, false);

    expect(await deployResult(res, false)).toMatchObject({ success: true, commitAfter: pushed });
    expect(git(appDir, "rev-parse", "HEAD")).toBe(pushed);
    expect(git(appDir, "status", "--porcelain")).toBe("");
  });

  it.each(pullConfigs)("with $key = $value, a diverged checkout fails at the pull step", async ({ key, value, on, detached, requested }) => {
    await createBehind(on, detached);
    await writeFile(join(appDir, "local.txt"), "only here\n");
    const local = commitAll(appDir, "local");
    git(appDir, "config", key, value);

    const res = await postDeploy(requested ? { branch: "main" } : {}, false);

    await expectRefused(res, local, /fast-forward[\s\S]*use the rollback/);
  });

  // git exits 0 and changes nothing when asked to fast-forward to a commit behind HEAD.
  const behind = [
    { what: "the checkout has a commit its branch lacks", body: {}, checkout: "ahead" },
    { what: "the requested branch is behind the checkout", body: { branch: "old" }, checkout: "pulled" },
    { what: "the requested branch is behind a detached checkout", body: { branch: "old" }, checkout: "detached" },
  ];

  it.each(behind)("refuses the deploy when $what, and points to the rollback", async ({ body, checkout }) => {
    const first = await createApp(hookApp);
    git(seed, "push", "-q", "origin", `${first}:refs/heads/old`);
    await publish({ "app.txt": "v2\n" }, "second");
    git(appDir, "pull", "-q", "origin", "main");
    if (checkout === "ahead") commitAll(appDir, "local");
    if (checkout === "detached") git(appDir, "checkout", "-q", "--detach");
    const head = git(appDir, "rev-parse", "HEAD");

    const res = await postDeploy(body, false);

    await expectRefused(res, head, /a deploy only moves forward\. To go back to an earlier commit, use the rollback/);
  });

  it("refuses a requested branch that does not descend from the checkout", async () => {
    await createApp(hookApp);
    git(seed, "checkout", "-q", "-b", "side");
    await writeFile(join(seed, "side.txt"), "side\n");
    commitAll(seed, "side");
    git(seed, "push", "-q", "origin", "side");
    git(seed, "checkout", "-q", "main");
    const second = await publish({ "app.txt": "v2\n" }, "second");
    git(appDir, "pull", "-q", "origin", "main");

    const res = await postDeploy({ branch: "side" }, false);

    await expectRefused(res, second, /fast-forward/);
  });

  it.each([
    { what: "the checked-out commit itself", ahead: false },
    { what: "a commit ahead of the checkout", ahead: true },
  ])("deploys a requested branch at $what into the checked-out branch", async ({ ahead }) => {
    const first = await createApp(hookApp);
    if (ahead) await publish({ "app.txt": "v2\n" }, "second");
    const target = git(seed, "rev-parse", "HEAD");
    git(seed, "push", "-q", "origin", "main:refs/heads/next");

    const res = await postDeploy({ branch: "next" }, false);

    expect(await deployResult(res, false)).toMatchObject({ success: true, commitBefore: first, commitAfter: target });
    expect(git(appDir, "rev-parse", "--symbolic-full-name", "HEAD")).toBe("refs/heads/main");
  });

  // Its `mergeOptions` cannot be emptied through `git -c`, which ends a key at `=`.
  it("refuses to pull into a checked-out branch with '=' in its name", async () => {
    const first = await createApp(hookApp);
    git(appDir, "checkout", "-q", "-b", "a=b");
    await publish({ "app.txt": "v2\n" }, "second");

    const res = await postDeploy({ branch: "main" }, false);

    await expectRefused(res, first, /'=' in its name/);
  });

  it("reports the commit that is checked out when the pull step fails after HEAD moved", async () => {
    const { first, pushed } = await createBehind("main");
    await mkdir(join(appDir, ".git", "hooks"), { recursive: true });
    const hook = "#!/bin/sh\ngit commit -q --allow-empty -m hook\n";
    await writeFile(join(appDir, ".git", "hooks", "post-merge"), hook, { mode: 0o755 });

    const result = await deployResult(await postDeploy({}, false), false);

    const head = git(appDir, "rev-parse", "HEAD");
    expect([first, pushed]).not.toContain(head);
    expect(result).toMatchObject({ success: false, commitBefore: first, commitAfter: head });
    expect(result.steps.at(-1)).toMatchObject({ name: "git pull", status: "failure" });
  });

  // `trim()` would take this character too, and the name of another branch is left.
  it("refuses to take a checked-out branch ending in a non-ASCII space for another branch", async () => {
    const first = await createApp(hookApp);
    git(appDir, "checkout", "-q", "-b", "main\u00a0");
    await publish({ "app.txt": "v2\n" }, "second");

    const res = await postDeploy({}, false);

    await expectRefused(res, first, /Invalid branch name/);
  });

  it("deploys a branch pushed after the upstream check cached it as missing", async () => {
    await createApp(hookApp);
    git(appDir, "checkout", "-q", "-b", "topic");
    expect(await upstreamOfApp()).toMatchObject({ state: "unknown", reason: "branch 'topic' not found on remote origin" });

    const second = await publish({ "app.txt": "v2\n" }, "second");
    git(seed, "push", "-q", "origin", "main:refs/heads/topic");
    const res = await postDeploy({ branch: "topic" }, false);

    expect(res.status).toBe(200);
    expect(await deployResult(res, false)).toMatchObject({ success: true, commitAfter: second });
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
      if (args.includes("--symbolic-full-name")) await writeFile(join(cwd, ".git", "HEAD"), "ref: refs/heads/gone\n");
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

  /**
   * The content of a git object of `type` whose id starts with `prefix`, found
   * by hashing here, so that no git process runs for the misses.
   */
  function contentWithPrefix(type: string, prefix: string, make: (n: number) => string, from = 0) {
    for (let n = from; ; n++) {
      const content = make(n);
      const id = createHash("sha1").update(`${type} ${Buffer.byteLength(content)}\0${content}`).digest("hex");
      if (id.startsWith(prefix)) return { n, id, content };
    }
  }

  async function writeObject(type: string, content: string): Promise<string> {
    const file = join(root, "object");
    await writeFile(file, content);
    return git(appDir, "hash-object", "-w", "-t", type, file);
  }

  /** Blobs in the checkout whose ids start like `id`. */
  async function writeBlobsSharing(id: string, count: number): Promise<void> {
    let from = 0;
    for (let i = 0; i < count; i++) {
      const blob = contentWithPrefix("blob", id.slice(0, 4), (n) => `filler ${n}\n`, from);
      from = blob.n + 1;
      expect(await writeObject("blob", blob.content)).toBe(blob.id);
    }
  }

  /** A second commit in the checkout whose id starts like `id`. */
  async function writeCommitSharing(id: string): Promise<void> {
    const tree = git(appDir, "rev-parse", "HEAD^{tree}");
    const who = "relay-test <relay-test@example.invalid> 0 +0000";
    const twin = contentWithPrefix("commit", id.slice(0, 4), (n) => `tree ${tree}\nauthor ${who}\ncommitter ${who}\n\ntwin ${n}\n`);
    expect(await writeObject("commit", twin.content)).toBe(twin.id);
  }

  /** A hex-like branch name that no object of the checkout starts with. */
  function nameOfNoObject(): string {
    const ids = git(appDir, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)").split("\n");
    return ["beef", "cafe", "dead", "f00d", "feed", "face", "babe", "c0de", "abba", "fade"].find(
      (name) => !ids.some((id) => id.startsWith(name)),
    )!;
  }

  interface Commits {
    first: string;
    second: string;
  }

  interface TargetRow {
    name: string;
    /** Changes the checkout and returns the `to_commit` to request. */
    request: (commits: Commits) => unknown | Promise<unknown>;
    /** The commit HEAD lands on, or the refusal; HEAD then stays where it was. */
    lands?: keyof Commits;
    refused?: RegExp;
    /** The refusal comes before git is asked anything. */
    noGit?: boolean;
    /** The route refuses the body's type: no rollback runs, so no phase. */
    notRun?: boolean;
  }

  const targetRows: TargetRow[] = [
    {
      name: "a tag named like the start of another commit's id has no say",
      request: ({ first, second }) => {
        git(appDir, "tag", first.slice(0, 8), second);
        return first.slice(0, 8);
      },
      lands: "first",
    },
    {
      name: "a tag and a branch named like another commit's full id have no say",
      request: ({ first, second }) => {
        git(appDir, "tag", first, second);
        git(appDir, "branch", first, second);
        return first;
      },
      lands: "first",
    },
    {
      name: "a hex-like branch name is not a commit id",
      request: ({ first }) => {
        const branch = nameOfNoObject();
        git(appDir, "branch", branch, first);
        return branch;
      },
      refused: /unknown commit/,
    },
    { name: "an upper-case id", request: ({ first }) => first.slice(0, 12).toUpperCase(), lands: "first" },
    { name: "HEAD~1", request: () => "HEAD~1", lands: "first" },
    {
      name: "HEAD~1 while HEAD moves on right after its lookup",
      request: () => {
        hooks.afterGit = async (args, cwd) => {
          if (args[1] === "--verify" && args[2] === "HEAD~1^{commit}") {
            hooks.afterGit = undefined;
            git(cwd, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "moved on");
          }
        };
        return "HEAD~1";
      },
      lands: "first",
    },
    { name: "no value", request: () => undefined, lands: "first" },
    { name: "null", request: () => null, lands: "first" },
    { name: "the empty string", request: () => "", lands: "first" },
    { name: "HEAD~N beyond the history", request: () => "HEAD~5", refused: /unknown commit/ },
    {
      name: "a prefix git fails to look up",
      request: async ({ first }) => {
        // An unreadable object whose id starts like the commit's.
        const dir = join(appDir, ".git", "objects", first.slice(0, 2));
        await writeFile(join(dir, first.slice(2, 4).padEnd(38, first[4] === "0" ? "1" : "0")), "not an object");
        return first.slice(0, 4);
      },
      refused: /not looked up: git cat-file failed: /,
    },
    {
      name: "a commit id whose disambiguate lookup is cut off by the time limit",
      request: ({ first }) => {
        const target = first.slice(0, 12);
        // Only the target's own lookup is cut off; the commit-before read that
        // runs first still goes through real git.
        hooks.forceKill = (gitArgs) =>
          gitArgs[0] === "rev-parse" && gitArgs[1] === `--disambiguate=${target}`
            ? { stdout: "", stderr: "", exitCode: 130, killReason: "timeout" }
            : undefined;
        return target;
      },
      refused: /not looked up: git rev-parse timed out after 30000 ms/,
    },
    {
      name: "a prefix a commit shares with a blob",
      request: async ({ first }) => {
        await writeBlobsSharing(first, 1);
        return first.slice(0, 4);
      },
      lands: "first",
    },
    {
      name: "a prefix 32 objects start with, one of them a commit",
      request: async ({ first }) => {
        await writeBlobsSharing(first, 31);
        return first.slice(0, 4);
      },
      lands: "first",
    },
    {
      name: "a prefix more than 32 objects start with",
      request: async ({ first }) => {
        await writeBlobsSharing(first, 32);
        return first.slice(0, 4);
      },
      refused: /ambiguous commit .* too many objects/,
    },
    {
      name: "a prefix two commits start with",
      request: async ({ first }) => {
        await writeCommitSharing(first);
        return first.slice(0, 4);
      },
      refused: /ambiguous commit .* more than one commit/,
    },
    {
      name: "the full id of an annotated tag object",
      request: ({ first }) => {
        git(appDir, "tag", "-a", "-m", "annotated", "release", first);
        return git(appDir, "rev-parse", "release");
      },
      refused: /unknown commit/,
    },
    { name: "the full id of a tree", request: ({ first }) => git(appDir, "rev-parse", `${first}^{tree}`), refused: /unknown commit/ },
    { name: "the full id of a blob", request: ({ first }) => git(appDir, "rev-parse", `${first}:.relay.yml`), refused: /unknown commit/ },
    { name: "a number", request: () => 12345678, refused: /Body key "to_commit" must be a string or null/, noGit: true, notRun: true },
    { name: "an array", request: ({ first }) => [first], refused: /Body key "to_commit" must be a string or null/, noGit: true, notRun: true },
    { name: "false", request: () => false, refused: /Body key "to_commit" must be a string or null/, noGit: true, notRun: true },
    { name: "zero", request: () => 0, refused: /Body key "to_commit" must be a string or null/, noGit: true, notRun: true },
  ];

  it.each(targetRows)("rollback to_commit: $name", async ({ request: requestFor, lands, refused, noGit, notRun }) => {
    const first = await createApp({ ".relay.yml": relayYml({}) });
    const second = await publish({ "app.txt": "v2\n" }, "second");
    git(appDir, "pull", "-q", "origin", "main");
    const commits = { first, second };
    const toCommit = await requestFor(commits);

    const res = await request("/apps/myapp/rollback", { method: "POST", body: JSON.stringify({ to_commit: toCommit }) });
    const body = (await res.json()) as { error?: string; phase?: string; commitAfter?: string };

    const head = git(appDir, "rev-parse", "HEAD");
    // What the reset was given: the full id, or no reset at all.
    const resets = mockRunExec.mock.calls.flatMap(([command, args]) => {
      const gitArgs = gitArgv(command, args);
      return gitArgs?.[0] === "reset" ? [gitArgs.at(-1)] : [];
    });
    expect(resets).toEqual(lands ? [commits[lands]] : []);
    if (noGit) expect(gitSubcommands()).toEqual([]);
    if (lands) {
      expect({ status: res.status, commitAfter: body.commitAfter, head }).toEqual({
        status: 200,
        commitAfter: commits[lands],
        head: commits[lands],
      });
    } else {
      expect({ status: res.status, phase: body.phase, head }).toEqual({ status: 400, phase: notRun ? undefined : "before_reset", head: second });
      expect(body.error).toMatch(refused!);
    }
  });
});
