/**
 * The start file (index.ts) as a service manager runs it: compiled with the
 * build's tsconfig into a scratch directory and started with node in a child
 * process. A new file, because no other suite starts the relay as a process:
 * the choice by role, what the metrics role loads and the exit on a listen
 * error only show there. A module hook writes every module the child loads to
 * a file.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const TOKEN = "start-file-token-".repeat(2);
const AUTH = { Authorization: `Bearer ${TOKEN}` };

let dir = "";
let dist = "";
let runs = 0;
const children: ChildProcess[] = [];

beforeAll(() => {
  mkdirSync(".ap-logs", { recursive: true });
  dir = mkdtempSync(resolve(".ap-logs", "start-"));
  dist = join(dir, "dist");
  execFileSync(process.execPath, [
    resolve("node_modules/typescript/bin/tsc"),
    "-p",
    "tsconfig.build.json",
    "--outDir",
    dist,
  ]);
  // The child's whole PATH: neither docker nor git is on it.
  mkdirSync(join(dir, "empty-bin"));
  writeFileSync(
    join(dir, "register.mjs"),
    'import { register } from "node:module";\nregister("./hooks.mjs", import.meta.url);\n',
  );
  writeFileSync(
    join(dir, "hooks.mjs"),
    `import { appendFileSync } from "node:fs";
export async function load(url, context, nextLoad) {
  appendFileSync(process.env.LOADED_MODULES_LOG, url + "\\n");
  return nextLoad(url, context);
}
`,
  );
}, 60_000);

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const closed = new Promise((done) => child.once("close", done));
    child.kill("SIGKILL");
    await closed;
  }
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  return port;
}

function startRelay(vars: Record<string, string>) {
  const log = join(dir, `loaded-${runs++}.log`);
  const child = spawn(
    process.execPath,
    ["--import", pathToFileURL(join(dir, "register.mjs")).href, join(dist, "index.js")],
    {
      cwd: dir,
      env: { PATH: join(dir, "empty-bin"), AUTH_TOKEN: TOKEN, LOADED_MODULES_LOG: log, ...vars },
      timeout: 15_000,
      killSignal: "SIGKILL",
    },
  );
  children.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise<number | null>((done) => child.once("close", (code) => done(code)));
  // Started: the address line, which both roles print, is complete.
  const started = new Promise<void>((done, fail) => {
    child.stdout.on("data", () => {
      if (/Address: .*\n/.test(stdout)) done();
    });
    void exited.then((code) => fail(new Error(`relay exited with ${code}: ${stderr}`)));
  });
  started.catch(() => {});
  return {
    started,
    exited,
    output: () => stdout + stderr,
    stderr: () => stderr,
    /** The project's own modules the child loaded, relative to the build. */
    loaded: () => {
      const root = `${pathToFileURL(dist).href}/`;
      return readFileSync(log, "utf8")
        .split("\n")
        .filter((url) => url.startsWith(root))
        .map((url) => url.slice(root.length));
    },
  };
}

/** What the metrics role must not load: deploy, MCP and app service modules. */
const FORBIDDEN_IN_METRICS = /^(deploy\/|mcp\/|services\/(?!system\.js$|cpu\.js$)|api\/routes\.js$|server\.js$)/;

const MARKER = ".relay-deploy-demo.7c1f.json";
const MARKER_TEXT = JSON.stringify({
  app: "demo",
  commitBefore: "abc123",
  startedAt: "2000-01-01T00:00:00.000Z",
  phase: "pre_update",
});

