import { readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readBoundedRegularFile } from "../config/bounded-file.js";
import { readCommittedFile, resolveHeadCommit } from "../config/committed-file.js";
import { classifyGitFailure, describeGitFailure } from "../config/git-failure.js";
import { runExec } from "./exec.js";
import type { PreflightCheck } from "./preflight.js";
import { COMPOSE_QUERY_TIMEOUT_MS } from "./timeouts.js";

// The compose file docker reads is the one in the working tree of the app
// checkout, and a container that bind-mounts the checkout can rewrite it
// after the pull: a changed image, a privileged service, a host mount. The
// relay reads `.relay.yml` from the commit for the same reason; the compose
// file is read by docker itself, so the relay cannot hand docker the
// committed bytes. What it can do is refuse to build when the file on disk
// is not the file that was committed.
//
// What this check does and does not establish:
//  - It compares the bytes of the working-tree file with the blob at the
//    checked-out commit (`git cat-file`, through readCommittedFile) just
//    before `docker compose build`. A tracked file that differs is refused,
//    and `force` does not override it: the point is to stop content that
//    nobody pushed from reaching docker.
//  - It does not close the window between this read and docker's own read
//    of the file, and it does not look at what the compose file references
//    (`include`, `extends`, `env_file`, build contexts, Dockerfiles).
//  - A compose file that is not tracked at the commit, or lies outside the
//    app checkout, cannot be compared and is reported as a warning, not
//    refused: gitignored host-specific compose files are a legitimate setup.
//  - A deploy with a custom `command` runs the check before the command; what
//    the command builds itself is not covered.
//  - A committed symlink is compared by its link text; the content of the
//    target is not compared.
//  - Both sides are compared as UTF-8 text, so two files that differ only in
//    bytes that are not valid UTF-8 compare equal.
//  - When the bytes differ, git is asked whether the difference survives its
//    own conversion: `git hash-object --path=<file>` hashes the working-tree
//    file the way `git add` would (`core.autocrlf`, `eol` and `filter`
//    attributes applied) and the id is compared with the committed blob's. An
//    equal id passes with a WARNING that names the conversion; a different id
//    is drift. A git failure in that question is a refusal. The attributes
//    that decide the conversion are the checkout's own, so a writer of the
//    working tree can also write them; what that can change is limited to what
//    git's conversions map to the committed blob (line endings, `$Id$`
//    expansion, an encoding that git re-encodes).
//  - The compose path is resolved through symlinks (the directory part; a
//    symlink as the last component is still compared by its link text). A path
//    that leads into the checkout is compared at the resolved location, and the
//    messages say it was reached through a symlink; one that leads outside the
//    checkout is reported as outside.

export const COMPOSE_DRIFT_CHECK_NAME = "compose_drift";

// Same cap as the other compose reads in preflight.ts.
const COMPOSE_FILE_MAX_BYTES = 1024 * 1024;

function refuse(message: string): PreflightCheck {
  return { name: COMPOSE_DRIFT_CHECK_NAME, passed: false, message, critical: true };
}

function pass(message: string): PreflightCheck {
  return { name: COMPOSE_DRIFT_CHECK_NAME, passed: true, message, critical: true };
}

