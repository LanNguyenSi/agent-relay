/**
 * Integration tests for the /api/apps/:name/env routes. Exercises auth +
 * validation through the full Hono app; the service-layer contract is
 * covered separately in `src/services/env.test.ts`.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { chmod, link, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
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
    // A refused PUT does not hold up the next one.
    expect((await putEnv(previous)).status).toBe(200);
  });
});

// Postcondition of a PUT on a file someone else wrote: only the lines of a
// changed, removed or new key differ afterwards.
describe("/api/apps/:name/env keeps the lines a PUT does not change", () => {
  const ONE_MIB = 1024 * 1024;
  const dir = resolve(BASE, APP);
  const file = resolve(dir, ".env");
  const e = (key: string, value: string): Entry => ({ key, value });
  // Rows are latin1 text: one character is one byte of the file.
  const bytes = (text: string) => Buffer.from(text, "latin1");
  const fileText = async () => (await readFile(file)).toString("latin1");

  beforeEach(async () => {
    await mkdir(BASE, { recursive: true });
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(resolve(BASE, "outside-routes"), { recursive: true, force: true });
  });

  const BOM = "\xef\xbb\xbf";

  it.each<[string, string, Entry[], string]>([
    [
      "a changed value is written where it stands, and loses its inline comment",
      "# head\nA=1 # note\n\nB=2\n  C = 3\n",
      [e("A", "x y"), e("B", "2"), e("C", " 3")],
      '# head\nA="x y"\n\nB=2\n  C = 3\n',
    ],
    ["a key absent from the request loses its line", "A=1\n# c\nB=2\n", [e("B", "2")], "# c\nB=2\n"],
    ["new keys are appended in request order", "# c\nA=1\n", [e("Z", "26"), e("A", "1"), e("B", "2")], "# c\nA=1\nZ=26\nB=2\n"],
    [
      "no entries leave comments, blank lines and unread lines",
      "# c\nA=1\n\nexport B=2\nnot a line\n",
      [],
      "# c\n\nexport B=2\nnot a line\n",
    ],
    ["an unchanged repeated key keeps all copies", "A=1\nB=0\nA=2\n", [e("A", "2"), e("B", "0")], "A=1\nB=0\nA=2\n"],
    [
      "a changed repeated key is written at its last copy only",
      "A=1\nB=0\nA=2\nC=0\n",
      [e("A", "3"), e("B", "0"), e("C", "0")],
      "B=0\nA=3\nC=0\n",
    ],
    ["a repeated key set to an earlier copy's value is changed", "A=1\nB=0\nA=2\n", [e("A", "1"), e("B", "0")], "B=0\nA=1\n"],
    ["a removed repeated key loses all copies", "A=1\nB=0\nA=2\n", [e("B", "0")], "B=0\n"],
    ["a CRLF file keeps CRLF and appends it", "A=1\r\n# c\r\nB=2\r\n", [e("A", "9"), e("B", "2"), e("N", "n")], "A=9\r\n# c\r\nB=2\r\nN=n\r\n"],
    ["a mostly CRLF file appends CRLF", "#\r\n#\r\n#\n", [e("N", "n")], "#\r\n#\r\n#\nN=n\r\n"],
    ["a mostly LF file appends LF", "#\n#\n#\r\n", [e("N", "n")], "#\n#\n#\r\nN=n\n"],
    ["a file with as many CRLF as LF appends LF", "#\r\n#\n", [e("N", "n")], "#\r\n#\nN=n\n"],
    ["a last line without an end stays so", "A=1\nB=2", [e("A", "9"), e("B", "2")], "A=9\nB=2"],
    ["a changed last line without an end stays so", "A=1\nB=2", [e("A", "1"), e("B", "9")], "A=1\nB=9"],
    ["appending ends the last line first", "A=1\r\nB=2", [e("A", "1"), e("B", "2"), e("N", "n")], "A=1\r\nB=2\r\nN=n\r\n"],
    // GET shows the lone CR as part of the value; the appended line end takes it.
    ["a last line ending in a lone CR takes a new key", "A=1\r", [e("A", "1\r"), e("N", "n")], "A=1\r\nN=n\n"],
    ["a byte order mark stays in front of a changed first line", `${BOM}A=1\n`, [e("A", "2")], `${BOM}A=2\n`],
    ["a byte order mark stays when the first line goes", `${BOM}A=1\nB=2\n`, [e("B", "2")], `${BOM}B=2\n`],
    [
      "bytes that are not UTF-8 survive in kept lines",
      "# \xff\nA=\xfe\xc3\nB=1\n",
      [e("A", "\ufffd\ufffd"), e("B", "2")],
      "# \xff\nA=\xfe\xc3\nB=2\n",
    ],
    ["a changed multi-line value takes one line", 'A="m\nB=1"\nC=1\n', [e("A", "z"), e("C", "1")], "A=z\nC=1\n"],
    ["a removed multi-line value loses all its lines", "A='m\n\nB=1'\nC=1\n", [e("C", "1")], "C=1\n"],
    ["a changed multi-line value on a last line without an end stays so", 'A="m\nn"', [e("A", "z")], "A=z"],
    ["a new key starts the file behind a byte order mark left alone", `${BOM}B=1\n`, [e("A", "1")], `${BOM}A=1\n`],
    // Lines behind a changed key that set it again, as Compose reads them.
    ["a changed key loses a later export line", "A=old\nB=1\nexport A=leaked\n", [e("A", "new"), e("B", "1")], "A=new\nB=1\n"],
    ["a changed key loses a later colon line", "A=old\nA: leaked\n#\n", [e("A", "new")], "A=new\n#\n"],
    ["a changed key loses later lines holding only its name", "A=old\nA\nexport A \r\nB=1\n", [e("A", "new"), e("B", "1")], "A=new\nB=1\n"],
    ["a changed key loses a later unread value over lines", 'A=1\nexport A="m\nB=9"\n#\n', [e("A", "2")], "A=2\n#\n"],
    ["a changed key keeps an earlier export line", "export A=0\nA=1\n", [e("A", "2")], "export A=0\nA=2\n"],
    ["an unchanged key keeps its later lines", "A=1\nexport A=2\nA: 3\nA\nB=1\n", [e("A", "1"), e("B", "2")], "A=1\nexport A=2\nA: 3\nA\nB=2\n"],
    ["a removed key keeps its later lines", "A=1\nexport A=2\n", [], "export A=2\n"],
    ["a new key is written behind an unread line with its name", "export A=1\n", [e("A", "2")], "export A=1\nA=2\n"],
    [
      "an assignment behind a closing quote above the changed key stays",
      'export B="x" A=0\nA=1\n',
      [e("A", "2")],
      'export B="x" A=0\nA=2\n',
    ],
    [
      "the lines of an unread multi-line value are not keys",
      'export A="m\nB=1"\nK: "n\nC=2\n"\n',
      [e("B", "new")],
      'export A="m\nB=1"\nK: "n\nC=2\n"\nB=new\n',
    ],
    [
      "a second value behind a closing quote carries the unit on",
      'export A="x" B="m\nC=1\n"\n',
      [e("C", "2")],
      'export A="x" B="m\nC=1\n"\nC=2\n',
    ],
    [
      "a quote that never closes keeps its line and takes a bare value behind it",
      'A="open\nB=1\n',
      [e("A", '"open'), e("B", "2"), e("N", "n")],
      'A="open\nB=2\nN=n\n',
    ],
    ["a quote that never closes is replaced with its key", "A='open\nB=1\n", [e("A", "x y"), e("B", "1")], 'A="x y"\nB=1\n'],
    // A broken key goes with its line when it is left out.
    ["a removed key takes its quote that never closes with it", 'A="open\nB=1\n', [e("B", "x y")], 'B="x y"\n'],
    ["a removed key takes its assignment behind a closing quote with it", 'A=1\nB="x" A=2\n', [e("A", "3")], "A=3\n"],
    ["a removed key that an assignment behind a closing quote names goes", 'A=1\nexport B="x" A=2\n', [], 'export B="x" A=2\n'],
    // A line of the key itself goes when the key is written.
    ["a changed key loses a later line that sets it again behind its own quote", 'A=1\nexport A="x" A=2\n', [e("A", "3")], "A=3\n"],
    ["a quote that never closes on an earlier copy goes with its key", 'A="open\nA=1\n', [e("A", "x y")], 'A="x y"\n'],
    ["a quoted value above a quote that never closes is written", 'B=1\nA="open\n', [e("B", "x y"), e("A", '"open')], 'B="x y"\nA="open\n'],
  ])("PUT: %s", async (_label, before, entries, expected) => {
    await writeFile(file, bytes(before));
    const res = await putEnv(entries);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ entries });
    expect(await fileText()).toBe(expected);
  });

  it.each<[string, string, Entry[]]>([
    ["a double-quoted value over lines", 'A="a\\tb\nB=1\n\n# c"\nC=2\n', [e("A", "a\tb\nB=1\n\n# c"), e("C", "2")]],
    ["a single-quoted value over lines", "A='a\\tb\nB=1'\n", [e("A", "a\\tb\nB=1")]],
    ["a value over CRLF lines", 'A="a\r\nb"\r\nC=2\r\n', [e("A", "a\r\nb"), e("C", "2")]],
    ["an escaped quote and backslash parity", 'A="a\\"\nB=1\\\\"\nC=2\n', [e("A", 'a"\nB=1\\'), e("C", "2")]],
    ["an indented key with spaces around `=`", '  A =  "a\nB=1"\n', [e("A", '  "a\nB=1"')]],
    ["a comment behind the closing quote", 'A="a\nb" # c\n', [e("A", '"a\nb" # c')]],
    ["quotes inside a comment or an unquoted value", '# x="\nA=1"\nB=2"\n', [e("A", '1"'), e("B", '2"')]],
    ["an unread value over lines", 'export A="m\nB=1"\nK: "n\nC=2"\na.b="o\nD=3"\n1A="p\nE=4"\nF=5\n', [e("F", "5")]],
    ["a quote that never closes", 'A="open\nB=1\n', [e("A", '"open'), e("B", "1")]],
    ["a value holding the other quote over lines", 'A="it\'s\nB=1"\n', [e("A", "it's\nB=1")]],
    ["a value behind U+0085, which Compose skips as a space", 'A=\u0085"x\nB=1"\n', [e("A", '\u0085"x\nB=1"')]],
    ["a value behind a no-break space, which Compose skips too", 'A=\u00a0"x\nB=1"\n', [e("A", '\u00a0"x\nB=1"')]],
    ["an empty quoted value before another quoted one", 'A=""\nB="x"\nC=1\n', [e("A", ""), e("B", "x"), e("C", "1")]],
    ["a second value that opens behind a closing quote", 'A="x" B="m\nC=1\n"\nD=2\n', [e("A", '"x" B="m'), e("D", "2")]],
    ["a repeated key", "A=1\nB=0\nA=2\n", [e("A", "2"), e("B", "0")]],
  ])("GET reads %s, and putting that back changes no byte", async (_label, contents, entries) => {
    await writeFile(file, contents, "utf8");
    expect(await getEntries()).toEqual(entries);
    expect((await putEnv(entries)).status).toBe(200);
    expect(await readFile(file, "utf8")).toBe(contents);
  });

  it.each<[string, string, Entry[], RegExp]>([
    ["a new quoted value behind an open quote", 'A="open\nB=1\n', [e("A", '"open'), e("B", "1"), e("N", "x y")], /never closes/],
    ["a changed quoted value behind an open quote", "export A='open\nB=1\n", [e("B", "it's")], /never closes/],
    ["a key set again behind a closing quote", 'A=1\nexport B="x" A=2\n', [e("A", "3")], /sets it again/],
    ["a key named again behind a closing quote", 'A=1\nB="x" A\n', [e("A", "3"), e("B", '"x" A')], /sets it again/],
  ])("PUT refuses %s and keeps the file", async (_label, contents, entries, message) => {
    await writeFile(file, contents, "utf8");
    const res = await putEnv(entries);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(message);
    expect(await readFile(file, "utf8")).toBe(contents);
    expect(await readdir(dir)).toEqual([".env"]);
  });

  // A file of exactly `size` bytes that ends in `tail`.
  const near = (size: number, tail: string) => "#".repeat(size - tail.length - 1) + "\n" + tail;
  const nearCrlf = (size: number, tail: string) => "#".repeat(size - tail.length - 2) + "\r\n" + tail;
  const setAgain = (key: string) =>
    `Cannot write ${key}: an assignment behind a closing quote on a later line of the .env file sets it again`;
  const takenIn = (key: string) => `Cannot write ${key}: a quote in the .env file that never closes would take the line in`;
  const tooLarge = "The .env file would exceed 1 MiB; reduce the number or size of the values";

  // Each row sends the stored value of the first entry, then another one of the
  // same written length; `null` stands for an accepted write.
  it.each<[string, string, (value: string) => Entry[], [string, string], string | null]>([
    ["a quote that never closes on an unread line", 'export Z="open\nB=x y\n', (v) => [e("B", v)], ["x y", "x z"], takenIn("B")],
    ["a quote that never closes on a read line", 'A="open\nB=x y\n', (v) => [e("B", v), e("A", '"open')], ["x y", "x z"], takenIn("B")],
    ["a quote that never closes behind a closing one", 'export Y="a" Z="open\nB=x y\n', (v) => [e("B", v)], ["x y", "x z"], takenIn("B")],
    ["a later assignment on an unread line", 'A=1\nexport B="x" A=2\n', (v) => [e("A", v)], ["1", "3"], setAgain("A")],
    ["a later assignment on a read line", 'A=1\nB="x" A=2\n', (v) => [e("A", v), e("B", '"x" A=2')], ["1", "3"], setAgain("A")],
    ["a quote that never closes on an unread line of the same key", 'export B="open\nB=x y\n', (v) => [e("B", v)], ["x y", "x z"], takenIn("B")],
    ["a single quote that never closes", "export Z='open\nB=a\\'b\n", (v) => [e("B", v)], ["a\\'b", "a\\'c"], takenIn("B")],
    ["a single quote that never closes above a value without one", "export Z='open\nB=x y\n", (v) => [e("B", v)], ["x y", "x z"], null],
    ["both quotes never closing", "export Y='o\nexport Z=\"p\nB=x y\n", (v) => [e("B", v)], ["x y", "x z"], takenIn("B")],
    ["the second later assignment of a line", 'A=1\nexport J="a" K="b" A=2\n', (v) => [e("A", v)], ["1", "3"], setAgain("A")],
    ["a line in non-canonical form near 1 MiB", near(ONE_MIB - 1, "B=a b\n"), (v) => [e("B", v)], ["a b", "a c"], tooLarge],
    ["a line in non-canonical form that just fits", near(ONE_MIB - 2, "B=a b\n"), (v) => [e("B", v)], ["a b", "a c"], null],
    ["an unread line above the entry near 1 MiB", near(ONE_MIB - 1, "export B=1\nB=a b\n"), (v) => [e("B", v)], ["a b", "a c"], tooLarge],
    ["a value outside ASCII near 1 MiB", near(ONE_MIB - 2, "B=é b\n"), (v) => [e("B", v)], ["é b", "é c"], tooLarge],
    ["a new key in a CRLF file near 1 MiB", nearCrlf(ONE_MIB - 6, "B=a b\r\n"), (v) => [e("B", v), e("N", "1")], ["a b", "a c"], tooLarge],
    [
      "a new key behind a last line without an end in a CRLF file near 1 MiB",
      nearCrlf(ONE_MIB - 8, "B=a b"),
      (v) => [e("B", v), e("N", "1")],
      ["a b", "a c"],
      tooLarge,
    ],
    ["duplicate keys near 1 MiB", near(ONE_MIB - 1, "A=1\nA=1\n"), (v) => [e("A", v), e("N", "1")], ["1", "2"], tooLarge],
    [
      "a new key behind a last line without an end, which only a change removes",
      near(ONE_MIB - 4, "A=1\nexport A=2"),
      (v) => [e("A", v), e("N", "1")],
      ["1", "3"],
      tooLarge,
    ],
  ])("PUT answers the stored value and another one alike: %s", async (_label, contents, entries, values, refusal) => {
    const answers: { status: number; error: string | undefined }[] = [];
    for (const value of values) {
      await writeFile(file, contents, "utf8");
      expect(await getEntries()).toContainEqual(entries(values[0])[0]);
      const res = await putEnv(entries(value));
      answers.push({ status: res.status, error: ((await res.json()) as { error?: string }).error });
      if (res.status !== 200) expect(await readFile(file, "utf8")).toBe(contents);
    }
    const expected = refusal === null ? { status: 200, error: undefined } : { status: 400, error: refusal };
    expect(answers).toEqual([expected, expected]);
  });

  // 32 lines of 32 KiB, the first one shorter by the byte order mark: 1 MiB in all.
  const fullFile = Array.from({ length: 32 }, (_, i) => e(`K${i + 10}`, "x".repeat(32 * 1024 - 5 - (i === 0 ? 3 : 0))));
  it.each<[string, string, Entry[], number]>([
    ["unread lines that set a key again count as its stored form", near(ONE_MIB, "A=1\nexport A=2\n"), [e("A", "12345678")], 200],
    ["a removed line frees its bytes", near(ONE_MIB, "A=1\nB=2\n"), [e("B", "12345")], 200],
    ["a removed last line without an end leaves no end to add", near(ONE_MIB - 1, "A=1"), [e("N", "1")], 200],
    ["a last line without an end is written without one", near(ONE_MIB, "A=1"), [e("A", "2")], 200],
    ["every copy of a repeated key counts as its stored form", near(ONE_MIB, "A=1\nA=1\n"), [e("A", "12345")], 200],
    ["a file with only a byte order mark has no last line to end", "\uFEFF", fullFile, 200],
    ["a shorter value makes no room for a longer one", near(ONE_MIB, "A=123\nB=1\n"), [e("A", "1"), e("B", "123")], 400],
  ])("PUT near 1 MiB: %s", async (_label, contents, entries, status) => {
    await writeFile(file, contents, "utf8");
    expect((await putEnv(entries)).status).toBe(status);
  });

  it("keeps the lines compose reads and the API does not, and compose resolves them as before", async (ctx) => {
    if (!(await composeAvailable())) ctx.skip("`docker compose version` failed: no compose binary to compare with");
    const kept = [
      "V1=a # c",
      "export V2=a",
      "a.b=1",
      "a-b=2",
      "1A=3",
      "V3: a",
      "HOME",
      'V4="first',
      'W=inner"',
      'V5="\\0101"',
      "V6 = a",
    ];
    const contents = (other: string) => [...kept, `OTHER=${other}`, ""].join("\n");
    await writeFile(file, contents("old"), "utf8");
    const before = await composeEnvironment(dir, ["V1"]);
    expect(Object.keys(before)).toEqual(expect.arrayContaining(["V2", "a.b", "a-b", "1A", "V3", "HOME", "V4", "V5", "V6"]));
    expect(before).not.toHaveProperty("W");

    const read = await getEntries();
    const changed = read.map((entry) => (entry.key === "OTHER" ? e("OTHER", "new") : entry));
    expect((await putEnv(changed)).status).toBe(200);

    expect(await readFile(file, "utf8")).toBe(contents("new"));
    expect(await composeEnvironment(dir, ["V1"])).toEqual({ ...before, OTHER: "new" });
  }, COMPOSE_TEST_TIMEOUT_MS);

  it("a changed value is what compose resolves, whatever stood behind it", async (ctx) => {
    if (!(await composeAvailable())) ctx.skip("`docker compose version` failed: no compose binary to compare with");
    await writeFile(file, "A=old\nexport A=leaked\nB=old\nB: leaked\nHOME=old\nHOME\n", "utf8");
    const keys = ["A", "B", "HOME"];
    expect((await putEnv(keys.map((key) => e(key, "new")))).status).toBe(200);
    expect(await composeEnvironment(dir, keys)).toMatchObject({ A: "new", B: "new", HOME: "new" });
  }, COMPOSE_TEST_TIMEOUT_MS);

  // Files assembled from fragments that exercise the split: comments, blank and
  // unread lines, quoted values over lines, open quotes, repeated keys, both
  // line ends, a byte order mark and bytes that are not UTF-8.
  it("a PUT of what GET shows changes no byte of generated files, or is refused like any other values", async () => {
    const fragments = [
      "# c", "# \"", "", "   ", "A=1", "A=2", "B='x'", 'B="y z"', "C=a # c", "D = 4", 'E="m', 'F=n"', "F='", "G=\\", '"', "'",
      'export H="p', "I: 'q", 'J="a" K="b', "lone", "export L=1", "a.b=2", "M=\xfe", "# \xff", "N=\r",
    ];
    let seed = 1;
    const random = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    const added = e("ADDED", "x y");
    // Another value of the same written length: one letter or digit swapped.
    const other = (value: string) => value.replace(/[A-Za-z0-9]/, (c) => (c === "q" ? "r" : "q"));
    const answer = async (entries: Entry[]) => {
      const res = await putEnv(entries);
      return res.status === 200 ? "accepted" : `${res.status} ${((await res.json()) as { error: string }).error}`;
    };
    let refused = 0;
    let keptOut = 0;
    for (let round = 0; round < 300; round++) {
      const lines = Array.from({ length: 1 + random(8) }, () => fragments[random(fragments.length)]! + (random(3) ? "\n" : "\r\n"));
      const text = (random(5) ? "" : BOM) + lines.join("") + (random(4) ? "" : "Z=end");
      await writeFile(file, bytes(text));
      const read = await getEntries();

      // A put-back is refused only for what the file holds, and changes nothing.
      const back = await answer(read);
      if (back !== "accepted") {
        keptOut++;
        expect(back).toMatch(/^400 .*(never closes|sets it again)/);
      }
      expect(await fileText()).toBe(text);
      expect(await answer(read.map(({ key, value }) => e(key, other(value))))).toBe(back);
      await writeFile(file, bytes(text));

      // With a new key the old bytes stay in front and GET adds that key, or
      // the PUT is refused and nothing changes.
      const res = await putEnv([...read, added]);
      if (res.status === 200) {
        expect((await fileText()).startsWith(text)).toBe(true);
        expect(await getEntries()).toEqual([...read, added]);
      } else {
        refused++;
        expect(res.status).toBe(400);
        expect(await fileText()).toBe(text);
      }
    }
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThan(150);
    expect(keptOut).toBeGreaterThan(0);
    expect(keptOut).toBeLessThan(refused);
  }, 30_000);

  // `.env` files GET refuses: a PUT starts from nothing and reads none of them.
  it.each<[string, () => Promise<void>]>([
    [
      "with a second hard link",
      async () => {
        await writeFile(file, "# from the other name\nOLD=1\n", "utf8");
        await link(file, resolve(dir, "other"));
      },
    ],
    ["over 1 MiB", () => writeFile(file, "# too large\n".padEnd(ONE_MIB + 1, "#"), "utf8")],
    [
      "that is a symlink",
      async () => {
        await mkdir(resolve(BASE, "outside-routes"), { recursive: true });
        await writeFile(resolve(BASE, "outside-routes", "target"), "# outside\nOLD=1\n", "utf8");
        await symlink(resolve(BASE, "outside-routes", "target"), file);
      },
    ],
    ["that is a FIFO", async () => void (await execFileAsync("mkfifo", [file]))],
    [
      "that is a unix socket",
      async () => {
        // A socket path has a short length limit: bind nearby, then move it.
        const short = resolve(tmpdir(), `env-sock-${process.pid}`);
        await rm(short, { force: true });
        const server = createServer();
        await new Promise<void>((done) => server.listen(short, done));
        await rename(short, file);
        server.close();
      },
    ],
  ])("PUT replaces a `.env` %s without reading it", async (_label, plant) => {
    await plant();
    expect((await putEnv([e("A", "1")])).status).toBe(200);
    expect(await readFile(file, "utf8")).toBe("A=1\n");
  });

  // Mode 000 does not stop root from reading.
  it.skipIf(process.getuid?.() === 0).each<[string, string]>([
    ["file", file],
    ["app directory", dir],
  ])("answers an unreadable `.env` (%s) with 500, no path, and keeps it", async (_label, locked) => {
    await writeFile(file, "A=1\n", "utf8");
    const { mode } = await stat(locked);
    await chmod(locked, 0o000);
    try {
      const res = await putEnv([e("A", "2")]);
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).toContain("nothing was changed");
      expect(text).not.toContain(BASE);
    } finally {
      await chmod(locked, mode);
    }
    expect(await readFile(file, "utf8")).toBe("A=1\n");
    expect(await readdir(dir)).toEqual([".env"]);
  });

  it("refuses a PUT whose kept and new lines exceed 1 MiB together", async () => {
    const contents = "#".repeat(ONE_MIB - 5) + "\n";
    await writeFile(file, contents, "utf8");
    // Exactly 1 MiB fits.
    expect((await putEnv([e("A", "1")])).status).toBe(200);
    expect((await stat(file)).size).toBe(ONE_MIB);
    const res = await putEnv([e("A", "22")]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/1 MiB/);
    expect((await stat(file)).size).toBe(ONE_MIB);
    expect(await getEntries()).toEqual([e("A", "1")]);
  });
});
