# Architecture

agent-relay exists because deploying a Docker Compose app from an AI agent or a
web panel otherwise means driving `ssh` and a shell: no audit trail, nothing
checked before or after, and a private key to hand out. The relay is the daemon
that replaces that path. It runs on the VPS next to the apps it deploys, exposes
one HTTP API and one MCP endpoint behind one bearer token, and does the git and
Docker work itself with pre-flight checks, a health check, and an automatic
rollback. This document maps the code: which module owns what, which direction
the calls go, what state the process keeps, and where the trust boundaries sit.
Reference material (install modes, the `.relay.yml` fields, the endpoint
reference) stays where it already lives and is linked, not copied.

The map is that of the full role. With `RELAY_ROLE=metrics` the start file
builds `src/metrics-server.ts` instead: `GET /health`, `GET /api/health` and
`GET /api/system`, on top of `src/services/system.ts`, with no deploy module,
MCP module or app service loaded ([metrics-role.md](metrics-role.md)).

## Shape

```mermaid
flowchart TD
    subgraph CALLERS["Callers"]
        CC["MCP client, for example Claude Code"]
        PANEL["deploy-panel"]
        PROBE["uptime probe"]
    end

    subgraph IFACE["Interface: src/server.ts"]
        SRV["one Node HTTP server<br/>PORT, default 8222<br/>/mcp auth, /health public"]
    end

    subgraph SURFACE["Surface modules"]
        API["src/api/routes.ts<br/>bearer auth, body cap, HTTP routes"]
        MCP["src/mcp/server.ts<br/>5 relay_* tools"]
    end

    subgraph SERVICES["Services: src/services"]
        APPS["apps.ts<br/>safeAppDir, deploy, rollback, logs"]
        HISTM["history.ts"]
        ENVM["env.ts"]
        UPM["upstream.ts"]
        SYS["system.ts<br/>host metrics"]
    end

    subgraph ENGINE["Deploy engine: src/deploy"]
        ENG["engine.ts<br/>deploy flow, operation lock, deploy marker, cache prune"]
        PRE["preflight.ts<br/>9 checks, pre-pull and post-pull"]
        SELF["self-update.ts<br/>relay image update"]
        GITM["git.ts<br/>git arguments"]
        EXEC["exec.ts<br/>runExec argv, runShell sh -c"]
    end

    subgraph OUTSIDE["Outside the process"]
        GIT["git CLI<br/>run on each app checkout"]
        DOCKER["Docker daemon<br/>via the mounted socket"]
        HOSTCMD["free, df, vm_stat<br/>host metric commands"]
    end

    subgraph STATE["State on disk, under APPS_DIR"]
        APPSDIR[("one directory per app<br/>checkout, compose file, .relay.yml")]
        HIST[(".relay-history.json")]
        SELFST[(".relay-self-update.json")]
        DEPMARK[(".relay-deploy-*.json<br/>only while a deploy or rollback runs")]
        APPENV[("per-app .env")]
    end

    CC -->|"/mcp"| SRV
    PANEL -->|"/api"| SRV
    PROBE -->|"/health"| SRV
    SRV --> API
    SRV --> MCP
    API --> APPS
    MCP --> APPS
    API --> HISTM
    MCP --> HISTM
    API --> ENVM
    API --> SELF
    API --> SYS
    SYS --> HOSTCMD
    APPS --> ENG
    APPS --> EXEC
    APPS --> UPM
    APPS --> GITM
    UPM --> GITM
    ENG --> PRE
    ENG --> EXEC
    ENG --> GITM
    ENG --> UPM
    PRE --> GITM
    GITM --> EXEC
    SELF --> EXEC
    EXEC --> GIT
    EXEC --> DOCKER
    GIT -->|"reads and writes"| APPSDIR
    HISTM --> HIST
    SELF --> SELFST
    ENG --> DEPMARK
    SRV -->|"start-up reconcile"| ENG
    ENVM --> APPENV
```

The same chain in words:

- Callers reach one TCP port: MCP clients hit `/mcp`, deploy-panel and other
  HTTP clients hit `/api`, uptime probes hit the public `GET /health`
  (`src/server.ts`).
- `src/server.ts` routes `/mcp` to the MCP transport after checking the token,
  and everything else to the Hono app that serves `GET /health` and mounts the
  `/api` router.
- `src/api/routes.ts` and `src/mcp/server.ts` are the two surfaces. The `/api`
  router checks auth and caps request bodies; the `/mcp` auth check lives in
  `src/server.ts`, and `/mcp` has no body cap of its own. Each surface validates
  its own inputs (zod schemas on the MCP side), then calls the same functions in
  `src/services/apps.ts` and records history through `src/services/history.ts`.
