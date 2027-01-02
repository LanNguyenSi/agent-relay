/**
 * Lock discipline on the `stream=true` deploy route: the shared operation
 * lock is taken synchronously with the conflict check (no await between the
 * check and the take), so a self-update that arrives while the route awaits
 * its config resolution is the one refused with the conflict (409
 * `relay_busy`), and the deploy proceeds normally. The lock is released only
 * in the config-phase catch and the stream's `finally`: a client cancel
 * keeps it held until the deploy finishes. The race is made deterministic by
 * injecting the self-update attempts INTO the route's mocked pre-deploy
 * await, never with timers.
 *
 * The second block covers the claim every entry takes on that lock: one
 * deploy or rollback of an app at a time, through the routes and the MCP tools.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { api } from "./routes.js";
import { env } from "../config/env.js";
import { RelayConfigError } from "../config/relay.js";
import * as relayMod from "../config/relay.js";
import * as apps from "../services/apps.js";
import * as historyMod from "../services/history.js";
import { createMcpServer } from "../mcp/server.js";
import { runExec, runShell } from "../deploy/exec.js";
import { runPreflightChecks } from "../deploy/preflight.js";
import {
  acquireOperationLock,
  isOperationLocked,
  resetOperationLockForTests,
} from "../deploy/engine.js";

vi.mock("../deploy/exec.js", () => ({ runShell: vi.fn(), runExec: vi.fn() }));
vi.mock("../deploy/preflight.js", async () => {
  const actual = await vi.importActual<typeof import("../deploy/preflight.js")>("../deploy/preflight.js");
  return { ...actual, runPreflightChecks: vi.fn() };
});

// The route resolves the app config before opening the stream; default the
// config load to success so tests only inject failures where they need them.
vi.mock("../config/relay.js", async () => {
  const actual = await vi.importActual<typeof import("../config/relay.js")>("../config/relay.js");
  return {
    ...actual,
    loadRelayConfig: vi.fn(),
    loadHeadRelayConfig: vi.fn(),
  };
});

vi.mock("../services/history.js", () => ({
  recordDeploy: vi.fn(),
  getHistory: vi.fn(),
}));

// Locks a mocked prepareSelfUpdate actually acquired (only possible on a
// route that does not hold the lock), released in afterEach.
const selfUpdateFixtures = vi.hoisted(() => ({
  heldReleases: [] as Array<() => void>,
}));

// Keep the real lock semantics of the self-update service (step 2 of
// prepareSelfUpdate: the exclusive acquire right after tag validation, the
// only part that can run here; the compose discovery and docker pull behind
// it cannot). A conflict throws the real DeployConflictError, which the real
// POST /api/self-update route maps to 409 { kind: "relay_busy" }.
vi.mock("../deploy/self-update.js", async () => {
  const actual = await vi.importActual<typeof import("../deploy/self-update.js")>("../deploy/self-update.js");
  const targetImage = "ghcr.io/lannguyensi/agent-relay:latest";
  return {
    ...actual,
    prepareSelfUpdate: vi.fn(async () => {
      const release = actual.acquireOperationLock("self-update", targetImage);
      // Upstream holds the lock until the helper finishes; nothing in these
      // tests lets it get there, so a successful acquire keeps holding.
      selfUpdateFixtures.heldReleases.push(release);
      return {
        status: "accepted",
        tag: "latest",
        targetImage,
        digest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        previousRevision: "rev-a",
        targetRevision: "rev-b",
        recovery: "mocked recovery guidance",
        launchHelper: async () => {},
      };
    }),
    logSelfUpdateEvent: vi.fn(),
  };
});

// The route's pre-deploy await: the committed config at HEAD.
const mockLoadRelayConfig = vi.mocked(relayMod.loadHeadRelayConfig);
const mockRecordDeploy = vi.mocked(historyMod.recordDeploy);

const AUTH = `Bearer ${env.AUTH_TOKEN}`;
const RELAY_IMAGE = "ghcr.io/lannguyensi/agent-relay:latest";
const OK_RESULT = {
  success: true,
  commitBefore: "aaa",
  commitAfter: "bbb",
  durationMs: 1,
  steps: [],
};

function request(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has("Authorization")) headers.set("Authorization", AUTH);
  return api.fetch(new Request(`http://test${path}`, { ...init, headers }));
}

function streamDeploy(name = "demo") {
  return request(`/apps/${name}/deploy?stream=true`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
}

describe("stream deploy operation lock (check-then-act race)", () => {
  // Releases for locks the test itself took (e.g. a self-update lock that
  // slipped in on the un-fixed route), kept separate from the route's own.
  let testReleases: Array<() => void>;

  beforeEach(() => {
    resetOperationLockForTests();
    testReleases = [];
    mockLoadRelayConfig.mockResolvedValue({ compose_file: "docker-compose.yml" } as never);
    mockRecordDeploy.mockResolvedValue({ record: { id: "d-1" } } as never);
  });

  afterEach(() => {
    for (const release of testReleases) release();
    for (const release of selfUpdateFixtures.heldReleases) release();
    selfUpdateFixtures.heldReleases.length = 0;
    resetOperationLockForTests();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("refuses the self-update that lands inside the route's pre-deploy await window and deploys anyway", async () => {
    const realSafeAppDir = apps.safeAppDir;
    const deployStreaming = vi.spyOn(apps, "deployAppStreaming").mockImplementation(async () => {
      // Stands in for engine.deploy(), which acquires its own shared lock.
      const release = acquireOperationLock("deploy", "/apps/demo");
      release();
      return OK_RESULT as never;
    });

    const acquireOutcome: { refusedWith?: unknown } = {};
    let selfUpdateRes: { status: number; body: Record<string, unknown> } | undefined;

    vi.spyOn(apps, "safeAppDir").mockImplementation(async (name) => {
      const dir = await realSafeAppDir(name);
      // The route now holds the shared lock and awaits here: attempt a
      // self-update exactly where a concurrent one would land. First the
      // real POST /api/self-update, then the raw exclusive acquire. On the
      // fixed route both are refused; on the old check-only route the POST
      // succeeds and its held lock then collides with the engine's own
      // acquire, so the stream ends with an `error` event instead of `done`.
      const res = await request("/self-update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      selfUpdateRes = { status: res.status, body: (await res.json()) as Record<string, unknown> };
      try {
        testReleases.push(acquireOperationLock("self-update", RELAY_IMAGE));
      } catch (err) {
        acquireOutcome.refusedWith = err;
      }
      return dir;
    });

    const res = await streamDeploy();

    // Production outcome: the self-update is refused, the deploy proceeds.
    expect(acquireOutcome.refusedWith).toBeInstanceOf(apps.DeployConflictError);
    const conflict = acquireOutcome.refusedWith as apps.DeployConflictError;
    expect(conflict.activeOperation.kind).toBe("deploy");
    // The route locks with the app NAME (deploy() itself locks with the app
    // directory), so that is what the refused self-update reports.
    expect(conflict.activeOperation.target).toBe("demo");
    expect(selfUpdateRes?.status).toBe(409);
    expect(selfUpdateRes?.body.kind).toBe("relay_busy");
    // The stream opened normally, the deploy ran, was recorded, and the
    // lock is out once the stream ended.
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("event: done");
    expect(text).not.toContain("event: error");
    expect(deployStreaming).toHaveBeenCalled();
    expect(mockRecordDeploy).toHaveBeenCalledWith("demo", OK_RESULT, "api");
    expect(isOperationLocked()).toBe(false);
  });

  it("releases the lock when the stream ends normally", async () => {
    vi.spyOn(apps, "deployAppStreaming").mockResolvedValue(OK_RESULT as never);

    const res = await streamDeploy();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("event: done");
    expect(mockRecordDeploy).toHaveBeenCalledWith("demo", OK_RESULT, "api");

    expect(isOperationLocked()).toBe(false);
  });

  it("releases the lock when deployAppStreaming throws inside the stream (SSE error event)", async () => {
    vi.spyOn(apps, "deployAppStreaming").mockRejectedValue(new Error("compose build failed"));

    const res = await streamDeploy();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("event: error");
    expect(mockRecordDeploy).not.toHaveBeenCalled();

    // The SSE `error` path ran through the stream's finally: no leak.
    expect(isOperationLocked()).toBe(false);
  });

  it("releases the lock when the history write is lost inside the stream, sending done with a historyWarning", async () => {
    vi.spyOn(apps, "deployAppStreaming").mockResolvedValue(OK_RESULT as never);
    mockRecordDeploy.mockResolvedValueOnce({
      record: { id: "d-1" },
      historyWarning: "history entry for demo was not saved (ENOSPC)",
    } as never);

    const res = await streamDeploy();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("event: done");
    expect(text).toContain("historyWarning");
    expect(text).not.toContain("event: error");
    expect(mockRecordDeploy).toHaveBeenCalledTimes(1);

    // The stream ended through the same finally: no leaked lock, and an
    // exclusive acquire succeeds immediately.
    expect(isOperationLocked()).toBe(false);
    testReleases.push(acquireOperationLock("self-update", RELAY_IMAGE));
    expect(isOperationLocked()).toBe(true);
  });

  it("releases the lock on the 404 config-error path and never opens the stream", async () => {
    mockLoadRelayConfig.mockRejectedValueOnce(new RelayConfigError("No .relay.yml found"));
    const deployStreaming = vi.spyOn(apps, "deployAppStreaming").mockResolvedValue(OK_RESULT as never);

    const res = await streamDeploy("ghost");

    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).not.toContain("text/event-stream");
    expect(deployStreaming).not.toHaveBeenCalled();
    expect(isOperationLocked()).toBe(false);
  });

  it("a shared lock held by another deploy does not block this stream deploy (shared locks stack)", async () => {
    const heldElsewhere = acquireOperationLock("deploy", "other-app");
    const deployStreaming = vi.spyOn(apps, "deployAppStreaming").mockResolvedValue(OK_RESULT as never);

    const res = await streamDeploy();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(deployStreaming).toHaveBeenCalled();
    await res.text();

    heldElsewhere();
    expect(isOperationLocked()).toBe(false);
  });

  it("keeps the lock held after a client cancel until the deploy finishes", async () => {
    let finishDeploy!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishDeploy = resolve;
    });
    vi.spyOn(apps, "deployAppStreaming").mockImplementation(async (_name, _opts, onStep) => {
      await gate;
      // A step event landing after the cancel must be dropped, not thrown
      // into the closed controller (that would abort start() before the
      // history record below is written).
      onStep?.({ name: "git pull", status: "success", output: "", durationMs: 1 } as never);
      return OK_RESULT;
    });

    const res = await streamDeploy();
    // The route holds the lock while the deploy runs.
    expect(isOperationLocked()).toBe(true);

    await res.body!.cancel();
    // A hung-up client is NOT an exit: the deploy is still running, so the
    // lock stays held and a self-update is still refused.
    expect(isOperationLocked()).toBe(true);

    finishDeploy();
    // The late step/done callbacks must not throw into the cancelled
    // controller; the history record for the deploy that did run is still
    // written, and the stream's finally then releases the lock.
    await vi.waitFor(() => expect(mockRecordDeploy).toHaveBeenCalledWith("demo", OK_RESULT, "api"));
    await vi.waitFor(() => expect(isOperationLocked()).toBe(false));
  });
});

// ── One deploy or rollback of an app at a time ──────────────────────────────
// Real routes, MCP server, services and engine over a real APPS_DIR; exec,
// pre-flight, the committed config and history are mocked.

const mockRunExec = vi.mocked(runExec);
const mockRunShell = vi.mocked(runShell);
const mockPreflight = vi.mocked(runPreflightChecks);
const HEAD = "abc123".padEnd(40, "0");
const APP_CONFIG = {
  name: "demo",
  health: "/health",
  compose_file: "docker-compose.yml",
  pre_update: [],
  post_update: [],
  rollback: false,
};
const PASSED = { passed: true, checks: [] };

type Entry = "plain deploy" | "stream deploy" | "rollback" | "MCP deploy" | "MCP rollback";

interface Answer {
  /** The HTTP status, or "ok" / "error" for an MCP tool call. */
  outcome: number | "ok" | "error";
  text: string;
  error?: string;
  phase?: string;
}

