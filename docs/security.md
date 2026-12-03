# Security

agent-relay runs as a long-lived daemon on a VPS, with access to the Docker socket and to every app under `APPS_DIR`. Two trust boundaries matter.

## API authentication

All `/api` endpoints require `Authorization: Bearer <AUTH_TOKEN>`. The exception is `GET /health`: a public, unauthenticated relay-health probe (status + version, no uptime), suitable for external uptime monitors and load balancer probes.

The installer writes the token file `$RELAY_DIR/.env` with mode `600` inside a `700` directory, so other local users cannot read the bearer token.

The auth model is intentionally minimal: one bearer token, constant-time compared. No rate limits, no TLS termination, no mTLS. TLS is the responsibility of whatever sits in front of the relay (Traefik in `greenfield` / `existing-traefik` modes; nginx or Caddy in `port-only`). See [docs/operations.md](operations.md) for install modes.

In `greenfield` mode, the compose file written by `install.sh` also publishes `RELAY_PORT` (default 8222) over plain HTTP, next to the Traefik route. Traefik routes to the relay only when `RELAY_DOMAIN` is set together with `TRAEFIK_EMAIL` or `TRAEFIK_CA=self-signed`. With that TLS route the plain port binds `127.0.0.1` by default, so other hosts must use the HTTPS domain. Without it (no domain, or a domain without email or self-signed) the plain port is the only way in and binds all host interfaces, so the relay is reachable over plain HTTP from the network. An explicitly set `RELAY_BIND` (non-empty) wins in both cases. Block the port with a firewall rule that also applies to Docker-published ports, or use `existing-traefik`, or `port-only` with the default loopback bind.

## `.relay.yml` shell-exec trust boundary

The `command`, `pre_update`, and `post_update` fields in `.relay.yml` execute as **arbitrary shell** on the deploy host, as the relay user, with access to the Docker socket. The implicit trust boundary is therefore **push access to the deployed branch**: anyone who can land a commit that edits `.relay.yml` can run anything the relay user can run.

`health` is a fourth executable input, through a different mechanism: the relay embeds the value without escaping in a `node -e` fetch snippet that runs inside each running app container through `docker compose exec`, so a crafted `health` value runs arbitrary JavaScript in that container. It sits behind the same trust boundary (push access to the deploy branch).

Treat the deploy branch like a deploy key:

- Restrict who can push to it.
- Require code review for `.relay.yml` changes.
- Don't deploy from forks or unreviewed branches.

`compose_file` is the one exception. It is never shell-interpolated: it is passed as a literal argument to `docker compose` via an `execFile` arg array, so the charset regex (`[A-Za-z0-9._/-]+`) is path hygiene, not a shell-escape guard. Path traversal is contained separately by resolving the path and rejecting anything that lands outside `APPS_DIR`; `..` segments are therefore allowed as long as they stay under `APPS_DIR` (the legitimate sibling-app case `../other-app/docker-compose.yml`), while deeper escapes like `../../etc/passwd` are rejected. Absolute paths are rejected outright, and so is a symlink that resolves outside `APPS_DIR`.

**A deploy and a rollback read `.relay.yml` from the commit, not from the working tree.** `POST /api/apps/:name/deploy` (both modes), `POST /api/apps/:name/rollback` and the MCP `relay_deploy` and `relay_rollback` tools resolve the checked-out commit with `git rev-parse` and read `.relay.yml` out of that commit object with `git cat-file` (an `execFile` argv array, never a shell). That happens before the pull for `pre_update` and `command`, again from the pulled commit (or from the commit checked out after a custom `command`) for `post_update`, `health`, `compose_file` and the timeouts, and from the target commit after a rollback's `git reset --hard`. The revision handed to git is always a full 40-character SHA that git itself printed, never a ref name and never a value from a request; anything else is refused before git starts. The object's size is asked first, and one over 256 KiB is refused without being read. A `.relay.yml` that is untracked, only staged, or edited without a commit is therefore never what a deploy runs: an untracked or staged-only one fails the deploy with a `RelayConfigError` (`.relay.yml is not committed ...`, the same HTTP 404 as any invalid config) before any hook runs, and an uncommitted edit is ignored in favour of the committed text. An app directory in which git finds no repository with at least one commit cannot be deployed. Git looks upward from the app directory, so an app directory without a `.git` of its own that lies inside another repository is read from that parent repository's commit; each app directory should be the root of its own checkout (see the `.git` point below). A committed symlink is not followed: its object holds only the link text, and only that text is parsed as config, never the link's target.

