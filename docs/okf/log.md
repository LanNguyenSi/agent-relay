# Log

<!-- Add new entries at the top, newest first. -->

- 2027-01-02T06:43:37Z, one deploy or rollback of an app at a time, and typed `force` and `to_commit` (`src/deploy/engine.ts`, `src/services/apps.ts`, `src/api/routes.ts`, `src/mcp/server.ts`, `docs/operations.md`, `CHANGELOG.md`): the lock paragraph names the claim on the app's directory, moved ranges follow the code, the other claims were read against the change and hold. Re-stamped: apps-dir-contract.md, deploy-failure-surfaces.md, deploy-phase-model.md, exec-trust-boundary.md, health-check-reality.md, path-containment-idiom.md.

- 2027-01-01T09:42:08Z, a metrics role with its own server and a listen address (`src/index.ts`, `src/metrics-server.ts`, `src/config/env.ts`, `src/api/routes.ts`, `docs/operations.md`, `docs/security.md`, `CHANGELOG.md`): five docs read against the change. Their statements are about the full relay, whose routes, apps directory and exec call sites are unchanged. Re-stamped: apps-dir-contract.md, deploy-failure-surfaces.md, deploy-phase-model.md, exec-trust-boundary.md, health-check-reality.md.

- 2027-01-01T09:10:16Z, `GET /api/system` reads host metrics per platform in `src/services/system.ts` and answers unreadable values as null (`src/api/routes.ts`, `docs/security.md`, `CHANGELOG.md`): three docs read against the change. `deploy-failure-surfaces.md` and `exec-trust-boundary.md` follow the moved ranges, the latter names the new module; `deploy-phase-model.md` rests on no changed statement. Re-stamped: deploy-failure-surfaces.md, deploy-phase-model.md, exec-trust-boundary.md.

- 2027-01-01T06:12:03Z, re-stamp of `deploy-failure-surfaces.md` after a `CHANGELOG.md` entry on lockfile updates (`minimatch`, `brace-expansion`); no claim rests on that entry and none changed.

