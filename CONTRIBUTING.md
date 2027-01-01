# Contributing to agent-relay

Thanks for your interest. agent-relay is a VPS deployment relay for AI agents, run via Docker.

## Issues

- Bug reports: include repro steps, expected vs. actual, the relay command path (HTTP API or MCP), and Docker / Node version where relevant.
- Feature requests: describe the use case before the proposed shape.

## Pull Requests

1. Fork, branch off `main` (e.g. `feat/<scope>`, `fix/<scope>`).
2. Keep changes scoped where possible.
3. Run the local checks:

   ```bash
   npm install
   npm run build
   npm run lint
   npm test
   ```

   When `install.sh` changes, also run `docker run --rm -v "$PWD:/mnt" -w /mnt koalaman/shellcheck:v0.10.0 install.sh` and `npx bats@1.11.1 test/`, as CI does.

4. For deployment-path changes, dogfood against a real VPS target (or against the example compose file `docker-compose.prod.example.yml`) before submitting.
5. Open the PR with a clear summary, motivation, and test plan.

## Dev Setup

```bash
git clone https://github.com/LanNguyenSi/agent-relay.git
cd agent-relay
npm install
npm run build
npm test
```

For the deployed flavor: see `Dockerfile` and `docker-compose.prod.example.yml`.

## Architecture

The module map below shows how a request travels from the entry point to the subprocesses the deploy and status paths run and the files the relay writes. Paths are relative to `src/`.

- HTTP entry and auth: `index.ts` picks the server by `RELAY_ROLE` and binds the address and port; `server.ts` (full role) sends `/mcp` to the MCP transport after a bearer check and everything else to the Hono app, which serves the public `GET /health` and mounts `api/routes.ts` behind bearer middleware. `GET /api/system` reads `services/system.ts`, which starts its own fixed commands without a shell (`free` and `df` on Linux, `vm_stat` on macOS, 5 s timeout each), never through `execSync`, which would block the event loop; the CPU value comes from `readCpuUsage()` in `services/cpu.ts`, which compares two samples instead of parsing `top`. `metrics-server.ts` (metrics role) serves only `/health`, `/api/health` and `/api/system` and imports nothing from `deploy/`, `mcp/` or the app services; keep it that way.
- MCP: `mcp/server.ts` defines the 5 tools on top of the same services.
- Services: `services/apps.ts` (app lookup, deploy, rollback, logs, status), `services/env.ts` (per-app `.env`), `services/history.ts` (deploy history), `services/upstream.ts` (remote head lookup).
- Deploy: `deploy/engine.ts` (the deploy flow), `deploy/preflight.ts` (pre-flight checks), `deploy/exec.ts` (runs `git`, `docker` and `/bin/sh` as subprocesses).
- Config: `config/env.ts` (process environment), `config/auth.ts` (bearer token check for both `/mcp` and `/api`), `config/relay.ts` (`.relay.yml` schema and loading).

```mermaid
flowchart TD
    IDX["index.ts"] --> SRV["server.ts<br/>createRelayServer"]
    SRV -->|"/mcp, bearer check"| MCP["mcp/server.ts"]
    SRV -->|"other paths"| HONO["Hono app"]
    HONO -->|"/api, bearer middleware"| ROUTES["api/routes.ts"]
    ROUTES --> APPS["services/apps.ts"]
    ROUTES --> ENVSVC["services/env.ts"]
    ROUTES --> HIST["services/history.ts"]
    ENVSVC --> EF[("app .env")]
    HIST --> HF[("APPS_DIR/.relay-history.json")]
    MCP --> APPS
    MCP --> HIST
    ENVSVC -->|"safeAppDir"| APPS
    APPS --> ENGINE["deploy/engine.ts"]
    APPS --> PRE["deploy/preflight.ts"]
    APPS --> UP["services/upstream.ts"]
    APPS --> EXEC["deploy/exec.ts"]
    ENGINE --> PRE
    ENGINE --> EXEC
    PRE --> EXEC
    UP --> EXEC
    EXEC --> SUB["git, docker, /bin/sh"]
```

## Style

Match the surrounding code. Prefer small, reviewable diffs.
