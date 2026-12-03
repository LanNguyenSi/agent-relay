---
type: invariant
title: Exec trust boundary — runExec vs runShell, plus the config.health residual
description: docker/git calls go through execFile-backed runExec everywhere; .relay.yml's command/pre_update/post_update go through shell-backed runShell, plus two fixed constant-command pipelines in GET /api/system with no external input. A same-tier residual uses a different mechanism, config.health string-interpolated into a node -e JS snippet run via docker compose exec (engine.ts); docs/security.md documents it as a fourth executable input, and this doc adds where it sits in the code.
tags: [security, trust-boundary, exec, shell, health-check]
timestamp: 2026-12-03T09:42:19Z
sources:
  - src/deploy/exec.ts
  - src/deploy/engine.ts
  - src/config/relay.ts
  - src/api/routes.ts
  - docs/security.md
---

# Exec trust boundary — runExec vs runShell, plus the config.health residual

`src/deploy/exec.ts` exposes two ways to run a subprocess (`exec.ts:43-110`), and which one a call site uses is the whole ballgame for shell-injection exposure:

- **`runExec(command, args, cwd, opts?)`** — `execFile` with a discrete argument array (`exec.ts:43-90`). Each element is passed to the OS as a literal argv entry; there is no shell to break out of. The optional `opts` (`ExecOptions`: `timeoutMs`, `maxBufferBytes`) overrides the exec-level timeout and per-stream buffer cap per call; it carries no bearing on the trust boundary below, since it only tunes how long the call may run and how much output it may buffer, not what gets executed.
- **`runShell(command, cwd, opts?)`** — `runExec("/bin/sh", ["-c", command], cwd, opts)` (`exec.ts:104-110`): the entire `command` string is handed to `/bin/sh -c`, so anything shell-metacharacter-shaped in it executes. The JSDoc states the trust boundary explicitly and names two allowed sources of `command`: `.relay.yml` fields under operator control (`pre_update`, `post_update`, `command`), and fixed command strings chosen by the code itself with no caller-, request- or config-derived part in them (`GET /api/system`'s two pipelines, below). Never call this for user-supplied or network-derived input.

## Where each is actually used

Every `docker` and `git` invocation in the deploy path goes through `runExec` with an arg array: `src/deploy/preflight.ts` (git status/ls-remote, docker compose ps/exec), `src/deploy/engine.ts` (git pull/reset/rev-parse, docker compose build/up/exec, post-deploy docker builder prune), `src/services/apps.ts` (git rev-parse, docker compose ps/logs), `src/services/upstream.ts` (git rev-parse, ls-remote), `src/config/committed-file.ts` (git rev-parse and cat-file, run as `env LC_ALL=C git ...` so git's messages are untranslated, which read the `.relay.yml` a deploy or rollback acts on out of the checked-out commit instead of the working tree; `src/deploy/compose-drift.ts` reads the committed compose file the same way and, when the bytes differ, runs `git rev-parse` and `git hash-object --path` under the same `env LC_ALL=C` wrapper to ask whether a checkout conversion explains the difference), `src/deploy/self-update.ts` (docker inspect, the read-only compose-file read via `docker run --entrypoint cat`, ps/rm of earlier helpers, pull, image inspect, and the detached helper `docker run ... compose up -d`, whose only request-derived input is the allowlisted `tag`). `src/config/relay.ts`'s header comment reiterates why: `compose_file` is passed as a literal `runExec` arg-array element in both `engine.ts` and `services/apps.ts`, so shell injection via `compose_file` is not possible regardless of its charset — the regex there is path hygiene and containment, not a shell-escape guard (`relay.ts:10-16`).

`runShell` has five call sites. Three run `.relay.yml` fields under operator control, all commented with the same trust-boundary pointer (`// runShell: ... (trust boundary — see runShell JSDoc in exec.ts)`): `pre_update` commands (`engine.ts:194-195`), `post_update` commands (`engine.ts:289-290`), and the command-mode `command` field (`engine.ts:353-355`). Each of these three call sites now passes `stepExecOptions(config)` as the trailing `opts` argument (derived from `.relay.yml`'s optional `step_timeout_seconds`); that only tunes the exec-level timeout, not which fields are trusted. The other two are the `GET /api/system` handler's fixed `free -m | awk ...` and `df -h / | awk ...` pipelines (`routes.ts:126-127`): constant string literals chosen by the code, with no caller- or config-derived input reaching either command string, so they carry no trust-boundary exposure. `docs/security.md` covers this split under "`.relay.yml` shell-exec trust boundary": the implicit trust boundary is push access to the deploy branch, since anyone who can land a `.relay.yml` edit already has arbitrary-shell RCE via these three fields.

## The `config.health` residual: interpolated into a `node -e` snippet

The inline health check in `engine.ts` (`runHealthCheck`, `engine.ts:429-511`) builds a JavaScript source string per port/service attempt (the auto-rollback tail runs the same function against the pre-deploy config, so the same residual and trust tier apply to its `health` value):

```
const jsSnippet = `fetch('http://localhost:${port}${healthPath}',{signal:AbortSignal.timeout(5000)}).then(r=>{process.stdout.write('HTTP_STATUS='+r.status+'\\n',()=>process.exit(r.ok?0:1))}).catch(e=>{process.stdout.write('PROBE_ERROR='+(e&&e.message?e.message:String(e))+'\\n',()=>process.exit(1))})`;
```

and runs it via `runExec("docker", ["compose", "-f", config.compose_file, "exec", "-T", service, "node", "-e", jsSnippet], appDir, { timeoutMs: PROBE_EXEC_TIMEOUT_MS })` (`engine.ts:476-481`). This goes through `runExec`, not `runShell` — there is no `/bin/sh -c` here, so this is not the same mechanism as the three `runShell` call sites above. But `healthPath` (`config.health`, from `.relay.yml`) is string-interpolated directly into a JS string literal with no escaping: a `health` value containing `'); require('child_process')...; //` breaks out of the JS string and runs as code inside the `node -e` process, executed inside the target service's container via `docker compose exec`. The code comment at the site names this explicitly: "Trust boundary: healthPath (config.health) is operator-controlled and interpolated here — pre-existing residual, not a regression introduced by the runExec migration" (`engine.ts:468`).

This is the **same trust tier** as the three `runShell` fields — the same actor (whoever has push access to `.relay.yml`) is already trusted with equivalent RCE via `command`/`pre_update`/`post_update` — but a **different mechanism**: JS-string-literal injection into `node -e`, not shell-metacharacter injection via `/bin/sh -c`. `docs/security.md`'s "`.relay.yml` shell-exec trust boundary" section enumerates `command`, `pre_update`, and `post_update` as the fields that "execute as arbitrary shell" and names `health` as a fourth executable input through a different mechanism, arbitrary JavaScript inside the app container, behind the same trust boundary. Since the trust tier is identical (operator-with-push-access, already has RCE through the three shell fields), this is not a new privilege escalation, but it is an additional avenue for the same actor, and a fix (e.g. passing `healthPath` as an env var read inside the snippet rather than interpolating it into the JS source) has not been made.
