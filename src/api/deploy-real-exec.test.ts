/**
 * The processes the relay starts for an app, under the real exec.ts: real HTTP
 * routes, services, engine and git against a checkout under the OS temp
 * directory. docker is a shim on PATH and git a wrapper on PATH, and both
 * record the environment they were started with. A file of its own because the
 * other tests of these routes replace exec.ts for the whole module. The rows
 * with a submodule, at the end, run here because they need the real git.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { appendFile, chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as yaml from "js-yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { env } from "../config/env.js";
import { createMcpServer } from "../mcp/server.js";
import { createApp } from "../server.js";

const TIMEOUT_MS = 60_000;

function findBinary(name: string): string {
  try {
    return execFileSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

// Resolved before any test puts its stubs on PATH.
const REAL_GIT = findBinary("git");
const REAL_DOCKER = findBinary("docker");

function hasCompose(): boolean {
  if (!REAL_DOCKER) return false;
  try {
    execFileSync(REAL_DOCKER, ["compose", "version"], { stdio: "ignore", timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
}

// What the relay process has in its own environment while a test runs.
// DOCKER_HOST points at a closed loopback port, so that no docker call reaches
// a daemon, and git may only use local remotes.
const PROXY = "http://127.0.0.1:1";
const RELAY_PROCESS_ENV = {
  PORT: "8222",
  OPERATOR_SETTING: "relay-only",
  HTTPS_PROXY: PROXY,
  DOCKER_HOST: "tcp://127.0.0.1:1",
  GIT_ALLOW_PROTOCOL: "file",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const WITHHELD = ["AUTH_TOKEN", "PORT", "APPS_DIR", "OPERATOR_SETTING"];

const APP = "envdemo";
const COMPOSE = "docker compose -f docker-compose.yml";

interface Fixture {
  root: string;
  appsDir: string;
  appDir: string;
  records: string;
}

interface Child {
  argv: string;
  env: Record<string, string>;
  raw: string;
}

let fx: Fixture;
let savedEnv: NodeJS.ProcessEnv;
const savedAppsDir = env.APPS_DIR;

// A shell command that records, under `label`, the environment it runs in.
function recordingHook(label: string): string {
  return `{ echo '${label}'; env; } > '${join(fx.records, `child.${label.replaceAll(" ", "-")}`)}'`;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(REAL_GIT, args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "relay-test",
      GIT_AUTHOR_EMAIL: "relay-test@example.invalid",
      GIT_COMMITTER_NAME: "relay-test",
      GIT_COMMITTER_EMAIL: "relay-test@example.invalid",
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 20_000,
  }).trim();
}

async function writeExecutable(path: string, lines: string[]): Promise<void> {
  await writeFile(path, ["#!/bin/sh", ...lines, ""].join("\n"));
  await chmod(path, 0o755);
}

// The stubs on PATH. The docker shim answers what the engine asks, fails the
// health probe while `fail-health` exists, and on `up` has the real compose
// render the compose file in the environment the shim was given.
async function writeStubs(bin: string, records: string): Promise<void> {
  const record = (tool: string) => `{ printf '${tool} %s\\n' "$*"; env; } > "$(mktemp '${records}/child.XXXXXX')"`;
  await writeExecutable(join(bin, "git"), [record("git"), `exec '${REAL_GIT}' "$@"`]);
  await writeExecutable(join(bin, "docker"), [
    record("docker"),
    ...(hasCompose()
      ? [`case " $* " in *" up "*) '${REAL_DOCKER}' compose -f docker-compose.yml config > '${records}/rendered.yml' ;; esac`]
      : []),
    `case " $* " in`,
    `  *" --services "*) echo web ;;`,
    `  *" exec "*) [ -e '${records}/fail-health' ] && exit 1; echo HTTP_STATUS=200 ;;`,
    `  *" ps "*) echo abc123 ;;`,
    `esac`,
    "exit 0",
  ]);
}

// The app checkout, with two commits and a local bare repository as origin.
async function commitApp(relayYml: Record<string, unknown>): Promise<void> {
  const config = { name: APP, health: "/health", health_port: 3000, health_retries: 1, ...relayYml };
  // JSON is valid YAML.
  await writeFile(join(fx.appDir, ".relay.yml"), JSON.stringify(config));
  await writeFile(
    join(fx.appDir, "docker-compose.yml"),
    [
      "services:",
      "  web:",
      "    image: example/web",
      "    environment:",
      "      - AUTH_TOKEN",
      "      - INTERPOLATED_TOKEN=${AUTH_TOKEN}",
      "      - LISTEN_PORT=${PORT}",
      "",
    ].join("\n"),
  );
  await writeFile(join(fx.appDir, ".gitignore"), ".env\n");
  const origin = join(fx.root, "origin.git");
  git(fx.root, "init", "-q", "--bare", "-b", "main", origin);
  git(fx.appDir, "init", "-q", "-b", "main");
  git(fx.appDir, "add", "-A");
  git(fx.appDir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
  git(fx.appDir, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "second");
  git(fx.appDir, "remote", "add", "origin", origin);
  git(fx.appDir, "push", "-q", "origin", "main");
}

// A POST deploys with `force`: the fixture's compose file has no Traefik labels.
// A rollback accepts no `force`, so it POSTs an empty body instead.
async function api(
  method: string,
  path: string,
  body: unknown = method === "POST" ? (path === "deploy" ? { force: true } : {}) : undefined,
): Promise<Record<string, unknown>> {
  const res = await createApp().request(`/api/apps/${APP}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.AUTH_TOKEN}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await res.json()) as Record<string, unknown>;
  expect({ status: res.status, error: json.error }).toEqual({ status: 200, error: undefined });
  return json;
}

async function children(): Promise<Child[]> {
  const names = (await readdir(fx.records)).filter((name) => name.startsWith("child."));
  return Promise.all(
    names.map(async (name) => {
      const raw = await readFile(join(fx.records, name), "utf8");
      const [argv = "", ...lines] = raw.split("\n");
      const vars = lines.flatMap((line) => {
        const eq = line.indexOf("=");
        return eq > 0 ? [[line.slice(0, eq), line.slice(eq + 1)]] : [];
      });
      return { argv, raw, env: Object.fromEntries(vars) as Record<string, string> };
    }),
  );
}

beforeEach(async () => {
  savedEnv = { ...process.env };
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-relay-real-exec-")));
  const appsDir = join(root, "apps");
  fx = { root, appsDir, appDir: join(appsDir, APP), records: join(root, "records") };
  const bin = join(root, "bin");
  await mkdir(fx.appDir, { recursive: true });
  await mkdir(fx.records);
  await mkdir(bin);
  await writeStubs(bin, fx.records);
  Object.assign(process.env, RELAY_PROCESS_ENV, { APPS_DIR: appsDir, PATH: `${bin}:${process.env.PATH}` });
  (env as { APPS_DIR: string }).APPS_DIR = appsDir;
});

afterEach(async () => {
  for (const name of Object.keys(process.env)) {
    if (!(name in savedEnv)) delete process.env[name];
  }
  Object.assign(process.env, savedEnv);
  (env as { APPS_DIR: string }).APPS_DIR = savedAppsDir;
  await rm(fx.root, { recursive: true, force: true });
});

interface Flow {
  name: string;
  relayYml: () => Record<string, unknown>;
  failHealth?: boolean;
  request: [method: string, path: string];
  /** Argument lines the flow must have started, each with how often. */
  started: [prefix: string, times: number][];
}

