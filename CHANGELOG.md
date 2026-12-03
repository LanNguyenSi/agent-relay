# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **`.relay.yml` gained `health_retries` and `health_interval_seconds`.** The deploy health-check window is now tunable per app: attempts (integer 1-30) and seconds between attempts (integer 1-60), with the previous behaviour (5 attempts, 5 s) kept as the defaults, and schema error messages in the same style as `step_timeout_seconds`. The auto-rollback health check uses the same values from the pre-deploy config (see [docs/integration.md](docs/integration.md)).

### Security

- **`install.sh` no longer drops a relay TLS route or widens the plain-HTTP bind on a bare greenfield re-run, and its UFW hint no longer says Docker-published ports are closed.** The relay compose file is regenerated from the run's variables, so a re-run without `RELAY_DOMAIN`, `TRAEFIK_EMAIL` or `TRAEFIK_CA=self-signed` removed the TLS labels (the self-signed case never tripped the Traefik resolver guard) and a re-run without `RELAY_BIND` turned a `127.0.0.1` port into all interfaces. The installer now stops before changing anything when the existing file has a TLS router for the relay that this run would not write, or a bind of the plain-HTTP port to a specific address (`127.0.0.1`, `::1`, a private or Tailscale address) that this run would change; the message names the existing address and the variables to repeat, and `RELAY_REWRITE=1` rewrites the file anyway. The UFW hint now states that Docker's iptables rules bypass UFW's INPUT rules, so the published ports are reachable whether or not UFW allows them, names `RELAY_BIND=127.0.0.1` and the `DOCKER-USER` chain as the ways to restrict the plain port, and offers `ufw allow` only where UFW does gate the ports (Docker iptables integration off, rootless Docker, host networking).

- **The auto-detected deploy branch now goes through the same validation as a supplied one.** A deploy without a `branch` used the value of `git rev-parse --abbrev-ref HEAD` directly in `git pull origin <branch>`, unvalidated (only caller-supplied branches were checked), and empty detection output silently fell back to `main`, so a checkout git cannot name could pull and deploy code that is not checked out. The engine now validates every branch reaching git's argv through a shared validator (`src/services/branch-name.ts`, the same regex as before, plus the literal `HEAD` rejected: a detached checkout reports exactly that, and pulling it fetches the remote's default branch). An invalid detection fails the `git pull` step with `Invalid branch name` and no pull runs; the fallback to `main` is gone (see [docs/integration.md](docs/integration.md)).

- **Branch and service names must start with a letter or digit.** A caller-supplied branch reaches git's argv through `git pull origin <branch>`, and a caller-supplied service name is appended to the end of `docker compose logs ... <service>`, so a value beginning with `-` (for example `--prune`, `--update-head-ok`, `-f`, `--follow`, `--timestamps`) would have been read by git or docker as an option rather than a name. The branch pattern (`apps.ts` and `upstream.ts`) is now `[A-Za-z0-9][A-Za-z0-9._/-]*` and the service pattern (`apps.ts` and the MCP `relay_logs` schema) is `[A-Za-z0-9][A-Za-z0-9_-]*`, so the first character must be a letter or digit. The HTTP `GET /api/apps/:name/logs?service=` route answers `400` before any exec, the MCP schema rejects the value with its existing custom message, and a checkout whose own branch starts with `-` is reported as the existing "not a valid branch name" unknown upstream result. Legitimate names are unchanged: `main`, `feat/x`, `release/v1.0.0`, `web`, `my_svc-1` all still pass (see [docs/integration.md](docs/integration.md)).

