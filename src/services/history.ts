import { readFile, writeFile, mkdir, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import { env } from "../config/env.js";
import { APPS_DIR_WRITE_TIMEOUT_MS, waitUpTo } from "../deploy/timeouts.js";

/**
 * recordDeploy only reads these four fields off whatever deploy/rollback
 * outcome produced it. It intentionally does not import the full
 * `DeployResult`/`DeployBlockedResult` types from deploy/engine.js: those
 * require `steps`, but `rollbackApp` (services/apps.ts) returns a lighter
 * ad-hoc object without `durationMs`, and the `??` fallbacks below already
 * treat commitBefore/commitAfter/durationMs as optional.
 */
interface DeployOutcome {
  success: boolean;
  commitBefore?: string;
  commitAfter?: string;
  durationMs?: number;
}

export interface DeployRecord {
  id: string;
  app: string;
  status: string;
  commitBefore: string;
  commitAfter: string;
  durationMs: number;
  triggeredBy: string;
  createdAt: string;
  /**
   * Optional caller-supplied correlation id (X-Deploy-Id header or `deployId`
   * body field on the HTTP API). Absent on records created without one and on
   * history files written before the field existed.
   */
  deployId?: string;
  /**
   * Present only on an `interrupted` record written by the start-up reconcile:
   * the kind of operation the orphaned marker stood for, so a deploy the relay
   * died in can be told from a rollback. Absent on every record that ran to an
   * outcome (a `success`/`failed` deploy or rollback) and on `interrupted`
   * records written by a relay that predates the field.
   */
  kind?: "deploy" | "rollback";
  /**
   * Present only on an `interrupted` record written by the start-up reconcile:
   * the id of the marker file the record stands for (the uuid in its name).
   * The reconcile keeps at most one entry per marker id and deletes a marker
   * only once the entry carrying that id is durable on disk, so a marker that
   * outlived both its operation and the crash between the write and the delete
   * is not recorded a second time at the next start. Absent on every other
   * record.
   */
  markerId?: string;
}

/**
 * What one read of the history file found: the list to work on, or why the
 * file cannot be used (an error code, or a fixed word for its content).
 */
type HistoryRead = { list: DeployRecord[] } | { unusable: string };

const MAX_RECORDS = 100;
let records: DeployRecord[] | null = null;
// The in-flight read, shared between concurrent callers (see load). Without
// it two simultaneous history reads each parse the file and replace the
// module-level `records`, so an entry a concurrent recordInterrupted appended
// into one of those lists is silently dropped when the other caller replaces
// the list.
let loading: Promise<HistoryRead> | null = null;
let counter = 0;

function historyPath(): string {
  return join(env.APPS_DIR, ".relay-history.json");
}

function errorCause(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown error";
}

function isEntryList(value: unknown): value is DeployRecord[] {
  return Array.isArray(value) && value.every((r) => typeof (r as { id?: unknown } | null)?.id === "string");
}

/**
 * The one place that decides whether the history file is usable. Only a
 * missing file is an empty history. A file that is there and cannot be read,
 * is not JSON or is not a list of entries is unusable: `records` stays null,
 * so nothing is written over it, and the next call reads it again.
 */
async function load(): Promise<HistoryRead> {
  if (records) return { list: records };
  // Share one read between concurrent callers: whoever arrives second awaits
  // the same promise rather than starting a second readFile that would later
  // replace the list the first caller's append already grew.
  if (loading) return loading;

  loading = (async (): Promise<HistoryRead> => {
    let data: string | undefined;
    try {
      data = await readFile(historyPath(), "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return { unusable: errorCause(err) };
    }
    let parsed: unknown = [];
    try {
      if (data !== undefined) parsed = JSON.parse(data);
    } catch {
      return { unusable: "invalid JSON" };
    }
    if (!isEntryList(parsed)) return { unusable: "not a list of entries" };
    records = parsed;
    counter = parsed.reduce((max, r) => {
      const n = parseInt(r.id.replace("d-", ""), 10);
      return isNaN(n) ? max : Math.max(max, n);
    }, counter);
    return { list: records };
  })().finally(() => {
    loading = null;
  });

  return loading;
}

// Writes are queued: each write starts only after the previous one has
// settled, and serialises `records` as it is at THAT moment (writeNow reads
// `records` when it begins, not when save() was called). Two overlapping
// saves would race with a snapshot of each: the older snapshot's rename
// landing last drops from the file every entry only the newer snapshot has,
// among them an `interrupted` entry whose marker the reconcile has just
// deleted, defeating the marker-means-durable-entry invariant the reconcile
// exists to keep. A failed write still rejects its own caller; the queue
// continues past it (the catch below), so one failure never blocks the next.
let writeQueue: Promise<unknown> = Promise.resolve();

function save(): Promise<void> {
  const write = writeQueue.then(writeNow);
  writeQueue = write.catch(() => {});
  return write;
}

/**
 * Waits for a queued write up to the write limit, without cancelling it: the
 * queue moves on only when the write settles, so a later caller still waits
 * behind it and the file ends up holding every record. Reaching the limit
 * means different things by record kind. A finished deploy or rollback
 * resolves with its record anyway (the record is already in the in-memory
 * list the running relay serves; the write lands whenever it settles,
 * unless it then fails, which is logged and leaves the record in memory
 * only until the next history write succeeds) and only warns that it is
 * not on disk yet. An `interrupted` record rejects,
 * exactly as a failed write does: the start-up reconcile deletes the marker
 * only when the call resolves, so a timeout must count as "not recorded"
 * and keep the marker for the next start. A write that fails instead of
 * stalling rejects here as it always did.
 */
async function awaitSave(app: string, interrupted: boolean): Promise<void> {
  const write = save();
  const result = await waitUpTo(write);
  if (result.timedOut) {
    // The caller is done waiting, but the write is not: if it then fails,
    // nobody else would see it. Log that failure on the same promise, so
    // the record is not lost at a restart without a trace.
    void write.catch((err) => {
      console.warn(
        `[relay] history write for ${app} failed after the limit: ${err instanceof Error ? err.message : String(err)}; ` +
          `the record is in memory only until the next history write succeeds`,
      );
    });
    if (interrupted) {
      throw new Error(`history write for ${app} did not settle within ${APPS_DIR_WRITE_TIMEOUT_MS} ms`);
    }
    console.warn(
      `[relay] history write for ${app} did not settle within ${APPS_DIR_WRITE_TIMEOUT_MS} ms; ` +
        `the record is not on disk yet, but the operation's outcome is still reported`,
    );
  }
}

async function writeNow(): Promise<void> {
  if (!records) return;
  const path = historyPath();
  await mkdir(dirname(path), { recursive: true });
  // Atomic replace (same idiom as writeSelfUpdateState in deploy/self-update.ts):
  // write a uniquely named temp file in the target's own directory and rename
  // it over the target, so a crash mid-write leaves the previous file intact
  // instead of a truncated file that load() would find unusable.
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(records, null, 2), "utf-8");
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {}); // best effort, never mask err
    throw err;
  }
}

