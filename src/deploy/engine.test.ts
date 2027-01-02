import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readdirSync, rmdirSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayConfigError, type RelayConfig } from "../config/relay.js";
import { env } from "../config/env.js";

// Mock exec module
vi.mock("./exec.js", () => ({
  runShell: vi.fn(),
  runExec: vi.fn(),
}));

// Mock preflight — the engine now runs it after git pull + reload. Most
// tests in this file don't care about preflight details; keep it passing
// by default. Dedicated preflight tests (the `preflight gate` describe
// below) override per-test.
vi.mock("./preflight.js", async () => {
  const actual = await vi.importActual<typeof import("./preflight.js")>(
    "./preflight.js",
  );
  return {
    ...actual,
    runPreflightChecks: vi.fn(),
  };
});

// Mock the config loaders so we can simulate `.relay.yml` mutating between
// the pre-pull load (in services/apps.ts) and the post-pull reload (in
// engine.ts). The engine's reload reads the COMMITTED config of the
// checked-out commit (loadHeadRelayConfig); by default that mock returns
// baseConfig, and the bug-regression suite below overrides it per-test.
// loadRelayConfig is the WORKING-TREE loader, which the engine must never
// call: its mock throws by default, so a deploy that reached for the working
// tree fails its reload step in every test of this file.
vi.mock("../config/relay.js", async () => {
  const actual = await vi.importActual<typeof import("../config/relay.js")>(
    "../config/relay.js",
  );
  return { ...actual, loadRelayConfig: vi.fn(), loadHeadRelayConfig: vi.fn() };
});

import {
  deploy,
  STEP_OUTPUT_MAX_CHARS,
  resolveBuildCacheKeep,
  DEFAULT_BUILD_CACHE_KEEP,
  BUILD_CACHE_PRUNE_STEP_NAME,
  BUILD_CACHE_PRUNE_TIMEOUT_MS,
  acquireOperationLock,
  acquireOperationEntry,
  isOperationLocked,
  resetOperationLockForTests,
  setHealthCheckRetryDelayMsForTests,
  reconcileInterruptedDeploys,
} from "./engine.js";
import { getHistory } from "../services/history.js";
import { APPS_DIR_WRITE_TIMEOUT_MS } from "./timeouts.js";
import { runShell, runExec } from "./exec.js";
import { loadRelayConfig, loadHeadRelayConfig } from "../config/relay.js";
import { runPreflightChecks } from "./preflight.js";

const mockRunShell = vi.mocked(runShell);
const mockRunExec = vi.mocked(runExec);
// The engine's `.relay.yml` reload: the committed config at HEAD.
const mockLoadRelayConfig = vi.mocked(loadHeadRelayConfig);
// The working-tree loader, which the engine must not use.
const mockLoadWorkingTreeConfig = vi.mocked(loadRelayConfig);
const mockRunPreflightChecks = vi.mocked(runPreflightChecks);

const baseConfig: RelayConfig = {
  name: "test-app",
  health: "/health",
  compose_file: "docker-compose.yml",
  pre_update: [],
  post_update: [],
  rollback: true,
};

// HEAD of the mocked checkout, which is also what the mocked `ls-remote` answers
// for every branch: a pull that reaches its commit.
const HEAD = "abc123".padEnd(40, "0");

/** What a mocked command answers when the test says nothing else about it. */
function gitOrOk(args: string[]) {
  const stdout = args[0] === "ls-remote" ? `${HEAD}\t${args.at(-1)}\n` : "ok";
  return { stdout, stderr: "", exitCode: 0 };
}

// Every test deploys into its own APPS_DIR: a deploy writes its marker file
// there, and the default directory is shared by whatever else runs in the
// worker.
const originalAppsDir = env.APPS_DIR;
let appsDir: string;

beforeEach(async () => {
  vi.resetAllMocks();
  appsDir = await mkdtemp(join(tmpdir(), "agent-relay-engine-"));
  (env as { APPS_DIR: string }).APPS_DIR = appsDir;

  // Default: all runExec calls succeed; git rev-parse returns a commit SHA.
  mockRunExec.mockImplementation(async (command, args) => {
    if (command === "git" && args.includes("rev-parse")) {
      return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
    }
    return gitOrOk(args);
  });

  // Default: runShell calls (pre_update / post_update / command) succeed.
  mockRunShell.mockResolvedValue({ stdout: "ok", stderr: "", exitCode: 0 });

  // Default: post-pull reload returns the same config as the caller passed.
  // Tests that care about the pre/post-pull divergence override this.
  mockLoadRelayConfig.mockImplementation(async () => baseConfig);
  mockLoadWorkingTreeConfig.mockImplementation(async () => {
    throw new Error("the deploy engine read the working-tree .relay.yml");
  });

  // Default: preflight passes. Preflight-specific tests override.
  mockRunPreflightChecks.mockResolvedValue({
    passed: true,
    checks: [
      { name: "compose_file_exists", passed: true, message: "ok", critical: true },
      { name: "health_defined", passed: true, message: "ok", critical: true },
    ],
  });

  // Health-check retry delay: production ships the 5000 ms default and the
  // engine no longer reads NODE_ENV, so every retry-loop test here opts
  // into a 0 delay explicitly to stay fast. The default itself (5000 ms
  // under NODE_ENV=test with no override) is pinned in
  // engine.health-delay.test.ts, which never calls this setter.
  setHealthCheckRetryDelayMsForTests(0);
});

afterEach(async () => {
  (env as { APPS_DIR: string }).APPS_DIR = originalAppsDir;
  await rm(appsDir, { recursive: true, force: true });
});

