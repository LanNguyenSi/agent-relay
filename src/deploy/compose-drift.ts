import { lstat, readlink } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { readBoundedRegularFile } from "../config/bounded-file.js";
import { readCommittedFile, resolveHeadCommit } from "../config/committed-file.js";
import {
  boundedEscapedExcerpt,
  classifyGitFailure,
  describeGitFailure,
  type GitFailure,
} from "../config/git-failure.js";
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
// The rule behind every branch below: the commit decides, never the working
// tree. Which committed file the compose path stands for, whether a symlink
// on the way is allowed, and what counts as the same content are all read
// from the checked-out commit. Nothing a writer of the working tree can
// create (a symlink, a `.gitattributes`, a directory in place of a link)
// changes what the file is compared with.
//
// What this check does and does not establish:
//  - It compares the bytes at the compose path, the path docker opens, with
//    the blob at the checked-out commit (`git cat-file`, through
//    readCommittedFile) just before `docker compose build`. A tracked file
//    that differs is refused, and `force` does not override it: the point is
//    to stop content that nobody pushed from reaching docker.
//  - Every directory on the compose path is looked at in the working tree
//    and in the commit (`git ls-tree`). A directory that is a symlink in the
//    working tree must be the same symlink in the commit (mode 120000, the
//    same link text), and a symlink in the commit must still be that symlink
//    in the working tree. Anything else is refused: a tracked directory
//    replaced by a symlink would otherwise hand docker another file under
//    the same path. A committed symlink is followed inside the commit, by
//    its committed link text, so the file compared is the committed one the
//    path stands for.
//  - A difference in line endings alone (CRLF against LF, what a checkout
//    with `core.autocrlf` or an `eol` attribute produces) passes with a
//    WARNING. The comparison is done here, on the bytes already read: git is
//    not asked, so the attributes and the configuration of the checkout have
//    no say. Every other conversion (`ident`, `working-tree-encoding`, a
//    `filter`) leaves bytes that differ, and that is drift.
//  - It does not close the window between this read and docker's own read
//    of the file, and it does not look at what the compose file references
//    (`include`, `extends`, `env_file`, build contexts, Dockerfiles).
//  - A compose file that is not tracked at the commit, or lies outside the
//    app checkout (lexically, or through a committed symlink that leads out
//    of it), cannot be compared and is reported as a warning, not refused:
//    gitignored host-specific compose files are a legitimate setup.
//  - A deploy with a custom `command` runs the check before the command; what
//    the command builds itself is not covered.
//  - A committed symlink as the last path component is compared by its link
//    text; the content of its target is not compared.
//  - Both sides are compared as UTF-8 text, so two files that differ only in
//    bytes that are not valid UTF-8 compare equal. A link text that is not
//    valid UTF-8 is refused, because it names a path this check cannot walk.
//  - Messages name the configured compose_file as it is (the schema limits
//    its characters). Every other path, a link text or a location reached
//    through a link, is escaped and bounded, and never placed in a suggested
//    command.

export const COMPOSE_DRIFT_CHECK_NAME = "compose_drift";

// Same cap as the other compose reads in preflight.ts.
const COMPOSE_FILE_MAX_BYTES = 1024 * 1024;

// Longest link text read from the commit (PATH_MAX on Linux).
const LINK_TEXT_MAX_BYTES = 4096;

// Most symlinks followed on one compose path; a loop of committed links ends here.
const MAX_SYMLINKS_FOLLOWED = 8;

// The mode git records for a symlink.
const SYMLINK_MODE = "120000";

function refuse(message: string): PreflightCheck {
  return { name: COMPOSE_DRIFT_CHECK_NAME, passed: false, message, critical: true };
}

function pass(message: string): PreflightCheck {
  return { name: COMPOSE_DRIFT_CHECK_NAME, passed: true, message, critical: true };
}

// The messages put the commands they suggest between backticks, so no text
// that comes from the checkout or from git may bring a backtick of its own.
function withoutBackticks(text: string): string {
  return text.replaceAll("`", "\\x60");
}

