// Vitest global setup: runs once, in the main process. It creates the ONE
// temp directory this run uses, hands its path to the workers through one
// environment variable (read by vitest.setup.ts, which makes each worker's
// default APPS_DIR a per-pool subdirectory of it), and in teardown removes
// exactly that directory. Because the directory comes from mkdtemp, two
// concurrent runs each get their own and nothing here ever lists or deletes
// anything else in the temp directory, so runs never touch each other.
// Teardown exists because a leftover run directory holds the
// `.relay-history.json` that the next run reads.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Environment variable carrying this run's apps-directory root to the workers. */
export const APPS_DIR_ROOT_ENV = "AGENT_RELAY_TEST_APPS_ROOT";

export default async function setup(): Promise<() => void> {
  // Prefix kept from the old per-worker default names so a stray directory
  // of this suite stays recognisable (a run must leave none behind). It lives
  // under os.tmpdir() (not a literal /tmp) so a run respects TMPDIR and can
  // run where /tmp is not writable; on a host with no TMPDIR os.tmpdir() is
  // /tmp and the name is the same as ever.
  const root = mkdtempSync(join(tmpdir(), "agent-relay-test-apps-default-"));
  process.env[APPS_DIR_ROOT_ENV] = root;
  return function teardown(): void {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort: a leftover temp directory is not worth failing the run over
    }
  };
}
