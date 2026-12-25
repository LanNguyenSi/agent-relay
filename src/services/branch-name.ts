/**
 * Shared branch-name validation and ref building. Lives in its own module with
 * no imports so `src/services/apps.ts` (a caller-supplied branch at the
 * HTTP/MCP deploy entrypoints), `src/services/upstream.ts` and
 * `src/deploy/engine.ts` (both with the branch of the checkout) enforce the
 * same rule without an import cycle: apps.ts imports engine.ts, so the engine
 * must not import apps.ts back.
 */

// A short name can stand for several refs on a remote (a branch and a tag), so
// a branch name reaches git only as `refs/heads/<name>`, built by `branchRef`.
// The pattern requires a leading letter or digit, so a value is never readable
// as an option. `HEAD` is rejected: it is what a detached checkout reports, and
// git refuses to name a branch `HEAD`, so no legitimate deploy is lost. A value
// starting with `refs/` is a full ref, not the name of a branch.
const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const HEADS = "refs/heads/";

export function validateBranch(branch: string): string {
  if (branch.startsWith("refs/")) throw new Error("Invalid branch name: give the name of the branch, not a full ref (refs/...)");
  if (!BRANCH_NAME.test(branch) || branch === "HEAD") throw new Error("Invalid branch name");
  return branch;
}

/** The only form in which a branch name is handed to git. Throws on an invalid name. */
export function branchRef(branch: string): string {
  return `refs/heads/${validateBranch(branch)}`;
}

/**
 * The branch name behind the output of `git rev-parse --symbolic-full-name
 * HEAD`. Anything that is not under `refs/heads/` comes back unchanged (`HEAD`
 * on a detached checkout), for `validateBranch` to refuse.
 */
export function headBranch(fullName: string): string {
  return fullName.startsWith(HEADS) ? fullName.slice(HEADS.length) : fullName;
}