- `src/services/apps.ts` resolves and contains the app directory, loads the
  app's `.relay.yml`, and hands the work to `deploy()` in `src/deploy/engine.ts`.
- The engine drives the deploy steps, calling `src/deploy/preflight.ts` for the
  checks and `src/deploy/exec.ts` for every command (`git` commands by way of
  `src/deploy/git.ts`).
- `src/deploy/exec.ts` is the only place the deploy engine's commands leave the
  process (the host metrics start their own): `git` runs
  against the app's own checkout, `docker compose` against the daemon through
  the mounted socket. Each command gets the environment `src/deploy/child-env.ts`
  builds from an allowlist, not the relay's own.
- `src/deploy/git.ts` is the only place that starts `git` and builds its
  arguments, from a closed set of subcommands. `status`, `pull` and `reset`
  carry the options that keep git from working inside submodules, and a
  deploy's `pull` those that let it only fast-forward.
- `src/deploy/self-update.ts` is a side path from `POST /api/self-update` that
  updates the relay's own image through the same exec helper.
- The API surface reads the host metrics behind `GET /api/system` from
  `src/services/system.ts` (through `src/api/host-info.ts`), which does not use the exec helper: it starts its own
  fixed commands, and loads no deploy module. Both surfaces call
  `src/services/history.ts` to append a deploy record after a deploy or rollback.
- What lands on disk is on the right of the picture: `git` reads and writes each
  app's checkout, `src/services/history.ts` writes `.relay-history.json`,
  `src/deploy/self-update.ts` writes `.relay-self-update.json`,
  `src/deploy/engine.ts` writes a `.relay-deploy-<app>.<uuid>.json` marker for
  as long as a deploy or rollback runs, and `src/services/env.ts` rewrites each
  app's `.env`. All five sit under `APPS_DIR`.

## Modules

