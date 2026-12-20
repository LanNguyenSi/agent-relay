// Satisfy required env vars before any test file imports `src/config/env.ts`.
// Tests that need to exercise real filesystem behaviour override APPS_DIR in
// their own beforeEach — this default only keeps the validation schema happy.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPS_DIR_ROOT_ENV } from "./vitest.global-setup.js";

process.env.AUTH_TOKEN ??= "test-token-x".repeat(3);
// The default directory is per vitest worker: a deploy writes a marker file into
// APPS_DIR while it runs and createApp() reconciles the markers it finds there,
// so workers sharing one directory would record each other's running deploys.
// The run directory comes from the global setup (vitest.global-setup.ts, wired
// in vitest.config.ts): it mkdtemps one directory for the whole run, exports
// its path in AGENT_RELAY_TEST_APPS_ROOT for the workers, and removes exactly
// that directory at teardown, so no `agent-relay-test-apps-default-*`
// directory survives a run and two runs at once never share one. The fallback
// only applies if this file were used without that global setup, which the
// repository's vitest config never does.
process.env.APPS_DIR ??= join(
  process.env[APPS_DIR_ROOT_ENV] ?? tmpdir(),
  `worker-${process.env.VITEST_POOL_ID ?? "0"}`,
);
