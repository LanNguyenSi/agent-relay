import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isAuthorized } from "../config/auth.js";
import {
  API_MAX_BODY_BYTES,
  ENV_MAX_ENTRIES,
  ENV_MAX_KEY,
  ENV_MAX_VALUE,
  ENV_PUT_MAX_BODY_BYTES,
  bodyLimitFor,
} from "./body-limit.js";
import { getRelayRevision, RELAY_VERSION } from "../config/version.js";
import { loadHeadRelayConfig, RelayConfigError } from "../config/relay.js";
import * as apps from "../services/apps.js";
import * as appEnv from "../services/env.js";
import { recordDeploy, getHistory } from "../services/history.js";
import { isValidDeployId } from "../services/deploy-id.js";
import { readCpuUsage } from "../services/cpu.js";
import { runShell } from "../deploy/exec.js";

export const api = new Hono();

/**
 * Interval of the SSE comment line (`: ping`) the `stream=true` deploy sends
 * while the deploy runs. A single step can stay silent for minutes, and a
 * reverse proxy with an idle/read timeout (nginx `proxy_read_timeout` is 60 s
 * by default) would drop the connection before `done` ships.
 */
export const SSE_HEARTBEAT_INTERVAL_MS = 15_000;

let sseHeartbeatIntervalMs = SSE_HEARTBEAT_INTERVAL_MS;

/** Test hook: shorten the heartbeat interval. Call without an argument to restore the default. */
export function setSseHeartbeatIntervalForTests(ms?: number): void {
  sseHeartbeatIntervalMs = ms ?? SSE_HEARTBEAT_INTERVAL_MS;
}

const DEPLOY_ID_RULE = "deployId must be 1-128 characters from [A-Za-z0-9._:-]";

type DeployIdResult = { ok: true; deployId: string | undefined } | { ok: false; error: string };

/**
 * Read the optional caller-supplied deploy id from the X-Deploy-Id header and
 * the `deployId` body field. Either may be given; if both are, they must match.
 * Runs before anything is deployed, so an invalid id is a 400 with no side effect.
 */
function resolveDeployId(headerValue: string | undefined, body: unknown): DeployIdResult {
  const bodyValue =
    body !== null && typeof body === "object" ? (body as Record<string, unknown>).deployId : undefined;
  if (headerValue !== undefined && !isValidDeployId(headerValue)) {
    return { ok: false, error: `Invalid X-Deploy-Id header: ${DEPLOY_ID_RULE}` };
  }
  if (bodyValue !== undefined && !isValidDeployId(bodyValue)) {
    return { ok: false, error: `Invalid deployId in body: ${DEPLOY_ID_RULE}` };
  }
  if (headerValue !== undefined && bodyValue !== undefined && headerValue !== bodyValue) {
    return { ok: false, error: "X-Deploy-Id header and body deployId differ; send one or make them match" };
  }
  return { ok: true, deployId: headerValue ?? (bodyValue as string | undefined) };
}

type BranchResult = { ok: true; branch?: string } | { ok: false; error: string };

