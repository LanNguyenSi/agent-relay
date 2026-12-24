/**
 * Timeout for read-only queries: a `docker compose` ps/logs read (including
 * the preflight's `ps` and the health check's `ps --services --status
 * running`), the preflight's `git status`, a `git ls-remote` remote read, or a
 * `git rev-parse`. None changes the app (`git status` may refresh the index's
 * cached file data), so what matters is that none can hold the deploy lock
 * (deploy engine) or the operation lock (services) while it waits on a wedged
 * daemon or a remote that accepts the connection but never answers. Unbounded
 * they inherit
 * `DEFAULT_STEP_TIMEOUT_MS` from deploy/exec.ts (300 s), which is a step budget
 * for builds and pulls, not for a status read. 30 s is generous for these
 * commands.
 *
 * Its own module (rather than exec.ts) because every exec.ts test mock is a
 * strict factory, and apps.ts needs this at module scope to keep exporting
 * `FETCH_LOGS_TIMEOUT_MS` as an alias of it.
 */
export const COMPOSE_QUERY_TIMEOUT_MS = 30_000;

/**
 * Limit on waiting for a write to `APPS_DIR` to settle: a deploy or rollback
 * marker write or removal, or a history write. A stalled mount makes such a
 * write never settle, and waiting on it without a limit holds the operation
 * lock (marker removal, in the `finally` of `deploy()` and of the rollback in
 * services/apps.ts) or the caller (a history record) indefinitely. 10 s is
 * generous for a local file write. Reaching the limit ends only the waiting,
 * never the write: the write keeps running, and the queue that serialises
 * history writes moves on only when a write has settled, never because a
 * caller stopped waiting. What reaching the limit means for the caller
 * differs by site (see `waitUpTo` callers in deploy/engine.ts and
 * services/history.ts).
 */
export const APPS_DIR_WRITE_TIMEOUT_MS = 10_000;

export type LimitedWait<T> = { timedOut: false; value: T } | { timedOut: true };

/**
 * Waits for `promise` up to `APPS_DIR_WRITE_TIMEOUT_MS`. Resolves with the
 * value when the promise settles first, propagates a rejection, and resolves
 * `{ timedOut: true }` when the limit is reached first. The promise itself is
 * not cancelled: it keeps running and may still settle afterwards, so callers
 * that must not leave state behind (the marker removal after a late write)
 * have to arrange for it themselves. The timer is cleared when the promise
 * settles first, so it never keeps the process alive.
 */
export async function waitUpTo<T>(promise: Promise<T>): Promise<LimitedWait<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), APPS_DIR_WRITE_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
