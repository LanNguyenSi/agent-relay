---
type: invariant
title: Deploy preflight phase model — which checks run when, and rollback's config source
description: runPreflightChecks splits its 9 checks across pre-pull/post-pull/all phases by when each check has signal; force bypasses only non-critical checks; only (PR #73) restricts the battery to named checks regardless of phase, skipping the excluded checks' runExec calls entirely rather than just discarding their results — both rollback gates use it to run only the three critical rollback checks; auto-rollback always reruns against prePullConfig/preCommandConfig, never the post-pull reloaded config, even when the new commit disabled rollback, while the standalone rollbackApp re-reads .relay.yml from the commit it resets to.
tags: [deploy, preflight, phases, rollback, force, only]
timestamp: 2027-01-01T09:10:16Z
sources:
  - src/deploy/preflight.ts
  - src/deploy/engine.ts
  - src/services/apps.ts
  - docs/security.md
---

# Deploy preflight phase model — which checks run when, and rollback's config source

`runPreflightChecks` (`src/deploy/preflight.ts:83-109#"return { passed, checks };"`) does not always run all 9 checks. A `phase` option (`PreflightPhase = "pre-pull" | "post-pull" | "all"`, default `"all"`) selects a subset, because half the checks only have signal against one side of `git pull`.

## The 9 checks, by phase

Pre-pull (`phase === "pre-pull" || "all"`), against the tree as it sits before any pull:

- `git_clean` — non-critical.
- `git_remote_reachable` — non-critical.
- `apps_root_mount_congruence` — **critical**. Placed pre-pull deliberately: it has signal about the host/relay `APPS_DIR` view, not about the app's git tree, so pulling first buys nothing (`engine.ts:418-423#"// doesn't fire, the operator's WIP stays intact."`).

Post-pull (`phase === "post-pull" || "all"`), against the freshly-pulled tree and the reloaded `.relay.yml`:

- `compose_file_exists` — critical.
- `containers_running` — non-critical.
- `traefik_labels` — non-critical.
- `health_defined` — critical.
- `compose_bind_mount_sources_exist` — **critical**. Post-pull placement means a `.relay.yml`/compose fix that lands in the same commit as a new bind-mount path is checked against the tree that actually has it (`preflight.ts:474-486#"contract enforced here."`).
- `compose_drift`: **critical**. Compares the compose file in the working tree with the file at the checked-out commit, just before `compose build` (`src/deploy/compose-drift.ts`; what it does and does not cover is in [docs/security.md](../security.md#relayyml-shell-exec-trust-boundary)). A tracked file that differs, or a git failure, refuses the build even with `force`; an untracked file or one outside the app checkout passes with a `WARNING:` message, and so does a difference in line endings alone (CRLF against LF, decided in-process on the bytes read, without asking git; `ident`, `working-tree-encoding` and `filter` conversions are drift). The commit decides the path too: every directory on the compose path is looked up with `git ls-tree`, a symlink there must be the same symlink at the commit (it is then followed by its committed link text), and a tracked directory replaced by a symlink is refused.

`checkGitClean` and `checkGitRemoteReachable` run only pre-pull in the default flow, not in both slices. A successful pull has just reached the remote; it does not prove the tree is clean, because a pull succeeds over a modified file that it does not touch, and `git_clean` is a non-critical check of the tree as it is before the pull (`engine.ts:517-519#"// re-running them here would just duplicate signal."`).

## Force: which checks it can skip, and why two can't be skipped

`runPreflightChecks` gates on **all** checks by default, or only **critical** checks when `force: true` (`preflight.ts:104-106#": checks.every((c) => c.passed);"`):

```
passed = force ? checks.filter(c => c.critical).every(c => c.passed) : checks.every(c => c.passed)
```

Five of the 9 are critical and survive `force`: `compose_file_exists`, `health_defined`, `apps_root_mount_congruence`, `compose_bind_mount_sources_exist`, `compose_drift`. The `DeployOptions.force` JSDoc (`engine.ts:74-83#"force?: boolean;"`) states the rationale for the two APPS_DIR checks explicitly: `compose_file_exists`/`health_defined` are critical because a deploy simply cannot succeed without them, but `apps_root_mount_congruence` and `compose_bind_mount_sources_exist` are critical for a different reason — letting either through **silently masks a deployed app's on-host config with an empty directory** (the APPS_DIR mismatch failure class: the docker daemon auto-creates a missing bind-mount source as an empty directory rather than erroring) instead of merely failing the deploy. `force` is "I know what I'm doing, skip the git checks", not "let a mount mismatch corrupt my app's on-disk config" — those are different risk classes, so force's semantics deliberately does not extend to them (`engine.ts:425-433#"// failure class)."`). `compose_drift` is critical for the same reason: it stops a compose file nobody pushed from being built, and the JSDoc names it among the checks that still gate.

## Auto-rollback always uses the pre-pull (or pre-command) config, never the reloaded one

Every `rollbackIfEnabled` call site passes the config captured **before** the mutating step it's rolling back from, not the config reloaded after `git pull` / the custom command:

- `defaultFlowDeploy` closes over `prePullConfig` (the parameter named `config` at `engine.ts:411#"const { appDir, config: prePullConfig, onStep } = options;"`) and passes it to every `rollbackIfEnabled(prePullConfig, ...)` call (`engine.ts:504#"await rollbackIfEnabled(prePullConfig"`, `engine.ts:555#"await rollbackIfEnabled(prePullConfig"`, `engine.ts:565#"await rollbackIfEnabled(prePullConfig"`, `engine.ts:576#"await rollbackIfEnabled(prePullConfig"`, `engine.ts:585#"await rollbackIfEnabled(prePullConfig"`) — including the post-health-check rollback, which runs *after* `config` (the post-pull reload) was used for the build/up/health steps themselves.
- `customCommandDeploy` does the same with `preCommandConfig` (`engine.ts:601#"const { appDir, config: preCommandConfig, onStep } = options;"`, calls at `engine.ts:665#"await rollbackIfEnabled(preCommandConfig"`, `engine.ts:674#"await rollbackIfEnabled(preCommandConfig"`).

This is deliberate, not an oversight: `rollback: boolean` is read from whichever config is passed to `rollbackIfEnabled` (`engine.ts:948#"if (!config.rollback) {"`), and the engine always passes the pre-mutation one on purpose. A commit that ships a broken app **and** flips `rollback: false` in the same commit does not get to disable its own safety net — the pre-pull value of `rollback` (from the last-known-good commit) governs whether the *current* deploy's rollback fires; the new `rollback: false` only takes effect starting with the *next* deploy. Regression-pinned by `src/deploy/engine.test.ts` "rollback boolean honors pre-pull config, not post-pull" (`engine.test.ts:508#"rollback boolean honors pre-pull config"`). The same reasoning is why `rollbackIfEnabled`'s rebuild/restart steps use the pre-pull `compose_file` too, and why the health check that closes the rollback (step `rollback: health check`, run after a successful `compose up` through the same `runHealthCheck` a deploy uses) probes the pre-pull `health`, `health_port` and `compose_file`, not the post-pull ones (pinned for every pull-path rollback trigger, reload failure, compose build, compose up, post_update and the forward health check, by the `it.each` "probes with the pre-deploy health path, port and compose_file" in `engine.test.ts`): `git reset --hard` restores the OLD tree, where the OLD `compose_file` is the one on disk — regression-pinned by a separate test, "rolls back using pre-pull compose_file when reload fails" (`engine.test.ts:479-505#"expect(rollbackBuildCalls.at(-1)?.[1]).toContain("`, rationale comment at `engine.test.ts:495-497#"// NEW compose_file path may not exist."`).

The standalone rollback (`rollbackApp`, `src/services/apps.ts:422-584#"return { success: true, commitBefore, commitAfter }"`, behind `POST /api/apps/:name/rollback` and the MCP `relay_rollback` tool) works the other way: after `git reset --hard` it re-reads `.relay.yml` from the target commit, out of the commit object and not from the working tree (`apps.ts:539-550#"const config = await loadHeadRelayConfig(dir)"`) and uses that config for its preflight gate and for `compose build`/`up` (`apps.ts:565-581#"up.exitCode !== 0"`).

## Rollback gates on `only` three checks, not `phase`'s whole battery

Both rollback call sites — `rollbackApp` (`services/apps.ts:565-571`) and
the auto-rollback path `rollbackIfEnabled` (`engine.ts:960-965#"only: ROLLBACK_CRITICAL_CHECKS,"`) — pass
`phase: "all", force: true` **and** `only: ROLLBACK_CRITICAL_CHECKS`
(`preflight.ts:77-81#"COMPOSE_DRIFT_CHECK_NAME,"`), where `ROLLBACK_CRITICAL_CHECKS` is exactly
`["apps_root_mount_congruence", "compose_bind_mount_sources_exist", "compose_drift"]`. `only`
(`PreflightOptions.only`, `preflight.ts:45-61#"only?: readonly string[];"`) is a third, independent
knob alongside `phase` and `force`: unlike `force` (which still runs every
check for the given phase and only changes how `passed` is computed), a
check name not in `only` is never pushed onto the `tasks` array at all
(`preflight.ts:88-101#"if (include(COMPOSE_DRIFT_CHECK_NAME)) tasks.push(checkComposeDrift(appDir, config.compose_file));"`) — its `runExec` call never fires.

This matters specifically for rollback because it's the emergency-restore
path: before `only` existed, both rollback gates ran the full
battery via `phase: "all"` (git status, git ls-remote, docker compose ps,
the mount-congruence `docker run` probe, …) before compose build/up could
restore the last-known-good containers, even though 6 of those checks
either protect a `git pull` (which rollback never runs) or are non-critical
signal already thrown away by `force: true`. `only` makes that skip literal
instead of just discarding the results: `phase: "all"` still visits both
phase buckets (`apps_root_mount_congruence` is bucketed pre-pull,
`compose_bind_mount_sources_exist` and `compose_drift` post-pull — the same
either/or split described above), but within each bucket only a check whose name is in
`only` is started. `phase: "pre-pull"`/`"post-pull"` alone could not
express "exactly these three, spanning both buckets" — hence `phase: "all"`
stays required alongside `only`, not replaced by it. Regression-pinned by
`src/deploy/preflight.test.ts`'s "only parameter" describe block (checks
the excluded git/docker calls are never made, not just filtered from the
report) and by the `only` assertions in both `apps.test.ts`'s and
`engine.test.ts`'s rollback-preflight-gate tests.

## Command-mode deploys and the standalone/MCP preflight view

Command-mode (`.relay.yml` with a `command:` field) has no natural pre/post-pull split — the command is opaque, so `customCommandDeploy` runs preflight once, pre-command, with no `phase` argument (`engine.ts:612#"const preflight = await runPreflightChecks({ appDir, config: preCommandConfig"`), which defaults to `"all"`. The same default applies to the two entry points that inspect current disk state without deploying: `runPreflight` in `src/services/apps.ts` (backing both the standalone `GET /api/apps/:name/preflight` HTTP route and the MCP `relay_preflight` tool) starts its runs through `sharedPreflightRun`, which calls `runPreflightChecks` with no `phase` (`apps.ts:639-640#"const report = await runPreflightChecks({ appDir: dir, config });"`), so every run it starts is the full 9-check battery against whatever is on disk right now. It is also the only one of these call sites that shares a run: simultaneous calls for one resolved app directory join the run already in flight (`preflightRuns` keyed by that directory, `apps.ts:631#"const preflightRuns = new Map<string, Promise<PreflightReport>>();"`, entry removed when the run settles so nothing is cached), while the deploy and rollback preflights above call `runPreflightChecks` directly and never join or wait for a shared run.

## The in-flight marker starts where the deploy starts changing things

A deploy leaves a marker file `.relay-deploy-<app>.<uuid>.json` in `APPS_DIR` (`DeployMarker` in `src/deploy/engine.ts`) so that a relay that dies mid-deploy is found at the next start, when `reconcileInterruptedDeploys` turns every marker into an `interrupted` history entry. The marker is written after the preflight that can block the deploy and before the first step that changes anything: in the default flow after the pre-pull preflight passed, with `phase: "pre_update"`; in command mode after its single pre-command preflight passed, with `phase: "command"`. A deploy blocked at that preflight writes no marker. A deploy blocked at the post-pull preflight has already pulled, so it does have one, and like every other exit it removes the marker in the `finally` of `deploy()` (a removal that does not settle within the write limit is logged and may land later). The marker's `phase` is the first mutating phase only and is not updated as the deploy proceeds, so it does not say where the old process died.

## What this doc does not restate

Why `.relay.yml` is re-read after `git pull` (so a commit that fixes a broken config takes effect the same deploy) is covered in [docs/security.md](../security.md#why-relayyml-is-re-read-after-git-pull) and not duplicated here.
