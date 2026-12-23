import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { RelayConfig } from "../config/relay.js";

vi.mock("./exec.js", () => ({
  runShell: vi.fn(),
  runExec: vi.fn(),
}));

vi.mock("node:fs/promises", () => {
  const readFile = vi.fn();
  return {
    access: vi.fn(),
    readFile,
    // The compose file is read through readBoundedRegularFile, which opens a
    // handle. This stand-in serves the handle from the mocked readFile so the
    // tests below keep controlling file content (and read failures) through
    // mockReadFile. It is a plain function, so vi.resetAllMocks() leaves it
    // alone. The real open/fstat/read behaviour is covered against real files
    // in src/config/bounded-file.test.ts and preflight.compose-read.test.ts.
    open: async (path: string) => {
      const content = String(await readFile(path, "utf-8"));
      const bytes = Buffer.from(content, "utf8");
      let offset = 0;
      return {
        stat: async () => ({ isFile: () => true, size: bytes.length }),
        read: async (buf: Buffer, bufOffset: number, length: number) => {
          const n = Math.min(length, bytes.length - offset);
          bytes.copy(buf, bufOffset, offset, offset + n);
          offset += n;
          return { bytesRead: n, buffer: buf };
        },
        close: async () => undefined,
      };
    },
    stat: vi.fn(),
    writeFile: vi.fn(),
    unlink: vi.fn(),
    realpath: vi.fn(),
  };
});

// The compose drift check reads real git and a real file; its behaviour is
// covered against real checkouts in compose-drift.test.ts. Here it is a stub
// that passes, so the battery's own counts and gating stay independent of it.
vi.mock("./compose-drift.js", async () => {
  const actual = await vi.importActual<typeof import("./compose-drift.js")>("./compose-drift.js");
  return { ...actual, checkComposeDrift: vi.fn() };
});

// Fixed (via a vi.fn() so individual tests can override it) so
// mount-congruence assertions on the probe token / hostname-based docker
// inspect argv are deterministic across machines.
vi.mock("node:crypto", () => ({ randomUUID: vi.fn(() => "test-mount-probe-token") }));
vi.mock("node:os", () => ({ hostname: () => "relay-container-id" }));

