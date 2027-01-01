/**
 * Adapter-level tests (task 0d998791): the server from createRelayServer() is
 * bound to an ephemeral loopback port, so the node:http routing, the
 * @hono/node-server request listener and its SSE streaming are covered. Every
 * other suite calls api.fetch() directly and would not notice an adapter
 * regression.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { request, type Server } from "node:http";

vi.mock("./config/relay.js", async () => {
  const actual = await vi.importActual<typeof import("./config/relay.js")>("./config/relay.js");
  return {
    ...actual,
    loadRelayConfig: vi.fn().mockResolvedValue({ compose_file: "docker-compose.yml" } as never),
    // The stream deploy route's pre-check reads the committed config at HEAD.
    loadHeadRelayConfig: vi.fn().mockResolvedValue({ compose_file: "docker-compose.yml" } as never),
  };
});

vi.mock("./services/apps.js", async () => {
  const actual = await vi.importActual<typeof import("./services/apps.js")>("./services/apps.js");
  return {
    ...actual,
    safeAppDir: vi.fn().mockResolvedValue("/nonexistent/demo"),
    deployAppStreaming: vi.fn(),
  };
});

// Imported after vi.mock so the routes receive the mocked services.
import { deployAppStreaming } from "./services/apps.js";
import { env } from "./config/env.js";
import { RELAY_VERSION } from "./config/version.js";
import { createApp, createRelayServer } from "./server.js";
import { createMetricsServer } from "./metrics-server.js";
import { getHistory } from "./services/history.js";

const AUTH = `Bearer ${env.AUTH_TOKEN}`;

let server: Server | undefined;
const cleanups: Array<() => void> = [];

async function listen(create: () => Server = createRelayServer): Promise<string> {
  server = create();
  const s = server;
  await new Promise<void>((resolve, reject) => {
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = s.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  while (cleanups.length > 0) cleanups.pop()?.();
  const s = server;
  server = undefined;
  if (s) {
    // Drop keep-alive and still-open response sockets so close() cannot hang.
    s.closeAllConnections();
    await new Promise<void>((resolve, reject) => s.close((err) => (err ? reject(err) : resolve())));
  }
  vi.mocked(deployAppStreaming).mockReset();
});

function withDeadline<T>(p: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`timed out waiting for ${what}: response is not streamed incrementally`)),
      3_000,
    );
  });
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
}

/** Reads from the stream until one complete SSE frame (terminated by a blank line) is buffered. */
async function readFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  state: { buf: string },
): Promise<{ event: string; data: unknown } | null> {
  const decoder = new TextDecoder();
  while (state.buf.indexOf("\n\n") < 0) {
    const { value, done } = await reader.read();
    if (done) return null;
    state.buf += decoder.decode(value, { stream: true });
  }
  const end = state.buf.indexOf("\n\n");
  const frame = state.buf.slice(0, end);
  state.buf = state.buf.slice(end + 2);
  let event = "message";
  let data = "";
  for (const line of frame.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data += line.slice(5).trim();
  }
  return { event, data: JSON.parse(data) };
}

