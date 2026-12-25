import { access, stat, writeFile, unlink, realpath } from "node:fs/promises";
import { join, resolve, sep, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import * as yaml from "js-yaml";
import type { RelayConfig } from "../config/relay.js";
import { readBoundedRegularFile } from "../config/bounded-file.js";
import { yamlErrorPosition } from "../config/yaml-error.js";
import { runExec } from "./exec.js";
import { runGit } from "./git.js";
import { COMPOSE_QUERY_TIMEOUT_MS } from "./timeouts.js";
import { checkComposeDrift, COMPOSE_DRIFT_CHECK_NAME } from "./compose-drift.js";
import { env } from "../config/env.js";

export interface PreflightCheck {
  name: string;
  passed: boolean;
  message: string;
  critical: boolean;
}

export interface PreflightReport {
  passed: boolean;
  checks: PreflightCheck[];
}

/**
 * Which slice of the preflight battery to run.
 *
 * - "pre-pull" — checks that only carry signal BEFORE `git pull`:
 *   working tree cleanliness (so `git pull` doesn't clobber WIP) and
 *   remote reachability (so we don't bother trying). Both are tautologies
 *   AFTER a successful pull, so the engine runs them in this slice
 *   exclusively.
 * - "post-pull" — checks against the freshly-pulled tree: compose file
 *   present, traefik labels in the compose, health endpoint configured,
 *   containers actually running. Engine runs these after `reload .relay.yml`
 *   so the new commit's config is the one being validated.
 * - "all" — both slices. The standalone `GET /api/apps/:name/preflight`
 *   endpoint and command-mode deploys (where there's no natural pre/post
 *   pull split) use this.
 */
export type PreflightPhase = "pre-pull" | "post-pull" | "all";

export interface PreflightOptions {
  appDir: string;
  config: RelayConfig;
  force?: boolean;
  phase?: PreflightPhase;
  /**
   * Restrict the battery to exactly these check names (`PreflightCheck.name`),
   * regardless of `phase`'s pre-pull/post-pull bucketing. Unlike `force`
   * (which still RUNS every check for the given phase and only changes how
   * `passed` is computed), an omitted check here is never started at all —
   * its `runExec` call never
   * fires. Built for the rollback gate (see `ROLLBACK_CRITICAL_CHECKS`
   * below): a `git reset --hard` rollback is the emergency-restore path and
   * has no business waiting on `git ls-remote` / `docker compose ps` calls
   * whose only purpose is protecting a `git pull` rollback never runs.
   */
  only?: readonly string[];
}

/**
 * The critical checks a rollback is gated on, and nothing else: the two
 * that catch the DooD host/relay `APPS_DIR` mismatch (2026-07-15 incident
 * class), `apps_root_mount_congruence` and `compose_bind_mount_sources_exist`,
 * and `compose_drift` (see compose-drift.ts). Shared by both rollback gates
 * (`rollbackApp` in `services/apps.ts` and `rollbackIfEnabled` in
 * `deploy/engine.ts`) via `only`, so the two paths can't drift on which
 * checks a rollback is gated on. The other 6 checks (`git_clean`,
 * `git_remote_reachable`, `compose_file_exists`, `containers_running`,
 * `traefik_labels`, `health_defined`) either protect `git pull` (which a
 * rollback never runs) or are non-critical signal; gating a rollback on
 * them buys nothing but latency.
 */
export const ROLLBACK_CRITICAL_CHECKS: readonly string[] = [
  "apps_root_mount_congruence",
  "compose_bind_mount_sources_exist",
  COMPOSE_DRIFT_CHECK_NAME,
];

export async function runPreflightChecks(options: PreflightOptions): Promise<PreflightReport> {
  const { appDir, config, force = false, phase = "all", only } = options;
  const wanted = only ? new Set(only) : null;
  const include = (name: string) => wanted === null || wanted.has(name);

  const tasks: Array<Promise<PreflightCheck>> = [];
  if (phase === "pre-pull" || phase === "all") {
    if (include("git_clean")) tasks.push(checkGitClean(appDir));
    if (include("git_remote_reachable")) tasks.push(checkGitRemoteReachable(appDir));
    if (include("apps_root_mount_congruence")) tasks.push(checkAppsRootMountCongruence());
  }
  if (phase === "post-pull" || phase === "all") {
    if (include("compose_file_exists")) tasks.push(checkComposeFileExists(appDir, config.compose_file));
    if (include("containers_running")) tasks.push(checkContainersRunning(appDir, config.compose_file));
    if (include("traefik_labels")) tasks.push(checkTraefikLabels(appDir, config.compose_file));
    if (include("health_defined")) tasks.push(checkHealthDefined(config));
    if (include("compose_bind_mount_sources_exist")) tasks.push(checkComposeBindMountSourcesExist(appDir, config.compose_file));
    if (include(COMPOSE_DRIFT_CHECK_NAME)) tasks.push(checkComposeDrift(appDir, config.compose_file));
  }
  const checks = await Promise.all(tasks);

  const passed = force
    ? checks.filter((c) => c.critical).every((c) => c.passed)
    : checks.every((c) => c.passed);

  return { passed, checks };
}

async function checkComposeFileExists(appDir: string, composeFile: string): Promise<PreflightCheck> {
  const path = join(appDir, composeFile);
  try {
    await access(path);
    return { name: "compose_file_exists", passed: true, message: `${composeFile} found`, critical: true };
  } catch {
    return { name: "compose_file_exists", passed: false, message: `${composeFile} not found in ${appDir}`, critical: true };
  }
}

async function checkContainersRunning(appDir: string, composeFile: string): Promise<PreflightCheck> {
  const result = await runExec(
    "docker",
    ["compose", "-f", composeFile, "ps", "--format", "json", "-q"],
    appDir,
    { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS },
  );
  if (result.killReason === "timeout") {
    return {
      name: "containers_running",
      passed: false,
      message: `Container list read timed out after ${COMPOSE_QUERY_TIMEOUT_MS} ms`,
      critical: false,
    };
  }
  if (result.exitCode !== 0) {
    return { name: "containers_running", passed: false, message: "Failed to check containers: " + result.stderr, critical: false };
  }
  const hasContainers = result.stdout.trim().length > 0;
  return {
    name: "containers_running",
    passed: hasContainers,
    message: hasContainers ? "Containers are running" : "No running containers found — initial deploy?",
    critical: false,
  };
}

// The compose file is read for two checks. Its location is already contained
// to APPS_DIR (assertComposeFileContained), and a symlink inside the apps
// directory is a legitimate layout, so links are followed; what is refused is
// anything that is not a regular file after the follow (FIFO, device,
// directory) and anything over this cap.
const COMPOSE_FILE_MAX_BYTES = 1024 * 1024;

async function checkTraefikLabels(appDir: string, composeFile: string): Promise<PreflightCheck> {
  const path = join(appDir, composeFile);
  try {
    const outcome = await readBoundedRegularFile(path, {
      maxBytes: COMPOSE_FILE_MAX_BYTES,
      followSymlinks: true,
    });
    if (outcome.kind !== "content") {
      return { name: "traefik_labels", passed: false, message: "Could not read compose file", critical: false };
    }
    const content = outcome.content;
    const hasTraefik = content.includes("traefik");
    return {
      name: "traefik_labels",
      passed: hasTraefik,
      message: hasTraefik ? "Traefik labels found" : "No traefik labels in compose file",
      critical: false,
    };
  } catch {
    return { name: "traefik_labels", passed: false, message: "Could not read compose file", critical: false };
  }
}

async function checkHealthDefined(config: RelayConfig): Promise<PreflightCheck> {
  const hasHealth = config.health.trim().length > 0;
  return {
    name: "health_defined",
    passed: hasHealth,
    message: hasHealth ? `Health endpoint: ${config.health}` : "No health endpoint defined",
    critical: true,
  };
}

async function checkGitClean(appDir: string): Promise<PreflightCheck> {
  const result = await runGit("status", ["--porcelain"], appDir, { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS });
  if (result.killReason === "timeout") {
    return {
      name: "git_clean",
      passed: false,
      message: `Git status read timed out after ${COMPOSE_QUERY_TIMEOUT_MS} ms`,
      critical: false,
    };
  }
  if (result.exitCode !== 0) {
    return { name: "git_clean", passed: false, message: "Failed to check git status: " + result.stderr, critical: false };
  }
  const clean = result.stdout.trim().length === 0;
  return {
    name: "git_clean",
    passed: clean,
    message: clean ? "Working tree clean" : "Uncommitted changes detected",
    critical: false,
  };
}

async function checkGitRemoteReachable(appDir: string): Promise<PreflightCheck> {
  const result = await runGit(
    "ls-remote",
    ["--exit-code", "origin", "HEAD"],
    appDir,
    // Read-only: bounded by the shared 30 s so a remote that accepts the
    // connection but never answers costs 30 s here, not the 300 s step
    // default, before the pull is gated.
    { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS },
  );
  if (result.killReason === "timeout") {
    return {
      name: "git_remote_reachable",
      passed: false,
      message: `Git remote read timed out after ${COMPOSE_QUERY_TIMEOUT_MS} ms`,
      critical: false,
    };
  }
  const reachable = result.exitCode === 0;
  return {
    name: "git_remote_reachable",
    passed: reachable,
    message: reachable ? "Git remote is reachable" : "Cannot reach git remote",
    critical: false,
  };
}

const MOUNT_PROBE_FILENAME_PREFIX = ".agent-relay-mount-probe";

/**
 * Incident 2026-07-15: agent-relay runs `docker compose` INSIDE its own
 * container (DooD). The docker daemon resolves compose bind-mount sources
 * against the HOST filesystem, not the relay container's view. When the
 * host's `/apps` didn't match the relay's in-container `env.APPS_DIR`
 * (mounted from `/root/git` on the host), every file bind-mount of a
 * deployed app was silently auto-created by docker as an EMPTY directory
 * on the host — while deploys reported success.
 *
 * This check proves congruence end-to-end through the daemon: write a
 * marker file inside `env.APPS_DIR` (the relay's own view), then ask the
 * daemon — via a throwaway `docker run` bind-mounting `env.APPS_DIR` —
 * to read that same marker back. If the daemon can't see it (bind source
 * missing) or sees something else (bind source is a different directory),
 * the host and relay disagree and the check fails closed.
 *
 * If the relay isn't containerized at all (no `/.dockerenv`), `docker
 * compose` runs directly on the host and congruence holds by construction
 * — nothing to probe.
 *
 * The `/.dockerenv` gate is docker-specific: a relay running under podman
 * or nerdctl would not find that file and would skip the probe entirely
 * (falling through to the "not containerized" pass, incorrectly). The
 * probe also assumes a `cat` binary exists in the relay's own image —
 * true for `node:22-alpine`, but a distroless base image would make the
 * probe container fail to start and this check would fail closed instead
 * of confirming congruence.
 */
async function checkAppsRootMountCongruence(): Promise<PreflightCheck> {
  const name = "apps_root_mount_congruence";
  const appsDir = env.APPS_DIR;

  try {
    await access("/.dockerenv");
  } catch {
    return {
      name,
      passed: true,
      message:
        "Relay is not running inside a container (no /.dockerenv found); " +
        "docker compose runs directly on the host, so the host's and the " +
        `relay's views of ${appsDir} are the same directory by construction.`,
      critical: true,
    };
  }

  const token = randomUUID();
  // Per-invocation filename, not a shared constant path: the relay has no
  // deploy serialization, so a standalone `GET /api/apps/:name/preflight`
  // can overlap a concurrent deploy's own probe. A shared marker name
  // would let one invocation's write/unlink race another's read/write,
  // corrupting the congruence result (and the file) for both. Embedding
  // the token in the filename makes each invocation's marker unique
  // end-to-end.
  const markerFilename = `${MOUNT_PROBE_FILENAME_PREFIX}-${token}`;
  const markerPath = join(appsDir, markerFilename);

  try {
    await writeFile(markerPath, token, "utf-8");

    const { image, cutOff } = await discoverRelayImage();
    if (!image) {
      return {
        name,
        passed: false,
        message:
          `Could not determine the relay's own docker image (tried ` +
          `"docker inspect ${hostname()}" and "docker inspect agent-relay"). ` +
          cutOff.map((note) => `${note}. `).join("") +
          `Cannot verify that the host's view of ${appsDir} is the same ` +
          `directory the relay sees, so refusing to proceed (fail closed) — ` +
          `an undetected mismatch silently mounts empty directories over ` +
          `deployed apps' config files (2026-07-15 incident class). ` +
          `Diagnose with \`docker inspect <relay-container>\` on the docker ` +
          `host, or run the relay container named "agent-relay".`,
        critical: true,
      };
    }

    const probe = await runExec(
      "docker",
      [
        "run",
        "--rm",
        "--network",
        "none",
        "--mount",
        `type=bind,source=${appsDir},target=/probe,readonly`,
        "--entrypoint",
        "cat",
        image,
        `/probe/${markerFilename}`,
      ],
      appsDir,
    );

    const fixHint =
      `Fix: create a host symlink \`${appsDir} -> <real apps dir>\` (the ` +
      `real directory is whatever is bind-mounted at ${appsDir} in the ` +
      `relay's own compose file). Left unfixed, every file bind-mount of a ` +
      `deployed app is silently auto-created by docker as an empty ` +
      `directory on the host while deploys report success (2026-07-15 ` +
      `incident class).`;

    // A probe cut off at a limit answered nothing: whatever it had printed by
    // then is no verdict on the mount, so the limit is the message.
    if (probe.killReason) {
      const said = probe.stderr.trim();
      return {
        name,
        passed: false,
        message:
          `Apps-root mount congruence probe cut off: "docker run" ` +
          `${describeCutOff(probe.killReason, probe.timeoutMs)}` +
          (said ? `. Docker error: ${said}` : ""),
        critical: true,
      };
    }

    if (probe.exitCode !== 0) {
      const stderr = probe.stderr.toLowerCase();
      // Daemon-level error: the bind source itself doesn't exist on the
      // docker host, so the `docker run` never even started the probe
      // container. Distinct from the container-level error below.
      const hostDirMissing =
        stderr.includes("bind source path does not exist") ||
        stderr.includes("invalid mount config");
      if (hostDirMissing) {
        return {
          name,
          passed: false,
          message:
            `Host ${appsDir} does not exist on the docker host. The daemon ` +
            `resolves compose bind-mount sources against the HOST ` +
            `filesystem, not the relay container's view. ${fixHint} ` +
            `Docker error: ${probe.stderr.trim()}`,
          critical: true,
        };
      }
      // Container-level error: the probe container RAN (the bind source
      // exists on the host) but `cat` couldn't find the marker inside it
      // — e.g. BusyBox's `cat: can't open '...': No such file or
      // directory`. That means the host's ${appsDir} exists but is a
      // DIFFERENT directory than the one the relay wrote the marker into
      // (the actual 2026-07-15 incident state). Do not conflate this with
      // "host dir does not exist" above — the incident was exactly this
      // case, where the host directory did exist.
      const markerAbsent = stderr.includes("no such file or directory");
      if (markerAbsent) {
        return {
          name,
          passed: false,
          message:
            `Host ${appsDir} exists but is NOT the same directory the ` +
            `relay sees (probe marker absent — the probe container ran ` +
            `but could not find the marker file). ${fixHint} Docker ` +
            `error: ${probe.stderr.trim()}`,
          critical: true,
        };
      }
      return {
        name,
        passed: false,
        message: `Apps-root mount congruence probe failed unexpectedly: ${probe.stderr.trim() || probe.stdout.trim()}`,
        critical: true,
      };
    }

    const seen = probe.stdout.trim();
    if (seen !== token) {
      return {
        name,
        passed: false,
        message:
          `Host ${appsDir} exists but is NOT the same directory the relay ` +
          `sees (mount probe token mismatch). ${fixHint}`,
        critical: true,
      };
    }

    return {
      name,
      passed: true,
      message: `Host and relay agree on ${appsDir} (mount congruence probe round-tripped)`,
      critical: true,
    };
  } catch (err) {
    return {
      name,
      passed: false,
      message: `Apps-root mount congruence check failed: ${err instanceof Error ? err.message : String(err)}`,
      critical: true,
    };
  } finally {
    await unlink(markerPath).catch(() => {});
  }
}

/**
 * The relay's own container id equals its hostname (docker default), so
 * `docker inspect <hostname>` finds it directly. Fallback to the
 * `agent-relay` container_name convention used by every generated prod
 * compose file, in case hostname resolution is unavailable for some
 * reason. Both candidates come from a trusted source (docker daemon /
 * our own naming convention) but are still passed as a single execFile
 * argv element — never shell-interpolated.
 * Under the read-query limit; `cutOff` names the lookups a limit ended.
 */
async function discoverRelayImage(): Promise<{ image?: string; cutOff: string[] }> {
  const candidates = [hostname(), "agent-relay"];
  const cutOff: string[] = [];
  for (const candidate of candidates) {
    const result = await runExec(
      "docker",
      ["inspect", "--format", "{{.Config.Image}}", candidate],
      env.APPS_DIR,
      { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS },
    );
    const image = result.stdout.trim();
    if (result.exitCode === 0 && image.length > 0) {
      return { image, cutOff };
    }
    if (result.killReason) {
      cutOff.push(`"docker inspect ${candidate}" ${describeCutOff(result.killReason, COMPOSE_QUERY_TIMEOUT_MS)}`);
    }
  }
  return { cutOff };
}

/** What a limit did to a command, for a check's message. */
function describeCutOff(killReason: "timeout" | "maxbuffer", timeoutMs: number | undefined): string {
  if (killReason === "maxbuffer") return "exceeded the output limit";
  return timeoutMs === undefined ? "timed out" : `timed out after ${timeoutMs} ms`;
}

/**
 * Same incident class as checkAppsRootMountCongruence, but scoped to a
 * single app's compose file: `--mount type=bind` (unlike `-v`) does not
 * auto-create a missing host source when the compose file's own bind
 * paths are missing — some other tooling might, so this checks existence
 * from the relay's own filesystem view too, which is what post-pull
 * placement buys us (a `.relay.yml`/compose fix landed in the same
 * commit as an app's new bind-mount path is validated against the
 * FRESHLY pulled tree).
 *
 * We can't know whether a source is meant to be a file or a directory
 * from the compose file alone, so existence — not type — is the
 * contract enforced here.
 */
async function checkComposeBindMountSourcesExist(
  appDir: string,
  composeFile: string,
): Promise<PreflightCheck> {
  const name = "compose_bind_mount_sources_exist";
  const path = join(appDir, composeFile);

  let content: string;
  try {
    const outcome = await readBoundedRegularFile(path, {
      maxBytes: COMPOSE_FILE_MAX_BYTES,
      followSymlinks: true,
    });
    if (outcome.kind !== "content") {
      const reason =
        outcome.kind === "missing"
          ? "file not found"
          : outcome.kind === "too_large"
            ? `larger than ${COMPOSE_FILE_MAX_BYTES / (1024 * 1024)} MiB`
            : "not a regular file";
      return { name, passed: false, message: `Could not read ${composeFile}: ${reason}`, critical: true };
    }
    content = outcome.content;
  } catch (err) {
    return {
      name,
      passed: false,
      message: `Could not read ${composeFile}: ${err instanceof Error ? err.message : String(err)}`,
      critical: true,
    };
  }

  let doc: unknown;
  try {
    doc = yaml.load(content);
  } catch (err) {
    return {
      name,
      passed: false,
      // Position only: js-yaml's message quotes the file, which can hold secrets.
      message: `Could not parse ${composeFile} as YAML${yamlErrorPosition(err)}`,
      critical: true,
    };
  }

  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    return {
      name,
      passed: false,
      message: `${composeFile} does not contain a YAML mapping`,
      critical: true,
    };
  }

  const sources = collectBindMountSources(doc as Record<string, unknown>);
  // Mirrors the containment style in config/relay.ts's
  // assertComposeFileContained: `startsWith(appsDir + sep)` (not just
  // `appsDir`) avoids a sibling-name prefix false-positive. Resolve APPS_DIR
  // with realpath to handle symlinks (e.g. /apps -> /private/apps on macOS);
  // appDir is already realpath-ed from safeAppDir(), so compare both against
  // the resolved real path. ENOENT means the directory doesn't exist yet
  // (e.g. a fresh checkout) — fall back to the lexical form.
  const appsDirLexical = resolve(env.APPS_DIR);
  let appsDir: string;
  try {
    appsDir = await realpath(appsDirLexical);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      appsDir = appsDirLexical;
    } else {
      throw err;
    }
  }

  const toCheck: string[] = [];
  const skipped: string[] = [];

  for (const src of sources) {
    if (src.includes("${")) {
      skipped.push(`${src} (unresolved \${...} interpolation)`);
      continue;
    }
    if (isAbsolute(src)) {
      const resolved = resolve(src);
      const contained = resolved === appsDir || resolved.startsWith(appsDir + sep);
      if (!contained) {
        skipped.push(`${src} (absolute, outside APPS_DIR)`);
        continue;
      }
      toCheck.push(resolved);
    } else {
      // A relative source is normally contained by construction (appDir
      // itself lives under APPS_DIR), but a deep enough `../../..`
      // escape can still resolve outside it — apply the same containment
      // test used for absolute sources above rather than trusting the
      // relative form. appDir is already realpath-ed from safeAppDir(), so
      // resolve relative to it and compare against the realpath-ed appsDir.
      const resolved = resolve(appDir, src);
      const contained = resolved === appsDir || resolved.startsWith(appsDir + sep);
      if (!contained) {
        skipped.push(`${src} (escapes APPS_DIR)`);
        continue;
      }
      toCheck.push(resolved);
    }
  }

  const missing: string[] = [];
  for (const resolved of toCheck) {
    try {
      await stat(resolved);
    } catch {
      missing.push(resolved);
    }
  }

  const skippedNote = skipped.length ? ` Skipped (not checked): ${skipped.join(", ")}.` : "";

  if (missing.length > 0) {
    return {
      name,
      passed: false,
      message:
        `Missing compose bind-mount source path(s) referenced in ` +
        `${composeFile}: ${missing.join(", ")}. The docker daemon resolves ` +
        `compose bind-mount sources against the HOST filesystem; a missing ` +
        `source is silently auto-created by docker as an empty directory on ` +
        `the host, masking what should have been real app config ` +
        `(2026-07-15 incident class). If this is a first deploy and a path ` +
        `is meant to be an intentionally empty data/log directory (e.g. ` +
        `./data, ./logs), create it explicitly on the relay host under the ` +
        `app's directory (\`mkdir -p\`) and redeploy — letting docker ` +
        `auto-create it is exactly what this check refuses to do ` +
        `silently.${skippedNote}`,
      critical: true,
    };
  }

  return {
    name,
    passed: true,
    message: `All ${toCheck.length} compose bind-mount source(s) exist.${skippedNote}`,
    critical: true,
  };
}

