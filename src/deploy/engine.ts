import { loadHeadRelayConfig, RelayConfigError, type RelayConfig } from "../config/relay.js";
import { runPreflightChecks, ROLLBACK_CRITICAL_CHECKS, type PreflightReport } from "./preflight.js";
import { runExec, runShell, type ExecOptions, type ExecResult } from "./exec.js";
import { runFastForwardPull, runGit } from "./git.js";
import { APPS_DIR_WRITE_TIMEOUT_MS, COMPOSE_QUERY_TIMEOUT_MS, waitUpTo } from "./timeouts.js";
import { headBranch } from "../services/branch-name.js";
import { lsRemoteBranch } from "../services/upstream.js";
import { boundedEscapedExcerpt } from "../config/git-failure.js";
import { recordInterrupted } from "../services/history.js";
import { env } from "../config/env.js";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
/**
 * Builds the ExecOptions for a long-running deploy step (git pull, compose
 * build/up, pre_update/post_update/command hooks) from the operator's
 * `.relay.yml`. `step_timeout_seconds` overrides exec.ts's own default step
 * timeout; when the field is absent, exec.ts's default (300s) applies
 * unchanged. `!== undefined` (not truthiness) because 0 would otherwise be
 * indistinguishable from "absent" (moot today since the schema's `min(1)`
 * already rejects 0, but the check should not rely on that).
 */
export function stepExecOptions(config: RelayConfig): ExecOptions {
  return config.step_timeout_seconds !== undefined
    ? { timeoutMs: config.step_timeout_seconds * 1000 }
    : {};
}

export interface DeployStep {
  name: string;
  status: "success" | "failure" | "skipped";
  output: string;
  durationMs: number;
}

export interface DeployResult {
  success: boolean;
  durationMs: number;
  commitBefore: string;
  commitAfter: string;
  steps: DeployStep[];
}

/**
 * Returned when preflight rejects the deploy. Distinct shape from a
 * regular DeployResult because the HTTP / MCP surface emits a dedicated
 * `blocked` event for this case so dashboards can show a preflight UI
 * instead of a generic "deploy failed" banner.
 */
export interface DeployBlockedResult {
  success: false;
  blocked: true;
  preflight: PreflightReport;
  durationMs: number;
  commitBefore: string;
  commitAfter: string;
  steps: DeployStep[];
}

export interface DeployOptions {
  appDir: string;
  /**
   * The config the deploy starts with: `pre_update` and `command` are run as
   * shell from it. It must be the COMMITTED `.relay.yml` of the commit that is
   * checked out when the deploy starts (`loadHeadRelayConfig`, as
   * services/apps.ts does), never the working-tree loader's result: a
   * container that can write the checkout can plant a working-tree
   * `.relay.yml`, and nothing it writes there may reach `runShell`.
   */
  config: RelayConfig;
  branch?: string;
  healthBaseUrl?: string;
  onStep?: (step: DeployStep) => void;
  /**
   * Skip non-critical preflight checks. Mirrors the API's `force` query
   * param — the critical ones (`compose_file_exists`, `health_defined`,
   * `apps_root_mount_congruence`, `compose_bind_mount_sources_exist`,
   * `compose_drift`) still gate: the first two because a deploy with those
   * failing cannot succeed, the rest because letting them through masks an
   * app's on-host config (the APPS_DIR mismatch failure class) or builds a
   * compose file nobody pushed, rather than merely failing the deploy.
   */
  force?: boolean;
  /**
   * An operation entry the caller already holds on the shared operation lock,
   * with the app claimed on it (claimApp), and is handing down to this deploy.
   * The deploy service and the `stream=true` API route do this: they claim the
   * app before they load its config (the route also so that a self-update that
   * arrives meanwhile is the one refused), so `deploy()` does not claim again.
   * `deploy()` still takes an entry of its own, which means two entries of this
   * same deploy are live at prune time. Passing the caller's entry here lets
   * the prune tell "these are my own holds" from "some other operation holds
   * the lock" (see pruneBuildCache); identity, never kind or target.
   */
  heldOperation?: ActiveOperation;
}

/**
 * What a running deploy or rollback leaves on disk. The operation lock lives in
 * memory only, so a relay that dies mid-operation would otherwise leave no
 * trace at all: no history entry, nothing for the next start to find. The
 * marker is a small file in APPS_DIR (never a directory, so listApps does not
 * show it as an app) written once the operation is about to change the working
 * tree and removed when it exits by any path. A marker found at startup
 * therefore belongs to an operation the previous process never finished (see
 * reconcileInterruptedDeploys).
 */
export interface DeployMarker {
  app: string;
  commitBefore: string;
  /** ISO timestamp of the operation's start. */
  startedAt: string;
  /**
   * The first mutating phase: `pre_update` (default flow: hooks then pull)
   * or `command` (custom command flow). Not updated as it proceeds. A
   * rollback marker says `pre_update` (its first changing step is the
   * reset; build/up follow; older relays only read the two known values).
   */
  phase: "pre_update" | "command";
  /**
   * Which operation the marker stands for, so the start-up reconcile can record
   * a rollback distinctly from a deploy. Markers written by a relay that
   * predates this field have no `kind`; the reconcile reads those as deploys.
   */
  kind: DeployMarkerKind;
  /**
   * Stable id for this operation, equal to the uuid in the marker's file name.
   * The start-up reconcile records it on the `interrupted` history entry and
   * keeps at most one entry per id, so a crash between the entry write and the
   * marker delete is not recorded twice at the next start. Markers written by a
   * relay that predates this field have no `id`; the reconcile falls back to the
   * uuid in the file name, which is equally stable.
   */
  id: string;
}

export type DeployMarkerKind = "deploy" | "rollback";

const DEPLOY_MARKER_PREFIX = ".relay-deploy-";
const DEPLOY_MARKER_SUFFIX = ".json";
const MARKER_UUID_IN_NAME = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface DeployMarkerHandle {
  /**
   * Writes the marker atomically; a failure, or reaching the write limit
   * without the write settling, is a warning, never an error. The write
   * itself is not cancelled when the limit is reached: it may still land
   * afterwards, and `remove()` waits for it before deleting the marker.
   * Called once per handle.
   */
  write(commitBefore: string, phase: DeployMarker["phase"], startMs: number): Promise<void>;
  /**
   * Removes the marker; never throws. Waits for the write of this marker to
   * settle first (up to the write limit), then removes it (up to the write
   * limit again): a write that lands after its limit must not leave a
   * marker of a finished operation behind, so a removal given up on the
   * write is retried when the write settles.
   */
  remove(): Promise<void>;
}

