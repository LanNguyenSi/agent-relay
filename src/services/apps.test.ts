import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, symlink, rm, realpath, writeFile, readdir, readFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { safeAppDir, validateBranch, validateServiceName, fetchLogs, clampLogLines, rollbackApp, rollbackPhaseOf, deployApp, deployAppStreaming, getAppDetail, listApps, runPreflight, FETCH_LOGS_TIMEOUT_MS, acquireOperationLock } from "./apps.js";
import { env } from "../config/env.js";
import { STEP_OUTPUT_MAX_CHARS } from "../deploy/engine.js";
import type { RelayConfig } from "../config/relay.js";
import type { PreflightReport } from "../deploy/preflight.js";

// The real file system, with `realpath` observable: resolving the app directory
// is all a call that joins a shared pre-flight run does.
vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  return { ...actual, realpath: vi.fn(actual.realpath) };
});
// Mock exec and relay so fetchLogs tests don't require a real docker + compose file on disk.
vi.mock("../deploy/exec.js", () => ({
  runExec: vi.fn(),
  runShell: vi.fn(),
}));

vi.mock("../config/relay.js", async () => {
  const actual = await vi.importActual<typeof import("../config/relay.js")>("../config/relay.js");
  return { ...actual, loadRelayConfig: vi.fn(), loadHeadRelayConfig: vi.fn() };
});

// Mock preflight for rollbackApp's gating tests below — mirrors the pattern
// in deploy/engine.test.ts (mock the module, keep everything except
// runPreflightChecks real).
vi.mock("../deploy/preflight.js", async () => {
  const actual = await vi.importActual<typeof import("../deploy/preflight.js")>(
    "../deploy/preflight.js",
  );
  return { ...actual, runPreflightChecks: vi.fn() };
});

import { runExec, runShell } from "../deploy/exec.js";
import { COMPOSE_QUERY_TIMEOUT_MS } from "../deploy/timeouts.js";
import { loadRelayConfig, loadHeadRelayConfig } from "../config/relay.js";
import { runPreflightChecks } from "../deploy/preflight.js";

const mockRunExec = vi.mocked(runExec);
const mockRunShell = vi.mocked(runShell);
// The working-tree loader: list, detail and logs only.
const mockLoadRelayConfig = vi.mocked(loadRelayConfig);
// The committed config at HEAD: what deployApp and rollbackApp load.
const mockLoadHeadRelayConfig = vi.mocked(loadHeadRelayConfig);
const mockRunPreflightChecks = vi.mocked(runPreflightChecks);

// The mocked git where a test does not care: every query answers one commit id,
// and `cat-file -t` answers that it is a commit.
const gitAnswer = (args: string[]) => ({ stdout: args[0] === "cat-file" ? "commit\n" : "abc123\n", stderr: "", exitCode: 0 });

describe("validateBranch", () => {
  it("accepts well-formed branch names", () => {
    expect(validateBranch("main")).toBe("main");
    expect(validateBranch("feat/x")).toBe("feat/x");
    expect(validateBranch("release/v1.0.0")).toBe("release/v1.0.0");
    expect(validateBranch("fix/a-b_c.d")).toBe("fix/a-b_c.d");
  });

  it("rejects branch names carrying shell metacharacters", () => {
    expect(() => validateBranch("main';rm -rf /")).toThrow("Invalid branch name");
    expect(() => validateBranch("feature branch")).toThrow("Invalid branch name");
    expect(() => validateBranch("main|cat /etc/passwd")).toThrow("Invalid branch name");
    expect(() => validateBranch("main$(whoami)")).toThrow("Invalid branch name");
    expect(() => validateBranch("main`id`")).toThrow("Invalid branch name");
    expect(() => validateBranch("main\nrm -rf /")).toThrow("Invalid branch name");
  });

  // Option-injection guard: a caller-supplied branch reaches git's argv via
  // `git pull origin <branch>` (deploy/engine.ts), so a value git reads as a
  // flag (any leading dash) must be rejected, not passed through. `git pull
  // origin --prune` / `--update-head-ok` are real option-injection payloads.
  it("rejects branch names that git would read as options (leading dash)", () => {
    expect(() => validateBranch("--prune")).toThrow("Invalid branch name");
    expect(() => validateBranch("--update-head-ok")).toThrow("Invalid branch name");
    expect(() => validateBranch("-v")).toThrow("Invalid branch name");
    expect(() => validateBranch("-")).toThrow("Invalid branch name");
  });

  // Detached checkouts report exactly "HEAD" from `rev-parse --abbrev-ref
  // HEAD`; pulling the literal "HEAD" would fetch the remote's default
  // branch (code that is not checked out), so the sentinel is rejected.
  // The rejection is the exact string: branch names merely CONTAINING head
  // stay valid.
  it("rejects the detached-HEAD sentinel but not names that contain head", () => {
    expect(() => validateBranch("HEAD")).toThrow("Invalid branch name");
    expect(validateBranch("head")).toBe("head");
    expect(validateBranch("HEADLINE")).toBe("HEADLINE");
    expect(validateBranch("fix/head-detach")).toBe("fix/head-detach");
  });
});

// validateServiceName guards the value fetchLogs appends to the end of the
// `docker compose logs ... <service>` argv, so a leading-dash name (which
// docker reads as an option, e.g. `--follow`) must be rejected.
describe("validateServiceName", () => {
  it("accepts well-formed service names", () => {
    expect(validateServiceName("web")).toBe("web");
    expect(validateServiceName("my_svc-1")).toBe("my_svc-1");
    expect(validateServiceName("0backend")).toBe("0backend");
  });

  it("rejects service names that docker would read as options (leading dash)", () => {
    expect(() => validateServiceName("-f")).toThrow("Invalid service name");
    expect(() => validateServiceName("--follow")).toThrow("Invalid service name");
    expect(() => validateServiceName("--timestamps")).toThrow("Invalid service name");
    expect(() => validateServiceName("-")).toThrow("Invalid service name");
  });
});