/**
 * A deploy or rollback that never finished: the relay died while it ran, so
 * there is no outcome, only what its on-disk marker (deploy/engine.ts)
 * remembered.
 */
interface InterruptedOutcome {
  commitBefore: string;
  durationMs: number;
}

type AppendFields = Pick<
  DeployRecord,
  "app" | "status" | "commitBefore" | "commitAfter" | "durationMs" | "triggeredBy" | "kind" | "markerId"
>;

/** The record, and why it was not taken into the history when the file is unusable. */
type Prepared = { record: DeployRecord; unusable?: string };

async function prepareAppend(fields: AppendFields, deployId?: string): Promise<Prepared> {
  const read = await load();

  if (fields.markerId !== undefined && "list" in read) {
    const existing = read.list.find((r) => r.markerId === fields.markerId);
    if (existing !== undefined) {
      // At most one entry per marker id. The entry may have been loaded from
      // disk at a later start (the previous process recorded it and died before
      // deleting the marker) or left in the in-memory list by an earlier append
      // whose write then failed. Either way, do not add a second.
      return { record: existing };
    }
  }

  const record: DeployRecord = {
    id: `d-${++counter}`,
    ...fields,
    createdAt: new Date().toISOString(),
    ...(deployId !== undefined ? { deployId } : {}),
  };

  // An unusable file: the record goes into the answer only, never into memory.
  if ("unusable" in read) return { record, unusable: read.unusable };

  read.list.unshift(record);
  if (read.list.length > MAX_RECORDS) read.list.length = MAX_RECORDS;
  return { record };
}

