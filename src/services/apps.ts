import { resolve, sep, dirname, basename, isAbsolute } from "node:path";
import { readdir, stat, lstat, readlink, realpath } from "node:fs/promises";
import { env } from "../config/env.js";
import { loadRelayConfig, loadHeadRelayConfig, RelayConfigError } from "../config/relay.js";
import { deploy, stepExecOptions, capStepOutput, DeployConflictError, acquireOperationLock, acquireOperationEntry, assertOperationAllowed, claimApp, isOperationLocked, createDeployMarker, type ActiveOperation } from "../deploy/engine.js";
import { runPreflightChecks, ROLLBACK_CRITICAL_CHECKS, type PreflightReport } from "../deploy/preflight.js";
import { runExec } from "../deploy/exec.js";
import { runGit } from "../deploy/git.js";
import { COMPOSE_QUERY_TIMEOUT_MS } from "../deploy/timeouts.js";
import { getUpstreamWithin, lsRemoteBranch, upstreamTuning, type UpstreamInfo } from "./upstream.js";
import { validateBranch as validateBranchName } from "./branch-name.js";
// Preflight used to run here before git pull. That meant a commit that
// *fixed* a broken .relay.yml (wrong compose_file, missing `command:`,
// etc.) failed preflight against the still-broken pre-pull copy on
// disk — the merged fix couldn't be applied. Preflight now runs inside
// the deploy engine (`deploy/engine.ts`) against the post-pull config
// for default-flow deploys; command-mode deploys keep the pre-command
// preflight since the command is opaque. Operators who need the
// standalone preflight view (e.g. the ops dashboard) use
// `runPreflight(name)` below, which still reads the current working
// tree.

export { RelayConfigError, DeployConflictError, acquireOperationLock, acquireOperationEntry, assertOperationAllowed, claimApp, isOperationLocked };
export type { ActiveOperation };