import { runPreflightChecks, ROLLBACK_CRITICAL_CHECKS } from "./preflight.js";
import { checkComposeDrift, COMPOSE_DRIFT_CHECK_NAME } from "./compose-drift.js";
import { runExec } from "./exec.js";
import { access, readFile, stat, writeFile, unlink, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { env } from "../config/env.js";

const mockRunExec = vi.mocked(runExec);
const mockCheckComposeDrift = vi.mocked(checkComposeDrift);
const mockAccess = vi.mocked(access);
const mockReadFile = vi.mocked(readFile);
const mockStat = vi.mocked(stat);
const mockWriteFile = vi.mocked(writeFile);
const mockUnlink = vi.mocked(unlink);
const mockRealpath = vi.mocked(realpath);
// randomUUID's real return type is a branded UUID template-literal type;
// cast test tokens through it so mockReturnValue(Once) accepts plain
// strings without fighting the branding.
type UUID = ReturnType<typeof randomUUID>;
const mockRandomUUID = vi.mocked(randomUUID);

const baseConfig: RelayConfig = {
  name: "test-app",
  health: "/health",
  compose_file: "docker-compose.yml",
  pre_update: [],
  post_update: [],
  rollback: true,
};

let originalAppsDir: string;

beforeEach(() => {
  vi.resetAllMocks();

  originalAppsDir = env.APPS_DIR;
  env.APPS_DIR = "/apps";

  // vi.resetAllMocks() above clears any implementation set on the node:crypto
  // mock too (it's a vi.fn()), so restore the deterministic default here.
  mockRandomUUID.mockReturnValue("test-mount-probe-token" as UUID);

  // Defaults: everything passes.
  // docker compose ps — non-empty stdout means containers are running.
  // git status --porcelain — empty stdout means clean tree.
  // git ls-remote — exit 0 means remote reachable.
  // access("/.dockerenv") rejects — the default test scenario is "not
  // containerized", so apps_root_mount_congruence passes trivially
  // without needing to mock docker inspect/run. access() for any other
  // path (e.g. the compose file) resolves.
  mockAccess.mockImplementation(async (path) => {
    if (path === "/.dockerenv") throw new Error("ENOENT");
    return undefined;
  });
  mockReadFile.mockResolvedValue("services:\n  app:\n    labels:\n      - traefik.enable=true\n");
  mockStat.mockResolvedValue({} as Awaited<ReturnType<typeof stat>>);
  mockWriteFile.mockResolvedValue(undefined);
  mockUnlink.mockResolvedValue(undefined);
  mockRealpath.mockImplementation(async (path) => String(path));
  mockCheckComposeDrift.mockResolvedValue({
    name: COMPOSE_DRIFT_CHECK_NAME,
    passed: true,
    message: "stub",
    critical: true,
  });
  mockRunExec.mockImplementation(async (command, args) => {
    if (command === "docker") {
      return { stdout: "abc123\n", stderr: "", exitCode: 0 }; // containers present
    }
    if (command === "git" && args.includes("status")) {
      return { stdout: "", stderr: "", exitCode: 0 }; // clean tree
    }
    if (command === "git" && args.includes("ls-remote")) {
      return { stdout: "ref\n", stderr: "", exitCode: 0 }; // remote reachable
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  });
});

afterEach(() => {
  env.APPS_DIR = originalAppsDir;
});

describe("runPreflightChecks", () => {
  it("passes when all checks succeed", async () => {
    const report = await runPreflightChecks({ appDir: "/app", config: baseConfig });

    expect(report.passed).toBe(true);
    expect(report.checks).toHaveLength(9);
    expect(report.checks.every((c) => c.passed)).toBe(true);
  });

  it("fails when compose file is missing", async () => {
    mockAccess.mockRejectedValue(new Error("ENOENT"));

    const report = await runPreflightChecks({ appDir: "/app", config: baseConfig });

    expect(report.passed).toBe(false);
    const check = report.checks.find((c) => c.name === "compose_file_exists");
    expect(check?.passed).toBe(false);
    expect(check?.critical).toBe(true);
  });

  it("fails when no containers running", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "docker") {
        return { stdout: "", stderr: "", exitCode: 0 }; // no containers
      }
      if (command === "git" && args.includes("status")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("ls-remote")) {
        return { stdout: "ref\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const report = await runPreflightChecks({ appDir: "/app", config: baseConfig });

    expect(report.passed).toBe(false);
    const check = report.checks.find((c) => c.name === "containers_running");
    expect(check?.passed).toBe(false);
  });

  it("fails when traefik labels missing", async () => {
    mockReadFile.mockResolvedValue("services:\n  app:\n    image: node\n");

    const report = await runPreflightChecks({ appDir: "/app", config: baseConfig });

    expect(report.passed).toBe(false);
    const check = report.checks.find((c) => c.name === "traefik_labels");
    expect(check?.passed).toBe(false);
    expect(check?.critical).toBe(false);
  });

  it("fails when git has uncommitted changes", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "docker") {
        return { stdout: "abc\n", stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("status")) {
        return { stdout: " M file.txt\n", stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("ls-remote")) {
        return { stdout: "ref", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const report = await runPreflightChecks({ appDir: "/app", config: baseConfig });

    expect(report.passed).toBe(false);
    const check = report.checks.find((c) => c.name === "git_clean");
    expect(check?.passed).toBe(false);
  });

  it("fails when git remote unreachable", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "docker") {
        return { stdout: "abc\n", stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("status")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("ls-remote")) {
        return { stdout: "", stderr: "fatal", exitCode: 128 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const report = await runPreflightChecks({ appDir: "/app", config: baseConfig });

    expect(report.passed).toBe(false);
    const check = report.checks.find((c) => c.name === "git_remote_reachable");
    expect(check?.passed).toBe(false);
    expect(check?.critical).toBe(false);
    // A plain unreachable remote keeps this exact message (only a read that
    // hits the time limit gets the timeout wording).
    expect(check?.message).toBe("Cannot reach git remote");
  });

  it("runs ls-remote with the shared read-query timeout and names the time limit on a timeout", async () => {
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "docker") return { stdout: "abc\n", stderr: "", exitCode: 0 };
      if (command === "git" && args.includes("status")) return { stdout: "", stderr: "", exitCode: 0 };
      if (command === "git" && args.includes("ls-remote")) {
        // The remote accepted the connection but never answered.
        return { stdout: "", stderr: "", exitCode: 1, killReason: "timeout" as const };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const report = await runPreflightChecks({ appDir: "/app", config: baseConfig });

    const lsRemoteCall = mockRunExec.mock.calls.find(
      ([cmd, callArgs]) => cmd === "git" && callArgs.includes("ls-remote"),
    );
    expect(lsRemoteCall?.[3]).toEqual({ timeoutMs: 30_000 }); // COMPOSE_QUERY_TIMEOUT_MS

    const check = report.checks.find((c) => c.name === "git_remote_reachable");
    expect(check?.passed).toBe(false);
    expect(check?.critical).toBe(false);
    expect(check?.message).toContain("timed out after 30000 ms");
    expect(check?.message).not.toBe("Cannot reach git remote");
  });

  // The cut-off output (a changed file, a container id) must decide nothing.
  it.each([
    { name: "containers_running", command: "docker", sub: "ps", stdout: "abc123\n", exitCode: 130 },
    { name: "containers_running", command: "docker", sub: "ps", stdout: "", exitCode: 1 },
    { name: "git_clean", command: "git", sub: "status", stdout: " M app.js\n", exitCode: 1 },
    { name: "git_clean", command: "git", sub: "status", stdout: "", exitCode: 1 },
  ])(
    "bounds the $command $sub read of $name and reports a timeout as not read (printed: '$stdout')",
    async ({ name, command, sub, stdout, exitCode }) => {
      mockRunExec.mockImplementation(async (cmd, args) => {
        if (cmd === command && args.includes(sub)) {
          return { stdout, stderr: "", exitCode, killReason: "timeout" as const };
        }
        return { stdout: "abc\n", stderr: "", exitCode: 0 };
      });

      const report = await runPreflightChecks({ appDir: "/app", config: baseConfig });

      const call = mockRunExec.mock.calls.find(([cmd, args]) => cmd === command && args.includes(sub));
      expect(call?.[3]).toEqual({ timeoutMs: 30_000 }); // COMPOSE_QUERY_TIMEOUT_MS
      const check = report.checks.find((c) => c.name === name);
      expect(check?.passed).toBe(false);
      expect(check?.critical).toBe(false);
      expect(check?.message).toContain("timed out after 30000 ms");
      expect(check?.message).not.toMatch(/no running containers|uncommitted|clean/i);
    },
  );

  // Same non-critical outcome as any unreachable remote: a non-forced deploy
  // is blocked (report.passed false) before the pull; a forced one goes on.
  it.each([
    { force: false, expectedPassed: false },
    { force: true, expectedPassed: true },
  ])(
    "a timed-out remote read gates the deploy like an unreachable remote when force is $force",
    async ({ force, expectedPassed }) => {
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "docker") return { stdout: "abc\n", stderr: "", exitCode: 0 };
        if (command === "git" && args.includes("status")) return { stdout: "", stderr: "", exitCode: 0 };
        if (command === "git" && args.includes("ls-remote")) {
          return { stdout: "", stderr: "", exitCode: 1, killReason: "timeout" as const };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const report = await runPreflightChecks({ appDir: "/app", config: baseConfig, force });
      const check = report.checks.find((c) => c.name === "git_remote_reachable");
      expect(check?.passed).toBe(false);
      expect(check?.critical).toBe(false);
      expect(report.passed).toBe(expectedPassed);
    },
  );

  it("force flag ignores non-critical failures", async () => {
    // Traefik labels missing (non-critical) + git dirty (non-critical)
    mockReadFile.mockResolvedValue("services:\n  app:\n    image: node\n");
    mockRunExec.mockImplementation(async (command, args) => {
      if (command === "docker") {
        return { stdout: "abc\n", stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("status")) {
        return { stdout: " M file.txt\n", stderr: "", exitCode: 0 };
      }
      if (command === "git" && args.includes("ls-remote")) {
        return { stdout: "ref", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const report = await runPreflightChecks({ appDir: "/app", config: baseConfig, force: true });

    expect(report.passed).toBe(true); // Non-critical failures ignored
    expect(report.checks.filter((c) => !c.passed)).toHaveLength(2);
  });

  it("force flag still fails on critical failures", async () => {
    mockAccess.mockRejectedValue(new Error("ENOENT")); // Compose file missing (critical)

    const report = await runPreflightChecks({ appDir: "/app", config: baseConfig, force: true });

    expect(report.passed).toBe(false);
  });

  it("returns structured report with all fields", async () => {
    const report = await runPreflightChecks({ appDir: "/app", config: baseConfig });

    expect(report).toHaveProperty("passed");
    expect(report).toHaveProperty("checks");
    for (const check of report.checks) {
      expect(check).toHaveProperty("name");
      expect(check).toHaveProperty("passed");
      expect(check).toHaveProperty("message");
      expect(check).toHaveProperty("critical");
    }
  });

  it("fails when health endpoint is empty/whitespace", async () => {
    const config: RelayConfig = { ...baseConfig, health: "  " };

    const report = await runPreflightChecks({ appDir: "/app", config });

    expect(report.passed).toBe(false);
    const check = report.checks.find((c) => c.name === "health_defined");
    expect(check?.passed).toBe(false);
    expect(check?.critical).toBe(true);
  });

  it("runs all 9 checks", async () => {
    const report = await runPreflightChecks({ appDir: "/app", config: baseConfig });

    const names = report.checks.map((c) => c.name);
    expect(names).toContain("compose_file_exists");
    expect(names).toContain("containers_running");
    expect(names).toContain("traefik_labels");
    expect(names).toContain("health_defined");
    expect(names).toContain("git_clean");
    expect(names).toContain("git_remote_reachable");
    expect(names).toContain("apps_root_mount_congruence");
    expect(names).toContain("compose_bind_mount_sources_exist");
    expect(names).toContain("compose_drift");
    expect(names).toHaveLength(9);
  });

  describe("phase parameter", () => {
    it('phase: "pre-pull" runs only the git checks', async () => {
      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "pre-pull",
      });

      const names = report.checks.map((c) => c.name);
      // pre-pull is git checks + apps-root mount congruence (also only
      // has signal pre-pull: it's about the host/relay APPS_DIR view,
      // not the app's tree). Anything that depends on the post-pull
      // state (compose file, traefik labels, containers, health
      // endpoint defined in NEW config) must not run here — they would
      // either be tautological or read from the wrong commit.
      expect(names).toEqual(
        expect.arrayContaining(["git_clean", "git_remote_reachable", "apps_root_mount_congruence"]),
      );
      expect(names).not.toContain("compose_file_exists");
      expect(names).not.toContain("containers_running");
      expect(names).not.toContain("traefik_labels");
      expect(names).not.toContain("health_defined");
      expect(names).not.toContain("compose_bind_mount_sources_exist");
      expect(names).not.toContain(COMPOSE_DRIFT_CHECK_NAME);
      expect(report.checks).toHaveLength(3);
    });

    it('phase: "post-pull" runs only the config/compose checks', async () => {
      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "post-pull",
      });

      const names = report.checks.map((c) => c.name);
      // post-pull runs against the freshly-pulled tree + reloaded
      // config; the git checks are tautological after a successful pull
      // so they're skipped here. compose_bind_mount_sources_exist is
      // deliberately post-pull too — a `.relay.yml`/compose fix can land
      // in the same commit as a new bind-mount path.
      expect(names).toEqual(
        expect.arrayContaining([
          "compose_file_exists",
          "containers_running",
          "traefik_labels",
          "health_defined",
          "compose_bind_mount_sources_exist",
          COMPOSE_DRIFT_CHECK_NAME,
        ]),
      );
      expect(names).not.toContain("git_clean");
      expect(names).not.toContain("git_remote_reachable");
      expect(names).not.toContain("apps_root_mount_congruence");
      expect(report.checks).toHaveLength(6);
    });

    it('phase: "all" (or omitted) runs every check, preserving back-compat for the standalone preflight endpoint', async () => {
      // The standalone GET /api/apps/:name/preflight and command-mode
      // deploys both rely on the "all" behavior — there's no natural
      // pre/post-pull split for them.
      const reportAll = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "all",
      });
      const reportDefault = await runPreflightChecks({ appDir: "/app", config: baseConfig });

      expect(reportAll.checks).toHaveLength(9);
      expect(reportDefault.checks).toHaveLength(9);
      expect(reportAll.checks.map((c) => c.name).sort()).toEqual(
        reportDefault.checks.map((c) => c.name).sort(),
      );
    });

    it('phase: "pre-pull" + dirty tree → passed=false (pre-pull gates on its own checks)', async () => {
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "git" && args.includes("status")) {
          return { stdout: " M file.txt\n", stderr: "", exitCode: 0 };
        }
        if (command === "git" && args.includes("ls-remote")) {
          return { stdout: "ref", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "pre-pull",
      });

      expect(report.passed).toBe(false);
      const dirty = report.checks.find((c) => c.name === "git_clean");
      expect(dirty?.passed).toBe(false);
      // Tighten: only the dirty check tripped — the reachable check
      // still passed. Without this assertion the test could silently
      // accept a regression that breaks both checks at once.
      const remote = report.checks.find((c) => c.name === "git_remote_reachable");
      expect(remote?.passed).toBe(true);
    });

    it('phase: "pre-pull" + force=true bypasses the gate even on a dirty tree', async () => {
      // Both pre-pull checks are non-critical. With force=true the
      // critical-only filter is empty, so passed === true regardless.
      // This is the documented escape hatch operators reach for when
      // they want to clobber WIP intentionally.
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "git" && args.includes("status")) {
          return { stdout: " M file.txt\n", stderr: "", exitCode: 0 };
        }
        if (command === "git" && args.includes("ls-remote")) {
          return { stdout: "", stderr: "fatal", exitCode: 128 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "pre-pull",
        force: true,
      });

      expect(report.passed).toBe(true);
      // Individual checks still report their real state — the report's
      // `passed` flag is the gate, not a re-write of check results.
      const dirty = report.checks.find((c) => c.name === "git_clean");
      expect(dirty?.passed).toBe(false);
    });
  });

  describe("only parameter", () => {
    it("restricts the battery to exactly the named checks, across both phase buckets", async () => {
      // apps_root_mount_congruence lives in the pre-pull bucket,
      // compose_bind_mount_sources_exist in the post-pull bucket — only
      // combined with the default phase ("all") must pick up both and
      // nothing else, which is the exact shape the rollback gate needs
      // (ROLLBACK_CRITICAL_CHECKS in preflight.ts).
      const report = await runPreflightChecks({
        appDir: "/apps/app",
        config: baseConfig,
        only: ["apps_root_mount_congruence", "compose_bind_mount_sources_exist"],
      });

      const names = report.checks.map((c) => c.name).sort();
      expect(names).toEqual(["apps_root_mount_congruence", "compose_bind_mount_sources_exist"]);
    });

    it("restricts within a single phase bucket too", async () => {
      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "post-pull",
        only: ["compose_file_exists"],
      });

      expect(report.checks.map((c) => c.name)).toEqual(["compose_file_exists"]);
    });

    it("never even starts a check it excludes, not just filters the result afterward (negative control)", async () => {
      // If `only` merely filtered the finished report, checkGitClean and
      // checkGitRemoteReachable would still have shelled out to `git status`
      // / `git ls-remote` — this pins that they're never invoked at all
      // when excluded via `only`, which is the whole latency point of the
      // MED-3 fix (each runExec call is bounded by exec.ts's 300s timeout).
      const report = await runPreflightChecks({
        appDir: "/apps/app",
        config: baseConfig,
        only: ["apps_root_mount_congruence", "compose_bind_mount_sources_exist"],
      });

      expect(report.checks).toHaveLength(2);
      const gitCalls = mockRunExec.mock.calls.filter(
        (c) => c[0] === "git" && (c[1].includes("status") || c[1].includes("ls-remote")),
      );
      expect(gitCalls).toHaveLength(0);
      const composeCalls = mockRunExec.mock.calls.filter(
        (c) => c[0] === "docker" && c[1].includes("ps"),
      );
      expect(composeCalls).toHaveLength(0);
    });

    it("without `only`, the excluded-in-the-above-test checks DO run (positive control pinning the negative control's premise)", async () => {
      const report = await runPreflightChecks({ appDir: "/apps/app", config: baseConfig });

      const names = report.checks.map((c) => c.name);
      expect(names).toContain("git_clean");
      expect(names).toContain("git_remote_reachable");
      expect(names).toContain("containers_running");
      expect(report.checks).toHaveLength(9);
    });

    it("gates on all checks named in `only` when passed together with a critical failure (force does not exempt them)", async () => {
      mockAccess.mockRejectedValue(new Error("ENOENT")); // compose file missing (critical)

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "post-pull",
        only: ["compose_file_exists"],
        force: true,
      });

      expect(report.checks).toHaveLength(1);
      expect(report.passed).toBe(false);
    });
  });

  describe("apps_root_mount_congruence", () => {
    function mockContainerized() {
      mockAccess.mockImplementation(async (path) => {
        if (path === "/.dockerenv") return undefined; // containerized
        return undefined;
      });
    }

    it("passes with a note when not containerized (no /.dockerenv)", async () => {
      // Default beforeEach already mocks access("/.dockerenv") to reject.
      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "pre-pull",
      });

      const check = report.checks.find((c) => c.name === "apps_root_mount_congruence");
      expect(check?.passed).toBe(true);
      expect(check?.critical).toBe(true);
      expect(check?.message).toMatch(/not running inside a container/i);
      // Not containerized short-circuits before writing the marker or
      // shelling out to docker at all.
      expect(mockWriteFile).not.toHaveBeenCalled();
    });

    it("passes when the mount probe token round-trips through the daemon", async () => {
      mockContainerized();
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "docker" && args[0] === "inspect") {
          return { stdout: "agent-relay:latest\n", stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args[0] === "run") {
          return { stdout: "test-mount-probe-token\n", stderr: "", exitCode: 0 };
        }
        if (command === "git" && args.includes("status")) return { stdout: "", stderr: "", exitCode: 0 };
        if (command === "git" && args.includes("ls-remote")) return { stdout: "ref\n", stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "pre-pull",
      });

      const check = report.checks.find((c) => c.name === "apps_root_mount_congruence");
      expect(check?.passed).toBe(true);
      expect(mockWriteFile).toHaveBeenCalledWith(
        "/apps/.agent-relay-mount-probe-test-mount-probe-token",
        "test-mount-probe-token",
        "utf-8",
      );
      // Marker is always cleaned up afterwards.
      expect(mockUnlink).toHaveBeenCalledWith("/apps/.agent-relay-mount-probe-test-mount-probe-token");
      // Probe bind-mounts APPS_DIR read-only via --mount (never -v, which
      // would auto-create a missing source and mask the exact failure
      // mode this check exists to catch).
      const runCall = mockRunExec.mock.calls.find(
        (c) => c[0] === "docker" && (c[1] as string[])[0] === "run",
      );
      expect(runCall?.[1]).toEqual(
        expect.arrayContaining([`--mount`, `type=bind,source=/apps,target=/probe,readonly`]),
      );
    });

    it("fails with a symlink instruction when the daemon reports the bind source is missing", async () => {
      mockContainerized();
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "docker" && args[0] === "inspect") {
          return { stdout: "agent-relay:latest\n", stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args[0] === "run") {
          return {
            stdout: "",
            stderr:
              'Error response from daemon: invalid mount config for type "bind": bind source path does not exist: /apps',
            exitCode: 1,
          };
        }
        if (command === "git" && args.includes("status")) return { stdout: "", stderr: "", exitCode: 0 };
        if (command === "git" && args.includes("ls-remote")) return { stdout: "ref\n", stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "pre-pull",
      });

      const check = report.checks.find((c) => c.name === "apps_root_mount_congruence");
      expect(check?.passed).toBe(false);
      expect(check?.critical).toBe(true);
      expect(check?.message).toMatch(/does not exist on the docker host/i);
      expect(check?.message).toMatch(/symlink/i);
      expect(report.passed).toBe(false);
      // Cleanup still attempted even on failure.
      expect(mockUnlink).toHaveBeenCalledWith("/apps/.agent-relay-mount-probe-test-mount-probe-token");
    });

    it("2026-07-15 incident path: reports NOT the same directory (not does-not-exist) when the probe container ran but the marker was absent", async () => {
      mockContainerized();
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "docker" && args[0] === "inspect") {
          return { stdout: "agent-relay:latest\n", stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args[0] === "run") {
          // BusyBox `cat` in the probe container: the bind source DOES
          // exist on the host (docker started the container fine) but
          // resolves to a different directory than the one the relay
          // wrote the marker into — the actual incident state, where
          // stderr still contains "No such file or directory" but for a
          // completely different reason than a missing host APPS_DIR.
          return {
            stdout: "",
            stderr:
              "cat: can't open '/probe/.agent-relay-mount-probe-test-mount-probe-token': No such file or directory",
            exitCode: 1,
          };
        }
        if (command === "git" && args.includes("status")) return { stdout: "", stderr: "", exitCode: 0 };
        if (command === "git" && args.includes("ls-remote")) return { stdout: "ref\n", stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "pre-pull",
      });

      const check = report.checks.find((c) => c.name === "apps_root_mount_congruence");
      expect(check?.passed).toBe(false);
      expect(check?.critical).toBe(true);
      expect(check?.message).toContain("NOT the same directory");
      expect(check?.message).not.toMatch(/does not exist on the docker host/i);
      expect(report.passed).toBe(false);
    });

    it("marker filename is per-invocation: writeFile, the docker-run cat argument, and unlink all use the same token-derived name, and it differs across invocations", async () => {
      mockContainerized();
      mockRandomUUID.mockReturnValueOnce("token-aaa" as UUID).mockReturnValueOnce("token-bbb" as UUID);
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "docker" && args[0] === "inspect") {
          return { stdout: "agent-relay:latest\n", stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args[0] === "run") {
          // Echo back whichever marker filename was requested so the
          // check passes regardless of which invocation is running.
          const catArg = (args as string[])[args.length - 1]!;
          const token = catArg.split("-mount-probe-")[1];
          return { stdout: `${token}\n`, stderr: "", exitCode: 0 };
        }
        if (command === "git" && args.includes("status")) return { stdout: "", stderr: "", exitCode: 0 };
        if (command === "git" && args.includes("ls-remote")) return { stdout: "ref\n", stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const reportA = await runPreflightChecks({ appDir: "/app", config: baseConfig, phase: "pre-pull" });
      const reportB = await runPreflightChecks({ appDir: "/app", config: baseConfig, phase: "pre-pull" });

      expect(reportA.checks.find((c) => c.name === "apps_root_mount_congruence")?.passed).toBe(true);
      expect(reportB.checks.find((c) => c.name === "apps_root_mount_congruence")?.passed).toBe(true);

      const markerNameA = "/apps/.agent-relay-mount-probe-token-aaa";
      const markerNameB = "/apps/.agent-relay-mount-probe-token-bbb";

      expect(mockWriteFile).toHaveBeenNthCalledWith(1, markerNameA, "token-aaa", "utf-8");
      expect(mockWriteFile).toHaveBeenNthCalledWith(2, markerNameB, "token-bbb", "utf-8");
      expect(mockUnlink).toHaveBeenNthCalledWith(1, markerNameA);
      expect(mockUnlink).toHaveBeenNthCalledWith(2, markerNameB);

      const runCalls = mockRunExec.mock.calls.filter(
        (c) => c[0] === "docker" && (c[1] as string[])[0] === "run",
      );
      expect(runCalls).toHaveLength(2);
      expect((runCalls[0]?.[1] as string[]).at(-1)).toBe("/probe/.agent-relay-mount-probe-token-aaa");
      expect((runCalls[1]?.[1] as string[]).at(-1)).toBe("/probe/.agent-relay-mount-probe-token-bbb");
      expect((runCalls[0]?.[1] as string[]).at(-1)).not.toBe((runCalls[1]?.[1] as string[]).at(-1));
    });

    it("force=true still fails on a congruence token mismatch (critical, not bypassed)", async () => {
      mockContainerized();
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "docker" && args[0] === "inspect") {
          return { stdout: "agent-relay:latest\n", stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args[0] === "run") {
          return { stdout: "some-other-content\n", stderr: "", exitCode: 0 };
        }
        if (command === "git" && args.includes("status")) return { stdout: "", stderr: "", exitCode: 0 };
        if (command === "git" && args.includes("ls-remote")) return { stdout: "ref\n", stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "pre-pull",
        force: true,
      });

      expect(report.passed).toBe(false);
    });

    it("fails with a symlink instruction when the probe token does not match (host sees a different directory)", async () => {
      mockContainerized();
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "docker" && args[0] === "inspect") {
          return { stdout: "agent-relay:latest\n", stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args[0] === "run") {
          return { stdout: "some-other-content\n", stderr: "", exitCode: 0 };
        }
        if (command === "git" && args.includes("status")) return { stdout: "", stderr: "", exitCode: 0 };
        if (command === "git" && args.includes("ls-remote")) return { stdout: "ref\n", stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "pre-pull",
      });

      const check = report.checks.find((c) => c.name === "apps_root_mount_congruence");
      expect(check?.passed).toBe(false);
      expect(check?.message).toMatch(/not the same directory/i);
      expect(check?.message).toMatch(/symlink/i);
    });

    it("fails closed when the relay's own image cannot be discovered", async () => {
      mockContainerized();
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "docker" && args[0] === "inspect") {
          return { stdout: "", stderr: "no such object", exitCode: 1 };
        }
        if (command === "git" && args.includes("status")) return { stdout: "", stderr: "", exitCode: 0 };
        if (command === "git" && args.includes("ls-remote")) return { stdout: "ref\n", stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "pre-pull",
      });

      const check = report.checks.find((c) => c.name === "apps_root_mount_congruence");
      expect(check?.passed).toBe(false);
      expect(check?.message).toMatch(/could not determine the relay's own docker image/i);
      expect(check?.message).not.toMatch(/timed out|output limit/);
      // Both candidates tried: hostname first, "agent-relay" fallback.
      const inspectCalls = mockRunExec.mock.calls.filter(
        (c) => c[0] === "docker" && (c[1] as string[])[0] === "inspect",
      );
      expect(inspectCalls).toHaveLength(2);
      expect((inspectCalls[0]?.[1] as string[])[3]).toBe("relay-container-id");
      expect((inspectCalls[1]?.[1] as string[])[3]).toBe("agent-relay");
      // No probe run attempted since the image couldn't be resolved.
      const runCalls = mockRunExec.mock.calls.filter(
        (c) => c[0] === "docker" && (c[1] as string[])[0] === "run",
      );
      expect(runCalls).toHaveLength(0);
    });

    // An image lookup a limit ended is a failed lookup: the second name is
    // still tried, and the failure says which lookup was cut off.
    const found = { stdout: "agent-relay:latest\n", stderr: "", exitCode: 0 };
    const missing = { stdout: "", stderr: "no such object", exitCode: 1 };
    const slow = { stdout: "agent-rel", stderr: "", exitCode: 130, killReason: "timeout" as const, timeoutMs: 30_000 };
    const noisy = { stdout: "agent-rel", stderr: "", exitCode: 1, killReason: "maxbuffer" as const, timeoutMs: 30_000 };

    it.each([
      { first: "cut off", second: "answers", byHost: slow, byName: found, notes: undefined },
      {
        first: "cut off",
        second: "cut off",
        byHost: slow,
        byName: slow,
        notes:
          '"docker inspect relay-container-id" timed out after 30000 ms. ' +
          '"docker inspect agent-relay" timed out after 30000 ms. ',
      },
      {
        first: "missing",
        second: "over the output limit",
        byHost: missing,
        byName: noisy,
        notes: '"docker inspect agent-relay" exceeded the output limit. ',
      },
    ])("image lookup: first name $first, second $second", async ({ byHost, byName, notes }) => {
      mockContainerized();
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "docker" && args[0] === "inspect") return args[3] === "agent-relay" ? byName : byHost;
        if (command === "docker" && args[0] === "run") {
          return { stdout: "test-mount-probe-token\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const report = await runPreflightChecks({ appDir: "/app", config: baseConfig, phase: "pre-pull" });

      const check = report.checks.find((c) => c.name === "apps_root_mount_congruence");
      expect(check?.passed).toBe(notes === undefined);
      expect(check?.critical).toBe(true);
      if (notes !== undefined) expect(check?.message).toContain(`"docker inspect agent-relay"). ${notes}Cannot verify`);
      const inspects = mockRunExec.mock.calls.filter((c) => c[0] === "docker" && (c[1] as string[])[0] === "inspect");
      expect(inspects.map((c) => c[3])).toEqual([{ timeoutMs: 30_000 }, { timeoutMs: 30_000 }]); // COMPOSE_QUERY_TIMEOUT_MS
    });

    // A probe cut off by its limit printed no verdict: the message names the
    // limit, also when the text so far looks like the marker was missing.
    it.each([
      { said: "nothing", stderr: "", suffix: "" },
      {
        said: "an error",
        stderr: "cat: can't open '/probe/x': No such file or directory\n",
        suffix: ". Docker error: cat: can't open '/probe/x': No such file or directory",
      },
    ])("names the limit of a mount probe cut off after it printed $said", async ({ stderr, suffix }) => {
      mockContainerized();
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "docker" && args[0] === "inspect") return found;
        if (command === "docker" && args[0] === "run") {
          return { stdout: "", stderr, exitCode: 1, killReason: "timeout" as const, timeoutMs: 300_000 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      // Forced, as every rollback runs it: only a critical failure still blocks.
      const report = await runPreflightChecks({ appDir: "/app", config: baseConfig, phase: "pre-pull", force: true });

      const check = report.checks.find((c) => c.name === "apps_root_mount_congruence");
      expect(check?.passed).toBe(false);
      expect(check?.message).toBe(
        `Apps-root mount congruence probe cut off: "docker run" timed out after 300000 ms${suffix}`,
      );
      expect(report.passed).toBe(false);
    });

    it("fails closed when writing the marker file throws", async () => {
      mockContainerized();
      mockWriteFile.mockRejectedValue(new Error("EACCES: permission denied"));

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "pre-pull",
      });

      const check = report.checks.find((c) => c.name === "apps_root_mount_congruence");
      expect(check?.passed).toBe(false);
      expect(check?.message).toContain("EACCES");
      // Cleanup is still attempted even though the write failed.
      expect(mockUnlink).toHaveBeenCalledWith("/apps/.agent-relay-mount-probe-test-mount-probe-token");
    });

    it("fails closed on an unexpected docker error distinct from a missing bind source", async () => {
      mockContainerized();
      mockRunExec.mockImplementation(async (command, args) => {
        if (command === "docker" && args[0] === "inspect") {
          return { stdout: "agent-relay:latest\n", stderr: "", exitCode: 0 };
        }
        if (command === "docker" && args[0] === "run") {
          return { stdout: "", stderr: "permission denied while trying to connect", exitCode: 125 };
        }
        if (command === "git" && args.includes("status")) return { stdout: "", stderr: "", exitCode: 0 };
        if (command === "git" && args.includes("ls-remote")) return { stdout: "ref\n", stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "pre-pull",
        force: true,
      });

      const check = report.checks.find((c) => c.name === "apps_root_mount_congruence");
      expect(check?.passed).toBe(false);
      expect(check?.message).toMatch(/permission denied/i);
      expect(check?.message).not.toMatch(/symlink/i);
      expect(report.passed).toBe(false);
    });
  });

  describe("compose_bind_mount_sources_exist", () => {
    it("is the REQUIRED regression test: a missing file bind-mount source fails the check and blocks the deploy", async () => {
      mockReadFile.mockResolvedValue(
        "services:\n  app:\n    volumes:\n      - ./config/app.env:/etc/app/app.env:ro\n",
      );
      mockStat.mockImplementation(async (path) => {
        if (path === "/apps/app/config/app.env") throw new Error("ENOENT");
        return {} as Awaited<ReturnType<typeof stat>>;
      });

      // appDir is a direct child of APPS_DIR (env.APPS_DIR = "/apps" per
      // beforeEach) — matching the production invariant documented in
      // config/relay.ts's assertComposeFileContained, which the relative
      // containment check below now also relies on.
      const report = await runPreflightChecks({
        appDir: "/apps/app",
        config: baseConfig,
        phase: "post-pull",
      });

      const check = report.checks.find((c) => c.name === "compose_bind_mount_sources_exist");
      expect(check?.passed).toBe(false);
      expect(check?.critical).toBe(true);
      expect(check?.message).toContain("/apps/app/config/app.env");
      expect(report.passed).toBe(false); // deploy is blocked
    });

    it("ignores named volumes (no host source to check)", async () => {
      mockReadFile.mockResolvedValue(
        "services:\n  app:\n    volumes:\n      - app-data:/var/lib/app/data\n",
      );

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "post-pull",
      });

      const check = report.checks.find((c) => c.name === "compose_bind_mount_sources_exist");
      expect(check?.passed).toBe(true);
      expect(mockStat).not.toHaveBeenCalled();
    });

    it("skips sources with unresolved ${VAR} interpolation, with a note, and does not fail", async () => {
      mockReadFile.mockResolvedValue(
        "services:\n  app:\n    volumes:\n      - ${DATA_DIR}/app:/data\n",
      );

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "post-pull",
      });

      const check = report.checks.find((c) => c.name === "compose_bind_mount_sources_exist");
      expect(check?.passed).toBe(true);
      expect(check?.message).toMatch(/interpolation/i);
      expect(mockStat).not.toHaveBeenCalled();
    });

    it("detects long-syntax `type: bind` mounts", async () => {
      mockReadFile.mockResolvedValue(
        "services:\n  app:\n    volumes:\n      - type: bind\n        source: ./data\n        target: /data\n",
      );
      mockStat.mockRejectedValue(new Error("ENOENT"));

      const report = await runPreflightChecks({
        appDir: "/apps/app",
        config: baseConfig,
        phase: "post-pull",
      });

      const check = report.checks.find((c) => c.name === "compose_bind_mount_sources_exist");
      expect(check?.passed).toBe(false);
      expect(check?.message).toContain("/apps/app/data");
    });

    it("skips absolute sources outside APPS_DIR (e.g. the docker socket) without failing", async () => {
      mockReadFile.mockResolvedValue(
        "services:\n  app:\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n",
      );

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "post-pull",
      });

      const check = report.checks.find((c) => c.name === "compose_bind_mount_sources_exist");
      expect(check?.passed).toBe(true);
      expect(check?.message).toMatch(/outside APPS_DIR/i);
      expect(mockStat).not.toHaveBeenCalled();
    });

    it("skips relative sources that escape APPS_DIR via ../.. without failing", async () => {
      mockReadFile.mockResolvedValue(
        "services:\n  app:\n    volumes:\n      - ../../outside.txt:/etc/outside.txt\n",
      );

      // appDir "/apps/app" is a direct child of APPS_DIR "/apps"; going up
      // two levels from appDir lands outside "/apps" entirely.
      const report = await runPreflightChecks({
        appDir: "/apps/app",
        config: baseConfig,
        phase: "post-pull",
      });

      const check = report.checks.find((c) => c.name === "compose_bind_mount_sources_exist");
      expect(check?.passed).toBe(true);
      expect(check?.message).toMatch(/escapes APPS_DIR/i);
      expect(mockStat).not.toHaveBeenCalled();
    });

    it("force=true still fails on a missing bind-mount source (critical, not bypassed)", async () => {
      mockReadFile.mockResolvedValue(
        "services:\n  app:\n    volumes:\n      - ./config/app.env:/etc/app/app.env:ro\n",
      );
      mockStat.mockRejectedValue(new Error("ENOENT"));

      const report = await runPreflightChecks({
        appDir: "/apps/app",
        config: baseConfig,
        phase: "post-pull",
        force: true,
      });

      expect(report.passed).toBe(false);
    });

    it("checks absolute sources inside APPS_DIR", async () => {
      mockReadFile.mockResolvedValue(
        "services:\n  app:\n    volumes:\n      - /apps/shared/config.json:/etc/config.json:ro\n",
      );
      mockStat.mockRejectedValue(new Error("ENOENT"));

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "post-pull",
      });

      const check = report.checks.find((c) => c.name === "compose_bind_mount_sources_exist");
      expect(check?.passed).toBe(false);
      expect(check?.message).toContain("/apps/shared/config.json");
    });

    it("fails closed on unparseable YAML", async () => {
      mockReadFile.mockResolvedValue("services:\n  app:\n  volumes: [\n");

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "post-pull",
      });

      const check = report.checks.find((c) => c.name === "compose_bind_mount_sources_exist");
      expect(check?.passed).toBe(false);
      expect(check?.critical).toBe(true);
    });

    it("fails closed when the compose file cannot be read", async () => {
      mockReadFile.mockRejectedValue(new Error("EACCES: permission denied"));

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "post-pull",
      });

      const check = report.checks.find((c) => c.name === "compose_bind_mount_sources_exist");
      expect(check?.passed).toBe(false);
      expect(check?.critical).toBe(true);
      expect(check?.message).toContain("EACCES");
    });

    it("fails closed when the compose file parses to a non-mapping YAML document", async () => {
      mockReadFile.mockResolvedValue("- just\n- a\n- list\n");

      const report = await runPreflightChecks({
        appDir: "/app",
        config: baseConfig,
        phase: "post-pull",
      });

      const check = report.checks.find((c) => c.name === "compose_bind_mount_sources_exist");
      expect(check?.passed).toBe(false);
      expect(check?.critical).toBe(true);
    });

    it("passes when all bind-mount sources exist, including configs/secrets file: entries", async () => {
      mockReadFile.mockResolvedValue(
        "services:\n" +
          "  app:\n" +
          "    volumes:\n" +
          "      - ./data:/data\n" +
          "configs:\n" +
          "  app_config:\n" +
          "    file: ./config/app.yml\n" +
          "secrets:\n" +
          "  app_secret:\n" +
          "    file: ./secrets/app.key\n",
      );
      mockStat.mockResolvedValue({} as Awaited<ReturnType<typeof stat>>);

      const report = await runPreflightChecks({
        appDir: "/apps/app",
        config: baseConfig,
        phase: "post-pull",
      });

      const check = report.checks.find((c) => c.name === "compose_bind_mount_sources_exist");
      expect(check?.passed).toBe(true);
      expect(mockStat).toHaveBeenCalledWith("/apps/app/data");
      expect(mockStat).toHaveBeenCalledWith("/apps/app/config/app.yml");
      expect(mockStat).toHaveBeenCalledWith("/apps/app/secrets/app.key");
    });

    it("REGRESSION: symlink-containing APPS_DIR (e.g. /var -> /private/var on macOS) — a relative bind source is checked against the real path, not skipped", async () => {
      mockReadFile.mockResolvedValue(
        "services:\n  app:\n    volumes:\n      - ./config/app.env:/etc/app/app.env:ro\n",
      );
      // Mock realpath to simulate /apps being a symlink to /private/apps
      // appDir comes from safeAppDir and is already realpath-ed to /private/apps/app
      mockRealpath.mockImplementation(async (path) => {
        const pathStr = String(path);
        if (pathStr === "/apps") return "/private/apps";
        if (pathStr.startsWith("/apps/")) {
          return pathStr.replace(/^\/apps/, "/private/apps");
        }
        return pathStr;
      });
      mockStat.mockImplementation(async (path) => {
        if (path === "/private/apps/app/config/app.env") throw new Error("ENOENT");
        return {} as Awaited<ReturnType<typeof stat>>;
      });

      // appDir is already realpath-ed from safeAppDir (would be /private/apps/app
      // when APPS_DIR=/apps points to /private/apps via a symlink)
      const report = await runPreflightChecks({
        appDir: "/private/apps/app",
        config: baseConfig,
        phase: "post-pull",
      });

      const check = report.checks.find((c) => c.name === "compose_bind_mount_sources_exist");
      expect(check?.passed).toBe(false);
      expect(check?.critical).toBe(true);
      expect(check?.message).toContain("/private/apps/app/config/app.env");
      expect(report.passed).toBe(false);
    });

    it("REGRESSION: symlink-containing APPS_DIR — a relative bind source exists when checked against the real path", async () => {
      mockReadFile.mockResolvedValue(
        "services:\n  app:\n    volumes:\n      - ./config/app.env:/etc/app/app.env:ro\n",
      );
      // Mock realpath to simulate /apps being a symlink to /private/apps
      mockRealpath.mockImplementation(async (path) => {
        const pathStr = String(path);
        if (pathStr === "/apps") return "/private/apps";
        if (pathStr.startsWith("/apps/")) {
          return pathStr.replace(/^\/apps/, "/private/apps");
        }
        return pathStr;
      });
      mockStat.mockResolvedValue({} as Awaited<ReturnType<typeof stat>>);

      // appDir is already realpath-ed from safeAppDir (would be /private/apps/app)
      const report = await runPreflightChecks({
        appDir: "/private/apps/app",
        config: baseConfig,
        phase: "post-pull",
      });

      const check = report.checks.find((c) => c.name === "compose_bind_mount_sources_exist");
      expect(check?.passed).toBe(true);
      // The bind-mount source is checked and exists; the message confirms at least 1 source
      expect(check?.message).toMatch(/All 1 compose bind-mount source/);
      // Verify that realpath was called on APPS_DIR
      expect(mockRealpath).toHaveBeenCalledWith("/apps");
      // Since appDir is already realpath-ed, the source path is already resolved
      expect(mockStat).toHaveBeenCalledWith("/private/apps/app/config/app.env");
    });

    it("NEGATIVE CONTROL: relative sources that escape APPS_DIR still pass when checked against the real path", async () => {
      mockReadFile.mockResolvedValue(
        "services:\n  app:\n    volumes:\n      - ../../outside.txt:/etc/outside.txt\n",
      );
      // Mock realpath to simulate /apps being a symlink to /private/apps
      mockRealpath.mockImplementation(async (path) => {
        const pathStr = String(path);
        if (pathStr === "/apps") return "/private/apps";
        if (pathStr.startsWith("/apps/")) {
          return pathStr.replace(/^\/apps/, "/private/apps");
        }
        return pathStr;
      });

      // appDir is already realpath-ed from safeAppDir (would be /private/apps/app)
      const report = await runPreflightChecks({
        appDir: "/private/apps/app",
        config: baseConfig,
        phase: "post-pull",
      });

      const check = report.checks.find((c) => c.name === "compose_bind_mount_sources_exist");
      expect(check?.passed).toBe(true);
      expect(check?.message).toMatch(/escapes APPS_DIR/i);
      expect(mockStat).not.toHaveBeenCalled();
    });
  });
});