/** Validate the optional `branch` body field the same way the deploy service does. */
function resolveBranch(body: unknown): BranchResult {
  const branch =
    body !== null && typeof body === "object" ? (body as Record<string, unknown>).branch : undefined;
  if (!branch) return { ok: true }; // absent or empty: the engine uses the checked-out branch
  if (typeof branch !== "string") return { ok: false, error: "Invalid branch name" };
  try {
    return { ok: true, branch: apps.validateBranch(branch) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid branch name" };
  }
}

type BodyResult = { ok: true; body: Record<string, unknown> } | { ok: false; error: string };

/**
 * Body keys each operation route accepts. A key outside its route's list is
 * refused: a typo, or a field meant for the other route, must not silently read
 * as absent and start the wrong operation.
 */
const DEPLOY_BODY_KEYS = ["branch", "force", "deployId"];
const ROLLBACK_BODY_KEYS = ["to_commit", "deployId"];

/**
 * Read the deploy or rollback body once, before the deploy id is resolved, a
 * lock is taken or a stream opens, so a refusal starts nothing. An empty or
 * whitespace-only body is an empty object. Invalid JSON is refused: a plain
 * `c.req.json()` catch hid a syntax error as an empty body and let the operation
 * run. A JSON value that is not an object keeps the existing answer, and a key
 * the route does not know is refused by name. `Object.keys` lists an own
 * `__proto__`, so one is refused like any other unknown key. The types of the
 * accepted values are not checked here (branch by resolveBranch, the rest
 * downstream, as before).
 */
async function readOperationBody(c: Context, allowedKeys: readonly string[]): Promise<BodyResult> {
  const text = await c.req.text();
  if (text.trim().length === 0) return { ok: true, body: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "Invalid JSON body" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  const body = parsed as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (!allowedKeys.includes(key)) return { ok: false, error: `Unknown body key: "${key}"` };
  }
  return { ok: true, body };
}

// ── Auth middleware ─────────────────────────────────────────────────────────
api.use("*", async (c, next) => {
  const auth = c.req.header("Authorization");
  if (!isAuthorized(auth)) {
    return c.json({ error: "unauthorized" }, 401);
  }
  return next();
});

// Body cap, registered AFTER auth on purpose: for a chunked body (no
// Content-Length) bodyLimit buffers the stream up to the limit before
// next(), so registering it before auth would let an unauthenticated
// client pin up to the cap per open connection before the 401. After auth,
// an unauthorized request is answered before any of its body is read, and an
// authorized oversized body is answered with 413 JSON before a route
// handler parses it. Every route gets 1 MiB except the env PUT, which has its
// own cap derived from its per-field limits (see ./body-limit.ts).
const tooLarge = (c: Context) => c.json({ error: "Request body too large" }, 413);
const smallBodyLimit = bodyLimit({ maxSize: API_MAX_BODY_BYTES, onError: tooLarge });
const envPutBodyLimit = bodyLimit({ maxSize: ENV_PUT_MAX_BODY_BYTES, onError: tooLarge });
api.use("*", (c, next) =>
  bodyLimitFor(c.req.method, c.req.path) === ENV_PUT_MAX_BODY_BYTES
    ? envPutBodyLimit(c, next)
    : smallBodyLimit(c, next),
);

// ── GET /api/health ─────────────────────────────────────────────────────────
api.get("/health", (c) => {
  return c.json({ status: "ok", version: RELAY_VERSION, revision: getRelayRevision(), uptime: process.uptime() });
});

// ── GET /api/system — host CPU/RAM/Disk metrics ────────────────────────────

/**
 * Per-command timeout for the `free` and `df` shell pipelines. They run
 * through `runShell` (execFile based) instead of `execSync`: a synchronous
 * child process inside this async handler would block the event loop for up
 * to its timeout, stalling every other request (deploys, health, MCP).
 * `runShell` reports a killed process with a non-zero `exitCode`, which maps
 * to the same 500 the old throw-on-timeout path produced.
 */
const SYSTEM_CMD_TIMEOUT_MS = 5_000;

api.get("/system", async (c) => {
  try {
    const [cpu, mem, disk] = await Promise.all([
      readCpuUsage(),
      // runShell: fixed command strings chosen here, no external input (trust boundary: docs/okf/exec-trust-boundary.md)
      runShell(`free -m | awk '/Mem:/{printf "%d %d", $3, $2}'`, process.cwd(), { timeoutMs: SYSTEM_CMD_TIMEOUT_MS }),
      runShell(`df -h / | awk 'NR==2{printf "%s %s %s", $3, $2, $5}'`, process.cwd(), { timeoutMs: SYSTEM_CMD_TIMEOUT_MS }),
    ]);
    if (mem.exitCode !== 0 || disk.exitCode !== 0) {
      return c.json({ error: "Failed to collect system metrics" }, 500);
    }

    const memOut = mem.stdout.trim().split(" ");
    const diskOut = disk.stdout.trim().split(" ");
    return c.json({
      cpu: { usage: cpu },
      memory: { usedMb: parseInt(memOut[0]) || 0, totalMb: parseInt(memOut[1]) || 0 },
      disk: { used: diskOut[0] || "?", total: diskOut[1] || "?", percent: diskOut[2] || "?" },
      uptime: process.uptime(),
    });
  } catch {
    return c.json({ error: "Failed to collect system metrics" }, 500);
  }
});

// ── GET /api/apps ───────────────────────────────────────────────────────────
api.get("/apps", async (c) => {
  return c.json({ apps: await apps.listApps() });
});

// ── GET /api/apps/:name ────────────────────────────────────────────────────
api.get("/apps/:name", async (c) => {
  try {
    const detail = await apps.getAppDetail(c.req.param("name"));
    const recentDeploys = await getHistory(c.req.param("name"));
    return c.json({ app: { ...detail, recentDeploys: recentDeploys.slice(0, 10) } });
  } catch (err) {
    if (err instanceof RelayConfigError) return c.json({ error: err.message }, 404);
    throw err;
  }
});

// ── POST /api/apps/:name/deploy ────────────────────────────────────────────
api.post("/apps/:name/deploy", async (c) => {
  const name = c.req.param("name");
  const read = await readOperationBody(c, DEPLOY_BODY_KEYS);
  if (!read.ok) return c.json({ error: read.error }, 400);
  const body = read.body;
  const stream = c.req.query("stream") === "true";
  const idResult = resolveDeployId(c.req.header("X-Deploy-Id"), body);
  if (!idResult.ok) return c.json({ error: idResult.error }, 400);
  // Pass the id only when one was supplied, so records without it stay unchanged.
  const deployIdArg = idResult.deployId === undefined ? [] : [idResult.deployId];

  // Reject a malformed branch before anything is deployed or a stream opens,
  // so both paths return 400 instead of a 500 / an SSE error after a 200.
  const branchResult = resolveBranch(body);
  if (!branchResult.ok) return c.json({ error: branchResult.error }, 400);

  // SSE streaming mode
  if (stream) {
    // Resolve the app config BEFORE opening the SSE stream. Once the stream is
    // open the response headers are already flushed at 200, so a RelayConfigError
    // thrown inside ReadableStream's async `start()` callback can only ever
    // reach the INNER catch below and surface as an SSE `error` event — the
    // outer try/catch that used to wrap `new Response(...)` was unreachable
    // dead code, since nothing in the synchronous part of stream construction
    // throws. Doing the same config resolution `deployAppStreaming` does
    // internally (safeAppDir + loadHeadRelayConfig) up front lets an unknown app,
    // an invalid or an uncommitted config return the 404 the non-stream path returns.
    //
    // The shared operation lock is taken in the same synchronous tick as the
    // conflict check, before the config awaits below: acquireOperationEntry
    // performs the check itself (it runs assertOperationAllowed first), so
    // there is no gap between "is a self-update active?" and "the lock is
    // mine". A self-update that arrives while this handler awaits
    // safeAppDir/loadHeadRelayConfig therefore finds the lock held and is refused
    // with 409 by POST /api/self-update, instead of slipping into the old
    // check-then-act gap and surfacing only later as an SSE `error` event
    // once deploy() takes its own lock. This route-level hold is shared like
    // deploy()'s own (shared acquires stack, so parallel deploys of
    // different apps still do not block each other) and is released on every
    // exit: the config-phase catch (404/409 return or rethrow) and the
    // stream's finally. A client cancel is NOT an exit: the deploy keeps
    // running to its end, cancel() only stops sends, and the finally
    // releases the lock once it settles. An acquire conflict is a 409.
    //
    // The entry itself (not only its release) is kept and handed down:
    // deploy() takes a second entry for itself, and the post-deploy
    // build-cache prune gates on "some operation other than mine holds the
    // lock" by entry identity, so it has to recognise this route's entry as
    // this deploy's own (DeployOptions.heldOperation). Without it every
    // stream deploy would record the prune as `skipped`.
    let releaseStreamLock: (() => void) | undefined;
    let heldOperation: apps.ActiveOperation | undefined;
    try {
      const lock = apps.acquireOperationEntry("deploy", name);
      heldOperation = lock.entry;
      releaseStreamLock = lock.release;
      const dir = await apps.safeAppDir(name); await loadHeadRelayConfig(dir);
      // After the config load, so an unknown app stays a 404.
      if (branchResult.branch) await apps.assertBranchOnRemote(dir, branchResult.branch);
    } catch (err) {
      releaseStreamLock?.();
      if (err instanceof RelayConfigError) return c.json({ error: err.message }, 404);
      if (err instanceof apps.UnknownBranchError) return c.json({ error: err.message }, 400);
      if (err instanceof apps.DeployConflictError) return c.json({ error: err.message }, 409); throw err;
    }
    let cancelled = false;
    let stopHeartbeat: (() => void) | undefined;
    return new Response(
      new ReadableStream({
        async start(controller) {
          const encoder = new TextEncoder();
          function send(event: string, data: unknown) {
            if (cancelled) return;
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          }

          // A comment line, not an event: SSE consumers ignore it, so clients
          // that switch on event names are unaffected.
          let finished = false;
          const heartbeat = setInterval(() => {
            if (cancelled || finished) return;
            controller.enqueue(encoder.encode(": ping\n\n"));
          }, sseHeartbeatIntervalMs);
          stopHeartbeat = () => clearInterval(heartbeat);

          try {
            const result = await apps.deployAppStreaming(
              name,
              {
                branch: body.branch as string | undefined,
                force: body.force as boolean | undefined,
                heldOperation,
              },
              (step) => send("step", step),
            );

            if ("blocked" in result && result.blocked) {
              send("blocked", result.preflight);
            } else {
              const { historyWarning } = await recordDeploy(name, result, "api", ...deployIdArg);
              send("done", historyWarning ? { ...result, historyWarning } : result);
            }
          } catch (err) {
            send("error", { message: err instanceof Error ? err.message : String(err) });
          } finally {
            finished = true;
            clearInterval(heartbeat);
            releaseStreamLock?.();
          }
          if (!cancelled) controller.close();
        },
        cancel() {
          // Client hung up: stop send() from enqueuing into the cancelled
          // controller and skip close(). The route-side lock is NOT released
          // here: the deploy keeps running to its end, and the stream's
          // finally releases it once the deploy settles.
          cancelled = true;
          stopHeartbeat?.();
        },
      }),
      {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
          // Tells nginx not to buffer this response, so pings and events
          // reach the client without operator config.
          "X-Accel-Buffering": "no",
        },
      },
    );
  }

  // Regular mode (existing behavior)
  try {
    const result = await apps.deployApp(name, {
      branch: body.branch as string | undefined,
      force: body.force as boolean | undefined,
    });
    if ("blocked" in result && result.blocked) {
      // Wrap the blocked result under `result` so the non-streaming response
      // shape matches the happy path ({ deploy, result }). Clients can branch
      // on `body.result.blocked` instead of two divergent top-level shapes.
      return c.json({ result });
    }
    const { record, historyWarning } = await recordDeploy(name, result, "api", ...deployIdArg);
    return c.json(historyWarning ? { deploy: record, result, historyWarning } : { deploy: record, result });
  } catch (err) {
    if (err instanceof RelayConfigError) return c.json({ error: err.message }, 404);
    if (err instanceof apps.UnknownBranchError) return c.json({ error: err.message }, 400);
    if (err instanceof apps.DeployConflictError) return c.json({ error: err.message }, 409); throw err;
  }
});

