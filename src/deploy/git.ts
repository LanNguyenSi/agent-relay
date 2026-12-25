// The one place in src/ that starts git and builds its arguments.
// Enforced by the `no-restricted-syntax` rule in eslint.config.mjs, which
// exempts this file; the rule sees only a program, an argument-list entry or a
// command written directly in a `runExec` or `runShell` call as a string or
// template literal, not variables, aliases of the function, member calls or a
// direct `execFile`.
//
// A directory of an app checkout can be a repository of its own, with its own
// configuration, as a submodule is, naming programs that git starts when it
// works inside. The options below keep it from that (limits: docs/security.md).
//
// The set of subcommands is closed. Adding one means deciding here whether it
// works inside submodules and which option prevents that.

import { runExec, type ExecOptions, type ExecResult } from "./exec.js";

const SUBMODULE_OPTIONS = {
  "cat-file": [],
  "ls-remote": [],
  "ls-tree": [],
  // --no-autostash: with `merge.autoStash` or `rebase.autoStash` configured, git
  // stashes local changes around the pull and works inside submodules for it.
  pull: ["--no-recurse-submodules", "--no-autostash"],
  reset: ["--no-recurse-submodules"],
  "rev-parse": [],
  status: ["--ignore-submodules=all"],
} satisfies Record<string, string[]>;

export type GitSubcommand = keyof typeof SUBMODULE_OPTIONS;

// A deploy's pull moves the checkout by a fast-forward or fails. `--ff-only` and
// `--no-rebase` win over `pull.ff`, `merge.ff`, `pull.rebase` and
// `branch.<name>.rebase`; `--strategy` wins over `pull.twohead`, which can name
// a strategy that makes git merge although it could fast-forward.
const FAST_FORWARD_OPTIONS = ["--ff-only", "--no-rebase", "--strategy=recursive"];

function gitArgs(subcommand: GitSubcommand, args: string[]): string[] {
  return [subcommand, ...SUBMODULE_OPTIONS[subcommand], ...args];
}

export function runGit(
  subcommand: GitSubcommand,
  args: string[],
  cwd: string,
  options: ExecOptions = {},
): Promise<ExecResult> {
  return runExec("git", gitArgs(subcommand, args), cwd, options);
}

/**
 * The pull of a deploy: fetch `commit` from `origin` and fast-forward to it.
 * `checkedOut` is the branch the checkout is on (`HEAD` when detached): its
 * `mergeOptions` can ask for a squash, a merge commit or a strategy, which no
 * option of the pull takes back, so they are emptied for this call. The caller
 * checks where HEAD ends up, because git exits 0 and changes nothing when
 * `commit` is behind it.
 */
export function runFastForwardPull(
  commit: string,
  checkedOut: string,
  cwd: string,
  options: ExecOptions = {},
): Promise<ExecResult> {
  // `git -c` ends the key at the first `=`, so such a name cannot be overridden.
  if (checkedOut.includes("=")) {
    throw new Error("The checked-out branch has '=' in its name; switch the checkout to another branch");
  }
  const override = ["-c", `branch.${checkedOut}.mergeoptions=`];
  return runExec("git", [...override, ...gitArgs("pull", [...FAST_FORWARD_OPTIONS, "origin", commit])], cwd, options);
}

/**
 * `runGit` with git's messages untranslated, for callers that classify them.
 * Set through `env`, because runExec builds every child's environment itself.
 */
export function runGitInCLocale(
  subcommand: GitSubcommand,
  args: string[],
  cwd: string,
  options: ExecOptions = {},
): Promise<ExecResult> {
  return runExec("env", ["LC_ALL=C", "git", ...gitArgs(subcommand, args)], cwd, options);
}
