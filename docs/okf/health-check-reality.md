---
type: module
title: Health check reality — the wired inline check (divergence resolved)
description: >-
  The deploy path runs engine.ts's inline runHealthCheck (5 attempts and a
  5 s delay by default, tunable per app in .relay.yml, docker compose exec + node -e fetch inside each service
  container, hardcoded ports unless health_port is set). The formerly
  documented divergence, a fully tested but never-imported
  exponential-backoff module in src/deploy/health.ts, was resolved in PR #71
  by deleting health.ts and its test as dead code. The behavior is described
  in docs/operations.md's Deploy lifecycle section; README.md keeps only a
  pointer to it.
tags: [health-check, dead-code, docs-drift, deploy]
timestamp: 2026-12-25T17:45:06Z
sources:
  - src/deploy/engine.ts
  - docs/operations.md
---

# Health check reality — the wired inline check (divergence resolved)

## `engine.ts`'s inline `runHealthCheck` — what gates every deploy

`runHealthCheck` (`engine.ts`, called from both `defaultFlowDeploy` and
`customCommandDeploy`, and again from `rollbackIfEnabled` after a rollback's
`compose up`, as step `rollback: health check`, against the pre-deploy config)
is the only health check that runs during a deploy:

- **Retry count and delay per app, flat**: `maxRetries` is `.relay.yml`
  `health_retries` (1-30, default `HEALTH_CHECK_RETRIES_DEFAULT` = 5) and the
  pause between attempts is `health_interval_seconds` (1-60, default
  `HEALTH_CHECK_INTERVAL_SECONDS_DEFAULT` = 5 s, `engine.ts` `healthRetryDelayMs`),
  no exponential backoff. The
  module-level `setHealthCheckRetryDelayMsForTests` setter (called from tests
  alone) wins over the config when set, and `delayMs` does not read `NODE_ENV`.
- **No direct HTTP fetch from the relay process.** Each attempt lists the
  compose project's running services (`docker compose -f <compose_file> ps
  --services --status running`), then for each service tries each candidate
  port — `config.health_port` if set, otherwise the hardcoded list
  `[3000, 3001, 4000, 5000, 8000, 8080]` — by running `docker compose exec
  -T <service> node -e <fetch snippet>`, so the probe runs **from inside the
  service's own container**. The first `exitCode === 0` wins; after
  exhausting every service/port combination `maxRetries` times, it reports
  failure.
- **Three limits on a single attempt**: the read-only service list
  (`docker compose -f <compose_file> ps --services --status running`) is
  bounded at 30 s (`COMPOSE_QUERY_TIMEOUT_MS`, shared with the other read-only
  compose and git queries; passed at
  `engine.ts:750#"const services = await runExec("`) so a daemon that accepts the
  connection but never answers costs one 30 s attempt (up to 10 s longer when
  `docker compose` ignores the SIGTERM and is then killed) that probes nothing
  (its partial output is never used, and neither is that of a list cut off by
  the 16 MiB output limit) rather than the 300 s step default; the
  in-container fetch then aborts after 5 s (`AbortSignal.timeout(5000)` in the
  snippet, `engine.ts:782#"const jsSnippet = "`) and the `docker compose exec` running
  it is capped at 15 s (`PROBE_EXEC_TIMEOUT_MS`,
  `engine.ts:702#"export const PROBE_EXEC_TIMEOUT_MS"`, passed to the exec at
  `engine.ts:787#"{ timeoutMs: PROBE_EXEC_TIMEOUT_MS }"`), so a wedged probe likewise
  counts as one failed attempt instead of inheriting the 300 s step default.

`docs/operations.md`'s Deploy lifecycle section describes exactly this behavior.

## Resolved divergence (history)

The repo formerly carried `src/deploy/health.ts`, a fully tested
`checkHealth` implementation (direct `fetch` with exponential backoff,
5-second per-attempt timeout) that was imported only by its own test, dead
code from the deploy path's perspective, while `README.md` described that
dead implementation ("exponential backoff") instead of the wired one. PR #71
deleted `health.ts` and `health.test.ts` as dead code, kept the wired
in-container probe unchanged, and corrected the docs to describe the shipped
behavior. If exponential backoff or relay-side direct HTTP probing is ever
wanted, it should be designed against `runHealthCheck`, not resurrected from
the deleted module.
