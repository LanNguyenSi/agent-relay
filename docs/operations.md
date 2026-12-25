# Operations

Installing the relay on a VPS, running it locally for development, the runtime env vars it cares about, and the [Deploy lifecycle](#deploy-lifecycle) it runs on every deploy.

## VPS installer

One-command install on Ubuntu/Debian:

```bash
curl -sSL https://raw.githubusercontent.com/LanNguyenSi/agent-relay/main/install.sh | sudo bash
```

Without env vars on a host where :80 is free, this selects `greenfield` without a domain, which serves the relay as plain HTTP on port 8222 on all interfaces (with a domain and a TLS route, the plain port binds `127.0.0.1` instead). See [Install modes](#install-modes).

The installer pulls the published Docker image from `ghcr.io/lannguyensi/agent-relay:latest`, built and pushed by `.github/workflows/publish.yml` on every merge to `main` that changes something the image build reads: `Dockerfile`, `.dockerignore`, `package.json`, `package-lock.json`, `tsconfig.json`, `tsconfig.build.json`, anything under `src/`, or the workflow file itself. A merge that changes none of these, such as one that touches only `install.sh`, `test/` or the documentation, publishes nothing. A manual start of the workflow is not filtered by path. A `v*` tag publishes only its semver tags, such as `:0.2.0`, and never moves `:latest`. The image must be **public** for the unauthenticated pull to work; after the first workflow run on a fresh repository, a maintainer must flip the package visibility once at [github.com/users/LanNguyenSi/packages/container/agent-relay/settings](https://github.com/users/LanNguyenSi/packages/container/agent-relay/settings) (GitHub defaults new packages to Private). If you see `denied` from the pull step, that is almost always the cause.

The published image is built for `linux/amd64` only, so on an arm64 host the pull fails. There, build the image from source with `docker-compose.prod.example.yml` (it uses `build: .`) instead of the installer. That file joins the external `traefik-public` network (the name the installer uses; create it with `docker network create traefik-public` if no Traefik owns it yet) and refuses to start until `APPS_HOST_DIR` is set to the host directory of your app repos, which it mounts at `/apps` (see [APPS_DIR host/container contract](#apps_dir-hostcontainer-contract)).

The installer:

1. Installs Docker if missing; fails if the Compose v2 plugin is not available.
2. Detects what owns :80 and resolves the install mode (see below).
3. In `greenfield` mode: creates the `traefik-public` network and writes `/opt/traefik/docker-compose.yml`, then starts Traefik, or converges it when it already runs (see below).
4. Creates `RELAY_DIR` and `APPS_DIR` and enforces the host `/apps` symlink (see [APPS_DIR host/container contract](#apps_dir-hostcontainer-contract)).
5. Reuses the auth token from an existing `$RELAY_DIR/.env` or generates one, and writes `.env` with mode `600` (`$RELAY_DIR` is set to mode `700`), including when it rewrites an existing file with wider permissions. On a re-run every line of the old `.env` other than `AUTH_TOKEN`, `APPS_DIR` and `PORT` (custom keys, comments, blank lines) is kept in order; the installer writes its own `AUTH_TOKEN`, `APPS_DIR=/apps` and `PORT` after them (the relay's env file is last-wins) and drops any line of those three keys from the old file, including `export KEY=...`, `KEY = ...` and indented forms. The merge is line-based: multi-line quoted values are not supported and trailing blank lines of the old file are not kept. The file is built as a temporary file next to `.env` and renamed over it, so a symlink at `.env` is replaced rather than followed.
6. Writes the mode-specific compose file, pulls the image and starts the relay.
7. Waits up to 15 s for `/health` inside the container, plus the rest of an attempt that is running at that point (an attempt is ended after 3 s inside the container, and on the host after 5 s where `timeout` is installed), and fails the install if it does not answer. Before it fails, it prints the `docker ps` line of the relay and its last 20 log lines; where `timeout` is installed each of the two calls is ended after 5 s, without `timeout` they run without a limit. When the install created a TLS route (`existing-traefik`, or `greenfield` with a `RELAY_DOMAIN` plus `TRAEFIK_EMAIL` or `TRAEFIK_CA=self-signed`), it then probes `https://RELAY_DOMAIN/health` from the host for up to 30 s, with certificate checks off for a non-letsencrypt CA: in `greenfield` every `TRAEFIK_CA` other than `letsencrypt` (`staging`, `pebble`, `self-signed`) serves a certificate the host does not trust, so only `letsencrypt` is probed verified, and `existing-traefik` always probes verified. That host probe is warn only: ACME issuance is asynchronous, so a domain that does not resolve, a blocked port 80 or a typo in `RELAY_DOMAIN` keeps the public route dark without failing the install; the summary then names DNS, port 80, `docker logs` on the proxy (the detected container in `existing-traefik` mode, else `traefik`) and the possibility that the host cannot reach its own public address (hairpin NAT, check from another machine) as the things to check.
8. Prints connection info (mode, URL, token) and, when UFW is active, a hint for the ports it publishes that UFW does not list. The ports follow how the relay is actually reachable: `80/tcp` and `443/tcp` for a `greenfield` install with a TLS route or an `existing-traefik` install (an existing proxy fronts the relay), and `RELAY_PORT/tcp` for a `greenfield` install without a TLS route or a `port-only` install only when the effective host bind is not a loopback address (exactly the strings `127.0.0.1` or `::1`; another spelling such as `0:0:0:0:0:0:0:1` or `127.0.0.2` is listed like a public bind), so a relay bound to either of them prints no hint. The hint leads with the fact that these ports are published by Docker, whose iptables rules bypass UFW's INPUT rules: with Docker's default settings they are reachable whether or not UFW allows them, and `ufw allow` neither opens nor restricts them. When the plain `RELAY_PORT` is published on a non-loopback bind the hint names the ways to restrict it: re-run with `RELAY_BIND=127.0.0.1`, or add rules to Docker's `DOCKER-USER` iptables chain. It prints the `ufw allow` commands only for the cases where UFW does gate the ports: Docker's iptables integration is off (`"iptables": false` in `daemon.json`), Docker runs rootless, or the proxy uses host networking. The installer never changes firewall rules itself.

Every compose file the installer writes (relay and Traefik), and the repository's `docker-compose.yml` and `docker-compose.prod.example.yml`, rotate container logs with the `json-file` driver (`max-size: "10m"`, `max-file: "3"`, so at most about 30 MB per container). Without it Docker keeps the logs unbounded and a long-running relay can fill the disk. The setting applies when the container is created: re-run `install.sh` or `docker compose up -d` to pick it up on an existing install. In `greenfield` mode a re-run rewrites `/opt/traefik/docker-compose.yml` and runs `docker compose up -d` there even when a container named `traefik` already runs; compose recreates Traefik only when the generated configuration changed (a few seconds of HTTPS and HTTP ingress interruption, once), and a re-run with unchanged settings leaves it running. Re-run with the same `TRAEFIK_EMAIL` and `TRAEFIK_CA` as the first install, because the file is generated from them: when the existing file has an ACME certificate resolver and the re-run would write none (`TRAEFIK_EMAIL` empty or `TRAEFIK_CA=self-signed`), the installer stops before changing the Traefik compose file (the `traefik-public` network may already have been created) and names the two variables, because a Traefik without the resolver serves its default certificate on every route; `TRAEFIK_REWRITE=1` rewrites the file anyway. The relay compose file `$RELAY_DIR/docker-compose.yml` is regenerated from the same variables on every `greenfield` or `port-only` run, so a bare `greenfield` re-run (no `RELAY_DOMAIN`, `TRAEFIK_EMAIL`, `TRAEFIK_CA`, `RELAY_BIND`) would drop the TLS labels and publish the plain-HTTP port on all interfaces, and a `port-only` re-run (explicit `RELAY_MODE=port-only`, `SKIP_TRAEFIK=1`, or the `auto` fallback) drops them too, whatever `RELAY_DOMAIN` says: that writer emits no router labels at all, so an HTTPS relay would come back as a plain HTTP one. Before anything is changed (before the `traefik-public` network is created, and before `RELAY_DIR` is created) the installer therefore stops when the existing file has a TLS router for the relay (`traefik.http.routers.relay.tls=true` or `...tls.certresolver=`) and this run writes no TLS route, or, in `greenfield` only, when the file publishes the plain-HTTP port on a specific address (`127.0.0.1`, `::1`, a Tailscale or private address; not `0.0.0.0` or `::`, which already mean all interfaces) and this run's effective bind is a different address (this includes an explicit `RELAY_BIND=0.0.0.0`). The bind check is greenfield-only: a `port-only` run always publishes on this run's `RELAY_BIND` (default `127.0.0.1`) and is not compared with the existing file's bind, so a `port-only` re-run without the first install's `RELAY_BIND` moves the relay to `127.0.0.1` (for example from a Tailscale address) without a refusal; repeat the first install's `RELAY_BIND` on every `port-only` re-run; `existing-traefik` is never refused (it keeps the relay's TLS labels and publishes no host port). The message names what would be lost, including the existing address, and the variables to repeat (`RELAY_BIND` set to the existing address in `greenfield`; the `RELAY_DOMAIN` and `TRAEFIK_EMAIL` values and the `RELAY_MODE` of the first install in `port-only`). `RELAY_REWRITE=1` rewrites the file anyway and prints a warning naming the loss. The check matches the `- key=value` label and `- "bind:port:port"` port lines the installer writes, ignores comment lines, and does not apply to a missing or unreadable file or to a file in another YAML form. Hand edits to `/opt/traefik/docker-compose.yml` are overwritten by a re-run; the previous file is kept as `/opt/traefik/docker-compose.yml.bak` (one generation, replaced by the next re-run). A running container named `traefik` without `/opt/traefik/docker-compose.yml` is not the installer's Traefik: the re-run leaves it alone and prints a warning that it will not be updated.

The image declares a `HEALTHCHECK` (every 30 s, 5 s timeout, 20 s start period probed every 2 s, 3 retries) that requests `GET /health` on `$PORT` inside the container: a blank `PORT` (unset, empty, or only spaces, tabs, CR or LF) probes the default `8222`, and a non-blank one is probed as written, so the probe always targets the port the relay listens on (blank means those four characters and nothing else, which is the set the relay treats as blank too: a `PORT` of only other whitespace, for example a no-break space, is not blank, and the relay stops at start-up over it rather than listening on `8222` while this probe asks for something else; the relay accepts only plain decimal digits in `PORT`, see [Runtime environment variables](#runtime-environment-variables)). It makes a hung relay visible in `docker ps` and `docker inspect`, and lets `docker compose up --wait` block until the relay answers. Docker does not restart an unhealthy container, so it does not self-heal: `restart: unless-stopped` only reacts to the process exiting. Traefik routes only to a healthy container, so after a recreate (installer re-run, `docker compose up -d`, self-update) the HTTPS route returns once the first probe passes, within a few seconds on Docker 25 or later; older engines ignore the start interval and probe first after 30 s. A local `docker compose build` of `docker-compose.yml` or the prod example needs BuildKit (Docker 23 or later, or buildx), because the legacy builder rejects the flag. The plain-HTTP port is not affected. `/health` is answered by the relay process itself (`GET /health` only returns `{ "status": "ok" }`) and never touches the Docker socket, so a container that cannot reach `/var/run/docker.sock` still passes this probe and the installer's probes: a socket error first surfaces on the next deploy or pre-flight call (`GET /api/apps/:name/preflight`), where the `apps_root_mount_congruence` check fails because its `docker inspect` of the relay's own image (or the `docker run` round-trip after it) cannot reach the daemon (see [APPS_DIR host/container contract](#apps_dir-hostcontainer-contract)).

The Traefik compose the installer writes declares a healthcheck as well: `--ping=true` on an internal `ping` entrypoint (`:8082`, not published on the host), probed by `traefik healthcheck --ping` with the ping entrypoint flags (`--ping.entrypoint=ping --entrypoints.ping.address=:8082`, which the separate healthcheck process needs to find the endpoint) every 30 s with a 5 s timeout, 3 retries and a 20 s start period. As for the relay, a hung Traefik shows as `unhealthy` in `docker ps` and `docker inspect` but is not restarted. The generated Traefik also marks `web` and `websecure` as default entrypoints (`asdefault`), so a router without explicit entrypoints is not attached to `ping`. Traefik installs from before this change get the healthcheck with the next greenfield re-run of `install.sh`.

The compose file generated by `install.sh` mounts no SSH credentials. For apps with private SSH git remotes, add a read-only mount such as `- /root/.ssh:/root/.ssh:ro` (or a dedicated deploy-key directory that also holds `known_hosts`) under `volumes:` in `$RELAY_DIR/docker-compose.yml`, then run `docker compose up -d` there. Re-running `install.sh` rewrites that compose file, so re-apply the mount after a reinstall (the `.env` is merged, not replaced: see step 5 above). Otherwise use HTTPS remotes with credentials stored in each checkout. Without credentials, the `git_remote_reachable` pre-flight check fails and blocks the deploy unless `force` is set, and with `force` the deploy fails at `git pull`.

## Install modes

`RELAY_MODE` (default `auto`) selects how the relay exposes itself:

| Mode | What it does | When to use |
|------|--------------|-------------|
| `greenfield` | Creates `traefik-public` network + a Traefik container with Let's Encrypt; relays routes to `RELAY_DOMAIN`. Also publishes `RELAY_PORT` as plain HTTP: on `127.0.0.1` when the TLS route exists, on all host interfaces when it does not; an explicit `RELAY_BIND` overrides both. | Fresh VPS, nothing on :80/:443 |
| `existing-traefik` | Skips Traefik creation; joins the relay to `TRAEFIK_NETWORK` with labels routing `RELAY_DOMAIN` via `TRAEFIK_CERTRESOLVER` | VPS already has a Traefik you want to route through |
| `port-only` | No Traefik, no TLS; relay binds `RELAY_BIND:RELAY_PORT` directly on the host | Non-Traefik reverse proxy (nginx/Caddy) handles TLS, or you only need loopback access |
| `auto` (default) | Detects :80. Free → `greenfield`. Owned by a Traefik container → `existing-traefik`, except the installer's own Traefik (container `traefik` with `/opt/traefik/docker-compose.yml`), which stays `greenfield` so a re-run keeps its compose shape. Owned by anything else + `RELAY_DOMAIN` unset → `port-only`, unless `$RELAY_DIR/docker-compose.yml` already has a TLS router for the relay: that fallback would drop TLS, so it is **refused** before anything is written (`RELAY_REWRITE=1` forces it). Owned by anything else + `RELAY_DOMAIN` set → **refuse** with actionable guidance | Let the installer pick |

The diagram shows what each mode exposes, and why host `/apps` must be the apps directory. In every mode the relay container mounts the Docker socket and the host `APPS_DIR` at `/apps`.

```mermaid
flowchart TD
    NET["client"] -->|"greenfield: :80/:443"| TR["Traefik created by installer"]
    TR -->|"Host(RELAY_DOMAIN), TLS<br/>only with RELAY_DOMAIN and<br/>TRAEFIK_EMAIL or self-signed"| R["agent-relay container"]
    NET -->|"greenfield: RELAY_PORT plain HTTP,<br/>127.0.0.1 with TLS route,<br/>all interfaces without"| R
    NET -->|"existing-traefik"| ET["existing Traefik on TRAEFIK_NETWORK"]
    ET -->|"TLS via TRAEFIK_CERTRESOLVER,<br/>port exposed on the<br/>Docker network only"| R
    NET -->|"port-only"| PO["host RELAY_BIND:RELAY_PORT<br/>default 127.0.0.1"]
    PO --> R
    R -->|"/var/run/docker.sock"| D["host Docker daemon"]
    R -->|"host APPS_DIR mounted at /apps"| A["app checkouts"]
    D -->|"bind mounts resolved<br/>against host /apps"| A
```

## Installer environment variables

Set these before running the script to customise the install:

| Variable | Default | Description |
|----------|---------|-------------|
| `RELAY_MODE` | `auto` | `auto` / `greenfield` / `existing-traefik` / `port-only` |
| `RELAY_DOMAIN` | -- | FQDN the relay should serve. Required for `existing-traefik`. In `greenfield` it is needed for the TLS route but not enforced: without it, the relay is served only as plain HTTP on `RELAY_PORT`, on all interfaces unless `RELAY_BIND` is set. |
| `TRAEFIK_EMAIL` | -- | Email for Let's Encrypt. Recommended in `greenfield` when `RELAY_DOMAIN` is set and `TRAEFIK_CA` is not `self-signed`: without it the installer warns and continues, Traefik runs without an ACME resolver so Let's Encrypt issues no certificate, and the relay is served only as plain HTTP on `RELAY_PORT`. Not needed when `TRAEFIK_CA=self-signed`. |
| `TRAEFIK_NETWORK` | `traefik-public` | Docker network of the existing Traefik (used in `existing-traefik` mode). The default is auto-adopted unless you set it: in `existing-traefik` mode, when `TRAEFIK_NETWORK` is unset and the installer detects the Traefik that owns :80, it uses that container's network (the "Adopting existing Traefik network" line) and `traefik-public` is only the fallback when nothing was detected. An explicit value always wins |
| `TRAEFIK_CERTRESOLVER` | `letsencrypt` | ACME resolver name configured on the existing Traefik |
| `TRAEFIK_IMAGE` | `traefik:v3.7.18` | Image written as the generated Traefik compose's `image:` line; pinned to a patch release so installs are reproducible. Must be an image reference: letters, digits and `. _ : / @ -`, starting with a letter or digit (it is written verbatim into YAML). A greenfield re-run with a new value rewrites `/opt/traefik/docker-compose.yml` and runs `docker compose up -d`, so the running Traefik converges to the new image; the installer never upgrades the image on its own |
| `TRAEFIK_CA` | `letsencrypt` | TLS provider for greenfield Traefik. Values: `letsencrypt` (default, production LE), `staging` (LE staging CA, untrusted cert), `pebble` (custom Pebble CA at `PEBBLE_URL`), `self-signed` (Traefik built-in cert, no ACME). Only affects `greenfield` mode. |
| `PEBBLE_URL` | -- | Pebble CA server URL (e.g. `https://pebble:14000/dir`). Required when `TRAEFIK_CA=pebble` |
| `TRAEFIK_REWRITE` | -- | Set to `1` to let a greenfield re-run rewrite an existing `/opt/traefik/docker-compose.yml` that has an ACME resolver although this run would write none (`TRAEFIK_EMAIL` empty or `TRAEFIK_CA=self-signed`); without it that re-run stops before changing the Traefik compose file. The previous file is kept as `docker-compose.yml.bak` either way |
| `RELAY_REWRITE` | -- | Set to `1` to let a `greenfield` or `port-only` re-run rewrite an existing `$RELAY_DIR/docker-compose.yml` that has a TLS router for the relay although this run would write no TLS route, or (`greenfield` only, the bind check is greenfield-only) that publishes the plain-HTTP port on a specific address (not `0.0.0.0` or `::`) although this run would bind a different one; without it that re-run stops before anything is changed |
| `RELAY_BIND` | `127.0.0.1` | Host bind IP for the published plain-HTTP port. `port-only`: always applies. `greenfield`: applies when set (an empty value counts as unset); unset, the port binds `127.0.0.1` with a TLS route and all interfaces without one. Use `0.0.0.0` to expose publicly |
| `APPS_DIR` | `/home/deploy/apps` (root) or `$HOME/.local/share/agent-relay/apps` (non-root) | Host directory containing app directories. It is written unquoted into the compose volume line, so the installer refuses, before it installs Docker or creates anything, a value that is not valid UTF-8, that does not begin with `/` or `.`, or that holds a colon, a line break (U+0085, U+2028 and U+2029 included) or another control character except tab and DEL, white space followed by `#`, or `$` followed by a letter, `_`, `{` or `$`. |
| `RELAY_DIR` | `/opt/agent-relay` (root) or `$HOME/.local/share/agent-relay` (non-root) | Directory for relay config and compose file |
| `RELAY_PORT` | `8222` | Port for the relay HTTP server |
| `SKIP_TRAEFIK` | -- | `1` = back-compat alias for `RELAY_MODE=port-only` (only applied when `RELAY_MODE` is left at `auto`) |
| `RELAY_FORCE_RECREATE` | -- | `1` = remove an existing `agent-relay` container before starting the new one (use when a container left by a failed install blocks the port) |

### APPS_DIR host/container contract

The relay container mounts the host's `APPS_DIR` at `/apps`, and the relay itself runs `docker compose` *inside* that container (Docker-outside-of-Docker, DooD) via the mounted `/var/run/docker.sock`. The docker **daemon** always resolves compose bind-mount sources against the **host** filesystem: it has no notion of the relay container's own view of `/apps`. The relay's `.env` always pins `APPS_DIR=/apps` (its in-container view), independent of whatever host directory the installer's `APPS_DIR` pointed at. So when the relay asks the daemon to bring up a deployed app whose compose file bind-mounts a path under `/apps`, the daemon must find that same content at the literal host path `/apps`.

The contract this implies: the host directory `/apps` must be **the same directory** as the true apps dir. In practice that means either:

- `APPS_DIR` on the host **is** `/apps`, or
- `/apps` on the host is a **symlink** to the real `APPS_DIR` (for example `/apps -> /root/git`).

`install.sh` enforces this automatically on every run: if `APPS_DIR != /apps`, it creates the symlink when `/apps` does not exist yet (this needs root), confirms an existing symlink already resolves to the right target, or fails loudly with the exact fix command if `/apps` exists as anything else (a real directory, a plain file, or a symlink to somewhere else). It never silently overwrites an existing `/apps`.

Two preflight checks in `src/deploy/preflight.ts` guard this contract on every deploy:

- **`apps_root_mount_congruence`** (pre-pull, critical): round-trips a marker token through a throwaway `docker run` that bind-mounts `APPS_DIR`. If the relay is containerized and the daemon cannot see the marker (or sees something else), the host and the relay disagree about `/apps`, and the check fails closed with a fix hint pointing at the host symlink. It passes trivially when the relay is not containerized at all (no DooD, so no daemon-vs-container view gap is possible).
- **`compose_bind_mount_sources_exist`** (post-pull, critical): parses the freshly pulled app's compose file and checks that every bind-mount source path under `APPS_DIR` actually exists from the relay's own filesystem view. Named volumes and unresolved `${VAR}` or outside-`APPS_DIR` absolute paths are skipped, not checked.

**Why this matters (2026-07-15 incident):** when the host and the relay disagreed about `/apps`, `docker compose` did not error, it silently auto-created every missing file bind-mount source as an **empty directory** on the host, while the deploy still reported success. A deployed app's real config file was shadowed by an empty directory of the same name. If either preflight check above fails, start by running `docker inspect <relay-container>` on the docker host to find the real apps directory, then create the symlink by hand: `sudo ln -s <real apps dir> /apps`.

### Examples

> **Note:** shell env-var prefixes bind to the command they precede. In `VAR=x curl ... | sudo bash`, `VAR` is set for `curl`, not for the `bash` that runs the downloaded script -- and `sudo` resets the environment by default. Download the script first, then pass env vars on the `sudo` line. If your sudoers strips command-line variables, export them and use `sudo -E`, or run as root directly.

Greenfield (fresh VPS):

```bash
curl -sSL https://raw.githubusercontent.com/LanNguyenSi/agent-relay/main/install.sh -o /tmp/agent-relay-install.sh
sudo RELAY_DOMAIN=relay.example.com \
     TRAEFIK_EMAIL=you@example.com \
     APPS_DIR=/home/deploy/apps \
     bash /tmp/agent-relay-install.sh
```

Existing Traefik on a different network:

```bash
curl -sSL https://raw.githubusercontent.com/LanNguyenSi/agent-relay/main/install.sh -o /tmp/agent-relay-install.sh
sudo RELAY_MODE=existing-traefik \
     RELAY_DOMAIN=relay.example.com \
     TRAEFIK_NETWORK=proxy \
     TRAEFIK_CERTRESOLVER=myresolver \
     bash /tmp/agent-relay-install.sh
```

Port-only (nginx handles TLS, relay on loopback):

```bash
curl -sSL https://raw.githubusercontent.com/LanNguyenSi/agent-relay/main/install.sh -o /tmp/agent-relay-install.sh
sudo RELAY_MODE=port-only bash /tmp/agent-relay-install.sh
```

### Non-root install

The installer can run without `sudo` if your user is in the `docker` group. It detects this automatically via `docker info` and enters non-root mode.

Requirements:

- **docker group**: `sudo usermod -aG docker $USER` then log out/in so `docker info` succeeds without `sudo`.
- **HOME-writable paths**: all files except the `/apps` symlink go to HOME-relative directories. Defaults and overrides:
  - `RELAY_DIR` defaults to `$HOME/.local/share/agent-relay` (override with `RELAY_DIR=...`). `/opt/agent-relay` is never created in non-root mode.
  - `APPS_DIR` defaults to `$HOME/.local/share/agent-relay/apps` (override with `APPS_DIR=...`). `/home/deploy/apps` is never created in non-root mode.
- **Host `/apps` symlink (needs root once)**: the installer requires host `/apps` to be the apps directory (see [APPS_DIR host/container contract](#apps_dir-hostcontainer-contract)) and stops with `Could not create symlink /apps -> ...` when it cannot create it. Before running the installer, create it once as root: `sudo ln -s "$HOME/.local/share/agent-relay/apps" /apps` (or point it at your `APPS_DIR`).
- **Existing reverse proxy**: `RELAY_MODE=greenfield` is rejected in non-root mode with a clear error because Traefik bootstrap writes to `/opt/traefik` and binds :80/:443. Use `existing-traefik` (join an existing Traefik) or `port-only` instead.
- **Git ownership of the app checkouts**: the relay container runs as root (the `Dockerfile` has no `USER` and installs `git`) and runs `git` inside the app checkouts, which a non-root install leaves owned by the install user, and git by default refuses a repository owned by another user (`fatal: detected dubious ownership in repository at ...`). A deploy, a rollback and every other action that reads `.relay.yml` from the commit then fails at that first read, before any hook runs, with `Cannot read .relay.yml from a commit in <dir>: git could not name the checked-out commit: dubious-ownership (git refuses the checkout because it is owned by a different user than the one running the relay); git said: fatal: detected dubious ownership in repository at '<dir>' ...` (a `404 { "error" }` from the API, like any invalid config; git's own words follow `git said:`, cut at 200 characters, on one line, with line breaks as `\n`). The standalone pre-flight (`GET /api/apps/:name/preflight`) reads the working tree's `.relay.yml`, so it gets as far as the git checks, where `git_clean` reports `Failed to check git status: fatal: detected dubious ownership ...` and `compose_drift` refuses with the same `dubious-ownership` kind. This is git's standard `safe.directory` behaviour; the messages above are what the relay's code prints, checked in the test suite against real git with git's ownership check forced, not from a reproduction on a non-root install. Fix it for the user that runs git (root inside the container): `git config --global --add safe.directory <path>` (e.g. `/apps/<app>` in the container's view), or match the checkout's ownership to that user.

Example (join an existing Traefik):

```bash
curl -sSL https://raw.githubusercontent.com/LanNguyenSi/agent-relay/main/install.sh \
  | RELAY_MODE=existing-traefik RELAY_DOMAIN=relay.example.com bash
```

Example (port-only, no TLS):

```bash
curl -sSL https://raw.githubusercontent.com/LanNguyenSi/agent-relay/main/install.sh \
  | RELAY_MODE=port-only RELAY_BIND=0.0.0.0 bash
```

(Env vars go to the right of the pipe so they reach the `bash` running the script.)

## Running locally

### Development

```bash
git clone https://github.com/LanNguyenSi/agent-relay.git
cd agent-relay
npm install
mkdir -p apps
export AUTH_TOKEN="$(openssl rand -hex 32)" APPS_DIR="$PWD/apps"
npm run dev            # starts on port 8222 with hot reload (tsx watch)
```

`npm run dev` (and `make dev`) loads a `.env` file from the working directory when one exists (`tsx watch --env-file-if-exists=.env`) and otherwise uses the shell environment alone; values already set in the shell take precedence over the file. Without `AUTH_TOKEN` the process exits at startup. `APPS_DIR` defaults to `/apps`, which usually does not exist on a development machine, so point it at a local directory (`.env.example` sets the container path `/apps`; use `APPS_DIR=./apps` for `npm run dev`); the relay lists no apps when that directory does not exist.

### Docker

```bash
# The dev compose fails closed without a token: generate and export one first (or set it in .env)
export AUTH_TOKEN="$(openssl rand -hex 32)"
docker compose up --build
```

`AUTH_TOKEN` fails closed: if it is set neither in the shell nor in `.env`, the `AUTH_TOKEN` entry in `docker-compose.yml` uses the `${AUTH_TOKEN:?...}` form, so `docker compose up` exits with a hint instead of falling back to a well-known token on a relay that publishes port 8222 on all interfaces with the Docker socket mounted. An empty value fails closed too, and `.env.example` ships `AUTH_TOKEN=` empty, so a copied file does not start the relay with a public placeholder. On a machine reachable from a network, also change the port mapping to `127.0.0.1:8222:8222`.

The `docker-compose.yml` mounts `/var/run/docker.sock` (for container management), the host apps directory `APPS_HOST_DIR` (default `./apps`) at `/apps` (the process inside the container reads it as `APPS_DIR=/apps`), and `/root/.ssh` read-only (so `git pull` can authenticate to private remotes over SSH). Override the apps source path with `APPS_HOST_DIR` and the SSH source path with `SSH_DIR` in the dev `docker-compose.yml`; the production `docker-compose.prod.example.yml` requires `APPS_HOST_DIR` the same way and mounts SSH identically. If your apps only use public or HTTPS git remotes, the SSH mount is harmless but unused. The compose file that `install.sh` generates has no SSH mount; see [VPS installer](#vps-installer).

### Zombie processes (defunct `[git]` entries)

The relay runs `git`, `docker` and `/bin/sh` steps as child processes. Git itself detaches its own housekeeping after commands such as commit, push, fetch and pull (`git maintenance run --auto --detach`, formerly `gc --auto`): that background process outlives the git the relay spawned and is reparented to the container's PID 1 when it exits. A step killed by its timeout, or one that leaves a grandchild behind (a git transport helper, a backgrounded command), produces the same kind of orphan. Node as PID 1 only reaps children it spawned itself, so those orphans stay defunct (`Z` in `ps`) until the container restarts. This was seen on a long-running relay as dozens of defunct `[git]` entries.

The image therefore runs `tini` as its entrypoint (`ENTRYPOINT ["/sbin/tini", "-s", "--"]`), and the compose files set `init: true` (the two shipped compose files and every variant `install.sh` generates). `-s` makes tini a subreaper, so the two layers stack safely.

Shutdown behaviour changed with the init: `docker stop` and container recreation now deliver SIGTERM to node directly, and the relay ends immediately (exit 143) with no graceful drain. Before the change node ran as PID 1 without a SIGTERM handler, so the signal was ignored and Docker escalated to SIGKILL after about 10 s.

Applying the fix to an existing install depends on how it was created:

- Compose file built from source (`build: .`, the repository's `docker-compose.yml` and `docker-compose.prod.example.yml`): `docker compose up -d --build`.
- Install created by `install.sh` (the generated compose uses `image: ghcr.io/lannguyensi/agent-relay:latest` and has no `build:`): once the image is republished, run `docker compose pull && docker compose up -d`. Compose files generated before this change also lack `init: true`; the tini entrypoint in the image covers that case.

Check a running relay (expect `tini` as PID 1 and no `Z` rows):

```bash
docker exec agent-relay ps -o pid,ppid,stat,comm
```

For the repository's dev `docker-compose.yml` (no `container_name`), run `docker compose exec relay ps -o pid,ppid,stat,comm` from the repository root.

### Scripts

| Script | Command | Description |
|--------|---------|-------------|
| `dev` | `tsx watch --env-file-if-exists=.env src/index.ts` | Dev server with hot reload |
| `build` | `tsc -p tsconfig.build.json` | Compile TypeScript for the published output (`tsconfig.build.json` extends `tsconfig.json` and excludes `src/**/*.test.ts` and `src/**/*.spec.ts`, so `dist/` has no compiled tests) |
| `start` | `node dist/index.js` | Run production build |
| `lint` | `eslint src/` | Lint source code |
| `typecheck` | `tsc --noEmit` | Type check without emitting |
| `test` | `vitest run` | Run tests |
| `test:watch` | `vitest` | Run tests in watch mode |
| `coverage` | `vitest run --coverage` | Run tests with coverage report |

## Runtime environment variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `AUTH_TOKEN` | Yes | -- | Bearer token for API and MCP authentication |
| `PORT` | No | `8222` | HTTP server port. Write it as plain decimal digits without a leading zero, `1` to `65535`; the container healthcheck probes the same value, so the two always agree. An empty `PORT`, or one of only spaces, tabs, CR or LF, counts as unset and uses `8222` (it does not mean "random port"). Blank means those four characters and nothing else, the same four the healthcheck strips when it tests blankness, so a `PORT` of other whitespace (for example a no-break space) is not blank: the healthcheck would probe that text as written, so the relay stops over it instead of falling back to `8222`. Anything else (` 9000 `, `09000`, `0x10`, `1e3`, `80.0`, `+80`, `0`, `1.5`, `65536`, `abc`) stops the relay at start-up with a single `PORT:` configuration error naming that accepted form (the rejected value is never echoed) |
| `APPS_DIR` | No | `/apps` | Directory containing app directories, as seen by the relay process. The installer bind-mounts the host `APPS_DIR` (see [Installer environment variables](#installer-environment-variables)) onto `/apps` and writes `APPS_DIR=/apps` into the relay's `.env`, so this rarely needs overriding |
| `RELAY_REVISION` | No | `"unknown"` | Build commit SHA reported as `revision` on `GET /api/health` only: the public liveness probe answers `status` alone, so an anonymous caller does not learn the build. Baked into the published GHCR image at build time (`ARG RELAY_REVISION=""` / `ENV RELAY_REVISION=$RELAY_REVISION` in `Dockerfile`, set from `github.sha` by `.github/workflows/publish.yml`); local or development runs without `RELAY_REVISION` (or with an empty/whitespace value) report `revision: "unknown"` |
| `RELAY_BUILD_CACHE_KEEP` | No | `168h` | Docker build cache retention window applied after a successful deploy (`docker builder prune -f --filter until=<value>`). Digits followed by `h` or `m` only (e.g. `90m`, `168h`); an empty value counts as unset, an invalid value logs a warning and uses the default. See [Disk and build cache](#disk-and-build-cache) |

### Environment of hooks, git and docker

The variables above configure the relay process. A process the relay starts (hooks, `command`, `git`, `docker`) gets only these names from the relay's environment, matched exactly:

| Group | Names |
|-------|-------|
| Process and locale | `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `TZ`, `TERM`, `LANG`, `LANGUAGE`, `LC_ALL`, `LC_CTYPE`, `LC_NUMERIC`, `LC_TIME`, `LC_COLLATE`, `LC_MONETARY`, `LC_MESSAGES`, `LC_PAPER`, `LC_NAME`, `LC_ADDRESS`, `LC_TELEPHONE`, `LC_MEASUREMENT`, `LC_IDENTIFICATION`, `XDG_CONFIG_HOME`, `XDG_RUNTIME_DIR`, `SSL_CERT_FILE`, `SSL_CERT_DIR` |
| Proxy | `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`, `http_proxy`, `https_proxy`, `no_proxy`, `all_proxy` |
| SSH and git | `SSH_AUTH_SOCK`, `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_SSH_VARIANT`, `GIT_ASKPASS`, `GIT_TERMINAL_PROMPT`, `GIT_ALLOW_PROTOCOL`, `GIT_SSL_CAINFO`, `GIT_SSL_CAPATH`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_VALUE_<n>`, `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL` |
| Docker | `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG`, `DOCKER_CERT_PATH`, `DOCKER_TLS`, `DOCKER_TLS_VERIFY`, `DOCKER_API_VERSION`, `DOCKER_BUILDKIT`, `DOCKER_DEFAULT_PLATFORM`, `DOCKER_AUTH_CONFIG` |
| Build | `BUILDKIT_HOST`, `BUILDKIT_PROGRESS`, `BUILDX_BUILDER`, `BUILDX_CONFIG`, `COMPOSE_PARALLEL_LIMIT`, `COMPOSE_BAKE`, `COMPOSE_PROGRESS`, `COMPOSE_ANSI` |

Every other variable is dropped. That includes, on purpose: `AUTH_TOKEN`, `PORT`, `APPS_DIR` and every other line kept in the relay's `.env`; `RELAY_*` (`RELAY_BUILD_CACHE_KEEP` still applies, the relay reads it itself) and `NODE_*`; `GIT_DIR`, `GIT_WORK_TREE` and `GIT_INDEX_FILE`, which would redirect every git call; `COMPOSE_FILE`, `COMPOSE_PROJECT_NAME`, `COMPOSE_PROFILES` and `COMPOSE_ENV_FILES`, which are per-app settings (a relay-wide value would win over the app's own `.env`). There is no setting that passes further names through.

**Upgrading.** A variable that a hook, a build or a compose file took from the relay's `.env` no longer reaches it. To see which names that file holds beyond the three relay variables (the command prints names, not values, for `KEY=VALUE` lines):

```bash
grep -vE '^[[:space:]]*(#|$)' "$RELAY_DIR/.env" | sed 's/=.*//' \
  | grep -vxE '[[:space:]]*(export[[:space:]]+)?(AUTH_TOKEN|APPS_DIR|PORT)[[:space:]]*'
```

The command reads only the relay's `.env` file. A variable set in the `environment:` block of the relay's compose file, or in the shell of a relay started without a container, reached the children too; `docker exec agent-relay node -e 'console.log(Object.keys(process.env).join(" "))'` lists the names, without values, that the running relay container has.

For each name that is not in the table, copy the line into the `.env` of the app that needs it (`APPS_DIR/<app>/.env`), where `docker compose` reads it for interpolation and builds. Copy, do not move: the relay's own compose project reads the relay's `.env`, so every `COMPOSE_*` line and every name the relay's compose file references has to stay there, and a line that stays does no harm, because children no longer receive it from the relay. A hook does not load the app's `.env` by itself: have it read the value from there, or set the value in the hook command. A copy there does not help for a git client setting such as `GIT_SSL_NO_VERIFY`, because git does not read that file. Put git settings in git config (`GIT_CONFIG_GLOBAL` and the numbered `GIT_CONFIG_*` variables are passed on) and docker client settings in the docker config.

Of the four dropped `COMPOSE_*` names, `COMPOSE_PROJECT_NAME` and `COMPOSE_PROFILES` take effect from an app's `.env`. `COMPOSE_FILE` and `COMPOSE_ENV_FILES` do not: the relay's own compose calls pass the compose file with `-f` (a hook or a custom `command` that calls `docker compose` without `-f` does read `COMPOSE_FILE` from the app's `.env`), so an app's compose file is chosen with `compose_file` in `.relay.yml`, and `docker compose` takes `COMPOSE_ENV_FILES` only from its environment, so the values of such a file go into the app's `.env`. `COMPOSE_PROJECT_NAME` needs its copy before the first deploy with this version: if the relay's environment sets it, **copy** it into the `.env` of each affected app. When the project name changes, `docker compose up` starts a second project beside the running one, with new, empty named volumes.

An app that relied on the relay's `AUTH_TOKEN`, `PORT` or `APPS_DIR` without a value of its own no longer gets one: `${AUTH_TOKEN}` renders blank with only a `docker compose` warning, and a bare `- AUTH_TOKEN` entry stays unset. The command above leaves out these three names, so before upgrading, search the compose files of your apps for them and set each in that app's `.env`.

On a host where an app compose file referenced `AUTH_TOKEN`, `PORT` or `APPS_DIR`, or where a hook or custom command may have recorded or forwarded its environment, also rotate the relay token (see "Rotating the token" below and [docs/security.md](security.md#environment-of-the-processes-the-relay-starts)).

## Runtime state and troubleshooting

- **Deploy history**: `.relay-history.json` in `APPS_DIR` (on an installer host, the host `APPS_DIR`), newest 100 entries across all apps. Once the relay has read a usable file, or found none, it keeps that history in memory and does not read the file again, so edit it by hand only while the relay is stopped: a change made while it runs, also one that takes away the read permission, is replaced by the next write. Each write is atomic: the relay writes a uniquely named temp file next to it and renames that over the file, so a crash or kill mid-write leaves the previous file intact (a leftover temp file is removed best effort). Only a missing file is an empty history. A file that is there but cannot be used when the relay reads it (no read permission, a directory or another read error at that path, invalid JSON, or JSON that is not a list of entries with an `id`) is not written, renamed over or removed by the relay. While it stays like that, every finished deploy or rollback is reported with its outcome plus a `historyWarning` naming the app and the cause (the error code, `invalid JSON` or `not a list of entries`), the relay logs a warning that names the file, and `GET /api/deploys` and `recentDeploys` are empty. The entries of that time are not kept in memory either, so they are missing from the history also after the repair. To repair, restore the permission or fix the content; or move the file aside (keep it if you want its old entries) and the history starts empty. The relay reads the file again on the next request, so no restart is needed. Put a file you moved aside back, or merge its entries into the new one, only while the relay is stopped: a relay that has read the path as missing keeps that empty history in memory and writes a fresh file with the next deploy. A start-up `interrupted` record counts an unusable file as not recorded and keeps its marker; restart the relay after the repair to record it. A caller waits at most 10 s for a history write to settle; reaching that limit ends the wait, not the write, which still lands whenever it settles unless it then fails (writes stay queued one after another, so a write that settles loses or doubles no record; a write that fails after the limit is logged and leaves its record in memory only until the next history write succeeds). A finished deploy or rollback is reported with its outcome as usual and only logs a warning that the record is not on disk yet; the record is in the history the running relay serves in the meantime. A history write that fails outright (not the 10 s limit) also keeps the outcome: the answer, over HTTP plain and stream and over MCP, adds a top-level `historyWarning` naming the app and the error code, and logs the full error; the record stays in memory and is written by the next successful write, and a relay restart before that write loses it: the next start records nothing for the operation, unless the removal of its marker failed or had not settled, in which case it records an `interrupted` entry; the warning is never stored in the file. A start-up `interrupted` record still counts a failed write as not recorded, so its marker is kept. A read of the file has no such limit.
- **Deploy and rollback marker**: `.relay-deploy-<app>.<uuid>.json` in `APPS_DIR`, one small file per deploy or rollback that is running (app, commit before, start time, first mutating phase, `kind`: `deploy` or `rollback`, and an `id`). A deploy writes it after its pre-pull preflight has passed and before the first step that changes anything; a rollback writes it right before `git reset --hard`, so a rollback that fails earlier (unknown app, unknown commit, invalid ref, lock conflict) writes none. Both remove it when the operation ends, by whatever path (success, a blocked preflight, a thrown error). A marker is therefore only ever on disk during a deploy or rollback, after the relay died during one, or while a removal of a finished operation's marker has not settled. On the next start the relay records each marker it finds as an `interrupted` entry in the deploy history (`triggeredBy: startup-reconcile`) carrying `kind: "deploy"` or `kind: "rollback"`, deletes the marker and logs a `[relay] deploy of <app> ... never finished` or `[relay] rollback of <app> ... never finished` warning. `kind` and the internal `markerId` appear only on such start-up `interrupted` entries; every entry for an operation that ran to an outcome carries neither. The invariant is that a marker stands on disk only while its operation runs, after the relay died during it or while its removal has not settled, that it is deleted only once its entry is durable in the history file, and that the history holds at most one entry per marker `id`: a relay that died between writing the entry and deleting the marker does not record the same operation twice at the next start. When you see such an entry, the app may be on the old commit, the new one or half-way: check its checkout (`git status`, `git log`) and its containers, then deploy again or roll back by hand. This covers only an operation the relay died in. An operation that finishes inside a living process releases its marker when it returns and its outcome is recorded afterwards by the HTTP route or MCP tool, not from the marker; a relay crash in the short window between the marker going away and that record leaves no entry, for deploys as for rollbacks. A marker that cannot be parsed is logged with `[relay] ignoring unreadable deploy marker <path>` and left in place at every start until you remove it by hand; a marker whose history entry cannot be written is left and retried at the next start. If the marker cannot be written (an unwritable `APPS_DIR`), the deploy or rollback still runs and the relay logs a warning, but a crash during it is then not recorded. A caller waits at most 10 s for a marker write or removal to settle; reaching the limit ends the wait, not the write. A write that does not settle in time warns that a crash during it may not be recorded, and a write that fails after its limit is logged with its cause as well; a removal that does not settle in time logs that the next start may record the operation as interrupted and releases the operation lock. A removal at start-up that does not settle in time is only logged: the entry is already in the history, so the next start does not record it a second time. Removal waits for the marker write to settle first, so a write that lands after its limit is still cleaned up and does not leave a finished operation marked.
- **Self-update state**: `.relay-self-update.json` in `APPS_DIR`, written by `POST /api/self-update` (`status`: `in_progress`, `succeeded`, `unverified`, `failed`, or `refused`). When the recreated relay starts up (or serves `GET /api/self-update`), it reconciles an `in_progress` record: `succeeded` once `RELAY_REVISION` matches `targetRevision`; `failed` with the helper container's exit code and log tail when the helper exited non-zero, or when it exited 0 but the relay still runs the old revision (compose recreated nothing); `unverified` when the helper exited 0 and the target image carries no revision label; `failed` after 10 minutes without a helper outcome (a helper that is still running keeps the record `in_progress` until it exits). The helper container is kept after it exits (label `agent-relay.self-update-helper=true`) so its outcome stays inspectable; finished helpers are removed at the start of the next self-update, running ones are left alone.
- **Concurrency**: deploys (`deploy`) and rollbacks (`rollbackApp`) run side by side as before; a relay self-update (`prepareSelfUpdate`) holds the in-memory operation lock (`src/deploy/engine.ts`) exclusively. A self-update requested while any deploy or rollback runs, and a deploy or rollback requested while a self-update runs, return `409 Conflict`. The relay does not serialize deploys or rollbacks of the same app: do not start two deploys, or a deploy and a rollback, for the same app at once.
- **Upgrading an installer install**: either trigger `POST /api/self-update` (authenticated with `Bearer <AUTH_TOKEN>`, or via `deploy-panel`'s one-click `Update relay` button), which inspects the relay container's `com.docker.compose.*` labels, reads the compose file on the host through the Docker daemon (a short-lived `--network none` container of the relay's own image with the compose directory bind-mounted read-only, so the directory does not need to be mounted into the relay), refuses when the relay was started with an env file other than `<working_dir>/.env` (the helper could not reproduce those variables), refuses unless the compose file's `image:` is exactly the requested `ghcr.io/lannguyensi/agent-relay:<tag>` (the installer pins `:latest`, so request the default tag), pulls `ghcr.io/lannguyensi/agent-relay:<tag>`, returns `202 Accepted`, and spawns a detached helper container (`--entrypoint docker`, `/var/run/docker.sock` and the compose working directory mounted `:ro`) to run `docker compose -p <project> -f <file> up -d <service>`; or run `docker compose pull && docker compose up -d` in `RELAY_DIR` over SSH. If a self-update fails or the new container does not become healthy, recover via `deploy-panel`'s SSH `Update Relay Image` flow (`POST /api/servers/:id/update-relay-image`) or `docker compose pull && docker compose up -d` on the host.
- **Rotating the token**: edit `AUTH_TOKEN` in `$RELAY_DIR/.env`, then run `docker compose up -d --force-recreate` in `RELAY_DIR`. Re-running `install.sh` keeps the existing token.

### Backup and restore

State that is not recoverable by re-running the installer or redeploying apps:

- **`$RELAY_DIR/.env`**: holds the `AUTH_TOKEN` every API and MCP caller authenticates with; without a backup you must rotate the token in every client. Keep its mode `600`.
- **Each app's `.env` under `APPS_DIR`**: `APPS_DIR/<app>/.env`, written by `PUT /api/apps/:name/env` (mode `600`), holds that app's secrets; the relay reads it back with `GET /api/apps/:name/env`. A backup that skips these files loses every app's secrets, and a rebuilt host without them starts each app with none of its environment. Restore each to its own path under `APPS_DIR`, again mode `600`.
- **Deploy history**: `.relay-history.json` in `APPS_DIR` (on an installer host, the host `APPS_DIR`; see the first bullet above). A lost file loses the deploy/rollback log and the correlation ids stored in it.
- **Greenfield installs only: `/opt/traefik/acme.json`**: the Traefik ACME account key and issued certificates, mounted from the Traefik directory `install.sh` uses. Keep it mode `600` (a file readable by others makes Traefik skip the ACME resolver). Losing it forces a re-issue of every certificate on the next rebuild, and re-issuing repeatedly can hit the certificate authority's rate limits, so restoring the file is what keeps TLS coming back promptly.

Restore: copy each file back to its path (each app's `.env` to its own directory under `APPS_DIR`), then `docker compose up -d` (for a fresh host, restore `$RELAY_DIR/.env` before the first `install.sh` run, which reuses an existing token). Keep every `.env` at mode `600` after restoring it.

### Rolling back to a specific image

Use this when the build currently running has regressed and you need the relay to run one specific published build: a `main-<sha>` image (one per published merge to `main`) or a semver release image. This is the hand-edit escape hatch over SSH; while the compose file is pinned, relay self-update stays refused (below), so updates flow only through this file until you return to `:latest`.

1. Pick the tag. `.github/workflows/publish.yml` pushes to `ghcr.io/lannguyensi/agent-relay`: `main-<sha>` for every publish from `main` (a merge that changed no image input has none), `<version>` and `<major>.<minor>` for every `v*` release tag (for example `0.8.0` and `0.8`), and `latest` for the newest publish from `main`. The tag list is on the package's Versions page, [github.com/users/LanNguyenSi/packages/container/agent-relay/versions](https://github.com/users/LanNguyenSi/packages/container/agent-relay/versions).
2. On the relay host, edit the `image:` line of the compose file `install.sh` wrote, `$RELAY_DIR/docker-compose.yml` (`/opt/agent-relay` for a root install, `$HOME/.local/share/agent-relay` for a non-root one), changing `image: ghcr.io/lannguyensi/agent-relay:latest` to `image: ghcr.io/lannguyensi/agent-relay:main-<sha>` or `image: ghcr.io/lannguyensi/agent-relay:<version>`. The service is named `relay`; change nothing else.
3. Pull and recreate in `RELAY_DIR`:

   ```bash
   docker compose pull && docker compose up -d
   ```

4. Verify the rollback answers and is the build you expect. The public `/health` answers `status` alone, so read the build commit SHA from `GET /api/health`: it needs the bearer token, and a `main-<sha>` image reports that SHA. Run the request inside the container so the token is read from the container's own environment and never appears in the host's command line, shell history or output:

   ```bash
   docker exec agent-relay node -e 'const p=(process.env.PORT||"").trim()||8222;fetch("http://127.0.0.1:"+p+"/api/health",{headers:{authorization:"Bearer "+process.env.AUTH_TOKEN}}).then((r)=>{if(!r.ok)throw new Error("HTTP "+r.status);return r.json()}).then((j)=>console.log(j.revision))'
   ```

   The container gets `PORT` and `AUTH_TOKEN` from `$RELAY_DIR/.env` (`install.sh` writes both there, `PORT`'s value taken from `RELAY_PORT`, default 8222), so the command also works on an install with a custom port; a `PORT` that is unset, empty or only spaces, tabs, CR or LF probes `8222`, which is what the relay itself does with it (a `PORT` of other whitespace, such as a no-break space, is not blank and stops the relay at start-up, so a running container never has one). The command prints only the revision; a refused request (a wrong or rotated token answers 401) fails with `HTTP <status>` instead of printing `undefined`.

**Self-update refuses while the image is pinned.** `POST /api/self-update` (deploy-panel's `Update relay` button sends the default request, which means the `latest` tag) refuses with `SelfUpdateRefusedError` (HTTP 422) unless the compose file's `image:` is exactly the requested `ghcr.io/lannguyensi/agent-relay:<tag>` (the exact-match check in `src/deploy/self-update.ts`), so a hand-pinned compose makes every default request fail and the button shows the refusal. This is deliberate: compose would recreate the relay from the pinned image, not from the requested one, so pulling and reporting success would be wrong. The self-update tag allowlist accepts only `latest` and `main-<sha>`, so a semver pin can never be requested through self-update at all; move between pinned images with this section.

**Returning to `:latest`.** Edit the `image:` line back to `image: ghcr.io/lannguyensi/agent-relay:latest`, then run `docker compose pull && docker compose up -d` in `RELAY_DIR` again. Alternatively re-run `install.sh`: it rewrites the compose file with the `:latest` image line (the `.env` token is kept, hand-edited compose content is overwritten, see step 5 of the installer list).

## Deploy lifecycle

Each app on the VPS is a git repo with a `docker-compose.yml` and a `.relay.yml`. The default flow:

1. **Deploy.** pre-flight checks (pre-pull) -> `pre_update` commands (from the `.relay.yml` committed in the checked-out commit) -> `git pull` of the commit `origin` has for the branch, fast-forward only -> re-read `.relay.yml` from the pulled commit -> pre-flight checks (post-pull) -> `docker compose build` -> `docker compose up -d` -> `post_update` commands. Before all of these, the relay reads the commit the deploy starts from, the target of an auto-rollback (`git rev-parse HEAD`, under the 30 s read-query limit). If that read yields no commit (git answers with an error or prints nothing, or the read is cut off by the time limit or the 16 MiB output limit), the deploy fails at the step `read commit`, whose output names the cause (git's own message, bounded and escaped, or the limit), and nothing is run or pulled; this holds with `command` too, whether or not `rollback` is on, and with `force`. The `git pull` step only moves the checkout forward, to the commit `git ls-remote origin refs/heads/<branch>` returns for it. It fails when `origin` has no such branch or does not answer the lookup within 5 s (the 5 s apply to the lookup itself, which can wait behind other lookups before it starts), when the checkout cannot be fast-forwarded to that commit (it has commits the branch lacks), and when that commit is behind the checkout (use the rollback to go back); `force` does not change this. [docs/security.md](security.md#relayyml-shell-exec-trust-boundary) lists the cases and the git options.
2. **Health check.** Each attempt first lists the running services with a read-only `docker compose ps --services --status running`, bounded by the shared 30 s read-query limit (`COMPOSE_QUERY_TIMEOUT_MS`). If a daemon accepts the connection but never answers, that list hits the 30 s limit (a `docker compose` that ignores the SIGTERM sent then is killed with SIGKILL 10 s later). A list cut off by the limit, or by the 16 MiB per-stream output limit, counts as one failed attempt with nothing probed (a cut-off service name is never probed), the loop waits its normal interval and retries, and a later attempt that does get a list can still pass. When the last attempt ended that way the step's failure output names the limit it hit rather than reporting that no running service was reachable to probe. In-container probe: for each running compose service, `docker compose exec` runs a `node -e` fetch against `http://localhost:<port><health>` -- the port comes from `health_port`, or a fixed candidate list (3000, 3001, 4000, 5000, 8000, 8080). Up to `health_retries` attempts (default 5), `health_interval_seconds` apart (default 5 seconds), both set per app in `.relay.yml`; the first service/port that responds OK passes. At least one running service image must therefore include Node.js 18 or later (global `fetch`); an app without Node.js in any service fails every health check. On final failure, the step's `output` carries the last probe's HTTP status (or fetch error) and a capped tail of `docker compose logs` from the running service(s) -- operators should be aware that runtime app-container log content lands in the deploy record's step output, not just a pass/fail summary. No redaction is applied to that log tail.
3. **Auto-rollback.** When the re-read `.relay.yml` is invalid or not committed in the pulled commit, or `compose build`, `compose up`, a `post_update` command or the health check fails, the relay runs `git reset --hard` to the previous commit. It then reruns the two `APPS_DIR` checks (`apps_root_mount_congruence`, `compose_bind_mount_sources_exist`) and the compose drift check (`compose_drift`) and rebuilds and restarts only if all three pass. Auto-rollback restores the code and rebuilds, but it runs no `pre_update` or `post_update` command and reverses nothing a `post_update` command already did, so a database migration a `post_update` step applied stays applied after the rollback and the restored old code runs against the migrated database. Keep schema changes backward compatible (expand/contract: add in one release, remove in a later one) or make each migration rollback-safe. After the restart the relay health-checks the rolled-back stack with the same probe as step 2, using the pre-pull `.relay.yml` (`health`, `health_port`, `compose_file`), and records the result as the step `rollback: health check`. If that check fails, the step has status `failure` and its `output` starts with `ROLLBACK UNHEALTHY` and says the site may be down, followed by the last probe and the container-log tail; the old version may not be serving; check it as a possible outage. A rollback that was blocked, or whose build or restart failed, runs no health check. The deploy result is `success: false` in every case. The `rollback` value from the pre-pull `.relay.yml` decides whether this runs at all. A failed `pre_update` or `git pull` does not roll back, and neither does a deploy blocked by the post-pull pre-flight. In the blocked case the checkout stays at the new commit while the containers keep running the old image. **Uncommitted changes in the app checkout are lost when a forced deploy rolls back:** the rollback runs `git reset --hard` (`src/deploy/engine.ts`), and a deploy requested with `force` is not gated on a failed `git_clean` preflight (it is non-critical, `src/deploy/preflight.ts`), so the uncommitted work is discarded with it. Commit or remove the changes before forcing a deploy.

**Submodules.** The relay neither inspects nor updates submodules. A pull that moves a submodule pointer leaves the submodule directory at its old commit, and the `git_clean` pre-flight check does not report a changed submodule. The relay's pull also does not autostash: a `merge.autoStash` or `rebase.autoStash` setting has no effect on it. [docs/security.md](security.md#relayyml-shell-exec-trust-boundary) says why no container may write a submodule directory.

**Compose file drift.** The compose file that `docker compose build` reads is the one in the working tree, which a container with a bind mount of the checkout can rewrite after the pull. The post-pull pre-flight (and the rollback pre-flight, after its `git reset --hard`) therefore runs `compose_drift`: it compares that file with the file at the checked-out commit, just before the build.

- **Tracked and equal**: passes.
- **Tracked and different, missing, or no longer a regular file**: refused (critical), the deploy is blocked before `compose build`, and `force` does not override it. Review it with `git diff -- <compose_file>` in the app directory, then commit the change or restore the file (`git checkout -- <compose_file>`), then deploy again.
- **Different in line endings only** (CRLF against LF, what a checkout with `core.autocrlf` or an `eol` attribute writes): passes, with a `WARNING:` line that names the line endings.
- **A symlink on the compose path that is not the committed one** (a tracked directory replaced by a symlink, a symlink nobody committed, a committed symlink that points elsewhere, was removed or was replaced by a directory): refused (critical), and `force` does not override it. `git status` in the app directory shows the change; commit it or restore the committed state.
- **Not tracked at the commit, or outside the app checkout** (a gitignored host-specific compose file, a sibling-app path, a committed symlink that leads out of the checkout): cannot be compared; the deploy goes on and the pre-flight output carries a `WARNING:` line.
- **git fails** (no commit, not a repository, dubious ownership, a timeout): refused, the message names the kind.

The commit decides the comparison, never the working tree. A committed symlink is allowed while the working tree holds the same link, whether it stands for a directory on the compose path or for the compose file itself: the check follows it by its committed link text and compares the committed file the path stands for. A compose file that is a committed symlink is therefore compared through its target: an edited, deleted or non-regular target is drift, a target differing only in line endings gets the warning above, and a target that is not tracked at the commit gets the not-tracked warning. A target that is itself a committed symlink is followed the same way, and one compose path may pass through at most 8 links in total (directory links and file links together); a longer path, or links that close a loop, is refused because there is then nothing to compare. The line-ending case is decided on the bytes the check has read, without asking git, so nothing in the checkout (`.gitattributes`, git configuration) changes what passes. A checkout that rewrites the compose file in any other way (an `ident`, `working-tree-encoding` or `filter` attribute on it) is refused as drift even though `git status` is clean and `git diff` shows nothing; take that attribute off the compose file. Not covered: a deploy with a custom `command` (the check runs before the command, and what the command builds itself is not checked), docker's own read of the file after the check, what the compose file pulls in, the project `.env` that docker compose reads to interpolate variables in the compose file (it is host-managed, and the relay's env API writes it), and the environment of the relay process. See [docs/security.md](security.md#relayyml-shell-exec-trust-boundary) for the boundary.

`.relay.yml` is re-read **after** `git pull` on purpose, and from the pulled commit, not from the file in the working tree: a commit that *fixes* a broken `.relay.yml` lets the deploy through, instead of pre-flight gating on the stale pre-pull copy. Every `.relay.yml` a deploy or rollback acts on is read from a commit, so the file must be committed; an untracked or uncommitted one fails the deploy before any hook runs. Full rationale in [docs/security.md](security.md#why-relayyml-is-re-read-after-git-pull).

The first diagram traces the default deploy path through `deploy()` in `src/deploy/engine.ts` and shows every exit: blocked by pre-flight, failed without rollback, auto-rollback, or success. A `.relay.yml` with `command` takes a separate path (pre-flight, the command, re-read `.relay.yml`, health check, auto-rollback) that it does not show.

```mermaid
flowchart TD
    A["deploy()<br/>engine.ts"] -- "commit not read" --> FAIL
    A --> B["pre-pull pre-flight<br/>git_clean, git_remote_reachable,<br/>apps_root_mount_congruence"]
    B -- "fail" --> BLK["blocked<br/>tree unchanged"]
    B -- "pass" --> D["pre_update commands"]
    D -- "fail" --> FAIL["deploy failed<br/>no rollback"]
    D -- "pass" --> E["git pull"]
    E -- "fail" --> FAIL
    E -- "pass" --> F["re-read .relay.yml"]
    F -- "invalid" --> RB["auto-rollback"]
    F -- "valid" --> G["post-pull pre-flight<br/>compose_file_exists, health_defined,<br/>containers_running, traefik_labels,<br/>compose_bind_mount_sources_exist,<br/>compose_drift"]
    G -- "fail" --> BLK2["blocked<br/>tree at new commit,<br/>containers unchanged"]
    G -- "pass" --> H["compose build,<br/>compose up -d"]
    H -- "fail" --> RB
    H -- "pass" --> P["post_update commands"]
    P -- "fail" --> RB
    P -- "pass" --> J["health check<br/>retries (default 5)"]
    J -- "pass" --> SUC["deploy succeeded"]
    J -- "fail" --> RB
```

The second diagram shows the auto-rollback itself, which runs with the pre-pull `.relay.yml`, is gated by the two `APPS_DIR` checks and the compose drift check and ends with a health check of the restored stack.

```mermaid
flowchart TD
    RB["auto-rollback<br/>pre-pull .relay.yml"] --> Q{"rollback: true?"}
    Q -- "no" --> SKIP["rollback skipped"]
    Q -- "yes" --> R1["git reset --hard commitBefore"]
    R1 -- "fail" --> STOP["rollback stopped<br/>running containers left as they are"]
    R1 -- "ok" --> R2["rollback pre-flight<br/>apps_root_mount_congruence,<br/>compose_bind_mount_sources_exist,<br/>compose_drift"]
    R2 -- "fail" --> RBLK["rollback blocked<br/>running containers left as they are"]
    R2 -- "pass" --> R3["compose build"]
    R3 -- "fail" --> STOP
    R3 -- "ok" --> R4["compose up -d"]
    R4 -- "fail" --> STOP
    R4 -- "ok" --> R5["rollback health check<br/>pre-pull health, health_port"]
    R5 -- "pass" --> RHEALTHY["rolled back, healthy<br/>deploy still failed"]
    R5 -- "fail" --> RDOWN["ROLLBACK UNHEALTHY<br/>site may be down"]
```

## Disk and build cache

Every relay deploy builds its app image on the host through docker, and the
build cache only ever grows: on a host that deploys often it becomes one of
the largest consumers of the disk. After a deploy turns `success` (the
default flow and the `command` flow alike), the relay runs the
build-cache-only prune:

```sh
docker builder prune -f --filter until=<window>
```

This reclaims only build-cache layers older than the window; built images,
containers, volumes and anything running are never touched. Recent layers
are kept, so the next deploy's incremental build still hits cache. The
first build after a prune is slower than an incremental one because the
pruned layers are rebuilt.

- **Window:** env `RELAY_BUILD_CACHE_KEEP`, default `168h` (one week). Only
  a duration docker understands is accepted: digits followed by `h`
  (hours) or `m` (minutes), e.g. `90m` or `168h`. An empty value counts as
  unset, and an invalid value (say `7d`) logs a warning in the relay log
  and falls back to the default; the prune never runs with a value docker
  would reject.
- **Best effort:** the prune's outcome never changes the deploy result,
  never fails a deploy and never triggers a rollback. It is recorded as
  the step `build cache prune` with its own status (`success`, `failure`
  or `skipped`), and a successful run's output carries docker's `Total
  reclaimed space: ...` line.
- **Added latency:** the prune runs inside the deploy, after the health
  check, so a successful deploy takes longer than before by however long
  `docker builder prune` needs, up to its fixed 120 s timeout (killed at
  that timeout and recorded as a `failure` step, the deploy still ends
  `success`). The timeout is not `step_timeout_seconds`, which governs the
  build and hook steps, and is not configurable.
- **Skipped while busy:** while another operation (deploy, rollback or
  relay self-update) holds the shared operation lock, the prune is skipped
  (step output `skipped: another operation active`) so a concurrent build
  keeps its fresh layers. A skipped prune simply waits for the next
  successful deploy.
- **No prune after a failed deploy or a rollback:** only a deploy that
  ended `success` runs it.

The existing cache on a host is untouched by this (the prune only ever
runs after successful deploys); clear it once on the host with a one-off
`docker builder prune -f -a`.

### Small VPS

Every relay deploy builds its app image on the host through docker (see
[Disk and build cache](#disk-and-build-cache)), and an app build can use a
lot of memory, more than a small machine has. On a 1 to 2 GB VPS: add swap
so a build peak does not take the relay or the running apps down with it,
cap the app with `mem_limit` in the app's own compose file, and run one
deploy at a time, because the relay does not serialize deploys of different
apps (see [Runtime state and troubleshooting](#runtime-state-and-troubleshooting))
and concurrent builds compete for the same memory.
