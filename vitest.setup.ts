// Satisfy required env vars before any test file imports `src/config/env.ts`.
// Tests that need to exercise real filesystem behaviour override APPS_DIR in
// their own beforeEach — this default only keeps the validation schema happy.
process.env.AUTH_TOKEN ??= "test-token-x".repeat(3);
// The default directory is per vitest worker: a deploy writes a marker file into
// APPS_DIR while it runs and createApp() reconciles the markers it finds there,
// so workers sharing one directory would record each other's running deploys.
process.env.APPS_DIR ??= `/tmp/agent-relay-test-apps-default-${process.env.VITEST_POOL_ID ?? "0"}`;
