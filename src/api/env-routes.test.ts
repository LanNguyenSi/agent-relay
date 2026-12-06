/**
 * Integration tests for the /api/apps/:name/env routes. Exercises auth +
 * validation through the full Hono app; the service-layer contract is
 * covered separately in `src/services/env.test.ts`.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { link, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { api } from "./routes.js";
import { env } from "../config/env.js";

const BASE = env.APPS_DIR;
const APP = "routes-demo";
const AUTH = `Bearer ${env.AUTH_TOKEN}`;

function request(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has("Authorization")) headers.set("Authorization", AUTH);
  return api.fetch(new Request(`http://test${path}`, { ...init, headers }));
}

describe("/api/apps/:name/env", () => {
  beforeEach(async () => {
    await mkdir(BASE, { recursive: true });
    await rm(resolve(BASE, APP), { recursive: true, force: true });
    await mkdir(resolve(BASE, APP));
  });
  afterEach(async () => {
    await rm(resolve(BASE, APP), { recursive: true, force: true });
    await rm(resolve(BASE, "outside-routes"), { recursive: true, force: true });
  });

  it("rejects requests without a bearer token", async () => {
    const res = await api.fetch(new Request(`http://test/apps/${APP}/env`));
    expect(res.status).toBe(401);
  });

  it("GET returns [] when no .env exists", async () => {
    const res = await request(`/apps/${APP}/env`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ entries: [] });
  });

  it("GET refuses a `.env` symlink with 409 and leaks nothing", async () => {
    await mkdir(resolve(BASE, "outside-routes"), { recursive: true });
    const outside = resolve(BASE, "outside-routes", "host-secrets");
    await writeFile(outside, "HOST_SECRET=leaked\n", "utf8");
    await symlink(outside, resolve(BASE, APP, ".env"));
    const res = await request(`/apps/${APP}/env`);
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(text).not.toContain(outside);
    expect(text).not.toContain("leaked");
  });

  it("PUT writes and GET reads back", async () => {
    const put = await request(`/apps/${APP}/env`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        entries: [
          { key: "A", value: "1" },
          { key: "DB_PASSWORD", value: "pw with space" },
        ],
      }),
    });
    expect(put.status).toBe(200);

    const get = await request(`/apps/${APP}/env`);
    expect(await get.json()).toEqual({
      entries: [
        { key: "A", value: "1" },
        { key: "DB_PASSWORD", value: "pw with space" },
      ],
    });
  });

  it("PUT rejects a non-array body", async () => {
    const res = await request(`/apps/${APP}/env`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entries: "oops" }),
    });
    expect(res.status).toBe(400);
  });

  it("PUT rejects duplicate keys", async () => {
    const res = await request(`/apps/${APP}/env`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        entries: [
          { key: "A", value: "1" },
          { key: "A", value: "2" },
        ],
      }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/Duplicate/);
  });

  it("PUT rejects non-string key/value", async () => {
    const res = await request(`/apps/${APP}/env`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entries: [{ key: "A", value: 5 }] }),
    });
    expect(res.status).toBe(400);
  });

  it("PUT rejects an empty key", async () => {
    const res = await request(`/apps/${APP}/env`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entries: [{ key: "", value: "x" }] }),
    });
    expect(res.status).toBe(400);
  });

  it("PUT rejects a key exceeding 128 chars", async () => {
    const res = await request(`/apps/${APP}/env`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entries: [{ key: "A".repeat(129), value: "x" }] }),
    });
    expect(res.status).toBe(400);
  });

  it("PUT rejects more than 500 entries", async () => {
    const entries = Array.from({ length: 501 }, (_, i) => ({
      key: `K${i}`,
      value: "x",
    }));
    const res = await request(`/apps/${APP}/env`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entries }),
    });
    expect(res.status).toBe(400);
  });

  it("PUT rejects values exceeding the 32 KiB cap", async () => {
    const big = "x".repeat(32_768 + 1);
    const res = await request(`/apps/${APP}/env`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entries: [{ key: "A", value: big }] }),
    });
    expect(res.status).toBe(400);
  });
});

// Postcondition, read the way the consumer does: GET /api/apps/:name/env is
// what deploy-panel calls before every deploy and env edit. A hard-linked or
// over-1 MiB `.env` answers 409 with `{ error }` and no file content in the
// body; a normal regular file answers 200. Exercises the full Hono app (auth +
// the route's EnvFileUnusableError -> 409 mapping).
describe("/api/apps/:name/env read bound (hard link and 1 MiB)", () => {
  const ONE_MIB = 1024 * 1024;
  beforeEach(async () => {
    await mkdir(BASE, { recursive: true });
    await rm(resolve(BASE, APP), { recursive: true, force: true });
    await mkdir(resolve(BASE, APP));
  });
  afterEach(async () => {
    await rm(resolve(BASE, APP), { recursive: true, force: true });
  });

  it("returns 409 with no content for a hard-linked `.env`", async () => {
    const secret = "hunter2-never-in-body";
    await writeFile(resolve(BASE, APP, ".env"), `SECRET_TOKEN=${secret}\n`, "utf8");
    await link(resolve(BASE, APP, ".env"), resolve(BASE, APP, ".env.hardlink"));
    const res = await request(`/apps/${APP}/env`);
    expect(res.status).toBe(409);
    const body = await res.json() as { error?: string };
    expect(typeof body.error).toBe("string");
    const text = JSON.stringify(body);
    expect(text).not.toContain(secret);
    expect(text).not.toContain("hunter2");
  });

  it("returns 409 with no content for a `.env` of 1 MiB plus one byte", async () => {
    const head = "SECRET_TOKEN=hunter2\n";
    const body = head + "#".repeat(ONE_MIB - head.length + 1);
    await writeFile(resolve(BASE, APP, ".env"), body, "utf8");
    const res = await request(`/apps/${APP}/env`);
    expect(res.status).toBe(409);
    const parsed = await res.json() as { error?: string };
    expect(typeof parsed.error).toBe("string");
    const text = JSON.stringify(parsed);
    expect(text).not.toContain("hunter2");
  });

  it("returns 200 for a normal regular `.env`", async () => {
    await writeFile(resolve(BASE, APP, ".env"), "A=1\n", "utf8");
    const res = await request(`/apps/${APP}/env`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ entries: [{ key: "A", value: "1" }] });
  });
});