/**
 * Collects host-side bind-mount source paths from a parsed compose
 * document: `services.*.volumes` (short `SRC:DST[:MODE]` syntax where
 * SRC looks like a path, and long `type: bind` syntax), plus top-level
 * `configs`/`secrets` entries with a `file:` attribute. Named volumes
 * (short syntax with a bare name, no `./`, `../`, or `/` prefix, and no
 * `${...}` interpolation) are ignored silently — they have no host
 * source to check.
 */
function collectBindMountSources(doc: Record<string, unknown>): string[] {
  const sources: string[] = [];

  const services = doc.services;
  if (services && typeof services === "object") {
    for (const svc of Object.values(services as Record<string, unknown>)) {
      if (!svc || typeof svc !== "object") continue;
      const volumes = (svc as Record<string, unknown>).volumes;
      if (!Array.isArray(volumes)) continue;
      for (const vol of volumes) {
        if (typeof vol === "string") {
          const src = parseShortVolumeSource(vol);
          if (src !== undefined) sources.push(src);
        } else if (vol && typeof vol === "object") {
          const v = vol as Record<string, unknown>;
          if (v.type === "bind" && typeof v.source === "string") {
            sources.push(v.source);
          }
        }
      }
    }
  }

  for (const topKey of ["configs", "secrets"] as const) {
    const section = doc[topKey];
    if (section && typeof section === "object") {
      for (const entry of Object.values(section as Record<string, unknown>)) {
        if (entry && typeof entry === "object") {
          const file = (entry as Record<string, unknown>).file;
          if (typeof file === "string") sources.push(file);
        }
      }
    }
  }

  return sources;
}

function parseShortVolumeSource(vol: string): string | undefined {
  const parts = vol.split(":");
  if (parts.length < 2) return undefined; // anonymous volume target, no source
  const src = parts[0]!;
  const looksLikePath = src.startsWith("./") || src.startsWith("../") || src.startsWith("/");
  const hasInterpolation = src.includes("${");
  if (looksLikePath || hasInterpolation) return src;
  return undefined; // named volume — no host source
}