// realpath() requires every path segment to exist, so it can't tell us where
// a DANGLING symlink's target really is. This walks up to the nearest
// existing ancestor, resolves *that* (following any symlinks in it, e.g. a
// symlinked APPS_DIR parent), then rebuilds the missing tail on top —
// the one-level fallback safeAppDir applies to `appsRoot` itself,
// generalized to arbitrary depth so it also normalizes a dangling
// symlink's own target path before it's compared against `appsReal`. Fed a
// RAW (not pre-collapsed via path.resolve()) path string, this also
// resolves a `..` that follows a symlink in kernel order rather than
// lexically — see resolveSymlinkChain below, which is what supplies that
// raw string.
// The rebuilt parent segment can ITSELF be a (possibly still dangling)
// symlink — e.g. apps/mid -> <outside> (dangling) with apps/danger ->
// "mid/tail": once the recursion bottoms out at the real APPS_DIR and
// reattaches "mid", that reattached "mid" is a real on-disk dirent again,
// and lstat can tell us it's a symlink even though it doesn't resolve.
// Left unchecked, the tail ("tail") would be lexically appended onto that
// symlink's OWN path instead of onto where it actually points, which is
// exactly the chained-dangling-symlink and dangling-`..`-target escapes
// (see safeAppDir's task d39b85ce follow-up). So before reattaching the
// next segment we lstat the rebuilt parent and, if it's a symlink, route
// it through resolveSymlinkChain (mutually recursive with this function)
// BEFORE appending — resolving the chain segment by segment in kernel
// order, one hop per actual symlink followed. `depth` is the shared
// MAX_SYMLINK_DEPTH budget from resolveSymlinkChain, threaded through so a
// manufactured cycle across this mutual recursion still terminates.
// The root side deliberately KEEPS its one-level fallback: if APPS_DIR
// itself does not exist there is nothing inside it to check, so the two
// sides intentionally do not share this helper.
async function bestEffortReal(path: string, depth = 0): Promise<string> {
  try {
    return await realpath(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const parent = dirname(path);
    if (parent === path) return path; // reached filesystem root
    const parentReal = await bestEffortReal(parent, depth);
    // Same tolerant posture as resolveSymlinkChain's own lstat below: a
    // non-ENOENT error here is treated as "not a symlink" and falls through
    // to the plain lexical reattach, rather than propagating an errno.
    const parentLink = await lstat(parentReal).catch(() => null);
    if (parentLink?.isSymbolicLink()) {
      if (depth >= MAX_SYMLINK_DEPTH) {
        const loopErr = new Error("Too many levels of symbolic links") as NodeJS.ErrnoException;
        loopErr.code = "ELOOP";
        throw loopErr;
      }
      const parentTarget = await readlink(parentReal);
      const resolvedParent = await resolveSymlinkChain(dirname(parentReal), parentTarget, depth + 1);
      return resolve(resolvedParent, basename(path));
    }
    return resolve(parentReal, basename(path));
  }
}

// SYMLOOP_MAX analog: bounds how many hops resolveSymlinkChain will follow
// through a manufactured chain of individually-dangling symlinks. A single
// fully-materialized chain is already bounded by the kernel's own ELOOP
// detection inside bestEffortReal's realpath() call; this guards the case
// that detection can't see — each hop below is a SEPARATE readlink() +
// realpath() round trip (not one syscall spanning the whole chain), so a
// sufficiently long or cyclic manufactured chain would otherwise recurse
// without the kernel ever getting to count it in a single lookup.
const MAX_SYMLINK_DEPTH = 40;

// Resolves a symlink's target (`raw`, as read via readlink()) to its
// best-effort real location, starting from the directory (`base`) the
// symlink itself lives in. Together with bestEffortReal's own
// parent-symlink check above (mutually recursive with this function), this
// closes the escape variants measured against task d39b85ce's follow-up
// review, segment by segment in kernel order, up to MAX_SYMLINK_DEPTH hops:
//   - Chained dangling symlinks (e.g. apps/danger -> apps/mid -> <outside>,
//     where NEITHER leg exists on disk yet), INCLUDING a non-final hop
//     reached only after bestEffortReal rebuilds a missing intermediate
//     segment (e.g. apps/danger -> "mid/tail" where "mid" is itself the
//     dangling link) — the case bestEffortReal's parent-symlink check
//     exists specifically to catch, since this function alone only ever
//     re-lstats its OWN final result, not segments reattached inside
//     bestEffortReal's recursion.
//   - Lexical `..` collapse through an outward-pointing symlink, dangling
//     OR existing (e.g. apps/mid -> <outside> (dangling) with apps/danger
//     -> "mid/../pwned", or apps/hop3 -> <outside>/deep (exists) with
//     apps/danger3 -> "hop3/../newdir"): `raw` is concatenated onto `base`
//     WITHOUT going through path.resolve() (or path.join(), which
//     collapses `..` the same lexical way — see safeAppDir's ENOENT-branch
//     comment) first. Either would collapse the embedded `..` ahead of any
//     symlink check and land back inside APPS_DIR even though the kernel —
//     which applies `..` only AFTER following the symlink ahead of it —
//     lands outside. Keeping `..` as a literal path segment and letting
//     bestEffortReal's realpath()/parent-symlink handling do the resolving
//     applies it in that same, correct order.
// Caveats that remain OUT of scope, still not closed by this: a
// manufactured chain longer than MAX_SYMLINK_DEPTH falls back to the
// tolerant accept posture (same as a kernel ELOOP) rather than being
// rejected outright; the TOCTOU window between this check and a later
// write (the filesystem can change in between); and a symlink that
// resolves to APPS_DIR itself.
async function resolveSymlinkChain(base: string, raw: string, depth = 0): Promise<string> {
  if (depth >= MAX_SYMLINK_DEPTH) {
    const err = new Error("Too many levels of symbolic links") as NodeJS.ErrnoException;
    err.code = "ELOOP";
    throw err;
  }
  const targetPath = isAbsolute(raw) ? raw : base + sep + raw;
  const real = await bestEffortReal(targetPath, depth);
  // A non-ENOENT lstat error here (EACCES, EIO, a dirent racing away, ...)
  // is deliberately swallowed as "not a symlink": it stops the chain at the
  // current candidate and returns it as-is rather than propagating an
  // internal errno, matching this module's existing tolerant posture for
  // unresolvable link classes (see safeAppDir's own non-ENOENT branch).
  const link = await lstat(real).catch(() => null);
  if (!link?.isSymbolicLink()) return real;
  const nextTarget = await readlink(real);
  return resolveSymlinkChain(dirname(real), nextTarget, depth + 1);
}

const APP_NAME = /^[a-zA-Z0-9_-]+$/;
const COMMIT_REF = /^[a-fA-F0-9]{4,40}$|^HEAD~\d{1,3}$/;
// The most objects of one id prefix a rollback asks the type of.
const MAX_COMMIT_CANDIDATES = 32;
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
// The BRANCH_NAME regex moved to ./branch-name.ts so src/deploy/engine.ts
// can validate the auto-detected branch without importing this module.
const MAX_LOG_LINES = 1000;

export async function safeAppDir(name: string): Promise<string> {
  if (!APP_NAME.test(name)) throw new RelayConfigError("Invalid app name");
  const appsRoot = resolve(env.APPS_DIR);
  const dir = resolve(appsRoot, name);
  // `startsWith(appsRoot + sep)` (not just `appsRoot`) prevents a sibling-name
  // prefix false-positive: without the trailing separator `appsRoot = /apps`
  // would accept `/appsteak/...` as contained. Mirrors assertComposeFileContained.
  if (dir !== appsRoot && !dir.startsWith(appsRoot + sep)) {
    throw new RelayConfigError("Invalid app path");
  }
  // Resolve APPS_DIR's real path FIRST, then rebuild the app dir from that
  // resolved root before resolving symlinks on the app dir itself — both
  // sides of the containment check below must go through the same
  // normalization. Building the child from the unresolved `appsRoot` (via
  // `dir` above) and only falling back to that unresolved string when
  // `realpath(dir)` fails (ENOENT — the app doesn't exist yet, e.g. an app
  // never deployed) compares an unresolved child against a resolved parent.
  // That's a false positive whenever APPS_DIR's own path crosses a symlink
  // (e.g. /tmp -> /private/tmp or /var -> /private/var): the nonexistent
  // child keeps the symlinked prefix while the parent loses it, so a
  // genuinely-contained app dir looks like it escapes. Deriving the
  // fallback from `appsReal` keeps both sides in the same normalized form
  // while still resolving (and rejecting) a symlink escape inside the app
  // dir itself. The same trailing-separator guard applies after realpath,
  // so a symlink to a sibling-prefixed directory (e.g. /apps/x -> /appsteak)
  // cannot escape.
  const appsReal = await realpath(appsRoot).catch(() => appsRoot);
  const realBase = resolve(appsReal, name);
  const real = await realpath(realBase).catch(async (err: NodeJS.ErrnoException) => {
    // Only ENOENT gets the dangling-symlink treatment below. Every other
    // error class (ELOOP, ENOTDIR, EACCES, ...) keeps the pre-existing
    // tolerant fallback to the in-dir child path, same posture as
    // listApps' deliberate ELOOP tolerance: this check stays scoped to
    // the dangling-link case, and the kernel cannot follow what it
    // cannot resolve, so nothing new escapes through that fallback.
    if (err.code !== "ENOENT") return realBase;
    // realpath() throws ENOENT both when `realBase` simply doesn't exist yet
    // (a never-deployed app: fall back to the unresolved path, handled
    // below) and when it exists as a DANGLING top-level symlink whose
    // target doesn't exist yet — e.g. APPS_DIR/<name> -> /etc, planted
    // before the target path is created. realpath can't resolve a target
    // that doesn't exist, so it ENOENTs in both cases; lstat (which does
    // NOT follow symlinks) tells them apart. For the symlink case we
    // resolve the link target ourselves via resolveSymlinkChain() — the
    // same normalization realpath would apply once the target exists,
    // generalized to follow a CHAIN of dangling symlinks segment by
    // segment in kernel order, up to MAX_SYMLINK_DEPTH hops (not just the
    // immediate one, and including a dangling symlink reattached mid-chain
    // by bestEffortReal, not only a chain's own final leg) and to apply an
    // embedded `..` in kernel order rather than lexically (see
    // resolveSymlinkChain's own comment for exactly which variants this
    // closes and which caveats remain) — and reject it here if that
    // target escapes APPS_DIR, instead of silently falling back to the
    // in-dir child path and letting a later write follow the link out.
    const link = await lstat(realBase).catch(() => null);
    if (link?.isSymbolicLink()) {
      try {
        const target = await readlink(realBase);
        const resolvedTarget = await resolveSymlinkChain(dirname(realBase), target);
        if (resolvedTarget !== appsReal && !resolvedTarget.startsWith(appsReal + sep)) {
          throw new RelayConfigError("App path escapes APPS_DIR");
        }
      } catch (linkErr) {
        if (linkErr instanceof RelayConfigError) throw linkErr;
        // Same posture as the non-ENOENT branch above: an unresolvable
        // link target (ELOOP chain — including a manufactured chain
        // exceeding MAX_SYMLINK_DEPTH — EACCES, a dirent racing away)
        // falls back to the pre-existing in-dir child path instead of
        // leaking a raw errno out of the API as a 500.
        return realBase;
      }
    }
    return realBase;
  });
  if (real !== appsReal && !real.startsWith(appsReal + sep)) {
    throw new RelayConfigError("App path escapes APPS_DIR");
  }
  return real;
}

export function validateCommitRef(ref: string): string {
  // A caller is not held to the type at run time: a non-string is refused too.
  if (typeof ref !== "string" || !COMMIT_REF.test(ref)) throw new Error("Invalid commit reference");
  return ref;
}

export function validateServiceName(name: string): string {
  if (!SERVICE_NAME.test(name)) throw new Error("Invalid service name");
  return name;
}

export function validateBranch(branch: string): string {
  // Implemented in ./branch-name.ts (shared with src/deploy/engine.ts); this
  // export keeps `apps.validateBranch` the entry-point guard the routes use.
  return validateBranchName(branch);
}

/** A `branch` given in a deploy request that `origin` has no branch of. */
export class UnknownBranchError extends Error {}

/**
 * Refuse a requested branch that `origin` does not have, before the pull, any
 * hook or container. Only a definite answer refuses: after a failed or
 * timed-out lookup the deploy goes on, and its pull step, which looks the branch
 * up again, fails if it gets no commit either.
 */
export async function assertBranchOnRemote(dir: string, branch: string): Promise<void> {
  const remote = await lsRemoteBranch(dir, branch);
  if (remote.absent) throw new UnknownBranchError(`No branch '${branch}' on remote origin`);
}

export function clampLogLines(lines?: number): number {
  const floored = Math.floor(lines ?? 50);
  return !Number.isFinite(floored) || floored < 1 ? 50 : Math.min(floored, MAX_LOG_LINES);
}

export async function listApps(): Promise<Array<{ name: string; configured: boolean; health?: string; commit?: string; upstream?: UpstreamInfo }>> {
  try {
    const entries = await readdir(env.APPS_DIR, { withFileTypes: true });
    // Follow symlinks: isDirectory() returns false for symlinks, so stat() to resolve
    const names = await Promise.all(
      entries.map(async (e) => {
        if (e.isDirectory()) return e.name;
        if (e.isSymbolicLink()) {
          const s = await stat(resolve(env.APPS_DIR, e.name)).catch((err: NodeJS.ErrnoException) => {
            if (err.code === "ENOENT" || err.code === "ELOOP") return null;
            throw err;
          });
          if (s?.isDirectory()) return e.name;
        }
        return null;
      }),
    );
    const dirs = names.filter((n): n is string => n !== null);

    return Promise.all(dirs.map(async (name) => {
      try {
        // Resolve every entry through the same containment check every write path
        // uses, so an entry that points outside APPS_DIR (an escaping symlink, or
        // a name that is not a valid app name) is listed as unconfigured and
        // never has its config read or git run in it. safeAppDir is inside this
        // per-entry try on purpose: one refused entry must not end the listing.
        const dir = await safeAppDir(name);
        const config = await loadRelayConfig(dir);
        const [commit, upstream] = await Promise.all([
          runGit("rev-parse", ["--short", "HEAD"], dir, { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS }),
          getUpstreamWithin(dir),
        ]);
        // A failed read can still have printed text, which is no commit.
        const shown = (commit.exitCode === 0 && commit.stdout.trim()) || "unknown";
        return { name, configured: true, health: config.health, commit: shown, upstream };
      } catch {
        return { name, configured: false };
      }
    }));
  } catch {
    return [];
  }
}

export async function getAppDetail(name: string) {
  const dir = await safeAppDir(name);
  const config = await loadRelayConfig(dir);
  // Both are read-only queries, bounded by the shared COMPOSE_QUERY_TIMEOUT_MS:
  // unbounded they inherit the 300 s step default and a wedged git or docker
  // daemon holds the operation lock for minutes on a detail read.
  const commit = await runGit("rev-parse", ["--short", "HEAD"], dir, { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS });
  const ps = await runExec("docker", ["compose", "-f", config.compose_file, "ps", "--format", "json"], dir, { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS });
  const upstream = await getUpstreamWithin(dir, upstreamTuning.detailBudgetMs);

  return {
    name,
    config,
    // Empty, not "unknown", when the read failed: a client compares this value
    // with a rollback's commits, where only an empty string is no evidence.
    commit: commit.exitCode === 0 ? commit.stdout.trim() : "",
    upstream,
    // A non-zero ps exit (a timeout kill included) keeps the existing contract
    // of null, which the panel renders as an unhealthy app, as for any failed
    // `compose ps` today.
    containers: ps.exitCode === 0 ? ps.stdout.trim() : null,
  };
}

export async function deployApp(name: string, options?: { branch?: string; force?: boolean }) {
  // Held until the deploy is over, and handed down to deploy().
  const { entry, release } = acquireOperationEntry("deploy", name);
  try {
    const dir = await safeAppDir(name);
    // Claimed before anything of the app is read: while it is busy, its tree
    // is changing, and the answer is the conflict.
    claimApp(entry, dir);
    // Validated before the config load: that load runs git, and an invalid
    // branch is rejected with no exec at all.
    const branch = options?.branch ? validateBranch(options.branch) : undefined;
    // The deploy config (and with it the `pre_update` / `command` shell hooks)
    // comes from the checked-out COMMIT, not from the working tree: a container
    // that can write the checkout must not be able to plant what the relay runs.
    // An untracked or uncommitted `.relay.yml` fails here as a RelayConfigError,
    // before any hook runs.
    const config = await loadHeadRelayConfig(dir);
    if (branch) await assertBranchOnRemote(dir, branch);
    return await deploy({ appDir: dir, config, branch, force: options?.force, heldOperation: entry });
  } finally {
    release();
  }
}

/**
 * The stream route's deploy. A caller that passes a `branch` runs
 * assertBranchOnRemote first, while it can still answer with a status code.
 */
export async function deployAppStreaming(
  name: string,
  options?: { branch?: string; force?: boolean; heldOperation?: ActiveOperation },
  onStep?: (step: import("../deploy/engine.js").DeployStep) => void,
) {
  assertOperationAllowed("deploy"); // fail fast; deploy() takes the real lock
  const dir = await safeAppDir(name);
  // Branch first, then the committed config: same order and reasons as deployApp.
  const branch = options?.branch ? validateBranch(options.branch) : undefined;
  const config = await loadHeadRelayConfig(dir);
  return deploy({
    appDir: dir,
    config,
    branch,
    force: options?.force,
    // The route's own lock entry, with the app claimed on it; deploy()'s prune
    // does not read it as a competing operation (see
    // DeployOptions.heldOperation).
    heldOperation: options?.heldOperation,
    onStep,
  });
}

/**
 * Returned when preflight rejects the standalone rollback. Mirrors
 * deploy/engine.ts's `DeployBlockedResult` shape (`blocked: true` +
 * `preflight`) so the HTTP and MCP surfaces can branch on the same `"blocked"
 * in result` check they already use for a blocked deploy, instead of
 * throwing a flat Error message that would read identically to any other
 * rollback failure (bad commit ref, docker build failure, ...). The working
 * tree has already been reset to `target` by the time this can be returned
 * (see rollbackApp below), so `commitAfter` reflects that — the rollback is
 * blocked, not silently a no-op.
 */
export interface RollbackBlockedResult {
  success: false;
  blocked: true;
  preflight: PreflightReport;
  commitBefore: string;
  commitAfter: string;
}

export interface RollbackResult {
  success: true;
  commitBefore: string;
  commitAfter: string;
}

/**
 * Where a rollback failed relative to `git reset --hard`. `before_reset`: HEAD
 * did not move and the working tree was not touched (unknown app, a target
 * that does not stand for one commit). `after_reset`: a reset was attempted
 * or succeeded, so any failure from that point (the reset itself failing
 * part-way, invalid .relay.yml at the target, compose build/up) can leave the
 * working tree or the running app broken. Surfaced as an additive `phase` field on the HTTP error
 * body so callers (deploy-panel) can tell the two apart.
 */
export type RollbackPhase = "before_reset" | "after_reset";

/** Read the rollback phase tagged onto a thrown error, if any. */
export function rollbackPhaseOf(err: unknown): RollbackPhase | undefined {
  if (err instanceof Error) {
    const phase = (err as Error & { rollbackPhase?: unknown }).rollbackPhase;
    if (phase === "before_reset" || phase === "after_reset") return phase;
  }
  return undefined;
}

export async function rollbackApp(
  name: string,
  toCommit?: string,
): Promise<RollbackResult | RollbackBlockedResult> {
  const { entry, release } = acquireOperationEntry("rollback", name);
  let phase: RollbackPhase = "before_reset";
  try {
    return await rollbackAppInner(entry, name, toCommit, () => { phase = "after_reset"; });
  } catch (err) {
    // Preserve error class and message for HTTP status mapping; only add phase tag.
    if (err instanceof Error) (err as Error & { rollbackPhase?: RollbackPhase }).rollbackPhase = phase;
    throw err;
  } finally {
    release();
  }
}

/**
 * The checked-out commit for a rollback's record, or "" when it could not be
 * read: never the text of a failed read, and never a placeholder a client could
 * take for a commit. It does not stop the rollback, which can be what repairs a
 * checkout whose HEAD is broken; the target lookup is the gate.
 */
async function readHeadCommit(dir: string): Promise<string> {
  const read = await runGit("rev-parse", ["HEAD"], dir, { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS });
  return read.exitCode === 0 ? read.stdout.trim() : "";
}

/** One read-only git query of the rollback target lookup; its stdout. */
async function queryTarget(target: string, subcommand: "cat-file" | "rev-parse", args: string[], dir: string): Promise<string> {
  const read = await runGit(subcommand, args, dir, { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS });
  // A lookup cut off at a limit, or one git failed on, says nothing about
  // whether the commit exists.
  if (read.killReason) {
    const limit = read.killReason === "timeout"
      ? `timed out after ${COMPOSE_QUERY_TIMEOUT_MS} ms`
      : "exceeded the output limit";
    throw new Error(`Rollback failed: commit '${target}' not looked up: git ${subcommand} ${limit}`);
  }
  if (read.exitCode !== 0) {
    // `--verify` exits non-zero for a revision that names no commit. The other
    // queries only do so when git itself fails: no match is an empty answer.
    const failure = args[0] === "--verify"
      ? `unknown commit '${target}': `
      : `commit '${target}' not looked up: git ${subcommand} failed: `;
    throw new Error(`Rollback failed: ${failure}` + capStepOutput(read.stderr));
  }
  return read.stdout.trim();
}

/**
 * The full id of the commit a rollback target stands for. A hex value counts
 * only as an object id or the start of one: `--disambiguate` lists objects and
 * never looks at refs, so a tag or branch with the same name has no say. Only
 * `HEAD~N` is handed to git as a revision.
 */
async function resolveRollbackTarget(target: string, dir: string): Promise<string> {
  if (target.startsWith("HEAD~")) {
    return queryTarget(target, "rev-parse", ["--verify", `${target}^{commit}`], dir);
  }

  const listed = await queryTarget(target, "rev-parse", [`--disambiguate=${target}`], dir);
  const candidates = listed.split("\n").filter(Boolean);
  if (candidates.length > MAX_COMMIT_CANDIDATES) {
    throw new Error(`Rollback failed: ambiguous commit '${target}': too many objects start with it, give more characters`);
  }
  const commits: string[] = [];
  for (const id of candidates) {
    if (await queryTarget(target, "cat-file", ["-t", id], dir) === "commit") commits.push(id);
  }
  const [commit, ...others] = commits;
  if (commit === undefined) {
    throw new Error(`Rollback failed: unknown commit '${target}': no commit has this id`);
  }
  if (others.length > 0) {
    throw new Error(`Rollback failed: ambiguous commit '${target}': more than one commit starts with it, give more characters`);
  }
  return commit;
}

async function rollbackAppInner(
  entry: ActiveOperation,
  name: string,
  toCommit: string | undefined,
  markReset: () => void,
): Promise<RollbackResult | RollbackBlockedResult> {
  const dir = await safeAppDir(name);
  // One deploy or rollback per app: claimed before anything of the app is read.
  claimApp(entry, dir);
  // Only a missing, null or empty value takes the default: any other falsy
  // value a caller passes is refused like every malformed one.
  const target = (toCommit ?? "") === "" ? "HEAD~1" : validateCommitRef(toCommit!);

  const commitBefore = await readHeadCommit(dir);

  // Resolve the target to a commit BEFORE touching the tree, so an unknown or
  // ambiguous value fails as before_reset with nothing modified. This also comes
  // before the marker is written: a rollback that cannot name its target never
  // starts to change anything and so leaves no marker.
  const commit = await resolveRollbackTarget(target, dir);

  // The rollback is about to change the working tree: leave a marker before the
  // first reset (see the deploy marker in deploy/engine.ts), so a relay that
  // dies from here on is found at the next start and recorded as an
  // `interrupted` rollback. It is removed on every exit path — success, a
  // blocked preflight return and a thrown error — so it only ever stands on
  // disk while the rollback runs or after the relay died during one. If the
  // marker cannot be written the rollback still runs (the write logs a
  // warning), just as a deploy continues without its marker.
  const marker = createDeployMarker(dir, "rollback");
  try {
    await marker.write(commitBefore, "pre_update", Date.now());

    // Mark the phase BEFORE the reset runs: a `git reset --hard` that exits
    // non-zero (or is killed by the step timeout) can already have rewritten
    // part of the working tree, so any failure from here on is after_reset.
    markReset();
    const checkout = await runGit("reset", ["--hard", commit], dir);
    if (checkout.exitCode !== 0) throw new Error("Rollback failed: " + capStepOutput(checkout.stderr));

    // Reload .relay.yml against the tree `git reset --hard` just moved to —
    // same rationale as deploy/engine.ts's "reload .relay.yml" step: the
    // commit being rolled back TO may carry its own compose_file/health/
    // rollback values, and the preflight + build/up below must validate and
    // run against THAT config, not whatever was loaded from the pre-reset
    // tree. (If the rolled-back commit's .relay.yml is itself invalid,
    // the loader throws RelayConfigError here, same as every other
    // safeAppDir()-then-load call site in this module.)
    // It is read from the commit the reset just checked out, not from the
    // working tree, for the same reason as in deployApp: `compose_file` and the
    // timeouts below must come from what was pushed.
    const config = await loadHeadRelayConfig(dir);

    // Same gate, same rationale, as deploy/engine.ts's rollbackIfEnabled: the
    // 2026-07-15 incident class (docker silently auto-creating an empty
    // bind-mount directory over a deployed app's config) applies just as much
    // to this standalone rollback path as it does to auto-rollback or a
    // forward deploy. `only: ROLLBACK_CRITICAL_CHECKS` restricts the battery
    // to exactly the three in ROLLBACK_CRITICAL_CHECKS (the mount congruence,
    // the bind-mount sources and `compose_drift`) — the other checks
    // (`git_clean`/`git_remote_reachable` protect a `git pull`, which this
    // function never runs; the rest are non-critical signal) are never even
    // started, so this emergency-restore path isn't waiting on runExec calls
    // (30 s to 300 s each) that buy it nothing. `phase: "all"` stays explicit
    // so every phase bucket (pre-pull and post-pull) is visited —
    // `only` then narrows within that to just those three.
    const preflight = await runPreflightChecks({
      appDir: dir,
      config,
      phase: "all",
      force: true,
      only: ROLLBACK_CRITICAL_CHECKS,
    });
    if (!preflight.passed) {
      const commitAfter = await readHeadCommit(dir);
      return { success: false, blocked: true, preflight, commitBefore, commitAfter };
    }

    const build = await runExec("docker", ["compose", "-f", config.compose_file, "build"], dir, stepExecOptions(config));
    if (build.exitCode !== 0) throw new Error("Rebuild failed: " + capStepOutput(build.stderr));

    const up = await runExec("docker", ["compose", "-f", config.compose_file, "up", "-d"], dir, stepExecOptions(config));
    if (up.exitCode !== 0) throw new Error("Restart failed: " + capStepOutput(up.stderr));

    const commitAfter = await readHeadCommit(dir);
    return { success: true, commitBefore, commitAfter };
  } finally {
    // remove() never throws, so it cannot mask the result or the error above.
    await marker.remove();
  }
}

// Alias of the shared COMPOSE_QUERY_TIMEOUT_MS (deploy/timeouts.ts) for the
// read-only `docker compose logs` call in fetchLogs: unbounded it would
// inherit the 300 s step default and hold a wedged compose/logs process for
// minutes. Kept exported so the tests still pin the option passed to runExec.
export const FETCH_LOGS_TIMEOUT_MS = COMPOSE_QUERY_TIMEOUT_MS;

export async function fetchLogs(name: string, lines?: number, service?: string) {
  const dir = await safeAppDir(name);
  const config = await loadRelayConfig(dir);
  const n = clampLogLines(lines);
  const svc = service ? validateServiceName(service) : "";

  const result = await runExec(
    "docker",
    ["compose", "-f", config.compose_file, "logs", `--tail=${n}`, "--no-color", ...(svc ? [svc] : [])],
    dir,
    { timeoutMs: FETCH_LOGS_TIMEOUT_MS },
  );

  if (result.killReason === "timeout") {
    throw new Error(`Failed to get logs: timed out after ${FETCH_LOGS_TIMEOUT_MS} ms`);
  }
  if (result.exitCode !== 0) throw new Error("Failed to get logs: " + result.stderr);
  return { app: name, lines: n, logs: result.stdout };
}

// Standalone pre-flight runs that are in flight now, keyed by the RESOLVED app
// directory (`safeAppDir`'s answer, not the name in the request: two names can
// reach one directory through a symlink, and one directory must not be checked
// twice at once). Two requests for one app that overlap share the run that is
// already going and get its answer, a rejection included. The entry goes with
// the run on both outcomes, so nothing is cached: the next call reads
// `.relay.yml` and the disk again. Different apps never wait for each other,
// and nothing bounds the number of apps running at once: each run is the
// bounded checks themselves. They deploy nothing, but they are not free of
// writes: in a containerized relay the mount probe writes a marker file into
// APPS_DIR, starts a throwaway container to read it and removes the file.
// The deploy and the rollback are not involved: `deploy/engine.ts` and
// `rollbackApp` call `runPreflightChecks` directly, so they never join a run
// here nor wait for one.
const preflightRuns = new Map<string, Promise<PreflightReport>>();

// One shared run: the config is read inside it, so every caller of a run sees
// the same `.relay.yml`. The entry is removed on both outcomes from inside the
// run, and one promise carries the answer (no `finally` chain, so a rejection
// has no second promise nobody handles).
async function sharedPreflightRun(dir: string): Promise<PreflightReport> {
  try {
    const config = await loadRelayConfig(dir);
    const report = await runPreflightChecks({ appDir: dir, config });
    preflightRuns.delete(dir);
    return report;
  } catch (err) {
    preflightRuns.delete(dir);
    throw err;
  }
}

export async function runPreflight(name: string): Promise<PreflightReport> {
  const dir = await safeAppDir(name);
  const shared = preflightRuns.get(dir);
  if (shared !== undefined) return shared;
  // The entry is registered before the run can settle: `sharedPreflightRun`'s
  // first step awaits, so its removal always finds the entry here.
  const run = sharedPreflightRun(dir);
  preflightRuns.set(dir, run);
  return run;
}
