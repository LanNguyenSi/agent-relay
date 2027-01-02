# Integration

How the relay is consumed: by [deploy-panel](https://github.com/LanNguyenSi/deploy-panel) and similar UIs over the HTTP API, by Claude Code and other AI agents over MCP, and what each app on the VPS needs to ship in its `.relay.yml`.

## `.relay.yml` config reference

Place a `.relay.yml` at the root of each app under `APPS_DIR` and commit it. A deploy and a rollback read `.relay.yml` from the checked-out commit, never from the working tree: an untracked or uncommitted `.relay.yml` is refused with an invalid-config error (`.relay.yml is not committed ...`), an edit that is not committed is not used, and an app directory in which git finds no repository cannot be deployed (git looks upward, so an app directory nested in another repository is read from that parent's commit; each app directory should be the root of its own checkout). The file may be at most 256 KiB. The app list, app detail, logs and standalone pre-flight read the file on disk, where it must be a regular file with a single hard link: a symlink, FIFO, device or directory at that path, a hard link to another file, or a larger file, is refused with an invalid-config error (the relay does not follow a `.relay.yml` symlink). See [security.md](security.md#relayyml-shell-exec-trust-boundary) for the reasons.

```yaml
# Required
name: my-app
health: /api/health

# Optional
compose_file: docker-compose.yml    # default: docker-compose.yml
command: make deploy                # overrides default git pull + compose flow
pre_update:                         # commands to run before deploy
  - make db-generate
post_update:                        # commands to run after deploy
  - docker compose exec backend npx prisma migrate deploy
rollback: true                      # auto-rollback when the re-read .relay.yml is invalid or build, up, post_update or the health check fails (default: true)
# step_timeout_seconds: 600          # per-step exec timeout override (default: 300)
```

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `name` | `string` | Yes | -- | Echoed back in the app's `config`; the relay addresses the app by its directory name under `APPS_DIR`, not by this field |
| `health` | `string` | Yes | -- | Path the health probe requests, starting with `/` (e.g. `/api/health`). The probe runs inside the app's own containers, see the note below the table |
| `compose_file` | `string` | No | `docker-compose.yml` | Docker Compose file name. Must match `[A-Za-z0-9._/-]+`. Passed as a literal `docker compose` argument (never shell-interpolated). It must be a relative path. Absolute paths are rejected, and so is any path that resolves outside `APPS_DIR`, lexically or through a symlink. Sibling-app paths like `../other-app/docker-compose.yml` are allowed. The file must be a regular file of at most 1 MiB; a symlink inside `APPS_DIR` is still followed, but a FIFO, device, directory or larger file fails the `compose_bind_mount_sources_exist` (critical) and `traefik_labels` (non-critical) pre-flight checks. |
| `command` | `string` | No | -- | Custom deploy command (replaces default git+compose flow). **Arbitrary shell.** |
| `pre_update` | `string[]` | No | `[]` | Commands to run before the deploy. **Arbitrary shell.** |
| `post_update` | `string[]` | No | `[]` | Commands to run after compose up. **Arbitrary shell.** Auto-rollback does not run or reverse these, so a migration one applied stays applied; keep such commands backward compatible or rollback-safe |
| `health_port` | `integer` | No | `3000, 3001, 4000, 5000, 8000, 8080` (tried in turn) | Container-internal port the probe requests on `localhost` (1-65535). An absent field keeps that default port list |
| `rollback` | `boolean` | No | `true` | Auto-rollback to previous commit on failure. It restores the code and rebuilds but runs no `pre_update`/`post_update` command and reverses nothing those did |
| `step_timeout_seconds` | `integer` | No | `300` | Per-step exec timeout, in seconds (1-7200). Applies to `pre_update`, `git pull`, `compose build`/`up`, `post_update`, `command`, and rollback `compose build`/`up`. A step killed by this timeout, or by the fixed 16 MiB per-stream (stdout and stderr each) buffer cap, carries a `[relay] ...` reason line appended to its output. A command that reaches this timeout or the buffer cap is sent SIGTERM, and SIGKILL if it is still running 10 s later, so a step can end up to 10 s after the limit. Both signals go to the command the relay started (for `pre_update`, `post_update` and `command` that is the shell), not to processes that command started itself. The stored step output itself is separately capped at 200,000 characters; a step that exceeds it keeps only the last 200,000 characters, with a `[relay] output truncated: ...` notice line prepended. |
| `health_retries` | `integer` | No | `5` | Health-check attempts per deploy (1-30). The auto-rollback's `rollback: health check` step uses the same count from the pre-deploy config |
| `health_interval_seconds` | `integer` | No | `5` | Seconds between health-check attempts (1-60) |

Health check requirement: for each running compose service the relay runs `docker compose exec -T <service> node -e "fetch('http://localhost:<port><health>')"`, up to `health_retries` attempts (default 5) `health_interval_seconds` apart (default 5 s). At least one running service image must include Node.js 18 or later (global `fetch`) and answer `health` with a 2xx on `localhost`. An app without Node.js in any service fails every health check and is rolled back when `rollback` is true. After an auto-rollback the restored stack gets the same check against the pre-deploy `.relay.yml`; its result is the step `rollback: health check` (`status: "failure"` with an `output` starting `ROLLBACK UNHEALTHY` means the restored site is not answering and may be down). The deploy's `success` is `false` whichever way that check ends.

The shell-exec fields (`command`, `pre_update`, `post_update`) and `health`, which is interpolated into an in-container `node -e` snippet, cross a real trust boundary: see [docs/security.md](security.md). The hook fields are taken from the commit, but they run in the working tree, so a hook that executes a file of the checkout (`make`, a script, `npm run`) runs what is on disk there.

## HTTP API

All `/api` endpoints require `Authorization: Bearer <AUTH_TOKEN>` unless noted otherwise. Base path: `/api`.

A relay started with `RELAY_ROLE=metrics` serves only `GET /health`, `GET /api/health` and `GET /api/system` of this reference and has no MCP endpoint; every other request is answered `401` without the token under `/api` and `/mcp`, `404` otherwise (see [metrics-role.md](metrics-role.md)).

### `GET /health`

Public liveness probe. **No authentication required.** Returns `status` and nothing else, so an external uptime monitor or load balancer can ask "is the relay answering" without learning anything about the deployment.

```json
{ "status": "ok" }
```

### `GET /api/health`

Authenticated relay health check: `status`, `version`, `revision`, server `uptime`, `role` (`full` or `metrics`) and `platform` (Node's `process.platform` of the relay process, for example `linux`, `darwin` or `win32`). `version` is the running relay's `package.json` version, read dynamically at startup; `revision` is the build commit SHA from `RELAY_REVISION` (set by `.github/workflows/publish.yml` via `Dockerfile` build arg) or `"unknown"` on local/development runs where `RELAY_REVISION` is unset or empty. Clients that compare the running build against the newest published image (`deploy-panel`) read `revision` here with the bearer token; the unauthenticated probe above answers `status` alone and never names the build.

```json
{ "status": "ok", "version": "<version>", "revision": "<commit sha | unknown>", "uptime": 12345.67, "role": "full", "platform": "linux" }
```

### `GET /api/system`

Host metrics (CPU, memory, disk) and the relay process uptime in seconds. `cpu.usage` and `memory.*Mb` are numbers, the `disk` fields are strings in the `df -h` style (size and used carry unit suffixes, `percent` includes the `%`). Every value except `uptime` can be `null`: a value that cannot be read is `null`, the others are still reported, and the request answers 200.

```json
{
  "cpu": { "usage": 23.5 },
  "memory": { "usedMb": 4096, "totalMb": 8192 },
  "disk": { "used": "42G", "total": "100G", "percent": "42%" },
  "uptime": 12345.67
}
```

Where the values come from depends on the system the relay runs on:

| Value | Linux (and any other system) | macOS | Windows |
|---|---|---|---|
| `cpu.usage` | two reads of `/proc/stat` | two samples of Node's per-core times | as on macOS |
| `memory.totalMb` | `free -m` | Node's total memory | Node's total memory |
| `memory.usedMb` | `free -m` | `vm_stat`: anonymous minus purgeable pages, plus wired and compressor pages, which is what Activity Monitor counts as used | Node's total minus free memory |
| `disk` | `df -h /`, the filesystem that holds the relay's root (in the image, the container's) | the data volume `/System/Volumes/Data` | the system drive (`%SystemDrive%`, `C:` if unset) |

`cpu.usage` is the host CPU busy percentage (0-100) over a roughly 200 ms window. On macOS and Windows, `disk.used` is the total minus what is available, so on macOS it includes what other volumes of the same container occupy. The `free`, `df` and `vm_stat` calls are stopped after 5 s.

### `GET /api/apps`

List all apps in `APPS_DIR` with config status and current commit.

```json
{
  "apps": [
    {
      "name": "my-app", "configured": true, "health": "/api/health", "commit": "abc1234",
      "upstream": {
        "branch": "main",
        "deployedCommit": "<40-hex sha>",
        "remoteHead": "<40-hex sha>",
        "checkedAt": "2026-10-06T12:00:00.000Z",
        "state": "behind"
      }
    },
    { "name": "other-app", "configured": false }
  ]
}
```

An entry that is a symlink leading out of `APPS_DIR`, or whose name holds a character other than letters, digits, `_` and `-`, is listed as `configured: false`; its config is not read and git is not run there.

`commit` is the short sha of the checkout's `HEAD` (`git rev-parse --short HEAD`, under the 30 s read-query limit), and `unknown` when that read failed or was cut off.

Each configured app carries an `upstream` object (see [Upstream info](#upstream-info)). The list never waits on a slow remote: after 6 s it reports `state: "unknown"` with reason `upstream check still pending, retry shortly` for apps whose lookup has not finished; the lookup keeps running and fills the cache for the next request.

#### Upstream info

`upstream` tells a client whether the deployed checkout differs from the head of the branch a deploy would pull, without comparing SHAs by hand. It also appears on `GET /api/apps/:name` as `app.upstream`. A relay older than this field omits it; treat a missing field as `unknown`.

| Field | Type | Meaning |
|---|---|---|
| `branch` | `string \| null` | The default deploy branch, i.e. the one a deploy without an explicit `branch` pulls (a caller-supplied `body.branch` on `POST /api/apps/:name/deploy` pulls another branch, which this field does not follow): the checkout's current branch (`git rev-parse --symbolic-full-name HEAD`, without the `refs/heads/` prefix). `null` on a detached HEAD, when git reports no branch and when the name does not pass validation |
| `deployedCommit` | `string \| null` | Full sha of the checkout's `HEAD` (`git rev-parse HEAD`). This is the checkout, and the running containers can differ from it, so `state` describes only the checkout. For example, after a deploy blocked by the post-pull pre-flight, a deploy with `rollback: false` that failed before `compose up` ran (`.relay.yml` reload or `compose build`), or a blocked rollback, the checkout has moved while the running containers have not; a failed `compose up` can leave them partly updated |
| `remoteHead` | `string \| null` | Full sha of `refs/heads/<branch>` on `origin`, from `git ls-remote origin refs/heads/<branch>` |
| `checkedAt` | `string \| null` | ISO-8601 UTC time `remoteHead` was obtained (cached results keep their original time) |
| `state` | `"current" \| "behind" \| "unknown"` | `current`: `remoteHead` equals `deployedCommit`. `behind`: both known and different (the deployed commit differs from the remote branch head; without a fetch the relay cannot tell ahead from behind). `unknown`: anything else, never `current` on doubt |
| `reason` | `string` | Present only when `state` is `unknown`: remote unreachable or timed out, branch not on the remote, detached HEAD, unreadable checkout, or lookup still pending |

Behaviour: only `git rev-parse` and `git ls-remote` run, so the checkout is never changed (no fetch or pull). `ls-remote` has a 5 s timeout, at most 4 run at once across apps, and each outcome (including a failure) is cached in memory per app and branch for 60 s. `deployedCommit` is read fresh on every request, but `remoteHead` comes from the cache, so a result can lag the remote by up to the 60 s TTL in either direction: a deploy may keep showing `behind` until the cached `remoteHead` refreshes, and a new remote commit may not show as `behind` until then. The list waits at most 6 s and the single-app endpoint at most 3 s for a lookup before reporting `unknown` (pending).

### `GET /api/apps/:name`

Detailed status for a single app: config, containers, recent deploys.

```json
{
  "app": {
    "name": "my-app",
    "config": { "name": "my-app", "health": "/api/health", "..." : "..." },
    "commit": "abc1234",
    "upstream": {
      "branch": "main",
      "deployedCommit": "<40-hex sha>",
      "remoteHead": "<40-hex sha>",
      "checkedAt": "2026-10-06T12:00:00.000Z",
      "state": "current"
    },
    "containers": "...",
    "recentDeploys": []
  }
}
```

`commit` is read as in the list, but is an empty string, not `unknown`, when the read failed or was cut off.

`upstream` is described under [Upstream info](#upstream-info). This endpoint waits at most 3 s for it and otherwise reports `state: "unknown"` (check pending, retry shortly).

### One deploy or rollback per app

One deploy or rollback of an app runs at a time. While one runs, a second deploy or rollback of the same app is refused: the deploy route (also with `stream=true`, before the stream opens) and the rollback route answer `409 { "error" }`, the rollback with `"phase": "before_reset"`, and `relay_deploy` and `relay_rollback` return an error. The message names the app. The refused request reads and changes nothing of the app and records no history entry. There is no queue and no retry: send the request again once the running operation has ended.

An app is its real directory, so two names that lead to one directory (a symlink in `APPS_DIR`) are one app. Deploys and rollbacks of different apps run side by side. The app is free again when its operation has ended, with any outcome; a `stream=true` deploy whose client has left still holds the app until the deploy has settled. Reading and writing the app's `.env` stays possible during a deploy. The rule covers operations of this relay process: a second relay process on the host, git or compose run by hand, and two app directories inside one git checkout are outside it.

### `POST /api/apps/:name/deploy`

Trigger a deploy. Runs the steps of the [Deploy lifecycle](operations.md#deploy-lifecycle): pre-flight (pre-pull), `pre_update`, git pull, pre-flight (post-pull), compose build, compose up, `post_update`, health check.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `stream` (query) | `string` | none | Only the exact value `true` (`?stream=true`) returns an SSE (Server-Sent Events) stream of deploy steps instead of a single JSON response; any other value (`1`, `TRUE`, `yes`, empty) returns the JSON answer |
| `branch` (body) | `string` | current branch | Name of a branch on `origin` to pull into the checked-out branch. The `git pull` step looks it up as `refs/heads/<branch>` and fast-forwards the checkout to the returned commit; it fails when the lookup gets no commit (the 5 s limit applies to the lookup itself, which can wait behind other lookups before it starts), when git cannot fast-forward (the branch does not descend from the checkout) and when the commit is behind the checkout (use the rollback). A branch at the checked-out commit is a normal deploy. When omitted, the relay pulls the app's currently checked-out branch (`git rev-parse --symbolic-full-name HEAD`). The detected value goes through the same validation as a supplied one: if it does not pass (a detached `HEAD`, an empty result, or a checkout name failing the pattern) the `git pull` step fails with `Invalid branch name` and nothing is pulled - there is no fallback to `main`, which could silently deploy code that is not checked out. A supplied value must match `[A-Za-z0-9][A-Za-z0-9._/-]*` (the first character must be a letter or digit, so a value git could read as an option, e.g. `--prune`, is rejected) and is never the literal `HEAD`; any other value (or a non-string), a full ref (`refs/...`) included, is rejected with `400` before any git call. A supplied name `origin` has no branch of (a tag name, for example) is also `400`: the relay asks with a read-only `git ls-remote origin refs/heads/<branch>`, uncached, after reading the committed config and before the pull and any hook; this applies to `command` apps too. An unreachable or slow remote (the 5 s `ls-remote` timeout) is not refused with `400`: the deploy goes on, and its `git pull` step, which looks the branch up again, fails if it gets no commit either. Both refusals are the same on the regular and the `stream=true` path |
| `force` (body) | `boolean` | `false` | Skip non-critical preflight checks. A value that is not a boolean (`null` included) returns `400 { "error": "Body key \"force\" must be a boolean" }` before anything runs. `compose_drift` is critical: a tracked compose file that differs from the commit, or one git cannot be asked about, blocks the deploy even with `force` (see Compose file drift in [operations](operations.md)). Warning: a forced deploy is not gated on uncommitted local changes, and if it then auto-rolls back (`git reset --hard`), uncommitted changes in the app checkout are lost. Commit or remove them first |
| `X-Deploy-Id` (header) or `deployId` (body) | `string` | none | Optional caller-supplied correlation id, stored in the history entry as `deployId` and returned in `GET /api/deploys` and `recentDeploys`. 1-128 characters from `[A-Za-z0-9._:-]`. If both header and body carry one they must match. An invalid or mismatched id returns `400 { "error": "..." }` before anything is deployed (also in `stream=true` mode, as a plain JSON 400 and not an SSE stream). When absent, the history entry has no `deployId` field. A blocked deploy records no entry, so no `deployId` is stored for it |

Response, non-streaming: `200 { "deploy": <history entry>, "result": { "success", "durationMs", "commitBefore", "commitAfter", "steps": [ { "name", "status", "output", "durationMs" } ] } }` for both a successful and a failed deploy (check `result.success`). When the write of the history entry fails within the 10 s a caller waits for it, the answer still returns `200` with the same outcome and adds a top-level `historyWarning` naming the app and the error code; a write that fails after that limit is only logged and adds no `historyWarning`. The entry stays in memory and is written by the next successful history write; a relay restart before that write loses it. The warning is not stored in the file. The answer also carries `historyWarning` when the relay reads the history file and finds it there but unusable (not readable, not valid JSON, or not a list of entries): the warning names the app and the cause (the error code, `invalid JSON` or `not a list of entries`), nothing is written, and the entry never enters the history, also not after the file is repaired or removed (see [docs/operations.md](operations.md#runtime-state-and-troubleshooting)). The `deploy` entry in such an answer is not stored, and its `id` can equal the `id` of an entry in the unusable file, so do not use it as a key. The same holds for the `done` event with `stream=true`, where the result itself carries `historyWarning`. Once the relay has read a usable file, or found none, it does not read the file again, and the next write replaces a later change (see the Deploy history entry in [docs/operations.md](operations.md#runtime-state-and-troubleshooting)). A deploy blocked by pre-flight returns `200 { "result": { "success": false, "blocked": true, "preflight": { "passed", "checks" }, "durationMs", "commitBefore", "commitAfter", "steps" } }` and records no history entry. An invalid app name, unknown app or invalid `.relay.yml` returns `404 { "error" }`, also with `stream=true` (before the stream opens). A refused `branch` returns `400 { "error" }`, also with `stream=true` (before the stream opens), and records no history entry. A JSON body that is not an object (`null`, a number, a string, a boolean or an array) returns `400 { "error": "Request body must be a JSON object" }`, also with `stream=true` (before the stream opens and before any lock is taken), and records no history entry. The only accepted body keys are `branch`, `force` and `deployId`: a body carrying any other key answers `400 { "error": "Unknown body key: \"<key>\"" }`, the message naming the key, and a body that is not valid JSON answers `400 { "error": "Invalid JSON body" }`; both refusals come before the deploy id is resolved, a stream opens, a lock is taken or anything is deployed, so a refused request starts nothing. An absent body, an empty body and a body of only whitespace are read as an empty object. While a relay self-update runs, the deploy returns `409 { "error" }` (also with `stream=true`, before the stream opens) and records no history entry; deploys of different apps do not block each other, and a second deploy or rollback of the same app gets `409` (see [One deploy or rollback per app](#one-deploy-or-rollback-per-app)). A plain deploy holds the shared operation lock from before its config is loaded until it returns. A `stream=true` deploy holds the shared operation lock from before its config resolution until the stream ends (a client cancel does not release it early: the deploy runs to completion and the lock goes with the stream end), so a self-update requested during that window is the one that gets the `409` (`kind: "relay_busy"`, with `activeOperation.target` naming the app); it can no longer slip in between the route's conflict check and the deploy engine taking the lock. Because the lock is held until the deploy settles, a deploy that never settles keeps refusing a self-update with `409` until it ends: no overall deploy timeout releases the lock, only the per-step timeouts end a stuck step. With `stream=true` the response is `text/event-stream` with named events: `step` (one per step, rollback steps included), then exactly one of `done` (the full result, recorded in history), `blocked` (the pre-flight report `{ passed, checks }` only) or `error` (`{ message }`). While the deploy runs the relay also sends an SSE comment line, `: ping`, every 15 s, so a step that stays silent for minutes (a compose build) does not look idle to a proxy; a comment is not an event, so a consumer that switches on event names ignores it, and a consumer that reads raw lines must skip lines starting with `:`. A reverse proxy in front of the relay needs a read timeout above that interval and response buffering off for the stream. The relay sends `X-Accel-Buffering: no`, which makes nginx skip buffering for this response on its own; for nginx the remaining setting is `proxy_read_timeout` above 15 s (the 60 s default is enough), and `proxy_buffering off` also covers proxies that ignore the header or an nginx configured with `proxy_ignore_headers X-Accel-Buffering`. A proxy that drops the connection anyway does not stop the deploy, which runs to its end and holds the operation lock until then.

In a deploy result `commitBefore` and `commitAfter` are `unknown` when the commit could not be read (a deploy whose starting commit is unread has `unknown` in both and stops at the step `read commit`). Treat that as no evidence about which commit is checked out.

A step killed by `step_timeout_seconds` or the 16 MiB per-stream (stdout and stderr each) buffer cap has a `[relay] ...` line appended to its output naming the reason, instead of leaving a bare non-zero exit and truncated output to interpret. Independently, each step's stored output is capped at 200,000 characters (the last 200,000 are kept, with a truncation notice), so a chatty step cannot bloat the deploy API response, SSE stream, or MCP `relay_deploy` result without bound. A deploy that ends `success` may end with one further step, `build cache prune`, and that step's `failure` or `skipped` status never affects `result.success` (see [Disk and build cache](operations.md#disk-and-build-cache)).

### `POST /api/apps/:name/rollback`

Rollback an app to a previous commit, rebuild, and restart. Runs `git reset --hard`, then three critical preflight checks (`apps_root_mount_congruence` and `compose_bind_mount_sources_exist`, the same DooD bind-mount-safety gate a deploy runs, and `compose_drift`, which refuses a compose file in the working tree that differs from the one at the rolled-back commit), then `docker compose build` + `up`.

| Body field | Type | Default | Description |
|-------|------|---------|-------------|
| `to_commit` | `string` | `HEAD~1` | Target commit: its id or the start of it (hex, 4-40 chars), or `HEAD~N`. A hex value counts only as a commit id, never as a tag or branch name: exactly one commit must start with it (trees, blobs and tag objects with that start are ignored). No commit, several commits, or more than 32 objects with that start answer `400`. A value that is neither a string nor `null` returns `400 { "error": "Body key \"to_commit\" must be a string or null" }` before anything runs |
| `deployId` (body) or `X-Deploy-Id` (header) | `string` | none | Optional correlation id, same rules and 400 behaviour as on `POST /api/apps/:name/deploy`; stored on the rollback's history entry |

Response is one of two `200` shapes:

- Success: `{ "deploy": { "...": "..." }, "success": true, "commitBefore": "abc1234", "commitAfter": "def5678" }` — `deploy` is the recorded history entry (same shape as `GET /api/deploys` entries). When the write of the history entry fails within the 10 s limit, the answer still returns `200` with the same outcome and adds a top-level `historyWarning` naming the app and the error code; a write that fails after the limit is only logged and adds no `historyWarning`. A history file that cannot be used adds `historyWarning` too, as described for the deploy endpoint above.
- Blocked (a critical preflight check rejected the rollback): `{ "result": { "success": false, "blocked": true, "preflight": { "passed": false, "checks": [ "..." ] }, "commitBefore": "abc1234", "commitAfter": "def5678" } }`. The working tree has already been reset to the target commit at this point (`commitAfter` reflects that), but `compose build`/`up` never ran, so the running containers are unchanged. No `deploy` history entry is recorded for a blocked rollback, same as a blocked deploy.

`commitBefore` and `commitAfter` are read with `git rev-parse HEAD` under the 30 s read-query limit. A read that fails or is cut off leaves an empty string (in either shape, the history entry and the rollback's marker file); it does not change the outcome, and does not stop a rollback, which can be what repairs a checkout whose `HEAD` is broken. Treat an empty value as no evidence about which commit is checked out.

While a relay self-update runs, or a deploy or rollback of the same app (see [One deploy or rollback per app](#one-deploy-or-rollback-per-app)), a rollback returns `409 { "error" }` and records no history entry.

The only accepted body keys are `to_commit` and `deployId`. A JSON body that is not an object (`null`, a number, a string, a boolean or an array) returns `400 { "error": "Request body must be a JSON object" }`, a body that is not valid JSON returns `400 { "error": "Invalid JSON body" }`, and a body carrying any other key returns `400` naming that key (`"error": "Unknown body key: \"<key>\""`); each answers before the rollback runs, the deploy id is resolved, a lock is taken or a history entry is written, records no history entry, and starts nothing. An absent body, an empty body and a body of only whitespace are read as an empty object.

A rollback failure that isn't a blocked preflight (bad commit ref, `compose build`/`up` failure, …) still returns `400 { "error": "..." }`, not either shape above. The error body additionally carries `"phase": "before_reset" | "after_reset"`: `before_reset` means HEAD did not move and the working tree was not touched (unknown app, an app with a deploy or rollback already running, or a `to_commit` that does not lead to one commit). A lookup cut off by the 30 s read-query limit or the output limit says the commit was not looked up and names the limit. Otherwise, for a hex value, a lookup that git itself failed on also says not looked up, with git's error, and only an answered lookup calls the value unknown (no commit starts with it) or ambiguous. For `HEAD~N`, every refusal by git is called an unknown commit, whatever its reason, with git's error text; `after_reset` means a `git reset --hard` was attempted or succeeded, so a failure (the reset failing part-way, invalid `.relay.yml` at the target, `compose build`/`up` failure) can leave the working tree or the running app broken. The field is additive (also present on the `404` for a `.relay.yml` error); older relays omit it, and clients should treat a missing phase as `before_reset`.

### `GET /api/apps/:name/logs`

Recent Docker Compose logs.

| Query param | Type | Default | Description |
|-------|------|---------|-------------|
| `lines` | `number` | `50` | Number of log lines (max 1000) |
| `service` | `string` | -- | Filter to a specific service name. Must match `[A-Za-z0-9][A-Za-z0-9_-]*` (the first character must be a letter or digit, so a value docker could read as an option, e.g. `--follow`, is rejected with `400`) |

```json
{ "app": "my-app", "lines": 50, "logs": "..." }
```

The `docker compose logs` call is bounded by a fixed 30 s timeout (independent of `step_timeout_seconds`, which governs deploy steps); if the command is killed at that bound the endpoint reports `Failed to get logs: timed out after 30000 ms`.

### `GET /api/apps/:name/preflight`

Run pre-flight checks without deploying. Simultaneous requests for one app share one run of the checks and all get its answer, a failure included; a request that arrives after a run has ended starts a new one, and nothing is cached. Apps do not share with each other and do not wait for each other.

```json
{
  "app": "my-app",
  "passed": true,
  "checks": [
    { "name": "compose_file_exists", "passed": true, "message": "docker-compose.yml found", "critical": true },
    { "name": "containers_running", "passed": true, "message": "Containers are running", "critical": false },
    { "name": "traefik_labels", "passed": true, "message": "Traefik labels found", "critical": false },
    { "name": "health_defined", "passed": true, "message": "Health endpoint: /api/health", "critical": true },
    { "name": "git_clean", "passed": true, "message": "Working tree clean", "critical": false },
    { "name": "git_remote_reachable", "passed": true, "message": "Git remote is reachable", "critical": false },
    { "name": "apps_root_mount_congruence", "passed": true, "message": "Host and relay agree on /apps (mount congruence probe round-tripped)", "critical": true },
    { "name": "compose_bind_mount_sources_exist", "passed": true, "message": "All 2 compose bind-mount source(s) exist.", "critical": true },
    { "name": "compose_drift", "passed": true, "message": "docker-compose.yml matches commit 3b19849719b5", "critical": true }
  ]
}
```

### `GET /api/deploys`

List deploy history across all apps or filtered by app. The list is empty when the relay reads the history file and cannot use it (see [docs/operations.md](operations.md#runtime-state-and-troubleshooting)).

| Query param | Type | Description |
|-------|------|-------------|
| `app` | `string` | Filter by app name (optional) |

```json
{
  "deploys": [
    {
      "id": "d-1",
      "app": "my-app",
      "status": "success",
      "commitBefore": "abc1234",
      "commitAfter": "def5678",
      "durationMs": 12345,
      "triggeredBy": "api",
      "createdAt": "2026-01-01T00:00:00.000Z",
      "deployId": "panel-42"
    }
  ]
}
```

`deployId` is present only when the caller supplied one (see `POST /api/apps/:name/deploy`); entries without it, including those written by older relay versions, have no such field.

`status` is `success` or `failed` for a deploy or rollback that ran to an outcome. A deploy or rollback the relay process died in (crash, kill, host reboot) has no outcome; the next start records it as `status: "interrupted"` with `triggeredBy: "startup-reconcile"`, `commitAfter: ""`, the `commitBefore` from before the operation changed anything, and a `durationMs` that runs from the operation's start to that start-up (an upper bound: the moment the relay died is not recorded). An `interrupted` entry says that the working tree and the containers of that app may be at the old state, the new one or in between: check the app (`GET /api/apps/:name`) before the next deploy. Such an entry also carries `kind`: `"deploy"` or `"rollback"`, so an interrupted rollback can be told from an interrupted deploy. `kind` (and a `markerId` used internally to record each marker exactly once) are present **only** on `interrupted` entries written by the start-up reconcile; every entry for an operation that ran to an outcome (`success`/`failed`, deploy or rollback) has neither field, exactly as before. A deploy blocked by the pre-pull preflight changed nothing and leaves no entry, as before. Both deploys and rollbacks leave such an entry when the relay dies during them.

### `GET /api/apps/:name/env`

Read an app's `.env` as a flat list of key/value entries. Returns an empty list if the app has no `.env`. If `.env` exists but is a symlink, a hard link (a second name for some other file on the same filesystem), a file larger than 1 MiB, or any other non-regular file, the read is refused with `409 { "error": "..." }` (a generic message, no link target, no size and no file content), so a link planted in the app checkout cannot make the relay read a file outside the app dir and an over-large `.env` is never buffered. A `.env` that is a symlink, has a second hard link or exceeds 1 MiB must be replaced by a regular file of at most 1 MiB; deploy-panel reads this endpoint before every deploy and every env edit, so those deploys and edits fail for the app until it is. Only lines of the form `KEY=VALUE` with a key matching `[A-Za-z_][A-Za-z0-9_]*` are returned, one entry per key: a key that stands several times is returned with the value of its last such line. Blank lines, comments, `export KEY=...` lines and lines without `=` are not returned. A value that opens with a quote and closes it on a later line belongs to the line it starts on, also after `export KEY=` or `KEY:`: the following lines are never read as keys, and for a returned key the whole value is returned, line breaks as they stand in the file (CRLF stays CRLF). A quote that never closes takes no further line. One pair of surrounding quotes is stripped from a value. Inside double quotes the escapes `\\`, `\"`, `\$`, `\n`, `\r`, `\t`, `\a`, `\b`, `\f` and `\v` are decoded, as Docker Compose decodes them; any other backslash sequence, and everything in single-quoted or unquoted values, is returned as written. Values are returned **raw and unmasked**: the relay is already behind the bearer token, and any caller with that token has full VPS access, so masking is left to the consuming UI (the consent boundary is the panel, not the relay).

```json
{ "entries": [ { "key": "AUTH_TOKEN", "value": "s3cr3t" } ] }
```

### `PUT /api/apps/:name/env`

Set an app's env entries to the supplied ones (written atomically at mode `0600`). The request is the complete set: a key it leaves out is removed, while lines `GET` does not return stay (see below). The body must be `{ "entries": [ { "key", "value" } ] }`; both `key` and `value` must be strings. Validation limits: at most 500 entries, key length 1..128, value length up to 32768 characters, keys must match `[A-Za-z_][A-Za-z0-9_]*`, and duplicate keys are rejected (`400` on any violation). Returns the written entries. Independently of these per-field limits, the request body is capped. Every `/api` route is capped at 1 MiB, except this one: `PUT /api/apps/:name/env` is capped at 98,699,013 bytes, the size of the largest compact JSON body (no insignificant whitespace, only `key` and `value` members) the per-field limits admit (500 entries, each key up to 128 and value up to 32768 characters, every character spelled as a 6-byte `\uXXXX` JSON escape, plus JSON framing), so no entry set that passes validation is refused for the size of such a body (the limit on the written file, below, still applies). Anything over the applicable cap is answered `413 { "error": "Request body too large" }` before a route parses it. The cap is applied after the auth middleware, so an unauthenticated request is answered `401` before any of its body is buffered. The `/mcp` transport is mounted outside this cap; the MCP SDK applies its own 4 MiB request limit there.

The write edits the existing file and keeps every byte of a line it does not change:

- A key sent with the value `GET` returns for it keeps its line or lines as they are.
- A changed value is written in the form described below, where the entry stands. The entry's lines are replaced as a whole, with its inline comment, indentation and quoting, and with a further assignment that Compose reads behind a closing quote (`A="x" B=2`).
- A key absent from the request loses its lines, in the same way as a whole.
- A new key is appended, in the order of the request.
- A changed or new value has to be the one Compose reads. So a line further down than the changed entry that `GET` does not return and that sets the same key (`export V=a`, `V: a`, or a line holding only the name `V`) is removed with the change, as a whole with whatever else it holds. A line holding only the name counts because Compose takes the variable from its own environment when it is set there. An assignment behind a closing quote on a further line of another key is not removed this way; such a request is refused (see below). A key sent unchanged keeps all these lines.
- For a key that stands several times: unchanged keeps all copies, changed rewrites the last copy and removes the earlier ones, removed drops all copies.
- Comments, blank lines and lines `GET` does not return stay, also with `"entries": []`, apart from those a changed value removes.
- New lines take the line end most lines of the file have, so a CRLF file stays CRLF. A last line without a line end gets one only when a line is appended. A byte order mark and bytes that are not UTF-8 in kept lines stay.

Whether a write is refused follows from the file and from the sent entries, not from which of the sent values are the stored ones: every sent key counts as one that may be rewritten, and every key left out as removed. A `400` therefore also answers a `PUT` that would change none of the lines concerned, a `GET` followed by the same entries included. The file stays as it is when:

- A line behind the last line of a sent key sets that key again behind a closing quote (`A=1` and, further down, `B="x" A=2` or `export B="x" A=2`). A line that sets that key itself first does not count, since it goes when the key is written (`export A="x" A=2`), and neither does a line `GET` returns under a key the request leaves out, which goes with it. Leave out one of the keys concerned, or change the line in the file.
- A line opens a quote that never closes, a sent key is written behind that line (its last line stands there, or it is new), and the written form of its entry, as described below, contains that quote: every value written in double quotes for an open `"`, a value holding `'` for an open `'`. Compose cannot read such a file. A quote on a line `GET` returns under that same key, or under a key the request leaves out, does not count. Close the quote in the file, or leave out the key of that line, if `GET` returns it, or the keys that would be taken in.
- The resulting file could exceed 1 MiB (1,048,576 bytes), the most `GET` reads. Counted are the lines that stay whatever is sent, for each sent key the larger of the lines a change of it replaces or drops (all its copies, and the unread lines that set it again) and the line it is written as, and a line end where a new key may need one. So such a write can be refused although the file it would leave is smaller: a shorter value or a dropped copy makes no room for another key, and in a file near the limit a `GET` followed by a `PUT` of the same entries is refused when lines would grow by being written anew (an unquoted `B=a b` becomes `B="a b"`). A size refusal always says something about length: it depends on how long the stored lines and the sent values are, so a caller that varies what it sends can learn about the length of what is stored.

Two `PUT`s to one app are applied one after the other within one relay process, so the second edits what the first left. Each states the complete set, so the second still sets every key to the value it sends.

A written value is stored literally and is never interpolated: `$NAME`, `${NAME}` and a bcrypt hash such as `$2b$12$...` reach the container as sent through `env_file`. `${KEY}` interpolation in the compose file also gives the stored value, unless the environment the relay gives compose sets the same name. A written entry takes one line of the file. A value made only of letters, digits and `_ . / : @ + -` is written bare; any other value is written in double quotes with `\`, `"` and `$` preceded by a backslash and line breaks written as `\n` and `\r`. A value with a NUL character or an unpaired surrogate is answered `400`, and so are the writes refused for the file and the entries (see above); in each case the previous `.env` stays in place. An existing `.env` that is a symlink, a hard link, larger than 1 MiB or not a regular file is replaced without being read, so the new file holds only the request. A `.env` that cannot be read for another reason is answered `500 { "error": "..." }` and stays as it is.

Limits: this was tested with Docker Compose 5.8.1, and the relay image does not pin the Compose version it ships. A dotenv reader inside the app that reads the file itself may treat the escapes differently. An `env_file` entry with `format: raw` is not supported for this file.

A line of a `.env` written by hand or by an earlier relay version takes this form only when a `PUT` changes its value:

- Earlier versions wrote `$` unescaped inside double quotes. `GET` shows the stored text, but a container can receive a shortened value. Saving the same value again does not rewrite the line: change the value, or remove the key with one `PUT` and add it with a second. The next deploy after that hands the container the full value.
- Backslashes and double quotes that earlier versions escaped are read back as they were sent.
- A value with a line break that an earlier version wrote spans several lines of the file. `GET` returns the whole value.
- A hand-written `URL="http://${HOST}"` or an unquoted `$HOST` stays interpolated by Compose while `PUT` sends the value `GET` returns; a changed value is literal.
- References to other variables and `$$` keep working the same way while the value is unchanged. In a changed value they are literal: `postgres://u:${PG_PASS}@db/x` no longer resolves, and `$$` typed to get one `$` stays two. Send the resolved value instead.
- A hand-written quoted value followed by a comment (`V="a" # c`) is returned by `GET` with its quotes and the comment as the value, while Compose reads `a`. The line stays while that value is sent back; after a change the whole text sent is the value.
- A hand-written comment after an unquoted value is not cut off: for `V=a # c` Compose reads `a`, while `GET` returns `a # c`. For `V= # c` Compose reads `# c`, and `GET` returns it with the space in front. With no space before the `#` (`V=a#c`, or a tab instead of the space) the `#` is part of the value for Compose and for `GET` alike. The line stays while the value is unchanged; leave the comment out of a changed value.
- In a double-quoted value Compose also decodes `\0` followed by three octal digits, up to `\0377`, into the character with that number: `\0101` is `A`, `\0012` is a line break, and `\0044` is a `$` that Compose then treats as the start of a variable reference. `GET` returns the sequence as written. With fewer than three digits after the `\0`, or above `\0377`, Compose drops that zero (`\012` reads as `\12`, `\0400` as `\400`), while `GET` keeps the zero. A sequence without the leading zero (`\101`) stays as written for both, as do octal sequences in single-quoted and unquoted values. While the value is unchanged the line stays; in a changed value the sequence reaches the container as text, so send the character itself.

Compose reads some lines that `GET` does not return: `export V=a`, a key that `PUT` does not accept (`a.b=1`, `a-b=1`, `1A=x`), `V: a`, and a line holding only a name, which takes that variable from the environment the relay gives compose if it is set there. A `PUT` keeps them, so the container keeps receiving these variables. Compose takes the last line that sets a variable, so a value `GET` returns can differ from the one the container receives while such a line stands behind the entry; it stays that way while the value is sent unchanged, and a changed value removes the line (see above). When the returned entry is removed, the unread lines with that key stay and the container gets their value back. A key that `PUT` appends stands last. A key that stands only on unread lines cannot be removed through the API.

The 0.9.0 release does not decode the escapes that `PUT` writes (`\\`, `\"`, `\$`, `\n`, `\r`); a downgrade of an installation is not tested. The container still receives the stored value from such a file, but `GET` on 0.9.0 returns `a\$b` for `a$b`, `say \"hi\"` for `say "hi"`, `C:\\new` for `C:\new`, and the two characters `\n` or `\r` for a line feed or carriage return. A `GET` followed by a `PUT` there escapes that text once more: the container then receives `say \"hi\"`, `C:\\new` or `first\nsecond` on one line, and for `a$b` it receives `a\`, because Compose interpolates `$b`. Upgrading again does not restore such a value; send it again with `PUT`. Values without `\`, `"`, `$` or line breaks are not affected.

An app's keys may have the same names as the relay's own variables (`AUTH_TOKEN`, `PORT`, `APPS_DIR`): the relay does not pass its own to `docker compose`, which therefore interpolates the app's values. A name that the relay does pass on, such as `TZ` (the list is in [docs/operations.md](operations.md#environment-of-hooks-git-and-docker)), still takes precedence over the same key here.

Earlier relay versions passed their whole environment on, so a compose file that referenced `AUTH_TOKEN`, `PORT` or `APPS_DIR` received the relay's value instead of the one written here. Every hook and custom command received the relay token as well. On a host where an app compose file referenced these names, or where a hook or custom command may have recorded or forwarded its environment, rotate the relay token, and deploy an app that referenced them again (see [docs/security.md](security.md#environment-of-the-processes-the-relay-starts)).

```json
{ "entries": [ { "key": "AUTH_TOKEN", "value": "s3cr3t" } ] }
```

### `POST /api/self-update` and `GET /api/self-update`

Update an image-based relay installation in place without SSH credentials.

| Body field (`POST`) | Type | Default | Description |
|-------|------|---------|-------------|
| `tag` | `string` | `"latest"` | Image tag to pull from `ghcr.io/lannguyensi/agent-relay`. Restricted to `"latest"` or `"main-<7..40 lowercase hex>"`; any other value returns `400 { "error": "...", "kind": "invalid_tag" }`. |

Behaviour:

1. Holds the in-memory operation lock exclusively. If a deploy, rollback, or self-update is already active, returns `409 { "error": "...", "kind": "relay_busy", "activeOperation": { ... } }`. Conversely, starting a deploy or rollback while a self-update holds the lock returns `409`. Deploys and rollbacks of different apps do not block each other; those of one app run one at a time.
2. Inspects the relay container's own `com.docker.compose.project`, `com.docker.compose.project.working_dir`, `com.docker.compose.project.config_files`, and optional `com.docker.compose.service` (default `"relay"`) labels and reads the compose file on the host through the Docker daemon (short-lived `--network none` container of the relay's own image, compose directory bind-mounted read-only). If labels are missing/invalid (paths must be absolute and free of `:` and `,`; project and service must start with a letter or digit), the file cannot be read, the relay was started with an env file other than `<working_dir>/.env` (`com.docker.compose.project.environment_file` label), the relay service is build-based (`build:` present or `image:` missing), or the service's `image:` is not exactly `ghcr.io/lannguyensi/agent-relay:<tag>` (a bare reference counts as `:latest`), refuses with `422 { "error": "...", "kind": "unsupported_compose" }` before pulling.
3. Pulls `ghcr.io/lannguyensi/agent-relay:<tag>` and inspects the pulled image for its digest and `org.opencontainers.image.revision` label (returns `502 { "error": "...", "kind": "pull_or_inspect_failed" }` on pull/inspect failure).
4. Persists `.relay-self-update.json` (`status: "in_progress"`), returns `202 Accepted` with `{ status: "accepted", tag, targetImage, digest, previousRevision, targetRevision, recovery }`, and spawns a detached helper container (`--entrypoint docker`, label `agent-relay.self-update-helper=true`, `/var/run/docker.sock` and `<workingDir>:<workingDir>:ro`; kept after exit; finished helpers are removed at the start of the next self-update) that runs `docker compose -p <project> -f <file> up -d <service>` via discrete `execFile` argv elements after the response is flushed.
5. `GET /api/self-update` returns `{ revision, state }`, reconciling an `in_progress` `.relay-self-update.json` record: `succeeded` once the running `RELAY_REVISION` matches `targetRevision`; `failed` (with `error` carrying the helper's exit code and log tail, or the revision mismatch) when the helper exited non-zero or exited 0 without the relay moving to the target revision; `unverified` when the helper exited 0 and the target revision is unknown; `failed` after 10 minutes without a helper outcome (a still-running helper keeps the record `in_progress`). If the new container does not become healthy, recover via `deploy-panel`'s SSH `Update Relay Image` flow or `docker compose pull && docker compose up -d` on the host.

## MCP tools

The MCP server exposes 5 tools at `/mcp`. Same `AUTH_TOKEN` as the HTTP API.

Transport: Streamable HTTP in stateless mode (no session id). Every request needs `Authorization: Bearer <AUTH_TOKEN>`; without it the relay answers `401 {"error":"unauthorized"}`. Register `/mcp` in an MCP client as a remote HTTP server with that header.

### `relay_deploy`

Deploy an app with the same steps as `POST /api/apps/:name/deploy` (pre-flight, `pre_update`, git pull, pre-flight, compose build, compose up, `post_update`, health check). Auto-rollback on failure. While a deploy or rollback of the same app runs, the call returns an error and nothing runs (see [One deploy or rollback per app](#one-deploy-or-rollback-per-app)). When the write of the history entry fails within the 10 s limit, the result still reports the deploy outcome and adds a `historyWarning` naming the app and the error code; a write that fails after the limit is only logged and adds no `historyWarning`. A history file that cannot be used adds `historyWarning` too, as described for `POST /api/apps/:name/deploy`.

| Input | Type | Required | Description |
|-------|------|----------|-------------|
| `app` | `string` | Yes | App directory name under `APPS_DIR` |
| `branch` | `string` | No | Name of a branch on `origin` to pull; a full ref (`refs/...`) or a name `origin` has no branch of is returned as an error, as on the HTTP route. The deploy's `git pull` step only fast-forwards, as on the HTTP route: a branch behind the checkout or not descending from it fails that step. Defaults to the app's currently checked-out branch; a detected value that fails validation (including a detached `HEAD`) fails the deploy's `git pull` step instead of falling back to `main`. Must match `[A-Za-z0-9][A-Za-z0-9._/-]*` (first character a letter or digit, so `--prune` and similar are rejected) |
| `force` | `boolean` | No | Skip non-critical preflight checks |

### `relay_status`

Get status of an app or all apps: container state, configured health path, current commit and upstream info.

| Input | Type | Required | Description |
|-------|------|----------|-------------|
| `app` | `string` | No | App name (lists all apps if omitted) |

Both forms include the per-app `upstream` object (see [Upstream info](#upstream-info)): the single-app form returns it as `upstream` next to `commit`, the list form on each configured app. The single-app form waits at most 3 s for it.

### `relay_rollback`

Rollback an app to a previous commit, rebuild, and restart. While a deploy or rollback of the same app runs, the call returns an error and nothing runs (see [One deploy or rollback per app](#one-deploy-or-rollback-per-app)). When the write of the history entry fails within the 10 s limit, the result still reports the rollback outcome and adds a `historyWarning` naming the app and the error code; a write that fails after the limit is only logged and adds no `historyWarning`. A history file that cannot be used adds `historyWarning` too, as described for `POST /api/apps/:name/deploy`.

| Input | Type | Required | Description |
|-------|------|----------|-------------|
| `app` | `string` | Yes | App directory name |
| `to_commit` | `string` | No | Target commit id or the start of it (4-40 hex characters, never read as a tag or branch name; exactly one commit must start with it), or `HEAD~N` (default: `HEAD~1`) |

### `relay_logs`

Recent Docker Compose logs.

| Input | Type | Required | Description |
|-------|------|----------|-------------|
| `app` | `string` | Yes | App directory name |
| `lines` | `number` | No | Number of log lines (default: 50, max: 1000) |
| `service` | `string` | No | Specific service name. Must match `[A-Za-z0-9][A-Za-z0-9_-]*` (first character a letter or digit, so `--follow` and similar are rejected) |

### `relay_preflight`

Run pre-flight checks without deploying. Returns the same 9 checks as `GET /api/apps/:name/preflight`, and shares its run the same way: simultaneous calls for one app get one run, later calls start a new one, apps stay independent.

| Input | Type | Required | Description |
|-------|------|----------|-------------|
| `app` | `string` | Yes | App directory name |