describe("deploy — default flow", () => {
  it("runs full default flow successfully", async () => {
    const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main" });

    expect(result.success).toBe(true);
    expect(result.commitBefore).toBe(HEAD);
    expect(result.steps.map((s) => s.name)).toEqual([
      "preflight (pre-pull)",
      "git pull",
      "reload .relay.yml",
      "preflight (post-pull)",
      "compose build",
      "compose up",
      "health check",
      "build cache prune",
    ]);
    expect(result.steps.every((s) => s.status === "success")).toBe(true);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("runs pre_update and post_update commands", async () => {
    const config: RelayConfig = {
      ...baseConfig,
      pre_update: ["make db-generate"],
      post_update: ["npx prisma migrate deploy"],
    };
    mockLoadRelayConfig.mockResolvedValue(config);

    const result = await deploy({ appDir: "/app", config });

    expect(result.success).toBe(true);
    expect(result.steps.map((s) => s.name)).toEqual([
      "preflight (pre-pull)",
      "pre_update: make db-generate",
      "git pull",
      "reload .relay.yml",
      "preflight (post-pull)",
      "compose build",
      "compose up",
      "post_update: npx prisma migrate deploy",
      "health check",
      "build cache prune",
    ]);
  });

  it("uses custom compose file", async () => {
    const config: RelayConfig = {
      ...baseConfig,
      compose_file: "docker-compose.prod.yml",
    };
    mockLoadRelayConfig.mockResolvedValue(config);

    await deploy({ appDir: "/app", config });

    const buildCall = mockRunExec.mock.calls.find(
      ([cmd, args]) => cmd === "docker" && args.includes("compose") && args.includes("build"),
    );
    expect(buildCall?.[1]).toContain("docker-compose.prod.yml");
  });

  it("stops on git pull failure", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("pull")) {
        return { stdout: "", stderr: "merge conflict", exitCode: 1 };
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });

    expect(result.success).toBe(false);
    const pullStep = result.steps.find((s) => s.name === "git pull");
    expect(pullStep?.status).toBe("failure");
    // No compose build/up should follow
    expect(result.steps.find((s) => s.name === "compose build")).toBeUndefined();
  });

  it("rolls back on health check failure", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse") && !args.includes("--symbolic-full-name")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("--symbolic-full-name")) {
        return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      }
      // docker ps --services --status running
      if (command === "docker" && args.includes("--status")) {
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      // docker exec -T ... node -e (health check)
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        return { stdout: "", stderr: "", exitCode: 1 };
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });

    expect(result.success).toBe(false);
    const rollbackSteps = result.steps.filter((s) => s.name.startsWith("rollback:"));
    expect(rollbackSteps.length).toBe(5);
    expect(rollbackSteps.map((s) => s.name)).toEqual([
      "rollback: git reset",
      "rollback: preflight",
      "rollback: compose build",
      "rollback: compose up",
      "rollback: health check",
    ]);
  });

  // Task 1f6895f6 / the 2026-08-18 project-forge incident (deploy 8ab63a36):
  // the health-check step's output carried no diagnostic detail (no HTTP
  // status / probe error, no container logs), so debugging the real cause
  // required a manual SSH round-trip.
  it("enriches the health-check failure output with the last probe result and a container-log tail", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse") && !args.includes("--symbolic-full-name")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("--symbolic-full-name")) {
        return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("--status")) {
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        return { stdout: "HTTP_STATUS=503", stderr: "", exitCode: 1 };
      }
      if (command === "docker" && args.includes("logs")) {
        return { stdout: "app  | Error: could not connect to db\napp  | retrying...\n", stderr: "", exitCode: 0 };
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });

    expect(result.success).toBe(false);
    const healthStep = result.steps.find((s) => s.name === "health check");
    expect(healthStep?.status).toBe("failure");
    // Last probe result (HTTP status this time; a PROBE_ERROR= case is
    // exercised in the next test) survives into the step output.
    expect(healthStep?.output).toContain("HTTP_STATUS=503");
    // Container-log excerpt is appended too.
    expect(healthStep?.output).toContain("could not connect to db");

    const logsCall = mockRunExec.mock.calls.find(
      ([cmd, callArgs]) => cmd === "docker" && callArgs.includes("logs"),
    );
    expect(logsCall).toBeDefined();
    expect(logsCall?.[1]).toEqual(
      expect.arrayContaining(["compose", "-f", "docker-compose.yml", "logs", "--tail", "50", "app"]),
    );
  });

  it("captures a fetch-error probe detail (not just a bare exit code) on health-check failure", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse") && !args.includes("--symbolic-full-name")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("--symbolic-full-name")) {
        return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("--status")) {
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        return { stdout: "PROBE_ERROR=connect ECONNREFUSED 127.0.0.1:3000", stderr: "", exitCode: 1 };
      }
      if (command === "docker" && args.includes("logs")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });

    const healthStep = result.steps.find((s) => s.name === "health check");
    expect(healthStep?.output).toContain("PROBE_ERROR=connect ECONNREFUSED");
  });

  it("does not attempt a container-log fetch when no service was ever running", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse") && !args.includes("--symbolic-full-name")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("--symbolic-full-name")) {
        return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      }
      // No running services at all — docker compose ps returns empty.
      if (command === "docker" && args.includes("--status")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });

    const healthStep = result.steps.find((s) => s.name === "health check");
    expect(healthStep?.status).toBe("failure");
    expect(healthStep?.output).toContain("no running services were found to inspect");
    const logsCall = mockRunExec.mock.calls.find(
      ([cmd, callArgs]) => cmd === "docker" && callArgs.includes("logs"),
    );
    expect(logsCall).toBeUndefined();
  });

  // Task 1f6895f6: rollback steps used to only land in the final
  // `result.steps` array, never in the `onStep` stream. A long silent
  // stretch on the SSE connection during rollback (git reset + preflight +
  // compose build/up) risks a proxy/idle-timeout dropping the connection
  // before the trailing `done` event ships — a caller building its own
  // step log purely from the stream (as deploy-panel does) would then never
  // learn a rollback happened at all, and the deploy record is left
  // without a visible rollback step.
  it("streams rollback steps via onStep, not just the final result", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse") && !args.includes("--symbolic-full-name")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("--symbolic-full-name")) {
        return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("--status")) {
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        return { stdout: "", stderr: "", exitCode: 1 };
      }
      return gitOrOk(args);
    });

    const seen: string[] = [];
    const result = await deploy({ appDir: "/app", config: baseConfig, onStep: (s) => seen.push(s.name) });

    expect(result.success).toBe(false);
    const rollbackNames = [
      "rollback: git reset",
      "rollback: preflight",
      "rollback: compose build",
      "rollback: compose up",
      "rollback: health check",
    ];
    for (const name of rollbackNames) {
      expect(seen).toContain(name);
    }
    // A listener rebuilding its own step log purely from the onStep stream
    // (mirroring what deploy-panel's SSE consumer does before a `done`
    // event ever arrives) ends up with exactly the same steps, in the same
    // order, as the final result — the whole point of streaming them.
    expect(seen).toEqual(result.steps.map((s) => s.name));
  });

  it("skips rollback when disabled", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse") && !args.includes("--symbolic-full-name")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("--symbolic-full-name")) {
        return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("--status")) {
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        return { stdout: "", stderr: "", exitCode: 1 };
      }
      return gitOrOk(args);
    });
    const config: RelayConfig = { ...baseConfig, rollback: false };

    const result = await deploy({ appDir: "/app", config });

    expect(result.success).toBe(false);
    const rollbackStep = result.steps.find((s) => s.name === "rollback");
    expect(rollbackStep?.status).toBe("skipped");
  });

  // Regression for https://github.com/LanNguyenSi/agent-tasks task 7183a634:
  // .relay.yml read before git pull → config changes took 2 deploys to apply.
  describe("post-pull config reload", () => {
    it("uses post-pull config for compose_file, post_update, health_port", async () => {
      const prePull: RelayConfig = {
        ...baseConfig,
        compose_file: "docker-compose.yml",
        post_update: [],
        health_port: 3000,
      };
      const postPull: RelayConfig = {
        ...baseConfig,
        compose_file: "docker-compose.prod.yml",
        post_update: ["npx prisma db push --accept-data-loss"],
        health_port: 4000,
      };
      mockLoadRelayConfig.mockResolvedValue(postPull);

      const result = await deploy({ appDir: "/app", config: prePull });
      expect(result.success).toBe(true);

      // compose build/up must reference the NEW compose_file (as array element, no quotes)
      const buildCall = mockRunExec.mock.calls.find(
        ([cmd, args]) => cmd === "docker" && args.includes("compose") && args.includes("build"),
      );
      expect(buildCall?.[1]).toContain("docker-compose.prod.yml");
      expect(buildCall?.[1]).not.toContain("docker-compose.yml");

      // post_update from the NEW config must run via runShell
      const shellCmds = mockRunShell.mock.calls.map(([c]) => c);
      expect(shellCmds).toContain("npx prisma db push --accept-data-loss");

      // health check must probe the NEW health_port
      const healthExecCall = mockRunExec.mock.calls.find(
        ([cmd, args]) => cmd === "docker" && args.includes("node") && args.includes("-e"),
      );
      const jsSnippet = healthExecCall?.[1].at(-1) ?? "";
      expect(jsSnippet).toContain("localhost:4000");
      expect(jsSnippet).not.toContain("localhost:3000");
    });

    it("uses pre-pull config for pre_update (runs before git pull)", async () => {
      const prePull: RelayConfig = {
        ...baseConfig,
        pre_update: ["echo from-old-config"],
      };
      const postPull: RelayConfig = {
        ...baseConfig,
        pre_update: ["echo from-new-config"],
      };
      mockLoadRelayConfig.mockResolvedValue(postPull);

      await deploy({ appDir: "/app", config: prePull });

      const shellCmds = mockRunShell.mock.calls.map(([c]) => c);
      expect(shellCmds).toContain("echo from-old-config");
      expect(shellCmds).not.toContain("echo from-new-config");
    });

    it("rolls back using pre-pull compose_file when reload fails", async () => {
      const prePull: RelayConfig = {
        ...baseConfig,
        compose_file: "docker-compose.yml",
      };
      mockLoadRelayConfig.mockRejectedValue(
        new RelayConfigError("Invalid .relay.yml: missing 'name'"),
      );

      const result = await deploy({ appDir: "/app", config: prePull });
      expect(result.success).toBe(false);

      const reloadStep = result.steps.find((s) => s.name === "reload .relay.yml");
      expect(reloadStep?.status).toBe("failure");
      expect(reloadStep?.output).toContain("missing 'name'");

      // Rollback must have fired (config was on a bad commit) and used the
      // OLD compose_file — `git reset --hard` restored the OLD tree, so the
      // NEW compose_file path may not exist.
      const rollbackBuild = result.steps.find(
        (s) => s.name === "rollback: compose build",
      );
      expect(rollbackBuild?.status).toBe("success");
      const rollbackBuildCalls = mockRunExec.mock.calls
        .filter(([cmd, args]) => cmd === "docker" && args.includes("compose") && args.includes("build"));
      // Last build call must use the pre-pull compose_file (as a plain array element)
      expect(rollbackBuildCalls.at(-1)?.[1]).toContain("docker-compose.yml");
    });

    it("rollback boolean honors pre-pull config, not post-pull", async () => {
      // Intentional invariant: rollback is a safety net. An operator
      // shipping a bad commit that ALSO disables rollback in the same
      // commit should NOT be able to strand the server — the pre-pull
      // `rollback: true` keeps the safety net on for the deploy that
      // introduces the change. Flipping to `rollback: false` only takes
      // effect on the NEXT deploy.
      const prePull: RelayConfig = { ...baseConfig, rollback: true };
      const postPull: RelayConfig = { ...baseConfig, rollback: false };
      mockLoadRelayConfig.mockResolvedValue(postPull);
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "git" && args.includes("rev-parse") && !args.includes("--symbolic-full-name")) {
          return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
        }
        if (command === "git" && args.includes("--symbolic-full-name")) {
          return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args.includes("--status")) {
          return { stdout: "app\n", stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args.includes("node") && args.includes("-e")) {
          return { stdout: "", stderr: "", exitCode: 1 }; // health fails
        }
        return gitOrOk(args);
      });

      const result = await deploy({ appDir: "/app", config: prePull });

      expect(result.success).toBe(false);
      // Pre-pull rollback=true wins: rollback steps must fire
      const rollbackSteps = result.steps.filter((s) => s.name.startsWith("rollback:"));
      expect(rollbackSteps.length).toBe(5);
      // Verify the skipped-rollback branch did NOT fire (would have produced
      // a single "rollback" step with status=skipped)
      expect(result.steps.find((s) => s.name === "rollback" && s.status === "skipped"))
        .toBeUndefined();
    });

    it("emits `reload .relay.yml` on the onStep stream", async () => {
      const seen: string[] = [];
      await deploy({
        appDir: "/app",
        config: baseConfig,
        onStep: (s) => seen.push(s.name),
      });
      expect(seen).toContain("reload .relay.yml");
      // Must appear between git pull and compose build
      expect(seen.indexOf("reload .relay.yml")).toBeGreaterThan(seen.indexOf("git pull"));
      expect(seen.indexOf("reload .relay.yml")).toBeLessThan(seen.indexOf("compose build"));
    });

    it("rollback after post-pull build failure uses pre-pull compose_file", async () => {
      // Scenario: the pulled commit has a syntactically valid .relay.yml but
      // it points compose_file at a path that the new tree does not actually
      // contain. compose build fails. Rollback resets the tree to the OLD
      // commit and must compose-build using the OLD compose_file (the path
      // that exists at commitBefore), not the broken NEW one.
      const prePull: RelayConfig = {
        ...baseConfig,
        compose_file: "docker-compose.yml",
      };
      const postPull: RelayConfig = {
        ...baseConfig,
        compose_file: "missing/compose.yml",
      };
      mockLoadRelayConfig.mockResolvedValue(postPull);
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "git" && args.includes("rev-parse")) {
          return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args.includes("missing/compose.yml") && args.includes("build")) {
          return { stdout: "", stderr: "no such file", exitCode: 1 };
        }
        return gitOrOk(args);
      });

      const result = await deploy({ appDir: "/app", config: prePull });
      expect(result.success).toBe(false);

      const rollbackBuild = result.steps.find(
        (s) => s.name === "rollback: compose build",
      );
      expect(rollbackBuild).toBeDefined();
      const buildCalls = mockRunExec.mock.calls
        .filter(([cmd, args]) => cmd === "docker" && args.includes("compose") && args.includes("build"));
      const lastBuildArgs = buildCalls.at(-1)?.[1];
      // Last build must use the OLD compose_file as a plain array element (no shell quotes)
      expect(lastBuildArgs).toContain("docker-compose.yml");
      expect(lastBuildArgs).not.toContain("missing/compose.yml");
    });
  });

  it("stops on pre_update failure", async () => {
    mockRunShell.mockImplementation(async (cmd) => {
      if (cmd === "make db-generate") {
        return { stdout: "", stderr: "error", exitCode: 1 };
      }
      return { stdout: "ok", stderr: "", exitCode: 0 };
    });

    const config: RelayConfig = { ...baseConfig, pre_update: ["make db-generate"] };
    const result = await deploy({ appDir: "/app", config });

    expect(result.success).toBe(false);
    expect(result.steps.find((s) => s.name === "git pull")).toBeUndefined();
  });

  describe("step_timeout_seconds pass-through", () => {
    it("forwards { timeoutMs } to compose build, compose up, and pre_update runShell when configured", async () => {
      const config: RelayConfig = {
        ...baseConfig,
        pre_update: ["make db-generate"],
        step_timeout_seconds: 900,
      };
      mockLoadRelayConfig.mockResolvedValue(config);

      await deploy({ appDir: "/app", config });

      const buildCall = mockRunExec.mock.calls.find(
        ([cmd, args]) => cmd === "docker" && args.includes("build"),
      );
      expect(buildCall?.[3]).toEqual({ timeoutMs: 900_000 });

      const upCall = mockRunExec.mock.calls.find(
        ([cmd, args]) => cmd === "docker" && args.includes("up"),
      );
      expect(upCall?.[3]).toEqual({ timeoutMs: 900_000 });

      const preUpdateCall = mockRunShell.mock.calls.find(
        ([cmd]) => cmd === "make db-generate",
      );
      expect(preUpdateCall?.[2]).toEqual({ timeoutMs: 900_000 });

      const pullCall = mockRunExec.mock.calls.find(([cmd, args]) => cmd === "git" && args.includes("pull"));
      expect(pullCall?.[3]).toEqual({ timeoutMs: 900_000 });
    });

    it("passes {} (no timeout override) at those same call sites when step_timeout_seconds is absent", async () => {
      const config: RelayConfig = { ...baseConfig, pre_update: ["make db-generate"] };
      mockLoadRelayConfig.mockResolvedValue(config);

      await deploy({ appDir: "/app", config });

      const buildCall = mockRunExec.mock.calls.find(
        ([cmd, args]) => cmd === "docker" && args.includes("build"),
      );
      expect(buildCall?.[3]).toEqual({});

      const preUpdateCall = mockRunShell.mock.calls.find(
        ([cmd]) => cmd === "make db-generate",
      );
      expect(preUpdateCall?.[2]).toEqual({});
    });

    it("forwards { timeoutMs } to the auto-rollback compose build call", async () => {
      const config: RelayConfig = {
        ...baseConfig,
        step_timeout_seconds: 900,
      };
      mockLoadRelayConfig.mockResolvedValue(config);
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "git" && args.includes("rev-parse")) {
          return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args.includes("node") && args.includes("-e")) {
          return { stdout: "", stderr: "", exitCode: 1 }; // health fails -> triggers auto-rollback
        }
        return gitOrOk(args);
      });

      const result = await deploy({ appDir: "/app", config });
      expect(result.success).toBe(false);

      const rollbackBuildCalls = mockRunExec.mock.calls.filter(
        ([cmd, args]) => cmd === "docker" && args.includes("build"),
      );
      expect(rollbackBuildCalls.length).toBeGreaterThan(0);
      expect(rollbackBuildCalls.at(-1)?.[3]).toEqual({ timeoutMs: 900_000 });
    });

    it("annotates a timeout-killed step's output and keeps status failure", async () => {
      const config: RelayConfig = { ...baseConfig, step_timeout_seconds: 900 };
      mockLoadRelayConfig.mockResolvedValue(config);
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "git" && args.includes("rev-parse")) {
          return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args.includes("build")) {
          return {
            stdout: "",
            stderr: "",
            exitCode: 1,
            timeoutMs: 900_000,
            killReason: "timeout" as const,
          };
        }
        return gitOrOk(args);
      });

      const result = await deploy({ appDir: "/app", config });

      const buildStep = result.steps.find((s) => s.name === "compose build");
      expect(buildStep?.status).toBe("failure");
      expect(buildStep?.output).toContain("timed out after 900 s");
    });

    it("omits the duration when a timeout-killed step carries no timeoutMs", async () => {
      const config: RelayConfig = { ...baseConfig };
      mockLoadRelayConfig.mockResolvedValue(config);
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "git" && args.includes("rev-parse")) {
          return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args.includes("build")) {
          return { stdout: "", stderr: "", exitCode: 1, killReason: "timeout" as const };
        }
        return gitOrOk(args);
      });

      const result = await deploy({ appDir: "/app", config });

      const buildStep = result.steps.find((s) => s.name === "compose build");
      expect(buildStep?.status).toBe("failure");
      expect(buildStep?.output).toContain(
        "[relay] step timed out (raise step_timeout_seconds in .relay.yml)",
      );
      expect(buildStep?.output).not.toContain("after");
    });

    it("forwards { timeoutMs } to post_update runShell when configured", async () => {
      const config: RelayConfig = {
        ...baseConfig,
        post_update: ["make migrate"],
        step_timeout_seconds: 900,
      };
      mockLoadRelayConfig.mockResolvedValue(config);

      await deploy({ appDir: "/app", config });

      const postUpdateCall = mockRunShell.mock.calls.find(([cmd]) => cmd === "make migrate");
      expect(postUpdateCall?.[2]).toEqual({ timeoutMs: 900_000 });
    });

    it("forwards { timeoutMs } to the command-mode command's runShell call", async () => {
      const config: RelayConfig = {
        ...baseConfig,
        command: "./deploy.sh",
        step_timeout_seconds: 900,
      };

      await deploy({ appDir: "/app", config });

      const commandCall = mockRunShell.mock.calls.find(([cmd]) => cmd === "./deploy.sh");
      expect(commandCall?.[2]).toEqual({ timeoutMs: 900_000 });
    });

    it("forwards { timeoutMs } to the auto-rollback compose up call", async () => {
      const config: RelayConfig = {
        ...baseConfig,
        step_timeout_seconds: 900,
      };
      mockLoadRelayConfig.mockResolvedValue(config);
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "git" && args.includes("rev-parse")) {
          return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args.includes("node") && args.includes("-e")) {
          return { stdout: "", stderr: "", exitCode: 1 }; // health fails -> triggers auto-rollback
        }
        return gitOrOk(args);
      });

      const result = await deploy({ appDir: "/app", config });
      expect(result.success).toBe(false);

      const rollbackUpCalls = mockRunExec.mock.calls.filter(
        ([cmd, args]) => cmd === "docker" && args.includes("up"),
      );
      expect(rollbackUpCalls.length).toBeGreaterThan(0);
      expect(rollbackUpCalls.at(-1)?.[3]).toEqual({ timeoutMs: 900_000 });
    });
  });

  describe("maxBuffer annotation and stored-output cap", () => {
    it("annotates a maxbuffer-killed step with the exact figure derived from maxBufferBytes", async () => {
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "git" && args.includes("rev-parse")) {
          return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args.includes("build")) {
          return {
            stdout: "",
            stderr: "",
            exitCode: 1,
            timeoutMs: 300_000,
            maxBufferBytes: 16_777_216,
            killReason: "maxbuffer" as const,
          };
        }
        return gitOrOk(args);
      });

      const result = await deploy({ appDir: "/app", config: baseConfig });

      const buildStep = result.steps.find((s) => s.name === "compose build");
      expect(buildStep?.status).toBe("failure");
      expect(buildStep?.output).toContain(
        "[relay] step output exceeded the 16 MiB buffer and the process was killed",
      );
    });

    it("keeps only the last STEP_OUTPUT_MAX_CHARS characters of an oversized step output, prefixed with a truncation notice", async () => {
      const prefix = "PREFIX-";
      const filler = "x".repeat(210_000);
      const suffix = "-SUFFIX";
      const hugeStdout = prefix + filler + suffix;
      const totalLength = hugeStdout.length; // 210015

      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "git" && args.includes("rev-parse")) {
          return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args.includes("build")) {
          return { stdout: hugeStdout, stderr: "", exitCode: 0 };
        }
        return gitOrOk(args);
      });

      const result = await deploy({ appDir: "/app", config: baseConfig });

      const buildStep = result.steps.find((s) => s.name === "compose build");
      const notice = `[relay] output truncated: showing the last 200000 of ${totalLength} characters`;
      expect(buildStep?.output.startsWith(notice)).toBe(true);
      expect(buildStep?.output.endsWith(suffix)).toBe(true);
      expect(buildStep?.output.includes(prefix)).toBe(false);
      expect(buildStep?.output.length).toBe(notice.length + 1 + 200_000);
    });

    it("keeps the kill-reason line intact even when the underlying output is truncated", async () => {
      const hugeStdout = "y".repeat(250_000);

      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "git" && args.includes("rev-parse")) {
          return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args.includes("build")) {
          return {
            stdout: hugeStdout,
            stderr: "",
            exitCode: 1,
            timeoutMs: 900_000,
            killReason: "timeout" as const,
          };
        }
        return gitOrOk(args);
      });

      const result = await deploy({ appDir: "/app", config: { ...baseConfig, step_timeout_seconds: 900 } });

      const buildStep = result.steps.find((s) => s.name === "compose build");
      const killLine = "[relay] step timed out after 900 s (raise step_timeout_seconds in .relay.yml)";
      const notice = `[relay] output truncated: showing the last ${STEP_OUTPUT_MAX_CHARS} of ${hugeStdout.length} characters`;
      expect(buildStep?.output).toContain("[relay] output truncated: showing the last 200000 of");
      expect(buildStep?.output.endsWith(killLine)).toBe(true);
      // Pins that the cap is applied to the raw stdout+stderr BEFORE the
      // kill-reason line is appended (not after): the exact total length
      // below only holds when `total` in the notice reflects the
      // pre-truncation combined output length WITHOUT the kill-reason
      // line. A mutant that appends the kill line first, then caps the
      // combined string, changes both the notice's `total` figure and the
      // overall length, so this assertion catches it.
      expect(buildStep?.output.length).toBe(
        notice.length + 1 + STEP_OUTPUT_MAX_CHARS + 1 + killLine.length,
      );
    });

    it("routes a rejected exec call's Error message through the same truncation cap", async () => {
      const hugeMessage = "z".repeat(STEP_OUTPUT_MAX_CHARS + 50_000);

      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "git" && args.includes("rev-parse")) {
          return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args.includes("build")) {
          throw new Error(hugeMessage);
        }
        return gitOrOk(args);
      });

      const result = await deploy({ appDir: "/app", config: baseConfig });

      const buildStep = result.steps.find((s) => s.name === "compose build");
      const expectedNotice = `[relay] output truncated: showing the last ${STEP_OUTPUT_MAX_CHARS} of ${hugeMessage.length} characters`;
      const expectedTail = hugeMessage.slice(-STEP_OUTPUT_MAX_CHARS);
      expect(buildStep?.status).toBe("failure");
      expect(buildStep?.output.startsWith(expectedNotice)).toBe(true);
      expect(buildStep?.output).toBe(`${expectedNotice}\n${expectedTail}`);
    });

    it("returns output of exactly STEP_OUTPUT_MAX_CHARS characters verbatim, with no truncation notice", async () => {
      const exactStdout = "a".repeat(STEP_OUTPUT_MAX_CHARS);

      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "git" && args.includes("rev-parse")) {
          return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args.includes("build")) {
          return { stdout: exactStdout, stderr: "", exitCode: 0 };
        }
        return gitOrOk(args);
      });

      const result = await deploy({ appDir: "/app", config: baseConfig });

      const buildStep = result.steps.find((s) => s.name === "compose build");
      expect(buildStep?.output).toBe(exactStdout);
      expect(buildStep?.output).not.toContain("[relay] output truncated");
      expect(buildStep?.output.length).toBe(STEP_OUTPUT_MAX_CHARS);
    });
  });
});