// ── POST /api/apps/:name/rollback ──────────────────────────────────────────
api.post("/apps/:name/rollback", async (c) => {
  const name = c.req.param("name");
  const read = await readOperationBody(c, ROLLBACK_BODY_KEYS);
  if (!read.ok) return c.json({ error: read.error }, 400);
  const body = read.body;
  const idResult = resolveDeployId(c.req.header("X-Deploy-Id"), body);
  if (!idResult.ok) return c.json({ error: idResult.error }, 400);
  // Pass the id only when one was supplied, so records without it stay unchanged.
  const deployIdArg = idResult.deployId === undefined ? [] : [idResult.deployId];

  try {
    const result = await apps.rollbackApp(name, body.to_commit as string | undefined);
    if ("blocked" in result && result.blocked) {
      // Same wrapping convention as the deploy blocked branch above: nest
      // under `result` so clients branch on `body.result.blocked` for both
      // endpoints instead of two divergent shapes. This is a loud,
      // structured preflight rejection — distinct from the generic
      // {error, 400} shape a build/up/git failure below still throws into.
      return c.json({ result });
    }
    const { record, historyWarning } = await recordDeploy(name, result, "api", ...deployIdArg);
    return c.json(historyWarning ? { deploy: record, ...result, historyWarning } : { deploy: record, ...result });
  } catch (err) {
    // `phase` is additive (absent when untagged) and serialised BEFORE `error`.
    const phase = apps.rollbackPhaseOf(err);
    const errBody = (message: string) => (phase ? { phase, error: message } : { error: message });
    if (err instanceof RelayConfigError) return c.json(errBody(err.message), 404);
    if (err instanceof apps.DeployConflictError) return c.json(errBody(err.message), 409);
    if (err instanceof Error) return c.json(errBody(err.message), 400); throw err;
  }
});

