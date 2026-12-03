import { readlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { readBoundedRegularFile } from "../config/bounded-file.js";
import { readCommittedFile, resolveHeadCommit } from "../config/committed-file.js";
import { describeGitFailure } from "../config/git-failure.js";
import type { PreflightCheck } from "./preflight.js";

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
//  - A checkout that converts line endings or applies a filter on checkout
//    (`core.autocrlf`, `eol` or `filter` attributes) shows as drift: the blob
//    is read as committed, without any conversion.

export const COMPOSE_DRIFT_CHECK_NAME = "compose_drift";

// Same cap as the other compose reads in preflight.ts.
const COMPOSE_FILE_MAX_BYTES = 1024 * 1024;

function refuse(message: string): PreflightCheck {
  return { name: COMPOSE_DRIFT_CHECK_NAME, passed: false, message, critical: true };
}

function pass(message: string): PreflightCheck {
  return { name: COMPOSE_DRIFT_CHECK_NAME, passed: true, message, critical: true };
}

export async function checkComposeDrift(appDir: string, composeFile: string): Promise<PreflightCheck> {
  const relPath = relative(resolve(appDir), resolve(appDir, composeFile));
  if (relPath === "" || relPath === ".." || relPath.startsWith(`..${sep}`) || isAbsolute(relPath)) {
    return pass(
      `WARNING: ${composeFile} is outside the app checkout, so it is not compared with the commit`,
    );
  }
  const gitPath = relPath.split(sep).join("/");

  const head = await resolveHeadCommit(appDir);
  if (head.kind === "failed") {
    return refuse(
      `Cannot compare ${composeFile} with the commit: git could not name the checked-out commit: ` +
        describeGitFailure(head.failure),
    );
  }
  const at = `commit ${head.sha.slice(0, 12)}`;

  const committed = await readCommittedFile(appDir, head.sha, gitPath, { maxBytes: COMPOSE_FILE_MAX_BYTES });
  if (committed.kind === "missing") {
    return pass(
      `WARNING: ${composeFile} is not tracked at ${at}, so it is not compared with the commit ` +
        `and docker reads it as it is on disk`,
    );
  }
  if (committed.kind === "too_large") {
    return refuse(`Cannot compare ${composeFile} with ${at}: the committed file is larger than 1 MiB`);
  }
  if (committed.kind === "unreadable") {
    const why = committed.failure === undefined ? "git could not read it" : describeGitFailure(committed.failure);
    return refuse(`Cannot compare ${composeFile} with ${at}: ${why}`);
  }
  if (committed.kind === "invalid_rev") {
    return refuse(`Cannot compare ${composeFile} with the commit: git did not name a full commit id`);
  }

  const path = join(appDir, composeFile);
  let working: Awaited<ReturnType<typeof readBoundedRegularFile>>;
  try {
    working = await readBoundedRegularFile(path, { maxBytes: COMPOSE_FILE_MAX_BYTES, followSymlinks: false });
  } catch (err) {
    return refuse(
      `Cannot compare ${composeFile} with ${at}: reading it failed (${(err as NodeJS.ErrnoException).code ?? "error"})`,
    );
  }

  const drifted = (what: string): PreflightCheck =>
    refuse(
      `${composeFile} ${what} ${at}. The compose file in the working tree is not the committed one, ` +
        `so the build is refused (--force does not override this). Review the change with ` +
        `\`git diff -- ${composeFile}\` in the app directory, then commit it or restore the file ` +
        `with \`git checkout -- ${composeFile}\`.`,
    );

  if (working.kind === "content") {
    return working.content === committed.content
      ? pass(`${composeFile} matches ${at}`)
      : drifted("differs from");
  }
  if (working.kind === "symlink") {
    let linkText: string;
    try {
      linkText = await readlink(path);
    } catch (err) {
      return refuse(
        `Cannot compare ${composeFile} with ${at}: reading the link failed (${(err as NodeJS.ErrnoException).code ?? "error"})`,
      );
    }
    return linkText === committed.content
      ? pass(
          `${composeFile} is a symlink and its link matches ${at}; the content of its target is not compared`,
        )
      : drifted("is a symlink that differs from");
  }
  if (working.kind === "missing") return drifted("is missing from the working tree but is tracked at");
  if (working.kind === "too_large") return drifted("is larger than 1 MiB in the working tree, unlike");
  return drifted("is not a regular file in the working tree, unlike");
}