/** One operation through its production entry. */
async function operate(entry: Entry, name: string, body: Record<string, unknown> = {}): Promise<Answer> {
  if (entry.startsWith("MCP")) {
    const server = createMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const tool = entry === "MCP deploy" ? "relay_deploy" : "relay_rollback";
      const result = (await client.callTool({ name: tool, arguments: { app: name, ...body } })) as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      const text = result.content[0]!.text;
      return { outcome: result.isError ? "error" : "ok", text, error: (JSON.parse(text) as Answer).error };
    } finally {
      await client.close();
    }
  }
  const path = entry === "rollback" ? "rollback" : entry === "plain deploy" ? "deploy" : "deploy?stream=true";
  const res = await request(`/apps/${name}/${path}`, { method: "POST", body: JSON.stringify(body) });
  const text = await res.text();
  const json = res.headers.get("content-type")?.includes("application/json") ? (JSON.parse(text) as Answer) : undefined;
  return { outcome: res.status, text, error: json?.error, phase: json?.phase };
}

/** Holds one call of a mock open: `reached` resolves when it arrives. */
function gate() {
  let open!: () => void;
  let arrive!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  const hold = () => {
    arrive();
    return opened;
  };
  return { open, reached, hold };
}

describe("one deploy or rollback per app at a time", () => {
  let appsDir: string;
  let originalAppsDir: string;
  let buildGate: ReturnType<typeof gate> | undefined;
  let buildExits: number[];

  function holdConfigLoad() {
    const held = gate();
    mockLoadRelayConfig.mockImplementationOnce(async () => {
      await held.hold();
      return APP_CONFIG as never;
    });
    return held;
  }

  function holdBuild() {
    buildGate = gate();
    return buildGate;
  }

  beforeEach(async () => {
    resetOperationLockForTests();
    originalAppsDir = env.APPS_DIR;
    appsDir = await mkdtemp(join(tmpdir(), "agent-relay-one-op-"));
    await mkdir(join(appsDir, "demo"));
    await mkdir(join(appsDir, "other"));
    await symlink(join(appsDir, "demo"), join(appsDir, "alias"));
    (env as { APPS_DIR: string }).APPS_DIR = appsDir;

    buildGate = undefined;
    buildExits = [];
    mockRunExec.mockReset().mockImplementation(async (command, args) => {
      if (command === "git" && args.includes("rev-parse")) return { stdout: `${HEAD}\n`, stderr: "", exitCode: 0 };
      if (command === "git" && args[0] === "ls-remote") {
        const ref = args.at(-1)!;
        return { stdout: ref.endsWith("/gone") ? "" : `${HEAD}\t${ref}\n`, stderr: "", exitCode: 0 };
      }
      if (command === "docker" && args.includes("build")) {
        const held = buildGate;
        buildGate = undefined;
        await held?.hold();
        return { stdout: "", stderr: "", exitCode: buildExits.shift() ?? 0 };
      }
      return { stdout: "ok", stderr: "", exitCode: 0 };
    });
    mockRunShell.mockReset().mockResolvedValue({ stdout: "ok", stderr: "", exitCode: 0 });
    mockLoadRelayConfig.mockReset().mockResolvedValue(APP_CONFIG as never);
    mockPreflight.mockReset().mockResolvedValue(PASSED);
    mockRecordDeploy.mockReset().mockResolvedValue({ record: { id: "d-1" } } as never);
  });

  afterEach(async () => {
    resetOperationLockForTests();
    (env as { APPS_DIR: string }).APPS_DIR = originalAppsDir;
    await rm(appsDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  const kindOf = (entry: Entry) => (entry.endsWith("rollback") ? "rollback" : "deploy");
  const ran = (entry: Entry) => (entry.startsWith("MCP") ? "ok" : 200);

  const holders = ["plain deploy", "stream deploy", "rollback"] as const;
  const challengers = ["plain deploy", "stream deploy", "rollback", "MCP deploy", "MCP rollback"] as const;

  interface Overlap {
    holder: Entry;
    challenger: Entry;
    /** Where the holder is when the second request arrives. */
    at: "the config load" | "compose build";
    names: readonly [string, string];
  }

  const refused: Overlap[] = [
    ...holders.flatMap((holder) =>
      challengers.map((challenger) => ({ holder, challenger, at: "the config load" as const, names: ["demo", "demo"] as const })),
    ),
    ...holders.map((holder) => ({ holder, challenger: "plain deploy" as const, at: "compose build" as const, names: ["demo", "demo"] as const })),
    // Two names for one directory are one app.
    { holder: "plain deploy", challenger: "stream deploy", at: "the config load", names: ["alias", "demo"] },
    { holder: "stream deploy", challenger: "rollback", at: "the config load", names: ["alias", "demo"] },
    { holder: "rollback", challenger: "plain deploy", at: "the config load", names: ["alias", "demo"] },
  ];

  it.each(refused)(
    "refuses a $challenger of $names.1 while a $holder of $names.0 is at $at",
    async ({ holder, challenger, at, names }) => {
      const held = at === "compose build" ? holdBuild() : holdConfigLoad();
      const first = operate(holder, names[0]);
      await held.reached;
      const touched = () => [
        mockRunExec.mock.calls.length,
        mockRunShell.mock.calls.length,
        mockLoadRelayConfig.mock.calls.length,
        mockPreflight.mock.calls.length,
        mockRecordDeploy.mock.calls.length,
      ];
      const before = touched();

      const second = await operate(challenger, names[1]);

      expect(second.outcome).toBe(challenger.startsWith("MCP") ? "error" : 409);
      // The message names the app, never its directory.
      expect(second.error).toMatch(
        new RegExp(`^Cannot start ${kindOf(challenger)}: ${kindOf(holder)} of demo is already in progress since [0-9T:.-]+Z$`),
      );
      if (challenger === "rollback") expect(second.phase).toBe("before_reset");
      // Nothing of the app was read or changed, and no history row was written.
      expect(touched()).toEqual(before);

      held.open();
      expect((await first).outcome).toBe(200);
      expect(isOperationLocked()).toBe(false);
    },
  );

  it.each(challengers)("lets a %s of another app run while demo is being deployed", async (challenger) => {
    const held = holdBuild();
    const first = operate("plain deploy", "demo");
    await held.reached;

    const second = await operate(challenger, "other");

    expect(second.outcome).toBe(ran(challenger));
    expect(second.error).toBeUndefined();
    held.open();
    expect((await first).outcome).toBe(200);
  });

  it("reads and writes the app's env while the app is being deployed", async () => {
    const held = holdBuild();
    const first = operate("plain deploy", "demo");
    await held.reached;

    const put = await request("/apps/demo/env", { method: "PUT", body: JSON.stringify({ entries: [{ key: "A", value: "1" }] }) });
    const get = await request("/apps/demo/env");

    expect(put.status).toBe(200);
    expect(await get.json()).toEqual({ entries: [{ key: "A", value: "1" }] });
    held.open();
    await first;
  });

  const configError = () => mockLoadRelayConfig.mockRejectedValueOnce(new RelayConfigError("No .relay.yml found"));
  const blocked = () => mockPreflight.mockResolvedValueOnce({ passed: false, checks: [] });
  const buildFails = () => void buildExits.push(1);
  const autoRollback = () => {
    mockLoadRelayConfig.mockResolvedValue({ ...APP_CONFIG, rollback: true } as never);
    buildFails();
  };

  const ends: Array<{ entry: Entry; end: string; arrange?: () => unknown; body?: Record<string, unknown>; shows: RegExp }> = [
    ...(["plain deploy", "stream deploy"] as const).flatMap((entry) => [
      { entry, end: "success", shows: /"success":true/ },
      { entry, end: "a failed deploy", arrange: buildFails, shows: /"success":false/ },
      { entry, end: "an auto-rollback", arrange: autoRollback, shows: /"name":"rollback:/ },
      { entry, end: "a blocked pre-flight", arrange: blocked, shows: /"blocked":true|event: blocked/ },
      { entry, end: "a config error", arrange: configError, shows: /No \.relay\.yml found/ },
      { entry, end: "an unknown branch", body: { branch: "gone" }, shows: /No branch 'gone'/ },
    ]),
    { entry: "rollback", end: "success", shows: /"success":true/ },
    { entry: "rollback", end: "a blocked pre-flight", arrange: blocked, shows: /"blocked":true/ },
    { entry: "rollback", end: "a config error after the reset", arrange: configError, shows: /No \.relay\.yml found/ },
    { entry: "rollback", end: "a failed rebuild", arrange: buildFails, shows: /Rebuild failed/ },
  ];

  it.each(ends)("frees the app after a $entry that ends in $end", async ({ entry, arrange, body, shows }) => {
    arrange?.();

    const first = await operate(entry, "demo", body);
    expect(first.text).toMatch(shows);

    mockLoadRelayConfig.mockResolvedValue(APP_CONFIG as never);
    expect(isOperationLocked()).toBe(false);
    const next = await operate("plain deploy", "demo");
    expect(next.outcome).toBe(200);
    expect(next.text).toContain('"success":true');
  });

  it("keeps the app claimed after a client leaves the stream, until the deploy has settled", async () => {
    const held = holdBuild();
    const res = await request("/apps/demo/deploy?stream=true", { method: "POST", body: "{}" });
    await held.reached;
    await res.body!.cancel();

    expect((await operate("plain deploy", "demo")).outcome).toBe(409);

    held.open();
    await vi.waitFor(() => expect(isOperationLocked()).toBe(false));
    expect((await operate("plain deploy", "demo")).outcome).toBe(200);
  });
});