// ── GET /api/apps/:name/logs ───────────────────────────────────────────────
api.get("/apps/:name/logs", async (c) => {
  try {
    const result = await apps.fetchLogs(
      c.req.param("name"),
      c.req.query("lines") ? Number(c.req.query("lines")) : undefined,
      c.req.query("service") || undefined,
    );
    return c.json(result);
  } catch (err) {
    if (err instanceof RelayConfigError) return c.json({ error: err.message }, 404);
    if (err instanceof Error) return c.json({ error: err.message }, 400);
    throw err;
  }
});

// ── GET /api/apps/:name/preflight ──────────────────────────────────────────
api.get("/apps/:name/preflight", async (c) => {
  try {
    const report = await apps.runPreflight(c.req.param("name"));
    return c.json({ app: c.req.param("name"), ...report });
  } catch (err) {
    if (err instanceof RelayConfigError) return c.json({ error: err.message }, 404);
    throw err;
  }
});

// ── GET /api/deploys ───────────────────────────────────────────────────────
api.get("/deploys", async (c) => {
  const app = c.req.query("app");
  return c.json({ deploys: await getHistory(app || undefined) });
});

// ── Env vars (per-app .env) ────────────────────────────────────────────────
//
// No masking here. The relay returns raw values; the panel is the consent
// boundary that decides what users see. A human operator who can call the
// relay directly already has Bearer-token access to the whole VPS.

