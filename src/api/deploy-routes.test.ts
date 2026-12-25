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

  // A missing body and a body that is not valid JSON both read as an empty object.
  const emptyObjectBodies = [
    ["no body", {}],
    ["a body that is not valid JSON", { headers: { "Content-Type": "application/json" }, body: "{" }],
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