function isOutside(rel: string): boolean {
  return rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/**
 * The location docker reads: the directory part of the compose path resolved
 * through symlinks, the last component kept as it is. Falls back to the
 * lexical location when a part cannot be resolved (the read then reports it).
 */
async function resolveLocation(appDir: string, composeFile: string): Promise<{ path: string; rel: string }> {
  const lexical = resolve(appDir, composeFile);
  try {
    const realApp = await realpath(appDir);
    const realDir = await realpath(dirname(lexical));
    const path = join(realDir, basename(lexical));
    return { path, rel: relative(realApp, path) };
  } catch {
    return { path: lexical, rel: relative(resolve(appDir), lexical) };
  }
}

// Same runner and locale as the other git reads (committed-file.ts): the
// messages are the untranslated ones git-failure.ts classifies.
function runGit(args: string[], cwd: string) {
  return runExec("env", ["LC_ALL=C", "git", ...args], cwd, { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS });
}

const OBJECT_ID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

type ConversionAnswer = { kind: "same" } | { kind: "different" } | { kind: "failed"; why: string };

/**
 * Does the working-tree file hash, under git's own conversion for its path,
 * to the id of the committed blob?
 */
async function survivesGitConversion(
  appDir: string,
  sha: string,
  gitPath: string,
  file: string,
): Promise<ConversionAnswer> {
  const blob = await runGit(["rev-parse", "--verify", "-q", `${sha}:./${gitPath}`], appDir);
  const blobId = blob.stdout.trim();
  if (blob.killReason !== undefined || blob.exitCode !== 0 || !OBJECT_ID.test(blobId)) {
    return { kind: "failed", why: describeGitFailure(classifyGitFailure(blob)) };
  }
  const hashed = await runGit(["hash-object", `--path=${gitPath}`, "--", file], appDir);
  const hashedId = hashed.stdout.trim();
  if (hashed.killReason !== undefined || hashed.exitCode !== 0 || !OBJECT_ID.test(hashedId)) {
    return { kind: "failed", why: describeGitFailure(classifyGitFailure(hashed)) };
  }
  return hashedId === blobId ? { kind: "same" } : { kind: "different" };
}

export async function checkComposeDrift(appDir: string, composeFile: string): Promise<PreflightCheck> {
  const lexicalRel = relative(resolve(appDir), resolve(appDir, composeFile));
  if (isOutside(lexicalRel)) {
    return pass(
      `WARNING: ${composeFile} is outside the app checkout, so it is not compared with the commit`,
    );
  }
  const location = await resolveLocation(appDir, composeFile);
  if (isOutside(location.rel)) {
    return pass(
      `WARNING: ${composeFile} leads outside the app checkout through a symlink, so it is not compared with the commit`,
    );
  }
  const gitPath = location.rel.split(sep).join("/");
  const throughSymlink = location.rel !== lexicalRel;
  const named = throughSymlink
    ? `${composeFile} (reached through a symlink, resolved to ${gitPath})`
    : composeFile;

  const head = await resolveHeadCommit(appDir);
  if (head.kind === "failed") {
    return refuse(
      `Cannot compare ${named} with the commit: git could not name the checked-out commit: ` +
        describeGitFailure(head.failure),
    );
  }
  const at = `commit ${head.sha.slice(0, 12)}`;

  const committed = await readCommittedFile(appDir, head.sha, gitPath, { maxBytes: COMPOSE_FILE_MAX_BYTES });
  if (committed.kind === "missing") {
    return pass(
      `WARNING: ${named} is not tracked at ${at}, so it is not compared with the commit ` +
        `and docker reads it as it is on disk`,
    );
  }
  if (committed.kind === "too_large") {
    return refuse(`Cannot compare ${named} with ${at}: the committed file is larger than 1 MiB`);
  }
  if (committed.kind === "unreadable") {
    const why = committed.failure === undefined ? "git could not read it" : describeGitFailure(committed.failure);
    return refuse(`Cannot compare ${named} with ${at}: ${why}`);
  }
  if (committed.kind === "invalid_rev") {
    return refuse(`Cannot compare ${named} with the commit: git did not name a full commit id`);
  }

  const path = location.path;
  let working: Awaited<ReturnType<typeof readBoundedRegularFile>>;
  try {
    working = await readBoundedRegularFile(path, { maxBytes: COMPOSE_FILE_MAX_BYTES, followSymlinks: false });
  } catch (err) {
    return refuse(
      `Cannot compare ${named} with ${at}: reading it failed (${(err as NodeJS.ErrnoException).code ?? "error"})`,
    );
  }

  const drifted = (what: string): PreflightCheck =>
    refuse(
      `${named} ${what} ${at}. The compose file in the working tree is not the committed one, ` +
        `so the build is refused (--force does not override this). Review the change with ` +
        `\`git diff -- ${gitPath}\` in the app directory, then commit it or restore the file ` +
        `with \`git checkout -- ${gitPath}\`.`,
    );

  if (working.kind === "content") {
    if (working.content === committed.content) return pass(`${named} matches ${at}`);
    const answer = await survivesGitConversion(appDir, head.sha, gitPath, path);
    if (answer.kind === "same") {
      return pass(
        `WARNING: ${named} differs byte for byte from ${at} only through a checkout conversion ` +
          `(core.autocrlf, an eol or filter attribute); after git's own conversion its content is the committed one`,
      );
    }
    if (answer.kind === "failed") {
      return refuse(
        `Cannot compare ${named} with ${at}: its bytes differ and git could not say whether a checkout ` +
          `conversion explains it: ${answer.why}`,
      );
    }
    return drifted("differs from");
  }
  if (working.kind === "symlink") {
    let linkText: string;
    try {
      linkText = await readlink(path);
    } catch (err) {
      return refuse(
        `Cannot compare ${named} with ${at}: reading the link failed (${(err as NodeJS.ErrnoException).code ?? "error"})`,
      );
    }
    return linkText === committed.content
      ? pass(
          `${named} is a symlink and its link matches ${at}; the content of its target is not compared`,
        )
      : drifted("is a symlink that differs from");
  }
  if (working.kind === "missing") return drifted("is missing from the working tree but is tracked at");
  if (working.kind === "too_large") return drifted("is larger than 1 MiB in the working tree, unlike");
  return drifted("is not a regular file in the working tree, unlike");
}