// Task 1074feb5: the auto-rollback path (rollbackIfEnabled) used to run
// `git reset --hard` then `docker compose build`/`up` with no preflight
// gating at all — reintroducing the exact bind-mount-empty-dir incident
// class (2026-07-15) that d5e0aad9 closed for forward deploys, just via the
// rollback door instead of the deploy door. These tests pin that the
// rollback path now runs the same preflight gate before compose build/up,
// and that a blocked rollback surfaces loudly (a dedicated failed step,
// distinctly worded from a plain deploy failure) rather than silently
// proceeding to compose build/up.
describe("deploy — auto-rollback preflight gate", () => {
  it("blocks auto-rollback compose build/up when a critical preflight check fails", async () => {
    mockRunPreflightChecks.mockImplementation(async (opts) => {
      // Default-flow deploy only ever calls with phase "pre-pull" or
      // "post-pull" explicitly; the rollback gate is the only caller in
      // this flow that passes phase "all" (+ force: true) — see
      // rollbackIfEnabled's own JSDoc for why.
      if (opts.phase === "all") {
        return {
          passed: false,
          checks: [
            {
              name: "compose_bind_mount_sources_exist",
              passed: false,
              message: "Missing compose bind-mount source path(s)",
              critical: true,
            },
          ],
        };
      }
      return { passed: true, checks: [] };
    });
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse") && !args.includes("--symbolic-full-name")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("--symbolic-full-name")) {
        return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("--status")) {
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        return { stdout: "", stderr: "", exitCode: 1 }; // health check fails -> triggers auto-rollback
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });

    expect(result.success).toBe(false);
    const rollbackSteps = result.steps.filter((s) => s.name.startsWith("rollback:"));
    expect(rollbackSteps.map((s) => s.name)).toEqual(["rollback: git reset", "rollback: preflight"]);
    const preflightStep = rollbackSteps.find((s) => s.name === "rollback: preflight");
    expect(preflightStep?.status).toBe("failure");
    // Message must clearly read as a BLOCKED rollback, not a generic deploy
    // failure — the risk the spec explicitly calls out. (A companion
    // `not.toContain("deploy failed")` assertion used to sit here; the
    // production string is "not a deploy failure" — different wording —
    // so that assertion could never fail and was struck as inert.)
    expect(preflightStep?.output).toContain("ROLLBACK BLOCKED");
    // compose build/up for the rollback must never have run: only the
    // forward-deploy's own (failed-health) build/up calls are present.
    const buildCalls = mockRunExec.mock.calls.filter(
      ([cmd, args]) => cmd === "docker" && args.includes("compose") && args.includes("build"),
    );
    expect(buildCalls).toHaveLength(1); // forward deploy only, no rollback rebuild
    const upCalls = mockRunExec.mock.calls.filter(
      ([cmd, args]) => cmd === "docker" && args.includes("compose") && args.includes("up"),
    );
    expect(upCalls).toHaveLength(1); // forward deploy only, no rollback restart
  });

  it("runs auto-rollback compose build/up through to completion when preflight passes", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse") && !args.includes("--symbolic-full-name")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("--symbolic-full-name")) {
        return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("--status")) {
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        return { stdout: "", stderr: "", exitCode: 1 };
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });

    expect(result.success).toBe(false);
    const rollbackSteps = result.steps.filter((s) => s.name.startsWith("rollback:"));
    expect(rollbackSteps.map((s) => s.name)).toEqual([
      "rollback: git reset",
      "rollback: preflight",
      "rollback: compose build",
      "rollback: compose up",
      "rollback: health check",
    ]);
    // Everything up to the restart succeeded; this mock keeps every health
    // probe failing, so the rollback's own health check is the one failure.
    expect(rollbackSteps.slice(0, 4).every((s) => s.status === "success")).toBe(true);
    expect(rollbackSteps[4]?.status).toBe("failure");

    // Rollback preflight must be gated by exactly the three critical checks:
    // apps_root_mount_congruence ("pre-pull" bucket),
    // compose_bind_mount_sources_exist and compose_drift ("post-pull" bucket),
    // via `only`, with `phase: "all"` so both buckets are visited and
    // `force: true` for defense in depth. The other 6 checks (git-pull-only
    // or non-critical signal) must not even be requested.
    const rollbackPreflightCall = mockRunPreflightChecks.mock.calls.find((c) => c[0].phase === "all");
    expect(rollbackPreflightCall?.[0].force).toBe(true);
    expect(rollbackPreflightCall?.[0].only).toEqual([
      "apps_root_mount_congruence",
      "compose_bind_mount_sources_exist",
      "compose_drift",
    ]);
  });
});

// After an auto-rollback restored the old stack, that stack gets the same
// health check a regular deploy gets, and an unhealthy rollback is reported
// loudly. The deploy result is a failure in every case (the deploy itself
// failed); the rollback health step only says whether the site is back.
describe("deploy: auto-rollback health check", () => {
  const preDeploy: RelayConfig = {
    ...baseConfig,
    health: "/old-health",
    health_port: 3100,
    compose_file: "old.yml",
  };
  const postPull: RelayConfig = {
    ...baseConfig,
    health: "/new-health",
    health_port: 4100,
    compose_file: "new.yml",
  };

  interface ExecProbe {
    rolledBack: boolean;
    probes: Array<{ afterReset: boolean; composeFile: string; snippet: string }>;
    psAfterReset: number;
  }

  /**
   * Stateful exec mock. `healthy(probe)` decides whether a health probe
   * (docker compose exec ... node -e) answers; everything else succeeds.
   * `rolledBack` flips when `git reset` is seen, so probes can be told apart
   * into the forward deploy's and the rollback's.
   */
  function mockStack(
    healthy: (p: { afterReset: boolean; composeFile: string; snippet: string }) => boolean,
    overrides: (command: string, args: string[]) => { stdout: string; stderr: string; exitCode: number; killReason?: "timeout" } | undefined = () => undefined,
  ): ExecProbe {
    const state: ExecProbe = { rolledBack: false, probes: [], psAfterReset: 0 };
    mockRunExec.mockImplementation(async (command, args) => {
      const override = overrides(command, args);
      if (override) return override;
      if (command === "git" && args.includes("reset")) {
        state.rolledBack = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("rev-parse") && !args.includes("--symbolic-full-name")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("--symbolic-full-name")) {
        return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("--status")) {
        if (state.rolledBack) state.psAfterReset += 1;
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        const probe = {
          afterReset: state.rolledBack,
          composeFile: args[args.indexOf("-f") + 1] ?? "",
          snippet: args.at(-1) ?? "",
        };
        state.probes.push(probe);
        return healthy(probe)
          ? { stdout: "HTTP_STATUS=200", stderr: "", exitCode: 0 }
          : { stdout: "HTTP_STATUS=503", stderr: "", exitCode: 1 };
      }
      if (command === "docker" && args.includes("logs")) {
        return { stdout: "app  | rolled-back container log line\n", stderr: "", exitCode: 0 };
      }
      return gitOrOk(args);
    });
    return state;
  }

  it("healthy rollback: health step succeeds, deploy result is still a failure", async () => {
    mockLoadRelayConfig.mockResolvedValue(postPull);
    // Forward deploy (post-pull config) is unhealthy; the old stack is fine.
    mockStack((p) => p.afterReset);
    const seen: string[] = [];

    const result = await deploy({ appDir: "/app", config: preDeploy, onStep: (s) => seen.push(s.name) });

    expect(result.success).toBe(false);
    expect(result.steps.find((s) => s.name === "health check")?.status).toBe("failure");
    const rbHealth = result.steps.find((s) => s.name === "rollback: health check");
    expect(rbHealth?.status).toBe("success");
    expect(rbHealth?.output).toContain("Rollback healthy");
    expect(rbHealth?.output).toContain("/old-health");
    expect(rbHealth?.output).not.toContain("UNHEALTHY");
    // Health check is the last step, after the restart.
    expect(result.steps.at(-1)?.name).toBe("rollback: health check");
    expect(result.steps.map((s) => s.name).indexOf("rollback: health check")).toBeGreaterThan(
      result.steps.map((s) => s.name).indexOf("rollback: compose up"),
    );
    // Streamed too, so an SSE listener sees it before `done`.
    expect(seen).toEqual(result.steps.map((s) => s.name));
  });

  it("unhealthy rollback: failed step says the site may be down, with probe detail and log excerpt", async () => {
    mockLoadRelayConfig.mockResolvedValue(postPull);
    const state = mockStack(() => false);

    const result = await deploy({ appDir: "/app", config: preDeploy });

    expect(result.success).toBe(false);
    const rbHealth = result.steps.find((s) => s.name === "rollback: health check");
    expect(rbHealth?.status).toBe("failure");
    expect(rbHealth?.output).toContain("ROLLBACK UNHEALTHY");
    expect(rbHealth?.output).toContain("site may be down");
    expect(rbHealth?.output).toContain("abc123"); // names the commit it rolled back to
    expect(rbHealth?.output).toContain("HTTP_STATUS=503"); // last probe
    expect(rbHealth?.output).toContain("old-health");
    expect(rbHealth?.output).toContain("rolled-back container log line"); // log excerpt
    // Same retry behaviour as the deploy check: 5 attempts, one service, one port.
    expect(state.psAfterReset).toBe(5);
    expect(state.probes.filter((p) => p.afterReset)).toHaveLength(5);
    // The rollback failure did not turn into a second rollback or a success.
    expect(result.steps.filter((s) => s.name === "rollback: git reset")).toHaveLength(1);
  });

  it("unhealthy rollback with no running service reports it instead of probing", async () => {
    mockLoadRelayConfig.mockResolvedValue(postPull);
    mockStack(() => false, (command, args) =>
      command === "docker" && args.includes("--status")
        ? { stdout: "", stderr: "", exitCode: 0 }
        : undefined,
    );

    const result = await deploy({ appDir: "/app", config: preDeploy });

    const rbHealth = result.steps.find((s) => s.name === "rollback: health check");
    expect(rbHealth?.status).toBe("failure");
    expect(rbHealth?.output).toContain("ROLLBACK UNHEALTHY");
    expect(rbHealth?.output).toContain("no running service was reachable to probe");
  });

  it("unhealthy rollback with an unanswered service list keeps the rollback wording", async () => {
    mockLoadRelayConfig.mockResolvedValue(postPull);
    mockStack(() => false, (command, args) =>
      command === "docker" && args.includes("--status")
        ? { stdout: "", stderr: "", exitCode: 130, killReason: "timeout" }
        : undefined,
    );

    const result = await deploy({ appDir: "/app", config: preDeploy });

    const rbHealth = result.steps.find((s) => s.name === "rollback: health check");
    expect(rbHealth?.status).toBe("failure");
    expect(rbHealth?.output).toContain("ROLLBACK UNHEALTHY");
    expect(rbHealth?.output).toContain("listing the running services timed out after 30000 ms");
  });

  // Every pull-path trigger that reaches the rollback must health-check the
  // rolled-back stack with the PRE-deploy config. Pre-deploy and post-pull
  // configs differ in health path, health_port and compose_file, and only the
  // pre-deploy endpoint answers, so a probe built from the post-pull config
  // fails the step.
  type ForwardFailure = {
    trigger: string;
    post: RelayConfig;
    setup: () => void;
    overrides?: (command: string, args: string[]) => { stdout: string; stderr: string; exitCode: number } | undefined;
    forwardProbes: boolean;
  };
  const failures: ForwardFailure[] = [
    {
      trigger: "reload .relay.yml fails",
      post: postPull,
      setup: () => {
        mockLoadRelayConfig.mockRejectedValue(new Error("broken .relay.yml"));
      },
      forwardProbes: false,
    },
    {
      trigger: "compose build fails",
      post: postPull,
      setup: () => {},
      overrides: (command, args) =>
        command === "docker" && args.includes("build") && args.includes("new.yml")
          ? { stdout: "", stderr: "build broke", exitCode: 1 }
          : undefined,
      forwardProbes: false,
    },
    {
      trigger: "compose up fails",
      post: postPull,
      setup: () => {},
      overrides: (command, args) =>
        command === "docker" && args.includes("up") && args.includes("new.yml")
          ? { stdout: "", stderr: "up broke", exitCode: 1 }
          : undefined,
      forwardProbes: false,
    },
    {
      trigger: "post_update fails",
      post: { ...postPull, post_update: ["./migrate.sh"] },
      setup: () => {
        mockRunShell.mockResolvedValue({ stdout: "", stderr: "migrate broke", exitCode: 1 });
      },
      forwardProbes: false,
    },
    {
      trigger: "forward health check fails",
      post: postPull,
      setup: () => {},
      forwardProbes: true,
    },
  ];

  it.each(failures)(
    "probes with the pre-deploy health path, port and compose_file, not the post-pull ones: $trigger",
    async ({ post, setup, overrides, forwardProbes }) => {
      mockLoadRelayConfig.mockResolvedValue(post);
      setup();
      const state = mockStack(
        (p) => p.snippet.includes("localhost:3100/old-health") && p.composeFile === "old.yml",
        overrides,
      );

      const result = await deploy({ appDir: "/app", config: preDeploy });

      expect(result.success).toBe(false);
      expect(result.steps.find((s) => s.name === "rollback: health check")?.status).toBe("success");
      const afterReset = state.probes.filter((p) => p.afterReset);
      expect(afterReset.length).toBeGreaterThan(0);
      for (const p of afterReset) {
        expect(p.snippet).toContain("localhost:3100/old-health");
        expect(p.snippet).not.toContain("new-health");
        expect(p.composeFile).toBe("old.yml");
      }
      const forward = state.probes.filter((p) => !p.afterReset);
      if (forwardProbes) {
        // The forward deploy's own check still used the post-pull config.
        expect(forward.length).toBeGreaterThan(0);
        for (const p of forward) {
          expect(p.snippet).toContain("localhost:4100/new-health");
          expect(p.composeFile).toBe("new.yml");
        }
      } else {
        expect(forward).toHaveLength(0);
      }
    },
  );

  it("no health endpoint configured: skipped step with a note, no probe, no failure of the rollback", async () => {
    // The schema requires a non-empty `health`; this pins the defensive branch.
    const noHealth: RelayConfig = { ...preDeploy, health: "  " };
    mockLoadRelayConfig.mockResolvedValue(postPull);
    const state = mockStack((p) => p.afterReset);

    const result = await deploy({ appDir: "/app", config: noHealth });

    expect(result.success).toBe(false);
    const rbHealth = result.steps.find((s) => s.name === "rollback: health check");
    expect(rbHealth?.status).toBe("skipped");
    expect(rbHealth?.output).toContain("No health endpoint configured");
    expect(state.probes.filter((p) => p.afterReset)).toHaveLength(0);
    expect(state.psAfterReset).toBe(0);
  });

  it("rollback compose up failure: no health check runs", async () => {
    mockLoadRelayConfig.mockResolvedValue(postPull);
    const state = mockStack(
      () => false,
      (command, args) => {
        if (
          command === "docker" &&
          args.includes("up") &&
          args.includes("old.yml")
        ) {
          return { stdout: "", stderr: "cannot start", exitCode: 1 };
        }
        return undefined;
      },
    );

    const result = await deploy({ appDir: "/app", config: preDeploy });

    expect(result.success).toBe(false);
    expect(result.steps.find((s) => s.name === "rollback: compose up")?.status).toBe("failure");
    expect(result.steps.find((s) => s.name === "rollback: health check")).toBeUndefined();
    expect(state.psAfterReset).toBe(0);
  });

  it("rollback compose build failure: no health check runs", async () => {
    mockLoadRelayConfig.mockResolvedValue(postPull);
    const state = mockStack(
      () => false,
      (command, args) => {
        if (
          command === "docker" &&
          args.includes("build") &&
          args.includes("old.yml")
        ) {
          return { stdout: "", stderr: "cannot build", exitCode: 1 };
        }
        return undefined;
      },
    );

    const result = await deploy({ appDir: "/app", config: preDeploy });

    expect(result.success).toBe(false);
    expect(result.steps.find((s) => s.name === "rollback: compose build")?.status).toBe("failure");
    expect(result.steps.find((s) => s.name === "rollback: compose up")).toBeUndefined();
    expect(result.steps.find((s) => s.name === "rollback: health check")).toBeUndefined();
    expect(state.psAfterReset).toBe(0);
  });

  it("blocked rollback preflight: no health check runs (existing behaviour unchanged)", async () => {
    mockLoadRelayConfig.mockResolvedValue(postPull);
    mockRunPreflightChecks.mockImplementation(async (opts) =>
      opts.phase === "all"
        ? { passed: false, checks: [{ name: "apps_root_mount_congruence", passed: false, message: "mismatch", critical: true }] }
        : { passed: true, checks: [] },
    );
    const state = mockStack((p) => p.afterReset);

    const result = await deploy({ appDir: "/app", config: preDeploy });

    expect(result.success).toBe(false);
    expect(result.steps.find((s) => s.name === "rollback: preflight")?.status).toBe("failure");
    expect(result.steps.find((s) => s.name === "rollback: health check")).toBeUndefined();
    expect(state.psAfterReset).toBe(0);
  });

  it("rollback disabled: no rollback steps and no rollback health check", async () => {
    const noRollback: RelayConfig = { ...preDeploy, rollback: false };
    mockLoadRelayConfig.mockResolvedValue(postPull);
    mockStack(() => false);

    const result = await deploy({ appDir: "/app", config: noRollback });

    expect(result.success).toBe(false);
    expect(result.steps.find((s) => s.name === "rollback")?.status).toBe("skipped");
    expect(result.steps.find((s) => s.name === "rollback: health check")).toBeUndefined();
  });

  it("custom command flow: rollback after a failed health check is health-checked with the pre-command config", async () => {
    const preCommand: RelayConfig = { ...preDeploy, command: "./deploy.sh" };
    mockLoadRelayConfig.mockResolvedValue({ ...postPull, command: "./deploy.sh" });
    const state = mockStack((p) => p.afterReset);

    const result = await deploy({ appDir: "/app", config: preCommand });

    expect(result.success).toBe(false);
    const rbHealth = result.steps.find((s) => s.name === "rollback: health check");
    expect(rbHealth?.status).toBe("success");
    for (const p of state.probes.filter((x) => x.afterReset)) {
      expect(p.snippet).toContain("localhost:3100/old-health");
      expect(p.composeFile).toBe("old.yml");
    }
  });

  it("custom command flow: unhealthy rollback is reported as failed", async () => {
    const preCommand: RelayConfig = { ...preDeploy, command: "./deploy.sh" };
    mockLoadRelayConfig.mockResolvedValue({ ...postPull, command: "./deploy.sh" });
    mockStack(() => false);

    const result = await deploy({ appDir: "/app", config: preCommand });

    expect(result.success).toBe(false);
    const rbHealth = result.steps.find((s) => s.name === "rollback: health check");
    expect(rbHealth?.status).toBe("failure");
    expect(rbHealth?.output).toContain("site may be down");
  });
});