const FLOWS: Flow[] = [
  {
    name: "a deploy with hooks",
    relayYml: () => ({ pre_update: [recordingHook("hook pre_update")], post_update: [recordingHook("hook post_update")] }),
    request: ["POST", "deploy"],
    started: [
      ["hook pre_update", 1],
      ["git -c branch.main.mergeoptions= pull --no-recurse-submodules --no-autostash --ff-only --no-rebase --strategy=recursive origin ", 1],
      [`${COMPOSE} build`, 1],
      [`${COMPOSE} up -d`, 1],
      ["hook post_update", 1],
    ],
  },
  {
    name: "a deploy with a custom command",
    relayYml: () => ({ command: recordingHook("hook command") }),
    request: ["POST", "deploy"],
    started: [
      ["hook command", 1],
      [`${COMPOSE} exec`, 1],
    ],
  },
  {
    name: "a deploy that rolls back by itself",
    relayYml: () => ({ rollback: true }),
    failHealth: true,
    request: ["POST", "deploy"],
    started: [
      ["git reset --no-recurse-submodules --hard", 1],
      [`${COMPOSE} build`, 2],
      [`${COMPOSE} up -d`, 2],
    ],
  },
  {
    name: "a requested rollback",
    relayYml: () => ({}),
    request: ["POST", "rollback"],
    started: [
      ["git reset --no-recurse-submodules --hard ", 1],
      [`${COMPOSE} build`, 1],
      [`${COMPOSE} up -d`, 1],
    ],
  },
  {
    name: "a logs request",
    relayYml: () => ({}),
    request: ["GET", "logs"],
    started: [[`${COMPOSE} logs`, 1]],
  },
];