describe("safeAppDir", () => {
  let tmpRoot: string;
  let appsDir: string;
  let originalAppsDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(resolve(tmpdir(), "agent-relay-safeappdir-"));
    appsDir = resolve(tmpRoot, "apps");
    await mkdir(appsDir, { recursive: true });
    originalAppsDir = env.APPS_DIR;
    env.APPS_DIR = appsDir;
  });

  afterEach(async () => {
    env.APPS_DIR = originalAppsDir;
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("rejects an invalid app name", async () => {
    await expect(safeAppDir("../evil")).rejects.toThrow("Invalid app name");
  });

  it("resolves a legitimate app directory to its real path", async () => {
    const appDir = resolve(appsDir, "demo");
    await mkdir(appDir);
    const expected = await realpath(appDir);
    await expect(safeAppDir("demo")).resolves.toBe(expected);
  });

  it("resolves a not-yet-existing app dir under a symlinked APPS_DIR parent", async () => {
    // Regression for the /var -> /private/var class: APPS_DIR itself crosses
    // a symlink and the app dir does not exist yet. Building the ENOENT
    // fallback from the unresolved parent compared a symlinked child prefix
    // against the resolved root and false-positived as an escape. Kept
    // host-independent via an explicit symlink so the guard also fails on
    // CI runners whose tmpdir is a real directory.
    const linkRoot = resolve(tmpRoot, "apps-link");
    await symlink(appsDir, linkRoot);
    env.APPS_DIR = linkRoot;
    const expected = resolve(await realpath(appsDir), "neverdeployed");
    await expect(safeAppDir("neverdeployed")).resolves.toBe(expected);
  });

  it("rejects a symlink escaping to a sibling-prefixed dir (apps vs apps-evil)", async () => {
    // The trailing-separator false-positive: a symlink APPS_DIR/escape ->
    // <tmpRoot>/apps-evil. Its realpath string-starts with appsReal
    // (<tmpRoot>/apps) yet is NOT contained. Without the `+ sep` guard the
    // old check accepted it.
    const sibling = resolve(tmpRoot, "apps-evil");
    await mkdir(sibling, { recursive: true });
    await symlink(sibling, resolve(appsDir, "escape"));
    await expect(safeAppDir("escape")).rejects.toThrow("App path escapes APPS_DIR");
  });

  it("rejects a DANGLING top-level symlink whose target is outside APPS_DIR", async () => {
    // Defense-in-depth follow-up to PR #64: a symlink APPS_DIR/danger ->
    // <tmpRoot>/not-created-yet is planted before its target exists.
    // realpath(child) ENOENTs (the target doesn't exist), and the old
    // fallback treated that ENOENT as "app not deployed yet" and returned
    // the in-dir child path unconditionally — even though the entry IS a
    // symlink pointing outside APPS_DIR. A later write following that link
    // would land outside APPS_DIR the moment the target is created.
    const outsideTarget = resolve(tmpRoot, "not-created-yet");
    await symlink(outsideTarget, resolve(appsDir, "danger"));
    await expect(safeAppDir("danger")).rejects.toThrow("App path escapes APPS_DIR");
  });

  it("rejects a DANGLING top-level symlink with a relative target outside APPS_DIR", async () => {
    // Same as above but with a relative symlink target (e.g. `../../etc`),
    // which resolves against the symlink's own directory rather than cwd.
    await symlink("../not-created-yet", resolve(appsDir, "danger-relative"));
    await expect(safeAppDir("danger-relative")).rejects.toThrow("App path escapes APPS_DIR");
  });

  it("still resolves a not-yet-existing app dir that is NOT a symlink (no dirent at all)", async () => {
    // Pins the PR #64 fallback: safeAppDir("neverdeployed") in the earlier
    // test above already covers this for a symlinked APPS_DIR parent; this
    // covers the plain case where APPS_DIR/<name> has no dirent whatsoever
    // (neither a real dir nor a symlink), which must still fall back to the
    // in-dir child path rather than being rejected.
    const expected = resolve(await realpath(appsDir), "stillnodir");
    await expect(safeAppDir("stillnodir")).resolves.toBe(expected);
  });

  it("does not reject a dangling top-level symlink whose target stays inside APPS_DIR", async () => {
    // A symlink pointing at a not-yet-created sibling dir *inside*
    // APPS_DIR is not an escape and must still resolve — to the symlink's
    // own (resolved-parent) location, same contract as the plain
    // never-deployed fallback above, not to its (nonexistent) target.
    const linkPath = resolve(appsDir, "future-app");
    const insideTarget = resolve(appsDir, "not-yet-created-sibling");
    await symlink(insideTarget, linkPath);
    const expected = resolve(await realpath(appsDir), "future-app");
    await expect(safeAppDir("future-app")).resolves.toBe(expected);
  });

  it("does not reject a dangling top-level symlink under a symlinked APPS_DIR whose absolute target stays inside APPS_DIR", async () => {
    // Host-independent regression for the /var -> /private/var class,
    // applied to the new target-containment check itself (mirrors the
    // symlinked-APPS_DIR-parent test above, but for a dangling symlink's
    // OWN target rather than the app dir itself). env.APPS_DIR is set to
    // `linkRoot`, an explicit symlink to `appsDir`, so this forces the same
    // symlink-crossing on every host, not just ones where the OS tmpdir
    // happens to cross one (e.g. macOS /var -> /private/var). The dangling
    // symlink's absolute target is built from that unresolved `linkRoot`
    // prefix, as a real deploy naturally would; a naive lexical resolve()
    // of the target would keep that unresolved prefix and never match
    // `appsReal`, false-positiving a legitimately-contained target as an
    // escape. bestEffortReal() must resolve it through the same symlinked
    // ancestor as `appsReal` before comparing.
    const linkRoot = resolve(tmpRoot, "apps-link-2");
    await symlink(appsDir, linkRoot);
    env.APPS_DIR = linkRoot;
    const insideTargetUnresolved = resolve(linkRoot, "not-yet-created-sibling");
    await symlink(insideTargetUnresolved, resolve(linkRoot, "future-app-2"));
    const expected = resolve(await realpath(appsDir), "future-app-2");
    await expect(safeAppDir("future-app-2")).resolves.toBe(expected);
  });

  it("keeps the tolerant fallback for a self-referential symlink (ELOOP)", async () => {
    // Error-class pin: only ENOENT gets the dangling-symlink treatment.
    // A symlink loop makes realpath() throw ELOOP; the pre-#64 behavior
    // (and listApps' deliberate posture) is the tolerant in-dir fallback,
    // not a raw errno leaking out of the API as a 500. The kernel cannot
    // follow a loop either, so nothing escapes through this fallback.
    const loopPath = resolve(appsDir, "loop");
    await symlink(loopPath, loopPath);
    const expected = resolve(await realpath(appsDir), "loop");
    await expect(safeAppDir("loop")).resolves.toBe(expected);
  });

  it("keeps the tolerant fallback for a symlink through a regular file (ENOTDIR)", async () => {
    // Same error-class pin for ENOTDIR: a symlink whose target path
    // descends through an existing regular file must fall back to the
    // in-dir child path, not throw a raw errno.
    await writeFile(resolve(appsDir, "afile"), "not a dir\n");
    await symlink(resolve(appsDir, "afile", "sub"), resolve(appsDir, "through-file"));
    const expected = resolve(await realpath(appsDir), "through-file");
    await expect(safeAppDir("through-file")).resolves.toBe(expected);
  });

  it("rejects chained dangling symlinks with an absolute first jump (B1)", async () => {
    // Follow-up to PR #68 (task d39b85ce): bestEffortReal() only resolved
    // the IMMEDIATE readlink target. If that target was ITSELF a dangling
    // symlink, the old code walked up to the nearest existing ancestor
    // (APPS_DIR) and rebuilt the tail lexically, accepting the chain as
    // contained even though the kernel would follow it outside APPS_DIR.
    // apps/hop -> <tmpRoot>/outside-b1 (dangling, absolute, outside
    // APPS_DIR), then apps/danger -> apps/hop.
    const outside = resolve(tmpRoot, "outside-b1");
    await symlink(outside, resolve(appsDir, "hop"));
    await symlink(resolve(appsDir, "hop"), resolve(appsDir, "danger"));
    await expect(safeAppDir("danger")).rejects.toThrow("App path escapes APPS_DIR");
  });

  it("rejects chained dangling symlinks with a relative first jump (B2)", async () => {
    // Same class as B1 (task d39b85ce), with a relative first jump:
    // apps/hop2 -> "../outside-b2" (dangling, relative, outside APPS_DIR),
    // then apps/danger2 -> "hop2" (relative).
    await symlink("../outside-b2", resolve(appsDir, "hop2"));
    await symlink("hop2", resolve(appsDir, "danger2"));
    await expect(safeAppDir("danger2")).rejects.toThrow("App path escapes APPS_DIR");
  });

  it("rejects a lexical `..` collapse through an existing outward symlink (B3)", async () => {
    // Follow-up to PR #68 (task d39b85ce): the old code built the link
    // target path with `resolve(dirname(realBase), target)`, which
    // collapses `..` TEXTUALLY before any filesystem access, while the
    // kernel resolves `..` only AFTER following the symlink ahead of it.
    // apps/hop3 -> <tmpRoot>/outside-b3/deep (EXISTS), apps/danger3 ->
    // "hop3/../newdir" (the "newdir" tail does not exist). Lexically this
    // collapses to <apps>/newdir (looks contained); the kernel really
    // lands on <tmpRoot>/outside-b3/newdir (outside APPS_DIR).
    const outside = resolve(tmpRoot, "outside-b3");
    const deep = resolve(outside, "deep");
    await mkdir(deep, { recursive: true });
    await symlink(deep, resolve(appsDir, "hop3"));
    await symlink("hop3/../newdir", resolve(appsDir, "danger3"));
    await expect(safeAppDir("danger3")).rejects.toThrow("App path escapes APPS_DIR");
  });

  it("rejects a dangling intermediate segment reattached mid-chain, absolute target (P1)", async () => {
    // Fix-round follow-up to task d39b85ce (round 1 review): bestEffortReal
    // rebuilds a MISSING segment lexically via resolve(realParent,
    // basename) but, before this fix, never re-checked whether that
    // rebuilt segment was itself a symlink — so a dangling link reattached
    // mid-chain (not just the chain's own final leg) was never followed.
    // apps/mid -> <tmpRoot>/outside-p1 (dangling, absolute), apps/danger ->
    // "mid/tail" (relative, tail appended past the dangling hop). Kernel
    // truth: <tmpRoot>/outside-p1/tail, outside APPS_DIR. Measured
    // ACCEPTED before this round's fix; must be rejected now.
    const outside = resolve(tmpRoot, "outside-p1");
    await symlink(outside, resolve(appsDir, "mid"));
    await symlink("mid/tail", resolve(appsDir, "danger"));
    await expect(safeAppDir("danger")).rejects.toThrow("App path escapes APPS_DIR");
  });

  it("rejects `..` collapsing through a DANGLING outward symlink (P2)", async () => {
    // Same root cause as P1, exercised through the `..`-collapse path
    // instead of a plain tail: apps/mid -> <tmpRoot>/outside-p2/sub
    // (dangling, absolute), apps/danger -> "mid/../pwned". The B3 test
    // above only covers `..` after an EXISTING outward symlink; this pins
    // the dangling variant of the same escape. Kernel truth:
    // <tmpRoot>/outside-p2/pwned (".." cancels "sub", landing outside
    // APPS_DIR). Measured ACCEPTED before this round's fix.
    const outside = resolve(tmpRoot, "outside-p2", "sub");
    await symlink(outside, resolve(appsDir, "mid"));
    await symlink("mid/../pwned", resolve(appsDir, "danger"));
    await expect(safeAppDir("danger")).rejects.toThrow("App path escapes APPS_DIR");
  });

  it("rejects a dangling intermediate segment reattached mid-chain, deeper tail (P12)", async () => {
    // Same class as P1 with a two-segment tail, pinning that the fix
    // applies uniformly regardless of how many segments are rebuilt after
    // the dangling hop. apps/mid -> <tmpRoot>/outside-p12 (dangling),
    // apps/danger -> "mid/a/b". Kernel truth: <tmpRoot>/outside-p12/a/b.
    const outside = resolve(tmpRoot, "outside-p12");
    await symlink(outside, resolve(appsDir, "mid"));
    await symlink("mid/a/b", resolve(appsDir, "danger"));
    await expect(safeAppDir("danger")).rejects.toThrow("App path escapes APPS_DIR");
  });

  it("does not reject a chain of in-dir dangling symlinks under a symlinked APPS_DIR (no over-reject)", async () => {
    // Positive control for the P1/P2/P12 fix: the same mid-chain
    // parent-symlink re-check must NOT reject a chain that stays fully
    // contained. apps/chainA -> "chainB" -> "chainC" (all relative,
    // in-dir; chainC itself is never created, so the whole chain stays
    // dangling), resolved under a symlinked APPS_DIR parent (env.APPS_DIR
    // = linkRoot) to also exercise the appsReal-crossing path.
    const linkRoot = resolve(tmpRoot, "apps-link-3");
    await symlink(appsDir, linkRoot);
    env.APPS_DIR = linkRoot;
    await symlink("chainB", resolve(appsDir, "chainA"));
    await symlink("chainC", resolve(appsDir, "chainB"));
    const expected = resolve(await realpath(appsDir), "chainA");
    await expect(safeAppDir("chainA")).resolves.toBe(expected);
  });

  it("terminates on a cyclic, kernel-invisible manufactured symlink chain (depth-limit pin)", async () => {
    // Fix-round follow-up (finding 3): the old CHAIN_LENGTH=50 version of
    // this test was inert — measured against both origin/main AND this
    // branch with MAX_SYMLINK_DEPTH deleted entirely, it passed unchanged
    // either way. A fully-materialized 50-symlink chain trips the KERNEL's
    // own ELOOP inside realpath() before this module's own depth guard is
    // ever reached, so the assertion (in a try/catch that only fires on a
    // RangeError) never actually exercised MAX_SYMLINK_DEPTH.
    // This construction is kernel-invisible instead: apps/a -> "nodir/../b"
    // and apps/b -> "nodir/../a". "nodir" never exists, so every hop
    // resolves through this module's OWN bestEffortReal/resolveSymlinkChain
    // recursion (never a single kernel-followed symlink chain the OS could
    // ELOOP on its own) and cycles a<->b indefinitely without our own
    // MAX_SYMLINK_DEPTH guard. The assertion below is unconditional
    // (outside any catch): without the guard this hangs (measured: still
    // unresolved after 3s in a bounded mutation probe, vs. ~2-10ms with the
    // guard in place); with the guard, the ELOOP it raises is caught by
    // safeAppDir's existing tolerant ELOOP-class fallback and the promise
    // resolves.
    await symlink("nodir/../b", resolve(appsDir, "a"));
    await symlink("nodir/../a", resolve(appsDir, "b"));
    await expect(safeAppDir("a")).resolves.toBeDefined();
  });

  it("rejects a ~30-hop manufactured chain ending outside APPS_DIR (under kernel SYMLOOP)", async () => {
    // Companion to the cyclic test above: exercises this module's OWN
    // per-hop depth counting (not the kernel's) on a chain short enough
    // that the kernel's own SYMLOOP_MAX (~32-40, OS-dependent) does not
    // intervene, so a failure here is attributable to OUR recursion, not a
    // kernel-level ELOOP. apps/link0 -> link1 -> ... -> link30 -> <outside>
    // (dangling, absolute, outside APPS_DIR). Must be rejected as an
    // escape, not silently accepted or ELOOP-tolerated.
    const CHAIN_LENGTH = 30;
    for (let i = 0; i < CHAIN_LENGTH; i++) {
      await symlink(`link${i + 1}`, resolve(appsDir, `link${i}`));
    }
    await symlink(resolve(tmpRoot, "outside-30hop"), resolve(appsDir, `link${CHAIN_LENGTH}`));
    await expect(safeAppDir("link0")).rejects.toThrow("App path escapes APPS_DIR");
  });
});

