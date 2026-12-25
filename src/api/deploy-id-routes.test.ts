/**
 * Caller-supplied deploy id (X-Deploy-Id header / `deployId` body field) on the
 * deploy and rollback endpoints. These tests use the REAL history service on a
 * temp APPS_DIR so they pin what is persisted and what GET /api/apps/:name
 * returns in `recentDeploys`, not just what the route passes along.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";

vi.mock("../config/relay.js", async () => {
  const actual = await vi.importActual<typeof import("../config/relay.js")>("../config/relay.js");
  return {
    ...actual,
    loadRelayConfig: vi.fn().mockResolvedValue({ compose_file: "docker-compose.yml" } as never),
    // The stream deploy route's pre-check reads the committed config at HEAD.
    loadHeadRelayConfig: vi.fn().mockResolvedValue({ compose_file: "docker-compose.yml" } as never),
  };
});

const originalAppsDir = process.env.APPS_DIR;
let tmpDir: string;

type Api = typeof import("./routes.js").api;
type Apps = typeof import("../services/apps.js");
let api: Api;
let apps: Apps;
let authHeader: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(resolve(tmpdir(), "agent-relay-deployid-"));
  process.env.APPS_DIR = tmpDir;
  vi.resetModules();
  ({ api } = await import("./routes.js"));
  apps = await import("../services/apps.js");
  const { env } = await import("../config/env.js");
  authHeader = `Bearer ${env.AUTH_TOKEN}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.env.APPS_DIR = originalAppsDir;
  await rm(tmpDir, { recursive: true, force: true });
});

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return api.fetch(
    new Request(`http://test${path}`, {
      method: "POST",
      headers: { Authorization: authHeader, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

async function storedHistory(): Promise<Array<Record<string, unknown>>> {
  return JSON.parse(await readFile(join(tmpDir, ".relay-history.json"), "utf-8"));
}

const okResult = { success: true, commitBefore: "aaa", commitAfter: "bbb", durationMs: 5, steps: [] };

function mockDeploy() {
  const deploy = vi.spyOn(apps, "deployApp").mockResolvedValue(okResult as never);
  const streaming = vi.spyOn(apps, "deployAppStreaming").mockResolvedValue(okResult as never);
  vi.spyOn(apps, "safeAppDir").mockResolvedValue(tmpDir);
  const rollback = vi.spyOn(apps, "rollbackApp").mockResolvedValue({
    success: true,
    commitBefore: "bbb",
    commitAfter: "aaa",
  } as never);
  return { deploy, streaming, rollback };
}

describe("plain deploy with a deploy id", () => {
  it("stores a header id in the record and returns it in recentDeploys", async () => {
    mockDeploy();
    const res = await post("/apps/demo/deploy", {}, { "X-Deploy-Id": "panel-123:abc" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { deploy: { deployId?: string } };
    expect(body.deploy.deployId).toBe("panel-123:abc");
    expect((await storedHistory())[0]!.deployId).toBe("panel-123:abc");

    vi.spyOn(apps, "getAppDetail").mockResolvedValue({ name: "demo" } as never);
    const detail = await api.fetch(
      new Request("http://test/apps/demo", { headers: { Authorization: authHeader } }),
    );
    const detailBody = (await detail.json()) as { app: { recentDeploys: Array<{ deployId?: string }> } };
    expect(detailBody.app.recentDeploys[0]!.deployId).toBe("panel-123:abc");
  });

  it("accepts the id in the body and accepts a matching header and body id", async () => {
    mockDeploy();
    const a = await post("/apps/demo/deploy", { deployId: "body-id_1" });
    expect(((await a.json()) as { deploy: { deployId: string } }).deploy.deployId).toBe("body-id_1");
    const b = await post("/apps/demo/deploy", { deployId: "same.id" }, { "X-Deploy-Id": "same.id" });
    expect(((await b.json()) as { deploy: { deployId: string } }).deploy.deployId).toBe("same.id");
  });

  it("keeps records without the field when no id is sent", async () => {
    mockDeploy();
    const res = await post("/apps/demo/deploy", {});
    const body = (await res.json()) as { deploy: Record<string, unknown> };
    expect("deployId" in body.deploy).toBe(false);
    expect("deployId" in (await storedHistory())[0]!).toBe(false);
  });

  it.each([
    ["too long", "a".repeat(129)],
    ["bad charset", "bad id!"],
    ["empty", ""],
  ])("rejects an invalid header id (%s) with 400 and deploys nothing", async (_label, id) => {
    const { deploy } = mockDeploy();
    const res = await post("/apps/demo/deploy", {}, { "X-Deploy-Id": id });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/X-Deploy-Id/);
    expect(deploy).not.toHaveBeenCalled();
  });

  it("accepts a 128-char id (boundary)", async () => {
    mockDeploy();
    const res = await post("/apps/demo/deploy", {}, { "X-Deploy-Id": "a".repeat(128) });
    expect(res.status).toBe(200);
  });

  it("rejects a non-string or invalid body id with 400", async () => {
    const { deploy } = mockDeploy();
    for (const bad of [123, { x: 1 }, "has space"]) {
      const res = await post("/apps/demo/deploy", { deployId: bad });
      expect(res.status).toBe(400);
    }
    expect(deploy).not.toHaveBeenCalled();
  });

  it("rejects differing header and body ids with 400", async () => {
    const { deploy } = mockDeploy();
    const res = await post("/apps/demo/deploy", { deployId: "one" }, { "X-Deploy-Id": "two" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/differ/);
    expect(deploy).not.toHaveBeenCalled();
  });
});

describe("stream deploy with a deploy id", () => {
  it("stores the id when the stream completes", async () => {
    mockDeploy();
    const res = await post("/apps/demo/deploy?stream=true", {}, { "X-Deploy-Id": "stream-1" });
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    await res.text();
    expect((await storedHistory())[0]!.deployId).toBe("stream-1");
  });

  it("stores the body id and leaves records unchanged without an id", async () => {
    mockDeploy();
    await (await post("/apps/demo/deploy?stream=true", { deployId: "stream-body" })).text();
    await (await post("/apps/demo/deploy?stream=true", {})).text();
    const [second, first] = await storedHistory();
    expect(first!.deployId).toBe("stream-body");
    expect("deployId" in second!).toBe(false);
  });

  it("rejects an invalid id with a 400 before opening the stream", async () => {
    const { streaming } = mockDeploy();
    const res = await post("/apps/demo/deploy?stream=true", {}, { "X-Deploy-Id": "bad id" });
    expect(res.status).toBe(400);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(streaming).not.toHaveBeenCalled();
  });
});

describe("rollback with a deploy id", () => {
  it("stores the id in the recorded entry", async () => {
    mockDeploy();
    const res = await post("/apps/demo/rollback", { to_commit: "HEAD~1" }, { "X-Deploy-Id": "rb-1" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { deploy: { deployId: string } }).deploy.deployId).toBe("rb-1");
    expect((await storedHistory())[0]!.deployId).toBe("rb-1");
  });

  it("keeps the record unchanged without an id", async () => {
    mockDeploy();
    const res = await post("/apps/demo/rollback", {});
    const body = (await res.json()) as { deploy: Record<string, unknown> };
    expect("deployId" in body.deploy).toBe(false);
  });

  it("rejects an invalid id with 400 and starts no rollback", async () => {
    const { rollback } = mockDeploy();
    const res = await post("/apps/demo/rollback", { deployId: "no/slash" });
    expect(res.status).toBe(400);
    expect(rollback).not.toHaveBeenCalled();
  });

  it("rejects differing header and body ids with 400", async () => {
    const { rollback } = mockDeploy();
    const res = await post("/apps/demo/rollback", { deployId: "a" }, { "X-Deploy-Id": "b" });
    expect(res.status).toBe(400);
    expect(rollback).not.toHaveBeenCalled();
  });
});

// An APPS_DIR that is a symlink to nothing: the history read finds no file (an
// empty history), and the write cannot create the directory, without mocks and
// also as root. The operation itself still ran to an outcome, so the answer
// must keep that outcome and only add a historyWarning naming the app and ENOENT.
describe("history write failure", () => {
  async function blockHistoryWrites() {
    const dangling = join(tmpDir, "apps");
    await symlink(join(tmpDir, "missing"), dangling);
    // For the loaded modules and for the ones callMcp loads again.
    const { env } = await import("../config/env.js");
    (env as { APPS_DIR: string }).APPS_DIR = dangling;
    process.env.APPS_DIR = dangling;
  }

  function deployOutcome(success: boolean) {
    return {
      success,
      commitBefore: "aaa",
      commitAfter: success ? "bbb" : "aaa",
      durationMs: 5,
      steps: [{ name: "build", status: success ? "success" : "failure", output: "build output", durationMs: 3 }],
    };
  }

  const historyWarning = "history entry for demo was not saved (ENOENT)";
  const deployIdHeader = { "X-Deploy-Id": "lost-1" };

  // The entry the relay still serves after the write was rejected.
  async function servedEntry() {
    vi.spyOn(apps, "getAppDetail").mockResolvedValue({ name: "demo" } as never);
    const res = await api.fetch(
      new Request("http://test/apps/demo", { headers: { Authorization: authHeader } }),
    );
    const body = (await res.json()) as { app: { recentDeploys: Array<Record<string, unknown>> } };
    const entry = body.app.recentDeploys[0]!;
    // The rows below take id and createdAt from this entry, so pin them
    // independently: each row is the first record on a fresh APPS_DIR
    // (beforeEach resets the modules), and createdAt is an ISO timestamp.
    expect(entry.id).toBe("d-1");
    expect(entry.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(new Date(entry.createdAt as string).toISOString()).toBe(entry.createdAt);
    return entry;
  }

  async function callMcp(tool: string, args: Record<string, unknown>, success: boolean) {
    vi.resetModules();
    const { createMcpServer } = await import("../mcp/server.js");
    const freshApps = await import("../services/apps.js");
    if (tool === "relay_deploy") {
      vi.spyOn(freshApps, "deployApp").mockResolvedValue(deployOutcome(success) as never);
    } else {
      vi.spyOn(freshApps, "rollbackApp").mockResolvedValue({
        success: true,
        commitBefore: "bbb",
        commitAfter: "aaa",
      } as never);
    }
    const server = createMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const raw = (await client.callTool({ name: tool, arguments: args })) as {
        content?: Array<{ text: string }>;
        isError?: boolean;
      };
      return { raw, parsed: JSON.parse(raw.content![0]!.text) as Record<string, unknown> };
    } finally {
      await client.close();
    }
  }

  it.each([
    ["plain deploy", "success", true],
    ["plain deploy", "failed", false],
    ["stream deploy", "success", true],
    ["stream deploy", "failed", false],
    ["rollback", "success", true],
    ["relay_deploy", "success", true],
    ["relay_deploy", "failed", false],
    ["relay_rollback", "success", true],
  ] as const)("answers %s (%s) with its outcome and a historyWarning when the history write fails", async (surface, _label, success) => {
    await blockHistoryWrites();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      if (surface === "plain deploy") {
        vi.spyOn(apps, "deployApp").mockResolvedValue(deployOutcome(success) as never);
        const res = await post("/apps/demo/deploy", {}, deployIdHeader);
        expect(res.status).toBe(200);
        const body = (await res.json()) as Record<string, unknown>;
        // id and createdAt are read from the served entry, which servedEntry checks itself.
        const served = await servedEntry();
        expect(body.deploy).toEqual(served);
        expect(body).toEqual({
          deploy: {
            id: served.id,
            app: "demo",
            status: success ? "success" : "failed",
            commitBefore: "aaa",
            commitAfter: success ? "bbb" : "aaa",
            durationMs: 5,
            triggeredBy: "api",
            createdAt: served.createdAt,
            deployId: "lost-1",
          },
          result: deployOutcome(success),
          historyWarning,
        });
      } else if (surface === "stream deploy") {
        vi.spyOn(apps, "deployAppStreaming").mockResolvedValue(deployOutcome(success) as never);
        vi.spyOn(apps, "safeAppDir").mockResolvedValue(tmpDir);
        const res = await post("/apps/demo/deploy?stream=true", {}, deployIdHeader);
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).not.toContain("event: error");
        // Comment lines (the ": ping" heartbeat) are not part of an event; every
        // block that holds anything else counts, whichever line ending frames it.
        const events = text
          .replace(/\r\n?/g, "\n")
          .split("\n\n")
          .map((block) => block.split("\n").filter((line) => !line.startsWith(":")).join("\n"))
          .filter((block) => block !== "");
        expect(events).toHaveLength(1);
        expect(events[0]!.split("\n")[0]).toBe("event: done");
        const data = JSON.parse(events[0]!.split("\n").find((l) => l.startsWith("data:"))!.slice(6)) as Record<string, unknown>;
        expect(data).toEqual({ ...deployOutcome(success), historyWarning });
        // The served entry carries the outcome and the header's deploy id.
        expect(await servedEntry()).toMatchObject({ status: success ? "success" : "failed", deployId: "lost-1" });
      } else if (surface === "rollback") {
        vi.spyOn(apps, "rollbackApp").mockResolvedValue({
          success: true,
          commitBefore: "bbb",
          commitAfter: "aaa",
        } as never);
        const res = await post("/apps/demo/rollback", {}, deployIdHeader);
        expect(res.status).toBe(200);
        const body = (await res.json()) as Record<string, unknown>;
        const served = await servedEntry();
        expect(body.deploy).toEqual(served);
        expect(body).toEqual({
          deploy: {
            id: served.id,
            app: "demo",
            status: "success",
            commitBefore: "bbb",
            commitAfter: "aaa",
            // 0 is the one default-valued leaf: a rollback outcome carries no duration.
            durationMs: 0,
            triggeredBy: "api",
            createdAt: served.createdAt,
            deployId: "lost-1",
          },
          success: true,
          commitBefore: "bbb",
          commitAfter: "aaa",
          historyWarning,
        });
      } else if (surface === "relay_deploy") {
        const { raw, parsed } = await callMcp(surface, { app: "demo" }, success);
        expect(raw.isError).toBeUndefined();
        expect(parsed).toEqual({ ...deployOutcome(success), historyWarning });
      } else {
        const { raw, parsed } = await callMcp(surface, { app: "demo" }, success);
        expect(raw.isError).toBeUndefined();
        expect(parsed).toEqual({
          success: true,
          commitBefore: "bbb",
          commitAfter: "aaa",
          message: "Rolled back to aaa",
          historyWarning,
        });
      }
    } finally {
      warn.mockRestore();
    }
  });
});