// Regression for agent-tasks task 1210d61f:
// Preflight used to run in services/apps.ts BEFORE git pull, so a commit
// that fixed a broken .relay.yml never got applied — preflight kept failing
// against the stale pre-pull config on disk. Preflight now runs inside
// deploy() after pull+reload, so the merged fix wins on the first deploy.
describe("deploy — preflight gate", () => {
  it("runs post-pull preflight AFTER git pull + reload (default flow)", async () => {
    const onStep = vi.fn();
    const result = await deploy({ appDir: "/app", config: baseConfig, onStep });
    expect(result.success).toBe(true);
    const names = result.steps.map((s) => s.name);
    // Ordering invariant: pre-pull → pull → reload → post-pull → build.
    expect(names.indexOf("preflight (pre-pull)")).toBeLessThan(names.indexOf("git pull"));
    expect(names.indexOf("preflight (post-pull)")).toBeGreaterThan(names.indexOf("git pull"));
    expect(names.indexOf("preflight (post-pull)")).toBeGreaterThan(
      names.indexOf("reload .relay.yml"),
    );
    expect(names.indexOf("preflight (post-pull)")).toBeLessThan(names.indexOf("compose build"));
  });

  it("regression: preflight against a broken pre-pull config but fixed post-pull config SUCCEEDS", async () => {
    // Scenario: a commit fixes .relay.yml (pre-pull = busted, post-pull = ok).
    // Pre-PR: deployAppStreaming read pre-pull config → preflight failed →
    // deploy never reached git pull → broken config stays on disk → next
    // deploy repeats the same failure forever. Operator workaround was SSH
    // + manual `git pull`.
    //
    // Post-PR: post-pull preflight sees the fixed config. The pre-pull
    // preflight only runs git checks (clean tree + reachable remote), so
    // a busted compose_file in the pre-pull config doesn't block here.
    const prePullBusted: RelayConfig = {
      ...baseConfig,
      // Points at a non-compose file — mimics the agent-planforge #63 bug.
      compose_file: "server/Dockerfile",
    };
    const postPullFixed: RelayConfig = {
      ...baseConfig,
      compose_file: "docker-compose.yml",
    };
    mockLoadRelayConfig.mockResolvedValue(postPullFixed);
    // Phase-aware mock: pre-pull is git-only (always passes here),
    // post-pull validates compose_file (passes only on the fixed config).
    mockRunPreflightChecks.mockImplementation(async (opts) => {
      if (opts.phase === "pre-pull") {
        return { passed: true, checks: [] };
      }
      if (opts.config.compose_file === "docker-compose.yml") {
        return { passed: true, checks: [] };
      }
      return {
        passed: false,
        checks: [
          { name: "compose_file_exists", passed: false, message: "bad file", critical: true },
        ],
      };
    });

    const result = await deploy({ appDir: "/app", config: prePullBusted });
    expect(result.success).toBe(true);
    expect("blocked" in result && result.blocked).toBeFalsy();
    // Two preflight invocations now: pre-pull (busted config, git phase)
    // then post-pull (fixed config, config phase). The post-pull call is
    // what actually validates compose_file_exists.
    const calls = mockRunPreflightChecks.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][0].phase).toBe("pre-pull");
    expect(calls[1][0].phase).toBe("post-pull");
    expect(calls[1][0].config.compose_file).toBe("docker-compose.yml");
  });

  it("blocks the deploy with a DeployBlockedResult when post-pull preflight fails", async () => {
    // Pre-pull passes (default mock), post-pull fails. The blocked
    // result must carry the post-pull report and the step list must
    // include the post-pull preflight as a failure but stop before
    // compose build / up.
    mockRunPreflightChecks.mockImplementation(async (opts) => {
      if (opts.phase === "pre-pull") {
        return { passed: true, checks: [] };
      }
      return {
        passed: false,
        checks: [
          { name: "compose_file_exists", passed: false, message: "not found", critical: true },
          { name: "health_defined", passed: true, message: "/health", critical: true },
        ],
      };
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });
    expect(result.success).toBe(false);
    expect("blocked" in result && result.blocked).toBe(true);
    if ("blocked" in result) {
      expect(result.preflight.passed).toBe(false);
      expect(result.preflight.checks).toHaveLength(2);
      const postPullStep = result.steps.find((s) => s.name === "preflight (post-pull)");
      expect(postPullStep?.status).toBe("failure");
      // No compose build / up ran — we aborted before them
      expect(result.steps.find((s) => s.name === "compose build")).toBeUndefined();
    }
  });

  it("blocks the deploy BEFORE git pull when pre-pull preflight fails (dirty tree)", async () => {
    // The whole point of having a pre-pull phase: catch a dirty working
    // tree before `git pull` clobbers it. Asserting that `git pull`
    // never ran is half the contract; the other half is that the
    // blocked result carries the pre-pull report, not a stale
    // "everything passed" one.
    mockRunPreflightChecks.mockImplementation(async (opts) => {
      if (opts.phase === "pre-pull") {
        return {
          passed: false,
          checks: [
            { name: "git_clean", passed: false, message: "Uncommitted changes", critical: false },
          ],
        };
      }
      return { passed: true, checks: [] };
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });
    expect(result.success).toBe(false);
    expect("blocked" in result && result.blocked).toBe(true);
    // git pull MUST NOT have been invoked.
    const gitPullCall = mockRunExec.mock.calls.find(
      ([cmd, args]) => cmd === "git" && args.includes("pull"),
    );
    expect(gitPullCall).toBeUndefined();
    // post-pull preflight must NOT have been called either — we
    // short-circuited at the pre-pull gate.
    const postPullCall = mockRunPreflightChecks.mock.calls.find(
      (c) => c[0].phase === "post-pull",
    );
    expect(postPullCall).toBeUndefined();
    // Step list stops at preflight (pre-pull) as a failure.
    if ("blocked" in result) {
      const prePullStep = result.steps.find((s) => s.name === "preflight (pre-pull)");
      expect(prePullStep?.status).toBe("failure");
      expect(result.steps.find((s) => s.name === "git pull")).toBeUndefined();
      expect(result.steps.find((s) => s.name === "compose build")).toBeUndefined();
    }
  });

  it("command-mode preflight runs BEFORE the command (pre-pull gate preserved)", async () => {
    // Command mode is opaque — the command may or may not pull, so preflight
    // happens pre-command against whatever .relay.yml is on disk. This
    // matches the pre-PR behavior for command mode.
    const config: RelayConfig = { ...baseConfig, command: "./custom.sh" };
    const result = await deploy({ appDir: "/app", config });
    expect(result.success).toBe(true);
    const names = result.steps.map((s) => s.name);
    expect(names.indexOf("preflight")).toBe(0);
    expect(names.indexOf("preflight")).toBeLessThan(names.indexOf("command: ./custom.sh"));
  });

  it("command-mode preflight failure blocks before the command runs", async () => {
    mockRunPreflightChecks.mockResolvedValue({
      passed: false,
      checks: [{ name: "compose_file_exists", passed: false, message: "x", critical: true }],
    });
    const config: RelayConfig = { ...baseConfig, command: "./custom.sh" };
    const result = await deploy({ appDir: "/app", config });
    expect(result.success).toBe(false);
    expect("blocked" in result && result.blocked).toBe(true);
    expect(result.steps.find((s) => s.name.startsWith("command:"))).toBeUndefined();
  });

  it("propagates `force` into preflight (non-critical checks skipped)", async () => {
    await deploy({ appDir: "/app", config: baseConfig, force: true });
    const callArgs = mockRunPreflightChecks.mock.calls[0][0];
    expect(callArgs.force).toBe(true);
  });
});

describe("deploy — custom command flow", () => {
  it("runs custom command instead of default flow", async () => {
    const config: RelayConfig = { ...baseConfig, command: "./deploy.sh" };

    const result = await deploy({ appDir: "/app", config });

    expect(result.success).toBe(true);
    expect(result.steps.map((s) => s.name)).toEqual([
      "preflight",
      "command: ./deploy.sh",
      "reload .relay.yml",
      "health check",
      "build cache prune",
    ]);
    // No git pull, compose build/up
    expect(result.steps.find((s) => s.name === "git pull")).toBeUndefined();
  });

  it("rolls back on health failure after custom command", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("--status")) {
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        return { stdout: "", stderr: "", exitCode: 1 };
      }
      return gitOrOk(args);
    });
    const config: RelayConfig = { ...baseConfig, command: "./deploy.sh" };

    const result = await deploy({ appDir: "/app", config });

    expect(result.success).toBe(false);
    expect(result.steps.find((s) => s.name.startsWith("rollback:"))).toBeDefined();
  });

  it("reloads .relay.yml after the custom command so health uses post-command config", async () => {
    const preCommand: RelayConfig = { ...baseConfig, command: "./deploy.sh", health: "/old-health" };
    const postCommand: RelayConfig = { ...baseConfig, command: "./deploy.sh", health: "/new-health" };
    mockLoadRelayConfig.mockResolvedValue(postCommand);

    let probedPath = "";
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse")) {
        return { stdout: "abc\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("--status")) {
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        const jsSnippet = args.at(-1) ?? "";
        const match = jsSnippet.match(/fetch\('http:\/\/localhost:\d+(\/[^']+)',/);
        if (match) probedPath = match[1]!;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: preCommand });

    expect(result.success).toBe(true);
    expect(probedPath).toBe("/new-health");
  });

  it("rolls back with pre-command config when reload fails", async () => {
    const preCommand: RelayConfig = { ...baseConfig, command: "./deploy.sh", compose_file: "pre.yml" };
    mockLoadRelayConfig.mockRejectedValue(
      new (await import("../config/relay.js")).RelayConfigError("Invalid .relay.yml:\n  name: required"),
    );

    const result = await deploy({ appDir: "/app", config: preCommand });

    expect(result.success).toBe(false);
    const reloadStep = result.steps.find((s) => s.name === "reload .relay.yml");
    expect(reloadStep?.status).toBe("failure");
    expect(reloadStep?.output).toContain("Invalid .relay.yml");
    // Rollback uses pre-command compose_file.
    const rollbackBuild = result.steps.find((s) => s.name === "rollback: compose build");
    expect(rollbackBuild).toBeDefined();
    const rollbackRebuild = mockRunExec.mock.calls.find(
      ([cmd, args]) => cmd === "docker" && args.includes("compose") && args.includes("pre.yml") && args.includes("build"),
    );
    expect(rollbackRebuild).toBeDefined();
    // Health check must not have run — reload failed before it.
    expect(result.steps.find((s) => s.name === "health check")).toBeUndefined();
  });

  it("emits reload .relay.yml on the onStep stream after command", async () => {
    const config: RelayConfig = { ...baseConfig, command: "./deploy.sh" };
    const seen: string[] = [];
    await deploy({ appDir: "/app", config, onStep: (s) => seen.push(s.name) });

    expect(seen).toContain("reload .relay.yml");
    expect(seen.indexOf("reload .relay.yml")).toBeGreaterThan(seen.indexOf("command: ./deploy.sh"));
    expect(seen.indexOf("reload .relay.yml")).toBeLessThan(seen.indexOf("health check"));
  });
});

describe("deploy — result structure", () => {
  it("returns structured result with all fields", async () => {
    const result = await deploy({ appDir: "/app", config: baseConfig });

    expect(result).toHaveProperty("success");
    expect(result).toHaveProperty("durationMs");
    expect(result).toHaveProperty("commitBefore");
    expect(result).toHaveProperty("commitAfter");
    expect(result).toHaveProperty("steps");
    for (const step of result.steps) {
      expect(step).toHaveProperty("name");
      expect(step).toHaveProperty("status");
      expect(step).toHaveProperty("output");
      expect(step).toHaveProperty("durationMs");
    }
  });
});

describe("deploy: one operation per app directory", () => {
  beforeEach(() => resetOperationLockForTests());
  afterEach(() => resetOperationLockForTests());

  it("refuses a second direct deploy of the same directory while the first runs", async () => {
    let finishBuild!: () => void;
    const build = new Promise<void>((resolve) => {
      finishBuild = resolve;
    });
    let held = false;
    mockRunExec.mockImplementation(async (command, args) => {
      // Only the first build is held, so a second deploy that is let in runs to its end.
      if (command === "docker" && args.includes("build") && !held) {
        held = true;
        await build;
      }
      if (command === "git" && args.includes("rev-parse")) return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      return gitOrOk(args);
    });

    const first = deploy({ appDir: "/apps/demo", config: baseConfig, branch: "main" });
    await expect(deploy({ appDir: "/apps/demo", config: baseConfig, branch: "main" })).rejects.toThrow(
      /^Cannot start deploy: deploy of demo is already in progress since /,
    );

    finishBuild();
    await expect(first).resolves.toMatchObject({ success: true });
    // The refused call left no entry behind.
    expect(isOperationLocked()).toBe(false);
  });
});

// The deploy's on-disk marker: what the next start reads (reconcileInterruptedDeploys,
// tested in server.test.ts) to record a deploy the relay died in.
describe("deploy: on-disk marker", () => {
  const commandConfig: RelayConfig = { ...baseConfig, command: "./deploy.sh" };
  const hookConfig: RelayConfig = { ...baseConfig, pre_update: ["echo pre"] };

  async function markerNames(): Promise<string[]> {
    return (await readdir(appsDir)).filter((n) => n.startsWith(".relay-deploy-"));
  }

  const passed = { passed: true, checks: [{ name: "compose_file_exists", passed: true, message: "ok", critical: true }] };
  const blocked = { passed: false, checks: [{ name: "compose_file_exists", passed: false, message: "missing", critical: true }] };

  it.each([
    { flow: "default, no pre_update hook (seen at git pull)", config: baseConfig, phase: "pre_update", trigger: "pull" },
    { flow: "default, with pre_update hook (seen at the hook)", config: hookConfig, phase: "pre_update", trigger: "shell" },
    { flow: "custom command (seen at the command)", config: commandConfig, phase: "command", trigger: "shell" },
  ] as const)("is on disk with app, commit, start time and phase while the deploy runs: $flow", async ({ config, phase, trigger }) => {
    const seen: string[][] = [];
    const contents: unknown[] = [];
    const snapshot = async () => {
      const names = await markerNames();
      seen.push(names);
      for (const n of names) contents.push(JSON.parse(await readFile(join(appsDir, n), "utf-8")));
    };
    if (trigger === "shell") mockRunShell.mockImplementation(async () => { await snapshot(); return { stdout: "ok", stderr: "", exitCode: 0 }; });
    else {
      const base = mockRunExec.getMockImplementation()!;
      mockRunExec.mockImplementation(async (command, args, cwd, opts) => {
        if (command === "git" && args.includes("pull")) await snapshot();
        return base(command, args, cwd, opts);
      });
    }
    const before = Date.now();

    const result = await deploy({ appDir: "/srv/apps/my.app", config, branch: "main" });

    expect(result.success).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveLength(1);
    expect(seen[0]![0]).toMatch(/^\.relay-deploy-my\.app\.[0-9a-f-]{36}\.json$/);
    // A deploy marker carries kind "deploy" and an id equal to the uuid in its
    // name (the id the reconcile records the entry against).
    expect(contents).toEqual([
      { app: "my.app", commitBefore: HEAD, startedAt: expect.any(String), phase, kind: "deploy", id: expect.stringMatching(/^[0-9a-f-]{36}$/) },
    ]);
    expect((contents[0] as { id: string }).id).toBe(seen[0]![0]!.slice(".relay-deploy-my.app.".length, -".json".length));
    const startedAt = Date.parse((contents[0] as { startedAt: string }).startedAt);
    expect(startedAt).toBeGreaterThanOrEqual(before);
    expect(startedAt).toBeLessThanOrEqual(Date.now());
  });

  it.each([
    { flow: "default", config: baseConfig },
    { flow: "custom command", config: commandConfig },
  ])("is not written before the pre-flight has passed: $flow", async ({ config }) => {
    const atPreflight: string[][] = [];
    mockRunPreflightChecks.mockImplementation(async () => {
      atPreflight.push(await markerNames());
      return passed;
    });

    await deploy({ appDir: "/app", config, branch: "main" });

    // The first preflight call is the pre-pull one (command mode has just one).
    expect(atPreflight[0]).toEqual([]);
  });

  it.each([
    { outcome: "success", config: baseConfig, setup: () => {}, expectation: "resolves", success: true },
    {
      outcome: "failed step (git pull)",
      config: baseConfig,
      setup: () => {
        const base = mockRunExec.getMockImplementation()!;
        mockRunExec.mockImplementation(async (command, args, cwd, opts) =>
          command === "git" && args.includes("pull") ? { stdout: "", stderr: "boom", exitCode: 1 } : base(command, args, cwd, opts),
        );
      },
      expectation: "resolves",
      success: false,
    },
    {
      outcome: "blocked by the pre-pull preflight",
      config: baseConfig,
      setup: () => mockRunPreflightChecks.mockResolvedValue(blocked),
      expectation: "resolves",
      success: false,
    },
    {
      outcome: "blocked by the post-pull preflight (after the pull)",
      config: baseConfig,
      setup: () =>
        mockRunPreflightChecks.mockImplementation(async (o) => (o.phase === "post-pull" ? blocked : passed)),
      expectation: "resolves",
      success: false,
    },
    {
      outcome: "exception thrown by the post-pull preflight",
      config: baseConfig,
      setup: () =>
        mockRunPreflightChecks.mockImplementation(async (o) => {
          if (o.phase === "post-pull") throw new Error("preflight exploded");
          return passed;
        }),
      expectation: "rejects",
      success: false,
    },
    { outcome: "custom command success", config: commandConfig, setup: () => {}, expectation: "resolves", success: true },
    {
      outcome: "custom command failed",
      config: commandConfig,
      setup: () => mockRunShell.mockResolvedValue({ stdout: "", stderr: "boom", exitCode: 1 }),
      expectation: "resolves",
      success: false,
    },
    {
      outcome: "custom command blocked by the preflight",
      config: commandConfig,
      setup: () => mockRunPreflightChecks.mockResolvedValue(blocked),
      expectation: "resolves",
      success: false,
    },
  ] as const)("leaves no marker or temp file behind: $outcome", async ({ config, setup, expectation, success }) => {
    setup();

    const run = deploy({ appDir: "/app", config, branch: "main" });
    if (expectation === "rejects") {
      await expect(run).rejects.toThrow("preflight exploded");
    } else {
      expect((await run).success).toBe(success);
    }

    expect(await readdir(appsDir)).toEqual([]);
  });

  it("warns and still deploys when the marker cannot be written", async () => {
    // APPS_DIR names a regular file, so neither mkdir nor the write can succeed.
    const notADir = join(appsDir, "a-file");
    await writeFile(notADir, "x");
    (env as { APPS_DIR: string }).APPS_DIR = notADir;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main" });

      expect(result.success).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not write the deploy marker for app/));
    } finally {
      warn.mockRestore();
    }
    expect(await readdir(appsDir)).toEqual(["a-file"]);
  });
});