/**
 * A path that is not the configured compose_file, made safe for a message:
 * the excerpt escaper's one line, cut at 200 characters, and after that cut
 * each backtick written as an escape too (three characters more per
 * backtick).
 */
function shownPath(text: string): string {
  return withoutBackticks(boundedEscapedExcerpt(text));
}

/** Why git failed, for a message: git's excerpt can quote a path, so it gets the same backtick escape. */
function gitSaid(failure: GitFailure): string {
  return withoutBackticks(describeGitFailure(failure));
}

function leavesCheckout(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function isOutside(rel: string): boolean {
  return rel === "" || leavesCheckout(rel);
}

// Same runner and locale as the other git reads (committed-file.ts): the
// messages are the untranslated ones git-failure.ts classifies.
function runGit(args: string[], cwd: string) {
  return runExec("env", ["LC_ALL=C", "git", ...args], cwd, { timeoutMs: COMPOSE_QUERY_TIMEOUT_MS });
}

type CommittedEntry = { kind: "absent" } | { kind: "entry"; mode: string } | { kind: "failed"; why: string };

/**
 * What the commit holds at `path` (relative to the app directory): nothing,
 * or one tree entry with its mode. `./` keeps git from reading a name that
 * starts with `:` or `-` as anything but a path, and ls-tree matches its
 * path arguments literally.
 */
async function committedEntry(appDir: string, sha: string, path: string): Promise<CommittedEntry> {
  const listed = await runGit(["ls-tree", "-z", sha, "--", `./${path}`], appDir);
  if (listed.killReason !== undefined || listed.exitCode !== 0) {
    return { kind: "failed", why: gitSaid(classifyGitFailure(listed)) };
  }
  if (listed.stdout === "") return { kind: "absent" };
  const entries = listed.stdout.split("\0").filter((entry) => entry !== "");
  const mode = entries.length === 1 ? /^([0-7]{6}) /.exec(entries[0] as string)?.[1] : undefined;
  if (mode === undefined) return { kind: "failed", why: "git did not answer with one tree entry" };
  return { kind: "entry", mode };
}

type LinkText = { kind: "link"; text: string } | { kind: "undecodable" };

/** The link text of the symlink at `path`, refused when it is not valid UTF-8. */
async function readLinkText(path: string): Promise<LinkText> {
  const raw = await readlink(path, { encoding: "buffer" });
  const text = raw.toString("utf8");
  return Buffer.from(text, "utf8").equals(raw) ? { kind: "link", text } : { kind: "undecodable" };
}

type WorkingTreeLink = LinkText | { kind: "none" } | { kind: "failed"; code: string };

/** Whether `path` is a symlink in the working tree; a missing path is not one. */
async function workingTreeLink(path: string): Promise<WorkingTreeLink> {
  try {
    const stat = await lstat(path);
    if (!stat.isSymbolicLink()) return { kind: "none" };
    return await readLinkText(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "none" };
    return { kind: "failed", code: code ?? "error" };
  }
}

type Walk =
  /** The committed path the compose path stands for, and whether a symlink was followed to get there. */
  | { kind: "path"; commitPath: string; throughSymlink: boolean }
  /** A committed symlink (`via`, escaped) leads out of the app checkout. */
  | { kind: "outside"; via: string }
  | { kind: "refused"; message: string };

/**
 * Walk the directory part of the compose path, in the working tree and in
 * the commit together. `parts` is the normalised compose path split into its
 * components; the last one is the file and is not looked at here.
 */
async function walkDirectories(
  appDir: string,
  sha: string,
  at: string,
  composeFile: string,
  parts: string[],
): Promise<Walk> {
  const root = resolve(appDir);
  const cannot = (why: string): Walk => ({
    kind: "refused",
    message: `Cannot compare ${composeFile} with ${at}: ${why}`,
  });
  const notCommitted = (what: string): Walk => ({
    kind: "refused",
    message:
      `${composeFile} cannot be built: ${what}. A directory on the compose path is not the committed one, ` +
      `so the build is refused (--force does not override this). Review the working tree with ` +
      `\`git status\` in the app directory, then commit the change or restore the committed state.`,
  });

  const pending = [...parts];
  const walked: string[] = [];
  let followed = 0;
  let via = "";
  while (pending.length > 1) {
    const name = pending.shift() as string;
    if (name === "..") {
      // Only a committed link text brings `..` here; above the app directory
      // there is nothing the commit can speak for.
      if (walked.length === 0) return { kind: "outside", via };
      walked.pop();
      continue;
    }
    const path = [...walked, name].join("/");
    const shown = shownPath(path);

    const entry = await committedEntry(appDir, sha, path);
    if (entry.kind === "failed") return cannot(`git could not look up ${shown}: ${entry.why}`);
    const committedLink = entry.kind === "entry" && entry.mode === SYMLINK_MODE;

    const link = await workingTreeLink(resolve(root, ...walked, name));
    if (link.kind === "failed") return cannot(`looking at ${shown} failed (${link.code})`);
    if (link.kind === "undecodable") {
      return cannot(`${shown} is a symlink whose link text is not valid UTF-8`);
    }
    if (link.kind === "none") {
      if (committedLink) return notCommitted(`${shown} is a symlink at ${at} but not in the working tree`);
      walked.push(name);
      continue;
    }

    const target = shownPath(link.text);
    if (!committedLink) {
      return notCommitted(`${shown} is a symlink in the working tree (to ${target}) but not at ${at}`);
    }
    const committed = await readCommittedFile(appDir, sha, path, { maxBytes: LINK_TEXT_MAX_BYTES });
    if (committed.kind !== "content") {
      const why =
        committed.kind === "too_large"
          ? "its link text is longer than 4096 bytes"
          : "failure" in committed && committed.failure !== undefined
            ? gitSaid(committed.failure)
            : "git could not read it";
      return cannot(`reading the committed symlink ${shown} failed: ${why}`);
    }
    if (committed.content !== link.text) {
      return notCommitted(`${shown} is a symlink (to ${target}) that differs from the one committed at ${at}`);
    }

    followed += 1;
    if (followed > MAX_SYMLINKS_FOLLOWED) {
      return cannot(`its path passes through more than ${MAX_SYMLINKS_FOLLOWED} symlinks`);
    }
    via = shown;
    let rest = link.text;
    if (isAbsolute(link.text)) {
      if (link.text !== root && !link.text.startsWith(`${root}${sep}`)) return { kind: "outside", via };
      rest = link.text.slice(root.length);
      walked.length = 0;
    }
    pending.unshift(...rest.split("/").filter((part) => part !== "" && part !== "."));
  }
  return { kind: "path", commitPath: [...walked, ...pending].join("/"), throughSymlink: followed > 0 };
}

/** `text` with every CRLF pair written as LF; a lone CR is kept. */
function withLfLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

export async function checkComposeDrift(appDir: string, composeFile: string): Promise<PreflightCheck> {
  const lexicalRel = relative(resolve(appDir), resolve(appDir, composeFile));
  if (isOutside(lexicalRel)) {
    return pass(
      `WARNING: ${composeFile} is outside the app checkout, so it is not compared with the commit`,
    );
  }

  const head = await resolveHeadCommit(appDir);
  if (head.kind === "failed") {
    return refuse(
      `Cannot compare ${composeFile} with the commit: git could not name the checked-out commit: ` +
        gitSaid(head.failure),
    );
  }
  const at = `commit ${head.sha.slice(0, 12)}`;

  const walk = await walkDirectories(appDir, head.sha, at, composeFile, lexicalRel.split(sep));
  if (walk.kind === "refused") return refuse(walk.message);
  if (walk.kind === "outside") {
    return pass(
      `WARNING: ${composeFile} leads outside the app checkout through the committed symlink ${walk.via}, ` +
        `so it is not compared with the commit`,
    );
  }
  const { commitPath, throughSymlink } = walk;
  const named = throughSymlink
    ? `${composeFile} (through a committed symlink, compared as ${shownPath(commitPath)})`
    : composeFile;

  const committed = await readCommittedFile(appDir, head.sha, commitPath, { maxBytes: COMPOSE_FILE_MAX_BYTES });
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
    const why = committed.failure === undefined ? "git could not read it" : gitSaid(committed.failure);
    return refuse(`Cannot compare ${named} with ${at}: ${why}`);
  }
  if (committed.kind === "invalid_rev") {
    return refuse(`Cannot compare ${named} with the commit: git did not name a full commit id`);
  }

  // The path docker opens. Directory symlinks on it were checked against the
  // commit above; the last component is opened without following a link.
  const path = resolve(appDir, composeFile);
  let working: Awaited<ReturnType<typeof readBoundedRegularFile>>;
  try {
    working = await readBoundedRegularFile(path, { maxBytes: COMPOSE_FILE_MAX_BYTES, followSymlinks: false });
  } catch (err) {
    return refuse(
      `Cannot compare ${named} with ${at}: reading it failed (${(err as NodeJS.ErrnoException).code ?? "error"})`,
    );
  }

  // The suggested commands carry the configured compose_file only. Behind a
  // committed symlink git takes no path through the link, so none is given.
  const remedy = throughSymlink
    ? `Review the change with \`git status\` and \`git diff\` in the app directory, then commit it ` +
      `or restore the committed file.`
    : `Review the change with \`git diff -- ${composeFile}\` in the app directory, then commit it ` +
      `or restore the file with \`git checkout -- ${composeFile}\`.`;
  const drifted = (what: string, note: string = ""): PreflightCheck =>
    refuse(
      `${named} ${what} ${at}. The compose file in the working tree is not the committed one, ` +
        `so the build is refused (--force does not override this). ${remedy}${note}`,
    );
  // git shows no change for a file its own checkout conversion rewrote, so
  // the commands above come back empty for the conversions that are refused.
  const conversionNote =
    " If git shows no change, the checkout rewrites the file through an ident, working-tree-encoding " +
    "or filter attribute; only a line-ending conversion is accepted, so take that attribute off the compose file.";

  if (working.kind === "content") {
    if (working.content === committed.content) return pass(`${named} matches ${at}`);
    if (withLfLineEndings(working.content) === withLfLineEndings(committed.content)) {
      return pass(
        `WARNING: ${named} differs from ${at} only in its line endings (CRLF against LF), as a checkout ` +
          `that converts line endings writes it (core.autocrlf, an eol attribute); apart from the line ` +
          `endings its content is the committed one`,
      );
    }
    return drifted("differs from", conversionNote);
  }
  if (working.kind === "symlink") {
    let link: LinkText;
    try {
      link = await readLinkText(path);
    } catch (err) {
      return refuse(
        `Cannot compare ${named} with ${at}: reading the link failed (${(err as NodeJS.ErrnoException).code ?? "error"})`,
      );
    }
    if (link.kind === "undecodable") {
      return refuse(`Cannot compare ${named} with ${at}: its link text is not valid UTF-8`);
    }
    const entry = await committedEntry(appDir, head.sha, commitPath);
    if (entry.kind === "failed") {
      return refuse(`Cannot compare ${named} with ${at}: git could not look it up: ${entry.why}`);
    }
    if (entry.kind !== "entry" || entry.mode !== SYMLINK_MODE) {
      return drifted("is a symlink in the working tree but a file at");
    }
    return link.text === committed.content
      ? pass(
          `${named} is a symlink and its link matches ${at}; the content of its target is not compared`,
        )
      : drifted("is a symlink that differs from");
  }
  if (working.kind === "missing") return drifted("is missing from the working tree but is tracked at");
  if (working.kind === "too_large") return drifted("is larger than 1 MiB in the working tree, unlike");
  return drifted("is not a regular file in the working tree, unlike");
}
