import type { ExecResult } from "../deploy/exec.js";
import { COMPOSE_QUERY_TIMEOUT_MS } from "../deploy/timeouts.js";

// Names the reason a read-only git call failed, for the messages that reach
// deployers (the deploy result, the API error body, the logs).
//
// How the classification is built:
//  - The exit status and the kill reason decide first: a killed call is a
//    timeout, whatever it printed, and an exit status of 0 is never a
//    failure here.
//  - The remaining kinds need git's own words. The callers run git with
//    `LC_ALL=C` (see committed-file.ts), so the words are the untranslated
//    ones and the match does not depend on the locale of the relay. A
//    message that matches none of the known phrases is `other`: still
//    reported, with its excerpt, only without a more precise name.
//  - The excerpt is git's stderr made safe to print: bounded, escaped, one
//    line. It is data from the checkout's environment (a path, a revision
//    name), so no control character, line break or terminal escape reaches
//    a log or a response body unescaped.

export type GitFailureKind =
  /** The checkout has no commit yet (HEAD names no commit). */
  | "no-head"
  /** The directory is not inside a git repository. */
  | "not-a-repository"
  /** git refuses the repository because another user owns it (`safe.directory`). */
  | "dubious-ownership"
  /** The path or the revision is not in the object database / the commit. */
  | "unknown-object"
  /** git was killed because it did not answer in time. */
  | "timeout"
  /** Any other failure. */
  | "other";

export interface GitFailure {
  kind: GitFailureKind;
  /** Bounded, escaped, single-line excerpt of git's stderr; empty when git printed nothing. */
  excerpt: string;
}

/** Longest excerpt, in characters of the escaped text (the ellipsis included). */
export const GIT_EXCERPT_MAX_CHARS = 200;

const ELLIPSIS = "...";

// Characters that are not printed as they are: control characters (C0, DEL,
// C1), format characters (bidirectional controls, zero-width characters,
// the byte order mark), line and paragraph separators, surrogates that are
// not part of a pair, private use and unassigned code points.
const UNSAFE_CHARACTER = /^[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Cn}]$/u;

function escapeCodePoint(char: string): string {
  switch (char) {
    case "\\":
      return "\\\\";
    case "\n":
      return "\\n";
    case "\r":
      return "\\r";
    case "\t":
      return "\\t";
    default:
      break;
  }
  if (!UNSAFE_CHARACTER.test(char)) return char;
  const code = char.codePointAt(0) as number;
  return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u{${code.toString(16)}}`;
}

/**
 * `text` as one printable line of at most `maxChars` characters: backslash,
 * line breaks, tabs and every unsafe character are written as escapes, and a
 * cut is marked with an ellipsis. Leading and trailing whitespace is dropped
 * first (git ends its messages with a line break). The cut never splits an
 * escape or a surrogate pair, and only the first part of the input is looked
 * at, so a 10 MiB input costs no more than a short one.
 */
export function boundedEscapedExcerpt(text: string, maxChars: number = GIT_EXCERPT_MAX_CHARS): string {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  // An escape is at most 10 characters wide and a plain character takes one,
  // so no more than 2 * maxChars input characters can matter.
  const window = trimmed.slice(0, maxChars * 2);
  const pieces: string[] = [];
  for (const char of window) pieces.push(escapeCodePoint(char));
  const whole = pieces.join("");
  if (window.length === trimmed.length && whole.length <= maxChars) return whole;

  let out = "";
  for (const piece of pieces) {
    if (out.length + piece.length > maxChars - ELLIPSIS.length) break;
    out += piece;
  }
  return out + ELLIPSIS;
}

const DUBIOUS_OWNERSHIP = /detected dubious ownership/;
const NOT_A_REPOSITORY = /not a git repository/;
// `git cat-file -s <rev>:./<path>` for a path that the commit does not hold
// ("path 'x' does not exist in '<rev>'") or that only exists on disk ("path
// 'x' exists on disk, but not in '<rev>'").
const UNKNOWN_OBJECT = /(?:does not exist in|exists on disk, but not in|Not a valid object name)/;

/**
 * Classify a failed git call. `result` must be from a call that ran with
 * `LC_ALL=C`; a result with exit status 0 and no kill is not a failure and
 * must not be passed in (it comes back as `other`).
 */
export function classifyGitFailure(result: Pick<ExecResult, "exitCode" | "stderr" | "killReason">): GitFailure {
  const excerpt = boundedEscapedExcerpt(result.stderr);
  if (result.killReason === "timeout") return { kind: "timeout", excerpt };
  if (result.killReason !== undefined) return { kind: "other", excerpt };
  if (DUBIOUS_OWNERSHIP.test(result.stderr)) return { kind: "dubious-ownership", excerpt };
  if (NOT_A_REPOSITORY.test(result.stderr)) return { kind: "not-a-repository", excerpt };
  if (UNKNOWN_OBJECT.test(result.stderr)) return { kind: "unknown-object", excerpt };
  return { kind: "other", excerpt };
}

const DESCRIPTIONS: Record<GitFailureKind, string> = {
  "no-head": "the checkout has no commit yet",
  "not-a-repository": "the directory is not a git repository",
  "dubious-ownership":
    "git refuses the checkout because it is owned by a different user than the one running the relay",
  "unknown-object": "git does not know the path in that commit",
  timeout: `git did not answer within ${COMPOSE_QUERY_TIMEOUT_MS / 1000} seconds`,
  other: "git failed",
};

/** One line for a message: the kind, what it means, and git's excerpt when there is one. */
export function describeGitFailure(failure: GitFailure): string {
  const base = `${failure.kind} (${DESCRIPTIONS[failure.kind]})`;
  return failure.excerpt === "" ? base : `${base}; git said: ${failure.excerpt}`;
}