// Start-up reconcile: every marker still in APPS_DIR belongs to a deploy the
// previous process never finished. Driven directly because createApp() gives
// no completion signal for the negative rows (the wiring itself is covered in
// server.test.ts).
describe("reconcileInterruptedDeploys", () => {
  const startedAgo = (ms: number) => new Date(Date.now() - ms).toISOString();
  const marker = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ app: "demo", commitBefore: "abc123", startedAt: startedAgo(90_000), phase: "pre_update", ...over });

  it("turns each orphaned marker into an interrupted history entry, deletes it and warns", async () => {
    const startedAt = startedAgo(90_000);
    await writeFile(join(appsDir, ".relay-deploy-rec-a.1111.json"), marker({ app: "rec-a", startedAt, commitBefore: "c0ffee" }));
    await writeFile(join(appsDir, ".relay-deploy-rec-b.2222.json"), marker({ app: "rec-b", phase: "command" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await reconcileInterruptedDeploys()).toBe(2);

      const [a] = await getHistory("rec-a");
      expect(a).toMatchObject({ app: "rec-a", status: "interrupted", commitBefore: "c0ffee", commitAfter: "", triggeredBy: "startup-reconcile", kind: "deploy" });
      expect(a!.markerId).toBe("rec-a.1111"); // no id field: derived from the marker's file name (the trailing segment)
      expect(a!.durationMs).toBeGreaterThanOrEqual(90_000);
      expect(a!.durationMs).toBeLessThan(120_000);
      expect(await getHistory("rec-b")).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`deploy of rec-a started at ${startedAt}`));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("deploy of rec-b started at"));
    } finally {
      warn.mockRestore();
    }
    expect((await readdir(appsDir)).filter((n) => n.startsWith(".relay-deploy-"))).toEqual([]);
    // The record outlives the process: it is in the history file the next start reads.
    expect(await readFile(join(appsDir, ".relay-history.json"), "utf-8")).toContain('"app": "rec-a"');
  });

  it.each([
    { what: "a file with the right prefix but another suffix", name: ".relay-deploy-x.1.json.tmp", content: marker() },
    { what: "a file with the right suffix but another prefix", name: "relay-deploy-x.1.json", content: marker() },
    { what: "the history file", name: ".relay-history.json", content: "[]" },
  ])("ignores $what", async ({ name, content }) => {
    await writeFile(join(appsDir, name), content);
    const before = (await getHistory()).length;

    expect(await reconcileInterruptedDeploys()).toBe(0);

    expect(await readFile(join(appsDir, name), "utf-8")).toBe(content);
    expect((await getHistory()).length).toBe(before);
  });

  it("does nothing, and logs nothing, when APPS_DIR does not exist", async () => {
    (env as { APPS_DIR: string }).APPS_DIR = join(appsDir, "missing");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await reconcileInterruptedDeploys()).toBe(0);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("rejects when APPS_DIR cannot be listed for another reason", async () => {
    const notADir = join(appsDir, "a-file");
    await writeFile(notADir, "x");
    (env as { APPS_DIR: string }).APPS_DIR = notADir;
    await expect(reconcileInterruptedDeploys()).rejects.toThrow(/ENOTDIR/);
  });

  it.each([
    { what: "is not JSON", good: "zz-after-json", content: "{ not json" },
    { what: "lacks commitBefore", good: "zz-after-commit", content: JSON.stringify({ app: "bad", startedAt: new Date().toISOString(), phase: "command" }) },
    { what: "has an unparseable start time", good: "zz-after-time", content: marker({ app: "bad", startedAt: "yesterday" }) },
    { what: "names an unknown phase", good: "zz-after-phase", content: marker({ app: "bad", phase: "teleport" }) },
  ])("logs and keeps a marker that $what, and still reconciles the others", async ({ content, good }) => {
    // The good marker's name sorts after the bad one, so a reconcile that gave up at the first bad marker misses it.
    await writeFile(join(appsDir, ".relay-deploy-bad.1.json"), content);
    await writeFile(join(appsDir, `.relay-deploy-${good}.2.json`), marker({ app: good }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await reconcileInterruptedDeploys()).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining(".relay-deploy-bad.1.json"));
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }

    expect(await readFile(join(appsDir, ".relay-deploy-bad.1.json"), "utf-8")).toBe(content);
    expect(await getHistory(good)).toHaveLength(1);
    expect(await getHistory("bad")).toEqual([]);
  });

  it("keeps the marker and logs when the history entry cannot be written, and still reconciles the later markers", async () => {
    // A directory where the history file belongs: the atomic rename onto it fails.
    // Logging the failure clears it, so the failure is transient and only the first marker hits it.
    const historyDir = join(appsDir, ".relay-history.json");
    await mkdir(historyDir);
    await writeFile(join(appsDir, ".relay-deploy-a-unsaved.1.json"), marker({ app: "a-unsaved" }));
    await writeFile(join(appsDir, ".relay-deploy-b-saved-later.2.json"), marker({ app: "b-saved-later" }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {
      rmdirSync(historyDir);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await reconcileInterruptedDeploys()).toBe(1);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining("could not reconcile deploy marker"));
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
    expect((await readdir(appsDir)).filter((n) => n.startsWith(".relay-deploy-"))).toEqual([".relay-deploy-a-unsaved.1.json"]);
    expect(await getHistory("b-saved-later")).toHaveLength(1);
  });

  it("logs and keeps a marker it cannot read, and still reconciles the later ones", async () => {
    // A directory under the marker's name: readFile fails with EISDIR.
    await mkdir(join(appsDir, ".relay-deploy-a-unreadable.1.json"));
    await writeFile(join(appsDir, ".relay-deploy-b-after-unreadable.2.json"), marker({ app: "b-after-unreadable" }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await reconcileInterruptedDeploys()).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining(".relay-deploy-a-unreadable.1.json"));
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
    expect((await readdir(appsDir)).filter((n) => n.startsWith(".relay-deploy-"))).toEqual([".relay-deploy-a-unreadable.1.json"]);
    expect(await getHistory("b-after-unreadable")).toHaveLength(1);
  });

  // A marker written by a rollback is recorded as an interrupted rollback,
  // carrying the commit from before the rollback, and the start-up log names a
  // rollback (not a deploy).
  it("records an orphaned rollback marker as an interrupted rollback and names the rollback in the log", async () => {
    const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    await writeFile(join(appsDir, `.relay-deploy-rb.${id}.json`), marker({ app: "rb", commitBefore: "c0ffee", kind: "rollback", id }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await reconcileInterruptedDeploys()).toBe(1);

      const [rec] = await getHistory("rb");
      expect(rec).toMatchObject({
        app: "rb",
        status: "interrupted",
        commitBefore: "c0ffee",
        commitAfter: "",
        triggeredBy: "startup-reconcile",
        kind: "rollback",
      });
      expect(rec!.markerId).toBe(id);
      // The start-up log line names a rollback, not a deploy.
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("rollback of rb started at"));
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("deploy of rb"));
    } finally {
      warn.mockRestore();
    }
  });

  // The exactly-once invariant: a marker without kind and id, from before these
  // fields existed, is recorded once as a deploy; recording the same marker
  // again (a crash between the entry write and the marker delete) adds no
  // second entry and still deletes the marker.
  it("records a marker without kind and id (from before these fields existed) once as a deploy and not twice on a re-run", async () => {
    const id = "12345678-1234-1234-1234-1234567890ab";
    const file = `.relay-deploy-leg.${id}.json`;
    // The shape from before the fields existed: no kind, no id.
    const legacy = JSON.stringify({ app: "leg", commitBefore: "abc123", startedAt: startedAgo(90_000), phase: "command" });
    await writeFile(join(appsDir, file), legacy);

    expect(await reconcileInterruptedDeploys()).toBe(1);
    const [rec] = await getHistory("leg");
    expect(rec).toMatchObject({ app: "leg", status: "interrupted", kind: "deploy", markerId: id });

    // Simulate the previous start dying between the entry write and the marker
    // delete: the entry is recorded, the marker is still there. Reconciling
    // again must not add a second entry and must still delete the marker.
    await writeFile(join(appsDir, file), legacy);
    expect(await reconcileInterruptedDeploys()).toBe(1);
    expect(await getHistory("leg")).toHaveLength(1);
    expect((await readdir(appsDir)).filter((n) => n.startsWith(".relay-deploy-"))).toEqual([]);
  });

  // The relay died between the two steps: the entry is already on disk and the
  // marker survived, in a freshly loaded module (fresh process). Reconcile adds
  // no second entry and deletes the marker.
  it("adds no second entry when the entry is already on disk but the marker survived (fresh module)", async () => {
    const id = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    await writeFile(
      join(appsDir, ".relay-history.json"),
      JSON.stringify([
        {
          id: "d-1",
          app: "rb2",
          status: "interrupted",
          commitBefore: "c0ffee",
          commitAfter: "",
          durationMs: 3,
          triggeredBy: "startup-reconcile",
          createdAt: new Date().toISOString(),
          kind: "rollback",
          markerId: id,
        },
      ]),
    );
    await writeFile(join(appsDir, `.relay-deploy-rb2.${id}.json`), marker({ app: "rb2", commitBefore: "c0ffee", kind: "rollback", id }));

    const previousAppsDir = process.env.APPS_DIR;
    process.env.APPS_DIR = appsDir;
    vi.resetModules();
    try {
      const { reconcileInterruptedDeploys: freshReconcile } = await import("./engine.js");
      expect(await freshReconcile()).toBe(1);

      const disk = JSON.parse(await readFile(join(appsDir, ".relay-history.json"), "utf-8")) as Array<{ app: string; markerId?: string }>;
      expect(disk.filter((r) => r.app === "rb2")).toHaveLength(1);
      expect(disk.filter((r) => r.markerId === id)).toHaveLength(1);
      expect((await readdir(appsDir)).filter((n) => n.startsWith(".relay-deploy-"))).toEqual([]);
    } finally {
      process.env.APPS_DIR = previousAppsDir;
    }
  });
});

// Regression: shell metacharacters in compose_file must never be shell-expanded.
// If engine.ts used shell() with ${config.compose_file} interpolation, a
// malicious compose_file value like "docker-compose.yml;rm -rf /" would be
// executed by /bin/sh. With runExec the value is passed as a standalone array
// element — inert to the shell.
describe("injection guard — compose_file metacharacters are never shell-interpreted", () => {
  it("passes compose_file with shell metacharacters as a literal array element to runExec", async () => {
    const injected = "docker-compose.yml;rm -rf /";
    const maliciousConfig: RelayConfig = {
      ...baseConfig,
      compose_file: injected,
    };
    // Also override loadRelayConfig so the post-pull reload returns the malicious config,
    // ensuring the build/up/health steps all exercise the injection path.
    mockLoadRelayConfig.mockResolvedValue(maliciousConfig);

    await deploy({ appDir: "/app", config: maliciousConfig, branch: "main" });

    // At least one docker compose call must carry the metacharacter value.
    const composeCalls = mockRunExec.mock.calls.filter(
      ([cmd, args]) => cmd === "docker" && Array.isArray(args) && args.includes(injected),
    );
    expect(composeCalls.length).toBeGreaterThan(0);

    // In every such call the compose_file appears directly after the -f flag
    // as a complete, unbroken array element — not split or shell-interpreted.
    for (const [, args] of composeCalls) {
      const dashFIdx = args.indexOf("-f");
      expect(dashFIdx).toBeGreaterThanOrEqual(0);
      expect(args[dashFIdx + 1]).toBe(injected);
    }

    // Mutation guard: runShell must NEVER be called with the injected
    // compose_file value. If any docker call site were partially reverted to
    // shell-string interpolation (routing it to runShell instead of runExec),
    // the metacharacter value would reach /bin/sh. This assertion catches that
    // partial-revert scenario — the test stays GREEN via runExec alone, so
    // this is the only assertion that can detect it.
    expect(
      mockRunShell.mock.calls.every(([s]) => !s.includes(injected)),
    ).toBe(true);
  });
});