describe("the environment of the processes the relay starts", { timeout: TIMEOUT_MS }, () => {
  it.each(FLOWS)("$name: no child sees the relay's own settings", async (flow) => {
    await commitApp(flow.relayYml());
    if (flow.failHealth) await writeFile(join(fx.records, "fail-health"), "");

    await api(...flow.request);

    const started = await children();
    for (const [prefix, times] of flow.started) {
      expect({ prefix, times: started.filter((c) => c.argv.startsWith(prefix)).length }).toEqual({ prefix, times });
    }
    expect(
      started.map((c) => ({
        argv: c.argv,
        withheld: WITHHELD.filter((name) => name in c.env),
        token: c.raw.includes(env.AUTH_TOKEN),
        proxy: c.env.HTTPS_PROXY,
      })),
    ).toEqual(started.map((c) => ({ argv: c.argv, withheld: [], token: false, proxy: PROXY })));
  });

  it("compose renders the app's own values for variable names the relay also uses", async (context) => {
    if (!hasCompose()) context.skip("`docker compose version` fails on this machine");
    await commitApp({});
    await api("PUT", "env", {
      entries: [
        { key: "AUTH_TOKEN", value: "app-own-value" },
        { key: "PORT", value: "3000" },
      ],
    });

    await api("POST", "deploy");

    const rendered = yaml.load(await readFile(join(fx.records, "rendered.yml"), "utf8")) as {
      services: { web: { environment: Record<string, string> } };
    };
    expect(rendered.services.web.environment).toEqual({
      AUTH_TOKEN: "app-own-value",
      INTERPOLATED_TOKEN: "app-own-value",
      LISTEN_PORT: "3000",
    });
  });
});

// The app of commitApp with a submodule at vendor/lib, pushed. A copy of the
// library's git directory is kept from before any later library commit.
const SUBMODULE = "vendor/lib";