describe("start file: metrics role", () => {
  it.each(["a directory that does not exist", "a directory with the marker of an unfinished deploy"])(
    "starts without docker and git, leaves APPS_DIR (%s) alone and loads no deploy module",
    async (appsDirKind) => {
      const appsDir = join(dir, `apps-${runs}`);
      const planted = appsDirKind.includes("marker");
      if (planted) {
        mkdirSync(appsDir);
        writeFileSync(join(appsDir, MARKER), MARKER_TEXT);
      }
      const port = await freePort();
      const relay = startRelay({ RELAY_ROLE: "metrics", LISTEN_HOST: "127.0.0.1", PORT: String(port), APPS_DIR: appsDir });
      await relay.started;

      const url = `http://127.0.0.1:${port}`;
      const health = (await (await fetch(`${url}/api/health`, { headers: AUTH })).json()) as Record<string, unknown>;
      expect(health.role).toBe("metrics");
      expect(health.platform).toBe(process.platform);
      expect((await fetch(`${url}/api/system`, { headers: AUTH })).status).toBe(200);
      expect((await fetch(`${url}/api/apps`, { headers: AUTH })).status).toBe(404);

      expect(relay.output()).toContain("Role: metrics\n");
      expect(relay.output()).toContain("Address: 127.0.0.1\n");
      expect(relay.output()).not.toContain(TOKEN);
      expect(relay.output()).not.toContain("MCP");

      const loaded = relay.loaded();
      expect(loaded).toEqual(expect.arrayContaining(["index.js", "metrics-server.js", "services/system.js"]));
      expect(loaded.filter((file) => FORBIDDEN_IN_METRICS.test(file))).toEqual([]);

      if (planted) {
        expect(readdirSync(appsDir)).toEqual([MARKER]);
        expect(readFileSync(join(appsDir, MARKER), "utf8")).toBe(MARKER_TEXT);
      } else {
        expect(existsSync(appsDir)).toBe(false);
      }
    },
    20_000,
  );
});

describe("start file: full role", () => {
  const ALL_INTERFACES = /^(::|0\.0\.0\.0)$/;

  it.each<[string, Record<string, string>, RegExp]>([
    ["RELAY_ROLE and LISTEN_HOST unset", {}, ALL_INTERFACES],
    ["both empty", { RELAY_ROLE: "", LISTEN_HOST: "" }, ALL_INTERFACES],
    ["RELAY_ROLE=full and a LISTEN_HOST", { RELAY_ROLE: "full", LISTEN_HOST: "127.0.0.1" }, /^127\.0\.0\.1$/],
  ])(
    "serves the full relay with %s",
    async (_name, vars, address) => {
      const appsDir = join(dir, `apps-${runs}`);
      mkdirSync(appsDir);
      const port = await freePort();
      const relay = startRelay({ ...vars, PORT: String(port), APPS_DIR: appsDir });
      await relay.started;

      const apps = await fetch(`http://127.0.0.1:${port}/api/apps`, { headers: AUTH });
      expect(await apps.json()).toEqual({ apps: [] });
      expect(/Address: (.*)\n/.exec(relay.output())?.[1]).toMatch(address);
      expect(relay.output()).toContain("Role: full\n");
      expect(relay.output()).not.toContain(TOKEN);
      // Also the proof that the hook sees the modules the metrics role must not load.
      expect(relay.loaded()).toEqual(expect.arrayContaining(["server.js", "deploy/engine.js", "mcp/server.js"]));
    },
    20_000,
  );
});

describe("start file: a start that cannot work", () => {
  it.each<[Record<string, string>, string]>([
    [{ RELAY_ROLE: "metrics" }, "LISTEN_HOST is required"],
    [{ RELAY_ROLE: "m3trics-typo", LISTEN_HOST: "127.0.0.1" }, "RELAY_ROLE must be"],
  ])(
    "stops with %o",
    async (vars, message) => {
      // A free port and a scratch APPS_DIR: a relay that starts anyway stays off the real ones.
      const relay = startRelay({ ...vars, PORT: String(await freePort()), APPS_DIR: join(dir, `apps-${runs}`) });
      expect(await relay.exited).toBe(1);
      expect(relay.stderr()).toContain(message);
      expect(relay.output()).not.toContain("m3trics-typo");
      expect(relay.output()).not.toContain(TOKEN);
      expect(relay.output()).not.toContain("listening on");
    },
    20_000,
  );

  it.each<[string, string, Record<string, string>]>([
    ["an address the host does not have", "EADDRNOTAVAIL", { RELAY_ROLE: "metrics", LISTEN_HOST: "192.0.2.1" }],
    ["a port in use", "EADDRINUSE", { LISTEN_HOST: "127.0.0.1" }],
  ])(
    "exits with an error line on %s",
    async (_name, code, vars) => {
      const holder = createServer();
      await new Promise<void>((done) => holder.listen(0, "127.0.0.1", done));
      try {
        const { port } = holder.address() as AddressInfo;
        const relay = startRelay({ ...vars, PORT: String(port), APPS_DIR: join(dir, `apps-${runs}`) });
        expect(await relay.exited).toBe(1);
        expect(relay.stderr()).toMatch(new RegExp(`^\\[relay\\] cannot listen: listen ${code}.*$`, "m"));
        expect(relay.output()).not.toContain(TOKEN);
      } finally {
        await new Promise((done) => holder.close(done));
      }
    },
    20_000,
  );
});