// For the log, which names the file; the answer to a caller names only the cause.
function unusableMessage(app: string, cause: string): string {
  return (
    `history entry for ${app} was not saved: ${historyPath()} is unusable (${cause}) ` +
    "and is not written until it is repaired or removed"
  );
}

function notSavedWarning(app: string, cause: string): string {
  return `history entry for ${app} was not saved (${cause})`;
}

// Saves also when prepareAppend returned an entry that already existed: the
// caller deletes the marker afterwards, so the entry must be on disk by then.
// Rejects for an unusable file, so that the marker stays.
async function append(fields: AppendFields, deployId?: string): Promise<DeployRecord> {
  const { record, unusable } = await prepareAppend(fields, deployId);
  if (unusable !== undefined) throw new Error(unusableMessage(fields.app, unusable));
  await awaitSave(fields.app, fields.status === "interrupted");
  return record;
}

export interface RecordDeployResult {
  record: DeployRecord;
  historyWarning?: string;
}

export async function recordDeploy(
  app: string,
  result: DeployOutcome, triggeredBy: string,
  deployId?: string,
): Promise<RecordDeployResult> {
  const { record, unusable } = await prepareAppend(
    {
      app,
      status: result.success ? "success" : "failed",
      commitBefore: result.commitBefore ?? "",
      commitAfter: result.commitAfter ?? "",
      durationMs: result.durationMs ?? 0,
      triggeredBy,
    },
    deployId,
  );
  if (unusable !== undefined) {
    console.warn(`[relay] ${unusableMessage(app, unusable)}`);
    return { record, historyWarning: notSavedWarning(app, unusable) };
  }
  try {
    await awaitSave(app, false);
    return { record };
  } catch (err) {
    // The operation already ran to its outcome, so a failed history write
    // must not change that outcome: report the lost entry to the caller
    // instead of rejecting. The record stays in the in-memory list and is
    // written by the next successful write. recordInterrupted keeps
    // rejecting via append, because the start-up reconcile deletes a marker
    // only when the entry is on disk. The 10 s limit never reaches here:
    // awaitSave resolves on it for a finished operation.
    const historyWarning = notSavedWarning(app, errorCause(err));
    console.warn(
      `[relay] history write for ${app} failed: ${err instanceof Error ? err.message : String(err)}; ` +
        `the record is in memory only until the next history write succeeds`,
    );
    return { record, historyWarning };
  }
}

/**
 * Records a deploy or rollback that was cut short by a relay crash or restart
 * (status `interrupted`). The outcome is unknown, so commitAfter stays empty:
 * the working tree and the containers may be at the old state, the new one, or
 * in between. `kind` says which operation the marker stood for; `markerId`
 * is that marker's id, which lets the start-up reconcile record each marker
 * exactly once (see append).
 */
export async function recordInterrupted(
  app: string,
  outcome: InterruptedOutcome,
  triggeredBy: string,
  opts?: { kind: "deploy" | "rollback"; markerId: string },
): Promise<DeployRecord> {
  return append({
    app,
    status: "interrupted",
    commitBefore: outcome.commitBefore,
    commitAfter: "",
    durationMs: outcome.durationMs,
    triggeredBy,
    ...(opts !== undefined ? { kind: opts.kind, markerId: opts.markerId } : {}),
  });
}

export async function getHistory(app?: string): Promise<DeployRecord[]> {
  const read = await load();
  const list = "list" in read ? read.list : [];
  return app ? list.filter((r) => r.app === app) : list;
}