// Successful deploys end with a best-effort `docker builder prune -f
// --filter until=<window>` (pruneBuildCache in engine.ts), hooked in
// deploy() after the flow returns success so both the default and the
// command flow are covered. The skip condition is entry-identity-based on
// the shared operation lock: deploy() always holds its own entry, so only
// OTHER operations gate the prune.
describe("deploy - post-deploy build cache prune", () => {
  let savedKeepEnv: string | undefined;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  const pruneCalls = () =>
    mockRunExec.mock.calls.filter(
      ([cmd, args]) => cmd === "docker" && args.includes("builder") && args.includes("prune"),
    );

  beforeEach(() => {
    savedKeepEnv = process.env.RELAY_BUILD_CACHE_KEEP;
    delete process.env.RELAY_BUILD_CACHE_KEEP;
    resetOperationLockForTests();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    if (savedKeepEnv === undefined) delete process.env.RELAY_BUILD_CACHE_KEEP;
    else process.env.RELAY_BUILD_CACHE_KEEP = savedKeepEnv;
    resetOperationLockForTests();
    warnSpy.mockRestore();
  });

  it("prunes the build cache after a successful default-flow deploy with the default 168h window", async () => {
    const seen: string[] = [];
    const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main", onStep: (s) => seen.push(s.name) });

    expect(result.success).toBe(true);
    const prune = result.steps.find((s) => s.name === BUILD_CACHE_PRUNE_STEP_NAME);
    expect(prune?.status).toBe("success");
    expect(result.steps.at(-1)?.name).toBe(BUILD_CACHE_PRUNE_STEP_NAME);
    // Streamed on onStep too, like every other step.
    expect(seen.at(-1)).toBe(BUILD_CACHE_PRUNE_STEP_NAME);
    expect(pruneCalls()).toHaveLength(1);
    expect(pruneCalls()[0]?.[1]).toEqual(["builder", "prune", "-f", "--filter", "until=168h"]);
    // execFile-backed runExec with the app directory as cwd, never a shell.
    expect(pruneCalls()[0]?.[2]).toBe("/app");
    expect(mockRunShell.mock.calls.every(([s]) => !s.includes("builder"))).toBe(true);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("prunes after a successful command-mode (customCommandDeploy) deploy too", async () => {
    const config: RelayConfig = { ...baseConfig, command: "./deploy.sh" };

    const result = await deploy({ appDir: "/app", config });

    expect(result.success).toBe(true);
    expect(result.steps.at(-1)?.name).toBe(BUILD_CACHE_PRUNE_STEP_NAME);
    expect(result.steps.find((s) => s.name === BUILD_CACHE_PRUNE_STEP_NAME)?.status).toBe("success");
    expect(pruneCalls()[0]?.[1]).toEqual(["builder", "prune", "-f", "--filter", "until=168h"]);
  });

  it("runs no prune after a failed deploy (git pull failure)", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse") && !args.includes("--symbolic-full-name")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("pull")) {
        return { stdout: "", stderr: "merge conflict", exitCode: 1 };
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });

    expect(result.success).toBe(false);
    expect(result.steps.find((s) => s.name === BUILD_CACHE_PRUNE_STEP_NAME)).toBeUndefined();
    expect(pruneCalls()).toHaveLength(0);
  });

  it("runs no prune after a rollback (health-check failure)", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse") && !args.includes("--symbolic-full-name")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("--symbolic-full-name")) {
        return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("--status")) {
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        return { stdout: "", stderr: "", exitCode: 1 };
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });

    expect(result.success).toBe(false);
    expect(result.steps.some((s) => s.name.startsWith("rollback:"))).toBe(true);
    expect(result.steps.find((s) => s.name === BUILD_CACHE_PRUNE_STEP_NAME)).toBeUndefined();
    expect(pruneCalls()).toHaveLength(0);
  });

  it("skips the prune while another deploy holds the shared lock, and still reports success", async () => {
    const release = acquireOperationLock("deploy", "/apps/other");
    try {
      const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main" });

      expect(result.success).toBe(true);
      const prune = result.steps.find((s) => s.name === BUILD_CACHE_PRUNE_STEP_NAME);
      expect(prune?.status).toBe("skipped");
      expect(prune?.output).toBe("skipped: another operation active");
      expect(pruneCalls()).toHaveLength(0);
    } finally {
      release();
    }
  });

  it("prunes when the caller hands down its own route-level entry (a stream deploy's second hold)", async () => {
    // What the stream=true route does: it holds a "deploy" entry of its own
    // from before the config resolution and passes it into deploy() as
    // heldOperation, while deploy() adds its own entry on top.
    const routeHold = acquireOperationEntry("deploy", "demo");
    try {
      const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main", heldOperation: routeHold.entry });

      expect(result.success).toBe(true);
      expect(result.steps.find((s) => s.name === BUILD_CACHE_PRUNE_STEP_NAME)?.status).toBe("success");
      expect(pruneCalls()).toHaveLength(1);
    } finally {
      routeHold.release();
    }
  });

  it("skips the prune when a foreign operation holds the lock next to the handed-down entry", async () => {
    const routeHold = acquireOperationEntry("deploy", "demo");
    const otherDeploy = acquireOperationLock("deploy", "/apps/other");
    try {
      const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main", heldOperation: routeHold.entry });

      expect(result.success).toBe(true);
      const prune = result.steps.find((s) => s.name === BUILD_CACHE_PRUNE_STEP_NAME);
      expect(prune?.status).toBe("skipped");
      expect(pruneCalls()).toHaveLength(0);
    } finally {
      otherDeploy();
      routeHold.release();
    }
  });

  it("ignores a handed-down entry that is no longer held (an already-released route hold)", async () => {
    const routeHold = acquireOperationEntry("deploy", "demo");
    routeHold.release();

    const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main", heldOperation: routeHold.entry });

    expect(result.success).toBe(true);
    expect(result.steps.find((s) => s.name === BUILD_CACHE_PRUNE_STEP_NAME)?.status).toBe("success");
    expect(pruneCalls()).toHaveLength(1);
  });

  it("skips the prune while a rollback holds the shared lock", async () => {
    const release = acquireOperationLock("rollback", "demo-app");
    try {
      const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main" });

      expect(result.success).toBe(true);
      const prune = result.steps.find((s) => s.name === BUILD_CACHE_PRUNE_STEP_NAME);
      expect(prune?.status).toBe("skipped");
      expect(prune?.output).toBe("skipped: another operation active");
      expect(pruneCalls()).toHaveLength(0);
    } finally {
      release();
    }
  });

  it("runs the prune when only the current deploy holds the lock (a released lock does not gate it)", async () => {
    const release = acquireOperationLock("deploy", "/apps/other");
    release();

    const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main" });

    expect(result.success).toBe(true);
    expect(result.steps.find((s) => s.name === BUILD_CACHE_PRUNE_STEP_NAME)?.status).toBe("success");
    expect(pruneCalls()).toHaveLength(1);
  });

  it("records a non-zero prune exit as a failed step without failing the deploy or rolling back", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("builder")) {
        return { stdout: "", stderr: "permission denied while trying to connect to the Docker daemon socket", exitCode: 1 };
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main" });

    expect(result.success).toBe(true);
    const prune = result.steps.find((s) => s.name === BUILD_CACHE_PRUNE_STEP_NAME);
    expect(prune?.status).toBe("failure");
    expect(prune?.output).toContain("permission denied");
    // No rollback: the deploy itself succeeded, the prune is pure maintenance.
    expect(result.steps.filter((s) => s.name.startsWith("rollback:"))).toHaveLength(0);
  });

  it("records a rejected prune call as a failed step without failing the deploy", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("builder")) {
        throw new Error("spawn docker ENOENT");
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main" });

    expect(result.success).toBe(true);
    const prune = result.steps.find((s) => s.name === BUILD_CACHE_PRUNE_STEP_NAME);
    expect(prune?.status).toBe("failure");
    expect(prune?.output).toContain("spawn docker ENOENT");
  });

  it("runs the prune with its own fixed 120 s timeout, not the deploy steps' default", async () => {
    expect(BUILD_CACHE_PRUNE_TIMEOUT_MS).toBe(120_000);

    const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main" });

    expect(result.success).toBe(true);
    // 4th runExec argument = the ExecOptions of the prune call only.
    expect(pruneCalls()[0]?.[3]).toEqual({ timeoutMs: 120_000 });
  });

  it("records a timeout-killed prune as a failed step with the prune's own note, without failing the deploy", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("builder")) {
        return { stdout: "", stderr: "", exitCode: 1, timeoutMs: 120_000, killReason: "timeout" as const };
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main" });

    expect(result.success).toBe(true);
    const prune = result.steps.find((s) => s.name === BUILD_CACHE_PRUNE_STEP_NAME);
    expect(prune?.status).toBe("failure");
    expect(prune?.output).toContain("[relay] step timed out after 120 s (prune timeout is fixed; the next deploy retries the prune)");
    // step_timeout_seconds does not govern this step, so the usual hint would
    // send the operator to a knob that changes nothing.
    expect(prune?.output).not.toContain("step_timeout_seconds");
  });

  it("keeps docker's reclaimed-space line in the prune step output", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("builder")) {
        return { stdout: "ID=abc\nTotal: 8.5GB\n\nTotal reclaimed space: 1.23GB\n", stderr: "", exitCode: 0 };
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main" });

    expect(result.success).toBe(true);
    const prune = result.steps.find((s) => s.name === BUILD_CACHE_PRUNE_STEP_NAME);
    expect(prune?.status).toBe("success");
    expect(prune?.output).toContain("Total reclaimed space: 1.23GB");
  });

  describe("RELAY_BUILD_CACHE_KEEP window resolution", () => {
    it("absent variable: default 168h, no warning", () => {
      expect(resolveBuildCacheKeep({})).toBe("168h");
      expect(resolveBuildCacheKeep({})).toBe(DEFAULT_BUILD_CACHE_KEEP);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("empty string: treated as absent, default, no warning", () => {
      expect(resolveBuildCacheKeep({ RELAY_BUILD_CACHE_KEEP: "" })).toBe(DEFAULT_BUILD_CACHE_KEEP);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it.each(["1h", "48h", "168h", "90m", "0m"])("valid value %s wins as-is", (value) => {
      expect(resolveBuildCacheKeep({ RELAY_BUILD_CACHE_KEEP: value })).toBe(value);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it.each(["7d", "48", "168H", "-4h", " 48h", "48 h", "h", "48m ", "1w"])(
      "invalid value %s: default plus a warning",
      (value) => {
        expect(resolveBuildCacheKeep({ RELAY_BUILD_CACHE_KEEP: value })).toBe(DEFAULT_BUILD_CACHE_KEEP);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0]?.[0]).toContain(`RELAY_BUILD_CACHE_KEEP="${value}"`);
      },
    );

    it("a valid env window reaches the docker call through a successful deploy", async () => {
      process.env.RELAY_BUILD_CACHE_KEEP = "48h";

      const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main" });

      expect(result.success).toBe(true);
      expect(pruneCalls()[0]?.[1]).toEqual(["builder", "prune", "-f", "--filter", "until=48h"]);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("an invalid env window falls back to 168h in the docker call and warns once, deploy still succeeds", async () => {
      process.env.RELAY_BUILD_CACHE_KEEP = "7d";

      const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main" });

      expect(result.success).toBe(true);
      expect(result.steps.find((s) => s.name === BUILD_CACHE_PRUNE_STEP_NAME)?.status).toBe("success");
      expect(pruneCalls()[0]?.[1]).toEqual(["builder", "prune", "-f", "--filter", "until=168h"]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it("an empty env window falls back to 168h without a warning", async () => {
      process.env.RELAY_BUILD_CACHE_KEEP = "";

      const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main" });

      expect(result.success).toBe(true);
      expect(pruneCalls()[0]?.[1]).toEqual(["builder", "prune", "-f", "--filter", "until=168h"]);
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });
});

// Deploy-robustness pass: the probe fetch is capped in-container AND the
// surrounding exec is capped, so one wedged probe can no longer hold the
// deploy lock for the full 300 s step default.
describe("health probe bounds", () => {
  it("caps the probe fetch (AbortSignal.timeout) and the probe exec (timeoutMs 15000)", async () => {
    const result = await deploy({ appDir: "/app", config: baseConfig });
    expect(result.success).toBe(true);

    const probeCall = mockRunExec.mock.calls.find(
      ([cmd, args]) => cmd === "docker" && args.includes("node") && args.includes("-e"),
    );
    // In-container fetch carries a 5 s AbortSignal.
    expect(probeCall?.[1].at(-1)).toContain("AbortSignal.timeout(5000)");
    // The exec around that fetch gets its own 15 s budget, not the 300 s default.
    expect(probeCall?.[3]).toEqual({ timeoutMs: 15_000 });
  });

  it("counts a timed-out probe exec as a failed attempt and reports the timeout in the failure detail", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse") && !args.includes("--symbolic-full-name")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("--symbolic-full-name")) {
        return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("--status")) {
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        // execFile killed the probe at its timeout: no output, non-zero exit.
        return { stdout: "", stderr: "", exitCode: 1, killReason: "timeout" as const };
      }
      if (command === "docker" && args.includes("logs")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });

    expect(result.success).toBe(false);
    const healthStep = result.steps.find((s) => s.name === "health check");
    expect(healthStep?.status).toBe("failure");
    // The loop kept going past the timed-out probe (5 attempts × the service),
    // then surfaced the timeout as the last probe's detail.
    expect(healthStep?.output).toContain("exec timed out after 15000 ms");
  });

  // The failure log tail runs right before the rollback decision, so an
  // unbounded call inherits the 300 s step default and keeps holding the
  // deploy lock after the whole retry loop. It also goes through the same
  // shared bound as the other read-only compose queries, and `--no-color`
  // keeps the excerpt plain text in the deploy record.
  it("bounds the failure log tail with the shared compose-query timeout and --no-color", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse") && !args.includes("--symbolic-full-name")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("--symbolic-full-name")) {
        return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("--status")) {
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        return { stdout: "HTTP_STATUS=503", stderr: "", exitCode: 1 };
      }
      if (command === "docker" && args.includes("logs")) {
        return { stdout: "app  | Error: could not connect to db\n", stderr: "", exitCode: 0 };
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });
    expect(result.success).toBe(false);

    const logsCall = mockRunExec.mock.calls.find(
      ([cmd, callArgs]) => cmd === "docker" && callArgs.includes("logs"),
    );
    expect(logsCall).toBeDefined();
    expect(logsCall?.[1]).toEqual(
      expect.arrayContaining(["logs", "--tail", "50", "--no-color", "app"]),
    );
    expect(logsCall?.[3]).toEqual({ timeoutMs: 30_000 }); // COMPOSE_QUERY_TIMEOUT_MS
  });

  it("names the log-fetch timeout in the failure output when the tail exec is killed", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse") && !args.includes("--symbolic-full-name")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("--symbolic-full-name")) {
        return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("--status")) {
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        return { stdout: "HTTP_STATUS=503", stderr: "", exitCode: 1 };
      }
      if (command === "docker" && args.includes("logs")) {
        // execFile killed the log fetch: partial output, non-zero exit.
        return { stdout: "app  | partial output line\n", stderr: "", exitCode: 1, killReason: "timeout" as const };
      }
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });

    const healthStep = result.steps.find((s) => s.name === "health check");
    expect(healthStep?.status).toBe("failure");
    expect(healthStep?.output).toContain(
      "Container logs: log fetch timed out after 30000 ms", // COMPOSE_QUERY_TIMEOUT_MS
    );
    // Whatever compose had already written still ships, capped as before.
    expect(healthStep?.output).toContain("partial output line");
  });

  // The running-service list is a read-only compose query too: an
  // unanswered daemon must cost one 30 s attempt, not the 300 s step default.
  it("bounds the running-service list with the shared compose-query timeout", async () => {
    const result = await deploy({ appDir: "/app", config: baseConfig });
    expect(result.success).toBe(true);

    const listCall = mockRunExec.mock.calls.find(
      ([cmd, args]) => cmd === "docker" && args.includes("--services") && args.includes("--status"),
    );
    expect(listCall?.[1]).toEqual(
      expect.arrayContaining(["ps", "--services", "--status", "running"]),
    );
    expect(listCall?.[3]).toEqual({ timeoutMs: 30_000 }); // COMPOSE_QUERY_TIMEOUT_MS
  });

  // A daemon that accepts the connection but never answers costs the full
  // 30 s on the list; that attempt is spent without probing anything (a
  // cut-off service name must never be probed) and the loop waits and
  // retries. A later attempt that gets a real list can still pass.
  it.each([
    { killReason: "timeout" as const, exitCode: 130 },
    { killReason: "maxbuffer" as const, exitCode: 1 },
  ])("treats a service list cut off ($killReason) as one failed attempt and lets a later list pass", async ({ killReason, exitCode }) => {
    let listCalls = 0;
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("--symbolic-full-name")) return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      if (command === "git" && args.includes("rev-parse")) return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      if (command === "docker" && args.includes("--status")) {
        listCalls++;
        if (listCalls === 1) {
          // Cut off; the partial "tru" must not be probed.
          // 130 is what docker compose exits with when the time limit ends it.
          return { stdout: "app\ntru", stderr: "", exitCode, killReason };
        }
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        const service = args[args.indexOf("exec") + 2];
        return service === "app"
          ? { stdout: "HTTP_STATUS=200", stderr: "", exitCode: 0 }
          : { stdout: "PROBE_ERROR=bad", stderr: "", exitCode: 1 };
      }
      if (command === "docker" && args.includes("logs")) return { stdout: "", stderr: "", exitCode: 0 };
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });
    expect(result.success).toBe(true);
    const healthStep = result.steps.find((s) => s.name === "health check");
    // Passed on the SECOND attempt: the first (timed-out) list was never used.
    expect(healthStep?.output).toContain("(attempt 2)");
  });

  it.each([
    { killReason: "timeout" as const, exitCode: 130, shows: "listing the running services timed out after 30000 ms" },
    { killReason: "maxbuffer" as const, exitCode: 1, shows: "listing the running services exceeded the output limit" },
  ])("names the limit as the cause when every service list was cut off ($killReason), probing nothing", async ({ killReason, exitCode, shows }) => {
    let probeCount = 0;
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("--symbolic-full-name")) return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      if (command === "git" && args.includes("rev-parse")) return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      if (command === "docker" && args.includes("--status")) {
        // Every list hits the limit; its partial "app" output must be ignored.
        return { stdout: "app\n", stderr: "", exitCode, killReason };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        probeCount++;
        return { stdout: "HTTP_STATUS=200", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("logs")) return { stdout: "", stderr: "", exitCode: 0 };
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });
    expect(result.success).toBe(false);
    const healthStep = result.steps.find((s) => s.name === "health check");
    expect(healthStep?.status).toBe("failure");
    expect(healthStep?.output).toContain(shows);
    expect(healthStep?.output).not.toContain("no running service was reachable to probe");
    // Nothing was probed: the timed-out lists' output was never used.
    expect(probeCount).toBe(0);
    // Nor was it used to pick containers for the log tail.
    expect(mockRunExec.mock.calls.filter(([, args]) => args.includes("logs"))).toHaveLength(0);
  });

  // What the failure reports follows the LAST attempt, and the log tail keeps
  // the services of the last list that answered.
  it.each([
    {
      name: "names the time limit, not an earlier attempt's probe result, when the last list timed out",
      killReason: "timeout" as const,
      timesOut: (call: number) => call > 1,
      shows: "listing the running services timed out after 30000 ms", // COMPOSE_QUERY_TIMEOUT_MS
      hides: "503",
    },
    {
      name: "reports the last probe, not a timeout, when only an earlier list timed out",
      killReason: "timeout" as const,
      timesOut: (call: number) => call === 1,
      shows: "last probe (app:8080/health): HTTP_STATUS=503",
      hides: "timed out",
    },
    {
      name: "names the output limit, not an earlier attempt's probe result, when the last list was too long",
      killReason: "maxbuffer" as const,
      timesOut: (call: number) => call > 1,
      shows: "listing the running services exceeded the output limit",
      hides: "503",
    },
    {
      name: "reports the last probe, not the output limit, when only an earlier list was too long",
      killReason: "maxbuffer" as const,
      timesOut: (call: number) => call === 1,
      shows: "last probe (app:8080/health): HTTP_STATUS=503",
      hides: "output limit",
    },
  ])("$name", async ({ killReason, timesOut, shows, hides }) => {
    let listCalls = 0;
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("--symbolic-full-name")) return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      if (command === "git" && args.includes("rev-parse")) return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      if (command === "docker" && args.includes("--status")) {
        listCalls++;
        // A cut-off list carries a name that must not reach the log tail.
        return timesOut(listCalls)
          ? { stdout: "app\ntru", stderr: "", exitCode: 130, killReason }
          : { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        return { stdout: "HTTP_STATUS=503", stderr: "", exitCode: 1 };
      }
      if (command === "docker" && args.includes("logs")) return { stdout: "", stderr: "", exitCode: 0 };
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });
    expect(result.success).toBe(false);
    const healthStep = result.steps.find((s) => s.name === "health check");
    expect(healthStep?.output).toContain(shows);
    expect(healthStep?.output).not.toContain(hides);
    expect(healthStep?.output).not.toContain("no running service was reachable to probe");
    const logsArgs = mockRunExec.mock.calls.find(([, args]) => args.includes("logs"))?.[1];
    expect(logsArgs?.slice(logsArgs.indexOf("--no-color") + 1)).toEqual(["app"]);
  });
});