export function createDeployMarker(appDir: string, kind: DeployMarkerKind): DeployMarkerHandle {
  const app = basename(appDir);
  const id = randomUUID();
  const path = join(env.APPS_DIR, `${DEPLOY_MARKER_PREFIX}${app}.${id}${DEPLOY_MARKER_SUFFIX}`);
  // The write of this marker, kept so remove() can follow its settlement:
  // deleting before the write has landed would leave the marker behind
  // when the write lands afterwards. doWrite never rejects (a failure is
  // a warning), so this promise only ever resolves.
  let writePromise: Promise<void> | null = null;

  async function doWrite(commitBefore: string, phase: DeployMarker["phase"], startMs: number): Promise<void> {
    const marker: DeployMarker = { app, commitBefore, startedAt: new Date(startMs).toISOString(), phase, kind, id };
    // Same atomic idiom as services/history.ts: a uniquely named temp file
    // in the target's own directory, renamed over the target, so a crash
    // mid-write never leaves a truncated marker for the next start to trip on.
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(env.APPS_DIR, { recursive: true });
      await writeFile(tmp, JSON.stringify(marker, null, 2), "utf-8");
      await rename(tmp, path);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      console.warn(
        `[relay] could not write the ${kind} marker for ${app}: ${err instanceof Error ? err.message : String(err)}; ` +
          `a relay crash during this ${kind} is not recorded`,
      );
    }
  }

  async function attemptRemove(): Promise<void> {
    try {
      const result = await waitUpTo(rm(path, { force: true }));
      if (result.timedOut) {
        console.warn(
          `[relay] could not remove the ${kind} marker for ${app}: timed out after ${APPS_DIR_WRITE_TIMEOUT_MS} ms; ` +
            `the next start may record this ${kind} as interrupted`,
        );
      }
    } catch (err) {
      console.warn(
        `[relay] could not remove the ${kind} marker for ${app}: ${err instanceof Error ? err.message : String(err)}; ` +
          `the next start will record this ${kind} as interrupted`,
      );
    }
  }

  return {
    async write(commitBefore, phase, startMs) {
      if (writePromise === null) writePromise = doWrite(commitBefore, phase, startMs);
      const result = await waitUpTo(writePromise);
      if (result.timedOut) {
        console.warn(
          `[relay] could not write the ${kind} marker for ${app}: timed out after ${APPS_DIR_WRITE_TIMEOUT_MS} ms; ` +
            `the ${kind} continues, but a relay crash during it may not be recorded`,
        );
      }
    },
    async remove() {
      if (writePromise !== null) {
        const result = await waitUpTo(writePromise);
        if (result.timedOut) {
          console.warn(
            `[relay] could not remove the ${kind} marker for ${app}: timed out after ${APPS_DIR_WRITE_TIMEOUT_MS} ms ` +
              `waiting for its write; the next start may record this ${kind} as interrupted`,
          );
          // The removal is given up on, not the marker: once the write
          // settles, remove whatever it left behind so a finished
          // operation does not stay marked in a relay that goes on running.
          void writePromise.then(attemptRemove, attemptRemove);
          return;
        }
      }
      await attemptRemove();
    },
  };
}

function parseDeployMarker(raw: string): DeployMarker | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const m = data as Record<string, unknown>;
  if (
    typeof m.app !== "string" ||
    m.app === "" ||
    typeof m.commitBefore !== "string" ||
    typeof m.startedAt !== "string" ||
    Number.isNaN(Date.parse(m.startedAt)) ||
    (m.phase !== "pre_update" && m.phase !== "command")
  ) {
    return null;
  }
  return {
    app: m.app,
    commitBefore: m.commitBefore,
    startedAt: m.startedAt,
    phase: m.phase,
    // Absent (a marker from before the field) or any value other than
    // "rollback" is a deploy: only an explicit "rollback" marks a rollback.
    kind: m.kind === "rollback" ? "rollback" : "deploy",
    // Absent on a marker from before the field; reconcile falls back to the
    // file name, so an empty string here is enough to signal "no id".
    id: typeof m.id === "string" ? m.id : "",
  };
}

/**
 * The stable id of a marker file: its `id` content field when it carries one,
 * otherwise the uuid trailing its name (which a marker written by an older
 * relay always has, and which is as stable across restarts).
 */
function markerIdFor(name: string, marker: DeployMarker): string {
  if (marker.id !== "") return marker.id;
  const core = name.startsWith(DEPLOY_MARKER_PREFIX) ? name.slice(DEPLOY_MARKER_PREFIX.length) : name;
  const trimmed = core.endsWith(DEPLOY_MARKER_SUFFIX) ? core.slice(0, -DEPLOY_MARKER_SUFFIX.length) : core;
  const match = MARKER_UUID_IN_NAME.exec(trimmed);
  return match !== null ? match[0] : trimmed;
}

/**
 * Start-up reconcile for deploys or rollbacks the previous relay process
 * never finished. Every marker found in APPS_DIR is an orphan (this process
 * has run nothing yet): each becomes a history entry with status
 * `interrupted` and triggeredBy `startup-reconcile`, then the marker is
 * deleted and a warning names the operation kind, the app, the phase and
 * the start time. Its duration is the time from the operation's start until
 * this reconcile, an upper bound: the moment the old process died is not
 * recorded. A marker that cannot be read, parsed or recorded is logged and
 * left in place (retried at the next start), never dropped silently.
 * Returns the count reconciled; rejects only when listing APPS_DIR fails.
 */