// listApps must resolve every APPS_DIR entry through safeAppDir, so the listing
// reads nothing outside APPS_DIR: an escaping symlink is listed as
// configured:false and neither its config is read nor git is run in it. Catches
// the regression where listApps used resolve(env.APPS_DIR, name) and so read the
// config and ran git at whatever an escaping entry pointed to.
describe("listApps reads nothing outside APPS_DIR", () => {
  let tmpRoot: string;
  let appsDir: string;
  let appsReal: string;
  let originalAppsDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpRoot = await mkdtemp(resolve(tmpdir(), "agent-relay-listapps-"));
    appsDir = resolve(tmpRoot, "apps");
    await mkdir(appsDir, { recursive: true });
    appsReal = await realpath(appsDir);
    originalAppsDir = env.APPS_DIR;
    env.APPS_DIR = appsDir;
    mockLoadRelayConfig.mockResolvedValue({
      name: "good",
      health: "/health",
      compose_file: "docker-compose.yml",
      pre_update: [],
      post_update: [],
      rollback: true,
    });
    // Any git query answers a commit; every call's cwd is recorded below.
    mockRunExec.mockImplementation(async () => ({ stdout: "abc1234\n", stderr: "", exitCode: 0 }));
  });

  afterEach(async () => {
    env.APPS_DIR = originalAppsDir;
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("lists an escaping symlink and a refused name as configured:false without reading its config or running git there", async () => {
    await mkdir(resolve(appsDir, "good"));
    // A real directory outside APPS_DIR, reached through an APPS_DIR symlink.
    const outside = resolve(tmpRoot, "outside-target");
    await mkdir(outside, { recursive: true });
    const outsideReal = await realpath(outside);
    await symlink(outside, resolve(appsDir, "escape"));
    // A directory inside APPS_DIR whose name safeAppDir refuses.
    await mkdir(resolve(appsDir, "bad.name"));

    const listed = await listApps();
    const goodReal = resolve(appsReal, "good");

    // The escaping entry is reported as unconfigured and carries nothing else.
    expect(listed.find((a) => a.name === "escape")).toEqual({ name: "escape", configured: false });
    expect(listed.find((a) => a.name === "bad.name")).toEqual({ name: "bad.name", configured: false });
    // The contained entry is still listed as configured.
    expect(listed.find((a) => a.name === "good")).toMatchObject({ name: "good", configured: true });

    const configCwds = mockLoadRelayConfig.mock.calls.map(([dir]) => dir);
    const gitCwds = mockRunExec.mock.calls.map(([, , cwd]) => cwd);

    // The contained app was read at its resolved path; the escaping entry was
    // never read and never had git run in it, at the symlink or its target.
    expect(configCwds).toContain(goodReal);
    for (const cwd of [...configCwds, ...gitCwds]) {
      expect(cwd).not.toBe(resolve(appsDir, "escape"));
      expect(cwd).not.toBe(outsideReal);
      expect(cwd).not.toBe(resolve(appsReal, "bad.name"));
      expect(cwd.startsWith(outsideReal + "/")).toBe(false);
    }
  });
});

