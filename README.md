# agent-relay

AI-driven VPS deployment relay: an MCP server and HTTP API that lets Claude Code (or any MCP client) and [deploy-panel](https://github.com/LanNguyenSi/deploy-panel) deploy, rollback, and monitor Docker Compose apps, without ever opening an SSH session.

```
                         AUTH_TOKEN gate
                               |
                               v
[Claude Code]   --MCP-->  +------------+   --git pull--> [Your Apps]
                          |            |   --compose -->  (Docker
[deploy-panel]  --HTTP--> | agent-relay |  --health  -->   Compose
                          |            |   --rollback->   under
[uptime probe]  --GET --> +------------+                  APPS_DIR)
                /health (no auth)
```

## Overview

`ssh root@vps && docker compose up -d` has no place for an AI agent: `ssh` needs a private key and a TTY, and it validates nothing before or after the deploy. agent-relay replaces it with a single daemon, one auth token, and one HTTP/MCP surface: pre-flight checks before and after `git pull`, an automatic rollback when the re-read `.relay.yml` is invalid or the build, start, a `post_update` command or the health check fails after `git pull`, and a deploy history. It runs on the VPS itself, alongside the apps it deploys.

## Key features

- Runs pre-flight checks before and after `git pull`, split into a pre-pull phase and a post-pull phase; see [Deploy lifecycle](docs/operations.md#deploy-lifecycle) for which checks run in each phase.
- Automatic rollback to the previous commit when the re-read `.relay.yml` is invalid or `docker compose build`, `docker compose up`, a `post_update` command or the post-deploy health check fails; see [Deploy lifecycle](docs/operations.md#deploy-lifecycle) for the full flow and diagram.
- Deploy history: the last 100 deploys (across all apps), with commit before/after, status, duration, and trigger source.
- One bearer token secures both the HTTP API and the 5 MCP tools.
- Centralized management of multiple VPS targets from [deploy-panel](https://github.com/LanNguyenSi/deploy-panel).

## Quick start

On a fresh x86_64 (amd64) Ubuntu/Debian VPS, as root via sudo (the installer installs Docker if missing; it needs the Compose v2 plugin):

```bash
d="$(mktemp -d)" &&
curl -fsSL https://raw.githubusercontent.com/LanNguyenSi/agent-relay/main/install.sh -o "$d/install.sh" &&
sudo RELAY_DOMAIN=relay.example.com \
     TRAEFIK_EMAIL=you@example.com \
     bash "$d/install.sh"
```

When this resolves to `greenfield` (port 80 free), the relay port (8222) is also published as plain HTTP: on `127.0.0.1` when a TLS route exists (`RELAY_DOMAIN` with `TRAEFIK_EMAIL` or `TRAEFIK_CA=self-signed`), on all host interfaces otherwise, and on `RELAY_BIND` when you set it; see [docs/security.md](docs/security.md#api-authentication).

> Env vars must be set on the `sudo` line, not before `curl`: the pipe binds them to the download, not to the `bash` that runs the script. If your sudoers strips command-line variables, `export` them and use `sudo -E`, or run as root directly.

For a loopback, no-TLS install without a domain, set `RELAY_MODE=port-only`:

```bash
d="$(mktemp -d)" &&
curl -fsSL https://raw.githubusercontent.com/LanNguyenSi/agent-relay/main/install.sh -o "$d/install.sh" &&
sudo RELAY_MODE=port-only bash "$d/install.sh"
```

The installer prints a generated `AUTH_TOKEN` on success. It also supports a non-root install for users in the `docker` group; see [docs/operations.md](docs/operations.md#non-root-install) for the requirements, and [docs/operations.md](docs/operations.md#apps_dir-hostcontainer-contract) for the `APPS_DIR` host/container contract the installer enforces (the relay runs `docker compose` from inside its container, and the docker daemon resolves bind mounts against the host's `/apps`, so it must be the same directory as `APPS_DIR`).

## Metrics only

To watch a machine without deploying to it, start the relay with `RELAY_ROLE=metrics` and `LISTEN_HOST=<private address>`: it then serves its health and host metrics and nothing else, without Docker or git. See [docs/metrics-role.md](docs/metrics-role.md) for macOS and Windows setup.

## Usage

Every write goes through the same bearer token, over HTTP or MCP:

```bash
curl -X POST -H "Authorization: Bearer $AUTH_TOKEN" \
  https://relay.example.com/api/apps/my-app/deploy
```

That call runs, in order: pre-flight checks (pre-pull), `pre_update` commands, `git pull`, pre-flight checks (post-pull), `docker compose build`, `docker compose up -d`, `post_update` commands, and the health check, for the app named `my-app`. The MCP tool `relay_deploy` does the same thing over `/mcp`. The full HTTP API, the 5 MCP tools, and the `.relay.yml` each app needs to ship are in [docs/integration.md](docs/integration.md).

## Documentation

- [docs/architecture.md](docs/architecture.md): the modules of `src/` and their call direction, what state the relay keeps, its trust boundaries and what it never does.
- [docs/operations.md](docs/operations.md): installing on a VPS, install modes, running locally, the deploy lifecycle, runtime env vars.
- [docs/integration.md](docs/integration.md): `.relay.yml` config reference, the HTTP API, the 5 MCP tools.
- [docs/security.md](docs/security.md): the auth model, the shell-exec trust boundary, public vs authenticated endpoints.
- [docs/metrics-role.md](docs/metrics-role.md): the metrics-only role, its setup on macOS and Windows.
- [CONTRIBUTING.md](CONTRIBUTING.md): issue and PR process, dev setup, style.
- [deploy-panel](https://github.com/LanNguyenSi/deploy-panel): web UI for managing servers and deployments.

## Development and contributing

Requires Node.js 20.19+, 22.13+ or 24+ for development (CI uses Node 22).

```bash
npm install
npm run build
npm run lint
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the PR process, issue guidelines, and dogfooding a deployment-path change against a real VPS or `docker-compose.prod.example.yml`.

## License

[MIT](LICENSE)