- **Every `/api` route is capped at 1 MiB; only the env PUT keeps a large cap, now sized from its field limits.** One cap of 16 MiB applied to every route, so a bearer-token caller could make the relay buffer up to 16 MiB of a chunked body on routes that take a few bytes (deploy, rollback, self-update). The cap is now 1 MiB everywhere except `PUT /api/apps/:name/env`, whose cap is computed from the per-field limits (500 entries, key up to 128, value up to 32768 characters, 6 bytes per character for the longest JSON escape, plus framing: 98,699,013 bytes). That also admits a maximal write of non-ASCII values, which the old cap refused. Upgrade note: a caller that sends a body larger than 1 MiB to any other route now gets `413`; deploy-panel sends small bodies there (see [docs/integration.md](docs/integration.md)).
- **cross-spawn 7.1.2 in every lockfile.** Lockfile-only update from 7.0.6 for GHSA-ghv9-86vm-4v8m (critical; command injection on Windows when spawning batch files). No direct dependency or code changed.
- **`minimatch` 11.0.10 in the dev toolchain** (GHSA-cf2h-pxjq-68xw, high; GHSA-c859-jr93-m5j4 and GHSA-hqmv-qgp3-jx75, moderate; all affect `<= 11.0.7`): the three scoped `minimatch` overrides under `eslint`, `@eslint/config-array` and `@typescript-eslint/typescript-estree` now ask for `^11.0.8` (was the exact `11.0.4`), so the lockfile resolves 11.0.10 (was 11.0.4). Lockfile and override only; no application code changed.
- **`.relay.yml` and the compose file are read as bounded regular files, and a YAML syntax error no longer echoes the file.** A checkout is app-controlled content, and the relay read `.relay.yml` and the compose file (the `traefik_labels` and `compose_bind_mount_sources_exist` pre-flight checks) with a plain read, which follows a symlink to any file the relay can read, blocks forever on a FIFO and buffers a file of any size. Both reads now open without blocking, check on the opened handle that it is a regular file, refuse a file over the cap and read at most the cap plus one byte. `.relay.yml` (cap 256 KiB) is also opened without following symlinks; the compose file (cap 1 MiB) still follows a symlink inside `APPS_DIR`, whose containment was already checked. A refused `.relay.yml` is a `RelayConfigError` with a generic message (no link target, no content), and a refused compose file fails `compose_bind_mount_sources_exist` critically and `traefik_labels` non-critically. A YAML syntax error in `.relay.yml` is now a `RelayConfigError` naming only the line and column, and the `compose_bind_mount_sources_exist` message for a compose file that is not valid YAML does the same; js-yaml's message embedded a snippet of the file. `docs/security.md` also states that an app must not mount its own checkout or `.git` read-write into a container (hooks and `.relay.yml` run from the working tree). Upgrade note: a `.relay.yml` that is a symlink is now refused (replace it with a regular file), and so is one over 256 KiB; a compose file that is a FIFO, a device, a directory or over 1 MiB now fails the pre-flight (see [docs/security.md](docs/security.md) and [docs/integration.md](docs/integration.md)).
- **A deploy and a rollback take `.relay.yml` from the commit, not from the working tree, and a hard-linked `.relay.yml` is refused.** The relay read `.relay.yml` from the app's working tree: before the pull for `pre_update` and `command`, after the pull for `post_update`, `health` and `compose_file`, and after a rollback's `git reset --hard`. A container that can write the checkout (a read-write bind mount of it) could therefore plant the shell hooks of the next deploy and have them run as the relay user, without anyone pushing to the deploy branch. Every config a deploy or rollback acts on is now read from a commit object: `git rev-parse` names the checked-out commit and `git cat-file` reads `.relay.yml` out of it (argv arrays, no shell; the revision must be a full 40-character SHA; the object's size is checked first and one over 256 KiB is refused unread), before the pull, again from the pulled commit or after a custom `command`, and from the target commit of a rollback. The stream deploy route's pre-check uses the same read, so both deploy modes answer 404 for an uncommitted config. The app list, app detail, logs and the standalone pre-flight still read the file on disk, and that read now also refuses a `.relay.yml` with more than one hard link (a second name for another file on the same filesystem passed the symlink refusal). An invalid `branch` is now rejected before the config is read. Not changed, and documented as the boundary in `docs/security.md`: `docker compose` reads the compose file and the build context from the working tree itself, in an open separate from the relay's checks; the committed hooks run through `/bin/sh -c` in the working tree, so a hook that executes a checkout file (`make`, a script, `npm run`, an ignored file a tracked one includes) runs what a checkout writer put there, and `git_clean` runs before the pull only, is not critical and does not see ignored files; and a container that can write, replace or create the checkout's `.git` entry (which includes a writer of the checkout's top-level directory, and of an app directory nested in a parent repository without a `.git` of its own) can commit. An app must therefore still never mount its checkout or `.git` read-write into a container, and each app directory should be the root of its own checkout. Upgrade note: a `.relay.yml` that exists on the host only as an untracked or uncommitted file, or a working-tree edit of it that was never committed, is no longer used by a deploy or rollback. An untracked (for example gitignored) or staged-only `.relay.yml` now fails the deploy with `.relay.yml is not committed ...` (HTTP 404), an uncommitted edit is ignored, an app directory in which git finds no repository can no longer be deployed, and neither can a checkout in the SHA-256 object format (the relay accepts only 40-character commit ids): commit `.relay.yml` to the deploy branch before upgrading. A rollback to a commit that has no `.relay.yml` fails after the reset. A `.relay.yml` that has a second hard link (for example from a hard-link backup or a deduplication tool) is refused by the list, detail, logs and pre-flight reads; replace it with a plain copy.
- **A deploy refuses a compose file that is not the committed one, and a failed read of `.relay.yml` from the commit names why.** The compose file `docker compose build` reads is the one in the working tree, which a container with a bind mount of the checkout can rewrite after the pull. A new critical pre-flight check, `compose_drift`, runs in the post-pull pre-flight of a deploy and in the pre-flight of a rollback, just before `compose build`: it compares the working-tree compose file with the file at the checked-out commit (`git cat-file`, bounded at 1 MiB) and refuses the build when a tracked file differs, is missing or is not a regular file, or when git cannot be asked (no commit, not a repository, dubious ownership, a timeout). An untracked compose file or one outside the app checkout cannot be compared; the deploy goes on with a `WARNING:` line in the pre-flight output. When the bytes differ, the check asks git whether the difference survives git's own conversion (`git hash-object --path`), so a checkout with `core.autocrlf` or an `eol` or `filter` attribute passes with a `WARNING:` that names the conversion, while a real edit is still refused; a compose path through a symlinked directory is compared at the resolved location. A deploy with a custom `command` is checked before the command only, and docker's own read after the check, the project `.env` that docker compose uses to interpolate variables in the compose file, and the environment of the relay process are not covered (see [docs/security.md](docs/security.md)). Upgrade note: `force` does not override `compose_drift`. A host whose app checkout has an edited, tracked compose file (a hand-edited `docker-compose.yml` that was never committed) now gets a blocked deploy until the edit is committed or reverted (`git checkout -- <compose_file>`); look for such edits with `git status` and `git diff -- <compose_file>` in each app directory before updating the relay. A difference that only a checkout conversion explains does not show in either command and is handled by the check (a warning, no block). The error for a `.relay.yml` that cannot be read from the commit now names the git failure kind (`no-head`, `not-a-repository`, `dubious-ownership`, `unknown-object`, `timeout`, `other`) and quotes git's stderr as an excerpt of at most 200 characters on one line, with line breaks and control characters escaped; these git calls run under `LC_ALL=C` so the kind does not depend on the relay's locale. `docs/operations.md` states what a deploy prints for a checkout git refuses as dubious.

### Fixed

- **The rollback error answer puts `phase` first and caps the stderr it embeds.** `POST /api/apps/:name/rollback` serialised `{ error, phase }`, so a caller that cut the error body at its read cap lost the `phase` field saying whether the working tree had already been reset, and the four failure messages behind it (`Rollback failed`, `Rebuild failed`, `Restart failed`) embedded git and compose stderr bounded only by exec's 16 MiB per-stream `maxBuffer`, far above deploy-panel's 8 MiB non-2xx read cap. All three error branches (404, 409, 400) now serialise `phase` before `error` when the service tagged one (and still omit the key when it did not), and each stderr now goes through the deploy engine's shared output cap (`capStepOutput`, now exported from `src/deploy/engine.ts`: the last `STEP_OUTPUT_MAX_CHARS` = 200k characters kept behind a `[relay] output truncated` notice, the same text deploy step outputs already carry).

- **Read-only compose and git queries are bounded, and the deploy history file is written atomically.** The `docker compose logs --tail` excerpt the deploy engine attaches to a failed health check, and the `docker compose ps` and `git rev-parse` behind `GET /api/apps/:name`, now carry a shared 30 s bound (`COMPOSE_QUERY_TIMEOUT_MS` in `src/deploy/timeouts.ts`) instead of inheriting the 300 s step default, so a wedged daemon cannot hold the deploy lock or the operation lock for minutes on a status read. The log tail also passes `--no-color` so the deploy record stays plain text, and when it is killed at that bound the step says `Container logs: log fetch timed out after 30000 ms` and still carries the partial output; a timed-out `ps` keeps answering `containers: null`, which is how any failed `ps` reads today. `save()` in `src/services/history.ts` now writes a uniquely named temp file in `APPS_DIR` and renames it over `.relay-history.json` (the same idiom as `writeSelfUpdateState`) instead of writing in place, and removes the temp file if the write or the rename fails, so a crash mid-write leaves the previous history intact (see [docs/operations.md](docs/operations.md#runtime-state-and-troubleshooting)).

- **App log requests no longer wait up to five minutes for a wedged `docker compose logs`.** The `docker compose logs` exec behind `GET /api/apps/:name/logs` and the MCP `relay_logs` tool now carries a fixed 30 s bound (`FETCH_LOGS_TIMEOUT_MS`) instead of inheriting the 300 s step default; a kill at that bound is reported as `Failed to get logs: timed out after 30000 ms`.

- **Leftover `.env.<pid>.<uuid>.tmp` files from an interrupted env write are swept.** A relay that died between creating the temp file and renaming it left a 0600 file holding the secrets behind in the app directory. `writeAppEnv` now removes such leftovers (exact generated name, directly in the app dir, no recursion) before writing, but only regular files owned by the relay's uid and older than 10 minutes (`STALE_ENV_TMP_AGE_MS`); symlinks, directories, foreign-owned and fresh files, and every other name are left alone. The sweep is best effort: any error is swallowed (at most a count is logged) and the write proceeds.

- **`GET /api/system` no longer blocks the event loop.** The handler ran the `free` and `df` pipelines through `execSync` (5 s timeout each) inside an async request, so one slow command froze the whole relay (deploys, health checks, MCP) for up to 10 s. Both commands now run through `runShell` in `deploy/exec.ts` (the same `execFile`-based helper the deploy steps use), in parallel, with the same 5 s per-command timeout. The JSON response is unchanged: same fields, the same `0` and `"?"` fallbacks on empty output, and the same 500 `{ "error": "Failed to collect system metrics" }` when a command fails or times out.

- **An empty `PORT=` no longer starts the relay on a random port.** The empty string coerced to `0`, which means "listen on any free port", while the container healthcheck treats an empty `PORT` as unset and probes 8222, so the relay answered on a port nothing was probing. An empty or whitespace-only `PORT` now counts as unset and uses the default `8222`, and the value must parse as an integer from 1 to 65535: `0`, negative, fractional, `65536` and non-numeric values stop the relay at start-up with a `PORT` configuration error instead of listening somewhere unexpected (see [docs/operations.md](docs/operations.md#runtime-environment-variables)).

- **The deploy health-check retry delay no longer depends on `NODE_ENV`.** `NODE_ENV=test` in the relay's own environment turned the pause between the 5 health-check attempts into 0, so a relay started that way hammered a still-starting container with no pause at all. The delay is now the constant `HEALTH_CHECK_RETRY_DELAY_MS` (5000 ms), overridable only by a test-only setter; production code never reads `NODE_ENV`, so every deployment waits the same 5 s between attempts whatever the environment says (see [docs/operations.md](docs/operations.md#deploy-lifecycle)).

- **A `v*` tag build no longer pushes `:latest`, so it cannot roll `:latest` back behind `main`.** Main and tag builds run in different concurrency groups (`publish-${{ github.ref }}`), so they could run at the same time, and both pushed `:latest`: a tag build that finished after a newer main build left `:latest` on the older release commit, which the installer and the relay self-update then pulled. Only the default branch pushes `:latest` now; a tag build pushes its semver tags (`:0.2.0`, `:0.2`). Behaviour change: pushing a `v*` tag no longer moves `:latest` by itself; the merge to `main` that the tag points at already published it. Runs stay serialized per ref, so a release tag run is never superseded by a main run.

- **The deploy health probe can no longer hold the deploy lock for minutes.** Each in-container probe fetch now aborts after 5 s (`AbortSignal.timeout(5000)`), and the `docker compose exec` that runs it gets a 15 s timeout instead of the 300 s step default, so a wedged service counts as one failed attempt and the retry loop moves on. A probe whose exec timed out is reported as a timeout in the health-check failure detail.

- **App log requests clamp a bad `lines` value before it reaches docker.** `clampLogLines` now falls back to the 50-line default for `undefined`, `NaN`, `Infinity` and any value that floors below 1 (negatives, zero, fractions), floors fractions down, and still caps at 1000, so `?lines=abc`, `?lines=-1` and `?lines=0` all become `--tail=50` rather than an invalid `docker compose logs --tail`. The MCP `relay_logs` schema now also rejects non-integer and below-1 values (`z.number().int().min(1).max(1000)`).

- **JSON request bodies on the `/api` routes are capped at 16 MiB.** Hono's `bodyLimit` runs inside the `/api` router after the auth middleware and before the route handlers, so an unauthenticated request is answered 401 before any of its body is buffered (a chunked over-limit body would otherwise pin ~16 MiB per anonymous connection) and an authenticated oversized body is answered `413 { "error": "Request body too large" }` without being parsed. The limit is the smallest power of two above a maximum-size env write of ASCII values without JSON escapes (the env PUT: 500 entries of up to 128-byte keys and 32 KiB values); a maximum-size write whose values carry non-ASCII characters or `"` can be about twice as large in bytes. The `/mcp` transport is mounted outside Hono and is not covered by this cap; the MCP SDK applies its own 4 MiB request limit there.

- **The relay only starts on a `PORT` written as plain decimal digits, so it and the container healthcheck always agree on the port.** `envSchema.PORT` coerced its value, so `PORT=" 9000 "` (9000), `"0x10"` (16), `"1e3"` (1000) and `"80.0"` (80) started the relay on that port while the image healthcheck probed the raw `$PORT` text: the container turned `unhealthy` and Traefik stopped routing to a relay that was running. A leading-zero `"09000"` happened to work, because the image's `wget` also reads it as 9000. A non-blank `PORT` must now be plain decimal digits without a leading zero (and still an integer from 1 to 65535); every other value stops the relay at start-up with a `PORT` configuration error, and the healthcheck treats a blank `PORT` (unset, empty or only whitespace) as unset and probes `8222` like the relay does. Upgrade note: a `PORT` written as `" 9000 "`, `0x10`, `1e3`, `80.0` or with a leading zero now stops the relay at start-up; write plain digits (see [docs/operations.md](docs/operations.md#runtime-environment-variables)).

### Removed

- **`dockerode` and `@types/dockerode` are no longer dependencies.** Nothing in `src/` imports them, and `Dockerfile` installs with `npm ci --omit=dev`, so the runtime package only bloated the production image while its types sat in dev. No behavior change.

### Documentation

- **`docs/operations.md` gained a "Small VPS" subsection.** Relay builds run on the host through docker and an app build can use a lot of memory; on a 1 to 2 GB VPS the guidance is to add swap, cap the app with `mem_limit` in the app's own compose file, and run one deploy at a time, since the relay does not serialize deploys of different apps. The `PORT` row of the runtime environment variables table now states that an empty value counts as unset (default `8222`) and which values are rejected at start-up.

- **Two docs claims now match the code they describe.** The `auto` row of the install modes table in `docs/operations.md` documents the re-run guard: a Traefik container on :80 gives `existing-traefik`, except the installer's own Traefik (container `traefik` with `/opt/traefik/docker-compose.yml`), which stays `greenfield` so a re-run keeps its compose shape. The `stream` query param of `POST /api/apps/:name/deploy` in `docs/integration.md` is typed `string`, not `boolean`: only the exact value `true` returns the SSE stream, any other value (`1`, `TRUE`, `yes`, empty) returns the JSON answer.

- **`docs/architecture.md` is a new module map.** One place that says which module of `src/` owns what and in which direction they call: interface (`src/server.ts`) to surface (`src/api`, `src/mcp`) to services (`src/services`) to the deploy engine (`src/deploy/engine.ts`) to preflight and exec, and from exec out to `git` and the Docker daemon. It lists the files the relay keeps under `APPS_DIR` (app directories, `.relay-history.json`, `.relay-self-update.json`, per-app `.env`), restates the boundaries (one `AUTH_TOKEN` on both surfaces, what may reach `/bin/sh -c` and what goes through an `execFile` argv array, what the relay never does) and links the deploy lifecycle, the endpoint reference and the knowledge bundle instead of repeating them. The README's Documentation section links it.

## [0.9.0] - 2026-11-17

### Added

- **The Traefik compose the installer writes has a ping healthcheck.** The generated file enables `--ping=true` on a dedicated internal entrypoint (`ping`, `:8082`, no host port mapping) and declares `healthcheck: traefik healthcheck --ping ...` (30 s interval, 5 s timeout, 3 retries, 20 s start period), so a hung Traefik shows as `unhealthy` in `docker ps` and `docker inspect` instead of `Up` while all TLS ingress is down. Docker does not restart an unhealthy container, so it does not self-heal. The generated Traefik also sets `--entrypoints.web.asdefault=true` and `--entrypoints.websecure.asdefault=true`, so routers without explicit entrypoints do not attach to the internal `ping` entrypoint. Upgrade note: the next greenfield installer re-run recreates Traefik once to add the healthcheck, with a few seconds of ingress interruption.
- **`install.sh` probes the public HTTPS route after the install.** Once the in-container `/health` probe passes, an install that created a TLS route (`existing-traefik`, or `greenfield` with `RELAY_DOMAIN` plus `TRAEFIK_EMAIL` or `TRAEFIK_CA=self-signed`) requests `https://RELAY_DOMAIN/health` from the host every 3 s for up to 30 s (`curl -fsS`, `wget` as fallback, each attempt bounded to 5 s), with certificate checks off for a non-letsencrypt CA: in greenfield every `TRAEFIK_CA` other than `letsencrypt` (`staging`, `pebble`, `self-signed`) serves a certificate the host does not trust, so only `letsencrypt` is probed verified; `existing-traefik` always probes verified. The decision (probe or skip, and the insecure flag) is one function, `agent_relay_https_probe_plan`, which the tests drive directly. The in-container probe only proved the relay answered itself: ACME issuance is asynchronous, so a domain that does not resolve, a blocked port 80 or a typo in `RELAY_DOMAIN` left the public route dark while the install reported success. The probe is warn only, it never fails the install and never changes the exit code: on timeout the summary line reads "started, but the HTTPS route https://... is not answering yet" with the DNS, port 80 (ACME), `docker logs` on the proxy (the detected container in `existing-traefik` mode) and hairpin NAT (the host cannot reach its own public address, check from another machine) checks to run, and a host with neither `curl` nor `wget` just gets a note that the route could not be probed. The URL line is unchanged.
- **Relay deploys now prune the docker build cache.** After a deploy turns `success` (default flow and `command` flow alike) the relay runs `docker builder prune -f --filter until=<window>`, best effort: recorded as the step `build cache prune` (`success` / `failure` / `skipped`, docker's `Total reclaimed space: ...` line kept in its output), never failing the deploy, never triggering a rollback and never changing the deploy result. The window comes from the new `RELAY_BUILD_CACHE_KEEP` env var (default `168h`; only digits followed by `h` or `m` are accepted, an empty value counts as unset and an invalid one logs a warning and uses the default). The prune has its own fixed 120 s timeout (not `step_timeout_seconds`), so a successful deploy is delayed by at most that much. The prune is skipped while any other operation (deploy, rollback, relay self-update) holds the shared operation lock; the lock entry a `stream=true` deploy request holds itself belongs to that same deploy and never counts as another operation, so a streamed deploy prunes exactly like a non-streaming one. No prune runs after a failed deploy or a rollback; a skipped prune waits for the next successful deploy. The existing host cache is untouched by the upgrade and can be cleared once with a host-side `docker builder prune -f -a` (see [docs/operations.md](docs/operations.md#disk-and-build-cache)).

### Changed

- Tests only, no behaviour change: the streaming deploy lock release when `recordDeploy` rejects, the self-update `environment_file` check (relative `.env`, mixed list, `../` escape) and the `install.sh` main-body call sites (Step 5 Traefik bootstrap, UFW `agent_relay_ufw_ports` call, Step 7 `HTTPS_ROUTE_RC` branch) are now pinned by tests. The streaming deploy keeps holding the lock until the deploy settles, so a deploy that never settles blocks a self-update until it ends (only the per-step timeouts end a stuck step) (documented in [docs/integration.md](docs/integration.md)).
- Dependency updates: `renovate.json` extends the shared `github>LanNguyenSi/renovate-config` preset (weekly grouped patch/minor pull requests, 7-day minimum release age, no automerge, majors only through the Dependency Dashboard).
- **The dev compose reads the host apps directory from `APPS_HOST_DIR`.** The apps mount was `${APPS_DIR:-./apps}:/apps` while the same file sets `APPS_DIR=/apps` for the process and `.env.example` sets `APPS_DIR=/apps`, so a `.env` copied from `.env.example` mounted the host's `/apps` (usually empty) and the relay listed no apps. The mount is now `${APPS_HOST_DIR:-./apps}:/apps`, like `docker-compose.prod.example.yml`, and `APPS_DIR=/apps` stays the in-container value. Upgrade note: a dev setup that set `APPS_DIR` to a host path for the compose mount must set `APPS_HOST_DIR` to that path instead; `APPS_DIR` keeps its separate meaning for `npm run dev` on the host (see [docs/operations.md](docs/operations.md#docker)).

### Security

- **`minimatch` 11.0.4 in the dev toolchain** (GHSA-g3hv-75wg-m249): `package.json` pins minimatch to 11.0.4 through scoped overrides under `eslint`, `@eslint/config-array` and `@typescript-eslint/typescript-estree`, whose own ranges still ask for 10.x, which has no fix. Dev dependencies only; lint, typecheck, tests and build are unchanged. The overrides go once those packages depend on minimatch 11.
- **`writeAppEnv` now creates its temp file exclusively at a unique name, so an app repository cannot redirect the env write through a planted symlink.** The temp file was always `<appDir>/.env.tmp` and was written with `writeFile` and `chmod` by path, both of which follow symlinks, so a tracked symlink named `.env.tmp` in an app checkout (the app dir is that checkout, and the relay runs as root in its container) let the repo make the relay write the secrets-bearing `.env` body, and chmod, to any path the link pointed at. The temp name is now `.env.<pid>.<uuid>.tmp` (the idiom the self-update state file already uses) and the file is created with `open(..., "wx", 0o600)`, which fails on any existing path, symlink included; the body is written and `fsync`ed through the file handle, the mode is forced to 0600 on the handle (never `chmod` by path), then `rename`d, and a failed write removes the temp file it created and rethrows. A `.env` that is itself a symlink is replaced by the rename (the link, not its target), which keeps the secrets in a regular file the relay owns; a stale `.env.tmp` left by an older relay is now simply ignored. No operator action needed.
- **`readAppEnv` refuses a symlinked or non-regular `.env`, so a tracked symlink in an app checkout can no longer make the relay read a host file through `GET /api/apps/:name/env`** (shell hooks remain the documented trust boundary, see [docs/security.md](docs/security.md)). The read used `readFile`, which follows symlinks, so a tracked `.env -> /some/host/file` in an app checkout made the relay (root in its container) return every `KEY=VALUE` line of any file it could read. `.env` is now opened with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (`O_NONBLOCK` so a FIFO named `.env` cannot block the open waiting for a writer), the handle is `fstat`ed and anything that is not a regular file is refused, and the contents are read through the handle. A symlink or non-regular `.env` returns `409` with a generic error (no link target, no content) instead of entries; a missing `.env` still returns an empty list, and the refusal is an error rather than an empty list so a client that reads before writing, such as deploy-panel, sees the refusal instead of silently replacing the link (see [docs/integration.md](docs/integration.md)). Operator action: a `.env` kept as a symlink or other non-regular file on purpose must become a regular file before upgrading, otherwise the env read returns `409` and deploy-panel deploys and env edits of that app fail; check with `find "$APPS_DIR" -maxdepth 2 -name .env ! -type f`.
- **The dev `docker-compose.yml` fails closed without `AUTH_TOKEN`.** With `AUTH_TOKEN` unset the file fell back to the well-known token `dev-token` while publishing port 8222 on all interfaces and mounting `/var/run/docker.sock`, so a forgotten export (`make docker-up` reaches the same file) started a relay anyone on the network could drive. The entry now uses the `${AUTH_TOKEN:?...}` form, so `docker compose up` exits with a hint pointing at `docs/operations.md` instead of starting. Set `AUTH_TOKEN` in the shell or in `.env` before `docker compose up`; an empty value fails closed as well, `.env.example` ships it empty, and the docs quickstarts generate the token with `openssl rand -hex 32` instead of a public placeholder.
- **`@hono/node-server` 2.1.6** (Renovate security update, no advisory id in the pull request): the lockfile resolves 2.1.6 (was 2.1.5). Lockfile only.

### Fixed

- **The greenfield empty-`TRAEFIK_EMAIL` warning no longer sends operators to a fake port-only mode, and the generated Traefik image is pinned.** The warning's second line told operators to "leave `RELAY_DOMAIN` unset for port-only mode", which is false: with :80 free, unsetting `RELAY_DOMAIN` only keeps the resolved mode `greenfield` and publishes the relay as plain HTTP on all interfaces (the TLS route is what binds the plain port to `127.0.0.1`); port-only mode comes only from `RELAY_MODE=port-only`, which binds `RELAY_BIND` (default loopback). The line now names `RELAY_MODE=port-only` and says that leaving `RELAY_DOMAIN` unset alone gives plain HTTP on all interfaces. The generated Traefik compose also floated on `image: traefik:v3`, so any install could pick up an unreferenced Traefik patch release. The image now comes from the new `TRAEFIK_IMAGE` installer variable (default `traefik:v3.7.18`; must be non-empty and contain no whitespace or newline, an invalid value fails the install before anything is written). Upgrade note: re-run `install.sh` to pick up the pinned image on the next greenfield re-run, with the same `TRAEFIK_EMAIL` and `TRAEFIK_CA` as the first install (the re-run rewrites the Traefik compose and converges the running container); set `TRAEFIK_IMAGE` to choose another image (an image reference: letters, digits and `. _ : / @ -`); the installer never upgrades the image on its own.
- **The `stream=true` deploy stream sends a heartbeat.** The stream used to write only at step boundaries, so one long step (a compose build can run up to `step_timeout_seconds`, max 7200 s) left the connection silent and a reverse proxy with an idle timeout (nginx `proxy_read_timeout` defaults to 60 s) dropped it: the deploy kept running and holding the lock while the client never saw `done` or `error`. The relay now sends an SSE comment line, `: ping`, every 15 s until the deploy ends or the client hangs up. It is a comment, not an event, so clients that switch on event names are unaffected. The response carries `X-Accel-Buffering: no` so nginx does not buffer it. Behind nginx, keep `proxy_read_timeout` above 15 s (the 60 s default is enough) and, for proxies that ignore the header, set `proxy_buffering off` for the stream (see [docs/integration.md](docs/integration.md)).
- **A greenfield `install.sh` re-run now converges a running Traefik.** The installer skipped the Traefik compose rewrite and `docker compose up -d` whenever a container named `traefik` ran, so a re-run never applied new Traefik settings; the 0.8.0 upgrade note ("the next installer re-run ... recreates the containers (Traefik and relay) with the new logging settings") did not hold for Traefik until now. When a `traefik` container runs and `/opt/traefik/docker-compose.yml` exists, the installer rewrites that file and runs `docker compose up -d`, which recreates Traefik only if its configuration changed. When a `traefik` container runs but that file does not exist (a Traefik the installer did not create), the installer leaves it alone and warns that it will not be updated. `acme.json` is created when missing and set to mode 600 whenever it is a regular file (Traefik skips the resolver when it is readable by others). Before an existing Traefik compose is rewritten it is copied to `docker-compose.yml.bak`, and when the existing file has an ACME certificate resolver and the re-run would write none (`TRAEFIK_EMAIL` empty or `TRAEFIK_CA=self-signed`), the installer stops before writing anything and names the variables; `TRAEFIK_REWRITE=1` overrides. Upgrade note: re-run with the same `TRAEFIK_EMAIL` and `TRAEFIK_CA` as the first install, because the Traefik compose is regenerated from them; hand edits to `/opt/traefik/docker-compose.yml` are overwritten by the re-run, the previous file is kept as `docker-compose.yml.bak`; a Traefik installed by 0.8.0 or earlier picks up its log rotation and the new healthcheck with that re-run, and no other manual step is needed.
- **The greenfield TLS route is now one predicate, and the UFW hint names the port the relay is really reachable on.** The condition "a TLS route exists" (greenfield with `RELAY_DOMAIN` set together with `TRAEFIK_EMAIL` or `TRAEFIK_CA=self-signed`) was written twice in `install.sh`, once for the Traefik labels and once for the final summary; both now call one `agent_relay_greenfield_tls_route`, so the labels, the printed URL and the firewall hint cannot drift. The UFW hint built its port list from the mode alone and always named `80/tcp 443/tcp` for a greenfield install, even when there is no TLS route and the relay is published only on `RELAY_PORT` (or not at all, when the effective bind is `127.0.0.1`). The ports now come from a new `agent_relay_ufw_ports <mode> <tls_route> <bind> <port>`: `80/tcp 443/tcp` for a greenfield install with a TLS route or an `existing-traefik` install, `RELAY_PORT/tcp` for a greenfield install without a TLS route or a `port-only` install only when the effective bind is not `127.0.0.1`, and nothing for a loopback-only relay (which prints no hint). The effective host bind of the published plain-HTTP port is itself one rule now, `agent_relay_relay_bind`: it returns `RELAY_BIND` when a TLS route exists or `RELAY_BIND` was explicitly set and the all-interfaces `0.0.0.0` otherwise (greenfield only), and both the greenfield compose port line and the UFW hint derive the bind (and the line's form) from it.

### Documentation

- **The installer's automatic Traefik network adoption is documented.** The `TRAEFIK_NETWORK` row of the installer environment table in `docs/operations.md` only said "default `traefik-public`", which is not what happens in `existing-traefik` mode: when `TRAEFIK_NETWORK` is left unset and the installer detects the Traefik owning :80, it adopts that container's network (the "Adopting existing Traefik network ..." line) and `traefik-public` is only the fallback when nothing was detected. The row now says the default is auto-adopted from the detected Traefik unless `TRAEFIK_NETWORK` is set explicitly; an explicit value always wins. The same section's installer step 7 now describes the host-side HTTPS route probe and its warn-only behaviour.
- **Rolling the relay back to a specific image is documented.** `docs/operations.md` gains a "Rolling back to a specific image" subsection: pin the `image:` line in `$RELAY_DIR/docker-compose.yml` to a `main-<sha>` or semver tag, `docker compose pull && docker compose up -d`, verify via `/health` (`revision` reports the build SHA); why self-update refuses while the image is pinned (exact `image:` match against the requested `latest`, and `main-<sha>`-only tags, so a semver pin can never be requested through it); and how to return to `:latest` (edit back, or re-run `install.sh`, which rewrites the line).
- **The env key the installer writes, what a forced deploy can discard, backup guidance and non-root git ownership are documented or corrected in `docs/operations.md` and `docs/integration.md`.** The "Rolling back to a specific image" section said `install.sh` writes `RELAY_PORT` into `$RELAY_DIR/.env`; the installer writes `PORT`, its value from `RELAY_PORT` (default 8222). Deploy lifecycle step 3 and the `force` row of `POST /api/apps/:name/deploy` now warn that uncommitted changes in the app checkout are lost when a forced deploy auto-rolls back (`git reset --hard`; `force` is not gated on the non-critical `git_clean` preflight), so they should be committed or removed first. Operations gains a "Backup and restore" subsection under "Runtime state and troubleshooting" (`$RELAY_DIR/.env`, the `.relay-history.json` deploy history, the greenfield Traefik `acme.json` kept at mode 600 to avoid re-issuing certificates into the CA's rate limits, restore before `docker compose up -d`). The non-root install section now covers git's standard "dubious ownership" refusal when the container's root user runs git in a checkout owned by the install user (the preflight then reports only `Failed to check git status: ...`), with the `git config --global --add safe.directory <path>` fix.

## [0.8.0] - 2026-11-01

### Added

- **Container log rotation and an image healthcheck.** Every compose file (the installer's relay and Traefik files, `docker-compose.yml`, `docker-compose.prod.example.yml`) sets `logging: json-file` with `max-size: 10m` and `max-file: 3`, and the `Dockerfile` declares a `HEALTHCHECK` on `GET /health` (30 s interval, 5 s timeout, 20 s start period, 3 retries), so it also covers `docker run`. The healthcheck makes a hang visible (`docker ps`, `docker inspect`, `compose up --wait`); Docker does not restart an unhealthy container. Upgrade note: the next installer re-run or `docker compose up -d` recreates the containers (Traefik and relay) with the new logging settings; hand-edited compose files are overwritten by a re-run as before. Traefik routes only to a healthy container: the healthcheck probes every 2 s during its start period (Docker 25 or later), so the HTTPS route comes back within seconds after a relay recreate; on older engines the first probe runs after 30 s, which keeps the HTTPS route dark for that long after each recreate.

### Security

- **Greenfield `install.sh` publishes the plain-HTTP relay port on `127.0.0.1` when a TLS route exists.** With `RELAY_DOMAIN` set together with `TRAEFIK_EMAIL` or `TRAEFIK_CA=self-signed`, the compose file now maps `127.0.0.1:${RELAY_PORT}:${RELAY_PORT}` instead of all host interfaces; Traefik still reaches the relay over `traefik-public`. An explicitly set, non-empty `RELAY_BIND` overrides the default (an empty value counts as unset). Without a TLS route the port stays on all interfaces (it is the only access path) unless `RELAY_BIND` is set. The installer's final summary now states the plain-HTTP binding. Upgrade note: on the next installer re-run of a greenfield install with a TLS route, `http://<host>:8222` stops answering from other hosts; use the HTTPS domain or set `RELAY_BIND=0.0.0.0`. deploy-panel servers configured with a plain-HTTP relay URL must switch to the HTTPS URL. The install summary prints the `https://` URL only when that TLS route exists; a greenfield install with `RELAY_DOMAIN` but without `TRAEFIK_EMAIL` or self-signed now prints the plain-HTTP URL it actually serves instead of an `https://` URL nothing answered (deploy-panel's install wizard stores that URL as the relay URL).
- **`install.sh` writes `$RELAY_DIR/.env` with mode 600.** The file holds the bearer `AUTH_TOKEN` and was created world-readable (mode 644 under umask 022). The file is now built as a mode 600 temp file in `$RELAY_DIR` (created under `umask 077`) and renamed over `.env`, so a re-run over an older 644 install also ends at 600, and `$RELAY_DIR` is set to mode 700. An existing `.env` the installer cannot read stops the run instead of silently replacing the token. On hosts with other local users, rotate the token after upgrading (see "Rotating the token" under [Runtime state and troubleshooting](docs/operations.md#runtime-state-and-troubleshooting)), because earlier installs left the old token readable.
- **`@hono/node-server` 2.1.5** (GHSA-rmxm-3fg6-px4f): the lockfile resolves 2.1.5 (was 2.0.12), which fixes `serveStatic` decoding the request path a second time and so letting a request bypass middleware on static paths (affected: `>= 1.19.10, < 2.1.3`). Lockfile only, a direct dependency whose range is unchanged.

### Fixed

- **An automatic rollback now health-checks the stack it restored.** After `git reset --hard`, the two `APPS_DIR` checks, `compose build` and `compose up -d`, the relay used to stop, so a rollback that came up broken looked like a restored site. It now runs the deploy's health check (same retries, last-probe detail and container-log tail) against the pre-deploy `.relay.yml` (`health`, `health_port`, `compose_file`) and records the step `rollback: health check` (also in `command` mode and on the SSE `step` stream). Status `success` means the old version answers; status `failure` with an `output` starting `ROLLBACK UNHEALTHY` and the words "the site may be down" means it does not. A blocked rollback or a failed rollback build or restart runs no health check; an empty `health` (the schema rejects it) yields a `skipped` step. The deploy result stays `success: false` in every case and no step field changed. Upgrade note: a failed deploy with `rollback: true` now takes about 20 s of retry delay (the four 5 s waits between 5 attempts) plus the probe time (one `docker compose exec` per running service and candidate port per attempt, up to 6 ports when `health_port` is unset, each bounded only by the default exec timeout) while the restored stack is probed, and clients that render the step list show one more step.
- **`stream=true` deploys take the shared operation lock before their awaits.** The streaming deploy route checked for an active relay self-update and then awaited config resolution before `deploy()` took the lock, so a self-update starting inside that window opened the SSE stream at 200 and surfaced the conflict only later as an SSE `error` event. The route now acquires the shared lock synchronously in the same tick as the check (`acquireOperationLock` runs the check itself) and releases it on every exit: config-error 404/409, stream end, and deploy failure; a client cancel does not release it early, because the deploy keeps running to completion and the stream's `finally` releases the lock once it settles. While a stream deploy runs, `POST /api/self-update` answers `409 { kind: "relay_busy" }` instead of racing in; on that refused request the `activeOperation.target` is the app name (the route takes the lock with the app name, the deploy engine with the app directory). Shared acquires stack, so deploys of different apps still do not block each other.
- **`docker-compose.prod.example.yml` matches the installer.** It joined an external network named `traefik`, while the installer and Traefik use `traefik-public`, and it mounted the placeholder `/path/to/apps` that silently created a wrong host directory when left unedited. It now joins `traefik-public` and mounts `${APPS_HOST_DIR}`, which compose requires with a pointer to `docs/operations.md`. Set `APPS_HOST_DIR` before `docker compose up`.
- **Re-running `install.sh` no longer drops operator additions from `$RELAY_DIR/.env`.** Every line other than `AUTH_TOKEN`, `APPS_DIR` and `PORT` (custom keys, comments, blank lines) is carried over in order. The installer's own values win in every form compose accepts (`export KEY=`, `KEY = value`, indented): such lines are dropped and the managed keys are written after the carried-over lines. A re-run takes the last `AUTH_TOKEN` line of the old file.
- **`runExec` surfaces spawn errors in `stderr`.** When the child process cannot start (missing binary or cwd, non-executable file: `ENOENT`, `EACCES`), `execFile` reports it only on the error object, so deploy steps failed with empty output. The error message (for example `spawn docker ENOENT`) is now appended to the returned `stderr`; the exit code stays 1, stdout is unchanged, and the numeric-exit, timeout and max-buffer outcomes keep their previous output.
- **`install.sh` summary banner shows the token the way compose reads it.** A re-run with `AUTH_TOKEN="tok" # note` printed the raw value including quotes and comment, a token the container does not see. The two banner lines ("Token" and the deploy-panel "Relay Token") now go through the new `agent_relay_display_token`, which strips an unquoted trailing comment (a literal space then `#`; a `#` after a tab or without a space is part of the value) and one matching pair of surrounding quotes (backslash, `"` and `$` escapes are unescaped inside double quotes, single quotes are literal). This is display only: `agent_relay_resolve_token` still returns the raw value and `agent_relay_write_env` writes the `AUTH_TOKEN` line back byte for byte, so a re-run never changes what compose reads.

### Documentation

- Four stale docs statements corrected against the code: `CONTRIBUTING.md` now says `GET /api/system` runs only `free` and `df` through `execSync` (CPU comes from `readCpuUsage()` in `src/services/cpu.ts`); `install.sh`'s header comment and `docs/operations.md` now say `RELAY_DOMAIN` is required only in `existing-traefik` (greenfield without it serves plain HTTP) and `TRAEFIK_EMAIL` is recommended, not required (the installer warns and continues, Traefik runs without an ACME resolver); `README.md` now lists Node 24+ next to 20.19+ and 22.13+.

## [0.7.0] - 2026-10-25

### Added

- **Authenticated `POST /api/self-update` and `GET /api/self-update` for credential-free relay updates**. `POST /api/self-update` (behind the existing `Bearer <AUTH_TOKEN>` middleware) holds an in-memory operation lock exclusively: it returns `409` while a deploy, rollback, or self-update runs, and deploys and rollbacks (`POST /api/apps/:name/deploy`, `POST /api/apps/:name/rollback`, and MCP `relay_deploy`/`relay_rollback`, which return an error result) are refused while a self-update runs; deploys and rollbacks of different apps still run side by side. It inspects the relay container's `com.docker.compose.*` labels (`project`, `working_dir`, `config_files`, and optional `service` defaulting to `"relay"`), reads the compose file on the host through the Docker daemon (short-lived `--network none` container, compose directory bind-mounted read-only), verifies that it defines an image-based relay service whose `image:` is exactly the requested target image (`422` when labels are missing/invalid, the file cannot be read, the relay was started with an env file other than `<working_dir>/.env`, `build:` is set, or the pinned image differs), validates the optional `tag` (`"latest"` default or `"main-<7..40 lowercase hex>"`, `400` otherwise), pulls `ghcr.io/lannguyensi/agent-relay:<tag>`, inspects the pulled image's digest and `org.opencontainers.image.revision` label, persists `.relay-self-update.json` in `APPS_DIR`, returns `202 Accepted` with `{ status: "accepted", tag, targetImage, digest, previousRevision, targetRevision, recovery }`, and spawns a detached helper container (`--entrypoint docker`, `/var/run/docker.sock` and `<workingDir>:<workingDir>:ro`, via `runExec` argv array only) to run `docker compose -p <project> -f <file> up -d <service>`. The helper container is labelled and kept after exit; startup and `GET /api/self-update` reconcile `.relay-self-update.json` to `succeeded` once the running `RELAY_REVISION` matches `targetRevision`, to `failed` with the helper's exit code and log tail (or the revision mismatch) otherwise, to `unverified` when the target revision is unknown, and to `failed` after 10 minutes without a helper outcome (a still-running helper keeps it `in_progress`). Finished helpers are removed at the start of the next self-update. The record is written atomically (unique temp file plus rename).
- **`GET /health` and `GET /api/health` report the running image revision** (task 2d0669bb). Both endpoints add `revision` alongside `status` and `version` (additive, backwards compatible). `.github/workflows/publish.yml` passes `RELAY_REVISION=${{ github.sha }}` as a Docker build argument and `Dockerfile` sets `ARG RELAY_REVISION=""` and `ENV RELAY_REVISION=$RELAY_REVISION` in the runtime stage, so published GHCR images report the exact commit SHA they were built from without an SSH check. Local or development runs where `RELAY_REVISION` is unset, empty, or whitespace-only report `revision: "unknown"`.

### Changed

- `npm run dev` loads `.env` when one exists (`tsx watch --env-file-if-exists=.env`); `.env.example` notes that `APPS_DIR=/apps` is the container path. `engines.node` is narrowed to `^20.19.0 || ^22.13.0 || >=24`, matching the dev toolchain.
- Comment and header fixes: `relay.example.yml` lists every auto-rollback trigger, `install.sh` documents `RELAY_FORCE_RECREATE` and the `/apps` symlink prerequisite, `src/services/env.ts` lists everything a `.env` round-trip drops, and internal ids were removed from `src/deploy/engine.ts` comments.
- **Documentation-only pushes to `main` no longer publish a new image** (task 7c011beb). The Publish workflow's push trigger ignores `docs/**`, root-level `*.md` and `LICENSE`, so `:latest` and `:main-<sha>` move only for pushes that change something else (the image inputs are `Dockerfile`, the package files, `tsconfig.json` and `src/`). Tag releases and manual runs are unchanged. A static test pins the filter.

### Fixed

- **`POST /api/self-update` failed with "Failed to pull ...: exit code 1" on real installs.** The `docker pull`, `docker image inspect`, helper cleanup and helper `docker run` calls ran with the compose working directory as their cwd. That is a host path which does not exist inside the relay container, so `execFile` failed with `ENOENT` before docker started. All self-update docker calls now run from `APPS_DIR`; the compose directory is still passed to docker as the bind-mount source.
- **`GET /api/system` reports a real CPU percentage in the Alpine image** (task 8a987aee). `cpu.usage` is now computed from two reads of `/proc/stat` about 200 ms apart instead of parsing `top`, whose BusyBox build in the runtime image prints no `Cpu(s)` line, so the grep matched top's own process rows and the value was a process id, not a CPU percentage. It still falls back to `0` when `/proc/stat` is unreadable.
- **An invalid `branch` in `POST /api/apps/:name/deploy` returns `400`** (task 8a987aee). The body is validated before anything is deployed or a stream opens, so the regular path no longer answers `500` and the `stream=true` path no longer sends an SSE `error` event after a `200`. The response is `{ "error": "Invalid branch name" }`. Behaviour change: clients that matched on the old `500` must accept `400`; a non-string `branch` is rejected the same way.
- `relay_deploy` and `relay_status` tool descriptions now match `docs/integration.md`: the branch default is the app's checked-out branch (falling back to `main`), and status reports the configured health path rather than a live health check.

### Security

- **zod 3 -> 4 migration** (GHSA-mrhx-c7xc-m3w5): `zod` moves from `^3.24.4` to `^4.6.7`; the advisory affects zod `< 4.6.6` and is fixed only in the v4 core, so the `zod/v3` compat subpath was not used. `src/config/env.ts`, `src/config/relay.ts` and `src/mcp/server.ts` use the v4 API (`src/mcp/server.ts` needed no source change); custom error texts, defaults and coercion are unchanged and pinned by tests. Visible differences: zod's default (non-custom) messages changed wording (for example `Required` is now `Invalid input: expected string, received undefined`) in `.relay.yml` errors, the startup environment check and MCP input-validation results; non-finite numbers (`PORT=Infinity`, `health_port: .inf`, `step_timeout_seconds: .inf`) are now rejected; and the MCP `tools/list` input schemas no longer carry `additionalProperties: false` (unknown argument keys are still stripped, as before).

## [0.6.0] - 2026-10-10

**Minor release: caller-supplied deploy id recorded in deploy history, per-app upstream info, tini as the container init, the server/app factory split and an MCP SDK security bump.**

### Security

- **`@modelcontextprotocol/sdk` 1.32.1** (GHSA-6qxp-vccf-f47h, task aff72e2b): the lockfile resolves 1.32.1 and the dependency range is now `^1.32.1`, so consumers cannot resolve an affected version. Since 1.30.1 the SDK's HTTP server transports apply a 4 MiB default request-body limit and a 100-message batch cap.
- **proxy-addr and source-map-js lockfile bumps** (CVE sweep 2026-10-06, PR #98): proxy-addr 2.0.7 -> 2.0.8 closes GHSA-jqcg-44mw-7w3h (runtime transitive); source-map-js 1.2.1 -> 1.2.2 closes GHSA-68fv-2mgg-jv7q (dev only).

### Changed

- The HTTP app and server are built by `createApp()` / `createRelayServer()` in `src/server.ts`; `src/index.ts` only binds the port. No behaviour change. New tests serve that server on an ephemeral loopback port and cover `/health`, the `/api` and `/mcp` auth paths and SSE deploy streaming through the `@hono/node-server` adapter (task 0d998791).

### Fixed

- **The relay container no longer accumulates defunct `[git]` processes** (task 3713d624). Root cause: `node dist/index.js` ran as PID 1 with no init. Git's own detached auto-maintenance (`git maintenance run --auto --detach` after commit, push, fetch, pull) is the main source of the orphans, next to steps killed by their timeout. They are reparented to PID 1, and Node only reaps children it spawned itself, so they stayed defunct until the container restarted. The image now installs `tini` and runs it as the entrypoint (`-s`, subreaper), and `docker-compose.yml`, `docker-compose.prod.example.yml` and every compose variant `install.sh` generates set `init: true`. A 20-cycle container soak left 60 defunct processes before and 0 after; static tests pin the Dockerfile and compose settings. Upgrade: source-built compose files need `docker compose up -d --build`; installs created by `install.sh` need `docker compose pull && docker compose up -d` once the image is republished. Verify with `docker exec agent-relay ps -o pid,ppid,stat,comm`. Behaviour change: stop and recreate now end the relay immediately (SIGTERM reaches node, exit 143, no graceful drain); before, SIGTERM was ignored and Docker sent SIGKILL after about 10 s. See `docs/operations.md`.
- **The tini entrypoint test also catches lowercase overrides** (task f6d86b1f). `src/deploy/container-init.test.ts` now reads `ENTRYPOINT`, `CMD`, `RUN` and `FROM` in any letter case (Docker treats instruction keywords case-insensitively) and compares the last runtime-stage `ENTRYPOINT` and `CMD` after normalising the keyword, so an appended `entrypoint ["node", "dist/index.js"]` fails the test. CI gains a `bats` job that runs `test/*.bats` (the `install.sh` tests) with bats-core 1.11.1.

### Added

- **Per-app `upstream` info on `GET /api/apps` and `GET /api/apps/:name`** (task 1aa41129). Each app reports `{ branch, deployedCommit, remoteHead, checkedAt, state, reason? }`, where `state` is `current`, `behind` (the deployed commit differs from the remote branch head) or `unknown` (remote unreachable, timed out, branch missing on the remote, detached HEAD; never `current` on doubt), so deploy-panel can flag stale apps without a manual SHA comparison. Read-only: only `git rev-parse` and `git ls-remote origin refs/heads/<branch>` run, never fetch or pull. The branch is the one a deploy pulls (the checkout's current branch). `ls-remote` has a 5 s timeout, at most 4 run at once, results (failures too) are cached in memory for 60 s, the app list waits at most 6 s and the single-app detail (also MCP `relay_status` with an app) at most 3 s before reporting `unknown` (check pending) for a slow remote or a full lookup queue. A result can lag the remote by up to the 60 s TTL in either direction. The field is additive; see `docs/integration.md`.
- `POST /api/apps/:name/deploy` (plain and `?stream=true`) and `POST /api/apps/:name/rollback` accept an optional caller-supplied deploy id via the `X-Deploy-Id` header or the `deployId` body field (1-128 chars of `[A-Za-z0-9._:-]`; header and body must match if both are sent). It is stored in the history entry and returned in `GET /api/deploys` and `recentDeploys`, so a client such as deploy-panel can tie an entry to its own deploy unambiguously. An invalid or mismatched id returns 400 before anything is deployed. Absent id: records are unchanged (no `deployId` field), and existing history files load as before. The MCP tools do not take an id.

## [0.5.0] - 2026-10-05

**Minor release: new APPS_DIR preflight checks, a per-step timeout, rollback gating and a rollback error phase, plus a symlink-containment hardening and CVE sweep.**

### Security

- **Lockfile and dependency bumps from the 2026-06 to 2026-09 CVE sweeps** (PRs #52, #55, #63, #65, #66, #67, #69, #71, #72, #82, #83, #88, #89). Closes the hono CORS advisory (wildcard origin with credentials), the js-yaml `!!omap` quadratic-CPU advisory, and advisories in protobufjs, vite, body-parser, type-is, fast-uri, qs, ip-address, brace-expansion, and nanoid (dev scope). `@hono/node-server` moves to 2.x (^2.0.5, closing GHSA-frvp-7c67-39w9) together with `@modelcontextprotocol/sdk` 1.30.0; the relay only uses `getRequestListener`, which is unchanged. `postcss` floor raised to ^8.5.18.
- **@grpc/grpc-js lockfile bump** (task 2342ef4f). @grpc/grpc-js 1.14.4 -> 1.14.5 (transitive via dockerode) closes GHSA-m9gg-hp2v-232j (high) and GHSA-f596-whhp-79r4 (low). Lockfile-only change, no `overrides` entry needed.
- **js-yaml, hono, vitest/@vitest/mocker lockfile bumps** (CVE sweep 2026-09-11). js-yaml 4.3.1 -> 4.3.2 closes GHSA-2883-xcg3-v3hh (HIGH). hono 4.13.0 -> 4.13.7 closes GHSA-gqvv-2mrq-wpjv, GHSA-g6gw-c38x-mqfc, GHSA-crvj-82cr-hjcx (moderate). vitest/@vitest/mocker/@vitest/coverage-v8 4.1.9 -> 4.1.11 closes GHSA-82fw-gwwq-j7x9 (moderate, dev dependency).

### Added

- **Two critical preflight checks enforce the APPS_DIR host/container contract** (PR #61). `apps_root_mount_congruence` (pre-pull) round-trips a random marker through a throwaway read-only `docker run` bind mount of `APPS_DIR`, proving the Docker daemon's host-side view and the relay's in-container view are the same directory, and fails closed with a host-symlink fix hint. `compose_bind_mount_sources_exist` (post-pull) parses the app compose file and fails when a bind-mount source under `APPS_DIR` is missing; named volumes, out-of-tree absolute paths and unresolved `${VAR}` sources are skipped with a note. Both close the incident class where a mismatched host `/apps` silently mounted empty directories over app config. `install.sh` now creates or verifies the host `/apps -> $APPS_DIR` symlink when `APPS_DIR` is not `/apps`, and fails with exact fix commands otherwise.
- **Rollback error bodies carry a `phase`** (task 994f6c81). `POST /api/apps/:name/rollback` error responses (400, and the 404 for a `.relay.yml` error) gain an additive `phase: "before_reset" | "after_reset"` field telling callers whether the rollback had reached `git reset --hard` (`after_reset`: a reset was attempted or succeeded, including one that failed part-way) or failed before touching the working tree (`before_reset`: unknown app, or a ref that fails `git rev-parse --verify`). Status codes and every other field are unchanged; a ref that fails the verify now reports `Rollback failed: unknown commit '<ref>': <git stderr>`.
- **Configurable per-step exec timeout, an explicit 16 MiB per-stream `maxBuffer`, and a stored-output cap** (task 6dfb5708). `.relay.yml` gains an optional `step_timeout_seconds` (1-7200) that overrides the deploy engine's per-step timeout for `pre_update`, `git pull`, `compose build`/`up`, `post_update`, `command`, and rollback `compose build`/`up`; the default timeout is unchanged (300 s) when the field is absent. Separately, `runExec`'s stdout/stderr buffer cap is now explicit at 16 MiB per stream instead of relying on Node's own 1 MB default, after a deploy build hit the 300 s cap without enough diagnostic signal in the truncated output. A step killed by either limit now appends a `[relay] ...` line to its output naming the reason (timeout or buffer overrun) instead of leaving a bare non-zero exit for the operator to interpret. A step's stored output (what the deploy API's JSON response, the SSE stream, and the MCP `relay_deploy` result all carry) is separately capped at 200,000 characters, keeping the last 200,000 with a truncation notice, since the per-stream buffer cap alone does not bound the combined stdout+stderr text kept on a `DeployStep`.

### Fixed

- **Rollbacks are gated on the critical preflight checks** (PR #73). Both rollback paths (auto-rollback after a failed deploy and the standalone rollback endpoint and MCP tool) now run `apps_root_mount_congruence` and `compose_bind_mount_sources_exist` before `compose build`/`up`; non-critical checks are reported but do not block, since a rollback never runs `git pull`. A blocked rollback returns a structured `blocked: true` result with the `preflight` report over HTTP and MCP, and the auto-rollback step message is prefixed `ROLLBACK BLOCKED`.
- **Health-check failures carry diagnostics, and rollback steps stream live** (PR #75). A failed health check now appends the last probe's HTTP status or error and a capped `docker compose logs --tail` excerpt to the step output. Rollback steps are emitted through the SSE `onStep` stream as they happen instead of only in the final result, so a dropped connection no longer hides that a rollback ran.
- **`safeAppDir` containment closes symlink escapes** (PRs #64, #68, #70). Both sides of the `APPS_DIR` check are normalized the same way (a symlinked `APPS_DIR` parent such as macOS `/var` no longer false-positives as an escape); a dangling top-level symlink that points outside `APPS_DIR` is rejected; symlink targets are resolved top-down so chained dangling symlinks and lexical `..` collapse over an out-pointing symlink no longer pass the check.
- **`compose_bind_mount_sources_exist` resolves `APPS_DIR` via realpath** (PR #76). With `APPS_DIR` behind a symlink, every relative bind source was skipped as an escape and the critical check reported passed with zero sources checked.
- **Streaming deploy returns 404 for an unknown app or invalid `.relay.yml`** (PR #58). `POST /api/apps/:name/deploy?stream=true` now resolves the config before opening the SSE stream, so a `RelayConfigError` is a real 404 like the non-streaming path instead of an SSE error event over HTTP 200. A `RelayConfigError` raised after the stream has opened stays an in-stream error event.
- **Runtime image ships the docker buildx plugin** (`docker-cli-buildx`, about 90 MB of image size). Compose v5 in the `node:22-alpine` image found no buildx plugin, printed "Docker Compose requires buildx plugin to be installed" and fell back to the legacy builder, which cannot reuse the BuildKit layer cache. App builds that completed in under a minute with cache rebuilt from scratch and hit the 300 s `runExec` step timeout, failing the deploy before `git pull`. CI now asserts the plugin is present in the built image. Existing relays must be recreated from the republished `:latest` image to pick this up (PR #77).

### Changed

- The unused `src/deploy/health.ts` module (and its test) is removed and the README and OKF docs now describe the in-container health check the deploy engine actually runs (PR #71). No behavior change.
- CI: `release.yml` and `publish.yml` now pass step values into `run:` scripts through `env:` and shell variables instead of interpolating `${{ }}` expressions into the script text. No behavior change for normal tags and versions.

## [0.4.0] - 2026-06-16

**Minor release: two installer features plus a HIGH-severity security and hardening sweep.** New: a non-root install path and a `TRAEFIK_CA` override for alternative TLS providers. Security: @grpc/grpc-js 1.14.4 closes CVE-2026-48068/48069 (HIGH), esbuild 0.28.1 closes GHSA-gv7w-rqvm-qjhr (HIGH), plus symlink and prefix-escape hardening in the deploy engine.

### Security

- **HIGH: @grpc/grpc-js upgraded to 1.14.4, esbuild to 0.28.1** (PR #46). Closes CVE-2026-48068 and CVE-2026-48069 in grpc-js (HIGH) and GHSA-gv7w-rqvm-qjhr in esbuild (HIGH).
- **Realpath-based symlink containment for `compose_file`** (PR #44). The previous approach resolved the path lexically and checked for `..` segments but did not follow symlinks. The check now calls `fs.realpath()` and verifies the resolved path stays inside the expected directory, closing a defense-in-depth gap noted in the v0.1.1 release notes.
- **`safeAppDir` prefix check hardened against sibling-prefix escape** (PR #43). A `startsWith(appDir)` check without a trailing separator would accept `apps-evil` as a sub-path of `apps`. The separator is now appended before comparing.

### Fixed

- **Blocked deploy response now wrapped under `result`** (PR #45). `DeployBlockedResult` was previously returned at the top level while all other response types nest their payload under `result`, causing shape-based callers to misidentify blocked responses.
- **SC2317 shellcheck warning silenced on the `install.sh` source-only guard** (PR #49). The warning was a false positive triggered by the guard pattern that prevents double-sourcing.

### Changed

- **`execFile`-style argument arrays replace shell-interpolated command strings for docker and git calls in the deploy engine** (PR #47). Passing discrete argument arrays to `execFile` removes a class of shell-injection surface from the deploy path.

### Added

- **Non-root install path via `HOME`-based `RELAY_DIR` and `APPS_DIR`** (PR #48). `install.sh` now supports installing without `sudo` by defaulting directories under the invoking user's home when root is not available or not wanted.
- **`TRAEFIK_CA` env var for alternative TLS providers** (PR #50). Operators using staging, pebble, or self-signed CAs can override the default Let's Encrypt CA URL without patching `install.sh`.

## [0.3.0] - 2026-06-09

Security release closing the 2026-05-30 audit findings and a multi-CVE dependency sweep, plus a deploy-preflight phase split. The headline security fix is a HIGH command injection in the deploy path. The relay is deployed as a GHCR container; this tag publishes the image and a GitHub Release.

### Added

- **Deploy preflight runs in two phases, `pre-pull` and `post-pull`** (commit 76858d5). Moving preflight entirely post-pull (PR #21) had turned `git_clean` and `git_remote_reachable` into tautologies in the default flow (a successful `git pull` already proves both) and meant a dirty working tree could no longer block a deploy before `git pull` clobbered the operator's WIP. `runPreflightChecks` gains a `phase: "pre-pull" | "post-pull" | "all"` argument; the default deploy flow now runs `git_clean` + `git_remote_reachable` before `git pull` (blocking a dirty-tree deploy before any working-tree mutation) and the remaining checks after reloading `.relay.yml`, before the compose build.

### Security

- **HIGH: command injection in the deploy branch parameter** (PR #39). The `branch` parameter from HTTP and MCP deploy callers flowed unvalidated into a shell-interpolated `git pull origin '<branch>'`, so a crafted value could break out of the single-quote wrapping and execute arbitrary commands on the host. A new `BRANCH_NAME` regex and exported `validateBranch()` helper (mirroring the existing `validateCommitRef` / `validateServiceName` guards) now validate the branch at both deploy entrypoints (`deployApp` and `deployAppStreaming`) before it reaches `deploy()`.
- **MEDIUM: constant-time bearer-token comparison** (PR #41, finding #16). Both auth sites (HTTP API and MCP) now compare the bearer token with a shared `node:crypto` `timingSafeEqual` helper, fulfilling the constant-time guarantee documented in `docs/security.md`.
- **protobufjs pinned to `^7.5.8` via `overrides`** to patch 8 transitive CVEs (PR #37).
- **CVE sweep** (lockfile resolutions and `overrides`, not direct-range bumps): `fast-uri`, `ip-address`, and `express-rate-limit` advanced and `hono` resolved to `4.12.23` in the lockfile for 4 MEDIUM CVEs (PRs #36 and #40; hono's direct range stays `^4.7.9`), `qs` resolved to `6.15.2` (CVE-2026-8723, PR #38), and `postcss` + `uuid` pinned via `overrides` to clear GHSA advisories (PR #32).

### Fixed

- **The relay reports its version from `package.json` at runtime** (PR #34), instead of a hardcoded string that could drift.

### Documentation

- **Open source surface added** (Code of Conduct, contributing, security policy, templates; PR #35) and the README restructured into `docs/` with a 60-second hook (PR #33).

## [0.2.0] - 2026-04-24

**Headline: adaptive installer + GHCR publishing.** This release makes
`install.sh` adapt to whatever the VPS already runs instead of
assuming a greenfield host, ships the Docker image to GHCR on every
merge so fresh installs can actually `docker pull`, and adds three
hardening steps catching broken installs before they hit production.

### Added

- `install.sh` v0.3.0 (partial) — second-wave hardening, three of the five sub-features land here. Non-root install and alternative TLS providers are tracked as separate follow-up tasks.
  - **Post-install health probe.** After `docker compose up -d` the installer now polls the relay's `/health` endpoint via `docker exec` (so all three modes work, including `existing-traefik` where the port isn't published on the host). 15-second ceiling. On timeout prints `docker ps` + last 20 log lines + exits non-zero so deploy-panel's wizard surfaces broken installs cleanly instead of reporting success for a crashed container.
  - **Firewall preflight warning.** Detects an active UFW on the host and compares the allowed ports against what the resolved install mode needs (80/443 for greenfield / existing-traefik; `RELAY_PORT` for port-only with a non-loopback bind). If any are missing, prints a targeted `sudo ufw allow …` command. Never auto-runs — firewall mutation without explicit consent is too aggressive for a one-shot installer. firewalld / iptables detection is deliberately out of scope for this pass.
  - **`RELAY_FORCE_RECREATE=1`.** Opt-in cleanup for a broken previous install. When set, removes any pre-existing `agent-relay` container before compose up, so a half-dead container from a prior failed install can't block the new one on port conflict. Without the flag, if the installer sees an unhealthy `agent-relay` container it suggests setting `RELAY_FORCE_RECREATE=1` so the operator can recover without SSHing in to clean up by hand.

- `.github/workflows/publish.yml` — builds and pushes `ghcr.io/lannguyensi/agent-relay` on every merge to `main` (tags `:latest` + `:main-<sha>`) and on `v*` tag pushes (tags `:<version>`, `:<major.minor>`, `:latest`). Closes the gap that made `install.sh` fail with "denied" on every fresh VPS — the image had been referenced from day one but never actually published. Single-arch `linux/amd64` for now; arm64 is a follow-up.
  - **One-time operator action required after the first workflow run:** flip the package visibility from Private (GitHub default) to Public at `https://github.com/users/LanNguyenSi/packages/container/agent-relay/settings`. Without this, `install.sh` still errors with "denied" even though the image exists. Only needed once — subsequent pushes keep the existing visibility.
- `install.sh` — the docker-pull step is now loud instead of silently swallowing stderr. A failed pull surfaces an actionable error that names the likely cause (visibility not set to Public) and links to the settings page, instead of the misleading "will build locally if available" warning (the generated compose file has no `build:` field).
- `install.sh` v0.2.0 — adaptive install modes. New `RELAY_MODE` env var with four values:
  - `auto` (default) detects what's on :80 and picks one of the concrete modes.
  - `greenfield` — prior behaviour (creates Traefik + `traefik-public` + LE).
  - `existing-traefik` — joins an existing Traefik via `TRAEFIK_NETWORK` (default `traefik-public`) and `TRAEFIK_CERTRESOLVER` (default `letsencrypt`); does not create Traefik or networks.
  - `port-only` — no Traefik, no TLS; relay binds `RELAY_BIND:RELAY_PORT` directly (default `127.0.0.1`).
  - When auto-detection finds a non-Traefik listener on :80 **and** `RELAY_DOMAIN` is set, the installer refuses with an actionable banner (free the port, pick `port-only`, or pick `existing-traefik` with overrides) rather than silently producing a broken install. Motivation was a wizard install against a VPS where `memory-weaver-nginx` owned :80 — the old greenfield-only install died on `Bind for 0.0.0.0:80 failed`.
- Connection-info block now prints a `Mode:` line above `URL:` / `Token:` so operators see which path was taken. `URL:` / `Token:` label shapes are unchanged so deploy-panel's `parseInstallOutput` keeps working across all modes.
- `SKIP_TRAEFIK=1` is aliased to `RELAY_MODE=port-only` as a back-compat shim for anyone scripting against the old env surface.

## [0.1.1] - 2026-04-24

### Changed

- **Pre-flight now runs AFTER `git pull` + `.relay.yml` reload.** Default-flow deploys previously invoked pre-flight in `services/apps.ts` before the engine had a chance to pull. That meant a commit that *fixed* a broken `.relay.yml` (wrong `compose_file`, missing `command:` field, etc.) would keep failing on every first-deploy-after-merge because pre-flight saw the stale pre-pull copy — operators had to SSH in and run `git pull` by hand before the fix applied. Pre-flight is now a step inside `defaultFlowDeploy` that runs against the post-pull config, with a corresponding `preflight` entry in the SSE step stream. Command-mode deploys keep pre-flight pre-command (the command is opaque). Failure returns a new `DeployBlockedResult` shape; the API contract (`{ success: false, blocked: true, preflight }`) is preserved.
- **`compose_file` containment moved from lexical `..`-ban to filesystem-aware check.** The lexical ban blocked legitimate sibling-app patterns like `compose_file: ../project-forge/docker-compose.yml` (used by agent-planforge to route its panel deploy through project-forge's compose stack). `assertComposeFileContained` now resolves the value against `appDir` at load time and verifies the result stays under `resolve(appDir, "..")` — accepts sibling apps while still rejecting `../../etc/passwd` and embedded traversals. `startsWith(appsDir + sep)` guard prevents a sibling-name-prefix false positive (`apps` vs `appsteak`). Regex + absolute-path bans remain at parse time.
- `customCommandDeploy` re-reads `.relay.yml` after the command step so post-command config changes apply on the same run, matching the default-flow behaviour.

### Added

- `DeployOptions.force` (boolean). Propagates the HTTP API's existing `?force=true` query-param into pre-flight so non-critical checks can be skipped — identical semantics to what `services/apps.ts` did before the move.
- `compose_file` zod schema gains a shell-char regex + absolute-path rejection at parse time.

### Fixed

- vitest `include` now restricts to `src/` so compiled tests under `dist/` aren't picked up after `npm run build`, avoiding a double-run under CI.

### Notes

- `checkGitClean` and `checkGitRemoteReachable` become tautologies in default-flow pre-flight (a successful pull proves both). They stay meaningful for command-mode deploys and for the standalone `GET /api/apps/:name/preflight` endpoint. A clean pre-/post-pull split is filed as a follow-up.
- Symlink containment in `compose_file` uses lexical `path.resolve`, not `realpath`. Matches the threat model (push access to `.relay.yml` already grants RCE via `command:`/`pre_update`/`post_update`), but filed as defense-in-depth follow-up (`9421be77`).

## [0.1.0] - 2026-04-18

**Headline: First tagged release of agent-relay — the VPS-side daemon
that turns a Docker-Compose host into a remotely-driveable deploy
target. Ships an MCP surface for AI agents (`Claude Code` and friends)
and an authenticated HTTP API for `deploy-panel`. Same daemon process
powers both protocols.**

This is the line in the sand: from v0.1.0 onward, `.relay.yml` schema,
config keys, env-var contract, MCP tool names, and HTTP routes follow
SemVer. Operators upgrading existing installs should re-pin and re-run
their deploy smoke test against the published image.

### Added

#### Deploy engine

- `src/deploy/engine.ts` — full deploy flow with step tracking:
  pre-flight → `git pull` → `docker compose build` → `docker compose
  up -d` → health check → optional auto-rollback to previous commit
  on health failure.
- Custom-command mode: `command:` in `.relay.yml` overrides the
  default git+compose flow when an app needs its own deploy script.
- `pre_update` / `post_update` hooks for migrations and similar
  side-effects bracketing the compose step.
- SSE streaming endpoint for live step events so deploy-panel can
  show real-time progress.

#### Pre-flight checks

- `src/deploy/preflight.ts` — six pre-deploy validation checks run
  before any container is touched: compose file exists, container
  state, Traefik labels, health endpoint defined, git working tree
  clean, and git remote reachable (non-critical).

#### Health check + rollback

- `src/deploy/health.ts` — HTTP health endpoint with exponential
  backoff retries.
- Health check via `docker compose exec` against the configured
  `health_port` so containers behind Traefik are reachable.
- Auto-rollback to the previous commit when health fails, controlled
  by `rollback:` in `.relay.yml` (default `true`).

#### MCP server

- `src/mcp/server.ts` — Model Context Protocol surface for AI
  agents. Five tools: `relay_deploy`, `relay_status`,
  `relay_rollback`, `relay_logs`, `relay_preflight`. Served over
  HTTP via `StreamableHTTPServerTransport` (no stdio transport in
  v0.1.0).

#### HTTP API

- `src/api/routes.ts` — REST API consumed by `deploy-panel`.
  Bearer-token auth via `AUTH_TOKEN`. Public `GET /health` for
  external uptime monitors; authenticated `GET /api/*` for everything
  else.
- `GET /api/system` — host CPU / RAM / disk metrics.
- `GET /api/apps/:name/env` (read) and `PUT /api/apps/:name/env`
  (write) — manage app `.env` via the relay (gated by auth).
- Deploy history persisted to a JSON file (last 100 entries) and
  exposed via the API.

#### Config

- `src/config/relay.ts` — Zod-validated `.relay.yml` schema:
  `name`, `health`, `compose_file`, `command`, `pre_update`,
  `post_update`, `health_port`, `rollback`.
- `src/config/env.ts` — env-var validation. Standardized
  `APPS_DIR` default to `/apps`.

#### Container + ops

- Multi-stage `Dockerfile` with `git`, `docker` CLI, and
  `openssh-client` in the runtime image so SSH-based git pulls work
  out of the box.
- `docker-compose.prod.example.yml` — canonical prod compose template
  with Traefik labels and the bind-mount layout the relay expects.
  Operators copy it to `docker-compose.prod.yml` and customize.
- `install.sh` — VPS bootstrap installer.
- Symlink-aware app discovery so apps mounted from non-standard
  locations are still picked up.

#### Repo + release engineering

- `.github/workflows/ci.yml` — typecheck, vitest, build, Docker
  build. Now reusable via `workflow_call` for the release workflow.
- `.github/workflows/release.yml` — tag-driven (`v*`) GitHub Release
  flow that calls CI as a reusable workflow and publishes the
  matching CHANGELOG section as the release body.
- `Makefile`, `README.md` with full API + MCP tool + config + installer
  reference, MIT license.
- `CHANGELOG.md`, this file.

### Changed

- `docker-compose.prod.yml` renamed to
  `docker-compose.prod.example.yml` to make it explicit that it is a
  template, not the runtime file. **Production installs must use a
  `docker-compose.prod.yml` (copied from the example) — the plain
  `docker-compose.yml` renames the container and drops Traefik
  labels + the apps bind-mount.**
- `safeAppDir` is now correctly awaited inside `deployAppStreaming`.
- Health check no longer hits `localhost`; iterates services + ports
  via `docker compose exec` instead.
- Health check skipped in test environment.
- Health check ports expanded; new optional `health_port` field for
  apps where the Traefik-routed port differs from the in-container
  port.
- Git branch is auto-detected instead of always defaulting to `main`.
- `git_remote_reachable` downgraded to non-critical so a transient
  remote outage does not block a redeploy from a cached worktree.

### Fixed

- `protobufjs` and `hono` bumped to patch one critical and one
  moderate CVE.
- `@hono/node-server` patch bump from `npm audit fix`.

### Migration notes

- **Compose file**: existing installs that copied
  `docker-compose.prod.yml` from the repo into place must rename
  their copy or re-run `install.sh`. Always run prod compose
  commands with `-f docker-compose.prod.yml`. Plain
  `docker compose` against the unprefixed file silently produces a
  different container name and loses Traefik routing.
- **`APPS_DIR`**: default is now `/apps`. Set the env var explicitly
  if your install used a different layout pre-v0.1.0.
- **Auth**: `AUTH_TOKEN` is required in env. There is no anonymous
  `/api/*` route.
