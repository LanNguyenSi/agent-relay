/**
 * Integration tests for the /api/apps/:name/env routes. Exercises auth +
 * validation through the full Hono app; the service-layer contract is
 * covered separately in `src/services/env.test.ts`.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { link, mkdir, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { api } from "./routes.js";
import { env } from "../config/env.js";
import { createApp } from "../server.js";

const BASE = env.APPS_DIR;
const APP = "routes-demo";
const AUTH = `Bearer ${env.AUTH_TOKEN}`;

function request(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has("Authorization")) headers.set("Authorization", AUTH);
  return api.fetch(new Request(`http://test${path}`, { ...init, headers }));
}

type Entry = { key: string; value: string };

// Through the server's `/api` mount: the env PUT's large body cap applies
// only to that path.
function putEnv(entries: Entry[]) {
  return createApp().fetch(
    new Request(`http://test/api/apps/${APP}/env`, {
      method: "PUT",
      headers: { Authorization: AUTH, "Content-Type": "application/json" },
      body: JSON.stringify({ entries }),
    }),
  );
}

async function getEntries(): Promise<Entry[]> {
  const res = await request(`/apps/${APP}/env`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { entries: Entry[] }).entries;
}

// Values that must arrive unchanged, both from GET and in a container.
const LITERAL_VALUES: [string, string][] = [
  ["a variable-like part", "pre$HOME-post"],
  ["a braced variable-like part", "pre${HOME}${UNSET:-fallback}post"],
  ["a bcrypt-style hash", "$2b$12$abcdefghijklmnopqrstuuJ0ZcF1lXQzY5w9vO3r7dEo2m8kYhS"],
  ["doubled and trailing dollar signs", "a$$b$"],
  ["double quotes", 'say "hi"'],
  ["single quotes", "it's 'quoted'"],
  ["a whole value in single quotes", "'wrapped'"],
  ["a whole value in quotes", '"wrapped"'],
  ["backslashes", "C:\\new\\temp\\"],
  ["backslash sequences as text", "\\n \\t \\$ \\\\n \\z"],
  ["hash signs", "a #not a comment#"],
  ["surrounding spaces", "  padded  "],
  ["a line break", "first\nSECOND=injected"],
  ["a CRLF break and a tab", "a\r\n\tb"],
  ["several LF and CRLF breaks", "-----BEGIN KEY-----\nabc\nX=1\n\r\nd\r\ne\n"],
  ["other control characters", "a\x07\b\f\vb"],
  ["non-ASCII text and a surrogate pair", "gr\u00fcn \u{1F600}"],
  ["an empty value", ""],
];

const execFileAsync = promisify(execFile);

// Each compose test makes a version call and a `config` call; its own timeout
// lies above the sum of both call timeouts.
const COMPOSE_TEST_TIMEOUT_MS = 60_000;

function composeAvailable(): Promise<boolean> {
  return execFileAsync("docker", ["compose", "version"], { timeout: 10_000 }).then(
    () => true,
    () => false,
  );
}

// Runs the real `docker compose config` (no daemon needed) on the app dir and
// returns the service environment. `config` prints every `$` doubled.
async function composeEnvironment(dir: string, keys: string[]): Promise<Record<string, string>> {
  const yaml = [
    "services:",
    "  app:",
    "    image: scratch",
    "    env_file: .env",
    "    environment:",
    ...keys.map((k) => `      INTERPOLATED_${k}: \${${k}}`),
  ].join("\n");
  await writeFile(resolve(dir, "docker-compose.yml"), yaml + "\n", "utf8");
  const { stdout } = await execFileAsync(
    "docker",
    ["compose", "-f", "docker-compose.yml", "config", "--format", "json"],
    { cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME }, timeout: 30_000 },
  );
  const environment = (JSON.parse(stdout) as { services: { app: { environment: Record<string, string> } } })
    .services.app.environment;
  return Object.fromEntries(Object.entries(environment).map(([k, v]) => [k, v.replaceAll("$$", () => "$")]));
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

// Postcondition of a stored value: GET returns what PUT sent, and Compose
// hands the same characters to the container.
describe("/api/apps/:name/env literal values", () => {
  const ONE_MIB = 1024 * 1024;
  const dir = resolve(BASE, APP);

  beforeEach(async () => {
    await mkdir(BASE, { recursive: true });
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each(LITERAL_VALUES)("GET returns a value with %s as sent", async (_label, value) => {
    const entries = [{ key: "V", value }];
    expect((await putEnv(entries)).status).toBe(200);
    expect(await getEntries()).toEqual(entries);
  });

  // Each row is the raw text after `V=` in a file written by hand or by an
  // earlier relay version, and the value GET reports for it.
  it.each<[string, string, string]>([
    ["escaped quote and backslash", '"a\\"b\\\\c"', 'a"b\\c'],
    ["an escaped backslash before n", '"a\\\\nb"', "a\\nb"],
    ["every decoded letter", '"\\n\\r\\t\\a\\b\\f\\v\\$"', "\n\r\t\x07\b\f\v$"],
    ["sequences left alone", '"\\z \\\' \\x41 \\101"', "\\z \\' \\x41 \\101"],
    ["an unescaped dollar sign", '"a$b"', "a$b"],
    ["single quotes", "'a\\nb\\$c'", "a\\nb\\$c"],
    ["no quotes", "a\\nb", "a\\nb"],
    ["a lone double quote", '"', '"'],
    ["a lone single quote", "'", "'"],
    ["a quoted value followed by a comment", '"a" # c', '"a" # c'],
  ])("GET reads %s", async (_label, raw, value) => {
    await writeFile(resolve(dir, ".env"), `V=${raw}\n`, "utf8");
    expect(await getEntries()).toEqual([{ key: "V", value }]);
  });

  it("docker compose reads stored values unchanged, via env_file and interpolation", async (ctx) => {
    if (!(await composeAvailable())) ctx.skip("`docker compose version` failed: no compose binary to compare with");
    const entries = LITERAL_VALUES.map(([, value], i) => ({ key: `V${i}`, value }));
    expect((await putEnv(entries)).status).toBe(200);
    const expected = Object.fromEntries(
      entries.flatMap(({ key, value }) => [
        [key, value],
        [`INTERPOLATED_${key}`, value],
      ]),
    );
    expect(await composeEnvironment(dir, entries.map((e) => e.key))).toEqual(expected);
  }, COMPOSE_TEST_TIMEOUT_MS);

  it("docker compose decodes hand-written double-quoted escapes as GET does", async (ctx) => {
    if (!(await composeAvailable())) ctx.skip("`docker compose version` failed: no compose binary to compare with");
    await writeFile(
      resolve(dir, ".env"),
      'V="\\\\ \\" \\$ \\n \\r \\t \\a \\b \\f \\v \\z \\\' \\x41 \\101 \\\\n"\n',
      "utf8",
    );
    const [entry] = await getEntries();
    expect((await composeEnvironment(dir, ["V"])).V).toBe(entry!.value);
  }, COMPOSE_TEST_TIMEOUT_MS);

  // Entries whose file is exactly `bytes` long: 32 lines `Knn=xxx...\n`.
  function entriesOfSize(bytes: number): Entry[] {
    const full = Array.from({ length: 31 }, (_, i) => ({ key: `K${10 + i}`, value: "x".repeat(32_768) }));
    const rest = bytes - 31 * (32_768 + 5) - 5;
    return [...full, { key: "K99", value: "x".repeat(rest) }];
  }

  it("accepts a file of exactly 1 MiB and GET reads it", async () => {
    const entries = entriesOfSize(ONE_MIB);
    expect((await putEnv(entries)).status).toBe(200);
    expect((await stat(resolve(dir, ".env"))).size).toBe(ONE_MIB);
    expect(await getEntries()).toEqual(entries);
  });

  it.each<[string, Entry[], RegExp]>([
    ["a file of 1 MiB plus one byte", entriesOfSize(ONE_MIB + 1), /1 MiB/],
    [
      "a file over 1 MiB in bytes but not in characters",
      Array.from({ length: 17 }, (_, i) => ({ key: `K${i}`, value: "\u00e9".repeat(32_768) })),
      /1 MiB/,
    ],
    ["a NUL character", [{ key: "B", value: "a\0b" }], /NUL/],
    ["an unpaired high surrogate", [{ key: "B", value: "a\ud800b" }], /surrogate/],
    ["an unpaired low surrogate", [{ key: "B", value: "a\udc00" }], /surrogate/],
  ])("PUT refuses %s with 400 and keeps the previous .env", async (_label, entries, message) => {
    const previous = [{ key: "A", value: "kept" }];
    expect((await putEnv(previous)).status).toBe(200);
    const res = await putEnv(entries);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(message);
    expect(await getEntries()).toEqual(previous);
    expect(await readdir(dir)).toEqual([".env"]);
  });
});