describe("relay server over a real socket: routing", () => {
  it("GET /health answers the exact key set {status} when RELAY_REVISION is absent", async () => {
    const prev = process.env.RELAY_REVISION;
    delete process.env.RELAY_REVISION;
    try {
      const url = await listen();
      const res = await fetch(`${url}/health`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/application\/json/);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["status"]);
      expect(body).toEqual({ status: "ok" });
    } finally {
      if (prev === undefined) delete process.env.RELAY_REVISION;
      else process.env.RELAY_REVISION = prev;
    }
  });

  it("GET /health answers no build identity when RELAY_REVISION is set", async () => {
    const prev = process.env.RELAY_REVISION;
    process.env.RELAY_REVISION = "89b3f8b920be3ae58617395fddb4d73fe5138f72";
    try {
      const url = await listen();
      const res = await fetch(`${url}/health`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["status"]);
      expect(body).toEqual({ status: "ok" });
    } finally {
      if (prev === undefined) delete process.env.RELAY_REVISION;
      else process.env.RELAY_REVISION = prev;
    }
  });

  it("GET /health answers no build identity when RELAY_REVISION is empty or whitespace", async () => {
    const prev = process.env.RELAY_REVISION;
    process.env.RELAY_REVISION = "   ";
    try {
      const url = await listen();
      const res = await fetch(`${url}/health`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["status"]);
      expect(body).toEqual({ status: "ok" });
    } finally {
      if (prev === undefined) delete process.env.RELAY_REVISION;
      else process.env.RELAY_REVISION = prev;
    }
  });

  it("GET /api/health rejects a request without a token with 401 JSON", async () => {
    const url = await listen();
    const res = await fetch(`${url}/api/health`);
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("GET /api/health with the bearer reports the running commit SHA when RELAY_REVISION is set", async () => {
    const prev = process.env.RELAY_REVISION;
    process.env.RELAY_REVISION = "89b3f8b920be3ae58617395fddb4d73fe5138f72";
    try {
      const url = await listen();
      const res = await fetch(`${url}/api/health`, { headers: { Authorization: AUTH } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["platform", "revision", "role", "status", "uptime", "version"]);
      expect(body.role).toBe("full");
      expect(body.platform).toBe(process.platform);
      expect(body.status).toBe("ok");
      expect(body.version).toBe(RELAY_VERSION);
      expect(body.revision).toBe("89b3f8b920be3ae58617395fddb4d73fe5138f72");
      expect(typeof body.uptime).toBe("number");
    } finally {
      if (prev === undefined) delete process.env.RELAY_REVISION;
      else process.env.RELAY_REVISION = prev;
    }
  });

  it("GET /api/health with the bearer reports revision \"unknown\" when RELAY_REVISION is absent", async () => {
    const prev = process.env.RELAY_REVISION;
    delete process.env.RELAY_REVISION;
    try {
      const url = await listen();
      const res = await fetch(`${url}/api/health`, { headers: { Authorization: AUTH } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["platform", "revision", "role", "status", "uptime", "version"]);
      expect(body.revision).toBe("unknown");
    } finally {
      if (prev === undefined) delete process.env.RELAY_REVISION;
      else process.env.RELAY_REVISION = prev;
    }
  });

  it("/api rejects a request without a token with 401 JSON", async () => {
    const url = await listen();
    const res = await fetch(`${url}/api/apps`);
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("/mcp is routed past Hono and rejects a missing token with the server's own 401", async () => {
    const url = await listen();
    const res = await fetch(`${url}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("/mcp with a valid token answers an MCP initialize round trip over the socket", async () => {
    const url = await listen();
    const res = await withDeadline(
      fetch(`${url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: AUTH,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "server-test", version: "0.0.0" },
          },
        }),
      }),
      "mcp response headers",
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);

    const reader = res.body!.getReader();
    const frame = await withDeadline(readFrame(reader, { buf: "" }), "mcp initialize frame");
    await reader.cancel();
    expect(frame?.event).toBe("message");
    const msg = frame?.data as {
      jsonrpc: string;
      id: number;
      result?: { protocolVersion: string; serverInfo: { name: string; version: string } };
      error?: unknown;
    };
    expect(msg.jsonrpc).toBe("2.0");
    expect(msg.id).toBe(1);
    expect(msg.error).toBeUndefined();
    expect(msg.result?.serverInfo).toEqual({ name: "agent-relay", version: RELAY_VERSION });
    expect(typeof msg.result?.protocolVersion).toBe("string");
  });
});