// The auto-detected branch (`git rev-parse --symbolic-full-name HEAD`) reaches
// `git pull origin <branch>` in the engine, so it goes through the same
// validation as a caller-supplied one: an invalid detection fails the
// `git pull` step with the validator's message and never reaches argv.
// There is no fallback to "main" - a silent default could deploy code
// nobody checked out.
describe("deploy - branch validation of the auto-detected branch", () => {
  function mockDetectedBranch(detected: string) {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("--symbolic-full-name")) {
        return { stdout: detected, stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("rev-parse")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      return gitOrOk(args);
    });
  }
  const gitPullCalls = () =>
    mockRunExec.mock.calls.filter(([c, a]) => c === "git" && a.includes("pull"));

  for (const [label, detected] of [
    ["a leading dash (git option injection)", "refs/heads/--prune\n"],
    ["a HEAD that points outside refs/heads", "refs/remotes/origin/main\n"],
    ["detached HEAD", "HEAD"],
    ["empty output", ""],
  ] as const) {
    it(`fails the git pull step on ${label} and runs no git pull`, async () => {
      mockDetectedBranch(detected);

      const result = await deploy({ appDir: "/app", config: baseConfig });

      expect(result.success).toBe(false);
      const pullStep = result.steps.find((s) => s.name === "git pull");
      expect(pullStep?.status).toBe("failure");
      expect(pullStep?.output).toContain("Invalid branch name");
      expect(gitPullCalls()).toHaveLength(0);
      // Nothing past the pull ran either.
      expect(result.steps.find((s) => s.name === "compose build")).toBeUndefined();
    });
  }

  // What a failed read printed looks like a branch and must not be pulled.
  it.each([
    { read: "cut off by the time limit", exitCode: 130, killReason: "timeout" as const, shows: "git rev-parse timed out after 30000 ms" },
    { read: "that exited non-zero", exitCode: 128, killReason: undefined, shows: "Invalid branch name" },
  ])("does not pull the text printed by a branch read $read", async ({ exitCode, killReason, shows }) => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("--symbolic-full-name")) {
        return { stdout: "mai", stderr: "", exitCode, ...(killReason ? { killReason } : {}) };
      }
      if (command === "git" && args.includes("rev-parse")) return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      return gitOrOk(args);
    });

    const result = await deploy({ appDir: "/app", config: baseConfig });

    expect(result.success).toBe(false);
    const pullStep = result.steps.find((s) => s.name === "git pull");
    expect(pullStep?.status).toBe("failure");
    expect(pullStep?.output).toContain(shows);
    expect(gitPullCalls()).toHaveLength(0);
    const read = mockRunExec.mock.calls.find(([c, a]) => c === "git" && a.includes("--symbolic-full-name"));
    expect(read?.[3]).toEqual({ timeoutMs: 30_000 }); // COMPOSE_QUERY_TIMEOUT_MS
  });

  // A read that yields no commit stops the deploy before the first change, in
  // both flows, and names the cause.
  const cutOff = { stdout: "abc1", stderr: "", exitCode: 130, killReason: "timeout" as const, shows: "git rev-parse timed out after 30000 ms" };
  const tooLong = { stdout: "abc1", stderr: "", exitCode: 1, killReason: "maxbuffer" as const, shows: "git rev-parse exceeded the output limit" };
  // What git answers when HEAD names no commit, with a line break and a
  // terminal escape as a path in its message could carry them.
  const refused = {
    stdout: "HEAD\n",
    stderr: `fatal: bad revision 'HEAD'\n\u001b[31m${"x".repeat(1000)}`,
    exitCode: 128,
    killReason: undefined,
    shows: "git rev-parse exited with status 128: fatal: bad revision 'HEAD'\\n\\x1b[31mxxx",
  };
  const mute = { stdout: "HEAD\n", stderr: "", exitCode: 128, killReason: undefined, shows: "git rev-parse exited with status 128" };
  const empty = { stdout: "\n", stderr: "", exitCode: 0, killReason: undefined, shows: "git rev-parse printed no commit" };

  it.each([
    { flow: "default", command: undefined, rollback: true, force: false, read: "cut off by the time limit", ...cutOff },
    { flow: "command", command: "./deploy.sh", rollback: true, force: false, read: "cut off by the time limit", ...cutOff },
    { flow: "default", command: undefined, rollback: false, force: false, read: "cut off by the output limit", ...tooLong },
    { flow: "command", command: "./deploy.sh", rollback: false, force: false, read: "cut off by the output limit", ...tooLong },
    { flow: "default", command: undefined, rollback: true, force: false, read: "that exited non-zero", ...refused },
    { flow: "command", command: "./deploy.sh", rollback: true, force: false, read: "that exited non-zero", ...refused },
    { flow: "default", command: undefined, rollback: false, force: true, read: "that exited non-zero and said nothing", ...mute },
    { flow: "command", command: "./deploy.sh", rollback: false, force: true, read: "that exited non-zero and said nothing", ...mute },
    { flow: "default", command: undefined, rollback: true, force: true, read: "that printed nothing", ...empty },
    { flow: "command", command: "./deploy.sh", rollback: true, force: true, read: "that printed nothing", ...empty },
  ])("$flow flow, rollback $rollback, force $force: a commit read $read", async ({ command, rollback, force, stdout, stderr, exitCode, killReason, shows }) => {
    const config: RelayConfig = { ...baseConfig, pre_update: ["./hook.sh"], rollback, ...(command ? { command } : {}) };
    mockLoadRelayConfig.mockResolvedValue(config);
    mockRunExec.mockImplementation(async (cmd, args) => {
      if (cmd === "git" && args.includes("--symbolic-full-name")) return { stdout: "refs/heads/main\n", stderr: "", exitCode: 0 };
      if (cmd === "git" && args.includes("rev-parse")) {
        return { stdout, stderr, exitCode, ...(killReason ? { killReason } : {}) };
      }
      if (cmd === "docker" && args.includes("--status")) return { stdout: "app\n", stderr: "", exitCode: 0 };
      return gitOrOk(args);
    });
    const streamed: string[] = [];
    const markers: string[] = [];

    const result = await deploy({
      appDir: "/app",
      config,
      force,
      onStep: (s) => {
        streamed.push(s.name);
        markers.push(...readdirSync(appsDir).filter((n) => n.startsWith(".relay-deploy-")));
      },
    });

    expect(result.success).toBe(false);
    expect({ before: result.commitBefore, after: result.commitAfter }).toEqual({ before: "unknown", after: "unknown" });
    expect(result.steps).toEqual([expect.objectContaining({ name: "read commit", status: "failure" })]);
    const output = result.steps[0]!.output;
    expect(output.startsWith(`Commit not read: ${shows}`)).toBe(true);
    // git's message is one printable line of bounded length, and nothing is
    // appended when git said nothing.
    expect(output).not.toContain("\n");
    expect(output).not.toContain("\u001b");
    expect(output.length).toBeLessThan(300);
    if (!stderr) expect(output).toBe(`Commit not read: ${shows}`);
    const read = mockRunExec.mock.calls.find(([c, a]) => c === "git" && a.includes("rev-parse") && !a.includes("--symbolic-full-name"));
    expect(read?.[3]).toEqual({ timeoutMs: 30_000 }); // COMPOSE_QUERY_TIMEOUT_MS
    expect(streamed).toEqual(["read commit"]);
    expect(markers).toEqual([]);
    expect(mockRunShell).not.toHaveBeenCalled();
    expect(gitPullCalls()).toHaveLength(0);
    expect(mockRunExec.mock.calls.filter(([c, a]) => c === "docker" || a[0] === "reset")).toHaveLength(0);
  });

  it("defence in depth: an engine caller-supplied invalid branch is rejected too", async () => {
    // The HTTP/MCP entrypoints validate first (services/apps.ts); this pins
    // the engine's own guard for any caller that bypasses them.
    const result = await deploy({ appDir: "/app", config: baseConfig, branch: "--update-head-ok" });

    expect(result.success).toBe(false);
    expect(result.steps.find((s) => s.name === "git pull")?.status).toBe("failure");
    expect(gitPullCalls()).toHaveLength(0);
  });

  it("pulls an auto-detected valid branch", async () => {
    mockDetectedBranch("refs/heads/feat/x\n");

    const result = await deploy({ appDir: "/app", config: baseConfig });

    expect(result.success).toBe(true);
    const pullCall = gitPullCalls();
    expect(pullCall).toHaveLength(1);
    expect(pullCall[0]![1]).toEqual([
      "-c",
      "branch.feat/x.mergeoptions=",
      "pull",
      "--no-recurse-submodules",
      "--no-autostash",
      "--ff-only",
      "--no-rebase",
      "--strategy=recursive",
      "origin",
      HEAD,
    ]);
    expect(mockRunExec.mock.calls.find(([, a]) => a[0] === "ls-remote")?.[1]).toEqual(["ls-remote", "origin", "refs/heads/feat/x"]);
  });

  // Only a full commit id of the asked-for ref is handed to git.
  it.each([
    ["an abbreviated id", "abc123"],
    ["a name", "main"],
    ["an option", "--upload-pack=x"],
    ["41 hex digits", "a".repeat(41)],
  ])("fails the git pull step and runs no git pull when the lookup answers %s", async (_label, answer) => {
    mockDetectedBranch("refs/heads/main\n");
    const base = mockRunExec.getMockImplementation()!;
    mockRunExec.mockImplementation(async (command, args, cwd, opts) =>
      args[0] === "ls-remote" ? { stdout: `${answer}\trefs/heads/main\n`, stderr: "", exitCode: 0 } : base(command, args, cwd, opts),
    );

    const result = await deploy({ appDir: "/app", config: baseConfig });

    expect(result.success).toBe(false);
    expect(result.steps.at(-1)).toMatchObject({
      name: "git pull",
      status: "failure",
      output: expect.stringContaining("no full commit id for branch 'main'"),
    });
    expect(gitPullCalls()).toHaveLength(0);
  });

  // The pull step's own two reads of the checkout: which branch it is on before
  // the pull, and where HEAD is after it.
  // A failed or cut-off read can still have printed a name.
  const branchRead = {
    read: "--symbolic-full-name",
    pulls: 0,
    commitAfter: HEAD,
    output: /checked-out branch could not be read/,
  };
  it.each([
    { what: "the checked-out branch (git fails)", ...branchRead, answer: { stdout: "refs/heads/main\n", stderr: "fatal", exitCode: 128 } },
    {
      what: "the checked-out branch (the read is cut off)",
      ...branchRead,
      answer: { stdout: "refs/heads/main\n", stderr: "", exitCode: 1, killReason: "timeout" as const },
    },
    {
      what: "HEAD after the pull",
      read: "HEAD",
      pulls: 1,
      commitAfter: "unknown",
      output: /Commit not read: git rev-parse exited with status 128/,
      answer: { stdout: "", stderr: "fatal: bad HEAD", exitCode: 128 },
    },
  ])("fails the git pull step when $what cannot be read", async ({ read, pulls, commitAfter, output, answer }) => {
    const base = mockRunExec.getMockImplementation()!;
    mockRunExec.mockImplementation(async (command, args, cwd, opts) => {
      const after = read !== "HEAD" || gitPullCalls().length > 0;
      if (args[0] === "rev-parse" && args.at(-1) === "HEAD" && args.includes(read) && after) return answer;
      return base(command, args, cwd, opts);
    });

    // A requested branch: nothing about the checkout's branch is read before the step.
    const result = await deploy({ appDir: "/app", config: baseConfig, branch: "main" });

    expect(result.success).toBe(false);
    expect(result.commitAfter).toBe(commitAfter);
    expect(result.steps.at(-1)).toMatchObject({ name: "git pull", status: "failure", output: expect.stringMatching(output) });
    expect(gitPullCalls()).toHaveLength(pulls);
    const branchReads = mockRunExec.mock.calls.filter(([, args]) => args.includes("--symbolic-full-name"));
    expect(branchReads.map((call) => call[3])).toEqual([{ timeoutMs: 30_000 }]); // COMPOSE_QUERY_TIMEOUT_MS
  });
});