The read-only views (`GET /api/apps`, `GET /api/apps/:name`, `GET /api/apps/:name/logs`, `GET /api/apps/:name/preflight` and their MCP tools) still read `.relay.yml` from the working tree, so they describe the file on disk and can differ from what a deploy would use. There it must be a regular file with a single hard link. The relay opens it without blocking and without following symlinks, checks on the opened handle that it is a regular file and that its link count is one, refuses one over 256 KiB, and reads at most that many bytes plus one. A symlink, FIFO, device or directory at that path, a hard link to another file (a second name for a file elsewhere on the same filesystem, which a symlink check does not see), an oversize file and a missing file each end the read with a `RelayConfigError` whose message names no link target and no file content; a YAML syntax error names only the line and column, in `.relay.yml` (committed or on disk) and in the compose file alike, never the text around it. The compose file read by the `traefik_labels` and `compose_bind_mount_sources_exist` pre-flight checks gets the same treatment with a 1 MiB cap, except that a symlink is followed there (a link inside `APPS_DIR` is a legitimate layout, and its containment is checked separately) and hard links are not refused; a FIFO, device, directory or oversize file fails those checks.

An app must never mount its own checkout or its `.git` directory read-write into a container. Because the deploy config comes from the commit, a container that can write the working tree can no longer plant `pre_update`, `post_update`, `command` or `health` for the next deploy. Three things remain, and they are why the rule stands:

- **Whoever controls `.git` is on the pushing side.** A container that can write, replace or create the checkout's `.git` entry (the directory, or a gitfile that points at another repository) can create a commit and move `HEAD`, or point git at a repository of its own, which is what a push does, so it has the trust of the deploy branch (arbitrary shell as the relay user). That includes any writer of the checkout's top-level directory, which can rename `.git` and put another in its place, and any writer of an app directory that has no `.git` of its own because it lies inside a parent repository, which can create one there. Each app directory should therefore be the root of its own checkout, with a top-level directory and a `.git` that no container can write.
- **Committed hooks run in the working tree.** `pre_update`, `post_update` and `command` are taken from the commit, but each runs through `/bin/sh -c` with the app directory as its working directory. A hook that executes a file of the checkout (`make`, a script, `npm run`, a file git ignores that a tracked one includes) runs whatever a writer of the checkout put there, as the relay user. The `git_clean` pre-flight check does not close this: it runs before the pull only, it is not critical (a deploy with `force` proceeds past it), and it does not see ignored files.
- **Docker reads the working tree (accepted boundary).** `docker compose -f <compose_file> build` and `up` open the compose file and the build context themselves, from the working tree, after the relay's checks. The relay's containment check on `compose_file`, the pre-flight reads of the compose file and docker's own read are separate opens of the same path, so the file can be swapped between them, and the relay has no way to hand docker the bytes it checked. A writer of the working tree can therefore still change what the next deploy builds and starts, including a compose service that mounts host paths. The relay does not close this window: keeping the checkout out of every container is the boundary. The `git_clean` pre-flight check stops a deploy without `force` when `git status` shows a modified or untracked file (an ignored file is not shown), but it is one more separate read, not a guarantee.

Mount data directories separately, and read-only where the app only reads. The relay does not enforce the rule.

`POST /api/self-update` (`src/deploy/self-update.ts`) follows the same `runExec` (`execFile` argv array) discipline: the optional `tag` body field is restricted to `"latest"` or `"main-<7..40 lowercase hex>"`, compose labels (`project`, `working_dir`, `config_files`, `service`) are validated (absolute paths without `:` or `,`, project and service starting with a letter or digit) and resolved under `working_dir`, request body fields other than `tag` are ignored, and `docker inspect`, the read-only `--network none` compose-file read (`docker run ... --entrypoint cat`), `docker pull`, `docker image inspect`, `docker ps`/`docker rm -f` for earlier helper containers, and the detached helper `docker run` invocation all pass discrete argument arrays to `runExec` without invoking a shell.

`step_timeout_seconds` is read from the same post-pull committed `.relay.yml`, so a pushed commit can also raise its own deploy's per-step exec timeout up to the 7200 s ceiling (`build`/`up`/`post_update`). This sits inside the trust boundary above rather than outside it: raising your own timeout is a strictly smaller capability than the arbitrary shell already granted by `command`/`pre_update`/`post_update`.

## Why `.relay.yml` is re-read after `git pull`

`.relay.yml` is intentionally re-read **after** `git pull`, from the pulled commit, so config edits shipped in the same commit as the code they support take effect on the same deploy. This means a commit that *fixes* a broken `.relay.yml` lets the deploy through (post-pull pre-flight sees the fixed config), instead of gating on the stale pre-pull copy.

`pre_update` commands still run against the pre-pull tree (they may need pre-pull state to checkpoint), and they are taken from the `.relay.yml` committed in the pre-pull commit. Rollback also keeps the pre-pull config, because `git reset --hard` restores the old tree where the old `compose_file` is on disk.

Command-mode deploys (`.relay.yml` with a `command:` field) run pre-flight *before* the command, since the command is opaque and has no natural post-pull checkpoint. The `command` itself comes from the commit checked out before it runs, and the re-read after it comes from the commit checked out then.

## Public vs authenticated endpoints

| Endpoint | Auth | Purpose |
|----------|------|---------|
| `GET /health` | None | Public liveness probe, no uptime |
| `GET /api/health` | Bearer | Authenticated health, includes uptime |
| All other `/api/*` | Bearer | Read or mutate state |

The MCP `/mcp` endpoint sits behind the same `AUTH_TOKEN`.