export async function reconcileInterruptedDeploys(): Promise<number> {
  let names: string[];
  try {
    names = await readdir(env.APPS_DIR);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  let reconciled = 0;
  for (const name of names.filter((n) => n.startsWith(DEPLOY_MARKER_PREFIX) && n.endsWith(DEPLOY_MARKER_SUFFIX)).sort()) {
    const path = join(env.APPS_DIR, name);
    try {
      const marker = parseDeployMarker(await readFile(path, "utf-8"));
      if (marker === null) {
        console.error(`[relay] ignoring unreadable deploy marker ${path}: not a valid marker file; remove it by hand`);
        continue;
      }
      await recordInterrupted(
        marker.app,
        { commitBefore: marker.commitBefore, durationMs: Math.max(0, Date.now() - Date.parse(marker.startedAt)) },
        "startup-reconcile",
        { kind: marker.kind, markerId: markerIdFor(name, marker) },
      );
      // The entry carrying this marker's id is now on disk (recordInterrupted
      // rejects if its write failed, so reaching here means it is durable): only
      // now is the marker safe to delete. A marker whose entry could not be
      // written stays for the next start, and an entry whose id is already in
      // the history is not recorded a second time (see history.ts append).
      // The delete waits at most the write limit: a stalled delete must not
      // stop the later markers, and the entry is already in the history, so
      // a marker left behind is not recorded a second time at the next start.
      const removal = await waitUpTo(rm(path, { force: true }));
      if (removal.timedOut) {
        console.warn(
          `[relay] could not remove deploy marker ${path} within ${APPS_DIR_WRITE_TIMEOUT_MS} ms; ` +
            `its interrupted entry is already in the history, so the next start does not record it a second time`,
        );
      }
      console.warn(
        `[relay] ${marker.kind} of ${marker.app} started at ${marker.startedAt} (phase ${marker.phase}) never finished: ` +
          "the relay stopped during it; recorded as interrupted, check the app and its working tree",
      );
      reconciled++;
    } catch (err) {
      console.error(
        `[relay] could not reconcile deploy marker ${path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return reconciled;
}

export async function deploy(
  options: DeployOptions,
): Promise<DeployResult | DeployBlockedResult> {
  // Own lock entry (not just its release closure) so the post-deploy
  // build-cache prune can tell "the current deploy holds the lock" from
  // "some other operation holds the lock" (see pruneBuildCache). The service
  // and the stream route hold an entry of their own; it arrives as
  // options.heldOperation and is treated as this deploy's own too.
  const current = acquireOperation("deploy", options.appDir);
  const marker = createDeployMarker(options.appDir, "deploy");
  try {
    const { appDir, config } = options;
    // A caller that hands down its entry has claimed the app on it.
    if (options.heldOperation === undefined) claimApp(current, appDir);
    let branch = options.branch;
    let branchUnread: string | undefined;
    if (!branch) {
      // The full name: the abbreviated one reads `heads/<name>` when a tag has the branch's name.
      const branchResult = await runGit("rev-parse", ["--symbolic-full-name", "HEAD"], appDir, { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS });
      // Text printed by a failed read is no branch name. No "main" fallback: the validated pull step rejects an empty one.
      branch = branchResult.exitCode === 0 ? headBranch(branchResult.stdout.replace(/\n$/, "")) : "";
      if (branchResult.killReason === "timeout") branchUnread = `Branch not read: git rev-parse timed out after ${COMPOSE_QUERY_TIMEOUT_MS} ms`;
    }
    const steps: DeployStep[] = [];
    const start = Date.now();

    const { commit: commitBefore, unread: commitUnread } = await readCommit(appDir);
    // Without the starting commit a rollback has no target, whatever kept it
    // from being read: stop before either flow changes anything.
    if (commitUnread) {
      const step: DeployStep = { name: "read commit", status: "failure", output: commitUnread, durationMs: Date.now() - start };
      options.onStep?.(step);
      return result(false, commitBefore, commitBefore, [step], start);
    }
    const flowResult = config.command
      ? await customCommandDeploy(options, commitBefore, steps, start, marker)
      : await defaultFlowDeploy(options, branch, branchUnread, commitBefore, steps, start, marker);
    // Post-deploy maintenance hook: runs here, after the flow returned
    // success, rather than at the end of defaultFlowDeploy, so command-mode
    // apps (customCommandDeploy) are covered too. A blocked deploy, a
    // failed deploy and a deploy that rolled back all have
    // `success: false`-shaped results, so none of them prunes; the prune's
    // own outcome never changes the flow result (see pruneBuildCache).
    if (flowResult.success) {
      const pruneStep = await pruneBuildCache(appDir, current, options.heldOperation);
      steps.push(pruneStep);
      options.onStep?.(pruneStep);
    }
    return flowResult;
  } finally {
    // remove() never throws, so the lock is always released after it.
    await marker.remove();
    activeOperations.delete(current);
  }
}

async function defaultFlowDeploy(
  options: DeployOptions,
  branch: string,
  branchUnread: string | undefined,
  commitBefore: string,
  steps: DeployStep[],
  start: number,
  marker: DeployMarkerHandle,
): Promise<DeployResult | DeployBlockedResult> {
  const { appDir, config: prePullConfig, onStep } = options;

  function emit(step: DeployStep) {
    steps.push(step);
    onStep?.(step);
  }

  // Pre-pull preflight: dirty-tree + reachable-remote checks, plus the
  // apps-root mount congruence probe (also placed pre-pull because it
  // has signal about the host/relay APPS_DIR view, not about the app's
  // tree). If any of these trip, the deploy is blocked before any
  // working-tree mutation happens — `git pull` doesn't run, pre_update
  // doesn't fire, the operator's WIP stays intact.
  //
  // Force semantics: the dirty-tree and reachable-remote checks are
  // non-critical, and runPreflightChecks gates only on critical checks
  // when force=true, so `--force` bypasses those two — by design: "I
  // know what I'm doing, clobber my WIP" is exactly when an operator
  // reaches for force. apps_root_mount_congruence is critical and is NOT
  // bypassed by force: an undetected APPS_DIR mismatch silently masks a
  // deployed app's config with an empty directory regardless of whether
  // the operator meant to force past the git checks (the APPS_DIR mismatch
  // failure class).
  const prePullPreflightStart = Date.now();
  const prePullPreflight = await runPreflightChecks({
    appDir,
    config: prePullConfig,
    force: options.force,
    phase: "pre-pull",
  });
  const prePullPreflightStep: DeployStep = {
    name: "preflight (pre-pull)",
    status: prePullPreflight.passed ? "success" : "failure",
    output: prePullPreflight.checks
      .map((c) => `${c.passed ? "✓" : "✗"} ${c.name}: ${c.message}`)
      .join("\n"),
    durationMs: Date.now() - prePullPreflightStart,
  };
  emit(prePullPreflightStep);
  if (!prePullPreflight.passed) {
    // Tree was not pulled, so commitAfter == commitBefore by definition.
    // The post-pull blocked branch below re-fetches the commit because
    // the tree DOES move there before we abort.
    return {
      success: false,
      blocked: true,
      preflight: prePullPreflight,
      durationMs: Date.now() - start,
      commitBefore,
      commitAfter: commitBefore,
      steps,
    };
  }

  // The deploy is about to change things: leave a marker on disk first, so a
  // relay that dies from here on is found at the next start. Not before the
  // preflight above: a blocked deploy changed nothing and leaves nothing.
  await marker.write(commitBefore, "pre_update", start);

  // Pre-update commands run against the PRE-pull working tree, so the
  // pre-pull config is the right source of truth for them. That config is the
  // committed `.relay.yml` of the pre-pull commit (see DeployOptions.config),
  // not the file in the working tree.
  // runShell: pre_update values are operator-supplied shell commands in .relay.yml
  // (trust boundary — see runShell JSDoc in exec.ts).
  for (const cmd of prePullConfig.pre_update) {
    const step = await runStep(`pre_update: ${cmd}`, () => runShell(cmd, appDir, stepExecOptions(prePullConfig)));
    emit(step);
    if (step.status === "failure") {
      return result(false, commitBefore, commitBefore, steps, start);
    }
  }

  const pullStep = await runStep("git pull", async () => {
    if (branchUnread) throw new Error(branchUnread);
    return fastForwardToBranch(appDir, branch, stepExecOptions(prePullConfig));
  });
  emit(pullStep);
  if (pullStep.status === "failure") {
    // HEAD can have moved (a git hook of the checkout): report what is checked out.
    return result(false, commitBefore, await getCurrentCommit(appDir), steps, start);
  }

  // Re-load .relay.yml from the freshly-pulled commit. Anything below
  // describes the NEW desired state (compose_file, post_update, health,
  // health_port, rollback) and must see the post-pull values. Without
  // this reload, a config edit shipped in the same commit as the code
  // change it supports does not take effect until the NEXT deploy. If
  // the new config is invalid, fail loudly and roll back — the tree is
  // already at the new commit so the broken config is live.
  const reload = await reloadCommittedConfig(appDir, "Re-read .relay.yml at new commit");
  emit(reload.step);
  if (reload.config === undefined) {
    await rollbackIfEnabled(prePullConfig, appDir, commitBefore, steps, onStep);
    const commitAfter = await getCurrentCommit(appDir);
    return result(false, commitBefore, commitAfter, steps, start);
  }
  const config = reload.config;

  // Post-pull preflight against the new on-disk state + new config.
  // Pre-PR #64 this ran in `services/apps.ts` before pull, so a commit
  // that *fixed* a broken `.relay.yml` would fail preflight against the
  // still-broken pre-pull copy on disk — the merged fix never got a
  // chance to apply. Post-pull preflight means "is the new state safe to
  // deploy?" — which is what operators actually want. No rollback on
  // failure: the tree is at the new commit but nothing else has changed;
  // the running containers are still on the old image. Phase is
  // "post-pull" because the git checks already ran (and passed) above —
  // re-running them here would just duplicate signal.
  const preflightStart = Date.now();
  const preflight = await runPreflightChecks({
    appDir,
    config,
    force: options.force,
    phase: "post-pull",
  });
  const preflightStep: DeployStep = {
    name: "preflight (post-pull)",
    status: preflight.passed ? "success" : "failure",
    output: preflight.checks
      .map((c) => `${c.passed ? "✓" : "✗"} ${c.name}: ${c.message}`)
      .join("\n"),
    durationMs: Date.now() - preflightStart,
  };
  emit(preflightStep);
  if (!preflight.passed) {
    const commitAfter = await getCurrentCommit(appDir);
    return {
      success: false,
      blocked: true,
      preflight,
      durationMs: Date.now() - start,
      commitBefore,
      commitAfter,
      steps,
    };
  }

  // Docker compose build
  const buildStep = await runStep("compose build", () =>
    runExec("docker", ["compose", "-f", config.compose_file, "build"], appDir, stepExecOptions(config)),
  );
  emit(buildStep);
  if (buildStep.status === "failure") {
    await rollbackIfEnabled(prePullConfig, appDir, commitBefore, steps, onStep);
    return result(false, commitBefore, commitBefore, steps, start);
  }

  // Docker compose up
  const upStep = await runStep("compose up", () =>
    runExec("docker", ["compose", "-f", config.compose_file, "up", "-d"], appDir, stepExecOptions(config)),
  );
  emit(upStep);
  if (upStep.status === "failure") {
    await rollbackIfEnabled(prePullConfig, appDir, commitBefore, steps, onStep);
    return result(false, commitBefore, commitBefore, steps, start);
  }

  // Post-update commands
  // runShell: post_update values are operator-supplied shell commands in .relay.yml
  // (trust boundary — see runShell JSDoc in exec.ts).
  for (const cmd of config.post_update) {
    const step = await runStep(`post_update: ${cmd}`, () => runShell(cmd, appDir, stepExecOptions(config)));
    emit(step);
    if (step.status === "failure") {
      await rollbackIfEnabled(prePullConfig, appDir, commitBefore, steps, onStep);
      return result(false, commitBefore, commitBefore, steps, start);
    }
  }

  // Health check uses the post-pull config (new health path / port).
  const healthOk = await runHealthCheck({ ...options, config }, steps);
  if (steps.length > 0) onStep?.(steps[steps.length - 1]); // emit health check step
  if (!healthOk) {
    await rollbackIfEnabled(prePullConfig, appDir, commitBefore, steps, onStep);
    const commitAfter = await getCurrentCommit(appDir);
    return result(false, commitBefore, commitAfter, steps, start);
  }

  const commitAfter = await getCurrentCommit(appDir);
  return result(true, commitBefore, commitAfter, steps, start);
}

async function customCommandDeploy(
  options: DeployOptions,
  commitBefore: string,
  steps: DeployStep[],
  start: number,
  marker: DeployMarkerHandle,
): Promise<DeployResult | DeployBlockedResult> {
  const { appDir, config: preCommandConfig, onStep } = options;

  // Preflight in command mode runs pre-command. The command is opaque
  // — it may or may not pull — so there's no natural post-pull
  // checkpoint to gate on. This matches the behavior before PR #64 and
  // keeps command-mode deploys' first-run semantics unchanged. For the
  // common command-mode use case (`git pull && docker compose build
  // …`), this does mean preflight sees the pre-pull config; operators
  // who edit .relay.yml in command mode should expect one stale
  // preflight before the next deploy picks up the new config.
  const preflightStart = Date.now();
  const preflight = await runPreflightChecks({ appDir, config: preCommandConfig, force: options.force });
  const preflightStep: DeployStep = {
    name: "preflight",
    status: preflight.passed ? "success" : "failure",
    output: preflight.checks
      .map((c) => `${c.passed ? "✓" : "✗"} ${c.name}: ${c.message}`)
      .join("\n"),
    durationMs: Date.now() - preflightStart,
  };
  steps.push(preflightStep);
  onStep?.(preflightStep);
  if (!preflight.passed) {
    return {
      success: false,
      blocked: true,
      preflight,
      durationMs: Date.now() - start,
      commitBefore,
      commitAfter: commitBefore,
      steps,
    };
  }

  // The command is about to change things: leave a marker on disk first (see
  // defaultFlowDeploy); a blocked deploy above changed nothing and leaves none.
  await marker.write(commitBefore, "command", start);

  // runShell: command is an operator-supplied shell command in .relay.yml
  // (trust boundary — see runShell JSDoc in exec.ts).
  const cmdStep = await runStep(`command: ${preCommandConfig.command}`, () =>
    runShell(preCommandConfig.command!, appDir, stepExecOptions(preCommandConfig)),
  );
  steps.push(cmdStep);
  onStep?.(cmdStep);
  if (cmdStep.status === "failure") {
    return result(false, commitBefore, commitBefore, steps, start);
  }

  // The custom command is opaque — it may have run `git pull` and the
  // pulled commit may have edited `.relay.yml`. Mirror the default-flow
  // reload so subsequent health and rollback steps see post-command
  // values (`health`, `health_port`, `rollback`, `compose_file`). If
  // the command did not touch `.relay.yml` this is a cheap idempotent
  // re-read. If it broke the config we fail loudly and roll back with
  // the pre-command config — the tree may already be at a new commit.
  // The re-read comes from the commit checked out after the command, like
  // the default flow's: a `.relay.yml` the command (or anything else) left
  // uncommitted in the working tree is not what the health check and the
  // rollback decision use.
  const reload = await reloadCommittedConfig(appDir, "Re-read .relay.yml after custom command");
  steps.push(reload.step);
  onStep?.(reload.step);
  if (reload.config === undefined) {
    await rollbackIfEnabled(preCommandConfig, appDir, commitBefore, steps, onStep);
    const commitAfter = await getCurrentCommit(appDir);
    return result(false, commitBefore, commitAfter, steps, start);
  }
  const config = reload.config;

  const healthOk = await runHealthCheck({ ...options, config }, steps);
  if (steps.length > 0) onStep?.(steps[steps.length - 1]!); // emit health check step
  if (!healthOk) {
    await rollbackIfEnabled(preCommandConfig, appDir, commitBefore, steps, onStep);
    const commitAfter = await getCurrentCommit(appDir);
    return result(false, commitBefore, commitAfter, steps, start);
  }

  const commitAfter = await getCurrentCommit(appDir);
  return result(true, commitBefore, commitAfter, steps, start);
}

// Cap on the docker-logs excerpt appended to a failed health-check step's
// output — keeps the deploy record's step log bounded even for a chatty
// container, while still giving an operator the tail they'd otherwise have
// to SSH in and fetch by hand.
const HEALTH_FAILURE_LOG_TAIL_LINES = 50;
const HEALTH_FAILURE_LOG_MAX_CHARS = 4000;

// Symmetric cap on the last probe's own detail (HTTP status / fetch error
// text) — much smaller than the container-log cap since this is a single
// probe result, not a log tail, but still bounded rather than trusting
// whatever the in-container fetch call happened to print.
const PROBE_DETAIL_MAX_CHARS = 300;

// Per-attempt ceiling on the `docker compose exec` that runs one health
// probe. The in-container fetch is itself capped at 5 s by
// AbortSignal.timeout(5000) in the snippet; this exec budget is that 5 s
// fetch plus container exec start-up headroom. Without it the probe inherits
// exec.ts's DEFAULT_STEP_TIMEOUT_MS (300 s), so a single wedged probe held
// the deploy lock for up to 5 minutes before the loop moved on.
export const PROBE_EXEC_TIMEOUT_MS = 15_000;

/**
 * Presentation of one health-check run. The deploy path uses the defaults;
 * the auto-rollback tail passes its own step name and message prefixes so
 * an operator reading the step list can tell a failed rollback health check
 * from a failed deploy health check. The probing itself (retries, ports,
 * failure log excerpt) is identical for both.
 */
interface HealthCheckLabels {
  stepName?: string;
  successPrefix?: string;
  failurePrefix?: string;
}

async function runHealthCheck(
  options: Pick<DeployOptions, "appDir" | "config">,
  steps: DeployStep[],
  labels: HealthCheckLabels = {},
): Promise<boolean> {
  const { appDir, config } = options;
  const healthPath = config.health;
  const stepName = labels.stepName ?? "health check";
  const successPrefix = labels.successPrefix ?? "";
  const failurePrefix = labels.failurePrefix ?? "";

  // Last probe's own result (HTTP status or the fetch error text), kept
  // across retries so a final failure can report what the LAST attempt
  // actually saw instead of just "no service responded" — that bare
  // message carries no diagnostic signal (a past failure left the
  // health-check step output empty and debugging fell back to manual SSH).
  let lastProbeService = "";
  let lastProbeDetail = "";
  let lastKnownServices: string[] = [];
  // Set when the LAST attempt's service list was cut off by the time limit (a
  // daemon that accepts the connection but never replies) or the output limit,
  // so nothing was probed that attempt. The failure text names that limit
  // rather than the (stale) result of an earlier probe.
  let lastListCutOff: string | undefined;

  // Try each running service with node fetch, with retries for startup time
  const healthStep = await runStep(stepName, async () => {
    const maxRetries = config.health_retries ?? HEALTH_CHECK_RETRIES_DEFAULT;
    const delayMs = healthRetryDelayMs(config);

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, delayMs));

      const services = await runExec(
        "docker",
        ["compose", "-f", config.compose_file, "ps", "--services", "--status", "running"],
        appDir,
        // Read-only: bounded by the shared 30 s so a daemon that accepts the
        // connection but never answers costs one 30 s attempt, not the 300 s
        // step default, and the retry loop can still try again.
        { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS },
      );
      if (services.killReason) {
        // The list hit a limit: its partial output is untrusted (a cut-off
        // service name must never be probed), so this attempt is spent
        // without probing anything; wait the normal pause and try again.
        lastListCutOff = services.killReason === "timeout"
          ? `timed out after ${COMPOSE_QUERY_TIMEOUT_MS} ms`
          : "exceeded the output limit";
        continue;
      }
      lastListCutOff = undefined;
      const serviceList = services.stdout.trim().split("\n").filter(Boolean);
      if (serviceList.length > 0) lastKnownServices = serviceList;

      for (const service of serviceList) {
        const ports = config.health_port ? [config.health_port] : [3000, 3001, 4000, 5000, 8000, 8080];
        for (const port of ports) {
          // Trust boundary: healthPath (config.health) is operator-controlled and interpolated here — pre-existing residual, not a regression introduced by the runExec migration.
          // stdout is explicitly flushed (write's callback) before process.exit():
          // console.log()+process.exit() can truncate output when stdout is a
          // pipe, since exit() doesn't wait for the write to drain. Defensive
          // hardening for the probe output this file now depends on for
          // diagnostics — not confirmed as the root cause of the empty
          // health-check output it was added for.
          const jsSnippet = `fetch('http://localhost:${port}${healthPath}',{signal:AbortSignal.timeout(5000)}).then(r=>{process.stdout.write('HTTP_STATUS='+r.status+'\\n',()=>process.exit(r.ok?0:1))}).catch(e=>{process.stdout.write('PROBE_ERROR='+(e&&e.message?e.message:String(e))+'\\n',()=>process.exit(1))})`;
          const check = await runExec(
            "docker",
            ["compose", "-f", config.compose_file, "exec", "-T", service, "node", "-e", jsSnippet],
            appDir,
            { timeoutMs: PROBE_EXEC_TIMEOUT_MS },
          );
          lastProbeService = `${service}:${port}${healthPath}`;
          lastProbeDetail = check.killReason === "timeout"
            ? `exec timed out after ${PROBE_EXEC_TIMEOUT_MS} ms`
            : ((check.stdout + " " + check.stderr).trim() || `exit code ${check.exitCode}`).slice(
                0,
                PROBE_DETAIL_MAX_CHARS,
              );
          if (check.exitCode === 0) {
            return { stdout: `${successPrefix}Health check passed: ${service}:${port}${healthPath} (attempt ${attempt + 1})`, stderr: "", exitCode: 0 };
          }
        }
      }
    }

    const failure = lastListCutOff
      ? // The last attempt never got a whole service list, so an earlier
        // attempt's probe result is not the last thing we saw: name the limit
        // as the cause instead of the stale probe detail or "no running
        // service was reachable to probe".
        `${failurePrefix}Health check failed: listing the running services ${lastListCutOff}`
      : `${failurePrefix}Health check failed: no service responded on ${healthPath} after ${maxRetries} attempts` +
        (lastProbeDetail
          ? ` — last probe (${lastProbeService}): ${lastProbeDetail}`
          : " — no running service was reachable to probe");
    const containerLogs = await captureContainerLogsTail(appDir, config.compose_file, lastKnownServices);
    return {
      stdout: `${failure}\n\n${containerLogs}`,
      stderr: "",
      exitCode: 1,
    };
  });
  steps.push(healthStep);

  return healthStep.status === "success";
}

// Health-check retry delay override. Production takes the interval from
// `.relay.yml`'s `health_interval_seconds` (see healthRetryDelayMs below);
// this module-level value is the test-only override set by
// setHealthCheckRetryDelayMsForTests alone, and when set it STILL WINS over
// the config - engine.test.ts drives the retry loop with a 0 delay whatever
// the fixture config says (a parameter would widen the public DeployOptions
// surface for that test-only concern). `undefined` means "no override", and
// the default is HEALTH_CHECK_RETRY_DELAY_MS (5 s). Declared after
// runHealthCheck (which reads it) to keep that function's line span stable.
export const HEALTH_CHECK_RETRY_DELAY_MS = 5000;
let healthCheckRetryDelayMs: number | undefined;

/** Test-only override for the health-check retry delay (0 to skip waiting). */
export function setHealthCheckRetryDelayMsForTests(delayMs: number): void {
  healthCheckRetryDelayMs = delayMs;
}

/**
 * Captures a capped `docker compose logs --tail` excerpt of the app's
 * container(s) for inclusion in a failed health-check step's output, so the
 * deploy record itself carries what the relay already knows instead of
 * requiring a manual SSH + `docker logs` round-trip to debug a failure.
 */
async function captureContainerLogsTail(
  appDir: string,
  composeFile: string,
  services: string[],
): Promise<string> {
  if (services.length === 0) {
    return "Container logs: no running services were found to inspect";
  }
  // No try/catch here: runExec (exec.ts) resolves the promise it returns
  // unconditionally — a failed child process comes back as a non-zero
  // exitCode, never a rejection — so there was nothing for a catch to ever
  // observe. A prior version of this function caught and reported a
  // "failed to fetch" case that no test could reach and no code path could
  // trigger.
  const logs = await runExec(
    "docker",
    ["compose", "-f", composeFile, "logs", "--tail", String(HEALTH_FAILURE_LOG_TAIL_LINES), "--no-color", ...services],
    appDir,
    // Read-only: bounded so a wedged compose cannot hold the deploy lock for
    // the 300 s step default right before the rollback decision.
    { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS },
  );
  const combined = (logs.stdout + "\n" + logs.stderr).trim();
  const capped =
    combined.length > HEALTH_FAILURE_LOG_MAX_CHARS
      ? `...[truncated]...\n${combined.slice(-HEALTH_FAILURE_LOG_MAX_CHARS)}`
      : combined;
  const heading = logs.killReason === "timeout"
    ? `Container logs: log fetch timed out after ${COMPOSE_QUERY_TIMEOUT_MS} ms (partial tail of the last ${HEALTH_FAILURE_LOG_TAIL_LINES} lines, ${services.join(", ")})`
    : `Container logs (last ${HEALTH_FAILURE_LOG_TAIL_LINES} lines, ${services.join(", ")}):`;
  return `${heading}\n${capped || "(empty)"}`;
}

/**
 * Gates the auto-rollback build/up on the same critical preflight checks
 * that gate a forward deploy (the APPS_DIR mismatch failure class):
 * `apps_root_mount_congruence` and `compose_bind_mount_sources_exist` exist
 * specifically to catch the DooD host/relay APPS_DIR mismatch that makes
 * docker silently auto-create an empty bind-mount directory over a deployed
 * app's real config. That failure mode doesn't care whether the working
 * tree just moved via `git pull` (forward deploy) or `git reset --hard`
 * (rollback, right above) — the failure class is identical either way, so
 * rollback must not run `compose build`/`up` ungated just because it's the
 * safety-net path rather than the forward path.
 *
 * `only: ROLLBACK_CRITICAL_CHECKS` restricts the battery to exactly
 * `apps_root_mount_congruence` (bucketed "pre-pull" in preflight.ts, but it
 * only probes the host/relay APPS_DIR view — nothing about `git pull`),
 * `compose_bind_mount_sources_exist` ("post-pull", validated against the
 * tree `git reset --hard` just moved to, same as a forward deploy validates
 * against the tree `git pull` just moved to) and `compose_drift` ("post-pull",
 * compose file vs the commit the reset moved to). `phase: "all"` stays explicit
 * so every check's phase bucket is visited before `only` narrows within them.
 *
 * Unlike `force` alone (which still RUNS every check and only changes how
 * `passed` is computed), `only` means the other 6 checks are never even
 * started: `git_clean` and `git_remote_reachable` exist to protect a `git
 * pull`, which rollback never runs — it resets hard to a commit already on
 * disk, so a dirty tree or an unreachable remote have no bearing on whether
 * the rollback can proceed. `containers_running`, `traefik_labels`,
 * `compose_file_exists`, and `health_defined` are the remaining non-gating
 * or already-covered signal. This is the auto-rollback path taken when a
 * forward deploy's health check just failed — an emergency restore of the
 * last-known-good containers has no business waiting on `git ls-remote` /
 * `docker compose ps` calls for
 * checks that don't gate it anyway. After a successful `compose up` the
 * rolled-back stack is health-checked with the pre-deploy config (step
 * `rollback: health check`; `failure` output starts with `ROLLBACK
 * UNHEALTHY`), and the check's outcome does not change the deploy result,
 * which is already a failure. `force: true` is kept alongside `only`
 * for defense in depth: all three remaining checks are critical, so it's
 * currently a no-op on the `passed` computation, but it keeps the intent
 * ("only critical checks gate here") explicit even if a future check name
 * were added to `ROLLBACK_CRITICAL_CHECKS` without being critical.
 */
async function rollbackIfEnabled(
  config: RelayConfig,
  appDir: string,
  commitSha: string,
  steps: DeployStep[],
  onStep?: (step: DeployStep) => void,
): Promise<void> {
  // Rollback steps used to only land in `steps` (visible in the final
  // DeployResult) without also firing `onStep`. That left the SSE stream
  // silent for the whole rollback duration (git reset + preflight + compose
  // build/up can take a while), and a stream that goes quiet for too long
  // risks a proxy/idle-timeout dropping the connection before the trailing
  // `done` event ships — which is exactly how a caller can end up with a
  // deploy record that never learned it rolled back. Emitting here too
  // means a listener building its own step log from the stream (rather than
  // waiting for the final result) already has the rollback steps even if
  // the connection dies before `done`.
  // (The stream route now also sends a periodic heartbeat comment, so the
  // connection no longer depends on step events to stay alive; the early
  // emit stays useful for that step log.)
  function emit(step: DeployStep) {
    steps.push(step);
    onStep?.(step);
  }

  if (!config.rollback) {
    emit({ name: "rollback", status: "skipped", output: "Rollback disabled in config", durationMs: 0 });
    return;
  }

  const checkoutStep = await runStep("rollback: git reset", () =>
    runGit("reset", ["--hard", commitSha], appDir),
  );
  emit(checkoutStep);
  if (checkoutStep.status === "failure") return;

  const preflightStart = Date.now();
  const preflight = await runPreflightChecks({
    appDir,
    config,
    phase: "all",
    force: true,
    only: ROLLBACK_CRITICAL_CHECKS,
  });
  const checksOutput = preflight.checks
    .map((c) => `${c.passed ? "✓" : "✗"} ${c.name}: ${c.message}`)
    .join("\n");
  const preflightStep: DeployStep = {
    name: "rollback: preflight",
    status: preflight.passed ? "success" : "failure",
    output: preflight.passed
      ? checksOutput
      : `ROLLBACK BLOCKED (not a deploy failure) — a critical preflight check ` +
        `rejected the rollback before compose build/up ran; the working tree ` +
        `was already reset to ${commitSha} but the running containers are ` +
        `unchanged:\n${checksOutput}`,
    durationMs: Date.now() - preflightStart,
  };
  emit(preflightStep);
  if (!preflight.passed) return;

  const rebuildStep = await runStep("rollback: compose build", () =>
    runExec("docker", ["compose", "-f", config.compose_file, "build"], appDir, stepExecOptions(config)),
  );
  emit(rebuildStep);
  if (rebuildStep.status === "failure") return;

  const restartStep = await runStep("rollback: compose up", () =>
    runExec("docker", ["compose", "-f", config.compose_file, "up", "-d"], appDir, stepExecOptions(config)),
  );
  emit(restartStep);
  if (restartStep.status === "failure") return;

  // The rolled-back stack gets the same health check a regular deploy gets,
  // against the config the rollback just deployed (`config` here is the
  // pre-deploy one: its `health` path and `health_port`), so a rollback that
  // came up broken is reported as such instead of looking like a restored
  // site. The overall deploy result stays a failure either way (the caller
  // returns success: false); this step only says whether the site is back.
  // The schema requires a non-empty `health`, so the empty case is defensive.
  if (config.health.trim().length === 0) {
    emit({
      name: "rollback: health check",
      status: "skipped",
      output: "No health endpoint configured; the rolled-back stack was not health-checked",
      durationMs: 0,
    });
    return;
  }
  await runHealthCheck({ appDir, config }, steps, {
    stepName: "rollback: health check",
    successPrefix: `Rollback healthy (commit ${commitSha}): `,
    failurePrefix:
      `ROLLBACK UNHEALTHY: the working tree was reset to ${commitSha} and the previous ` +
      `stack was rebuilt and started, but it does not pass its health check; the site ` +
      `may be down. Probe and container-log excerpt:\n`,
  });
  const healthStep = steps[steps.length - 1];
  if (healthStep) onStep?.(healthStep);
}

// Cap on a DeployStep's stored `output` (stdout+stderr combined, before any
// `[relay] ...` notice or kill-reason line is added around it). Independent
// of exec.ts's per-stream maxBufferBytes: that bounds what execFile buffers
// per stream before killing the child; this bounds the kept payload once
// both streams are captured and concatenated, since the deploy API's JSON
// response, the SSE stream, and the MCP `relay_deploy` result all serialise
// DeployStep.output verbatim. In the spirit of HEALTH_FAILURE_LOG_MAX_CHARS
// / PROBE_DETAIL_MAX_CHARS above.
export const STEP_OUTPUT_MAX_CHARS = 200_000;

/**
 * Keeps the last STEP_OUTPUT_MAX_CHARS characters of a step's output when it
 * exceeds the cap, prefixing the kept tail with a notice line naming how
 * much was dropped. Applied BEFORE a `[relay] ...` kill-reason line is
 * appended, so that line is never itself truncated away.
 */
export function capStepOutput(output: string): string {
  if (output.length <= STEP_OUTPUT_MAX_CHARS) return output;
  const total = output.length;
  const tail = output.slice(-STEP_OUTPUT_MAX_CHARS);
  return `[relay] output truncated: showing the last ${STEP_OUTPUT_MAX_CHARS} of ${total} characters\n${tail}`;
}

/** Health-check attempts when `.relay.yml` omits `health_retries` (unchanged
 * default: 5). */
export const HEALTH_CHECK_RETRIES_DEFAULT = 5;

/** Health-check interval, in seconds, when `.relay.yml` omits
 * `health_interval_seconds` (5 s, matching HEALTH_CHECK_RETRY_DELAY_MS). */
export const HEALTH_CHECK_INTERVAL_SECONDS_DEFAULT = 5;

/**
 * Effective pause between health-check attempts, in ms. The test-only
 * override (setHealthCheckRetryDelayMsForTests) still wins when set; the
 * engine.test.ts suite relies on that to run its retry loops at 0 delay
 * regardless of any `health_interval_seconds` in the fixture config.
 * Otherwise `.relay.yml` governs (schema bounds it to integers 1-60 s),
 * defaulting to HEALTH_CHECK_INTERVAL_SECONDS_DEFAULT.
 */
function healthRetryDelayMs(config: RelayConfig): number {
  return (
    healthCheckRetryDelayMs ??
    (config.health_interval_seconds ?? HEALTH_CHECK_INTERVAL_SECONDS_DEFAULT) * 1000
  );
}

/**
 * Runs one deploy step. `timeoutNote` replaces the `[relay] step timed out`
 * line appended when the process was killed on its own timeout; only the
 * build-cache prune passes one, because the default line points at
 * `.relay.yml`'s `step_timeout_seconds` and is wrong for a step whose timeout
 * is fixed in code.
 */
async function runStep(name: string, fn: () => Promise<ExecResult>, timeoutNote?: string): Promise<DeployStep> {
  const start = Date.now();
  try {
    const r = await fn();
    let output = capStepOutput((r.stdout + "\n" + r.stderr).trim());
    if (r.killReason === "timeout") {
      output +=
        timeoutNote !== undefined
          ? timeoutNote
          : r.timeoutMs !== undefined
            ? `\n[relay] step timed out after ${Math.round(r.timeoutMs / 1000)} s (raise step_timeout_seconds in .relay.yml)`
            : `\n[relay] step timed out (raise step_timeout_seconds in .relay.yml)`;
    } else if (r.killReason === "maxbuffer") {
      output +=
        r.maxBufferBytes !== undefined
          ? `\n[relay] step output exceeded the ${Math.round(r.maxBufferBytes / (1024 * 1024))} MiB buffer and the process was killed`
          : `\n[relay] step output exceeded the buffer and the process was killed`;
    }
    return {
      name,
      status: r.exitCode === 0 ? "success" : "failure",
      output,
      durationMs: Date.now() - start,
    };
  } catch (err) {
    return {
      name,
      status: "failure",
      output: capStepOutput(err instanceof Error ? err.message : String(err)),
      durationMs: Date.now() - start,
    };
  }
}

/**
 * The pull step: moves the checkout forward to the commit `origin` has for
 * `refs/heads/<branch>` now, looked up here. It fails, and takes nothing else,
 * when the name is invalid, the lookup gives no commit, git cannot
 * fast-forward, or HEAD is not on that commit afterwards (a commit behind the
 * checkout).
 */
async function fastForwardToBranch(appDir: string, branch: string, options: ExecOptions): Promise<ExecResult> {
  const { remoteHead: target, reason } = await lsRemoteBranch(appDir, branch);
  if (target === null) throw new Error(`${reason}; nothing was pulled`);

  const head = await runGit("rev-parse", ["--symbolic-full-name", "HEAD"], appDir, { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS });
  const checkedOut = head.exitCode === 0 ? headBranch(head.stdout.replace(/\n$/, "")) : "";
  if (!checkedOut) throw new Error("The checked-out branch could not be read; nothing was pulled");

  const pulled = await runFastForwardPull(target, checkedOut, appDir, options);
  if (pulled.exitCode !== 0) {
    const note =
      `[relay] a deploy only fast-forwards the checkout, here to ${target} of branch '${branch}'. ` +
      "If the checkout has commits the branch does not have, use the rollback.";
    return { ...pulled, stderr: `${pulled.stderr}\n${note}` };
  }

  const after = await readCommit(appDir);
  if (after.unread) throw new Error(after.unread);
  if (after.commit !== target) {
    throw new Error(
      `Branch '${branch}' on origin is at ${target}, but the checkout is at ${after.commit}: ` +
        "a deploy only moves forward. To go back to an earlier commit, use the rollback.",
    );
  }
  return pulled;
}

/**
 * The "reload .relay.yml" step of both deploy flows: loads the config once,
 * from the commit that is checked out now (after `git pull` or after the
 * custom command), and hands back that same object for the rest of the
 * deploy. It never reads the working-tree `.relay.yml`: `post_update`
 * (shell), `health` (JavaScript in the app container) and `compose_file` all
 * come from what was pushed. `config` is undefined exactly when the step
 * failed (invalid, oversize or uncommitted `.relay.yml`, or no resolvable
 * commit).
 */
async function reloadCommittedConfig(
  appDir: string,
  successMessage: string,
): Promise<{ step: DeployStep; config?: RelayConfig }> {
  let config: RelayConfig | undefined;
  const step = await runStep("reload .relay.yml", async () => {
    try {
      config = await loadHeadRelayConfig(appDir);
      return { stdout: successMessage, stderr: "", exitCode: 0 };
    } catch (err) {
      const msg = err instanceof RelayConfigError ? err.message : String(err);
      return { stdout: "", stderr: msg, exitCode: 1 };
    }
  });
  return { step, config };
}

/** The checked-out commit, or "unknown" when the read yielded none: a failed
 * read can still have printed text ("HEAD" when HEAD names no commit).
 * `unread` is set exactly then, and names the cause: the limit, or what git
 * said, bounded and escaped. */
async function readCommit(appDir: string): Promise<{ commit: string; unread?: string }> {
  const r = await runGit("rev-parse", ["HEAD"], appDir, { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS });
  const commit = r.exitCode === 0 ? r.stdout.trim() : "";
  if (commit) return { commit };
  let cause: string;
  if (r.killReason === "timeout") {
    cause = `timed out after ${COMPOSE_QUERY_TIMEOUT_MS} ms`;
  } else if (r.killReason === "maxbuffer") {
    cause = "exceeded the output limit";
  } else if (r.exitCode !== 0) {
    const said = boundedEscapedExcerpt(r.stderr);
    cause = `exited with status ${r.exitCode}${said ? `: ${said}` : ""}`;
  } else {
    cause = "printed no commit";
  }
  return { commit: "unknown", unread: `Commit not read: git rev-parse ${cause}` };
}

async function getCurrentCommit(appDir: string): Promise<string> {
  return (await readCommit(appDir)).commit;
}

function result(
  success: boolean,
  commitBefore: string,
  commitAfter: string,
  steps: DeployStep[],
  start: number,
): DeployResult {
  return {
    success,
    durationMs: Date.now() - start,
    commitBefore,
    commitAfter,
    steps,
  };
}

export type OperationKind = "deploy" | "rollback" | "self-update";

export interface ActiveOperation {
  kind: OperationKind;
  target?: string;
  startedAt: string;
}

export class DeployConflictError extends Error {
  readonly activeOperation: ActiveOperation;

  /**
   * `app` is set for a refusal over one app: the message then names the app,
   * not `active.target`, which can be a directory.
   */
  constructor(requestedKind: OperationKind, active: ActiveOperation, app?: string) {
    const targetSuffix = active.target ? ` (${active.target})` : "";
    const subject = app === undefined ? targetSuffix : ` of ${app}`;
    super(
      `Cannot start ${requestedKind}: ${active.kind}${subject} is already in progress since ${active.startedAt}`,
    );
    this.name = "DeployConflictError";
    this.activeOperation = active;
  }
}

// Deploys and rollbacks share the lock (any number may run side by side, one
// per app: see claimApp); a self-update holds it exclusively, so it refuses
// while any deploy or rollback is active and blocks new ones until it releases.
const activeOperations = new Set<ActiveOperation>();

// The real directory of the app each deploy or rollback entry works on. Kept
// beside the entry, not on it: entries are copied into answers to clients
// (getActiveOperation, DeployConflictError). A claim counts only while its
// entry is in activeOperations, so releasing the entry frees the app.
const appClaims = new WeakMap<ActiveOperation, string>();

function blockingOperation(kind: OperationKind): ActiveOperation | null {
  for (const op of activeOperations) {
    if (kind === "self-update" || op.kind === "self-update") return op;
  }
  return null;
}

export function getActiveOperation(): ActiveOperation | null {
  const first = activeOperations.values().next();
  return first.done ? null : { ...first.value };
}

export function isOperationLocked(): boolean {
  return activeOperations.size > 0;
}

/** Throws DeployConflictError when `kind` could not acquire the lock now; acquires nothing. */
export function assertOperationAllowed(kind: OperationKind): void {
  const blocking = blockingOperation(kind);
  if (blocking) throw new DeployConflictError(kind, { ...blocking });
}

// Adds a fresh entry to the shared set and returns it, so callers that need
// to distinguish their own entry from other operations' (deploy's prune
// hook) can; acquireOperationLock wraps this into the release-closure API of
// the self-update, acquireOperationEntry into the entry-plus-release pair a
// deploy or rollback claims its app on.
function acquireOperation(kind: OperationKind, target?: string): ActiveOperation {
  assertOperationAllowed(kind);
  const current: ActiveOperation = {
    kind,
    ...(target !== undefined ? { target } : {}),
    startedAt: new Date().toISOString(),
  };
  activeOperations.add(current);
  return current;
}

export function acquireOperationLock(kind: OperationKind, target?: string): () => void {
  const current = acquireOperation(kind, target);
  return () => {
    activeOperations.delete(current);
  };
}

/**
 * Same acquire as acquireOperationLock, but hands back the entry itself
 * alongside the release closure, so the caller can claim its app on it
 * (claimApp) and later tell its own hold apart from another operation's (the
 * deploy service and the stream route pass it into deploy() as
 * `heldOperation`). acquireOperationLock stays the API for callers that only
 * need to release.
 */
export function acquireOperationEntry(
  kind: OperationKind,
  target?: string,
): { entry: ActiveOperation; release: () => void } {
  const entry = acquireOperation(kind, target);
  return { entry, release: () => { activeOperations.delete(entry); } };
}

/**
 * Claims one app for a held deploy or rollback entry, once per entry, or throws
 * DeployConflictError when a held entry has claimed the same directory.
 * `appDir` is the app's real directory (safeAppDir), so two names for one
 * directory are one app. Check and claim are one synchronous step: callers
 * claim before they read anything of the app.
 */
export function claimApp(entry: ActiveOperation, appDir: string): void {
  for (const op of activeOperations) {
    if (appClaims.get(op) === appDir) {
      throw new DeployConflictError(entry.kind, { ...op }, basename(appDir));
    }
  }
  appClaims.set(entry, appDir);
}

export function resetOperationLockForTests(): void {
  activeOperations.clear();
}

// ── Post-deploy build-cache prune ───────────────────────────────────────────
// Relay deploys build images on the host through docker; the build cache
// only ever grows, so every successful deploy ends with
// `docker builder prune -f --filter until=<window>`, which drops cache layers
// older than the window and keeps recent ones (the next deploy's incremental
// build stays fast).

/** Env var overriding the prune window; see resolveBuildCacheKeep. */
export const BUILD_CACHE_KEEP_ENV = "RELAY_BUILD_CACHE_KEEP";

/** Fallback window (one week) when the env var is absent, empty or invalid. */
export const DEFAULT_BUILD_CACHE_KEEP = "168h";

/** What docker's `until` filter accepts for our purposes: a plain number
 * of hours (`h`) or minutes (`m`). Anything else (7d, 48, 168H, "-4h")
 * falls back to the default instead of being passed through to docker. */
const BUILD_CACHE_KEEP_PATTERN = /^\d+[hm]$/;

/** Name of the DeployStep recording the prune's own outcome. */
export const BUILD_CACHE_PRUNE_STEP_NAME = "build cache prune";

/**
 * Fixed timeout for the prune step, deliberately far below the deploy
 * steps' default: the prune is maintenance, so it must never extend a
 * successful deploy by anywhere near the 300 s a build step may take. It is
 * not configurable (in particular not via `step_timeout_seconds`, which
 * covers the `.relay.yml`-driven steps) and is documented in
 * docs/operations.md as the added latency of a deploy.
 */
export const BUILD_CACHE_PRUNE_TIMEOUT_MS = 120_000;

/**
 * Timeout note for the prune step, replacing runStep's default one: raising
 * `step_timeout_seconds` would change nothing here, so pointing at it would
 * send the operator to the wrong knob.
 */
const BUILD_CACHE_PRUNE_TIMEOUT_NOTE =
  `\n[relay] step timed out after ${Math.round(BUILD_CACHE_PRUNE_TIMEOUT_MS / 1000)} s (prune timeout is fixed; the next deploy retries the prune)`;

/**
 * Resolves the prune window from `env` (defaults to process.env). An
 * absent or empty value is "not configured" and yields the default with no
 * warning; a valid duration wins as-is; any other value logs a warning and
 * falls back to the default (an unparseable window must not take the prune
 * down with it, and must not silently pass a value docker would reject).
 */
export function resolveBuildCacheKeep(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env[BUILD_CACHE_KEEP_ENV];
  if (raw === undefined || raw === "") return DEFAULT_BUILD_CACHE_KEEP;
  if (BUILD_CACHE_KEEP_PATTERN.test(raw)) return raw;
  console.warn(
    `[relay] ${BUILD_CACHE_KEEP_ENV}="${raw}" is not a duration docker understands (digits followed by h or m, e.g. 168h); using ${DEFAULT_BUILD_CACHE_KEEP}`,
  );
  return DEFAULT_BUILD_CACHE_KEEP;
}

/**
 * Best-effort build-cache prune run by deploy() after a successful deploy.
 * Never fails the deploy: runStep records a non-zero exit, a timeout kill
 * or a thrown error as this step's own `failure` (with docker's "Total
 * reclaimed space: ..." line kept in its output when present) and the
 * caller ignores the step beyond recording it.
 *
 * Skipped while any operation OTHER than this deploy holds the shared
 * operation lock: deploys of different apps run side by side, and pruning
 * while another deploy, rollback or self-update is mid-flight could reclaim
 * layers that operation is about to reuse. The entries that belong to this
 * deploy are `current` (the one deploy() took above) and `heldOperation` (the
 * entry of the service or the stream route, held since before the app's config
 * was loaded); every other entry gates the prune. The comparison is by entry
 * identity, never by kind or target, because a bare isOperationLocked()
 * would always report "busy" (this deploy's own entries are in the set
 * here) and because kind/target cannot tell two entries of the same deploy
 * from two concurrent deploys. A skipped prune is recorded as a `skipped`
 * step and simply waits for the next successful deploy.
 */
async function pruneBuildCache(
  appDir: string,
  current: ActiveOperation,
  heldOperation?: ActiveOperation,
): Promise<DeployStep> {
  for (const op of activeOperations) {
    if (op !== current && op !== heldOperation) {
      return {
        name: BUILD_CACHE_PRUNE_STEP_NAME,
        status: "skipped",
        output: "skipped: another operation active",
        durationMs: 0,
      };
    }
  }
  const keep = resolveBuildCacheKeep();
  return runStep(
    BUILD_CACHE_PRUNE_STEP_NAME,
    () => runExec(
      "docker",
      ["builder", "prune", "-f", "--filter", `until=${keep}`],
      appDir,
      { timeoutMs: BUILD_CACHE_PRUNE_TIMEOUT_MS },
    ),
    BUILD_CACHE_PRUNE_TIMEOUT_NOTE,
  );
}