async function addSubmodule(): Promise<void> {
  await commitApp({});
  const lib = join(fx.root, "lib");
  git(fx.root, "init", "-q", "-b", "main", lib);
  await writeFile(join(lib, "lib.txt"), "one\n");
  git(lib, "add", "-A");
  git(lib, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "lib one");
  await cp(join(lib, ".git"), join(fx.root, "lib-git-copy"), { recursive: true });

  // Traefik labels, so that a deploy passes the pre-flight without `force`.
  await appendFile(join(fx.appDir, "docker-compose.yml"), "    labels:\n      - traefik.enable=true\n");
  await writeFile(join(fx.appDir, "notes.txt"), "committed\n");
  git(fx.appDir, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", lib, SUBMODULE);
  git(fx.appDir, "add", "-A");
  git(fx.appDir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "add submodule");
  git(fx.appDir, "push", "-q", "origin", "main");
}

// Somebody else pushes a commit that moves the submodule to a new library commit.
async function pushPointerMove(label: string): Promise<string> {
  const lib = join(fx.root, "lib");
  await writeFile(join(lib, "lib.txt"), `${label}\n`);
  git(lib, "-c", "commit.gpgsign=false", "commit", "-q", "-am", label);
  const pusher = join(fx.root, `pusher-${label}`);
  git(fx.root, "clone", "-q", join(fx.root, "origin.git"), pusher);
  git(pusher, "update-index", "--cacheinfo", `160000,${git(lib, "rev-parse", "HEAD")},${SUBMODULE}`);
  git(pusher, "-c", "commit.gpgsign=false", "commit", "-q", "-m", `move to ${label}`);
  git(pusher, "push", "-q", "origin", "main");
  return git(pusher, "rev-parse", "HEAD");
}

type Program = "fsmonitor" | "uploadpack";

// The submodule's `.git` file becomes a git directory of its own, whose
// configuration names two programs. Each only leaves a file behind.
async function plantRepository(): Promise<void> {
  const gitDir = join(fx.appDir, SUBMODULE, ".git");
  await rm(gitDir);
  await cp(join(fx.root, "lib-git-copy"), gitDir, { recursive: true });
  for (const [key, program] of [["core.fsmonitor", "fsmonitor"], ["remote.origin.uploadpack", "uploadpack"]] as const) {
    const path = join(fx.root, `program-${program}`);
    await writeExecutable(path, [`: > '${join(fx.root, `ran.${program}`)}'`, "exit 1"]);
    git(fx.appDir, "config", "-f", join(gitDir, "config"), key, path);
  }
  git(fx.appDir, "config", "-f", join(gitDir, "config"), "remote.origin.url", join(fx.root, "lib"));
  git(fx.appDir, "config", "-f", join(gitDir, "config"), "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
}

/** The planted programs that have run since the last call. */
async function programsRun(): Promise<string[]> {
  const ran = (await readdir(fx.root)).filter((name) => name.startsWith("ran.")).sort();
  await Promise.all(ran.map((name) => rm(join(fx.root, name))));
  return ran.map((name) => name.slice("ran.".length));
}

/** The programs one git call runs in a copy of the checkout. */
async function programsRunInACopy(args: string[]): Promise<string[]> {
  const copy = join(fx.root, "copy");
  await cp(fx.appDir, copy, { recursive: true });
  try {
    git(copy, ...args);
  } catch {
    // The planted programs fail, and git may fail with them.
  }
  await rm(copy, { recursive: true, force: true });
  return programsRun();
}

interface Report {
  checks: { name: string; passed: boolean; message: string }[];
}

async function preflightByRoute(): Promise<Report> {
  return (await api("GET", "preflight")) as unknown as Report;
}

async function preflightByTool(): Promise<Report> {
  const server = createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    const result = (await client.callTool({ name: "relay_preflight", arguments: { app: APP } })) as {
      content: { text: string }[];
    };
    return JSON.parse(result.content[0]!.text) as Report;
  } finally {
    await client.close();
  }
}

function gitClean(report: Report) {
  const check = report.checks.find((c) => c.name === "git_clean");
  return { passed: check?.passed, message: check?.message };
}

const CLEAN = { passed: true, message: "Working tree clean" };

interface PlantedRow {
  name: string;
  /** Lines of the relay user's own git configuration. */
  gitConfig?: string;
  /** The checkout has pulled the pointer move before the request. */
  pulled?: boolean;
  modified?: boolean;
  /** The same git call without the option under test, and the program it runs. */
  without: string[];
  runs: Program;
  request: (pushed: string) => Promise<void>;
}

const PLANTED: PlantedRow[] = [
  {
    name: "the pre-flight route",
    without: ["status", "--porcelain"],
    runs: "fsmonitor",
    request: async () => expect(gitClean(await preflightByRoute())).toEqual(CLEAN),
  },
  {
    name: "the MCP tool relay_preflight",
    without: ["status", "--porcelain"],
    runs: "fsmonitor",
    request: async () => expect(gitClean(await preflightByTool())).toEqual(CLEAN),
  },
  {
    name: "a deploy that pulls a moved submodule pointer",
    without: ["pull", "origin", "refs/heads/main"],
    runs: "uploadpack",
    request: async (pushed) => {
      expect(await api("POST", "deploy", {})).toMatchObject({ result: { success: true, commitAfter: pushed } });
    },
  },
  {
    name: "a forced deploy over a modified file, with merge.autoStash set",
    gitConfig: "[merge]\n\tautoStash = true\n",
    modified: true,
    without: ["pull", "--no-recurse-submodules", "origin", "refs/heads/main"],
    runs: "fsmonitor",
    request: async (pushed) => {
      expect(await api("POST", "deploy")).toMatchObject({ result: { success: true, commitAfter: pushed } });
      expect(await readFile(join(fx.appDir, "notes.txt"), "utf8")).toBe("local\n");
    },
  },
  {
    name: "a requested rollback, with submodule.recurse set",
    gitConfig: "[submodule]\n\trecurse = true\n",
    pulled: true,
    without: ["reset", "--hard", "HEAD~1"],
    runs: "fsmonitor",
    request: async (pushed) => {
      const before = git(fx.appDir, "rev-parse", `${pushed}~1`);
      expect(await api("POST", "rollback")).toMatchObject({ success: true, commitAfter: before });
    },
  },
];

describe("a checkout with a submodule", { timeout: TIMEOUT_MS }, () => {
  it.each(PLANTED)("a repository of its own in the submodule directory is not entered by $name", async (row) => {
    await addSubmodule();
    const pushed = await pushPointerMove("two");
    if (row.pulled) git(fx.appDir, "pull", "-q", "origin", "main");
    await plantRepository();
    if (row.gitConfig) {
      process.env.GIT_CONFIG_GLOBAL = join(fx.root, "gitconfig");
      await writeFile(process.env.GIT_CONFIG_GLOBAL, row.gitConfig);
    }
    if (row.modified) await writeFile(join(fx.appDir, "notes.txt"), "local\n");
    expect(await programsRunInACopy(row.without)).toContain(row.runs);

    await row.request(pushed);

    expect(await programsRun()).toEqual([]);
  });

  // Both sides moved the pointer, and the nested repository is a partial clone:
  // to merge or rebase the two, git has to fetch the pointed-at commits there.
  it.each([
    { key: "pull.rebase", gitConfig: "[pull]\n\trebase = true\n" },
    { key: "pull.ff", gitConfig: "[pull]\n\tff = true\n" },
  ])("a diverged checkout fails the deploy without entering the submodule, with $key set", async ({ gitConfig }) => {
    await addSubmodule();
    const lib = join(fx.root, "lib");
    await writeFile(join(lib, "lib.txt"), "local\n");
    git(lib, "-c", "commit.gpgsign=false", "commit", "-q", "-am", "local");
    git(fx.appDir, "update-index", "--cacheinfo", `160000,${git(lib, "rev-parse", "HEAD")},${SUBMODULE}`);
    git(fx.appDir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "local move");
    const local = git(fx.appDir, "rev-parse", "HEAD");
    await pushPointerMove("two");
    await plantRepository();
    const nested = join(fx.appDir, SUBMODULE, ".git", "config");
    for (const [key, value] of [
      ["core.repositoryformatversion", "1"],
      ["extensions.partialclone", "origin"],
      ["remote.origin.promisor", "true"],
    ] as const) {
      git(fx.appDir, "config", "-f", nested, key, value);
    }
    process.env.GIT_CONFIG_GLOBAL = join(fx.root, "gitconfig");
    await writeFile(process.env.GIT_CONFIG_GLOBAL, gitConfig);
    expect(await programsRunInACopy(["pull", "--no-recurse-submodules", "--no-autostash", "origin", "refs/heads/main"])).toContain(
      "uploadpack",
    );

    const answer = (await api("POST", "deploy", {})) as { result: { success: boolean; steps: { name: string; status: string }[] } };

    expect(answer.result.success).toBe(false);
    expect(answer.result.steps.at(-1)).toMatchObject({ name: "git pull", status: "failure" });
    expect(git(fx.appDir, "rev-parse", "HEAD")).toBe(local);
    expect(await programsRun()).toEqual([]);
  });

  it("the pre-flight reports a modified tracked file of the checkout itself as dirty", async () => {
    await addSubmodule();
    await writeFile(join(fx.appDir, "notes.txt"), "local\n");

    expect(gitClean(await preflightByRoute())).toEqual({ passed: false, message: "Uncommitted changes detected" });
  });

  it("an intact submodule stays at its commit and does not stop the next deploy", async () => {
    await addSubmodule();
    const checkedOut = git(join(fx.appDir, SUBMODULE), "rev-parse", "HEAD");

    for (const label of ["two", "three"]) {
      const pushed = await pushPointerMove(label);
      expect(await api("POST", "deploy", {})).toMatchObject({ result: { success: true, commitAfter: pushed } });
      expect(git(join(fx.appDir, SUBMODULE), "rev-parse", "HEAD")).toBe(checkedOut);
    }
  });
});
