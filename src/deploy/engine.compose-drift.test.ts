/**
 * The compose drift check inside a real deploy: real engine, real config
 * loader, real preflight check and real git (pull, reset, cat-file) against
 * repositories under the OS temp directory. Stubbed: `docker` (records the
 * call and fails the build, so the run ends right after the step that is
 * being asserted on) and the rest of the preflight battery (only the drift
 * check runs).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

vi.mock("./exec.js", async () => {
  const actual = await vi.importActual<typeof import("./exec.js")>("./exec.js");
  return {
    ...actual,
    runExec: vi.fn(async (command: string, args: string[], cwd: string, opts?: import("./exec.js").ExecOptions) => {
      if (command === "docker") return { stdout: "", stderr: "build stub", exitCode: 1 };
      return actual.runExec(command, args, cwd, opts);
    }),
    runShell: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
  };
});

vi.mock("./preflight.js", async () => {
  const actual = await vi.importActual<typeof import("./preflight.js")>("./preflight.js");
  return {
    ...actual,
    runPreflightChecks: vi.fn((options: Parameters<typeof actual.runPreflightChecks>[0]) =>
      actual.runPreflightChecks({ ...options, only: options.only ?? ["compose_drift"] }),
    ),
  };
});

import { deploy, resetOperationLockForTests, type DeployBlockedResult } from "./engine.js";
import { runExec } from "./exec.js";
import { loadHeadRelayConfig } from "../config/relay.js";

const mockRunExec = vi.mocked(runExec);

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

function commitAll(repo: string, message: string): void {
  git(repo, "add", "-A");
  git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", message);
}

const COMMITTED = "services:\n  app:\n    image: committed:1\n";
const PLANTED = "services:\n  app:\n    image: planted:666\n    privileged: true\n";

function dockerBuilds(): string[][] {
  return mockRunExec.mock.calls
    .filter(([command, args]) => command === "docker" && args.includes("build"))
    .map(([, args]) => args);
}

describe("compose drift in a deploy over a real checkout", { timeout: 60_000 }, () => {
  let root: string;
  let seed: string;
  let appDir: string;
  // Leaks into the real git children the engine starts (pull, reset).
  const savedEnv: Record<string, string | undefined> = {};

  async function setUp(rollback: boolean, trackCompose = true, composeAsLink = false) {
    root = await mkdtemp(resolve(tmpdir(), "agent-relay-engine-drift-"));
    const origin = resolve(root, "origin.git");
    seed = resolve(root, "seed");
    appDir = resolve(root, "apps", "app");
    await mkdir(resolve(root, "apps"), { recursive: true });
    git(root, "init", "-q", "--bare", origin);
    git(root, "-C", origin, "symbolic-ref", "HEAD", "refs/heads/main");
    git(root, "clone", "-q", origin, seed);
    git(seed, "symbolic-ref", "HEAD", "refs/heads/main");
    await writeFile(
      join(seed, ".relay.yml"),
      `name: app\nhealth: /health\nrollback: ${rollback}\n`,
    );
    if (composeAsLink) {
      await writeFile(join(seed, "compose-base.yml"), COMMITTED);
      await symlink("compose-base.yml", join(seed, "docker-compose.yml"));
    } else if (trackCompose) await writeFile(join(seed, "docker-compose.yml"), COMMITTED);
    await writeFile(join(seed, "README"), "one\n");
    commitAll(seed, "first");
    git(seed, "push", "-q", "origin", "main");
    git(root, "clone", "-q", origin, appDir);
    // The next commit the deploy pulls: it does not touch the compose file.
    await writeFile(join(seed, "README"), "two\n");
    commitAll(seed, "second");
    git(seed, "push", "-q", "origin", "main");
  }

  beforeEach(() => {
    mockRunExec.mockClear();
    resetOperationLockForTests();
    for (const [key, value] of Object.entries(GIT_ENV)) {
      savedEnv[key] = process.env[key];
      process.env[key] = value;
    }
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  for (const force of [false, true]) {
    it(`force: ${force}: a compose file edited in the working tree stops the deploy before compose build`, async () => {
      await setUp(false);
      await writeFile(join(appDir, "docker-compose.yml"), PLANTED);

      const result = await deploy({ appDir, config: await loadHeadRelayConfig(appDir), branch: "main", force });

      expect(result.success).toBe(false);
      const blocked = result as DeployBlockedResult;
      expect(blocked.blocked).toBe(true);
      const drift = blocked.preflight.checks.find((c) => c.name === "compose_drift");
      expect(drift).toMatchObject({ passed: false, critical: true });
      expect(result.steps.map((s) => s.name)).toEqual([
        "preflight (pre-pull)",
        "git pull",
        "reload .relay.yml",
        "preflight (post-pull)",
      ]);
      expect(result.steps.some((s) => s.name === "compose build")).toBe(false);
      expect(dockerBuilds()).toEqual([]);
    });

    it(`force: ${force}: a compose file that is a committed symlink to an edited file stops the deploy before compose build`, async () => {
      await setUp(false, true, true);
      await writeFile(join(appDir, "compose-base.yml"), PLANTED);

      const result = await deploy({ appDir, config: await loadHeadRelayConfig(appDir), branch: "main", force });

      expect(result.success).toBe(false);
      const blocked = result as DeployBlockedResult;
      expect(blocked.blocked).toBe(true);
      const drift = blocked.preflight.checks.find((c) => c.name === "compose_drift");
      expect(drift).toMatchObject({ passed: false, critical: true });
      expect(drift?.message).toContain(
        "docker-compose.yml (through a committed symlink, compared as compose-base.yml) differs from commit",
      );
      expect(result.steps.some((s) => s.name === "compose build")).toBe(false);
      expect(dockerBuilds()).toEqual([]);
    });

    it(`force: ${force}: an unchanged compose file goes on to compose build`, async () => {
      await setUp(false);

      const result = await deploy({ appDir, config: await loadHeadRelayConfig(appDir), branch: "main", force });

      expect("blocked" in result).toBe(false);
      expect(result.steps.some((s) => s.name === "compose build")).toBe(true);
      expect(dockerBuilds()).toHaveLength(1);
      const preflight = result.steps.find((s) => s.name === "preflight (post-pull)");
      expect(preflight?.output).toContain("compose_drift: docker-compose.yml matches commit");
    });

    it(`force: ${force}: an untracked compose file warns in the preflight output and goes on to compose build`, async () => {
      await setUp(false, false);
      await writeFile(join(appDir, "docker-compose.yml"), PLANTED);

      const result = await deploy({ appDir, config: await loadHeadRelayConfig(appDir), branch: "main", force });

      expect("blocked" in result).toBe(false);
      expect(dockerBuilds()).toHaveLength(1);
      const preflight = result.steps.find((s) => s.name === "preflight (post-pull)");
      expect(preflight?.output).toContain("WARNING: docker-compose.yml is not tracked at commit");
    });
  }

  it("the auto-rollback preflight includes compose_drift", async () => {
    await setUp(true);

    // The build stub fails, so the deploy rolls back to the commit it started from.
    const result = await deploy({ appDir, config: await loadHeadRelayConfig(appDir), branch: "main" });

    expect(result.success).toBe(false);
    const rollbackPreflight = result.steps.find((s) => s.name === "rollback: preflight");
    expect(rollbackPreflight?.status).toBe("success");
    expect(rollbackPreflight?.output).toContain("compose_drift: docker-compose.yml matches commit");
  });
});