// Strict upper bounds to keep the relay from being DoS'd by a runaway client
// (ENV_MAX_* in ./body-limit.ts, which also sizes the body cap from them).

api.get("/apps/:name/env", async (c) => {
  try {
    const entries = await appEnv.readAppEnv(c.req.param("name"));
    return c.json({ entries });
  } catch (err) {
    if (err instanceof RelayConfigError) return c.json({ error: err.message }, 404);
    // A symlinked, hard-linked, oversize or non-regular `.env` (409, the
    // service's generic message: no link target, no size and no file content).
    if (err instanceof appEnv.EnvFileUnusableError) return c.json({ error: err.message }, 409);
    throw err;
  }
});

api.put("/apps/:name/env", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || !Array.isArray(body.entries)) {
    return c.json({ error: "Body must be { entries: [{ key, value }] }" }, 400);
  }
  const raw = body.entries as unknown[];
  if (raw.length > ENV_MAX_ENTRIES) {
    return c.json({ error: `Too many entries (max ${ENV_MAX_ENTRIES})` }, 400);
  }
  const seen = new Set<string>();
  const entries: appEnv.EnvEntry[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") {
      return c.json({ error: "Each entry must be { key, value }" }, 400);
    }
    const { key, value } = row as { key?: unknown; value?: unknown };
    if (typeof key !== "string" || typeof value !== "string") {
      return c.json({ error: "key and value must be strings" }, 400);
    }
    if (key.length === 0 || key.length > ENV_MAX_KEY) {
      return c.json({ error: `Key length must be 1..${ENV_MAX_KEY}` }, 400);
    }
    if (value.length > ENV_MAX_VALUE) {
      return c.json({ error: `Value for ${key} exceeds ${ENV_MAX_VALUE} chars` }, 400);
    }
    if (seen.has(key)) {
      return c.json({ error: `Duplicate key: ${key}` }, 400);
    }
    seen.add(key);
    entries.push({ key, value });
  }
  try {
    await appEnv.writeAppEnv(c.req.param("name"), entries);
    return c.json({ entries });
  } catch (err) {
    if (err instanceof RelayConfigError) return c.json({ error: err.message }, 404);
    if (err instanceof appEnv.EnvFileReadError) return c.json({ error: err.message }, 500);
    if (err instanceof Error) return c.json({ error: err.message }, 400);
    throw err;
  }
});

