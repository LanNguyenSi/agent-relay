/**
 * HTTP-layer regression test for the non-streaming deploy response shape.
 * The blocked (preflight-failed) branch used to return a bare
 * DeployBlockedResult while the happy path returns { deploy, result };
 * both are now wrapped under `result` for client consistency.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { api } from "./routes.js";
import { env } from "../config/env.js";
import * as apps from "../services/apps.js";

const AUTH = `Bearer ${env.AUTH_TOKEN}`;

function request(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has("Authorization")) headers.set("Authorization", AUTH);
  return api.fetch(new Request(`http://test${path}`, { ...init, headers }));
}

describe("POST /api/apps/:name/deploy — blocked response shape", () => {
  afterEach(() => vi.restoreAllMocks());

  it("wraps a blocked (preflight-failed) deploy under `result`", async () => {
    const blocked = {
      success: false,
      blocked: true,
      preflight: {
        ok: false,
        checks: [{ name: "compose_file_exists", ok: false, critical: true }],
      },
      durationMs: 0,
      commitBefore: "abc123",
      commitAfter: "abc123",
      steps: [],
    };
    vi.spyOn(apps, "deployApp").mockResolvedValue(blocked as never);

    const res = await request("/apps/demo/deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    // Wrapped under `result`, matching the happy path's { deploy, result }.
    expect(body).toEqual({ result: blocked });
    // No longer a bare DeployBlockedResult at the top level.
    expect("blocked" in body).toBe(false);
  });
});

describe("POST /api/apps/:name/deploy — invalid branch", () => {
  afterEach(() => vi.restoreAllMocks());

  for (const [label, query] of [
    ["non-streaming", ""],
    ["streaming", "?stream=true"],
  ] as const) {
    it(`returns 400 before deploying (${label})`, async () => {
      const deploy = vi.spyOn(apps, "deployApp");
      const deployStreaming = vi.spyOn(apps, "deployAppStreaming");

      const res = await request(`/apps/demo/deploy${query}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branch: "main;rm -rf /" }),
      });

      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({ error: "Invalid branch name" });
      expect(deploy).not.toHaveBeenCalled();
      expect(deployStreaming).not.toHaveBeenCalled();
    });

    it(`rejects a non-string branch with 400 (${label})`, async () => {
      const res = await request(`/apps/demo/deploy${query}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branch: 123 }),
      });
      expect(res.status).toBe(400);
    });

    // Leading-dash regression: git would read `--prune` as an option in
    // `git pull origin --prune`. The route must answer 400 before any
    // deploy (and therefore before any exec).
    it(`rejects a leading-dash branch with 400 (${label})`, async () => {
      const deploy = vi.spyOn(apps, "deployApp");
      const deployStreaming = vi.spyOn(apps, "deployAppStreaming");

      const res = await request(`/apps/demo/deploy${query}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branch: "--prune" }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Invalid branch name" });
      expect(deploy).not.toHaveBeenCalled();
      expect(deployStreaming).not.toHaveBeenCalled();
    });
  }

  it("still deploys with a valid branch", async () => {
    const ok = { success: true, steps: [], durationMs: 1, commitBefore: "a", commitAfter: "b" };
    const deploy = vi.spyOn(apps, "deployApp").mockResolvedValue(ok as never);
    const res = await request("/apps/demo/deploy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branch: "feat/x" }),
    });
    expect(res.status).not.toBe(400);
    expect(deploy).toHaveBeenCalledWith("demo", { branch: "feat/x", force: undefined });
  });
});

describe("POST deploy / rollback — non-object body", () => {
  afterEach(() => vi.restoreAllMocks());

  const nonObjectBodies = [
    ["null", "null"],
    ["a number", "42"],
    ["a string", JSON.stringify("main")],
    ["an empty array", JSON.stringify([])],
    ["a non-empty array", JSON.stringify(["main"])],
    ["true", "true"],
    ["false", "false"],
  ] as const;

  for (const [label, query] of [
    ["non-streaming", ""],
    ["streaming", "?stream=true"],
  ] as const) {
    for (const [shape, raw] of nonObjectBodies) {
      it(`rejects a deploy body of ${shape} with 400 (${label})`, async () => {
        const deploy = vi.spyOn(apps, "deployApp");
        const deployStreaming = vi.spyOn(apps, "deployAppStreaming");
        const rollback = vi.spyOn(apps, "rollbackApp");
        const lock = vi.spyOn(apps, "acquireOperationEntry");

        const res = await request(`/apps/demo/deploy${query}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: raw,
        });

        expect(res.status).toBe(400);
        expect(res.headers.get("content-type")).toContain("application/json");
        expect(res.headers.get("content-type")).not.toContain("text/event-stream");
        expect(await res.json()).toEqual({ error: "Request body must be a JSON object" });
        expect(deploy).not.toHaveBeenCalled();
        expect(deployStreaming).not.toHaveBeenCalled();
        expect(rollback).not.toHaveBeenCalled();
        expect(lock).not.toHaveBeenCalled();
      });
    }
  }

  for (const [shape, raw] of nonObjectBodies) {
    it(`rejects a rollback body of ${shape} with 400`, async () => {
      const deploy = vi.spyOn(apps, "deployApp");
      const deployStreaming = vi.spyOn(apps, "deployAppStreaming");
      const rollback = vi.spyOn(apps, "rollbackApp");
      const lock = vi.spyOn(apps, "acquireOperationEntry");

      const res = await request("/apps/demo/rollback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: raw,
      });

      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({ error: "Request body must be a JSON object" });
      expect(deploy).not.toHaveBeenCalled();
      expect(deployStreaming).not.toHaveBeenCalled();
      expect(rollback).not.toHaveBeenCalled();
      expect(lock).not.toHaveBeenCalled();
    });
  }

  // An absent body, an empty body and a whitespace-only body all read as an
  // empty object. A body that is not valid JSON no longer does: it is refused
  // (see the unreadable-body block below).
  const emptyObjectBodies = [
    ["no body", {}],
    ["an empty body", { body: "" }],
    ["a whitespace-only body", { body: "  \n\t " }],
  ] as const;

  for (const [label, init] of emptyObjectBodies) {
    it(`deploys with ${label}, as if branch and force were absent`, async () => {
      const ok = { success: true, steps: [], durationMs: 1, commitBefore: "a", commitAfter: "b" };
      const deploy = vi.spyOn(apps, "deployApp").mockResolvedValue(ok as never);
      const res = await request("/apps/demo/deploy", { method: "POST", ...init });
      expect(res.status).toBe(200);
      expect(deploy).toHaveBeenCalledWith("demo", { branch: undefined, force: undefined });
    });

    it(`rolls back with ${label}, as if to_commit were absent`, async () => {
      const ok = { success: true, commitBefore: "a", commitAfter: "b" };
      const rollback = vi.spyOn(apps, "rollbackApp").mockResolvedValue(ok as never);
      const res = await request("/apps/demo/rollback", { method: "POST", ...init });
      expect(res.status).toBe(200);
      expect(rollback).toHaveBeenCalledWith("demo", undefined);
    });
  }
});

// A body the shared reader cannot use: it is refused with a plain JSON 400 and
// starts nothing (no deploy id resolved, no lock, no stream), for the plain and
// streamed deploy and the rollback alike.
describe("POST deploy / rollback: unreadable or unknown body key", () => {
  afterEach(() => vi.restoreAllMocks());

  function spies() {
    const ok = { success: true, steps: [], durationMs: 1, commitBefore: "a", commitAfter: "b" };
    return {
      deploy: vi.spyOn(apps, "deployApp").mockResolvedValue(ok as never),
      deployStreaming: vi.spyOn(apps, "deployAppStreaming").mockResolvedValue(ok as never),
      rollback: vi.spyOn(apps, "rollbackApp").mockResolvedValue({ success: true, commitBefore: "a", commitAfter: "b" } as never),
      lock: vi.spyOn(apps, "acquireOperationEntry").mockReturnValue({ entry: {}, release: () => {} } as never),
    };
  }
  function assertNothingStarted(s: ReturnType<typeof spies>) {
    expect(s.deploy).not.toHaveBeenCalled();
    expect(s.deployStreaming).not.toHaveBeenCalled();
    expect(s.rollback).not.toHaveBeenCalled();
    expect(s.lock).not.toHaveBeenCalled();
  }

  const surfaces = [
    ["plain deploy", "/apps/demo/deploy"],
    ["stream deploy", "/apps/demo/deploy?stream=true"],
    ["rollback", "/apps/demo/rollback"],
  ] as const;

  // Not valid JSON: the old `c.req.json()` catch read it as an empty object and
  // started the operation; now it is refused.
  for (const [label, path] of surfaces) {
    it(`answers 400 Invalid JSON body for a ${label} that is not valid JSON`, async () => {
      const s = spies();
      const res = await request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{ not json",
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("content-type")).not.toContain("text/event-stream");
      expect(await res.json()).toEqual({ error: "Invalid JSON body" });
      assertNothingStarted(s);
    });
  }

  // The body read itself can fail (a client that aborts mid-body): the body
  // stream errors on read. The read is the first thing the
  // handler does, so a swallowed read error must not fall back to an empty body
  // and start the operation. Content-Length, below the cap, keeps the bodyLimit
  // middleware from consuming the stream first, so the failing read is the
  // handler's own. The exact status and text are no contract of these routes, so
  // only "no success" and "nothing started" are asserted.
  for (const [label, path] of surfaces) {
    it(`answers a non-success and starts nothing for a ${label} whose body stream errors mid-read`, async () => {
      const s = spies();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`{"bra`));
          controller.error(new Error("client aborted mid-body"));
        },
      });
      const res = await request(path, {
        method: "POST",
        duplex: "half",
        headers: { "Content-Type": "application/json", "Content-Length": "5" },
        body,
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
      assertNothingStarted(s);
    });
  }

  // A key the route does not know (a field of the other route, a near-miss, or
  // an own `__proto__`) is refused by name.
  const unknownKeys = [
    ["deploy", "/apps/demo/deploy", '{"branch2":"main"}', "branch2"],
    ["deploy", "/apps/demo/deploy?stream=true", '{"to_commit":"HEAD~1"}', "to_commit"],
    ["deploy", "/apps/demo/deploy", '{"__proto__":"x"}', "__proto__"],
    ["rollback", "/apps/demo/rollback", '{"branch":"main"}', "branch"],
    ["rollback", "/apps/demo/rollback", '{"__proto__":"x"}', "__proto__"],
  ] as const;
  for (const [route, path, raw, key] of unknownKeys) {
    it(`refuses a ${route} body with the unknown key ${key}`, async () => {
      const s = spies();
      const res = await request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: raw,
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).not.toContain("text/event-stream");
      expect(await res.json()).toEqual({ error: `Unknown body key: "${key}"` });
      assertNothingStarted(s);
    });
  }

  // The key check runs before resolveDeployId: a body carrying both an unknown
  // key and an invalid deploy id is refused for the key, not the id.
  for (const [route, path] of [
    ["deploy", "/apps/demo/deploy"],
    ["rollback", "/apps/demo/rollback"],
  ] as const) {
    it(`refuses the unknown ${route} key before resolving the deploy id`, async () => {
      const s = spies();
      const res = await request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deployId: "bad id", sneaky: 1 }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Unknown body key: "sneaky"' });
      assertNothingStarted(s);
    });
  }

  // A `force` or `to_commit` of the wrong type is refused by name: a string
  // "false" would read as a forced deploy.
  const wrongTypes = [
    ["force", "/apps/demo/deploy", '{"force":"false"}', "a boolean"],
    ["force", "/apps/demo/deploy?stream=true", '{"force":0}', "a boolean"],
    ["force", "/apps/demo/deploy", '{"force":null}', "a boolean"],
    ["to_commit", "/apps/demo/rollback", '{"to_commit":1234567}', "a string or null"],
    ["to_commit", "/apps/demo/rollback", '{"to_commit":false}', "a string or null"],
    ["to_commit", "/apps/demo/rollback", '{"to_commit":["HEAD~1"]}', "a string or null"],
  ] as const;
  for (const [key, path, raw, rule] of wrongTypes) {
    it(`refuses ${raw} on ${path} with 400 naming the key`, async () => {
      const s = spies();
      const res = await request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: raw,
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).not.toContain("text/event-stream");
      expect(await res.json()).toEqual({ error: `Body key "${key}" must be ${rule}` });
      assertNothingStarted(s);
    });
  }

  // A body of only known keys still runs.
  for (const [label, path, raw, args] of [
    ["plain deploy", "/apps/demo/deploy", '{"force":true}', { branch: undefined, force: true }],
    ["plain deploy", "/apps/demo/deploy", '{"branch":"feat/x","deployId":"d-1"}', { branch: "feat/x", force: undefined }],
    ["rollback", "/apps/demo/rollback", '{"to_commit":"HEAD~1","deployId":"d-2"}', "HEAD~1"],
    ["plain deploy", "/apps/demo/deploy", '{"force":false}', { branch: undefined, force: false }],
    ["rollback", "/apps/demo/rollback", '{"to_commit":null}', null],
  ] as const) {
    it(`still runs a ${label} of only known keys: ${raw}`, async () => {
      const s = spies();
      const res = await request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: raw,
      });
      expect(res.status).not.toBe(400);
      if (label === "rollback") {
        expect(s.rollback).toHaveBeenCalledWith("demo", args);
      } else {
        expect(s.deploy).toHaveBeenCalledWith("demo", args);
      }
    });
  }
});
