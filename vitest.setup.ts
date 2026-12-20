// Satisfy required env vars before any test file imports `src/config/env.ts`.
// Tests that need to exercise real filesystem behaviour override APPS_DIR in
// their own beforeEach — this default only keeps the validation schema happy.
import { readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.AUTH_TOKEN ??= "test-token-x".repeat(3);
// The default directory is per vitest worker: a deploy writes a marker file into
// APPS_DIR while it runs and createApp() reconciles the markers it finds there,
// so workers sharing one directory would record each other's running deploys.
// It lives under os.tmpdir() (not a literal /tmp) so a run respects TMPDIR and
// can run where /tmp is not writable; on a host with no TMPDIR os.tmpdir() is
// /tmp, so the path and its `agent-relay-test-apps-default-*` name are the same.
process.env.APPS_DIR ??= join(
  tmpdir(),
  `agent-relay-test-apps-default-${process.env.VITEST_POOL_ID ?? "0"}`,
);

// This file is both a setup file (runs once per worker: the env seeding above)
// and the global setup module (runs once in the main process). The global setup
// returns a teardown that removes the per-worker default directories after the
// whole run, so a test run leaves no `agent-relay-test-apps-default-*` directory
// behind (a leftover one holds a `.relay-history.json` the next run reads). It
// runs in the main process, which vitest exits cleanly; the worker teardown
// hooks are unreliable because vitest tears workers down by signal.
export default async function setup(): Promise<() => void> {
  return function teardown(): void {
    const root = tmpdir();
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.startsWith("agent-relay-test-apps-default-")) continue;
      try {
        rmSync(join(root, name), { recursive: true, force: true });
      } catch {
        // best effort: a leftover temp directory is not worth failing the run over
      }
    }
  };
}