// ── Self-update (POST /api/self-update, GET /api/self-update) ──────────────
import {
  prepareSelfUpdate,
  reconcileSelfUpdateState,
  SelfUpdateValidationError,
  SelfUpdateRefusedError,
  SelfUpdateExecutionError,
  logSelfUpdateEvent,
} from "../deploy/self-update.js";

api.get("/self-update", async (c) => {
  const state = await reconcileSelfUpdateState();
  return c.json({
    revision: getRelayRevision(),
    state,
  });
});

api.post("/self-update", async (c) => {
  const rawContentType = c.req.header("content-type") ?? "";
  let body: unknown = {};
  if (rawContentType.includes("application/json")) {
    const parsed = await c.req.json().catch(() => null);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      logSelfUpdateEvent("refused", { reason: "invalid_body", error: "Request body must be a JSON object" });
      return c.json({ error: "Request body must be a JSON object" }, 400);
    }
    body = parsed;
  } else {
    const text = await c.req.text().catch(() => "");
    if (text.trim().length > 0) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          logSelfUpdateEvent("refused", { reason: "invalid_body", error: "Request body must be a JSON object" });
          return c.json({ error: "Request body must be a JSON object" }, 400);
        }
        body = parsed;
      } catch {
        logSelfUpdateEvent("refused", { reason: "invalid_body", error: "Invalid JSON body" });
        return c.json({ error: "Invalid JSON body" }, 400);
      }
    }
  }

  const tag = (body as Record<string, unknown>).tag;
  try {
    const accepted = await prepareSelfUpdate({ tag });
    // Schedule the detached helper container spawn after the 202 response flushes.
    const timer = setTimeout(() => {
      void accepted.launchHelper();
    }, 25);
    timer.unref?.();

    return c.json(
      {
        status: accepted.status,
        tag: accepted.tag,
        targetImage: accepted.targetImage,
        digest: accepted.digest,
        previousRevision: accepted.previousRevision,
        targetRevision: accepted.targetRevision,
        recovery: accepted.recovery,
      },
      202,
    );
  } catch (err) {
    if (err instanceof SelfUpdateValidationError) {
      return c.json({ error: err.message, kind: "invalid_tag" }, 400);
    }
    if (err instanceof apps.DeployConflictError) {
      return c.json(
        {
          error: err.message,
          kind: "relay_busy",
          activeOperation: err.activeOperation,
        },
        409,
      );
    }
    if (err instanceof SelfUpdateRefusedError) {
      return c.json(
        {
          error: err.message,
          kind: "unsupported_compose",
        },
        422,
      );
    }
    if (err instanceof SelfUpdateExecutionError) {
      return c.json(
        {
          error: err.message,
          kind: "pull_or_inspect_failed",
        },
        502,
      );
    }
    throw err;
  }
});
