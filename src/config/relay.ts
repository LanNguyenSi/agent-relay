import { z } from "zod";
import * as yaml from "js-yaml";
import { realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { readBoundedRegularFile } from "./bounded-file.js";
import { readCommittedFile, resolveHeadCommit } from "./committed-file.js";
import { describeGitFailure } from "./git-failure.js";
import { yamlErrorPosition } from "./yaml-error.js";

// `compose_file` is passed as a literal runExec arg-array element in
// src/deploy/engine.ts and src/services/apps.ts — never shell-interpolated.
// Shell injection via `compose_file` is therefore not possible regardless
// of the charset. COMPOSE_FILE_PATTERN still serves as defence-in-depth
// and path-charset hygiene: it prevents control characters, whitespace, and
// other non-printable bytes from slipping in and potentially confusing
// docker or a downstream audit tool.
//
// Path-traversal containment (`..`-escapes-outside-APPS_DIR) is enforced
// separately in `loadRelayConfig`, where we have `appDir` and can
// resolve against the filesystem. That lets legitimate sibling-app
// patterns (`compose_file: ../other-app/docker-compose.yml`) validate
// when the resolved path stays under APPS_DIR, while deeper escapes
// (`../../etc/passwd`) still fail. Doing this at parse time would have
// forced a lexical ban on all `..` which is too strict.
//
// `command`, `pre_update`, and `post_update` remain deliberately
// permissive — they are documented as arbitrary shell, and the trust
// boundary for those fields is "push access to the deployed branch".
// Anyone who can edit `.relay.yml` on a deploy branch already has
// equivalent RCE via those hooks; tightening them would break legitimate
// use (pipes, redirects, `docker compose exec backend …`, etc.).
const COMPOSE_FILE_PATTERN = /^[A-Za-z0-9._/-]+$/;

export const relayConfigSchema = z.object({
  name: z.string().min(1, "name is required"),
  health: z.string().min(1, "health endpoint is required").regex(/^\//, "health must be a path starting with '/'"),
  health_port: z
    .number({ error: "health_port must be a number" })
    .int("health_port must be an integer")
    .min(1, "health_port must be at least 1")
    .max(65535, "health_port must be at most 65535")
    .optional(),
  compose_file: z
    .string()
    .regex(
      COMPOSE_FILE_PATTERN,
      "compose_file must only contain letters, digits, '.', '_', '/', or '-'",
    )
    .refine(
      (v) => !v.startsWith("/"),
      "compose_file must be a path relative to the app directory, not absolute",
    )
    .default("docker-compose.yml"),
  command: z.string().optional(),
  pre_update: z.array(z.string()).default([]),
  post_update: z.array(z.string()).default([]),
  rollback: z.boolean().default(true),
  step_timeout_seconds: z
    .number({ error: "step_timeout_seconds must be a number" })
    .int("step_timeout_seconds must be an integer")
    .min(1, "step_timeout_seconds must be at least 1")
    .max(7200, "step_timeout_seconds must be at most 7200")
    .optional(),
  health_retries: z
    .number({ error: "health_retries must be a number" })
    .int("health_retries must be an integer")
    .min(1, "health_retries must be at least 1")
    .max(30, "health_retries must be at most 30")
    .optional(),
  health_interval_seconds: z
    .number({ error: "health_interval_seconds must be a number" })
    .int("health_interval_seconds must be an integer")
    .min(1, "health_interval_seconds must be at least 1")
    .max(60, "health_interval_seconds must be at most 60")
    .optional(),
});

export type RelayConfig = z.infer<typeof relayConfigSchema>;

// Largest `.relay.yml` the relay reads. A real file is well under a few KiB;
// the cap only has to stop an app checkout from making the relay buffer an
// arbitrarily large file.
export const RELAY_CONFIG_MAX_BYTES = 256 * 1024;

export function parseRelayConfig(content: string): RelayConfig {
  let raw: unknown;
  try {
    raw = yaml.load(content);
  } catch (err) {
    // The error reaches API callers and logs and js-yaml's message embeds a
    // snippet of the file, so name only the position.
    if (err instanceof yaml.YAMLException) {
      throw new RelayConfigError(`Invalid YAML in .relay.yml${yamlErrorPosition(err)}`);
    }
    throw err;
  }

  if (raw === null || raw === undefined || typeof raw !== "object") {
    throw new RelayConfigError("Invalid YAML: expected a mapping, got " + typeof raw);
  }

  const result = relayConfigSchema.safeParse(raw);

  if (!result.success) {
    const messages = result.error.issues.map(
      (issue) => `  ${issue.path.join(".")}: ${issue.message}`,
    );
    throw new RelayConfigError(
      "Invalid .relay.yml:\n" + messages.join("\n"),
    );
  }

  return result.data;
}

/**
 * Reject a compose_file whose resolved filesystem location escapes the
 * apps-root directory (the parent of `appDir`). This is the "what the
 * lexical `..`-ban used to try to prevent" check — except it accepts
 * the legitimate sibling-app case (`../other-app/docker-compose.yml`
 * resolves to `APPS_DIR/other-app/docker-compose.yml`, which stays
 * within APPS_DIR) while still rejecting deeper traversals like
 * `../../etc/passwd`.
 *
 * APPS_DIR is derived as `resolve(appDir, "..")` — agent-relay treats
 * every `appDir` as a direct child of the apps root, which is how
 * both the dev mount (`./apps/<name>`) and the production bind mount
 * (`/root/git/<name>` → `/apps/<name>` inside the container) are
 * structured. Deploys never address apps via other layouts.
 */
export async function assertComposeFileContained(
  appDir: string,
  composeFile: string,
): Promise<void> {
  const resolved = resolve(appDir, composeFile);
  const appsDir = resolve(appDir, "..");
  // Lexical containment first: catches `..` escapes and works before the
  // compose file exists on disk. `startsWith(appsDir + sep)` (not just
  // `appsDir`) prevents a sibling-name prefix false-positive — without the
  // trailing separator, `appsDir = /apps` would accept `/appsteak/...`.
  if (!resolved.startsWith(appsDir + sep) && resolved !== appsDir) {
    throw new RelayConfigError(
      `compose_file resolves outside the apps directory ` +
        `(${resolved} is not under ${appsDir})`,
    );
  }
  // Symlink containment: a symlink inside the app directory can stay lexically
  // contained while pointing outside APPS_DIR. Resolve symlinks and re-check
  // against the real apps root. ENOENT means the compose file is not on disk
  // yet (e.g. a fresh checkout) — presence is enforced separately by the
  // deploy preflight (checkComposeFileExists), so skip the symlink check here
  // rather than reject a not-yet-present file.
  let realResolved: string;
  try {
    realResolved = await realpath(resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  const realAppsDir = await realpath(appsDir);
  if (!realResolved.startsWith(realAppsDir + sep) && realResolved !== realAppsDir) {
    throw new RelayConfigError(
      `compose_file resolves through a symlink to outside the apps directory ` +
        `(${realResolved} is not under ${realAppsDir})`,
    );
  }
}

/**
 * Load `.relay.yml` from the WORKING TREE of `appDir`.
 *
 * For read-only views only (app list, app detail, logs, the standalone
 * pre-flight). The working tree is content a container with a bind mount of
 * the checkout can write, so nothing loaded here may decide what a deploy or
 * a rollback executes: those paths use `loadHeadRelayConfig` /
 * `loadCommittedRelayConfig` below, which read the commit.
 */
export async function loadRelayConfig(appDir: string): Promise<RelayConfig> {
  const configPath = join(appDir, ".relay.yml");

  // The checkout is not trusted to be a well-behaved file: a symlink, a FIFO,
  // a hard link to another file or a huge file is refused rather than read
  // (see bounded-file.ts). The messages are generic on purpose: no link
  // target, no content.
  let outcome: Awaited<ReturnType<typeof readBoundedRegularFile>>;
  try {
    outcome = await readBoundedRegularFile(configPath, {
      maxBytes: RELAY_CONFIG_MAX_BYTES,
      followSymlinks: false,
      refuseHardlinks: true,
    });
  } catch (err) {
    throw new RelayConfigError(
      `Failed to read ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (outcome.kind === "missing") {
    throw new RelayConfigError(`No .relay.yml found in ${appDir}`);
  }
  if (outcome.kind === "symlink" || outcome.kind === "not_regular") {
    throw new RelayConfigError(
      `Refusing to read .relay.yml in ${appDir}: it must be a regular file, not a symlink or special file`,
    );
  }
  if (outcome.kind === "hardlinked") {
    throw new RelayConfigError(
      `Refusing to read .relay.yml in ${appDir}: it has more than one hard link`,
    );
  }
  if (outcome.kind === "too_large") {
    throw new RelayConfigError(
      `Refusing to read .relay.yml in ${appDir}: it is larger than ${RELAY_CONFIG_MAX_BYTES / 1024} KiB`,
    );
  }
  const content = outcome.content;

  const config = parseRelayConfig(content);
  await assertComposeFileContained(appDir, config.compose_file);
  return config;
}

/**
 * Load `.relay.yml` as committed in `rev`, never from the working tree.
 *
 * This is the source of every value a deploy or rollback acts on: the
 * `pre_update`, `post_update` and `command` shell hooks, `health` (run as
 * JavaScript in the app container), `compose_file`, `rollback` and the
 * timeouts. A `.relay.yml` that is untracked, staged only, or edited in the
 * working tree without a commit is not what this returns: an untracked one
 * fails as "not committed", an edited one yields the committed text.
 *
 * `rev` must be a full 40-character commit SHA as printed by
 * `git rev-parse HEAD` (see committed-file.ts); anything else is refused
 * before git runs. Size cap, parsing and compose-file containment are the
 * same as for the working-tree loader. The containment check still resolves
 * `compose_file` on disk, where docker will read it.
 */
export async function loadCommittedRelayConfig(appDir: string, rev: string): Promise<RelayConfig> {
  const outcome = await readCommittedFile(appDir, rev, ".relay.yml", {
    maxBytes: RELAY_CONFIG_MAX_BYTES,
  });
  if (outcome.kind === "invalid_rev") {
    throw new RelayConfigError(
      `Refusing to read .relay.yml from a commit in ${appDir}: the revision is not a full 40-character commit SHA`,
    );
  }
  const at = `commit ${rev.slice(0, 12)}`;
  if (outcome.kind === "missing") {
    throw new RelayConfigError(
      `.relay.yml is not committed in ${appDir} at ${at}: a deploy reads it from the commit, ` +
        `so an untracked or uncommitted .relay.yml is not used. ${describeGitFailure(outcome.failure)}`,
    );
  }
  if (outcome.kind === "too_large") {
    throw new RelayConfigError(
      `Refusing to read the committed .relay.yml in ${appDir} at ${at}: it is larger than ${RELAY_CONFIG_MAX_BYTES / 1024} KiB`,
    );
  }
  if (outcome.kind === "unreadable") {
    const reason =
      outcome.failure === undefined
        ? "it is not a regular file in that commit, or git could not read it"
        : outcome.failure.kind === "other"
          ? `it is not a regular file in that commit, or git could not read it: ${describeGitFailure(outcome.failure)}`
          : describeGitFailure(outcome.failure);
    throw new RelayConfigError(`Failed to read the committed .relay.yml in ${appDir} at ${at}: ${reason}`);
  }

  const config = parseRelayConfig(outcome.content);
  await assertComposeFileContained(appDir, config.compose_file);
  return config;
}

/**
 * Load `.relay.yml` as committed in the commit currently checked out in
 * `appDir` (`git rev-parse HEAD`, then `loadCommittedRelayConfig`).
 *
 * Every deploy and rollback path calls this at the point where it needs a
 * config: before the pull, again after the pull or the custom command, and
 * after a rollback's `git reset --hard`.
 */
export async function loadHeadRelayConfig(appDir: string): Promise<RelayConfig> {
  const head = await resolveHeadCommit(appDir);
  if (head.kind === "failed") {
    throw new RelayConfigError(
      `Cannot read .relay.yml from a commit in ${appDir}: git could not name the checked-out commit: ` +
        describeGitFailure(head.failure),
    );
  }
  return loadCommittedRelayConfig(appDir, head.sha);
}

export class RelayConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayConfigError";
  }
}