| Module | Owns | Calls |
|--------|------|-------|
| `src/index.ts` | process entry: reads env, loads and builds the server of `RELAY_ROLE`, binds `LISTEN_HOST` and `PORT`, exits on a listen error | `src/server.ts` or `src/metrics-server.ts`, `src/config/env.ts` |
| `src/metrics-server.ts` | the server of the metrics role: its three routes and their auth check | `src/api/host-info.ts`, `src/config/auth.ts` |
| `src/server.ts` | the single HTTP server, `/mcp` routing and its auth check, `GET /health`, the start-up reconcile of an interrupted self-update and of interrupted deploys and rollbacks | `src/api`, `src/mcp`, `src/config/auth.ts`, `src/deploy/self-update.ts`, `src/deploy/engine.ts` |
| `src/api/routes.ts` | every HTTP route of the full role, the `/api` auth middleware, SSE deploy streaming, deploy-id and branch pre-validation | `src/services`, `src/config`, `src/deploy/self-update.ts`, `src/api/body-limit.ts` |
| `src/api/host-info.ts` | the bodies of `GET /api/health` and `GET /api/system`, shared by both roles | `src/services/system.ts`, `src/config/version.ts` |
| `src/api/body-limit.ts` | the request body caps: 1 MiB, plus the computed cap for the env PUT | -- |
| `src/mcp/server.ts` | the 5 `relay_*` tools and their zod input schemas | `src/services`, `src/config/version.ts` |
| `src/services/apps.ts` | app-name and path containment (`safeAppDir`), app listing and detail, deploy and rollback entrypoints, log fetch | `src/deploy/engine.ts`, `src/deploy/preflight.ts`, `src/deploy/exec.ts`, `src/deploy/git.ts`, `src/config`, `src/deploy/timeouts.ts`, `src/services/upstream.ts`, `src/services/branch-name.ts` |
| `src/services/history.ts` | the deploy history file, newest 100 records, atomic writes; also the `interrupted` record (with its `kind` and marker id) for a deploy or rollback the relay died in | `src/config/env.ts`, `src/deploy/timeouts.ts` |
| `src/services/env.ts` | read and write of each app's `.env` (flat `KEY=VALUE`); a write replaces only the lines of changed, added and removed keys | `src/services/apps.ts` for containment, `src/config/bounded-file.ts` |
| `src/services/upstream.ts` | read-only upstream state per app (`git ls-remote`, cached), and the uncached lookup of a deploy's branch | `src/deploy/git.ts`, `src/services/branch-name.ts` |
| `src/services/system.ts` | the host metrics of `GET /api/system`: one reader each for Linux, macOS and Windows, `null` for a value that cannot be read; its own `free`, `df` and `vm_stat` calls | `src/services/cpu.ts` |
| `src/services/cpu.ts` | CPU busy share between two samples, from `/proc/stat` or Node's per-core times | -- |
| `src/services/branch-name.ts`, `src/services/deploy-id.ts` | leaf validators shared across layers; `branch-name.ts` also builds the only form in which a branch reaches git (`refs/heads/<name>`) | -- |
| `src/deploy/engine.ts` | the deploy and rollback flows, the shared operation lock and its one-operation-per-app claim, the on-disk deploy and rollback marker and its start-up reconcile, the post-deploy build-cache prune | `src/deploy/preflight.ts`, `src/deploy/exec.ts`, `src/deploy/git.ts`, `src/config/relay.ts`, `src/services/history.ts`, `src/deploy/timeouts.ts`, `src/services/branch-name.ts`, `src/services/upstream.ts`, `src/config/git-failure.ts`, `src/config/env.ts` |
| `src/deploy/preflight.ts` | the 9 pre-flight checks and which phases and `force` levels they gate | `src/deploy/compose-drift.ts`, `src/deploy/exec.ts`, `src/deploy/git.ts`, `src/config` |
| `src/deploy/compose-drift.ts` | the `compose_drift` check: the working-tree compose file against the blob at the checked-out commit, critical, not overridable by `force` | `src/config/committed-file.ts`, `src/config/git-failure.ts`, `src/deploy/git.ts`, `src/config/bounded-file.ts`, `src/deploy/timeouts.ts`, `src/deploy/preflight.ts` (a type only) |
| `src/deploy/exec.ts` | `runExec` (`execFile` argv) and `runShell` (`/bin/sh -c`), step timeout and output buffer budgets | `src/deploy/child-env.ts` |
| `src/deploy/child-env.ts` | the allowlist of variables a child process gets from the relay's environment | -- |
| `src/deploy/git.ts` | the only start of `git`: a closed set of subcommands, with the options on `status`, `pull` and `reset` that keep git from working inside submodules, and the fast-forward-only pull of a deploy | `src/deploy/exec.ts` |
| `src/deploy/self-update.ts` | relay image update: validation, pull, state file, detached helper container | `src/deploy/engine.ts` (lock), `src/deploy/exec.ts`, `src/config/env.ts`, `src/config/version.ts` |
| `src/deploy/timeouts.ts` | the 30 s bound for read-only compose and git queries, and the 10 s limit on waiting for a marker or history write to settle | -- |
| `src/config/env.ts` | process env parsing (`PORT`, `AUTH_TOKEN`, `APPS_DIR`, `RELAY_ROLE`, `LISTEN_HOST`), fatal on invalid | -- |
| `src/config/auth.ts` | constant-time bearer comparison, shared by both surfaces | `src/config/env.ts` |
| `src/config/bounded-file.ts` | bounded read of an app-checkout file a deploy or a pre-flight check parses (`.relay.yml`, the compose file): opens with `O_NONBLOCK` and (unless configured to follow links) `O_NOFOLLOW`, then checks on the opened handle that it is a regular file (and, when asked, has a single hard link) and reads at most the cap plus one byte, so a symlink, FIFO, device node, hard link to another file or oversize file is refused with no window between check and use | -- |
| `src/config/yaml-error.ts` | reduces a js-yaml parse error to only its ` at line N, column M` position, so a `.relay.yml` or compose error shown to an API caller, in a pre-flight report or in a log never repeats the document text around it (those documents can hold secret values) | -- |
| `src/config/relay.ts` | `.relay.yml` schema, parse, the working-tree loader and the loaders that read the committed file, and compose-file containment under `APPS_DIR` | `src/config/bounded-file.ts`, `src/config/committed-file.ts`, `src/config/git-failure.ts`, `src/config/yaml-error.ts` |
| `src/config/committed-file.ts` | bounded read of a file from a commit object (`git rev-parse`, `git cat-file`), used for the `.relay.yml` a deploy or rollback acts on | `src/config/git-failure.ts`, `src/deploy/git.ts`, `src/deploy/timeouts.ts` |
| `src/config/git-failure.ts` | names why a read-only git call failed (kind plus a bounded, escaped excerpt of git's stderr) for error messages | `src/deploy/exec.ts` (a type only), `src/deploy/timeouts.ts` |
| `src/config/version.ts` | the version and revision reported by the authenticated `/api/health` | -- |

The call direction is one way: interface to surface to services to engine to
exec, and outward from there (the one shortcut: at start-up `src/server.ts`
calls `src/deploy/self-update.ts` to finish the record of an interrupted
self-update, and `src/deploy/engine.ts` to record an interrupted deploy or
rollback; the
engine in turn calls `src/services/history.ts` for that one record). The surfaces never run a command themselves (the fixed host-metric commands of `GET /api/system` are in `src/services/system.ts`); `src/deploy` never
imports `src/api` or `src/mcp`. A cross-layer import is
`src/deploy/engine.ts` on `src/services/branch-name.ts`, a validator leaf with
no imports of its own, placed there so the engine can validate an
auto-detected branch without importing `src/services/apps.ts` and closing an
import cycle. `src/deploy/engine.ts` also uses `src/services/upstream.ts`, which
imports nothing from the engine, to look a deploy's branch up on `origin`. A
second is `src/deploy/engine.ts` on `src/services/history.ts`,
which the start-up reconcile uses (`recordInterrupted`) to record a deploy the
relay died in; `history.ts` imports nothing from the engine, so no cycle forms.
The third runs from config to deploy:
`src/config/committed-file.ts` uses `src/deploy/git.ts` and
`src/deploy/timeouts.ts` to read `.relay.yml` out of a commit with git, and
`src/config/git-failure.ts` takes its time bound from `src/deploy/timeouts.ts`
(its `src/deploy/exec.ts` import is a type only).

## Data kept

Everything is plain files under `APPS_DIR` (default `/apps`, container view of
the host apps directory). There is no database and no queue.

- App directories: one direct child of `APPS_DIR` per app, each a git checkout
  with its own compose file and `.relay.yml` (`safeAppDir` in
  `src/services/apps.ts`, `src/config/relay.ts`). The host and container views
  must be congruent, which is what two of the pre-flight checks test at deploy
  time.
- `.relay.yml` per app: the app's deploy contract (health path, compose file,
  hooks, rollback flag, timeout and retry budgets). Parsed and schema-validated
  before `git pull` and again after it, so a commit
  that fixes a broken config is not gated on the stale copy.