// Coverage for fetchLogs migrated call sites: compose_file is the element
// immediately after the -f flag in the runExec arg array, never shell-interpolated.
describe("fetchLogs — compose_file passed as literal arg-array element", () => {
  let tmpRoot: string;
  let appsDir: string;
  let originalAppsDir: string;

  const fakeConfig: RelayConfig = {
    name: "myapp",
    health: "/health",
    compose_file: "docker-compose.prod.yml",
    pre_update: [],
    post_update: [],
    rollback: true,
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpRoot = await mkdtemp(resolve(tmpdir(), "agent-relay-fetchlogs-"));
    appsDir = resolve(tmpRoot, "apps");
    await mkdir(resolve(appsDir, "myapp"), { recursive: true });
    originalAppsDir = env.APPS_DIR;
    env.APPS_DIR = appsDir;
    mockLoadRelayConfig.mockResolvedValue(fakeConfig);
    mockRunExec.mockResolvedValue({ stdout: "log line 1\nlog line 2", stderr: "", exitCode: 0 });
  });

  afterEach(async () => {
    env.APPS_DIR = originalAppsDir;
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("passes compose_file as the element after -f when no service is given", async () => {
    await fetchLogs("myapp");
    expect(mockRunExec).toHaveBeenCalledOnce();
    const [, args] = mockRunExec.mock.calls[0]!;
    const dashFIdx = args.indexOf("-f");
    expect(dashFIdx).toBeGreaterThanOrEqual(0);
    expect(args[dashFIdx + 1]).toBe("docker-compose.prod.yml");
    // No service appended — last arg is --no-color
    expect(args.at(-1)).toBe("--no-color");
  });

  it("passes compose_file as the element after -f and appends the service name", async () => {
    await fetchLogs("myapp", undefined, "backend");
    expect(mockRunExec).toHaveBeenCalledOnce();
    const [, args] = mockRunExec.mock.calls[0]!;
    const dashFIdx = args.indexOf("-f");
    expect(dashFIdx).toBeGreaterThanOrEqual(0);
    expect(args[dashFIdx + 1]).toBe("docker-compose.prod.yml");
    // Service name is the final element when provided
    expect(args.at(-1)).toBe("backend");
  });

  // Bounded exec: without an explicit option the call inherits exec.ts's
  // 300 s step timeout, holding a wedged
  // `docker compose logs` for minutes for a read-only API call.
  it("passes the bounded FETCH_LOGS_TIMEOUT_MS (30 s) as the exec option", async () => {
    await fetchLogs("myapp");
    expect(FETCH_LOGS_TIMEOUT_MS).toBe(30_000);
    expect(mockRunExec).toHaveBeenCalledOnce();
    expect(mockRunExec.mock.calls[0]![3]).toEqual({ timeoutMs: FETCH_LOGS_TIMEOUT_MS });
  });

  it("names the timeout in the error when the exec is killed for timeout", async () => {
    mockRunExec.mockResolvedValue({ stdout: "", stderr: "", exitCode: 1, killReason: "timeout" });
    await expect(fetchLogs("myapp")).rejects.toThrow(
      `Failed to get logs: timed out after ${FETCH_LOGS_TIMEOUT_MS} ms`,
    );
  });

  it("keeps the plain stderr error for a non-timeout failure", async () => {
    mockRunExec.mockResolvedValue({ stdout: "", stderr: "no such file", exitCode: 1 });
    await expect(fetchLogs("myapp")).rejects.toThrow("Failed to get logs: no such file");
  });
});

// The entry-point guard every HTTP/MCP deploy caller funnels through:
// deployApp validates the branch before deploy() can reach the engine, so
// an invalid value throws with NO exec at all. (The MCP `relay_deploy` and
// the HTTP route both call deployApp, so this single seam plus the engine's
// own guard in engine.test.ts closes every argv path.)
describe("deployApp - invalid branch rejected before any exec", () => {
  let tmpRoot: string;
  let appsDir: string;
  let originalAppsDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpRoot = await mkdtemp(resolve(tmpdir(), "agent-relay-deployapp-guard-"));
    appsDir = resolve(tmpRoot, "apps");
    await mkdir(resolve(appsDir, "myapp"), { recursive: true });
    originalAppsDir = env.APPS_DIR;
    env.APPS_DIR = appsDir;
    mockLoadHeadRelayConfig.mockResolvedValue({
      name: "myapp",
      health: "/health",
      compose_file: "docker-compose.yml",
      pre_update: [],
      post_update: [],
      rollback: true,
    });
  });

  afterEach(async () => {
    env.APPS_DIR = originalAppsDir;
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("rejects a leading-dash branch with Invalid branch name and runs no exec", async () => {
    await expect(deployApp("myapp", { branch: "--prune" })).rejects.toThrow("Invalid branch name");
    expect(mockRunExec).not.toHaveBeenCalled();
  });

  it("rejects a detached-HEAD branch value with Invalid branch name and runs no exec", async () => {
    await expect(deployApp("myapp", { branch: "HEAD" })).rejects.toThrow("Invalid branch name");
    expect(mockRunExec).not.toHaveBeenCalled();
  });
});

// clampLogLines guards the `docker compose logs --tail=${n}` argument: a
// negative or NaN value reaching docker is a runtime error, so every non-
// positive / non-finite input falls back to the 50-line default, fractions
// floor down, and everything is capped at 1000. Infinity is non-finite, so it
// is treated like NaN and resolves to the 50-line default (not 1000).
describe("clampLogLines", () => {
  it.each([
    ["undefined", undefined, 50],
    ["NaN", NaN, 50],
    ["negative -5", -5, 50],
    ["zero", 0, 50],
    ["one", 1, 1],
    ["fraction 2.7 floors", 2.7, 2],
    ["at the cap", 1000, 1000],
    ["over the cap clamps", 1001, 1000],
    ["Infinity is non-finite", Infinity, 50],
  ] as const)("%s -> %i", (_label, input, expected) => {
    expect(clampLogLines(input)).toBe(expected);
  });
});

// Task 1074feb5: rollbackApp used to run `git reset --hard` then `docker
// compose build`/`up` with no preflight gating at all, reintroducing the
// bind-mount-empty-dir incident class (2026-07-15) that d5e0aad9 closed for
// forward deploys. These tests pin that the standalone rollback path is now
// gated the same critical checks, before compose build/up, and that a
// blocked rollback returns a structured result (mirroring
// DeployBlockedResult) instead of silently proceeding.
describe("rollbackApp — preflight gate", () => {
  let tmpRoot: string;
  let appsDir: string;
  let originalAppsDir: string;

  const fakeConfig: RelayConfig = {
    name: "myapp",
    health: "/health",
    compose_file: "docker-compose.yml",
    pre_update: [],
    post_update: [],
    rollback: true,
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpRoot = await mkdtemp(resolve(tmpdir(), "agent-relay-rollbackapp-"));
    appsDir = resolve(tmpRoot, "apps");
    await mkdir(resolve(appsDir, "myapp"), { recursive: true });
    originalAppsDir = env.APPS_DIR;
    env.APPS_DIR = appsDir;
    mockLoadHeadRelayConfig.mockResolvedValue(fakeConfig);
    // A rollback must not read the working-tree .relay.yml at all.
    mockLoadRelayConfig.mockRejectedValue(new Error("rollbackApp read the working-tree .relay.yml"));
    mockRunExec.mockImplementation(async (_cmd, args) => gitAnswer(args));
  });

  afterEach(async () => {
    env.APPS_DIR = originalAppsDir;
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("blocks rollback and returns a structured blocked result when a critical check fails (missing bind-mount source)", async () => {
    mockRunPreflightChecks.mockResolvedValue({
      passed: false,
      checks: [
        {
          name: "compose_bind_mount_sources_exist",
          passed: false,
          message: "Missing compose bind-mount source path(s) referenced in docker-compose.yml",
          critical: true,
        },
      ],
    });

    const result = await rollbackApp("myapp", "HEAD~1");

    expect(result.success).toBe(false);
    expect("blocked" in result && result.blocked).toBe(true);
    if ("blocked" in result) {
      expect(result.preflight.passed).toBe(false);
      expect(result.preflight.checks[0]?.name).toBe("compose_bind_mount_sources_exist");
      expect(result.commitBefore).toBe("abc123");
      // The working tree WAS reset (checkout succeeded) even though the
      // rollback is blocked before compose build/up — commitAfter reflects
      // that, distinguishing "blocked" from "no-op".
      expect(result.commitAfter).toBe("abc123");
    }
    // compose build/up must never have run.
    const buildCall = mockRunExec.mock.calls.find(([cmd, args]) => cmd === "docker" && args.includes("build"));
    expect(buildCall).toBeUndefined();
    const upCall = mockRunExec.mock.calls.find(([cmd, args]) => cmd === "docker" && args.includes("up"));
    expect(upCall).toBeUndefined();
  });

  it("tags a git reset --hard that exits non-zero as phase after_reset (the tree may be partly rewritten)", async () => {
    mockRunExec.mockImplementation(async (cmd, args) => {
      if (cmd === "git" && args[0] === "reset") return { stdout: "", stderr: "unable to unlink", exitCode: 128 };
      return gitAnswer(args);
    });

    const err = await rollbackApp("myapp", "abc1234").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("Rollback failed");
    expect(rollbackPhaseOf(err)).toBe("after_reset");
  });

  // A git failure says nothing about the commit either: for a hex value, no
  // match is an empty answer and not an error.
  it.each([
    { subcommand: "rev-parse" },
    { subcommand: "cat-file" },
  ])("reports a failed $subcommand target lookup as not looked up, before_reset, with no reset", async ({ subcommand }) => {
    mockRunExec.mockImplementation(async (cmd, args) => {
      if (cmd === "git" && args[0] === subcommand && args[1] !== "HEAD") {
        return { stdout: "", stderr: "bad object", exitCode: 128 };
      }
      return gitAnswer(args);
    });

    const err = await rollbackApp("myapp", "abc1234").catch((e: unknown) => e);

    expect((err as Error).message).toBe(`Rollback failed: commit 'abc1234' not looked up: git ${subcommand} failed: bad object`);
    expect(rollbackPhaseOf(err)).toBe("before_reset");
    expect(mockRunExec.mock.calls.find(([cmd, args]) => cmd === "git" && args[0] === "reset")).toBeUndefined();
  });

  // A lookup a limit ended says nothing about the commit: the message names the
  // limit, and nothing is changed.
  it.each([
    { subcommand: "rev-parse", limit: "the time limit", exitCode: 130, killReason: "timeout" as const, shows: "git rev-parse timed out after 30000 ms" },
    { subcommand: "rev-parse", limit: "the output limit", exitCode: 1, killReason: "maxbuffer" as const, shows: "git rev-parse exceeded the output limit" },
    { subcommand: "cat-file", limit: "the time limit", exitCode: 130, killReason: "timeout" as const, shows: "git cat-file timed out after 30000 ms" },
  ])("fails a $subcommand target lookup cut off by $limit as before_reset, naming the limit", async ({ subcommand, exitCode, killReason, shows }) => {
    const isLookup = (args: string[]) => args[0] === subcommand && args[1] !== "HEAD";
    mockRunExec.mockImplementation(async (cmd, args) => {
      if (cmd === "git" && isLookup(args)) return { stdout: "", stderr: "", exitCode, killReason };
      return gitAnswer(args);
    });

    const err = await rollbackApp("myapp", "abc1234").catch((e: unknown) => e);

    expect((err as Error).message).toBe(`Rollback failed: commit 'abc1234' not looked up: ${shows}`);
    expect(rollbackPhaseOf(err)).toBe("before_reset");
    expect(mockRunExec.mock.calls.find(([cmd, args]) => cmd === "git" && args[0] === "reset")).toBeUndefined();
    const lookup = mockRunExec.mock.calls.find(([cmd, args]) => cmd === "git" && isLookup(args));
    expect(lookup?.[3]).toEqual({ timeoutMs: 30_000 }); // COMPOSE_QUERY_TIMEOUT_MS
  });

  it("tags an unknown app (before any git call) as phase before_reset", async () => {
    const err = await rollbackApp("../escape").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(rollbackPhaseOf(err)).toBe("before_reset");
  });

  // The routes and the MCP schema refuse these earlier; the service refuses
  // them too. A number and an array would pass the pattern if read as text.
  for (const [label, target] of [
    ["a number", 12345678],
    ["an array", ["abc1234"]],
  ] as const) {
    it(`refuses ${label} as the rollback target before any git call`, async () => {
      await expect(rollbackApp("myapp", target as unknown as string)).rejects.toThrow("Invalid commit reference");
      expect(mockRunExec).not.toHaveBeenCalled();
    });
  }

  it("tags a compose build failure after the reset as phase after_reset", async () => {
    mockRunPreflightChecks.mockResolvedValue({ passed: true, checks: [] });
    mockRunExec.mockImplementation(async (cmd, args) => {
      if (cmd === "docker" && args.includes("build")) return { stdout: "", stderr: "boom", exitCode: 1 };
      return gitAnswer(args);
    });

    const err = await rollbackApp("myapp").catch((e: unknown) => e);

    expect((err as Error).message).toContain("Rebuild failed");
    expect(rollbackPhaseOf(err)).toBe("after_reset");
  });

  it("tags a compose up failure after the reset as phase after_reset", async () => {
    mockRunPreflightChecks.mockResolvedValue({ passed: true, checks: [] });
    mockRunExec.mockImplementation(async (cmd, args) => {
      if (cmd === "docker" && args.includes("up")) return { stdout: "", stderr: "boom", exitCode: 1 };
      return gitAnswer(args);
    });

    const err = await rollbackApp("myapp").catch((e: unknown) => e);

    expect((err as Error).message).toContain("Restart failed");
    expect(rollbackPhaseOf(err)).toBe("after_reset");
  });

  // The four rollback failure messages embed exec stderr, which exec.ts bounds
  // only by its 16 MiB per-stream maxBuffer. deploy-panel reads non-2xx bodies
  // up to 8 MiB, so each stderr here goes through the deploy engine's shared
  // STEP_OUTPUT_MAX_CHARS cap (capStepOutput), keeping the answer far below
  // that read cap. One test per message: each call site could regress alone.
  const LONG_STDERR = "e".repeat(300_000);
  const capNotice = (total: number) =>
    `[relay] output truncated: showing the last ${STEP_OUTPUT_MAX_CHARS} of ${total} characters`;

  function expectCappedMessage(message: string, prefix: string, stderr: string) {
    expect(message.startsWith(prefix)).toBe(true);
    expect(message).toContain(capNotice(stderr.length));
    expect(message.endsWith(stderr.slice(-STEP_OUTPUT_MAX_CHARS))).toBe(true);
    const notice = `${capNotice(stderr.length)}\n`;
    expect(message.length).toBeLessThanOrEqual(
      prefix.length + notice.length + STEP_OUTPUT_MAX_CHARS,
    );
  }

  it.each([
    { message: "unknown-commit", target: "HEAD~1", query: "--verify", prefix: "Rollback failed: unknown commit 'HEAD~1': " },
    { message: "failed-lookup", target: "abc1234", query: "--disambiguate=abc1234", prefix: "Rollback failed: commit 'abc1234' not looked up: git rev-parse failed: " },
  ])("caps the target lookup stderr in the $message message", async ({ target, query, prefix }) => {
    mockRunExec.mockImplementation(async (cmd, args) => {
      if (cmd === "git" && args[1] === query) return { stdout: "", stderr: LONG_STDERR, exitCode: 128 };
      return gitAnswer(args);
    });

    const err = await rollbackApp("myapp", target).catch((e: unknown) => e);

    expectCappedMessage((err as Error).message, prefix, LONG_STDERR);
  });

  it("caps the git reset --hard stderr in the rollback failure message", async () => {
    mockRunExec.mockImplementation(async (cmd, args) => {
      if (cmd === "git" && args[0] === "reset") {
        return { stdout: "", stderr: LONG_STDERR, exitCode: 128 };
      }
      return gitAnswer(args);
    });

    const err = await rollbackApp("myapp", "abc1234").catch((e: unknown) => e);

    expectCappedMessage((err as Error).message, "Rollback failed: ", LONG_STDERR);
  });

  it("caps the compose build stderr in the rebuild failure message", async () => {
    mockRunPreflightChecks.mockResolvedValue({ passed: true, checks: [] });
    mockRunExec.mockImplementation(async (cmd, args) => {
      if (cmd === "docker" && args.includes("build")) {
        return { stdout: "", stderr: LONG_STDERR, exitCode: 1 };
      }
      return gitAnswer(args);
    });

    const err = await rollbackApp("myapp").catch((e: unknown) => e);

    expectCappedMessage((err as Error).message, "Rebuild failed: ", LONG_STDERR);
  });

  it("caps the compose up stderr in the restart failure message", async () => {
    mockRunPreflightChecks.mockResolvedValue({ passed: true, checks: [] });
    mockRunExec.mockImplementation(async (cmd, args) => {
      if (cmd === "docker" && args.includes("up")) {
        return { stdout: "", stderr: LONG_STDERR, exitCode: 1 };
      }
      return gitAnswer(args);
    });

    const err = await rollbackApp("myapp").catch((e: unknown) => e);

    expectCappedMessage((err as Error).message, "Restart failed: ", LONG_STDERR);
  });

  it("tags an invalid .relay.yml at the rollback target (loaded after the reset) as phase after_reset", async () => {
    const { RelayConfigError } = await import("../config/relay.js");
    mockLoadHeadRelayConfig.mockRejectedValue(new RelayConfigError("bad config at target"));

    const err = await rollbackApp("myapp").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(RelayConfigError);
    expect(rollbackPhaseOf(err)).toBe("after_reset");
  });

  it("proceeds through compose build/up and returns success when preflight passes", async () => {
    mockRunPreflightChecks.mockResolvedValue({ passed: true, checks: [] });

    const result = await rollbackApp("myapp");

    expect(result.success).toBe(true);
    expect("blocked" in result).toBe(false);
    const buildCall = mockRunExec.mock.calls.find(([cmd, args]) => cmd === "docker" && args.includes("build"));
    expect(buildCall).toBeDefined();
    const upCall = mockRunExec.mock.calls.find(([cmd, args]) => cmd === "docker" && args.includes("up"));
    expect(upCall).toBeDefined();
  });

  it("forwards { timeoutMs } (derived from step_timeout_seconds) to the compose build and up calls", async () => {
    mockRunPreflightChecks.mockResolvedValue({ passed: true, checks: [] });
    mockLoadHeadRelayConfig.mockResolvedValue({ ...fakeConfig, step_timeout_seconds: 900 });

    await rollbackApp("myapp");

    const buildCall = mockRunExec.mock.calls.find(([cmd, args]) => cmd === "docker" && args.includes("build"));
    expect(buildCall?.[3]).toEqual({ timeoutMs: 900_000 });
    const upCall = mockRunExec.mock.calls.find(([cmd, args]) => cmd === "docker" && args.includes("up"));
    expect(upCall?.[3]).toEqual({ timeoutMs: 900_000 });
  });

  it("runs preflight with phase: 'all', force: true, only: the critical rollback checks against the app dir before gating", async () => {
    mockRunPreflightChecks.mockResolvedValue({ passed: true, checks: [] });

    await rollbackApp("myapp");

    expect(mockRunPreflightChecks).toHaveBeenCalledOnce();
    const callArgs = mockRunPreflightChecks.mock.calls[0]![0];
    expect(callArgs.phase).toBe("all");
    expect(callArgs.force).toBe(true);
    expect(callArgs.config).toEqual(fakeConfig);
    // MED-3: the rollback gate must restrict the battery to exactly the
    // critical checks (the two that catch the DooD host/relay APPS_DIR
    // mismatch, and the compose drift check) — the other 6
    // (git-pull-only or non-critical signal) must never even be requested,
    // since an emergency rollback shouldn't wait on runExec calls (300s
    // timeout each) that buy it nothing. Negative control: deleting `only`
    // from the rollbackApp call site turns this assertion red (measured
    // below in the fix-round mutation probe).
    expect(callArgs.only).toEqual([
      "apps_root_mount_congruence",
      "compose_bind_mount_sources_exist",
      "compose_drift",
    ]);
  });

  // MED-2 fix-round regression: reviewer mutation M9 moved the preflight
  // block to BEFORE `git reset --hard` in rollbackApp. Every existing test
  // above still passed 231/231 against that mutant, because none of them
  // pin the *order* of the two calls — only that both happen and that a
  // blocked preflight prevents compose build/up. Placement AFTER the reset
  // is the entire point of this gate (see the RollbackBlockedResult JSDoc:
  // "the working tree has already been reset to `target` by the time this
  // can be returned"): the reviewer's mutant reset the tree AFTER preflight
  // already ran, without re-checking. This test pins that ordering directly
  // via mock.invocationCallOrder (a global counter vitest assigns across
  // ALL mock functions in the test, not just the one it's called on), so a
  // reordering trips it even though every other assertion in this file
  // stays green.
  it("orders the preflight call AFTER the git reset --hard runExec call, not before (M9 regression)", async () => {
    mockRunPreflightChecks.mockResolvedValue({ passed: true, checks: [] });

    await rollbackApp("myapp");

    const resetCallIndex = mockRunExec.mock.calls.findIndex(
      ([cmd, args]) => cmd === "git" && args.includes("reset") && args.includes("--hard"),
    );
    expect(resetCallIndex).toBeGreaterThanOrEqual(0);
    const resetOrder = mockRunExec.mock.invocationCallOrder[resetCallIndex]!;

    expect(mockRunPreflightChecks).toHaveBeenCalledOnce();
    const preflightOrder = mockRunPreflightChecks.mock.invocationCallOrder[0]!;

    expect(preflightOrder).toBeGreaterThan(resetOrder);
  });

  // LOW-6: rollbackApp used to load .relay.yml BEFORE the reset, so
  // preflight and compose build/up ran against whatever config was on disk
  // pre-rollback rather than the config the rolled-back commit actually
  // ships (analogous to why deploy/engine.ts re-reads .relay.yml after
  // `git pull`, see its "reload .relay.yml" step). This pins that
  // loadRelayConfig is called AFTER the git reset --hard call, so the
  // reloaded config — not a pre-reset snapshot — is what preflight/build/up
  // see.
  it("reloads .relay.yml AFTER the git reset --hard call, not before", async () => {
    mockRunPreflightChecks.mockResolvedValue({ passed: true, checks: [] });

    await rollbackApp("myapp");

    const resetCallIndex = mockRunExec.mock.calls.findIndex(
      ([cmd, args]) => cmd === "git" && args.includes("reset") && args.includes("--hard"),
    );
    expect(resetCallIndex).toBeGreaterThanOrEqual(0);
    const resetOrder = mockRunExec.mock.invocationCallOrder[resetCallIndex]!;

    expect(mockLoadHeadRelayConfig).toHaveBeenCalledOnce();
    expect(mockLoadRelayConfig).not.toHaveBeenCalled();
    const loadOrder = mockLoadHeadRelayConfig.mock.invocationCallOrder[0]!;

    expect(loadOrder).toBeGreaterThan(resetOrder);
  });
});

// The standalone rollback leaves a marker on disk while it runs,
// from before `git reset --hard` until it ends (removed on every exit path), and
// leaves none when it fails before the reset. Mirrors the deploy marker tests
// in src/deploy/engine.test.ts (the marker file is written through real fs into
// env.APPS_DIR, which engine.ts is NOT mocked over in this file).
describe("rollbackApp — on-disk marker", () => {
  let tmpRoot: string;
  let appsDir: string;
  let originalAppsDir: string;

  const fakeConfig: RelayConfig = {
    name: "myapp",
    health: "/health",
    compose_file: "docker-compose.yml",
    pre_update: [],
    post_update: [],
    rollback: true,
  };
  const passedPreflight = { passed: true, checks: [] };

  const markerFiles = async () => (await readdir(appsDir)).filter((n) => n.startsWith(".relay-deploy-"));

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpRoot = await mkdtemp(resolve(tmpdir(), "agent-relay-rollbackmarker-"));
    appsDir = resolve(tmpRoot, "apps");
    await mkdir(resolve(appsDir, "myapp"), { recursive: true });
    originalAppsDir = env.APPS_DIR;
    env.APPS_DIR = appsDir;
    mockLoadHeadRelayConfig.mockResolvedValue(fakeConfig);
    mockLoadRelayConfig.mockRejectedValue(new Error("rollbackApp read the working-tree .relay.yml"));
    mockRunExec.mockImplementation(async (_cmd, args) => gitAnswer(args));
    mockRunPreflightChecks.mockResolvedValue(passedPreflight);
  });

  afterEach(async () => {
    env.APPS_DIR = originalAppsDir;
    await chmod(appsDir, 0o755).catch(() => {});
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("is on disk, a rollback marker for the app, when git reset --hard runs", async () => {
    let seenDuringReset: string[] = [];
    let contentDuringReset: unknown = null;
    mockRunExec.mockImplementation(async (cmd, args) => {
      if (cmd === "git" && args[0] === "reset") {
        seenDuringReset = await markerFiles();
        contentDuringReset = JSON.parse(await readFile(resolve(appsDir, seenDuringReset[0]!), "utf-8"));
      }
      return gitAnswer(args);
    });

    const before = Date.now();
    const result = await rollbackApp("myapp", "HEAD~1");
    expect(result.success).toBe(true);

    expect(seenDuringReset).toHaveLength(1);
    expect(seenDuringReset[0]).toMatch(/^\.relay-deploy-myapp\.[0-9a-f-]{36}\.json$/);
    expect(contentDuringReset).toMatchObject({
      app: "myapp",
      commitBefore: "abc123",
      kind: "rollback",
      phase: "pre_update",
    });
    // The marker was stamped when the rollback began, as the deploy marker is:
    // startedAt sits between the start of this test and now.
    const startedAt = Date.parse((contentDuringReset as { startedAt: string }).startedAt);
    expect(startedAt).toBeGreaterThanOrEqual(before);
    expect(startedAt).toBeLessThanOrEqual(Date.now());
  });

  // The commits are a record, not a gate: a read that yields none leaves an
  // empty string, never its text, and changes neither outcome.
  const cutOffRead = { stdout: "abc1", exitCode: 130, killReason: "timeout" as const };
  const refusedRead = { stdout: "HEAD\n", exitCode: 128, killReason: undefined };

  it.each([
    { outcome: "success", passed: true, read: "cut off by the time limit", ...cutOffRead },
    { outcome: "blocked", passed: false, read: "cut off by the time limit", ...cutOffRead },
    { outcome: "success", passed: true, read: "that exited non-zero", ...refusedRead },
    { outcome: "blocked", passed: false, read: "that exited non-zero", ...refusedRead },
  ])("records no commit for a $outcome rollback with commit reads $read", async ({ passed, stdout, exitCode, killReason }) => {
    mockRunPreflightChecks.mockResolvedValue({ passed, checks: [] });
    let marked: unknown;
    mockRunExec.mockImplementation(async (cmd, args) => {
      if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD") {
        return { stdout, stderr: "", exitCode, ...(killReason ? { killReason } : {}) };
      }
      if (cmd === "git" && args[0] === "reset") {
        marked = JSON.parse(await readFile(resolve(appsDir, (await markerFiles())[0]!), "utf-8"));
      }
      return gitAnswer(args);
    });

    const result = await rollbackApp("myapp", "abc1234");

    expect(result).toMatchObject({ success: passed, commitBefore: "", commitAfter: "" });
    expect("blocked" in result).toBe(!passed);
    expect(marked).toMatchObject({ commitBefore: "", kind: "rollback" });
    const reads = mockRunExec.mock.calls.filter(([cmd, args]) => cmd === "git" && args[1] === "HEAD");
    expect(reads.map((call) => call[3])).toEqual([{ timeoutMs: 30_000 }, { timeoutMs: 30_000 }]); // COMPOSE_QUERY_TIMEOUT_MS
  });

  it.each([
    {
      outcome: "success",
      setup: () => {},
      run: () => rollbackApp("myapp", "HEAD~1"),
    },
    {
      outcome: "a blocked preflight (after the reset)",
      setup: () => mockRunPreflightChecks.mockResolvedValue({ passed: false, checks: [] }),
      run: () => rollbackApp("myapp", "HEAD~1"),
    },
    {
      outcome: "a thrown reset failure",
      setup: () =>
        mockRunExec.mockImplementation(async (cmd, args) =>
          cmd === "git" && args[0] === "reset" ? { stdout: "", stderr: "unable to unlink", exitCode: 128 } : gitAnswer(args),
        ),
      run: () => rollbackApp("myapp", "abc1234").catch((e: unknown) => e),
    },
    {
      outcome: "a thrown compose build failure",
      setup: () =>
        mockRunExec.mockImplementation(async (cmd, args) =>
          cmd === "docker" && Array.isArray(args) && args.includes("build") ? { stdout: "", stderr: "boom", exitCode: 1 } : gitAnswer(args),
        ),
      run: () => rollbackApp("myapp").catch((e: unknown) => e),
    },
  ])("leaves no marker and no temp file behind after $outcome", async ({ setup, run }) => {
    setup();
    await run();

    const leftover = await readdir(appsDir);
    expect(leftover.filter((n) => n.startsWith(".relay-deploy-"))).toEqual([]);
    expect(leftover.filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  interface NoMarkerRow {
    why: string;
    setup: () => void;
    run: () => Promise<unknown>;
    after?: () => void;
  }

  // The failed-lookup row also lists the marker files from inside the mocked
  // target lookup call: a marker written before the lookup and
  // removed again on the abort would be invisible to a check that only looks
  // after rollbackApp has returned.
  const failedLookupRow = (): NoMarkerRow => {
    const seenAtVerify: string[][] = [];
    return {
      why: "a failed target lookup",
      setup: () =>
        mockRunExec.mockImplementation(async (cmd, args) => {
          if (cmd === "git" && args[1] === "--disambiguate=abc1234") {
            seenAtVerify.push(await markerFiles());
            return { stdout: "", stderr: "bad revision", exitCode: 128 };
          }
          return gitAnswer(args);
        }),
      run: () => rollbackApp("myapp", "abc1234"),
      after: () => expect(seenAtVerify).toEqual([[]]),
    };
  };

  const noMarkerRows: NoMarkerRow[] = [
    { why: "an unknown app", setup: () => {}, run: () => rollbackApp("../escape") },
    {
      why: "an invalid commit reference (rejected before any git call)",
      setup: () => {},
      run: () => rollbackApp("myapp", "main"),
    },
    failedLookupRow(),
  ];

  it.each(noMarkerRows)("writes no marker when the rollback fails before the reset because of $why", async ({ setup, run, after }) => {
    setup();
    await expect(run()).rejects.toThrow();
    expect(await markerFiles()).toEqual([]);
    after?.();
  });

  it("writes no marker when a self-update holds the lock (conflict before the reset)", async () => {
    const release = acquireOperationLock("self-update", "relay");
    try {
      await expect(rollbackApp("myapp", "HEAD~1")).rejects.toThrow();
    } finally {
      release();
    }
    expect(await markerFiles()).toEqual([]);
  });

  it("runs the rollback and warns when the marker cannot be written, leaving no marker", async () => {
    // Make the marker write fail (unwritable APPS_DIR) while the rollback's own
    // reads still succeed, then restore so afterEach can clean up.
    await chmod(appsDir, 0o500);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await rollbackApp("myapp", "HEAD~1");
      expect(result.success).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not write the rollback marker for myapp/));
    } finally {
      warn.mockRestore();
      await chmod(appsDir, 0o755);
    }
    expect(await markerFiles()).toEqual([]);
  });
});

// One bound for every read-only compose/git query, so the deploy engine's log
// tail and services/apps.ts cannot drift apart on the value.
describe("the shared read-only query timeout", () => {
  it("keeps FETCH_LOGS_TIMEOUT_MS as an alias of COMPOSE_QUERY_TIMEOUT_MS", () => {
    expect(COMPOSE_QUERY_TIMEOUT_MS).toBe(30_000);
    expect(FETCH_LOGS_TIMEOUT_MS).toBe(COMPOSE_QUERY_TIMEOUT_MS);
  });
});

// getAppDetail is the panel's status read: a wedged git or docker daemon must
// not hold the operation lock for the 300 s step default while the detail is
// being assembled, so both read-only queries carry the shared bound.
describe("getAppDetail: bounded read-only queries", () => {
  let tmpRoot: string;
  let appsDir: string;
  let originalAppsDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpRoot = await mkdtemp(resolve(tmpdir(), "agent-relay-detail-"));
    appsDir = resolve(tmpRoot, "apps");
    await mkdir(resolve(appsDir, "myapp"), { recursive: true });
    originalAppsDir = env.APPS_DIR;
    env.APPS_DIR = appsDir;
    mockLoadRelayConfig.mockResolvedValue({
      name: "myapp",
      health: "/health",
      compose_file: "docker-compose.prod.yml",
      pre_update: [],
      post_update: [],
      rollback: true,
    });
    mockRunExec.mockImplementation(async (_cmd, args) => {
      if (args.includes("--short")) return { stdout: "abc1234\n", stderr: "", exitCode: 0 };
      if (args.includes("ps")) return { stdout: '{"Name":"myapp-web-1"}\n', stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    });
  });

  afterEach(async () => {
    env.APPS_DIR = originalAppsDir;
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("passes the shared read-only timeout to both compose ps and git rev-parse", async () => {
    const detail = await getAppDetail("myapp");
    expect(detail.commit).toBe("abc1234");
    expect(detail.containers).toBe('{"Name":"myapp-web-1"}');

    const gitCall = mockRunExec.mock.calls.find(([cmd, args]) => cmd === "git" && args.includes("--short"));
    const psCall = mockRunExec.mock.calls.find(([cmd, args]) => cmd === "docker" && args.includes("ps"));
    expect(gitCall).toBeDefined();
    expect(psCall).toBeDefined();
    expect(COMPOSE_QUERY_TIMEOUT_MS).toBe(30_000);
    expect(gitCall?.[3]).toEqual({ timeoutMs: COMPOSE_QUERY_TIMEOUT_MS });
    expect(psCall?.[3]).toEqual({ timeoutMs: COMPOSE_QUERY_TIMEOUT_MS });
  });

  // The list says "unknown" for a commit it has not read, the detail reports
  // none; neither hands on what a failed read printed.
  it.each([
    { read: "that succeeded", stdout: "abc1234\n", exitCode: 0, killReason: undefined, listed: "abc1234", detailed: "abc1234" },
    { read: "that exited non-zero", stdout: "abc", exitCode: 128, killReason: undefined, listed: "unknown", detailed: "" },
    { read: "cut off by the time limit", stdout: "abc1", exitCode: 130, killReason: "timeout" as const, listed: "unknown", detailed: "" },
    { read: "that printed nothing", stdout: "", exitCode: 0, killReason: undefined, listed: "unknown", detailed: "" },
  ])("shows the commit of a read $read in list and detail", async ({ stdout, exitCode, killReason, listed, detailed }) => {
    mockRunExec.mockImplementation(async (_cmd, args) => {
      if (args.includes("--short")) return { stdout, stderr: "", exitCode, ...(killReason ? { killReason } : {}) };
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const apps = await listApps();
    const listCall = mockRunExec.mock.calls.find(([cmd, args]) => cmd === "git" && args.includes("--short"));
    const detail = await getAppDetail("myapp");

    expect(apps.map((app) => app.commit)).toEqual([listed]);
    expect(detail.commit).toBe(detailed);
    expect(listCall?.[3]).toEqual({ timeoutMs: 30_000 }); // COMPOSE_QUERY_TIMEOUT_MS
  });

  // A ps killed at its timeout keeps the contract the panel already handles:
  // null containers, which the panel renders as an unhealthy app, as for any
  // failed `compose ps`.
  it("returns containers: null when compose ps is killed by the timeout", async () => {
    mockRunExec.mockImplementation(async (_cmd, args) => {
      if (args.includes("--short")) return { stdout: "abc1234\n", stderr: "", exitCode: 0 };
      if (args.includes("ps")) return { stdout: "", stderr: "", exitCode: 1, killReason: "timeout" as const };
      return { stdout: "", stderr: "", exitCode: 0 };
    });

    const detail = await getAppDetail("myapp");
    expect(detail.containers).toBeNull();
    expect(detail.commit).toBe("abc1234");
  });
});

// The deploy entry points hand the engine the config whose `pre_update` and
// `command` it runs as shell. That config is the committed one
// (loadHeadRelayConfig); the working-tree loader, which a container with a
// bind mount of the checkout can feed, is not consulted. Here the working-tree
// loader returns a planted config, so any use of it shows up as a planted
// command reaching runShell. Real engine, with exec, preflight and both
// loaders mocked.
describe("deployApp and deployAppStreaming: the deploy config is the committed one", () => {
  let tmpRoot: string;
  let appsDir: string;
  let originalAppsDir: string;

  const committed: RelayConfig = {
    name: "myapp",
    health: "/health",
    compose_file: "docker-compose.yml",
    pre_update: ["echo committed-pre"],
    post_update: ["echo committed-post"],
    rollback: true,
  };
  const planted: RelayConfig = {
    name: "myapp",
    health: "/health",
    compose_file: "docker-compose.yml",
    command: "touch PLANTED-command",
    pre_update: ["touch PLANTED-pre"],
    post_update: ["touch PLANTED-post"],
    rollback: true,
  };

  const head = "a".repeat(40);
  const entryPoints = [
    { label: "deployApp", run: (branch?: string) => deployApp("myapp", branch ? { branch } : undefined) },
    {
      label: "deployAppStreaming",
      run: (branch?: string) => deployAppStreaming("myapp", branch ? { branch } : undefined),
    },
  ];

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpRoot = await mkdtemp(resolve(tmpdir(), "agent-relay-deploy-committed-"));
    appsDir = resolve(tmpRoot, "apps");
    await mkdir(resolve(appsDir, "myapp"), { recursive: true });
    originalAppsDir = env.APPS_DIR;
    env.APPS_DIR = appsDir;
    mockLoadHeadRelayConfig.mockReset();
    mockLoadHeadRelayConfig.mockResolvedValue(committed);
    mockLoadRelayConfig.mockReset();
    mockLoadRelayConfig.mockResolvedValue(planted);
    mockRunExec.mockReset();
    // A checkout on main at the commit origin has for any branch asked for.
    mockRunExec.mockImplementation(async (_command, args) => {
      const answer = args.includes("--symbolic-full-name") ? "refs/heads/main" : head;
      const stdout = args[0] === "ls-remote" ? `${head}\t${args.at(-1)}\n` : `${answer}\n`;
      return { stdout, stderr: "", exitCode: 0 };
    });
    mockRunShell.mockReset();
    mockRunShell.mockResolvedValue({ stdout: "ok", stderr: "", exitCode: 0 });
    mockRunPreflightChecks.mockReset();
    mockRunPreflightChecks.mockResolvedValue({ passed: true, checks: [] });
  });

  afterEach(async () => {
    env.APPS_DIR = originalAppsDir;
    await rm(tmpRoot, { recursive: true, force: true });
  });

  for (const { label, run } of entryPoints) {
    it(`${label}: runs the committed hooks and never reads the working-tree .relay.yml`, async () => {
      const result = await run();

      expect(result.success).toBe(true);
      expect(mockRunShell.mock.calls.map(([command]) => command)).toEqual([
        "echo committed-pre",
        "echo committed-post",
      ]);
      expect(mockLoadRelayConfig).not.toHaveBeenCalled();
      // Loaded for the app directory: once by the entry point, once by the
      // engine's reload after the pull.
      const appDir = await realpath(resolve(appsDir, "myapp"));
      expect(mockLoadHeadRelayConfig.mock.calls).toEqual([[appDir], [appDir]]);
    });

    it(`${label}: a .relay.yml that is not committed fails as a RelayConfigError before any hook or command runs`, async () => {
      const { RelayConfigError } = await import("../config/relay.js");
      mockLoadHeadRelayConfig.mockRejectedValue(
        new RelayConfigError(".relay.yml is not committed in /apps/myapp at commit abc123abc123"),
      );

      const err = await run().then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(RelayConfigError);
      expect((err as Error).message).toContain("not committed");
      expect(mockRunShell).not.toHaveBeenCalled();
      expect(mockRunExec).not.toHaveBeenCalled();
      expect(mockRunPreflightChecks).not.toHaveBeenCalled();
      expect(mockLoadRelayConfig).not.toHaveBeenCalled();
    });

    // Two refusals can apply at once. The branch is checked first, so an
    // invalid branch wins and the config (whose load runs git) is not read.
    it(`${label}: an invalid branch wins over an uncommitted config, and no config is loaded`, async () => {
      const { RelayConfigError } = await import("../config/relay.js");
      mockLoadHeadRelayConfig.mockRejectedValue(new RelayConfigError(".relay.yml is not committed"));

      await expect(run("--prune")).rejects.toThrow("Invalid branch name");
      expect(mockLoadHeadRelayConfig).not.toHaveBeenCalled();
      expect(mockRunExec).not.toHaveBeenCalled();
    });

    it(`${label}: a valid branch with an uncommitted config fails on the config`, async () => {
      const { RelayConfigError } = await import("../config/relay.js");
      mockLoadHeadRelayConfig.mockRejectedValue(new RelayConfigError(".relay.yml is not committed"));

      await expect(run("main")).rejects.toThrow("not committed");
      expect(mockRunShell).not.toHaveBeenCalled();
    });

    it(`${label}: a valid branch with a committed config pulls that branch`, async () => {
      const result = await run("release/v1");

      expect(result.success).toBe(true);
      const lookups = mockRunExec.mock.calls.filter(([, args]) => args[0] === "ls-remote").map(([, args]) => args.at(-1));
      expect(new Set(lookups)).toEqual(new Set(["refs/heads/release/v1"]));
      const pull = mockRunExec.mock.calls.find(([command, args]) => command === "git" && args.includes("pull"));
      expect(pull?.[1].slice(-2)).toEqual(["origin", head]);
    });
  }
});

// The standalone rollback reloads the config after `git reset --hard`. That
// reload decides `compose_file` for the rebuild, so it reads the commit the
// reset checked out, not the working tree.
describe("rollbackApp: the reloaded config is the committed one", () => {
  let tmpRoot: string;
  let appsDir: string;
  let originalAppsDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpRoot = await mkdtemp(resolve(tmpdir(), "agent-relay-rollback-committed-"));
    appsDir = resolve(tmpRoot, "apps");
    await mkdir(resolve(appsDir, "myapp"), { recursive: true });
    originalAppsDir = env.APPS_DIR;
    env.APPS_DIR = appsDir;
    mockLoadHeadRelayConfig.mockReset();
    mockLoadHeadRelayConfig.mockResolvedValue({
      name: "myapp",
      health: "/health",
      compose_file: "committed-compose.yml",
      pre_update: [],
      post_update: [],
      rollback: true,
    });
    mockLoadRelayConfig.mockReset();
    mockLoadRelayConfig.mockResolvedValue({
      name: "myapp",
      health: "/health",
      compose_file: "planted-compose.yml",
      pre_update: [],
      post_update: [],
      rollback: true,
    });
    mockRunExec.mockReset();
    mockRunExec.mockResolvedValue({ stdout: "abc123\n", stderr: "", exitCode: 0 });
    mockRunPreflightChecks.mockReset();
    mockRunPreflightChecks.mockResolvedValue({ passed: true, checks: [] });
  });

  afterEach(async () => {
    env.APPS_DIR = originalAppsDir;
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("rebuilds and restarts with the committed compose_file, never the planted one", async () => {
    const result = await rollbackApp("myapp");

    expect(result.success).toBe(true);
    const composeFiles = mockRunExec.mock.calls
      .filter(([command, args]) => command === "docker" && args.includes("compose"))
      .map(([, args]) => args[args.indexOf("-f") + 1]);
    expect(composeFiles).toEqual(["committed-compose.yml", "committed-compose.yml"]);
    expect(mockLoadRelayConfig).not.toHaveBeenCalled();
    const [preflightOptions] = mockRunPreflightChecks.mock.calls[0]!;
    expect(preflightOptions.config.compose_file).toBe("committed-compose.yml");
  });

  it("fails after the reset, with no build, when the target commit has no committed .relay.yml", async () => {
    const { RelayConfigError } = await import("../config/relay.js");
    mockLoadHeadRelayConfig.mockRejectedValue(new RelayConfigError(".relay.yml is not committed"));

    const err = await rollbackApp("myapp").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(RelayConfigError);
    expect(rollbackPhaseOf(err)).toBe("after_reset");
    expect(mockRunExec.mock.calls.find(([command]) => command === "docker")).toBeUndefined();
    expect(mockLoadRelayConfig).not.toHaveBeenCalled();
  });
});

// The standalone pre-flight (GET /api/apps/:name/preflight, MCP relay_preflight)
// runs its battery once per app directory at a time: an ops dashboard that
// reloads twice while the first battery is still going gets that same answer
// instead of starting a second battery of docker and git calls. The entry goes
// with the run, on a rejection as on an answer, so the next call reads the disk
// again and nothing is cached. The deploy and the rollback pre-flight are not
// part of that: they run their own battery and wait for no shared one.
describe("runPreflight: one run per app at a time", () => {
  let tmpRoot: string;
  let appsDir: string;
  let originalAppsDir: string;

  const fakeConfig: RelayConfig = {
    name: "myapp",
    health: "/health",
    compose_file: "docker-compose.yml",
    pre_update: [],
    post_update: [],
    rollback: true,
  };
  const head = "b".repeat(40);

  // Each call of the battery hands out a promise the test settles by hand, so
  // a run can be held open while another call arrives.
  type Run = { promise: Promise<PreflightReport>; resolve: (r: PreflightReport) => void; reject: (e: unknown) => void };
  let runs: Run[];
  const openRun = (): Run => {
    let resolve!: (r: PreflightReport) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<PreflightReport>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const report = (message: string): PreflightReport => ({
    passed: true,
    checks: [{ name: "health_defined", passed: true, message, critical: true }],
  });

  // Starts a call that is expected to join a run in flight and returns once it
  // has: both `realpath` calls of the directory resolution have returned, and
  // one turn of the event loop has let the call act on the result. A call that
  // does not join has started its own run by then. It counts the two
  // `realpath` calls of `safeAppDir`; a change there needs a change here.
  const startJoining = async (name: string) => {
    const resolutions = vi.mocked(realpath).mock.results;
    const before = resolutions.length;
    const call = runPreflight(name);
    // A rejection is asserted by the test itself, later.
    call.catch(() => undefined);
    await vi.waitFor(() => expect(resolutions.length).toBe(before + 2));
    await Promise.allSettled(resolutions.slice(before).map((r) => r.value));
    await new Promise((resolveTick) => setImmediate(resolveTick));
    return { call };
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    runs = [];
    mockRunPreflightChecks.mockImplementation(() => {
      const run = openRun();
      runs.push(run);
      return run.promise;
    });
    tmpRoot = await mkdtemp(resolve(tmpdir(), "agent-relay-shared-preflight-"));
    appsDir = resolve(tmpRoot, "apps");
    await mkdir(resolve(appsDir, "myapp"), { recursive: true });
    await mkdir(resolve(appsDir, "other"), { recursive: true });
    // A second name for myapp: the shared run is keyed by the resolved
    // directory, so this name must join the run of the directory it points at.
    await symlink(resolve(appsDir, "myapp"), resolve(appsDir, "alias"));
    originalAppsDir = env.APPS_DIR;
    env.APPS_DIR = appsDir;
    mockLoadRelayConfig.mockResolvedValue(fakeConfig);
    mockLoadHeadRelayConfig.mockResolvedValue(fakeConfig);
    // A checkout on main at the commit origin has; `cat-file` says the object a
    // rollback target names is a commit. Covers both the deploy and the
    // rollback below.
    mockRunExec.mockImplementation(async (_command, args) => {
      if (args[0] === "ls-remote") return { stdout: `${head}\t${args.at(-1)}\n`, stderr: "", exitCode: 0 };
      if (args[0] === "cat-file") return { stdout: "commit\n", stderr: "", exitCode: 0 };
      const stdout = args.includes("--symbolic-full-name") ? "refs/heads/main\n" : `${head}\n`;
      return { stdout, stderr: "", exitCode: 0 };
    });
    mockRunShell.mockResolvedValue({ stdout: "ok", stderr: "", exitCode: 0 });
  });

  afterEach(async () => {
    env.APPS_DIR = originalAppsDir;
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("gives two calls that overlap for one app the answer of the one run", async () => {
    const first = runPreflight("myapp");
    await vi.waitFor(() => expect(runs).toHaveLength(1));

    const { call: second } = await startJoining("myapp");
    expect(runs).toHaveLength(1);
    // The .relay.yml is read inside the run, so joining reads nothing.
    expect(mockLoadRelayConfig).toHaveBeenCalledTimes(1);

    const answer = report("one run");
    runs[0]!.resolve(answer);
    await expect(first).resolves.toBe(answer);
    await expect(second).resolves.toBe(answer);
  });

  it("gives two calls that overlap for one app the same rejection", async () => {
    const first = runPreflight("myapp");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const { call: second } = await startJoining("myapp");

    const failure = new Error("docker is not reachable");
    runs[0]!.reject(failure);
    await expect(first).rejects.toBe(failure);
    await expect(second).rejects.toBe(failure);
    expect(runs).toHaveLength(1);
  });

  // Each outcome of the shared run is its own row: the entry has to go with
  // the run whatever the run answered, or the next call would get an answer
  // that is not its own.
  for (const settled of ["fulfilled", "rejected"] as const) {
    it(`starts a new run for the next call once the shared run was ${settled}`, async () => {
      const first = runPreflight("myapp");
      await vi.waitFor(() => expect(runs).toHaveLength(1));

      if (settled === "fulfilled") runs[0]!.resolve(report("first"));
      else runs[0]!.reject(new Error("first run failed"));
      await first.then(() => undefined, () => undefined);

      const second = runPreflight("myapp");
      await vi.waitFor(() => expect(runs).toHaveLength(2));
      expect(mockLoadRelayConfig).toHaveBeenCalledTimes(2);
      const answer = report("second run");
      runs[1]!.resolve(answer);
      await expect(second).resolves.toBe(answer);
    });
  }

  // The config is read inside the shared run, so a failed read ends the run too.
  it("starts a new run for the next call after the config could not be read", async () => {
    const failure = new Error(".relay.yml is not readable");
    mockLoadRelayConfig.mockRejectedValueOnce(failure);
    await expect(runPreflight("myapp")).rejects.toBe(failure);

    const next = runPreflight("myapp");
    next.catch(() => undefined);
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const answer = report("after the failed read");
    runs[0]!.resolve(answer);
    await expect(next).resolves.toBe(answer);
  });

  // The other app's run ends both ways: neither may remove myapp's entry.
  for (const settled of ["fulfilled", "rejected"] as const) {
    it(`runs one battery per app for two apps, and the other app's ${settled} run leaves the first shared`, async () => {
      const mine = runPreflight("myapp");
      await vi.waitFor(() => expect(runs).toHaveLength(1));

      const other = runPreflight("other");
      await vi.waitFor(() => expect(runs).toHaveLength(2));
      // The second app answers while the first app's run is still open.
      const otherOutcome = new Error("other failed");
      if (settled === "fulfilled") {
        const otherAnswer = report("other answered");
        runs[1]!.resolve(otherAnswer);
        await expect(other).resolves.toBe(otherAnswer);
      } else {
        runs[1]!.reject(otherOutcome);
        await expect(other).rejects.toBe(otherOutcome);
      }

      const { call: mineAgain } = await startJoining("myapp");
      expect(runs).toHaveLength(2);

      const mineAnswer = report("myapp answered");
      runs[0]!.resolve(mineAnswer);
      await expect(mine).resolves.toBe(mineAnswer);
      await expect(mineAgain).resolves.toBe(mineAnswer);
    });
  }

  it("shares one run between two names that resolve to the same app directory", async () => {
    const byDir = runPreflight("myapp");
    await vi.waitFor(() => expect(runs).toHaveLength(1));

    // A run of its own would read the working-tree .relay.yml first; a call
    // that joins the run in flight reads nothing.
    const { call: byLink } = await startJoining("alias");
    expect(runs).toHaveLength(1);
    expect(mockLoadRelayConfig).toHaveBeenCalledTimes(1);

    const answer = report("shared by resolved dir");
    runs[0]!.resolve(answer);
    await expect(byDir).resolves.toBe(answer);
    await expect(byLink).resolves.toBe(answer);
  });

  // The operation's own battery must neither join the run above nor wait for
  // it: here the standalone run is open and never answers, so an operation that
  // joined it could not finish, and one that shared it would run no battery of
  // its own.
  for (const operation of [
    { label: "a deploy", run: () => deployApp("myapp") },
    { label: "a rollback", run: () => rollbackApp("myapp") },
  ]) {
    it(`${operation.label}: its own pre-flight neither joins a shared standalone run nor waits for it`, async () => {
      const standalone = runPreflight("myapp");
      await vi.waitFor(() => expect(runs).toHaveLength(1));
      // The operation's own calls answer at once; the standalone run stays open.
      mockRunPreflightChecks.mockResolvedValue({ passed: true, checks: [] });

      const result = await operation.run();

      expect(result.success).toBe(true);
      // Its own battery ran (more than the one call the standalone made), and
      // it read no working-tree .relay.yml: that read belongs to the standalone.
      expect(mockRunPreflightChecks.mock.calls.length).toBeGreaterThan(1);
      expect(mockLoadRelayConfig).toHaveBeenCalledTimes(1);

      const answer = report("standalone answered late");
      runs[0]!.resolve(answer);
      await expect(standalone).resolves.toBe(answer);
    });
  }
});