describe("compose_drift in the battery", () => {
  const driftRefusal = {
    name: COMPOSE_DRIFT_CHECK_NAME,
    passed: false,
    message: "docker-compose.yml differs from commit abc",
    critical: true,
  };
  const driftWarning = {
    name: COMPOSE_DRIFT_CHECK_NAME,
    passed: true,
    message: "WARNING: not tracked",
    critical: true,
  };

  it("runs in the post-pull and the all phase, never pre-pull, with the app dir and the compose file", async () => {
    await runPreflightChecks({ appDir: "/app", config: { ...baseConfig, compose_file: "deploy/c.yml" }, phase: "post-pull" });
    expect(mockCheckComposeDrift.mock.calls).toEqual([["/app", "deploy/c.yml"]]);

    mockCheckComposeDrift.mockClear();
    await runPreflightChecks({ appDir: "/app", config: baseConfig, phase: "all" });
    expect(mockCheckComposeDrift).toHaveBeenCalledTimes(1);

    mockCheckComposeDrift.mockClear();
    await runPreflightChecks({ appDir: "/app", config: baseConfig, phase: "pre-pull" });
    expect(mockCheckComposeDrift).not.toHaveBeenCalled();
  });

  for (const force of [false, true]) {
    it(`a refusal blocks the report with force: ${force}`, async () => {
      mockCheckComposeDrift.mockResolvedValue(driftRefusal);
      const report = await runPreflightChecks({ appDir: "/app", config: baseConfig, phase: "post-pull", force });
      expect(report.passed).toBe(false);
      expect(report.checks.find((c) => c.name === COMPOSE_DRIFT_CHECK_NAME)).toEqual(driftRefusal);
    });

    it(`a warning does not block the report with force: ${force}`, async () => {
      mockCheckComposeDrift.mockResolvedValue(driftWarning);
      const report = await runPreflightChecks({ appDir: "/app", config: baseConfig, phase: "post-pull", force });
      expect(report.passed).toBe(true);
      expect(report.checks.find((c) => c.name === COMPOSE_DRIFT_CHECK_NAME)).toEqual(driftWarning);
    });
  }

  it("is one of the checks a rollback is gated on, and `only` with them runs exactly those", async () => {
    expect(ROLLBACK_CRITICAL_CHECKS).toContain(COMPOSE_DRIFT_CHECK_NAME);
    const report = await runPreflightChecks({
      appDir: "/apps/app",
      config: baseConfig,
      only: ROLLBACK_CRITICAL_CHECKS,
    });
    expect(report.checks.map((c) => c.name).sort()).toEqual(
      ["apps_root_mount_congruence", COMPOSE_DRIFT_CHECK_NAME, "compose_bind_mount_sources_exist"].sort(),
    );
  });
});