- `.relay-history.json`: the last 100 deploy and rollback records across all
  apps, with commit before and after, status (`success`, `failed`, or
  `interrupted` for a deploy or rollback the relay died in), duration, trigger source (`api`
  or `mcp`, or `startup-reconcile` for an interrupted operation) and an optional
  caller-supplied deploy id. An `interrupted` entry additionally carries `kind`
  (`deploy` or `rollback`) and an internal `markerId`; neither field is present
  on an entry for an operation that ran to an outcome. Written atomically, read
  once into memory at first use (a file that cannot be used is read again on the
  next call). Callers wait at most 10 s for a write to
  settle; a finished operation is reported with its outcome anyway and the
  record is served from memory until the write lands (a write that then
  fails is logged and leaves the record in memory only until the next
  history write succeeds; a write that fails outright likewise keeps the
  outcome and adds a `historyWarning` naming the app and the error code to
  the answer, without storing the warning), while a start-up
  `interrupted` record counts as not recorded at the limit, so its marker
  is kept for the next start.
- `.relay-self-update.json`: the current or last relay image-update attempt and
  its outcome, reconciled at start-up.
- `.relay-deploy-<app>.<uuid>.json`: one small marker per running deploy or
  rollback (app, commit before, start time, first mutating phase, `kind`, `id`).
  Written atomically before the operation's first change to the working tree (a
  deploy: after the pre-pull preflight has passed; a rollback: before `git reset
  --hard`, and not at all if the rollback fails before the reset), removed when
  the operation ends by any path (success, failure, blocked, exception).
  Write and removal wait at most 10 s each: a write that does not settle in
  time warns that a crash may not be recorded, a removal that does not settle
  in time warns the next start may record the operation as interrupted and
  releases the lock, and removal waits for the write to settle first so a
  late-landing write is still cleaned up. A marker
  found at start-up belongs to an operation the previous process never finished:
  `createApp()` records it as an `interrupted` history entry (`triggeredBy:
  startup-reconcile`, `kind: "deploy"` or `"rollback"`), deletes it only once the
  entry is on disk, and records a marker's `id` at most once, so a crash between
  the entry write and the delete is not recorded twice. It is a file, not a
  directory, so the app list does not show it.
- Each app's `.env`: read and rewritten through the API as a flat key and value
  list.
- In memory only: the operation lock that keeps a self-update from overlapping a
  deploy or rollback, and the claim on it that keeps two deploys or rollbacks of
  one app from overlapping (a running deploy additionally stands on disk as its
  marker, see above, so that a crash leaves a trace), the upstream `ls-remote`
  cache, and the history cache.
  Deploy step outputs (build and log tails) are streamed and returned but only
  the summary record is persisted.