- 2026-12-29T08:48:06Z, whether an env write is refused is decided before the edit, from the file and the sent entries (`src/services/env.ts`, `docs/integration.md`, `CHANGELOG.md`): the doc rests on the changelog only for the blocked deploy response (PR #45, `[0.4.0]` section), which still stands there. Re-stamped: deploy-failure-surfaces.md.
- 2026-12-29T07:47:52Z, `install.sh` accepts `RELAY_PORT` only as plain digits from 1 to 65535, before it changes anything (`install.sh`, `docs/operations.md`, `CHANGELOG.md`): three docs read against the change. `apps-dir-contract.md` follows the moved range of the `/apps` check; the statements of the two others hold. Re-stamped: apps-dir-contract.md, deploy-failure-surfaces.md, health-check-reality.md.

- 2026-12-28T12:23:00Z, the 0.11.0 release cut moved the `[Unreleased]` section of `CHANGELOG.md` under `[0.11.0]`; no entry changed. The claim that rests on the changelog (blocked deploy response under `result`, PR #45, `[0.4.0]` section) still resolves. Re-stamped: deploy-failure-surfaces.md.

- 2026-12-28T07:34:47Z, `install.sh` keeps or refuses a preset `AUTH_TOKEN`, reads a token written with a colon or behind a byte order mark, and the shipped compose files mount no SSH directory (`install.sh`, `docs/operations.md`, `docs/security.md`, `CHANGELOG.md`): five docs read against the change. `apps-dir-contract.md` follows the moved range of the `/apps` check; none of the others states how the installer handles the token or the mount. Re-stamped: apps-dir-contract.md, deploy-failure-surfaces.md, deploy-phase-model.md, exec-trust-boundary.md, health-check-reality.md.

- 2026-12-28T06:27:27Z, `health_port` is an integer from 1 to 65535 and standalone pre-flight requests for one app that overlap share one run (`src/config/relay.ts`, `src/services/apps.ts`, `docs/integration.md`, `docs/security.md`, `CHANGELOG.md`): four docs read against the change. `deploy-phase-model.md` names the function that starts the shared run, `path-containment-idiom.md` follows the moved lines in `relay.ts`; the statements of the two others hold. Re-stamped: deploy-failure-surfaces.md, deploy-phase-model.md, exec-trust-boundary.md, path-containment-idiom.md.

- 2026-12-27T15:00:02Z, deploy-failure-surfaces.md re-stamped after the 0.10.0 release cut moved the `[Unreleased]` section of `CHANGELOG.md` under `[0.10.0]`; no entry changed. The doc's claim that rests on the changelog (blocked deploy response under `result`, PR #45, `[0.4.0]` section) still resolves.

- 2026-12-27T12:31:34Z, token length check, contained app listing and moved lines: the claims on safeAppDir, rollbackApp and the exec trust boundary were re-read against the code. Re-stamped: apps-dir-contract.md, deploy-failure-surfaces.md, deploy-phase-model.md, exec-trust-boundary.md, health-check-reality.md, path-containment-idiom.md.

- 2026-12-26T12:28:44Z, a `PUT` of an app's env edits the existing `.env` and keeps the lines it does not change (`src/services/env.ts`, `src/config/bounded-file.ts`, one line in `src/api/routes.ts`, `docs/integration.md`, `docs/architecture.md`, `CHANGELOG.md`): two docs read against the change. The new line in `routes.ts` stands behind every range they cite, and neither states how the env routes read or write the file. Re-stamped: deploy-failure-surfaces.md, exec-trust-boundary.md.

- 2026-12-26T11:46:51Z, a deploy or rollback body that is not valid JSON or carries an unknown key answers 400 before anything runs (`src/api/routes.ts`, `docs/integration.md`, `CHANGELOG.md`): two docs read against the change. `deploy-failure-surfaces.md` follows the moved `routes.ts` ranges and states nothing the new answers contradict; `exec-trust-boundary.md` follows one moved range. Re-stamped: deploy-failure-surfaces.md, exec-trust-boundary.md.

- 2026-12-25T17:56:59Z, a rollback reads `to_commit` only as a commit id: a hex value is matched against commit objects and must stand for exactly one, `HEAD~N` goes through `git rev-parse --verify`, and the reset uses the full id (`src/services/apps.ts`, `src/mcp/server.ts`, `docs/integration.md`, `CHANGELOG.md`): four docs read against the change. `deploy-failure-surfaces.md` describes the target lookup and what counts as `before_reset`, and its ranges in `src/services/apps.ts` and `src/api/routes.ts` follow the moved lines; `deploy-phase-model.md` and `path-containment-idiom.md` follow the moved ranges in `src/services/apps.ts`, their statements on the rollback order and on `safeAppDir` hold; `exec-trust-boundary.md` names `cat-file` and `reset` among the git calls of `src/services/apps.ts`, which go through the same arg-array call as before. Re-stamped: deploy-failure-surfaces.md, deploy-phase-model.md, path-containment-idiom.md, exec-trust-boundary.md.

- 2026-12-25T17:45:06Z, the pull step of a deploy looks the branch up on `origin` and only fast-forwards to the commit that lookup returned; a failed pull reports the commit that is checked out afterwards (`src/deploy/engine.ts`, `src/deploy/git.ts`, `src/services/upstream.ts`, `src/services/apps.ts`, `src/mcp/server.ts`, `docs/security.md`, `docs/operations.md`, `docs/integration.md`, `CHANGELOG.md`): six docs read against the change. None of them states how the pull itself runs or what a failed pull answers, so no statement changed: the pre-pull and post-pull split of `deploy-phase-model.md` and the list of git calls per file in `exec-trust-boundary.md` hold. The citations into `engine.ts`, `engine.test.ts` and `apps.ts` follow the moved lines in four docs. Re-stamped: apps-dir-contract.md, deploy-failure-surfaces.md, deploy-phase-model.md, exec-trust-boundary.md, health-check-reality.md, path-containment-idiom.md.

- 2026-12-25T17:16:26Z, a history file that is there but cannot be used when the relay reads it is left as it is, and every finished deploy or rollback answers with a `historyWarning` naming the cause (`src/services/history.ts`, `docs/operations.md`, `docs/integration.md`, `docs/architecture.md`, `CHANGELOG.md`): three docs read against the change. `deploy-failure-surfaces.md` describes the unusable file in its section on `historyWarning` and names the limit of the remembered read; `apps-dir-contract.md` and `health-check-reality.md` point at other sections of `docs/operations.md` (the APPS_DIR contract, the deploy lifecycle), which did not change. Re-stamped: apps-dir-contract.md, deploy-failure-surfaces.md, health-check-reality.md.

- 2026-12-25T17:05:46Z, lint reports a call that starts git outside `src/deploy/git.ts` (`eslint.config.mjs`, a comment in `src/deploy/git.ts`, `CHANGELOG.md`): one doc read against the change. `deploy-failure-surfaces.md` lists `CHANGELOG.md` as a source and cites no line of it; the new entry changes no statement of the doc. Re-stamped: deploy-failure-surfaces.md.

- 2026-12-25T16:43:50Z, a deploy or rollback request whose JSON body is not an object answers 400 before anything runs (`src/api/routes.ts`, `docs/integration.md`, `CHANGELOG.md`): two docs read against the change. `deploy-failure-surfaces.md` follows the moved `routes.ts` ranges (three lines further down in the deploy handler, six in the rollback handler) and states nothing the new answer contradicts: a blocked deploy, the stream events and the rollback phases are reached only after the body check. `exec-trust-boundary.md` cites `routes.ts` above the edit and needs no text change. Both re-stamped.

- 2026-12-25T10:19:06Z, the relay's git calls are built in one module and carry the options that keep git from working inside submodules (`src/deploy/git.ts`, `src/deploy/engine.ts`, `src/deploy/preflight.ts`, `src/deploy/compose-drift.ts`, `src/config/committed-file.ts`, `src/services/apps.ts`, `src/services/upstream.ts`, `docs/security.md`, `docs/operations.md`, `docs/architecture.md`, `CHANGELOG.md`): six docs read against the change. Their line citations of `engine.ts`, `apps.ts` and `preflight.ts` follow the one line each file gained. `deploy-phase-model.md` no longer says that a successful pull proves a clean tree: a pull succeeds over a modified file that it does not touch. `exec-trust-boundary.md` holds as written: every git call still reaches `runExec` with an arg array, now through `src/deploy/git.ts`, which the doc does not name yet. Where the six name `git pull` or `git reset --hard`, they name the step and not its full arguments, so no other claim changes. The line citations in older entries of this log follow the moved lines as well. Re-stamped: apps-dir-contract.md, deploy-failure-surfaces.md, deploy-phase-model.md, exec-trust-boundary.md, health-check-reality.md, path-containment-idiom.md.

- 2026-12-25T09:30:27Z, a history entry that cannot be written no longer changes the answer of a finished deploy or rollback (`src/services/history.ts`, `src/api/routes.ts`, `src/mcp/server.ts`, `docs/operations.md`, `docs/integration.md`, `docs/architecture.md`, `CHANGELOG.md`): four docs read against the change. `deploy-failure-surfaces.md` gains a section on `historyWarning`; its citations of the `recordDeploy` call sites keep their lines, which now hold the calls that read the warning. The other three make no claim about the history write. Re-stamped: apps-dir-contract.md, deploy-failure-surfaces.md, exec-trust-boundary.md, health-check-reality.md.

- 2026-12-25T09:23:54Z, a branch name reaches git only as its full ref (`src/services/branch-name.ts`, `src/services/upstream.ts`, `src/services/apps.ts`, `src/deploy/engine.ts`, `src/api/routes.ts`, `src/mcp/server.ts`, `docs/security.md`, `docs/operations.md`, `docs/integration.md`, `docs/architecture.md`, `CHANGELOG.md`): six docs read against the change. Their line citations of `engine.ts`, `apps.ts` and `routes.ts` follow the moved lines; none of the six states which ref the pull or the branch lookup names, so no claim changes. The line citations in older entries of this log follow the moved lines as well. Re-stamped: apps-dir-contract.md, deploy-failure-surfaces.md, deploy-phase-model.md, exec-trust-boundary.md, health-check-reality.md, path-containment-idiom.md.

- 2026-12-25T09:03:45Z, processes the relay starts get an allowlisted environment (`src/deploy/child-env.ts`, one line in `src/deploy/exec.ts`, a comment in `src/config/committed-file.ts`, `docs/operations.md`, `docs/security.md`, `docs/integration.md`, `docs/architecture.md`, `CHANGELOG.md`): five docs read against the change. `exec-trust-boundary.md` follows the three moved `exec.ts` ranges; none of the five states what environment a child receives, so no claim changes. Two older entries of this log now name changelog lines in words instead of as citations, and both citations of the PR #45 bullet point at the bullet. Re-stamped: apps-dir-contract.md, deploy-failure-surfaces.md, deploy-phase-model.md, exec-trust-boundary.md, health-check-reality.md.

- 2026-12-25T08:37:24Z, The env API stores values literally (double quotes with escapes for `$`, quotes, backslashes and line breaks) and refuses NUL, unpaired surrogates and a file over 1 MiB; `CHANGELOG.md` gained the entry with its upgrade note. `deploy-failure-surfaces.md` read against the change: it makes no claim about the env file, and its citation of the PR #45 bullet in `CHANGELOG.md` holds. Re-stamped: deploy-failure-surfaces.md.

- 2026-12-24T10:53:03Z, The UTF-8 check of the installer, the rollback text without a commit and the new changelog lines checked against the three docs: no claim changed, the install.sh reference follows. Re-stamped: apps-dir-contract.md, deploy-failure-surfaces.md, health-check-reality.md.

- 2026-12-24T09:53:00Z, Bounded waiting for marker and history writes checked against the five docs: the two that describe the marker life-cycle now name a removal that has not settled, the others make no claim about it. Re-stamped: apps-dir-contract.md, deploy-failure-surfaces.md, deploy-phase-model.md, exec-trust-boundary.md, health-check-reality.md.

- 2026-12-23T16:25:30Z, re-stamp of `deploy-failure-surfaces.md` after a CHANGELOG entry on hono 4.13.28; the entries the page relies on are unchanged.
- 2026-12-23T15:59:07Z, re-stamp of `apps-dir-contract.md`, `deploy-failure-surfaces.md`, `health-check-reality.md` after the installer refuses three more line ends in `APPS_DIR` and limits its diagnostic calls after a failed health check. The cited block of `install.sh` moved; the `/apps` rules, the changelog lines on blocked deploys and the container health check of a deploy did not change.
- 2026-12-23T15:49:33Z, re-stamp of `apps-dir-contract.md`, `deploy-failure-surfaces.md`, `deploy-phase-model.md`, `exec-trust-boundary.md`, `health-check-reality.md`, `path-containment-idiom.md` after a deploy stops at `read commit` whenever its starting commit cannot be read, not only at a limit, a rollback, the app list and the app detail no longer pass on the text of a failed commit read, and the image lookup of the pre-flight got the 30 s limit. The failure page says so; line citations moved on three pages.
- 2026-12-23T12:28:29Z, re-stamp of `apps-dir-contract.md`, `deploy-failure-surfaces.md`, `deploy-phase-model.md`, `exec-trust-boundary.md`, `health-check-reality.md`, `path-containment-idiom.md` after a command that reaches a limit is killed 10 s after SIGTERM, `containers_running`, `git_clean` and the deploy's commit and branch reads got the 30 s limit, and a deploy whose starting commit read was cut off stops at `read commit`. The failure page names that recorded entry; line citations moved on four pages.
- 2026-12-23T08:40:26Z, re-stamp of `apps-dir-contract.md`, `deploy-failure-surfaces.md`, `deploy-phase-model.md`, `exec-trust-boundary.md`, `health-check-reality.md`, `path-containment-idiom.md` after the service list of the health check and the remote pre-flight read got the 30 s limit and `runExec` began to report a command ended by its time limit as a timeout whatever exit code it gives. Read against `src/deploy/exec.ts`, `src/deploy/engine.ts`, `src/deploy/preflight.ts`, `src/services/apps.ts` (one comment), `docs/operations.md` and `CHANGELOG.md`: the limits in the health check doc and the moved citations are corrected in this change, no other statement changes.
- 2026-12-23T08:32:26Z, re-stamp of `apps-dir-contract.md`, `deploy-failure-surfaces.md`, `health-check-reality.md` after the publish workflow started to list the paths that publish an image. Read against `docs/operations.md` (the install and the version-pinning paragraphs changed, the `APPS_DIR` section and the health check paragraph did not), `install.sh` (one comment below the cited block, line count unchanged) and `CHANGELOG.md` (one new entry): no statement changes.
- 2026-12-23T08:05:53Z, re-stamp of `apps-dir-contract.md`, `deploy-failure-surfaces.md`, `health-check-reality.md` after the installer started to check `APPS_DIR` before it writes anything and to limit each attempt of its health wait. Read against `install.sh` and `docs/operations.md`: the `/apps` symlink rules themselves are unchanged and their block is cited at its new lines; the container health check of a deploy, which `health-check-reality.md` describes, is a different one and unchanged; `deploy-failure-surfaces.md` cites the changelog for blocked deploys only. One citation of the changelog in an older entry of this log follows its line.
- 2026-12-22T15:35:33Z, re-stamp of `deploy-failure-surfaces.md` after the changelog got an entry on the base image pinned by digest; the doc cites the changelog for blocked deploys only, no statement changes.
- 2026-12-20T10:48:24Z, re-stamp of `apps-dir-contract.md`, `deploy-failure-surfaces.md`, `deploy-phase-model.md`, `exec-trust-boundary.md`, `health-check-reality.md` and `path-containment-idiom.md` after a manual rollback writes a marker as a deploy does and history writes run one after another (`src/services/apps.ts`, `src/deploy/engine.ts`, `src/services/history.ts`). The claims on markers in `deploy-failure-surfaces.md` are rewritten; line citations into `engine.ts` and `apps.ts` are moved to the new lines, the cited code is the same apart from its indentation in `rollbackAppInner`.
- 2026-12-15T10:49:04Z, okf-staleness workflow re-synced from the okf-kit 0.29.0 template, so text a pull request controls (file names, messages) reaches the job summary and the annotations only escaped; the pin moved from okf-kit@0.18.0 to okf-kit@0.29.0. Measured on this bundle before the change with `okf-kit check --json --require-anchors docs/okf`: at okf-kit@0.18.0, 0 errors, 88 warnings, 2 notices (exit 0); at okf-kit@0.29.0, 0 errors, 90 warnings, 19 notices (exit 0). Difference by rule: citations-resolve notices 2 -> 19; reserved-files-structure warnings 0 -> 2. No error is new.
- 2026-12-14T06:34:26Z, re-stamp of `apps-dir-contract.md`, `deploy-failure-surfaces.md`, `deploy-phase-model.md`, `exec-trust-boundary.md` and `health-check-reality.md` after a deploy the relay died in is recorded as `interrupted` at the next start (`src/deploy/engine.ts`: `DeployMarker` file `.relay-deploy-<app>.<uuid>.json` in `APPS_DIR`, written after the blocking preflight and removed in the `finally` of `deploy()`, and `reconcileInterruptedDeploys` called from `src/server.ts` at start; `recordInterrupted` and the `interrupted` status in `src/services/history.ts`; `docs/operations.md`, `docs/integration.md` and `docs/architecture.md`). Added: the `interrupted` history entry in `deploy-failure-surfaces.md` (with `src/deploy/engine.ts` as a new source) and the marker section in `deploy-phase-model.md`. The change inserted about 160 lines into `engine.ts` and 20 into `engine.test.ts`, so the 23 line citations into them in `deploy-phase-model.md`, `exec-trust-boundary.md` and `health-check-reality.md` were mapped from the diff, read against HEAD and given end-line anchors; historical citations in this log stay as written. Re-read with no claim changed: no working-tree change before the blocking preflight passes (the marker is a file in `APPS_DIR`, not in the app's tree), the in-container probe and its trust boundary, the `APPS_DIR` contract. Check: `npx -y okf-kit@0.18.0 check --require-anchors docs/okf`.
- 2026-12-14T06:27:50Z, re-stamp of `apps-dir-contract.md`, `deploy-failure-surfaces.md`, `exec-trust-boundary.md`, `health-check-reality.md` and `path-containment-idiom.md` after the `health` leading-slash rule (`src/config/relay.ts`: `health` must start with `/`, one line changed, so every `relay.ts` citation keeps its line), the `RELAY_BUILD_CACHE_KEEP` pass-through in `docker-compose.yml`, and the docs changes (`docs/operations.md`: the container healthcheck never touches the Docker socket, a socket error surfaces at the next deploy or pre-flight call; `docs/integration.md`: the self-update `502` body and the full deploy order; `CHANGELOG.md` entries). Re-read at HEAD, no claim changed: `config.health` is still interpolated unescaped into the in-container probe snippet and a `/`-leading value can still carry the breakout the residual in `exec-trust-boundary.md` describes; `path-containment-idiom.md` makes no claim about `health` and its `relay.ts` citations land where they did; the `apps_root_mount_congruence` wording in `apps-dir-contract.md` matches `docs/operations.md`; `health-check-reality.md`'s deploy probe description is untouched and the README still describes no probe behaviour (it now lists the deploy steps in order); `deploy-failure-surfaces.md` cites no changed `CHANGELOG.md` text. Check: `npx -y okf-kit@0.18.0 check --require-anchors docs/okf`.
- 2026-12-07T06:29:07Z, re-stamp of `apps-dir-contract.md`, `deploy-failure-surfaces.md` and `health-check-reality.md` after the ASCII-only blank `PORT` change (`docs/operations.md` and `CHANGELOG.md` describe that a `PORT` of non-ASCII whitespace now stops the relay). None of the three makes a claim about the relay's own `PORT`; `health-check-reality.md` speaks of app health ports only. Content unchanged, timestamps only. The older log citation of the PR #45 bullet is re-pointed from line 230 to line 232 of the CHANGELOG, because the new `### Fixed` bullet shifted it.
- 2026-12-06T11:36:32Z, re-stamp of `apps-dir-contract.md`, `deploy-failure-surfaces.md` and `health-check-reality.md` after #193 (`install.sh`: the pre-write compose guard also refuses a `port-only` re-run over a TLS compose, `::1` counts as loopback in the UFW list and hint; `docs/operations.md`: guard and UFW paragraphs; `CHANGELOG.md`: two bullets). The apps-dir block in `install.sh` is unchanged and moved: citation re-pointed from `install.sh:1078-1126` to `:1135-1183`. No doc claims anything about the compose guard or the UFW hint. The older log citation of the PR #45 bullet is re-pointed from line 228 to line 230 of the changelog.
- 2026-12-06T11:22:28Z, re-stamp of `apps-dir-contract.md`, `deploy-failure-surfaces.md`, `exec-trust-boundary.md` and `health-check-reality.md` after #192 (`src/config/env.ts`: one PORT error message; `src/services/env.ts`: `readAppEnv` reads bounded and refuses a hard link; `src/api/routes.ts`: comment only, line count unchanged; `docs/operations.md`: PORT row; `CHANGELOG.md`: two bullets). No doc claims anything about `readAppEnv`, PORT or the edited `routes.ts` lines; the `docs/operations.md` edit is outside the sections the docs cite. The older log citation of the PR #45 bullet is re-pointed from line 224 to line 228 of the changelog.
- 2026-12-04T14:28:46Z, Re-stamp after the public /health stopped reporting the build identity; the stamped docs make no claim about /health fields.
- 2026-12-04T13:21:26Z, re-verified compose_drift claims after the compose-file symlink now resolves to its tracked target (apps-dir-contract, health-check-reality, deploy-phase-model, exec-trust-boundary, deploy-failure-surfaces)
- 2026-12-04T07:36:55Z, Re-verified after the build, installer header and CI compose changes: install.sh edits were in place (line count unchanged, the contract citation still exact), the docs/operations.md Scripts row and the new CHANGELOG Fixed bullet change no bundle claim; no claim changed.
- 2026-12-04T06:32:40Z, Re-verified after the docs alignment (git command list, module table, check count, health revision, rollback and backup notes): no claim changed.
- 2026-12-03T15:22:43Z, Re-stamp after the compose_drift pre-flight check and head-config error work (batch 231 T6): claims re-verified in the task's implementation and review rounds.
- 2026-12-03T09:42:19Z, re-stamp of all six module docs after the deploy config moved to the commit (`src/config/committed-file.ts` new; `src/config/relay.ts` `loadCommittedRelayConfig`, `loadHeadRelayConfig` and the hard-link refusal; `src/deploy/engine.ts` reload through the committed loader; `src/services/apps.ts` and `src/api/routes.ts` call sites; `docs/security.md`, `docs/integration.md`, `docs/operations.md`, `docs/architecture.md`, `CHANGELOG.md`). Citations were re-pointed with `okf-kit repoint` and by hand in the change itself and re-read in its two reviews: `deploy-phase-model.md` (rollback call lines, reload now via `loadHeadRelayConfig`), `deploy-failure-surfaces.md` (stream pre-check names `loadHeadRelayConfig`), `exec-trust-boundary.md` (`committed-file.ts` added to the `runExec` call sites, hook call lines), `health-check-reality.md` and `path-containment-idiom.md` (moved `engine.ts` and `relay.ts` lines), `apps-dir-contract.md` (no claim affected). Checked with `npx -y okf-kit@0.23.0 check --require-anchors docs/okf`.
- 2026-12-03T07:34:31Z, Re-stamp after bounded config and compose reads (#183); claims re-verified in its review.
- 2026-12-02T17:56:27Z, re-stamped deploy-failure-surfaces.md after the new `docs/architecture.md`: `CHANGELOG.md` gained one `[Unreleased]` Documentation bullet, nothing else changed; the cited `[0.4.0]` PR #45 bullet is unchanged and the claim that a blocked deploy is wrapped under `result` still holds (`src/api/routes.ts:297`). The two log citations of that bullet moved from line 211 to 213 and were re-pointed with `okf-kit repoint`. Checked with `npx -y okf-kit@0.23.0 check --require-anchors docs/okf`.
- 2026-12-02T07:05:31Z, re-stamped deploy-failure-surfaces.md after the minimatch 11.0.10 lockfile and override bump (GHSA-cf2h-pxjq-68xw): `CHANGELOG.md` gained one `[Unreleased]` Security bullet, nothing else changed; the cited `[0.4.0]` PR #45 bullet is unchanged. The 2026-10-31 entry's citation of that bullet now points at its line, `CHANGELOG.md:276#"(PR #45)"`.
- 2026-12-01T07:18:59Z, re-stamped deploy-failure-surfaces.md after the cross-spawn 7.1.2 lockfile bump (GHSA-ghv9-86vm-4v8m): `CHANGELOG.md` gained one `[Unreleased]` Security bullet, nothing else changed. The docs cite `CHANGELOG.md` only by name for released entries, which are unchanged; no line citation moved. The 2026-10-31 entry's citation of CHANGELOG.md line 203 moved down one line with the new bullet and is re-pointed to 204 (same text as before). No doc claim needed correcting. Checked with `npx okf-kit check docs/okf`.
- 2026-11-30T17:47:03Z, re-stamped apps-dir-contract.md, deploy-failure-surfaces.md, health-check-reality.md after the PORT healthcheck agreement change; claims re-verified (none concern PORT or the container HEALTHCHECK)
- 2026-11-30T13:27:54Z, re-stamp after source changes (claims re-verified in the task reviews)
- 2026-11-28T09:43:30Z, re-stamped deploy-failure-surfaces.md and exec-trust-boundary.md after the per-route body caps; routes.ts citations re-pointed and re-verified
- 2026-11-25T13:20:02Z, re-stamp of five module docs after #170 (`src/api/routes.ts`: the rollback error answer builds its body so `phase` is serialised before `error` on the 404, 409 and 400 branches; `src/services/apps.ts`: the four rollback failure messages that embed exec stderr (unknown commit, `git reset --hard`, rebuild, restart) pass it through `capStepOutput`; `src/deploy/engine.ts`: `capStepOutput` is now exported, no line moved; `CHANGELOG.md` gained a Fixed bullet, which shifts the lines below it by two). `deploy-failure-surfaces.md`: #170 had already reworded the rollback failure paragraph; re-read at HEAD against `routes.ts` (the catch block 315-323 builds `errBody` with `phase` first; the blocked branch 307-313 and `recordDeploy` at 315 are unchanged) and `apps.ts` (411-414, 419, the capped messages; the edits replace lines in place, so every `apps.ts` and `routes.ts` citation still resolves): the claims that the route serialises `phase` before `error` and that the embedded stderr is capped by the deploy steps' helper hold. `CHANGELOG.md` is cited only by name for the v0.4.0 blocked-response bullet, which is still present (now line 205, no line number is cited). `deploy-phase-model.md`, `exec-trust-boundary.md`, `health-check-reality.md` and `path-containment-idiom.md`: stale only through the in-place edits in `engine.ts` (one `export` keyword at `capStepOutput`), `apps.ts` (four rollback throw lines) and `routes.ts` (the rollback catch block); their `engine.ts` citations (184-185, 219, 271, 281, 288-289, 292, 301, 352-354, 418, 433-515 and the health-check lines), the `apps.ts` ranges and the `routes.ts` lines they cite all resolve and no line moved; none of them makes a claim about the rollback error body or the stderr cap. No claim or citation needed correcting. Checks: `npx okf-kit@0.22.0 check --require-anchors docs/okf`.
- 2026-11-25T08:26:53Z, re-stamp of all six module docs after #166 (`docs/operations.md` `auto` row of the install modes table, `docs/integration.md` `stream` parameter), #167 (new `src/deploy/timeouts.ts` `COMPOSE_QUERY_TIMEOUT_MS`; `src/deploy/engine.ts` imports it and bounds the failure log tail, adds `--no-color` and names a log-fetch timeout in the step output; `src/services/apps.ts` bounds `getAppDetail`'s `git rev-parse` and `compose ps` and `FETCH_LOGS_TIMEOUT_MS` becomes an alias; `src/services/history.ts` `save()` writes a temp file and renames it over the target; `CHANGELOG.md` gains a Fixed bullet) and #168 (`install.sh` re-run guard for an existing relay compose file and the UFW hint, `docs/operations.md` step 8 and the compose re-run paragraph and a `RELAY_REWRITE` row, `CHANGELOG.md` Security bullet). The #167 and #168 commits had already re-pointed the `engine.ts`, `apps.ts` and `install.sh` citations; every line citation into `engine.ts` (`deploy-phase-model.md`, `exec-trust-boundary.md`, `health-check-reality.md`), `src/services/apps.ts` (`deploy-failure-surfaces.md`, `deploy-phase-model.md`, `path-containment-idiom.md`) and `install.sh` (`apps-dir-contract.md`, 1078-1126) was re-read at HEAD against the cited text. Corrected in `deploy-phase-model.md`: the four `rollbackIfEnabled(prePullConfig, ...)` call lines after the first were not moved with the one import line above them, now `engine.ts:220, 271, 281, 292, 301`. `apps-dir-contract.md`: the install-time symlink block in `install.sh` and the contract section in `docs/operations.md` are unchanged in substance, the new text sits outside both. `health-check-reality.md`: the retry, delay and per-attempt timeout claims match the Deploy lifecycle section of `docs/operations.md` and `runHealthCheck`; the bounded log tail is not part of them. `deploy-failure-surfaces.md`: `history.ts` is cited only for `getHistory` and the atomic write does not change it; the v0.4.0 PR #45 `CHANGELOG.md` bullet is still present (now line 203). `exec-trust-boundary.md` and `path-containment-idiom.md`: no claim affected, citations exact. Re-pointed the older citation of line 183 of CHANGELOG.md in the 2026-10-31 entry to 203, the line it meant (the new bullets sit above it). Checks: `npx okf-kit@0.22.0 check --require-anchors docs/okf`.
- 2026-11-24T10:39:54Z, re-stamp of all six module docs after #164 (the auto-detected branch goes through `validateBranch` in the new `src/services/branch-name.ts` with no `main` fallback, `fetchLogs` in `src/services/apps.ts` gets a 30 s timeout, `src/config/relay.ts` gains `health_retries` and `health_interval_seconds`, `src/deploy/engine.ts` reads them in `runHealthCheck`, `docs/operations.md` and `CHANGELOG.md` follow). The #164 commit had already re-pointed the `src/services/apps.ts` and `src/config/relay.ts` line citations in `deploy-failure-surfaces.md`, `deploy-phase-model.md` and `path-containment-idiom.md` and reworded `health-check-reality.md`; every one of those 21 citations was re-read at HEAD (`apps.ts:148-226`, `:155`, `:207-209`, `:222-224`, `:360-366`, `:386-392`, `:394-409`, `:423-426`, `:431`, `:435-443`, `:458-464`, `:458-474`, `:394-478`, `:506-510`; `relay.ts:107-143`, `:117`, `:123-125`, `:131-137`; `engine.ts:327`; `routes.ts:284-288`, `:310-326`; `server.ts:38-40`, `:79-86`) and hits the code it names. `engine.ts` line numbers are unchanged by #164 up to line 736 (the edits swap lines in place), so the `engine.ts` citations in `deploy-phase-model.md`, `exec-trust-boundary.md` (including `engine.ts:434-516`, which still spans `runHealthCheck`) and `health-check-reality.md` still match; `okf-kit repoint --base` against the pre-#164 commit found nothing to move. One claim corrected: `health-check-reality.md` named `HEALTH_CHECK_RETRY_DELAY_MS` as the default pause, but the default comes from `HEALTH_CHECK_INTERVAL_SECONDS_DEFAULT` (5 s) through `healthRetryDelayMs`, and `HEALTH_CHECK_RETRY_DELAY_MS` is only the test-override comment's reference value; `index.md` no longer calls the retries fixed. `apps-dir-contract.md` re-verified against `docs/operations.md`: only the health-check bullet and a flowchart node changed, the APPS_DIR contract section it points to is untouched. `deploy-failure-surfaces.md` re-verified for `CHANGELOG.md` (the cited v0.4.0 entry is unchanged; #164 adds Unreleased bullets only). Check: `npx -y okf-kit@0.22.0 check --require-anchors docs/okf`.
- 2026-11-24T06:12:02Z, branch and service names must start with a letter or digit (`src/services/apps.ts` `SERVICE_NAME` and `BRANCH_NAME`, `src/services/upstream.ts` `BRANCH_NAME`, `src/mcp/server.ts` `SERVICE_NAME`: each regex swapped in place, one line for one line; `CHANGELOG.md` gains an `[Unreleased]` Security bullet). `deploy-failure-surfaces.md`, `deploy-phase-model.md` and `path-containment-idiom.md` re-verified: none of them states the name patterns, no cited line moved, and the cited `CHANGELOG.md` anchors still resolve. Re-stamped. Checked with `npx okf-kit check --require-anchors docs/okf`.
- 2026-11-22T09:59:00Z, re-stamp of `deploy-failure-surfaces.md` after #160 (`src/services/env.ts` `writeAppEnv` sweeps stale `.env.<pid>.<uuid>.tmp` leftovers before writing; `CHANGELOG.md` gains an `[Unreleased]` Fixed bullet). The doc's only `CHANGELOG.md` reference is the v0.4.0 entry for the wrapped blocked-deploy response (PR #45); it is still present with the same text, and the new bullet sits above it. The doc cites no line of `src/services/env.ts`, and no other bundle doc cites it or the `.env` write path. No claim or citation needed correcting. Checked with `npx okf-kit check docs/okf`.
- 2026-11-18T07:06:51Z, re-stamp after four merges: #154 (`src/config/env.ts` empty `PORT` preprocess, `src/deploy/engine.ts` health retry delay constant and test setter, `docs/operations.md` PORT row and publish paragraph), #155 (`.github/workflows/publish.yml` `:latest` only from `main`, `package.json` and lockfile without `dockerode`, an `install.sh` comment), #156 (`src/api/routes.ts` `GET /api/system` through `runShell` with a timeout, `docs/okf/exec-trust-boundary.md` edited with it) and #157 (`src/deploy/engine.ts` probe fetch timeout and `PROBE_EXEC_TIMEOUT_MS`, `src/services/apps.ts` `clampLogLines`, `src/mcp/server.ts` `lines` bounds, `src/api/routes.ts` JSON body limit after auth plus `src/api/body-limit.ts`, `CHANGELOG.md`). Re-verified and re-stamped: `deploy-failure-surfaces.md` (blocked-never-recorded invariant, SSE/non-streaming/MCP blocked shapes, rollback blocked and `phase` claims, lock-entry hold and up-front config resolution all hold; `server.ts:38-41` and `:79-86` unchanged, the `lines` bound does not touch a claim), `deploy-phase-model.md` (pre-pull config governs rollback, rollback preflight gate, command-mode single preflight hold), `exec-trust-boundary.md` (`runShell` still has five call sites, health probe goes through `runExec` with `PROBE_EXEC_TIMEOUT_MS`), `health-check-reality.md` (5 retries, constant 5000 ms delay no longer read from `NODE_ENV`, 5 s fetch and 15 s exec caps), `apps-dir-contract.md` (`docs/operations.md` and `install.sh` edits do not touch the APPS_DIR section or the install-time block; the `install.sh` edit sits below it) and `path-containment-idiom.md` (`clampLogLines` is the only `apps.ts` change, below the cited `safeAppDir` range). Citations re-pointed to the line that holds the described code: `apps.ts` ranges in `deploy-failure-surfaces.md` and `deploy-phase-model.md` (+1 line, `okf-kit repoint`), the `routes.ts` ranges in `deploy-failure-surfaces.md` (blocked send and success send, non-streaming blocked and happy path, rollback wrap and `recordDeploy`, phase spread, stream lock hold, up-front config resolution), `engine.ts` rollback flag read (`:633`) and the rollback preflight call (`:645-650`) in `deploy-phase-model.md`, and the `GET /api/system` pipelines (`routes.ts:116-117`) in `exec-trust-boundary.md`. Historical entries below re-pointed without changing their text: `routes.ts` phase spread, the PR #45 `CHANGELOG.md` entry, the `apps.ts` markReset, preflight and `runPreflight` lines, the `engine.ts` rollback flag line and the three `engine.test.ts` ranges. Checked with `npx okf-kit check docs/okf`.
- 2026-11-17T14:30:44Z, deploy-failure-surfaces.md re-stamped after the 0.9.0 release cut moved the `[Unreleased]` section of `CHANGELOG.md` under `[0.9.0]` and added a Security bullet for the `@hono/node-server` 2.1.6 lockfile bump (headings still unique, nothing merged). Re-verified the doc's CHANGELOG-derived claim (blocked deploy response wrapped under `result`, PR #45, `[0.4.0]` section): the entry is unchanged and still resolves; no claim affected. Checked with `npx okf-kit check docs/okf`.
- 2026-11-12T12:57:26Z, re-stamp of `deploy-failure-surfaces.md` after #149 (`readAppEnv` refuses a symlinked or non-regular `.env`): `src/api/routes.ts` gains a 409 mapping in the env GET handler, below every line the doc cites, and `CHANGELOG.md` gains an `[Unreleased]` Security bullet above the cited v0.4.0 entries. The blocked-send, rollback and 404 citations were re-read at HEAD and hold; no claim changed. The historical citation of the CHANGELOG line in an older entry below now starts on a blank line (one line shift) and is left as written. Checks: `npx okf-kit check docs/okf`.
- 2026-11-12T08:37:16Z, re-stamp after the stream=true deploy heartbeat (#145: `src/api/routes.ts` gains `SSE_HEARTBEAT_INTERVAL_MS`, a `: ping` comment line every 15 s and an `X-Accel-Buffering: no` header; a three-line comment in `rollbackIfEnabled` in `src/deploy/engine.ts`; `docs/integration.md`), the Traefik image pin and corrected greenfield warning (#146: `install.sh` gains `TRAEFIK_IMAGE`, `docs/operations.md` env row, `CHANGELOG.md`) and the operations docs pass (#147: `docs/operations.md` PORT key, force-rollback warning, Backup and restore section, non-root git ownership; `docs/integration.md` force row; `CHANGELOG.md` heading merge). `apps-dir-contract.md`: the install-time APPS_DIR block citation re-pointed from `install.sh:939-987` to `install.sh:967-1015` (the new Traefik image code sits above it; both ends checked: `if [ "$APPS_DIR" != "/apps" ]` and its closing `fi`); the contract itself and the operations.md section it points to are unchanged. `deploy-failure-surfaces.md`: every `routes.ts` citation re-checked against the final file (`:159-178`, `:175-177`, `:206-210`, `:246-255`, `:270-286`; the heartbeat lines sit inside the stream body and #145 had already moved them), the cited v0.4.0 PR #45 CHANGELOG entry is unchanged; the heartbeat is a comment line, not an event, so the claim that a client tells blocked from failed by event name alone holds, and `cancel()` still only stops further sends (now the heartbeat too) while the lock stays held until the finally. `deploy-phase-model.md` and `exec-trust-boundary.md`: the `engine.ts` change is a comment inside `rollbackIfEnabled`, so every citation above line 594 is unchanged and `engine.ts:607`, `:619-625`, `:426-505`, `:465`, `:473-477`, `:184-185`, `:288-289`, `:352-354` were re-read at their lines; the force semantics (`force` skips only the non-critical checks) agree with the new force warning in operations.md and integration.md. `health-check-reality.md`: the probe description (5 attempts, 5 s, in-container `docker compose exec`) matches the operations.md Deploy lifecycle section after #147 and the engine.ts comment change. No claim was false; only the one citation moved. All five re-stamped. Checks: `npx okf-kit check docs/okf`, `npx okf-kit check --json --require-anchors docs/okf`.
- 2026-11-12T07:07:06Z, re-stamp of `deploy-failure-surfaces.md` after `CHANGELOG.md` gained an `[Unreleased]` Security bullet for the minimatch 11.0.4 dev-toolchain override (#143). The doc cites `CHANGELOG.md` only for the v0.4.0 PR #45 note, which is unchanged.
- 2026-11-11T07:14:07Z, re-stamp of `deploy-failure-surfaces.md` after `CHANGELOG.md` gained an `[Unreleased]` Security bullet for the exclusive, uniquely named temp file of `writeAppEnv` (#141). The doc's only `CHANGELOG.md` reference is the v0.4.0 entry for the wrapped blocked-deploy response (PR #45); it is still present with the same text and the added bullet sits in a different section. The doc cites no line of `CHANGELOG.md` and none of the `.env` write path, and its claims (SSE `blocked` event, non-streaming `{ result }` wrapping, MCP plain result, a blocked deploy never reaching `recordDeploy`) are unaffected. No claim or citation needed correcting. Checked with `okf-kit check docs/okf`.
- 2026-11-08T18:43:49Z, re-stamp of `deploy-failure-surfaces.md` after two `CHANGELOG.md` edits landed behind its stamp: the install.sh route-probe change (an earlier commit, ten minutes after the stamp) and the tests-only change (a new Unreleased line, one sentence in `docs/integration.md` about the streaming deploy lock, a comment in `src/deploy/self-update.ts`, new tests). The doc's only `CHANGELOG.md` reference is the v0.4.0 entry for the wrapped blocked-deploy response (PR #45); it is still present with the same text, and neither new line touches it. The doc cites no line of `src/deploy/self-update.ts` or `docs/integration.md`, and its claims (SSE `blocked` event, non-streaming `{ result }` wrapping, MCP plain result, a blocked deploy never reaching `recordDeploy`) do not touch the lock release or the self-update check. No claim or citation needed correcting.
- 2026-11-05T10:50:19Z, the HTTPS-route banner hint names the Traefik on TRAEFIK_NETWORK (`install.sh`, 5 lines in the Step 7 banner; the wiring test pins the call site verbatim). `apps-dir-contract.md`: the APPS_DIR block citation `install.sh:939-987` re-checked, unchanged (the edit sits below it); re-stamped.
- 2026-11-05T10:42:10Z, the installer probes the public HTTPS route after the in-container probe, warn only (`install.sh`: `agent_relay_probe_https_route` and `agent_relay_https_probe_plan` above the guard, the call site and the banner line; `docs/operations.md` step 7 and the `TRAEFIK_NETWORK` row; `CHANGELOG.md`). `apps-dir-contract.md`: the install-time APPS_DIR block citation re-pointed to `install.sh:939-987`; the contract unchanged. `health-check-reality.md`: the deploy-time health check description unchanged, the install-time host probe is a sentence in the installer step list only. `deploy-failure-surfaces.md`: cited CHANGELOG entries unchanged, the new bullets sit above them. All three re-stamped. Checks: `npx okf-kit check docs/okf`, `npx --yes bats@1.11.1 test/`.
- 2026-11-05T10:11:56Z, one TLS-route predicate and one effective-bind rule for the relay port line and the UFW hint (`install.sh`: `agent_relay_greenfield_tls_route`, `agent_relay_relay_bind`, `agent_relay_ufw_ports` above the guard; `docs/operations.md` step 8; `CHANGELOG.md`). `apps-dir-contract.md`: the install-time APPS_DIR block citation re-pointed to `install.sh:850-898` (the new functions sit above it); the contract itself unchanged. `health-check-reality.md` and `deploy-failure-surfaces.md`: cited operations.md and CHANGELOG sections unchanged by this change. All three re-stamped. Checks: `npx okf-kit check docs/okf`, `npx --yes bats@1.11.1 test/`.
- 2026-11-05T09:45:12Z, wording of the fail-closed sentence in the Docker section of `docs/operations.md` restructured after review (no claim changed). `apps-dir-contract.md` and `health-check-reality.md` re-stamped: their operations.md sections are untouched.
- 2026-11-05T09:41:34Z, the dev compose fails closed without `AUTH_TOKEN` and mounts `APPS_HOST_DIR` (`docker-compose.yml`, `.env.example`, `docs/operations.md` Docker section, `CHANGELOG.md`). `apps-dir-contract.md`: the APPS_DIR contract section of operations.md and the install-time check are unchanged (the dev compose host directory is a separate variable now, the doc makes no claim about it); `health-check-reality.md`: the operations.md health paragraphs unchanged; `deploy-failure-surfaces.md`: cited CHANGELOG entries unchanged, the new Security and Changed bullets sit above them. All three re-stamped. Checks: `npx okf-kit check docs/okf`, `npx --yes bats@1.11.1 test/`.
- 2026-11-05T08:53:02Z, greenfield re-run converges a running Traefik (`install.sh`: `agent_relay_bootstrap_traefik` with the resolver guard, `TRAEFIK_REWRITE`, the `.bak` backup; the generated Traefik compose gains `--ping`, a `ping` entrypoint, `asdefault` on `web`/`websecure` and a compose healthcheck; `docs/operations.md`, `CHANGELOG.md`). `apps-dir-contract.md`: the install-time APPS_DIR block citation re-pointed to `install.sh:772-820` (the new function sits above it); the contract itself is unchanged. `health-check-reality.md`: the relay probe description and the operations.md health paragraph re-read, the Traefik healthcheck is a new sentence there, no claim changed. `deploy-failure-surfaces.md`: cited CHANGELOG entries unchanged, the new Unreleased bullets sit above them. All three re-stamped. Checks: `npx okf-kit check docs/okf`, `npx --yes bats@1.11.1 test/`, `shellcheck install.sh`.
- 2026-11-02T16:32:03Z, re-stamp after the batch merges of the rollback-image docs (`docs/operations.md`) and the post-deploy build-cache prune (`src/deploy/engine.ts`, `src/services/apps.ts`, `src/api/routes.ts`, `CHANGELOG.md`). `deploy-phase-model.md`: the five `rollbackIfEnabled(prePullConfig, ...)` call sites in `defaultFlowDeploy` re-pointed to `engine.ts:219, 270, 280, 291, 300` (four were 13 lines off); the other `engine.ts`, `apps.ts` and `preflight.ts` citations re-checked, unchanged. `deploy-failure-surfaces.md`: every `routes.ts`, `server.ts` (`src/mcp/server.ts`) and `apps.ts` citation re-checked, the stream route keeps and hands down the lock entry (`routes.ts:143-162`, `acquireOperationEntry`, `heldOperation`) as the doc says. `exec-trust-boundary.md`: `runShell` still has three call sites, the prune runs `docker builder prune` through `runExec` with an arg array and a pattern-validated window, `engine.ts:184-185, 287-288, 351-353, 424-503, 463, 471-475` re-checked. `path-containment-idiom.md`: `apps.ts:147-225` and `:206-208` re-checked. `health-check-reality.md` and `apps-dir-contract.md`: `docs/operations.md` gained a rollback subsection, `RELAY_BUILD_CACHE_KEEP` and a "Disk and build cache" section; the Deploy lifecycle and APPS_DIR contract sections they point to are unchanged, the probe description holds. Checks: `npx okf-kit check docs/okf`, `npm test`.
- 2026-11-02T08:26:56Z, `CHANGELOG.md` gains an `[Unreleased]` Changed bullet (Renovate preset adoption). `deploy-failure-surfaces.md` re-verified: no claim depends on the new entry.
- 2026-11-01T17:01:53Z, deploy-failure-surfaces.md re-stamped after the 0.8.0 release cut moved the `[Unreleased]` section of `CHANGELOG.md` under `[0.8.0]` (headings were already unique, nothing merged). Re-verified the doc's CHANGELOG-derived claim (blocked deploy response wrapped under `result`, PR #45, `[0.4.0]` section): the entry is unchanged and still resolves; no claim affected. Checked with `okf-kit check docs/okf`.
- 2026-10-31T16:23:32Z, re-stamp of `deploy-phase-model.md` and `exec-trust-boundary.md` after the rollback health check merge. Both were rewritten by it but kept their old stamps, and the squash re-dated `src/deploy/engine.ts` (and `src/deploy/exec.ts`, `docs/security.md`, whose cited claims did not change). Re-read against the code: `rollbackIfEnabled` reads `rollback` from the config it is passed (`engine.ts:577`) and the preflight block is at `engine.ts:589-595`; the step `rollback: health check` runs after a successful `rollback: compose up` through `runHealthCheck` with the pre-deploy `health`, `health_port` and `compose_file` (the `config` passed to `rollbackIfEnabled`); `runHealthCheck` spans `engine.ts:399-478`, its `runExec` call is at `engine.ts:446-450` and the trust-boundary comment at `engine.ts:438`. The `.relay.yml` re-read rationale that `deploy-phase-model.md` delegates to `docs/security.md` is unchanged there. Both re-stamped. Checks: `npx okf-kit check docs/okf`.
- 2026-10-31T14:37:19Z, the auto-rollback tail health-checks the restored stack (`src/deploy/engine.ts`: `runHealthCheck` takes step labels, `rollbackIfEnabled` ends with step `rollback: health check` against the pre-deploy config; `docs/operations.md`, `docs/integration.md`, `CHANGELOG.md`). Re-verified and re-stamped: `health-check-reality.md` (probe description unchanged, now also called from `rollbackIfEnabled`; operations.md health paragraph matches), `deploy-failure-surfaces.md` (cited CHANGELOG entries unchanged, new Fixed bullet above them) and `apps-dir-contract.md` (pointer doc, APPS_DIR section untouched). Citations moved and re-pointed, not re-stamped: `deploy-phase-model.md` (`engine.ts:577`, `:589-595`, `engine.test.ts:419-446`, `:435-437`, `:448`, plus the rollback health check sentence) and `exec-trust-boundary.md` (`engine.ts:399-478`, `:438`, `:446-450`); every `engine.ts` and `engine.test.ts` citation in `docs/okf` was re-checked against the final files; both are left for the re-stamp because the check also flags `docs/security.md` and `src/deploy/exec.ts` for them, which this change did not verify. Checks: `npx okf-kit check docs/okf`.
- 2026-10-31T06:10:16Z, CVE sweep 2026-10-31: `CHANGELOG.md` gains an `[Unreleased]` Security bullet (`@hono/node-server` 2.1.5, lockfile only). `deploy-failure-surfaces.md` re-read against the cited CHANGELOG entries (v0.4.0 PR #45 bullet, `CHANGELOG.md:276#"(PR #45)"`, unchanged; the new bullet sits above them); no claim changed. Re-stamped. Checks: `npx okf-kit check docs/okf`.
- 2026-10-30T13:27:25Z, the streaming deploy route keeps its shared lock until the stream's finally (a client cancel no longer releases it; `src/api/routes.ts`, `CHANGELOG.md`, `docs/integration.md`). `deploy-failure-surfaces.md`: release points and the refused self-update's `activeOperation.target` (the app name) rewritten and re-verified by the implementer; citations unchanged (line counts preserved). Re-stamped. Checks: `npx okf-kit check docs/okf`.
- 2026-10-30T12:54:51Z, the streaming deploy route takes the shared operation lock in the same tick as the conflict check, before its config awaits, and releases it on every exit (config error, 404/409, stream end, client cancel) (`src/api/routes.ts`, `CHANGELOG.md` Fixed bullet, `docs/integration.md`). `deploy-failure-surfaces.md`: the concurrency paragraph no longer claims a self-update can slip in between the check and `deploy()`; its `routes.ts` citations re-pointed by the added lines (re-verified by the implementer). Re-stamped. `health-check-reality.md` keeps the staleness it already carries on main (`docs/operations.md`). Checks: `npx okf-kit check docs/okf`.
- 2026-10-29T15:10:55Z, `runExec` surfaces spawn errors in stderr (`src/deploy/exec.ts`) and the install banner shows the compose-read token while the `.env` line is kept byte for byte (`install.sh` `agent_relay_display_token`). `exec-trust-boundary.md` re-verified: `runExec` and `runShell` citations (`exec.ts:43-90`, `101-107`) hold and the trust-boundary claims are unchanged by a stderr-content change; its claims also hold against `docs/security.md`. `apps-dir-contract.md` re-verified: the install-time APPS_DIR block is `install.sh:716-764`, enforcement claims unchanged, consistent with `docs/operations.md`. `deploy-failure-surfaces.md` re-read against the new CHANGELOG bullets, no claim changed. All three re-stamped.
- 2026-10-28T06:18:43Z, `docs/operations.md` healthcheck paragraph gains one sentence (local builds need BuildKit). `apps-dir-contract.md` and `health-check-reality.md`: no claim covers image builds; re-stamped.
- 2026-10-28T06:17:11Z, the image HEALTHCHECK probes every 2 s during its start period (`Dockerfile`, `docs/operations.md` healthcheck paragraph, `CHANGELOG.md` Added bullet). `health-check-reality.md`: its claims are about the relay's deploy health checks and the installer's `docker exec ... wget` probe, both unchanged; the image healthcheck is additive. `apps-dir-contract.md` (citation `install.sh:671-719` unchanged) and `deploy-failure-surfaces.md` (cited CHANGELOG entries unchanged, the edit sits in a newer bullet): claims unaffected. Checked with `okf-kit check docs/okf`. Re-stamped.
- 2026-10-28T06:14:14Z, re-stamped `health-check-reality.md` (cites `docs/operations.md`) and `deploy-failure-surfaces.md` (cites `CHANGELOG.md`) after the log rotation and HEALTHCHECK docs edits: the probe they describe (`docker exec ... wget 127.0.0.1`) is unchanged, the image HEALTHCHECK is additive and the new text sits outside every cited section. Checked with `okf-kit check docs/okf`.
- 2026-10-28T06:13:44Z, compose log rotation, image HEALTHCHECK, prod example aligned with the installer (`install.sh` compose heredocs gain a `logging:` block, 20 lines above the install-time APPS_DIR guard; `Dockerfile`, `docker-compose*.yml`, `docs/operations.md`, `CHANGELOG.md`). `apps-dir-contract.md`: citation re-pointed to `install.sh:671-719` (both ends checked with sed: `if [ "$APPS_DIR" != "/apps" ]` and its `fi`). `health-check-reality.md`, `deploy-phase-model.md`, `exec-trust-boundary.md`, `deploy-failure-surfaces.md`: the container probe they describe (`docker exec ... wget 127.0.0.1`) is unchanged, the new HEALTHCHECK is additive, docs edits sit outside every cited section. Checked with `okf-kit check docs/okf`.
- 2026-10-28T06:08:18Z, greenfield plain-HTTP port follows the TLS route (`install.sh`: `RELAY_BIND_SET` captured before the default, greenfield port line `${RELAY_BIND}:PORT:PORT` with a TLS route, unchanged all-interfaces without one unless `RELAY_BIND` is set; install summary URL; `docs/security.md`, `docs/operations.md`, `CHANGELOG.md`, `README.md`). `apps-dir-contract.md`: the install-time APPS_DIR guard moved, citation re-pointed to `install.sh:651-699` (both ends checked). `health-check-reality.md`, `deploy-phase-model.md`, `exec-trust-boundary.md`, `deploy-failure-surfaces.md`: the docs edits change the greenfield port sentences only, outside every cited section and anchor, and the container health probe they describe (`docker exec ... wget 127.0.0.1`) is unchanged; the new CHANGELOG bullet sits above the cited entries. Checked with `okf-kit check docs/okf`. Re-stamped.
- 2026-10-28T05:48:55Z, installer `.env` hardening (`install.sh` gains `agent_relay_resolve_token` and `agent_relay_write_env` above the source-only guard: mode 600 temp file renamed over `.env`, `$RELAY_DIR` mode 700, managed keys written last, an unreadable `.env` stops the run; `docs/operations.md` step 5, `docs/security.md` token-file sentence, `CHANGELOG.md` Security and Fixed bullets). `apps-dir-contract.md`: the install-time APPS_DIR guard moved, citation re-pointed to `install.sh:634-682` (both ends checked). `health-check-reality.md`, `deploy-phase-model.md`, `exec-trust-boundary.md`, `deploy-failure-surfaces.md`: the docs edits are additive sentences outside every cited section and anchor, the new CHANGELOG bullets sit above the cited entries; claims unaffected. Checked with `okf-kit check docs/okf`. Re-stamped.
- 2026-10-25T08:25:03Z, deploy-failure-surfaces.md re-stamped after the 0.7.0 release cut moved the `[Unreleased]` section of `CHANGELOG.md` under `[0.7.0]` (the two `### Fixed` blocks merged). Re-verified the doc's CHANGELOG-derived claim (blocked deploy response wrapped under `result`, PR #45, `[0.4.0]` section): the entry is unchanged and still resolves; no claim affected. Checked with `okf-kit check docs/okf`.
- 2026-10-24T18:45:33Z, `CHANGELOG.md` gained a `### Fixed` entry for the self-update docker cwd. Docs citing `CHANGELOG.md` re-verified: their cited entries are unchanged in content (the new section sits above them), no claim covers the self-update cwd. Checked with `okf-kit check docs/okf`. Re-stamped.
- 2026-10-24T18:29:59Z, second self-update review round (`docs/operations.md` concurrency and upgrade bullets, `CHANGELOG.md` self-update entry, `src/deploy/self-update.ts`). Docs whose sources changed re-verified: the edits replace lines one for one, so no citation moved; the same-app concurrency warning in `docs/operations.md` is restored, which matches the shared deploy/rollback lock described in `deploy-failure-surfaces.md`. Checked with `okf-kit check docs/okf`. Re-stamped.
- 2026-10-24T18:12:13Z, relay self-update review fixes (lock is shared for deploys and rollbacks and exclusive for self-update in `src/deploy/engine.ts`; fail-fast checks in `src/services/apps.ts` and `src/api/routes.ts` use `assertOperationAllowed`; compose file read through the Docker daemon; `docs/operations.md`, `docs/security.md`, `CHANGELOG.md`). All six docs re-verified. The lock code sits after every cited `engine.ts` range and the `apps.ts`/`routes.ts`/docs edits replace lines one for one, so no citation moved. `deploy-failure-surfaces.md` now describes the shared/exclusive lock and the stream check-then-act window; `exec-trust-boundary.md` lists the daemon compose read and helper cleanup among the `runExec` call sites. `path-containment-idiom.md`, `deploy-phase-model.md`, `apps-dir-contract.md`, `health-check-reality.md`: claims unaffected. Checked with `okf-kit check docs/okf`. Re-stamped.
- 2026-10-24T17:43:00Z, relay self-update (`POST /api/self-update`, shared deploy/rollback/self-update lock in `src/deploy/engine.ts`, `src/services/apps.ts`, `src/api/routes.ts`, `docs/operations.md`, `docs/security.md`, `CHANGELOG.md`). All six docs re-verified. The source edits are line-count neutral inside every cited range (`engine.ts` `deploy()` body rewritten with the same length, `apps.ts` deploy/rollback edits net zero before line 383, `routes.ts` catch blocks keep their line counts; new code is appended after the last cited line), so no citation moved. `deploy-failure-surfaces.md` gains a section on the `409` conflict path; `exec-trust-boundary.md` lists `self-update.ts` among the `runExec` call sites; `path-containment-idiom.md` notes the compose-label containment check as a fourth site. `deploy-phase-model.md`, `apps-dir-contract.md` and `health-check-reality.md`: claims unaffected (the `docs/operations.md` change is the concurrency and upgrade bullets only). Checked with `okf-kit check docs/okf`. Re-stamped.
- 2026-10-24T16:14:00Z, `apps-dir-contract.md`, `health-check-reality.md` and `deploy-failure-surfaces.md` re-verified after `GET /health` and `GET /api/health` gained the `revision` field (`src/api/routes.ts`, `docs/operations.md`, `CHANGELOG.md`, task 2d0669bb). The edit in `src/api/routes.ts` replaces lines 3 and 64 in place, so no line numbers shifted and all cited ranges (`routes.ts:119-134`, `:186`, `:320-326`) and section anchors in `docs/operations.md` remain exact. Checked with `okf-kit check docs/okf`. Re-stamped.
- 2026-10-24T12:49:57Z, `deploy-failure-surfaces.md` re-verified after the CHANGELOG `[Unreleased]` Security bullet for the zod 4 migration gained its list of visible differences; the doc's claims about the deploy failure surfaces do not depend on it. Re-stamped.
- 2026-10-24T12:45:05Z, zod 3 -> 4 migration. `exec-trust-boundary.md` and `path-containment-idiom.md` (source `src/config/relay.ts`) re-verified: the only change there swaps `invalid_type_error` for `error` on `step_timeout_seconds` in place, no line moved and the cited validation still reads as described. `deploy-failure-surfaces.md` (sources `src/mcp/server.test.ts`, `CHANGELOG.md`): the MCP tests now run through the SDK in-memory client, so the blocked-deploy test moved and its citation is re-pointed to `src/mcp/server.test.ts:144` (also in the older log entry that names it); `src/mcp/server.ts` is unchanged. Checked with `okf-kit check docs/okf`. Re-stamped.
- 2026-10-12T15:57:24Z, apps-dir-contract.md, deploy-failure-surfaces.md,
  deploy-phase-model.md, exec-trust-boundary.md and health-check-reality.md
  re-stamped after the engine comments lost their internal ids (three lines
  removed from `src/deploy/engine.ts`), `src/api/routes.ts` gained the
  up-front `branch` check and a `/proc/stat` CPU read, and
  `docs/operations.md` and `install.sh` changed. Re-verified the citations
  that moved: `engine.ts:386-461`, `:429-433`, `:421`, `:556` and
  `:568-574` in exec-trust-boundary.md and deploy-phase-model.md (the one
  older entry that cited the old rollback-flag line was re-pointed to `:635`
  so it keeps resolving to a non-brace line), and
  `routes.ts:151-152`, `:177-182`, `:181`, `:201-210`, `:320-326` and
  `:128-134` in deploy-failure-surfaces.md, plus its short continuation
  citations (`:154`, `:155`, `:183`, `:177-181`, `:132-134`, `:186`,
  `:119-127`) and `install.sh:578-626` in apps-dir-contract.md; each
  resolves to the same statement as before. deploy-phase-model.md names the APPS_DIR mismatch
  failure class instead of a dated incident, matching the reworded
  `DeployOptions.force` comment. The older entries below stay as recorded
  history.
- 2026-10-11T16:13:50Z, apps-dir-contract.md and health-check-reality.md re-stamped after
  docs/operations.md changed again (rollback diagram: a failed rollback
  `compose build` now stops before `compose up`, and the stop and block
  terminals say the running containers are left as they are). Re-verified
  both docs against it: the APPS_DIR host/container contract section and
  the Deploy lifecycle health-check description are unchanged, so no doc
  text changed. `okf-kit check --json docs/okf` and `okf-kit check --json
  --require-anchors docs/okf` (okf-kit 0.16.0) compared against the tree
  before this entry: no new finding.
- 2026-10-11T12:51:43Z, apps-dir-contract.md, deploy-failure-surfaces.md,
  deploy-phase-model.md, exec-trust-boundary.md and health-check-reality.md
  re-stamped after a docs pass changed docs/operations.md (installer steps,
  install-mode exposure, runtime state, Deploy lifecycle text and diagrams)
  and docs/security.md (greenfield plain-HTTP port, `health` documented as a
  fourth executable input, absolute `compose_file` paths rejected).
  Re-verified each doc against the changed sources and the code:
  deploy-phase-model.md scoped its rollback-config invariant to auto-rollback
  (`rollbackIfEnabled`) and now describes the standalone `rollbackApp`, which
  re-reads `.relay.yml` after `git reset --hard` (index.md entry adjusted);
  exec-trust-boundary.md no longer calls the `config.health` residual
  undocumented in docs/security.md (title, description and index.md entry
  adjusted); apps-dir-contract.md names `main` as the default branch;
  deploy-failure-surfaces.md cites `src/mcp/server.test.ts:144` instead of a
  bare test-file name that matched two files. Internal task ids and a run name were
  replaced with public PR numbers (#71, #73, #91), and the dated resolution
  note left health-check-reality.md and index.md. That history, for the
  record: on 2026-08-10 the maintainer resolved the health-check divergence
  by deleting the unimported exponential-backoff module `src/deploy/health.ts`
  and its test as dead code and correcting README.md to describe the wired
  in-container probe (PR #71). The new citations carry string anchors, so
  `--require-anchors` gains no anchor-required warning. `okf-kit check --json docs/okf`
  and `okf-kit check --json --require-anchors docs/okf` (okf-kit 0.16.0)
  compared against the tree before this entry: no new finding; the four
  `sources-fresh` STALE warnings and the `unresolved-ambiguous` notice are
  gone, the historical log.md warnings are unchanged.

- 2026-10-10T06:31:59Z, deploy-failure-surfaces.md re-stamped after the 0.6.0 release cut
  moved the `[Unreleased]` section of `CHANGELOG.md` under `[0.6.0]`.
  Re-verified the doc's CHANGELOG-derived claim (blocked deploy response
  wrapped under `result`, PR #45, `[0.4.0]` section): the entry is unchanged
  and still resolves; no claim affected.

- 2026-10-07T04:38:28Z, apps-dir-contract.md, health-check-reality.md and deploy-failure-surfaces.md
  re-stamped after install.sh gained `init: true` in its generated relay compose
  files (three lines, shifting the install-time symlink block) and
  docs/operations.md and CHANGELOG.md were corrected (task 3713d624). The
  `install.sh` citation in apps-dir-contract.md moved from 573-621 to 576-624 and
  was re-checked against the block's first and last lines; the Deploy lifecycle
  section and blocked-deploy CHANGELOG entry are unchanged.

- 2026-10-07T04:23:11Z, apps-dir-contract.md, health-check-reality.md and deploy-failure-surfaces.md
  re-stamped after docs/operations.md gained a "Zombie processes" section and
  CHANGELOG.md gained a Fixed entry (task 3713d624). Re-read the APPS_DIR contract
  section, the Deploy lifecycle section and the blocked-deploy CHANGELOG entry
  the docs cite: unchanged, no claim affected.

- 2026-10-06T14:17:01Z, path-containment-idiom.md, deploy-phase-model.md and deploy-failure-surfaces.md
  re-stamped after the per-app upstream info landed in `src/services/apps.ts`
  (task 1aa41129: one import line, a widened `listApps` and an `upstream` field in
  `getAppDetail`, logic in the new `src/services/upstream.ts`). Every `apps.ts`
  citation shifted down (+1 above `listApps`, +6 below `getAppDetail`) and was
  re-pointed; the claims were re-read against the changed code and are unchanged.
  Older entries below keep their citations as originally recorded; where an `apps.ts`
  line there no longer resolves, read it against the re-pointed lines in the docs
  themselves. `exec-trust-boundary.md` was re-verified and re-stamped: its `runExec`
  call-site list now also covers `src/services/upstream.ts` (git rev-parse, ls-remote).
  `okf-kit check --require-anchors docs/okf` finding set compared against the
  pre-change baseline: only anchor-required warnings already present, no new rule.

- 2026-10-06T04:07:51Z, deploy-failure-surfaces.md re-stamped after the optional deploy id landed in
  `src/api/routes.ts` and `src/services/history.ts` (task d25161da). Re-pointed the
  `routes.ts` line citations that moved and added a short section on the id; the
  blocked-never-recorded invariant is unchanged.

- 2026-10-05T12:57:33Z, deploy-failure-surfaces.md re-stamped after the 0.5.0 release cut
  moved the `[Unreleased]` section of `CHANGELOG.md` under `[0.5.0]`.
  Re-verified the doc's CHANGELOG-derived claim (blocked deploy response
  wrapped under `result`, PR #45, `[0.4.0]` section): the entry is unchanged
  and still resolves; no claim affected.

- 2026-10-04T13:51:39Z, apps-dir-contract.md and health-check-reality.md re-stamped after the
  Deploy lifecycle flowchart in docs/operations.md gained the two mount
  preflight checks. Re-verified both docs: they point to operations.md and
  restate none of the changed diagram nodes; no claim affected.

- 2026-10-03T18:53:40Z, deploy-failure-surfaces.md re-stamped after a CHANGELOG entry
  (@grpc/grpc-js 1.14.4 to 1.14.5, task 2342ef4f). Re-verified the doc's
  CHANGELOG-derived claim (blocked deploy response wrapped under `result`,
  v0.4.0): unaffected by this entry.

- 2026-10-03T12:12:29Z, okf-staleness workflow re-synced from the okf-kit
  workflow template (fleet convergence ticket fdc01728): the workflow header
  now names the template as its source instead of calling the file a pattern
  to keep in sync, the pin moved from okf-kit@0.10.0 to okf-kit@0.16.0,
  `--require-anchors` joined the invocation, and the job stays warn-only.
  Measured on the tree before the change with `okf-kit check --json <bundle>`:
  at okf-kit@0.10.0, 0 errors, 1 warnings, 0 notices (exit 0) plain and 0
  errors, 72 warnings, 0 notices (exit 0) with `--require-anchors`; at
  okf-kit@0.16.0, 0 errors, 1 warnings, 0 notices (exit 0) plain and 0 errors,
  72 warnings, 0 notices (exit 0) with `--require-anchors`. Of the
  anchored-run warnings, 71 are anchor-required findings (full citations
  without an anchor); anchoring them is separate work and none of them blocks
  anything.

- 2026-10-03T12:51:16Z, merged main (release.yml env change) into the rollback-phase branch; the
  merge touched `CHANGELOG.md`, a source of `deploy-failure-surfaces.md`. Claims and
  citations unchanged; re-stamped.
- 2026-10-03T12:31:33Z, rollback verify failure now names the ref (`Rollback failed: unknown
  commit '<ref>'`), which adds two lines in `apps.ts`. Re-pointed the shifted
  citations in `deploy-failure-surfaces.md` (362-446, 391-394, markReset at 399)
  and `deploy-phase-model.md` (426-432, 464-468); claims unchanged. Re-stamped.
- 2026-10-03T12:20:00Z, task 994f6c81 review fix: `rollbackAppInner` now verifies the
  target with `git rev-parse --verify` and calls `markReset()` immediately before
  `git reset --hard`, so a reset that fails part-way is `after_reset`. Re-verified
  `deploy-failure-surfaces.md` (phase paragraph reworded; citations re-pointed to
  `apps.ts:381-463`, `:381-396`, `:373-379`, `:410-411`, `:429`) and
  `deploy-phase-model.md` (`apps.ts:456-462`, `:494-498`), re-stamped both plus
  `path-containment-idiom.md` (citations above the edit, unmoved). `okf-kit check
  docs/okf` was run after the source commit.
- 2026-10-03T12:06:26Z, task 994f6c81 rollback error phase: `rollbackApp` now tags thrown
  errors with `before_reset`/`after_reset` (surfaced as an additive `phase` field on
  the rollback HTTP error body). Re-verified `deploy-failure-surfaces.md` against the
  changed `apps.ts`/`routes.ts` (new paragraph on the phase field; `rollbackApp` span
  re-pointed to `apps.ts:381-463`) and re-pointed `deploy-phase-model.md`'s two
  `apps.ts` citations that shifted (`:456-462` preflight call, `:494-498`
  `runPreflight`). Re-stamped both. `path-containment-idiom.md` (also sourced on `apps.ts`) was re-verified: its citations (`apps.ts:145-223`, `:152`, `:204-206`, `:219-221`) sit above the edit and are unmoved; re-stamped only. `okf-kit check docs/okf` was run after the
  source commit.

- 2026-10-03T12:22:27Z, the root `CHANGELOG.md` gained one `[Unreleased]` CI line
  (release.yml passes step values through `env:`). Re-verified
  `deploy-failure-surfaces.md`: its CHANGELOG citations still resolve and none of its
  claims concerns that entry. Re-stamped; no body text changed.
- 2026-09-26T04:51:10Z, README restructure: the deploy lifecycle section (numbered flow plus
  the `mermaid` diagram) moved from `README.md` to a new `## Deploy
  lifecycle` section in `docs/operations.md`, with `README.md` keeping
  only a one-line pointer to it. Re-verified against `src/deploy/engine.ts`
  (unchanged) and re-pointed `health-check-reality.md`'s citation
  (`sources`: `README.md` -> `docs/operations.md`), including the body
  sentence naming that section. Also updated
  `index.md`'s one-line pointer and `docs/operations.md`'s own intro line
  to name the new Deploy lifecycle section. Re-stamped
  `health-check-reality.md` (content changed) and `apps-dir-contract.md`
  (the other bundle doc naming the touched source `docs/operations.md`;
  its citations -- `../operations.md#apps_dir-hostcontainer-contract` and
  `install.sh:573-621` -- resolve to unchanged content since neither the
  anchor nor the `install.sh` lines moved, but the source-freshness check
  compares timestamps, not content, so it still needed re-stamping to
  clear against the newly touched `docs/operations.md`).
  `okf-kit check docs/okf` reports no new finding introduced by this
  change (a pre-existing warning on `deploy-failure-surfaces.md` against
  `CHANGELOG.md` is unrelated and unchanged).

- 2026-09-02T05:04:08Z, task `44ee799a` fleet pin sweep: the okf-staleness
  workflow pin moved from okf-kit@0.8.0 to 0.9.0 for parity with the other
  bundle repos, and the header note that treated a pin mismatch as expected
  went with the mismatch. Measured on the committed tree before and after:
  `okf-kit check --json docs/okf` reports 0 errors, 0 warnings, 0 notices
  at 0.8.0 and at 0.9.0, so no doc needed a re-point or a re-stamp.

- 2026-09-01T06:56:00Z, task dd3cd90d review round 2 fix pass: reviewer
  hand-audited all 70 citation tokens across the six content docs (not just
  `citations-resolve`'s blank/non-blank check) and found four citations in
  `deploy-phase-model.md` that resolved to non-blank but content-wrong code
  behind the entry below's fresh timestamp, plus three lower-severity
  issues. Re-pointed all four: `runPreflightChecks` (previously
  `preflight.ts:48-71`, which lands on the function's JSDoc prose, not the
  function) now cites the function itself at `preflight.ts:78-103`; the
  `force` gate expression (previously `preflight.ts:66-68`, one line short
  of the `passed = force ? ...` statement) now cites `preflight.ts:98-100`;
  the post-pull-placement rationale for `compose_bind_mount_sources_exist`
  (previously `preflight.ts:357-365`, the tail of
  `checkAppsRootMountCongruence`) now cites the actual rationale comment at
  `preflight.ts:389-402`; and `runPreflight` (previously
  `apps.ts:179-183`, inside `safeAppDir`'s dangling-symlink comment) now
  cites the function itself at `apps.ts:434-438`. Also fixed, same round:
  (1) `path-containment-idiom.md`'s `safeAppDir` entry named only two
  applications of the containment idiom (`apps.ts:152`, `apps.ts:219-221`);
  `apps.ts` around line 203 applies it a third time, inside the
  dangling-symlink-chain branch reached when the not-yet-deployed candidate
  resolves to a dangling top-level symlink, rejecting an escape there
  before the post-realpath re-check at `apps.ts:219-221` is ever reached;
  named now, with citation `apps.ts:204-206`. (2)
  `.github/workflows/okf-staleness.yml`'s "canonical
  pattern ... keep them in sync" header comment reads as a parity claim
  across the five OKF bundle repos; this repo is currently the only one
  pinned to okf-kit@0.8.0, so added a line noting the pin here can lead the
  others until a fleet-wide sweep brings them back in sync, not drift to fix
  in this repo. (3) Off-by-one: `checkComposeBindMountSourcesExist` spans
  `preflight.ts:403-533` (532 is the closing brace), not `402-531` as cited
  in `path-containment-idiom.md` and in the entry below; corrected both to
  `402-532`. Also verified and tightened `apps-dir-contract.md`'s
  `install.sh` citation for the install-time symlink-enforcement block: the
  previous `install.sh:561-618` was loose (561 is an unrelated `mkdir -p`
  two lines above the actual guard, and 618 is inside the guard's last
  branch, three lines short of its closing `fi`); tightened to
  `install.sh:573-621`, the exact span from the
  `if [ "$APPS_DIR" != "/apps" ]` guard line to its matching `fi`. (4) The
  bare `352, 362` line-number pair in `deploy-phase-model.md` (no repeated
  filename, risked being parsed as a continuation of the prior citation) is
  now `engine.ts:353`, `engine.ts:364`; both call sites re-verified
  unchanged (`rollbackIfEnabled(preCommandConfig, ...)`). The list-form
  citation `engine.ts:192, 243, 253, 264, 273` a few lines above is
  retained in that form, deliberately: all five numbers were re-verified as
  `rollbackIfEnabled(prePullConfig, ...)` call sites, and the list
  immediately follows the sentence naming that one call, unlike the
  `352, 362` pair, which sits two sentences after a different citation
  (`engine.ts:289`) for a different function and so read as ambiguous
  without a repeated filename. Bumped `deploy-phase-model.md`,
  `path-containment-idiom.md`, and `apps-dir-contract.md`'s `timestamp` to
  `2026-09-01T06:56:00Z`; the other three content docs were not touched
  this round. Correcting the entry below's opening claim: round 1
  re-verified and re-pointed the citations its own `citations-resolve`
  tooling run flagged as blank, across all six content docs; it did not
  catch the four resolving-but-wrong `deploy-phase-model.md` citations
  above, which review in this round found and fixed. That is not a
  clean-sweep claim for this round either: this round rechecked only the
  specific citations review flagged, not every one of the 70 tokens against
  its source again from scratch. Ran `okf-kit@0.3.1 check --json docs/okf`:
  0 warnings / 0 errors (unchanged from the entry below; this round's
  defects were all content-wrong citations that `citations-resolve` cannot
  detect, not blank-target ones). Ran `okf-kit@0.8.0 check --json docs/okf`:
  0 findings (also unchanged, same reason).
- 2026-09-01T06:41:00Z, task dd3cd90d re-anchor pass: re-verified and
  re-pointed the citations this pass's `citations-resolve` tooling run
  flagged as blank, across all six content docs against sources at this
  repo's head (`b7a0f93`); see the entry above for four further
  `deploy-phase-model.md` citations that resolved to non-blank but
  content-wrong code, not caught by this pass, found and fixed by review.
  Re-pointed
  `deploy-phase-model.md`'s three citations-resolve failures the
  step-timeout PR left stale (the entry below deliberately scoped them
  out): the `config.rollback` read (previously engine.ts line 408, now
  blank) resolves at `engine.ts:556`; the auto-rollback
  `runPreflightChecks({ phase: "all", force: true, only:
  ROLLBACK_CRITICAL_CHECKS })` call in `rollbackIfEnabled` (previously
  engine.ts lines 458-464) resolves at `engine.ts:571-577`; and the
  `only`-gated `tasks` array build in `runPreflightChecks` (previously
  preflight.ts lines 81-94, one line short of the array's actual start)
  resolves at `preflight.ts:83-95`. Also re-pointed two `engine.test.ts`
  citations in the same doc that had drifted without tripping
  citations-resolve (their old lines happened not to be blank, just
  content-wrong on re-verification against the test file): "rollback
  boolean honors pre-pull config, not post-pull" resolves at
  `engine.test.ts:468`; "rolls back using pre-pull compose_file when
  reload fails" resolves at `engine.test.ts:439-466`, its rationale
  comment now given as the full citation `engine.test.ts:455-457`
  (previously a bare line-range with no repeated filename, which risked
  being parsed as a continuation of the wrong prior citation). Re-pointed
  `path-containment-idiom.md`'s `safeAppDir` citations, flagged as a
  follow-up by the entry below: the function itself resolves at
  `apps.ts:145-223`; its lexical idiom check resolves at `apps.ts:152`;
  its post-realpath idiom re-check resolves at `apps.ts:219-221`; noted in
  prose that `safeAppDir` now routes the not-yet-deployed case through an
  intermediate dangling-symlink-chain fallback before reaching that
  re-check, without changing the two-idiom-application shape this doc
  describes. Also re-pointed the same doc's
  `checkComposeBindMountSourcesExist` span to `preflight.ts:403-533`
  (corrected from `402-531` by the entry above, an off-by-one against the
  function's actual closing brace); its `assertComposeFileContained`
  citations in `relay.ts` were re-verified and needed no change.
  `apps-dir-contract.md`, `deploy-failure-surfaces.md`,
  `exec-trust-boundary.md`, and `health-check-reality.md` were
  re-verified claim by claim against their current sources (every cited
  span still contains the code the sentence describes) and needed no
  citation changes, only the timestamp bump below (as originally stated;
  the entry above later tightened `apps-dir-contract.md`'s `install.sh`
  span, so that claim no longer holds for that file). Bumped all six docs'
  `timestamp` to `2026-09-01T06:41:00Z` (past every cited source's own
  last commit at this repo's head) to clear the `sources-fresh` warnings
  the CI job had flagged for `apps-dir-contract.md`,
  `deploy-failure-surfaces.md`, and `health-check-reality.md`, plus the
  further staleness this pass's own baseline check surfaced for
  `deploy-phase-model.md`, `exec-trust-boundary.md`, and
  `path-containment-idiom.md`. Ran `okf-kit@0.3.1 check --json docs/okf`:
  17 `sources-fresh` warnings / 0 errors before this pass, 0 warnings / 0
  errors after. Ran `okf-kit@0.8.0 check --json docs/okf`: 9 warnings (6
  `sources-fresh`, 3 `citations-resolve` blank-start-line) / 0 errors
  before, 0 warnings / 0 errors after.
- 2026-09-01T06:10:00Z, task 6dfb5708 review-round-2 fix pass: re-pointed
  `exec-trust-boundary.md`'s three citations that the entry below left
  stale: `runHealthCheck`'s old span now resolves at `engine.ts:386-462`,
  the `docker compose exec ... node -e` `runExec` call now resolves at
  `engine.ts:430-434`, and the trust-boundary comment above it now resolves
  at `engine.ts:422`; all three had drifted because of this commit's own
  further `engine.ts` edits (added `STEP_OUTPUT_MAX_CHARS`/`capStepOutput`
  before `runStep`, removed `MAX_BUFFER_MB`, fixed `stepExecOptions`'s
  truthiness check). Also re-pointed every `engine.ts` citation in
  `deploy-phase-model.md` that the entry below got right (each had shifted
  by -6 lines from this commit's own edits above `stepExecOptions`),
  landing at `engine.ts:106-111`, `engine.ts:206-208`, `engine.ts:58-67`,
  `engine.ts:113-121`, `engine.ts:99`, `engine.ts:192`, `engine.ts:244`,
  `engine.ts:254`, `engine.ts:265`, `engine.ts:274`, `engine.ts:289`,
  `engine.ts:353`, `engine.ts:364`, and `engine.ts:300`.
  `path-containment-idiom.md` cites only `apps.ts`/`relay.ts`/`preflight.ts`,
  none of which this commit touches, so it needed no changes (verified by
  reading each cited span). Left `deploy-phase-model.md`'s two pre-existing
  baseline mismatches untouched, same as the entry below (the
  `rollback: boolean`/`engine.ts:565` span and the
  `captureContainerLogsTail` doc-comment span, both out of this task's
  scope). Also noticed,
  but left untouched for the same reason (predates this task, `apps.ts` is
  not part of this change): `path-containment-idiom.md`'s citation for
  `safeAppDir` no longer resolves either (`safeAppDir` is now at
  `apps.ts:145`); flagged to the operator as a separate follow-up. Ran
  `okf-kit@0.3.1 check --json docs/okf` against three states of this repo:
  `origin/main` (1277ddb), baseline 14 `sources-fresh` warnings, 0 errors;
  a83e802 (previous commit on this branch, entry below), 8 warnings, 0
  errors; this commit, still 8 warnings, 0 errors, the same two docs/rule
  hits (`deploy-failure-surfaces.md`: `src/api/routes.ts`,
  `src/mcp/server.ts`, `src/services/apps.ts`, `CHANGELOG.md`;
  `health-check-reality.md`: `src/deploy/engine.ts`, `README.md`; both
  pre-existing `sources-fresh` staleness unrelated to this commit's own
  edits, none newly introduced).
- 2026-09-01T05:20:00Z, task 6dfb5708 doc pass, at a83e802 head: re-anchored
  citations in `exec-trust-boundary.md`, `deploy-phase-model.md`, and
  `path-containment-idiom.md` that shifted because of commit `1f58a19`
  (configurable `step_timeout_seconds` and an explicit `maxBuffer` in
  `runExec`/`runShell`, `stepExecOptions` in `engine.ts`). Also updated
  `exec-trust-boundary.md`'s prose for `runExec`/`runShell`'s new optional
  `opts` parameter. Left two pre-existing baseline citation mismatches in
  `deploy-phase-model.md` untouched, both already stale before `1f58a19`
  from unrelated later commits and out of this task's scope: the
  `rollback: boolean` read the doc labels one span for is actually at
  `engine.ts:565` at this commit's head, and the span the doc labels for
  `rollbackIfEnabled`'s call site is actually `captureContainerLogsTail`'s
  doc comment at this commit's head. Left `exec-trust-boundary.md`'s three
  `runHealthCheck`-section citations unchanged by mistake instead of
  re-pointing them to this commit's actual head locations (the
  `docker compose exec ... node -e` call and the trust-boundary comment
  above it); corrected by the entry above. Ran `okf-kit@0.3.1 check --json
  docs/okf` against this commit and against `origin/main` (1277ddb): 8
  `sources-fresh` warnings / 0 errors at this commit vs 14 warnings / 0
  errors at `origin/main`, no new finding introduced, all remaining
  warnings pre-existing `sources-fresh` staleness in
  `deploy-failure-surfaces.md` and `health-check-reality.md`.
- 2026-08-18T17:55:00Z, task 1074feb5 fix-round (MED-1/LOW-8): updated
  `deploy-failure-surfaces.md` — `rollbackApp` now returns the same
  `blocked`-style outcome as a deploy (`RollbackBlockedResult`, HTTP
  `{ result }`, MCP `ok(result)`, `recordDeploy` skipped on the blocked
  branch), correcting the prior "throws on failure instead, no
  blocked-style outcome" description. Also updated `deploy-phase-model.md`
  for the new `only` preflight-check-selection option both rollback call
  sites now use, and `docs/integration.md` for `POST /apps/:name/rollback`'s
  blocked response shape.
- 2026-07-16T05:58:10Z, CI now watches staleness: warn-only `okf-kit check`
  on every PR (`.github/workflows/okf-staleness.yml`, canonical pattern
  from harness#350).
- 2026-07-16T05:52:00Z, initial 6 docs authored and verified against
  sources at master `a15f5dd` (agent-relay, post PR #61): deploy-phase-model,
  exec-trust-boundary, path-containment-idiom, deploy-failure-surfaces,
  health-check-reality, apps-dir-contract (pointer). No BENCHMARK.md
  (operator decision). Also fixed a stale count in
  `docs/integration.md`: the preflight example JSON and the MCP
  `relay_preflight` section both claimed 6 checks; PR #61 added
  `apps_root_mount_congruence` and `compose_bind_mount_sources_exist`,
  bringing the total to 8 (`src/deploy/preflight.test.ts` "runs all 8
  checks"). The same edit corrected `git_remote_reachable`'s critical
  flag in the example JSON from `true` (wrong) to `false`, matching
  `src/deploy/preflight.ts`.
- 2026-07-16T05:50:00Z, bundle scaffolded (task 33072897, agent-tasks).