describe("relay server over a real socket: SSE streaming", () => {
  it("delivers each deploy step to the client before the deploy finishes", async () => {
    // Deterministic handshake, no millisecond thresholds: the mocked deploy
    // reports one step, then withholds the next (and its result) until the
    // client confirms it read the previous frame. A buffered response can
    // never get past the first gate, so the client hits the deadline.
    let deployEnded = false;
    let ackFirst!: () => void;
    let ackSecond!: () => void;
    const firstRead = new Promise<void>((r) => (ackFirst = r));
    const secondRead = new Promise<void>((r) => (ackSecond = r));
    cleanups.push(ackFirst, ackSecond);

    vi.mocked(deployAppStreaming).mockImplementation(async (_name, _opts, onStep) => {
      onStep?.({ name: "git-pull", status: "success", output: "one", durationMs: 1 });
      await firstRead;
      onStep?.({ name: "build", status: "success", output: "two", durationMs: 1 });
      await secondRead;
      deployEnded = true;
      // A blocked result ends the stream without writing deploy history.
      return { blocked: true, preflight: { ok: false } } as never;
    });

    const url = await listen();
    const res = await withDeadline(
      fetch(`${url}/api/apps/demo/deploy?stream=true`, {
        method: "POST",
        headers: { Authorization: AUTH, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
      "response headers",
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);

    const reader = res.body!.getReader();
    const state = { buf: "" };

    const first = await withDeadline(readFrame(reader, state), "first frame");
    expect(first).toEqual({
      event: "step",
      data: { name: "git-pull", status: "success", output: "one", durationMs: 1 },
    });
    expect(deployEnded).toBe(false);
    ackFirst();

    const second = await withDeadline(readFrame(reader, state), "second frame");
    expect(second?.event).toBe("step");
    expect((second?.data as { output: string }).output).toBe("two");
    expect(deployEnded).toBe(false);
    ackSecond();

    const last = await withDeadline(readFrame(reader, state), "last frame");
    expect(last).toEqual({ event: "blocked", data: { ok: false } });
    expect(deployEnded).toBe(true);
    const end = await withDeadline(readFrame(reader, state), "stream end");
    expect(end).toBeNull();
  });
});

/** One request with the target sent as written: fetch() would resolve dot segments and re-encode. */
function send(url: string, method: string, path: string, authorization?: string) {
  const headers = authorization ? { Authorization: authorization } : {};
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(url, { method, path, headers }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("metrics role over a real socket", () => {
  it("answers /health without a token, and /api/health and /api/system with it", async () => {
    const url = await listen(createMetricsServer);
    expect(await send(url, "GET", "/health?probe=1")).toEqual({ status: 200, body: '{"status":"ok"}' });

    const health = await send(url, "GET", "/api/health", AUTH);
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({
      status: "ok",
      version: RELAY_VERSION,
      revision: expect.any(String),
      uptime: expect.any(Number),
      role: "metrics",
      platform: process.platform,
    });

    const system = await send(url, "GET", "/api/system?x=1", AUTH);
    expect(system.status).toBe(200);
    expect(Object.keys(JSON.parse(system.body)).sort()).toEqual(["cpu", "disk", "memory", "uptime"]);
  });

  // Method, target and the status without the token: 401 under /api and /mcp.
  // With the token each of these is 404.
  it.each<[string, string, 401 | 404]>([
    ["GET", "/api", 401],
    ["GET", "/api/", 401],
    ["GET", "/api/apps", 401],
    ["GET", "/api/apps/demo", 401],
    ["POST", "/api/apps/demo/deploy", 401],
    ["POST", "/api/apps/demo/deploy?stream=true", 401],
    ["POST", "/api/apps/demo/rollback", 401],
    ["GET", "/api/apps/demo/env", 401],
    ["PUT", "/api/apps/demo/env", 401],
    ["GET", "/api/apps/demo/logs", 401],
    ["GET", "/api/apps/demo/preflight", 401],
    ["GET", "/api/deploys", 401],
    ["GET", "/api/self-update", 401],
    ["POST", "/api/self-update", 401],
    ["POST", "/api/health", 401],
    ["POST", "/api/system", 401],
    ["PUT", "/api/system", 401],
    ["PATCH", "/api/system", 401],
    ["DELETE", "/api/system", 401],
    ["OPTIONS", "/api/system", 401],
    ["HEAD", "/api/system", 401],
    ["GET", "/api/system/", 401],
    ["GET", "/api//system", 401],
    ["GET", "/api/./system", 401],
    ["GET", "/api/apps/../system", 401],
    ["GET", "/api/%73ystem", 401],
    ["GET", "/api/system%2F", 401],
    ["GET", "/api/apps%2Fdemo", 401],
    ["GET", "/mcp", 401],
    ["POST", "/mcp", 401],
    ["DELETE", "/mcp", 401],
    ["POST", "/mcp/", 401],
    ["GET", "/", 404],
    ["POST", "/health", 404],
    ["HEAD", "/health", 404],
    ["GET", "/health/", 404],
    ["GET", "//health", 404],
    ["GET", "/%68ealth", 404],
    ["GET", "//api/system", 404],
    ["GET", "/api%2Fsystem", 404],
    ["GET", "/%61pi/system", 404],
    ["GET", "/API/system", 404],
    ["GET", "/apix", 404],
    ["GET", "/mcpx", 404],
  ])("does not serve %s %s (%i without the token)", async (method, path, anonymous) => {
    const url = await listen(createMetricsServer);
    expect((await send(url, method, path)).status).toBe(anonymous);
    expect((await send(url, method, path, `Bearer ${"x".repeat(env.AUTH_TOKEN.length)}`)).status).toBe(anonymous);
    expect((await send(url, method, path, AUTH)).status).toBe(404);
  });

  it("answers 401 to a caller without the token on the two routes it serves under /api", async () => {
    const url = await listen(createMetricsServer);
    for (const path of ["/api/health", "/api/system"]) {
      expect(await send(url, "GET", path)).toEqual({ status: 401, body: '{"error":"unauthorized"}' });
      expect((await send(url, "GET", path, `Bearer ${env.AUTH_TOKEN}x`)).status).toBe(401);
    }
  });
});

describe("createApp: start-up reconcile of an interrupted deploy", () => {
  const originalAppsDir = env.APPS_DIR;
  let appsDir: string;

  beforeEach(async () => {
    appsDir = await mkdtemp(join(tmpdir(), "agent-relay-server-"));
    (env as { APPS_DIR: string }).APPS_DIR = appsDir;
  });

  afterEach(async () => {
    (env as { APPS_DIR: string }).APPS_DIR = originalAppsDir;
    await rm(appsDir, { recursive: true, force: true });
  });

  it("records the deploy a marker in APPS_DIR stands for as interrupted and removes the marker", async () => {
    const startedAt = new Date(Date.now() - 30_000).toISOString();
    await writeFile(
      join(appsDir, ".relay-deploy-booted.7c1f.json"),
      JSON.stringify({ app: "booted", commitBefore: "abc123", startedAt, phase: "pre_update" }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      createApp();
      await vi.waitFor(async () => {
        expect(await getHistory("booted")).toEqual([
          expect.objectContaining({ status: "interrupted", commitBefore: "abc123", triggeredBy: "startup-reconcile" }),
        ]);
      });
      // The entry shows up before the reconcile is done: the marker goes and the warning comes last.
      await vi.waitFor(async () => {
        expect((await readdir(appsDir)).filter((n) => n.startsWith(".relay-deploy-"))).toEqual([]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("deploy of booted started at"));
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("records an interrupted rollback marker as a rollback and names the rollback in the log", async () => {
    const id = "b0000000-0000-4000-8000-000000000000";
    const startedAt = new Date(Date.now() - 30_000).toISOString();
    await writeFile(
      join(appsDir, `.relay-deploy-booted-rb.${id}.json`),
      JSON.stringify({ app: "booted-rb", commitBefore: "c0ffee", startedAt, phase: "pre_update", kind: "rollback", id }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      createApp();
      await vi.waitFor(async () => {
        expect(await getHistory("booted-rb")).toEqual([
          expect.objectContaining({
            status: "interrupted",
            commitBefore: "c0ffee",
            triggeredBy: "startup-reconcile",
            kind: "rollback",
            markerId: id,
          }),
        ]);
        expect((await readdir(appsDir)).filter((n) => n.startsWith(".relay-deploy-"))).toEqual([]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("rollback of booted-rb started at"));
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("logs, and still builds the app, when the reconcile itself fails", async () => {
    // APPS_DIR names a regular file, so listing it fails with ENOTDIR.
    const notADir = join(appsDir, "a-file");
    await writeFile(notADir, "x");
    (env as { APPS_DIR: string }).APPS_DIR = notADir;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = createApp();
      await vi.waitFor(() => {
        expect(error).toHaveBeenCalledWith(expect.stringContaining("deploy reconcile at startup failed"));
      });
      expect((await app.request("/health")).status).toBe(200);
    } finally {
      error.mockRestore();
    }
  });
});