// `health_retries` / `health_interval_seconds` precedence, per input:
// - retries alone: this file (the 0-delay test override is active here, so
//   only the attempt count is under test);
// - interval alone and both fields together: engine.health-delay.test.ts
//   (that file never calls the override setter, so the timer is observable);
// - absent defaults: existing tests here (5 attempts) and there (5000 ms);
// - the test-only delay override still wins over `health_interval_seconds`
//   (asserted in the last test below).
describe("deploy - health_retries from .relay.yml", () => {
  function mockFailingProbes() {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse")) {
        return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("--status")) {
        return { stdout: "app\n", stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("node") && args.includes("-e")) {
        return { stdout: "HTTP_STATUS=503", stderr: "", exitCode: 1 };
      }
      if (command === "docker" && args.includes("logs")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return gitOrOk(args);
    });
  }
  const probeCount = () =>
    mockRunExec.mock.calls.filter(
      ([c, a]) => c === "docker" && a.includes("node") && a.includes("-e"),
    ).length;

  it("runs health_retries attempts and reports the count", async () => {
    const config: RelayConfig = {
      ...baseConfig,
      rollback: false, // keep the rollback tail from running a second health loop
      health_port: 3000, // one port per attempt, so probes == attempts
      health_retries: 2,
    };
    mockLoadRelayConfig.mockResolvedValue(config);
    mockFailingProbes();

    const result = await deploy({ appDir: "/app", config });

    expect(result.success).toBe(false);
    expect(probeCount()).toBe(2);
    const healthStep = result.steps.find((s) => s.name === "health check");
    expect(healthStep?.output).toContain("after 2 attempts");
  });

  it("keeps the 5-attempt default when health_retries is absent", async () => {
    const config: RelayConfig = { ...baseConfig, rollback: false, health_port: 3000 };
    mockLoadRelayConfig.mockResolvedValue(config);
    mockFailingProbes();

    const result = await deploy({ appDir: "/app", config });

    expect(result.success).toBe(false);
    expect(probeCount()).toBe(5);
    const healthStep = result.steps.find((s) => s.name === "health check");
    expect(healthStep?.output).toContain("after 5 attempts");
  });

  it("the test-only delay override still wins over health_interval_seconds", async () => {
    // beforeEach set the override to 0; the config asks for 45 s. The
    // recorded timer delays must be the override, never the config value.
    const config: RelayConfig = {
      ...baseConfig,
      rollback: false,
      health_port: 3000,
      health_retries: 2,
      health_interval_seconds: 45,
    };
    mockLoadRelayConfig.mockResolvedValue(config);
    mockFailingProbes();

    const timerDelays: number[] = [];
    vi.stubGlobal("setTimeout", (fn: () => void, delayMs?: number) => {
      timerDelays.push(delayMs ?? 0);
      // Only the health retry pause fires at once; the marker write limit
      // timers stay pending so the real file calls settle first.
      if ((delayMs ?? 0) === 0) fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    });
    try {
      const result = await deploy({ appDir: "/app", config });
      expect(result.success).toBe(false);
      expect(probeCount()).toBe(2);
      expect(timerDelays.filter((d) => d !== APPS_DIR_WRITE_TIMEOUT_MS)).toEqual([0]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// The working tree of an app checkout can be written by a container that
// bind-mounts it, a commit cannot. Every value the engine re-reads during a
// deploy (post_update shell, the health path run as JavaScript in the app
// container, compose_file, rollback) therefore comes from the commit that is
// checked out, through loadHeadRelayConfig; the working-tree loader
// (loadRelayConfig) is never called. In these tests the working-tree loader
// returns a planted config, so any use of it shows up as a planted command.
describe("deploy: .relay.yml is re-read from the commit, never from the working tree", () => {
  const planted: RelayConfig = {
    name: "planted-app",
    health: "/planted-health",
    health_port: 6666,
    compose_file: "planted-compose.yml",
    pre_update: ["touch PLANTED-pre"],
    post_update: ["touch PLANTED-post"],
    rollback: false,
  };
  const committedPrePull: RelayConfig = {
    ...baseConfig,
    pre_update: ["echo committed-pre"],
  };
  const committedPostPull: RelayConfig = {
    ...baseConfig,
    health: "/committed-health",
    health_port: 4000,
    compose_file: "committed-compose.yml",
    pre_update: ["echo committed-pre"],
    post_update: ["echo committed-post"],
  };

  function shellCommands(): string[] {
    return mockRunShell.mock.calls.map(([command]) => command);
  }

  function composeFilesUsed(): string[] {
    return mockRunExec.mock.calls
      .filter(([command, args]) => command === "docker" && args.includes("compose"))
      .map(([, args]) => args[args.indexOf("-f") + 1]!);
  }

  beforeEach(() => {
    mockLoadWorkingTreeConfig.mockImplementation(async () => planted);
    mockLoadRelayConfig.mockImplementation(async () => committedPostPull);
  });

  it("default flow: runs the committed pre_update and post_update, never the planted ones", async () => {
    const result = await deploy({ appDir: "/app", config: committedPrePull, branch: "main" });

    expect(result.success).toBe(true);
    expect(shellCommands()).toEqual(["echo committed-pre", "echo committed-post"]);
    expect(mockLoadWorkingTreeConfig).not.toHaveBeenCalled();
  });

  it("default flow: compose_file and the health probe come from the committed config", async () => {
    await deploy({ appDir: "/app", config: committedPrePull, branch: "main" });

    expect(new Set(composeFilesUsed())).toEqual(new Set(["committed-compose.yml"]));
    const probe = mockRunExec.mock.calls.find(
      ([command, args]) => command === "docker" && args.includes("node") && args.includes("-e"),
    );
    const snippet = probe?.[1].at(-1) ?? "";
    expect(snippet).toContain("localhost:4000/committed-health");
    expect(snippet).not.toContain("planted");
    expect(snippet).not.toContain("6666");
  });

  it("default flow: reads the committed config exactly once, after the pull, for the app directory", async () => {
    await deploy({ appDir: "/app", config: committedPrePull, branch: "main" });

    expect(mockLoadRelayConfig).toHaveBeenCalledTimes(1);
    expect(mockLoadRelayConfig).toHaveBeenCalledWith("/app");
    const pullIndex = mockRunExec.mock.calls.findIndex(
      ([command, args]) => command === "git" && args.includes("pull"),
    );
    expect(pullIndex).toBeGreaterThanOrEqual(0);
    expect(mockLoadRelayConfig.mock.invocationCallOrder[0]!).toBeGreaterThan(
      mockRunExec.mock.invocationCallOrder[pullIndex]!,
    );
  });

  it("default flow: a .relay.yml that is not committed after the pull fails the reload and rolls back, with no post_update", async () => {
    mockLoadRelayConfig.mockRejectedValue(
      new RelayConfigError(".relay.yml is not committed in /app at commit abc123abc123"),
    );

    const result = await deploy({ appDir: "/app", config: committedPrePull, branch: "main" });

    expect(result.success).toBe(false);
    const reload = result.steps.find((s) => s.name === "reload .relay.yml");
    expect(reload?.status).toBe("failure");
    expect(reload?.output).toContain("not committed");
    expect(result.steps.find((s) => s.name === "rollback: git reset")?.status).toBe("success");
    // Only the pre-pull hook ran; nothing after the failed reload, and nothing planted.
    expect(shellCommands()).toEqual(["echo committed-pre"]);
    expect(result.steps.find((s) => s.name === "compose build")).toBeUndefined();
    expect(mockLoadWorkingTreeConfig).not.toHaveBeenCalled();
  });

  it("command mode: runs the committed command and health-checks the committed path, never the planted ones", async () => {
    const committedCommand: RelayConfig = { ...baseConfig, command: "./committed-deploy.sh" };
    mockLoadRelayConfig.mockImplementation(async () => ({
      ...committedCommand,
      health: "/committed-health",
      health_port: 4000,
    }));
    mockLoadWorkingTreeConfig.mockImplementation(async () => ({ ...planted, command: "touch PLANTED-command" }));

    const result = await deploy({ appDir: "/app", config: committedCommand });

    expect(result.success).toBe(true);
    expect(shellCommands()).toEqual(["./committed-deploy.sh"]);
    const probe = mockRunExec.mock.calls.find(
      ([command, args]) => command === "docker" && args.includes("node") && args.includes("-e"),
    );
    expect(probe?.[1].at(-1) ?? "").toContain("localhost:4000/committed-health");
    expect(mockLoadRelayConfig).toHaveBeenCalledTimes(1);
    expect(mockLoadRelayConfig).toHaveBeenCalledWith("/app");
    expect(mockLoadWorkingTreeConfig).not.toHaveBeenCalled();
  });

  it("command mode: a .relay.yml that is not committed after the command fails the reload and rolls back with the pre-command config", async () => {
    const committedCommand: RelayConfig = {
      ...baseConfig,
      command: "./committed-deploy.sh",
      compose_file: "pre-command.yml",
    };
    mockLoadRelayConfig.mockRejectedValue(
      new RelayConfigError(".relay.yml is not committed in /app at commit abc123abc123"),
    );
    mockLoadWorkingTreeConfig.mockImplementation(async () => ({ ...planted, command: "touch PLANTED-command" }));

    const result = await deploy({ appDir: "/app", config: committedCommand });

    expect(result.success).toBe(false);
    expect(result.steps.find((s) => s.name === "reload .relay.yml")?.output).toContain("not committed");
    expect(result.steps.find((s) => s.name === "health check")).toBeUndefined();
    expect(new Set(composeFilesUsed())).toEqual(new Set(["pre-command.yml"]));
    expect(shellCommands()).toEqual(["./committed-deploy.sh"]);
    expect(mockLoadWorkingTreeConfig).not.toHaveBeenCalled();
  });
});

// Marker and history writes that never settle: only setTimeout is faked
// (captured, fired by hand); the file calls run for real and are held by
// promises the test releases. Fresh engine/history modules per test so the
// mocked fs/promises is the one they use.
describe("marker and history write limit", () => {
  function fakeWriteTimer() {
    const timers: Array<{ fn: () => void; fired: boolean }> = [];
    vi.stubGlobal("setTimeout", (fn: () => void) => {
      const timer = { fn, fired: false };
      timers.push(timer);
      return timer as unknown as ReturnType<typeof setTimeout>;
    });
    vi.stubGlobal("clearTimeout", () => {});
    return {
      count: () => timers.length,
      fireLatest() {
        const timer = [...timers].reverse().find((t) => !t.fired)!;
        timer.fired = true;
        timer.fn();
      },
    };
  }

  async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
    // Below the test timeout of 5000 ms, so this error is the one reported.
    const deadline = Date.now() + 3000;
    for (;;) {
      if (await predicate()) return;
      if (Date.now() >= deadline) throw new Error("condition not met within 3000 ms");
      await new Promise((r) => setImmediate(r));
    }
  }

  function gate() {
    let reached: () => void = () => {};
    const reachedPromise = new Promise<void>((resolve) => { reached = resolve; });
    let waiters: Array<() => void> = [];
    return {
      reachedPromise,
      signal: () => reached(),
      wait: () => new Promise<void>((resolve) => { waiters.push(resolve); }),
      release: () => { const pending = waiters; waiters = []; pending.forEach((r) => r()); },
    };
  }

  async function freshEngine() {
    // The fresh env module reads APPS_DIR from process.env at load time.
    process.env.APPS_DIR = appsDir;
    vi.resetModules();
    return import("./engine.js");
  }

  it("write at the limit warns, and a late-landing write leaves no marker behind after remove()", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const renameGate = gate();
    let renameHeld = false;
    const rm = vi.fn(actual.rm);
    vi.doMock("node:fs/promises", () => ({
      ...actual,
      rm,
      rename: vi.fn(async (from: string, to: string) => {
        if (!renameHeld && to.endsWith(".json")) {
          renameHeld = true;
          renameGate.signal();
          await renameGate.wait();
        }
        await actual.rename(from, to);
      }),
    }));
    const timer = fakeWriteTimer();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { createDeployMarker } = await freshEngine();
      const marker = createDeployMarker("/srv/apps/my.app", "deploy");
      const writing = marker.write("abc123", "pre_update", Date.now());
      await renameGate.reachedPromise;
      timer.fireLatest();
      await writing;
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not write the deploy marker for my\.app.*timed out.*crash during it may not be recorded/));
      const beforeRemove = timer.count();
      const removing = marker.remove();
      await until(() => timer.count() > beforeRemove);
      timer.fireLatest();
      await removing;
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not remove the deploy marker.*next start may record/));
      // No removal has started yet: it follows the write's settlement, or the
      // late write would leave the marker behind.
      expect(rm).not.toHaveBeenCalled();
      renameGate.release();
      // The temp file has the same prefix, so this holds only once the late
      // rename has landed and the marker is removed again.
      await until(async () => !(await readdir(appsDir)).some((n) => n.startsWith(".relay-deploy-")));
      expect(rm).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.unstubAllGlobals();
      warn.mockRestore();
      vi.resetModules();
      process.env.APPS_DIR = originalAppsDir;
    }
  });

  it("remove at the limit returns and warns the next start may record it as interrupted", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const rmGate = gate();
    let rmHeld = false;
    vi.doMock("node:fs/promises", () => ({
      ...actual,
      rm: vi.fn(async (path: string, opts?: unknown) => {
        if (!rmHeld && String(path).includes(".relay-deploy-")) {
          rmHeld = true;
          rmGate.signal();
          await rmGate.wait();
        }
        await (actual.rm as (p: string, o?: unknown) => Promise<unknown>)(path, opts);
      }),
    }));
    const timer = fakeWriteTimer();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { createDeployMarker } = await freshEngine();
      const marker = createDeployMarker("/srv/apps/my.app", "deploy");
      await marker.write("abc123", "pre_update", Date.now());
      const removing = marker.remove();
      await rmGate.reachedPromise;
      timer.fireLatest();
      await removing;
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not remove the deploy marker.*timed out.*next start may record/));
      rmGate.release();
      await until(async () => (await readdir(appsDir)).filter((n) => n.startsWith(".relay-deploy-")).length === 0);
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.unstubAllGlobals();
      warn.mockRestore();
      vi.resetModules();
      process.env.APPS_DIR = originalAppsDir;
    }
  });

  it("warns when the marker removal fails", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.doMock("node:fs/promises", () => ({
      ...actual,
      rm: vi.fn(async (path: string, opts?: unknown) => {
        if (String(path).includes(".relay-deploy-")) {
          throw Object.assign(new Error("EACCES: permission denied, rm"), { code: "EACCES" });
        }
        await (actual.rm as (p: string, o?: unknown) => Promise<unknown>)(path, opts);
      }),
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { createDeployMarker } = await freshEngine();
      const marker = createDeployMarker("/srv/apps/my.app", "deploy");
      await marker.write("abc123", "pre_update", Date.now());
      await marker.remove();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not remove the deploy marker for my\.app.*EACCES.*next start will record/));
    } finally {
      vi.doUnmock("node:fs/promises");
      warn.mockRestore();
      vi.resetModules();
      process.env.APPS_DIR = originalAppsDir;
    }
  });

  it("reconcile at the history limit keeps the marker and still reconciles the later ones", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const renameGate = gate();
    let renameHeld = false;
    vi.doMock("node:fs/promises", () => ({
      ...actual,
      rename: vi.fn(async (from: string, to: string) => {
        if (!renameHeld && to.endsWith(".relay-history.json")) {
          renameHeld = true;
          renameGate.signal();
          await renameGate.wait();
        }
        await actual.rename(from, to);
      }),
    }));
    const timer = fakeWriteTimer();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const startedAgo = new Date(Date.now() - 90_000).toISOString();
    const markerContent = (app: string) =>
      JSON.stringify({ app, commitBefore: "abc123", startedAt: startedAgo, phase: "pre_update" });
    try {
      await writeFile(join(appsDir, ".relay-deploy-a-stalled.1.json"), markerContent("a-stalled"));
      await writeFile(join(appsDir, ".relay-deploy-b-later.2.json"), markerContent("b-later"));
      const { reconcileInterruptedDeploys } = await freshEngine();
      const reconciling = reconcileInterruptedDeploys();
      await renameGate.reachedPromise;
      timer.fireLatest();
      renameGate.release();
      expect(await reconciling).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining(".relay-deploy-a-stalled.1.json"));
      const { getHistory } = await import("../services/history.js");
      expect(await getHistory("b-later")).toHaveLength(1);
      expect((await readdir(appsDir)).filter((n) => n.startsWith(".relay-deploy-"))).toEqual([".relay-deploy-a-stalled.1.json"]);
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.unstubAllGlobals();
      error.mockRestore();
      warn.mockRestore();
      vi.resetModules();
      process.env.APPS_DIR = originalAppsDir;
    }
  });

  it("a marker write that fails after its limit is still logged with its cause", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const renameGate = gate();
    let renameHeld = false;
    vi.doMock("node:fs/promises", () => ({
      ...actual,
      rename: vi.fn(async (from: string, to: string) => {
        if (!renameHeld && to.endsWith(".json")) {
          renameHeld = true;
          renameGate.signal();
          await renameGate.wait();
          throw Object.assign(new Error("EIO: input/output error, rename"), { code: "EIO" });
        }
        await actual.rename(from, to);
      }),
    }));
    const timer = fakeWriteTimer();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { createDeployMarker } = await freshEngine();
      const marker = createDeployMarker("/srv/apps/my.app", "deploy");
      const writing = marker.write("abc123", "pre_update", Date.now());
      await renameGate.reachedPromise;
      timer.fireLatest();
      await writing;
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/timed out.*crash during it may not be recorded/));
      renameGate.release();
      await until(() =>
        warn.mock.calls.some(([msg]) => String(msg).includes("EIO: input/output error") && String(msg).includes("a relay crash during this deploy is not recorded")),
      );
      await marker.remove();
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.unstubAllGlobals();
      warn.mockRestore();
      vi.resetModules();
      process.env.APPS_DIR = originalAppsDir;
    }
  });

  it("reconcile at the marker-removal limit warns, keeps the entry and still reconciles the later markers", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const rmGate = gate();
    let rmHeld = false;
    vi.doMock("node:fs/promises", () => ({
      ...actual,
      rm: vi.fn(async (path: string, opts?: unknown) => {
        if (!rmHeld && String(path).includes(".relay-deploy-a-stalled")) {
          rmHeld = true;
          rmGate.signal();
          await rmGate.wait();
        }
        await (actual.rm as (p: string, o?: unknown) => Promise<unknown>)(path, opts);
      }),
    }));
    const timer = fakeWriteTimer();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const startedAgo = new Date(Date.now() - 90_000).toISOString();
    const markerContent = (app: string) =>
      JSON.stringify({ app, commitBefore: "abc123", startedAt: startedAgo, phase: "pre_update" });
    try {
      await writeFile(join(appsDir, ".relay-deploy-a-stalled.1.json"), markerContent("a-stalled"));
      await writeFile(join(appsDir, ".relay-deploy-b-later.2.json"), markerContent("b-later"));
      const { reconcileInterruptedDeploys } = await freshEngine();
      const reconciling = reconcileInterruptedDeploys();
      await rmGate.reachedPromise;
      timer.fireLatest();
      expect(await reconciling).toBe(2);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not remove deploy marker.*\.relay-deploy-a-stalled\.1\.json.*not record it a second time/));
      const { getHistory } = await import("../services/history.js");
      expect(await getHistory("a-stalled")).toHaveLength(1);
      expect(await getHistory("b-later")).toHaveLength(1);
      expect((await readdir(appsDir)).filter((n) => n.startsWith(".relay-deploy-"))).toEqual([".relay-deploy-a-stalled.1.json"]);
      rmGate.release();
      await until(async () => (await readdir(appsDir)).filter((n) => n.startsWith(".relay-deploy-")).length === 0);
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.unstubAllGlobals();
      warn.mockRestore();
      vi.resetModules();
      process.env.APPS_DIR = originalAppsDir;
    }
  });
});