## Boundaries

### One token

`AUTH_TOKEN` (required, `src/config/env.ts`) is the whole auth model. It is
compared in constant time against the `Authorization: Bearer` value in one
helper (`src/config/auth.ts`) that both surfaces call: the `/api` middleware in
`src/api/routes.ts` and the `/mcp` check in `src/server.ts`. The body cap is
mounted after auth so an unauthorized request is answered before its body is
buffered. `GET /health` is the only public route (`src/server.ts`). TLS is not
the relay's job; whatever sits in front terminates it. See
[security.md](security.md#api-authentication).

### What runs through a shell

`runShell` is `/bin/sh -c` on an arbitrary string, and its contract
(`src/deploy/exec.ts`) admits exactly two sources:

- the `.relay.yml` fields `command`, `pre_update` and `post_update`, which are
  documented arbitrary shell under the "push access to the deployed branch"
  trust boundary; and
- fixed command strings chosen in the code, with no request- or
  config-derived part in them. No caller passes one today: `GET /api/system`
  starts its commands without a shell, in `src/services/system.ts`.

Everything else that carries external data goes through `runExec` (`git` by way of
`src/deploy/git.ts`), which passes
an `execFile` argument array with no shell in between: every `git` and `docker`
invocation in the deploy engine, the pre-flight checks, the status and log
reads, the rollback, and the whole self-update path. `config.health` is the
documented residual: it is interpolated into a `node -e` probe snippet that runs
inside the app container, so it sits behind the same trust boundary as the shell
fields but by a different mechanism. Untrusted input reaches the relay only
after name and path validation: app names, branches, service names, commit refs
and deploy ids are pattern-checked, and app paths and `compose_file` values are
resolved and rejected when they land outside `APPS_DIR`. Details in
[exec-trust-boundary.md](okf/exec-trust-boundary.md) and
[path-containment-idiom.md](okf/path-containment-idiom.md).

### What the relay never does

- It opens no SSH session: it runs commands locally in its own container and
  talks to the Docker daemon through the mounted socket, and nothing in `src/`
  invokes `ssh`. Git's own transport may need credentials for a private remote
  (the development compose file mounts a key directory read-only), but that is
  git's transport, not a shell the relay drives.
- It never writes to a git remote: the git commands it runs are `pull`,
  `reset --hard`, `rev-parse`, `cat-file`, `ls-tree`, `status` and `ls-remote`. No
  `push`, `fetch`, `clone` or `commit`.
- It resolves no app outside `APPS_DIR`: the name checks plus the path and
  symlink containment in `src/services/apps.ts` and `src/config/relay.ts`
  reject any app directory or `compose_file` that resolves outside it. (The
  Docker socket it is given is host-wide, which is the point of the boundaries
  above rather than a gap in them.)
- It never schedules, retries or queues a deploy: one request is one run. The
  in-memory lock keeps a self-update from overlapping a deploy or rollback and
  refuses a second deploy or rollback of an app while one runs. Deploys of
  different apps are not serialized against each other.
- It does not terminate TLS and does not rate limit. It does not install or
  rewrite compose files: `install.sh` writes them, the self-update helper
  container mounts the relay's compose directory read-only and only runs
  `docker compose up -d` for the relay service.
- It does not treat its own token as a per-app secret: a caller with the token
  can read and write any app's `.env` and run hooks as the relay user, which is
  why the shell-exec trust boundary is about branch push access, not about the
  API.

## Where the details live

- [operations.md](operations.md#deploy-lifecycle): the deploy lifecycle with the
  step-by-step diagrams (default path, every exit, the auto-rollback), install
  modes, runtime environment variables, runtime state files.
- [integration.md](integration.md): the `.relay.yml` reference, every HTTP
  endpoint and response shape, the 5 MCP tools.
- [security.md](security.md): the auth model, the shell-exec trust boundary
  rationale, public versus authenticated endpoints.
- [README.md](../README.md): the short pitch, the installer quick start.
- Knowledge bundle (`docs/okf/`), the cross-file semantics no single file
  states: [deploy-phase-model.md](okf/deploy-phase-model.md) (which check runs
  in which phase, what `force` may skip, which config a rollback uses),
  [exec-trust-boundary.md](okf/exec-trust-boundary.md),
  [apps-dir-contract.md](okf/apps-dir-contract.md),
  [health-check-reality.md](okf/health-check-reality.md),
  [deploy-failure-surfaces.md](okf/deploy-failure-surfaces.md),
  [path-containment-idiom.md](okf/path-containment-idiom.md).
