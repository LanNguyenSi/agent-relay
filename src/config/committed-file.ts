import { runExec } from "../deploy/exec.js";
import { COMPOSE_QUERY_TIMEOUT_MS } from "../deploy/timeouts.js";

// Reads a file from a commit object instead of from the working tree.
//
// The working tree of an app checkout is content a running container may be
// able to write (a bind mount of the checkout), while a commit object is
// content somebody pushed to the deploy branch. Whatever the relay executes on
// behalf of an app has to come from the second kind, so the deploy paths read
// their `.relay.yml` through here.
//
// How the guarantees are built:
//  - Only `git cat-file` runs, through runExec with an argv array, never a
//    shell. `cat-file` reads the object database: it applies no filter, no
//    textconv and no checkout attribute, and it does not touch the index or
//    the working tree.
//  - The revision must be a full 40-character lowercase hex SHA. It is checked
//    before git is started, so a ref name, an abbreviated id, an option-like
//    string or anything a request carried never reaches git's argv.
//  - The object is addressed as `<sha>:./<path>`, the committed counterpart of
//    `<repoDir>/<path>`. A name that is only in the working tree, or only in
//    the index, does not resolve.
//  - `cat-file -s` reports the object's size first. An object over the cap is
//    refused without being read.
//  - The read itself is bounded too (`maxBufferBytes`), and both calls carry
//    the shared read-only query timeout.
//  - A committed symlink is not followed: its object holds the link text, and
//    that text is all that is returned. A directory at the path is a tree
//    object, which `cat-file blob` refuses.
//
// What this does not cover: whoever can write the repository's `.git`
// directory can create commits and move HEAD, and is therefore on the pushing
// side of this boundary.

const FULL_COMMIT_SHA = /^[0-9a-f]{40}$/;

/** True for a full lowercase hex commit id, the only revision form accepted here. */
export function isFullCommitSha(rev: string): boolean {
  return FULL_COMMIT_SHA.test(rev);
}

export type CommittedReadOutcome =
  | { kind: "content"; content: string }
  /** `rev` is not a full commit SHA; git was not started. */
  | { kind: "invalid_rev" }
  /** git could not resolve the path in that commit (not committed, unknown commit, not a repository). */
  | { kind: "missing" }
  /** The object is larger than the cap. */
  | { kind: "too_large" }
  /** The path resolves, but not to a readable blob (a directory, a timeout, a failed read). */
  | { kind: "unreadable" };

export interface CommittedReadOptions {
  /** Largest accepted object in bytes; an object of exactly this size is read. */
  maxBytes: number;
}

/**
 * Read `relPath` (relative to `repoDir`) as committed in `rev`.
 *
 * `relPath` is chosen by the calling code (a fixed file name), never taken
 * from a request or from repository content.
 */
export async function readCommittedFile(
  repoDir: string,
  rev: string,
  relPath: string,
  options: CommittedReadOptions,
): Promise<CommittedReadOutcome> {
  if (!isFullCommitSha(rev)) return { kind: "invalid_rev" };
  const { maxBytes } = options;
  const object = `${rev}:./${relPath}`;

  const size = await runExec("git", ["cat-file", "-s", object], repoDir, {
    timeoutMs: COMPOSE_QUERY_TIMEOUT_MS,
  });
  if (size.killReason !== undefined) return { kind: "unreadable" };
  if (size.exitCode !== 0) return { kind: "missing" };
  const sizeText = size.stdout.trim();
  if (!/^[0-9]+$/.test(sizeText)) return { kind: "unreadable" };
  if (Number(sizeText) > maxBytes) return { kind: "too_large" };

  const blob = await runExec("git", ["cat-file", "blob", object], repoDir, {
    timeoutMs: COMPOSE_QUERY_TIMEOUT_MS,
    maxBufferBytes: maxBytes,
  });
  // The buffer cap bounds stdout and stderr alike. With a real cap only the
  // object itself can exceed it: a failing git prints one short line.
  if (blob.killReason === "maxbuffer") return { kind: "too_large" };
  if (blob.killReason !== undefined || blob.exitCode !== 0) return { kind: "unreadable" };
  return { kind: "content", content: blob.stdout };
}

/**
 * The full SHA of the commit checked out in `repoDir`, or null when git
 * cannot name one (not a repository, no commit yet, git missing, a timeout).
 */
export async function resolveHeadCommit(repoDir: string): Promise<string | null> {
  const head = await runExec("git", ["rev-parse", "--verify", "HEAD"], repoDir, {
    timeoutMs: COMPOSE_QUERY_TIMEOUT_MS,
  });
  if (head.exitCode !== 0) return null;
  const sha = head.stdout.trim();
  return isFullCommitSha(sha) ? sha : null;
}
