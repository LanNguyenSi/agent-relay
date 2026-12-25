/**
 * Tests for deploy history persistence in src/services/history.ts.
 * Covers: a missing history file and one that cannot be used, id-counter
 * recovery, MAX_RECORDS=100 truncation, the app filter in getHistory, and the
 * atomic write in save().
 *
 * Each test uses a fresh temp directory AND resets the module to clear the
 * in-memory `records` cache (which is module-level state).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, chmod, rm, writeFile, readdir, readFile, symlink, readlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join, dirname, basename } from "node:path";

// We control APPS_DIR via process.env because the `env` module reads from it
// at load time. `vi.resetModules()` forces a fresh load so the new APPS_DIR
// is picked up by each test.
const originalAppsDir = process.env.APPS_DIR;
let tmpDir: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(resolve(tmpdir(), "agent-relay-hist-"));
  process.env.APPS_DIR = tmpDir;
  vi.resetModules();
});

afterEach(async () => {
  process.env.APPS_DIR = originalAppsDir;
  await rm(tmpDir, { recursive: true, force: true });
});

async function freshHistory() {
  // Each call gets the module with reset records/counter because vi.resetModules()
  // was already called in beforeEach.
  return import("./history.js");
}

// ── missing / unusable file ──────────────────────────────────────────────────

describe("recordDeploy — missing history file", () => {
  it("starts with an empty list when no history file exists", async () => {
    const { recordDeploy, getHistory } = await freshHistory();
    const outcome = await recordDeploy("myapp", { success: true, commitBefore: "a", commitAfter: "b", durationMs: 10 }, "test");
    expect("historyWarning" in outcome).toBe(false);
    const list = await getHistory();
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe("d-1");
    expect(JSON.parse(await readFile(join(tmpDir, ".relay-history.json"), "utf-8"))).toEqual(list);
  });
});

// Only a missing file is an empty history. A file that is there and cannot be
// read or parsed is left as it is, and the writer is told.
describe("a history file that cannot be used", () => {
  const stored = { id: "d-7", app: "a", status: "success", commitBefore: "x", commitAfter: "y", durationMs: 1, triggeredBy: "ci", createdAt: "2026-01-01T00:00:00.000Z" };
  const kept = JSON.stringify([stored]);
  const outcomeOk = { success: true, commitBefore: "a", commitAfter: "b", durationMs: 1 };
  const text = (content: string, cause: string) => ({
    cause,
    put: (file: string) => writeFile(file, content),
    left: (file: string) => readFile(file, "utf-8"),
    expected: content as unknown,
    needsNonRoot: false,
  });

  it.for([
    { what: "is not JSON", ...text("not json!!!", "invalid JSON") },
    { what: "is JSON but not a list", ...text(JSON.stringify({ deploys: [stored] }), "not a list of entries") },
    { what: "lists an entry without an id", ...text(JSON.stringify([stored, { app: "a" }]), "not a list of entries") },
    { what: "lists a null entry", ...text("[null]", "not a list of entries") },
    { what: "lists an entry whose id is a number", ...text(JSON.stringify([{ ...stored, id: 7 }]), "not a list of entries") },
    {
      what: "is a link to itself",
      cause: "ELOOP",
      put: (file: string) => symlink(file, file),
      left: async (file: string) => basename(await readlink(file)),
      expected: ".relay-history.json" as unknown,
      needsNonRoot: false,
    },
    {
      what: "has no read permission",
      cause: "EACCES",
      put: async (file: string) => {
        await writeFile(file, kept);
        await chmod(file, 0o000);
      },
      left: async (file: string) => {
        await chmod(file, 0o600);
        return readFile(file, "utf-8");
      },
      expected: kept as unknown,
      // root reads a file whatever its mode
      needsNonRoot: true,
    },
    {
      what: "is a directory",
      cause: "EISDIR",
      put: async (file: string) => {
        await mkdir(file);
        await writeFile(join(file, "inside"), "x");
      },
      left: (file: string) => readdir(file),
      expected: ["inside"] as unknown,
      needsNonRoot: false,
    },
  ])("is not written and is reported when it $what", async ({ cause, put, left, expected, needsNonRoot }, { skip }) => {
    skip(needsNonRoot && process.getuid?.() === 0, "runs as root");
    const file = join(tmpDir, ".relay-history.json");
    await put(file);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { recordDeploy, recordInterrupted, getHistory } = await freshHistory();

      const outcome = await recordDeploy("myapp", outcomeOk, "api");
      expect(outcome.historyWarning).toBe(`history entry for myapp was not saved (${cause})`);
      expect(outcome.record).toMatchObject({ app: "myapp", status: "success" });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(file));
      // The start-up reconcile keeps its marker on a rejection.
      await expect(
        recordInterrupted("myapp", { commitBefore: "a", durationMs: 1 }, "startup-reconcile", { kind: "deploy", markerId: "m-1" }),
      ).rejects.toThrow(cause);
      expect(await getHistory()).toEqual([]);

      expect(await left(file)).toEqual(expected);
      expect(await readdir(tmpDir)).toEqual([".relay-history.json"]);
    } finally {
      warn.mockRestore();
      // Restores the mode a failed row left behind; the link cannot be chmod-ed.
      await chmod(file, 0o700).catch(() => {});
    }
  });

  it.each([
    { how: "fixed", repair: (file: string) => writeFile(file, kept), before: ["d-7"], after: ["after", "a"] },
    { how: "removed", repair: (file: string) => rm(file), before: [], after: ["after"] },
  ])("is read again once it is $how, in the same process", async ({ repair, before, after }) => {
    const file = join(tmpDir, ".relay-history.json");
    await writeFile(file, "not json!!!");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { recordDeploy, getHistory } = await freshHistory();
      const lost = await recordDeploy("while-unusable", outcomeOk, "api");
      expect(await getHistory()).toEqual([]);

      await repair(file);
      expect((await getHistory()).map((r) => r.id)).toEqual(before);
      const outcome = await recordDeploy("after", outcomeOk, "api");

      expect("historyWarning" in outcome).toBe(false);
      // The number the unrecorded entry was answered with is not handed out again.
      expect(outcome.record.id).not.toBe(lost.record.id);
      // The entry recorded while the file was unusable is not in the history.
      expect((await getHistory()).map((r) => r.app)).toEqual(after);
      expect(JSON.parse(await readFile(file, "utf-8"))).toEqual(await getHistory());
    } finally {
      vi.restoreAllMocks();
    }
  });
});

// ── id-counter recovery ──────────────────────────────────────────────────────

describe("id-counter recovery", () => {
  it("resumes counter from highest existing id when loading from file", async () => {
    // Pre-seed the history file with records whose highest id is d-42.
    const existing = [
      { id: "d-42", app: "a", status: "success", commitBefore: "x", commitAfter: "y", durationMs: 1, triggeredBy: "ci", createdAt: new Date().toISOString() },
      { id: "d-7",  app: "a", status: "failed",  commitBefore: "y", commitAfter: "y", durationMs: 2, triggeredBy: "ci", createdAt: new Date().toISOString() },
    ];
    await writeFile(join(tmpDir, ".relay-history.json"), JSON.stringify(existing));

    const { recordDeploy } = await freshHistory();
    const { record } = await recordDeploy("myapp", { success: true, commitBefore: "b", commitAfter: "c", durationMs: 5 }, "test");

    // Counter should resume after 42, so next id is d-43.
    expect(record.id).toBe("d-43");
  });

  it("handles records with malformed ids gracefully (non-numeric part)", async () => {
    const existing = [
      { id: "invalid", app: "a", status: "success", commitBefore: "x", commitAfter: "y", durationMs: 1, triggeredBy: "ci", createdAt: new Date().toISOString() },
    ];
    await writeFile(join(tmpDir, ".relay-history.json"), JSON.stringify(existing));

    const { recordDeploy } = await freshHistory();
    // counter should be 0 (no valid numeric id found), so next id is d-1
    const { record } = await recordDeploy("myapp", { success: true, commitBefore: "b", commitAfter: "c", durationMs: 5 }, "test");
    expect(record.id).toBe("d-1");
  });
});

// ── MAX_RECORDS=100 truncation ───────────────────────────────────────────────

describe("MAX_RECORDS=100 cap", () => {
  it("truncates history to the 100 most-recent records", async () => {
    // Seed with 99 existing records.
    const existing = Array.from({ length: 99 }, (_, i) => ({
      id: `d-${i + 1}`,
      app: "myapp",
      status: "success",
      commitBefore: "a",
      commitAfter: "b",
      durationMs: 1,
      triggeredBy: "ci",
      createdAt: new Date().toISOString(),
    }));
    await writeFile(join(tmpDir, ".relay-history.json"), JSON.stringify(existing));

    const { recordDeploy, getHistory } = await freshHistory();

    // Adding one more reaches exactly 100 — no truncation yet.
    await recordDeploy("myapp", { success: true, commitBefore: "b", commitAfter: "c", durationMs: 1 }, "ci");
    expect(await getHistory()).toHaveLength(100);

    // Need a fresh module load to avoid the cached records being 100 already.
    vi.resetModules();
    process.env.APPS_DIR = tmpDir; // keep same dir

    const mod2 = await import("./history.js");
    // Adding one more (101st) should cap at 100.
    await mod2.recordDeploy("myapp", { success: true, commitBefore: "c", commitAfter: "d", durationMs: 1 }, "ci");
    const list = await mod2.getHistory();
    expect(list).toHaveLength(100);
  });

  it("newest records are kept when truncation occurs (unshift + truncate)", async () => {
    // Seed with exactly 100 records in newest-first order (d-100 at index 0,
    // d-1 at index 99). The service always unshifts new records, so the file
    // is expected in that order. After adding one more (d-101), list.length=100
    // drops the last element (d-1).
    const existing = Array.from({ length: 100 }, (_, i) => ({
      id: `d-${100 - i}`, // d-100, d-99, ..., d-1
      app: "myapp",
      status: "success",
      commitBefore: "a",
      commitAfter: "b",
      durationMs: 1,
      triggeredBy: "ci",
      createdAt: new Date().toISOString(),
    }));
    await writeFile(join(tmpDir, ".relay-history.json"), JSON.stringify(existing));

    const { recordDeploy, getHistory } = await freshHistory();
    const { record: newRecord } = await recordDeploy("myapp", { success: true, commitBefore: "b", commitAfter: "newest", durationMs: 1 }, "ci");

    const list = await getHistory();
    expect(list).toHaveLength(100);
    // The newest record is at the front (unshift)
    expect(list[0]!.id).toBe(newRecord.id);
    expect(list[0]!.commitAfter).toBe("newest");
    // The oldest record (d-1) was dropped
    expect(list.find((r) => r.id === "d-1")).toBeUndefined();
  });
});

// ── app filter in getHistory ─────────────────────────────────────────────────

describe("getHistory app filter", () => {
  it("returns all records when no app filter is given", async () => {
    const { recordDeploy, getHistory } = await freshHistory();
    await recordDeploy("app-a", { success: true, commitBefore: "a", commitAfter: "b", durationMs: 1 }, "ci");
    await recordDeploy("app-b", { success: true, commitBefore: "a", commitAfter: "b", durationMs: 1 }, "ci");
    await recordDeploy("app-a", { success: false, commitBefore: "b", commitAfter: "b", durationMs: 1 }, "ci");

    const all = await getHistory();
    expect(all).toHaveLength(3);
  });

  it("filters records to matching app when app name is supplied", async () => {
    const { recordDeploy, getHistory } = await freshHistory();
    await recordDeploy("app-a", { success: true,  commitBefore: "a", commitAfter: "b", durationMs: 1 }, "ci");
    await recordDeploy("app-b", { success: true,  commitBefore: "a", commitAfter: "b", durationMs: 1 }, "ci");
    await recordDeploy("app-a", { success: false, commitBefore: "b", commitAfter: "b", durationMs: 1 }, "ci");

    const forA = await getHistory("app-a");
    expect(forA).toHaveLength(2);
    expect(forA.every((r) => r.app === "app-a")).toBe(true);

    const forB = await getHistory("app-b");
    expect(forB).toHaveLength(1);
    expect(forB[0]!.app).toBe("app-b");
  });

  it("returns empty array when app has no history", async () => {
    const { getHistory } = await freshHistory();
    const list = await getHistory("no-such-app");
    expect(list).toEqual([]);
  });
});

// ── recordDeploy return value ────────────────────────────────────────────────

describe("recordDeploy return value", () => {
  it("returns a record with all required fields", async () => {
    const { recordDeploy } = await freshHistory();
    const result = { success: true, commitBefore: "aaa", commitAfter: "bbb", durationMs: 42 };
    const outcome = await recordDeploy("myapp", result, "api");
    const { record } = outcome;
    expect("historyWarning" in outcome).toBe(false);

    expect(record).toMatchObject({
      id: expect.stringMatching(/^d-\d+$/),
      app: "myapp",
      status: "success",
      commitBefore: "aaa",
      commitAfter: "bbb",
      durationMs: 42,
      triggeredBy: "api",
      createdAt: expect.any(String),
    });
  });

  it("sets status=failed when result.success is falsy", async () => {
    const { recordDeploy } = await freshHistory();
    const { record } = await recordDeploy("myapp", { success: false, commitBefore: "a", commitAfter: "a", durationMs: 0 }, "mcp");
    expect(record.status).toBe("failed");
  });
});

// ── caller-supplied deploy id ────────────────────────────────────────────────

describe("recordDeploy — deployId", () => {
  it("persists and returns the id via getHistory", async () => {
    const { recordDeploy, getHistory } = await freshHistory();
    const { record: rec } = await recordDeploy("myapp", { success: true }, "api", "panel-1");
    expect(rec.deployId).toBe("panel-1");
    expect((await getHistory("myapp"))[0]!.deployId).toBe("panel-1");
  });

  it("omits the field entirely when no id is given", async () => {
    const { recordDeploy } = await freshHistory();
    const { record: rec } = await recordDeploy("myapp", { success: true }, "api");
    expect("deployId" in rec).toBe(false);
  });

  it("still loads a legacy history file without the field", async () => {
    const legacy = [
      { id: "d-7", app: "a", status: "success", commitBefore: "", commitAfter: "", durationMs: 1, triggeredBy: "api", createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    await writeFile(join(tmpDir, ".relay-history.json"), JSON.stringify(legacy));
    const { recordDeploy, getHistory } = await freshHistory();
    await recordDeploy("a", { success: true }, "api", "new-id");
    const list = await getHistory();
    expect(list.map((r) => r.id)).toEqual(["d-8", "d-7"]);
    expect("deployId" in list[1]!).toBe(false);
  });
});

// ── atomic write in save() ───────────────────────────────────────────────────

// save() rewrites the whole file on every record. A plain writeFile that dies
// halfway (crash, disk full, kill during a deploy) leaves a truncated file
// behind, which the next load() finds unusable. So save() writes a uniquely named temp file in the
// target's own directory and renames it over the target: either the old file
// or the new one is on disk, never a half-written one.
describe("save: atomic write", () => {
  it("writes a uniquely named temp file in the target's directory, then renames it over the target", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const renames: string[][] = [];
    vi.doMock("node:fs/promises", () => ({
      ...actual,
      rename: vi.fn(async (from: string, to: string) => {
        renames.push([from, to]);
        await actual.rename(from, to);
      }),
    }));
    try {
      const { recordDeploy } = await freshHistory();
      await recordDeploy("myapp", { success: true, commitBefore: "a", commitAfter: "b", durationMs: 1 }, "ci");
    } finally {
      vi.doUnmock("node:fs/promises");
    }

    expect(renames).toHaveLength(1);
    const [from, to] = renames[0]!;
    expect(to).toBe(join(tmpDir, ".relay-history.json"));
    // Same directory, so the rename is atomic on the target's filesystem.
    expect(dirname(from)).toBe(tmpDir);
    expect(from).not.toBe(to);
    expect(basename(from)).toMatch(/^\.relay-history\.json\.\d+\.[0-9a-f-]{36}\.tmp$/);
    // The rename really landed: the target is valid JSON holding the record.
    expect(JSON.parse(await readFile(to, "utf-8"))).toHaveLength(1);
  });

  // The failure that matters is the one between the temp write and the rename,
  // so the rename is the call injected to fail (a real EACCES would need root
  // or an immutable file, neither of which a test can portably create).
  it("leaves the previous file intact and no temp file behind when the rename fails, reporting the lost entry as a warning", async () => {
    const historyFile = join(tmpDir, ".relay-history.json");
    const existing = [
      { id: "d-1", app: "a", status: "success", commitBefore: "x", commitAfter: "y", durationMs: 1, triggeredBy: "ci", createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    await writeFile(historyFile, JSON.stringify(existing));

    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.doMock("node:fs/promises", () => ({
      ...actual,
      rename: vi.fn(async () => {
        throw Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" });
      }),
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { recordDeploy, getHistory } = await freshHistory();
      const outcome = await recordDeploy("myapp", { success: true, commitBefore: "b", commitAfter: "c", durationMs: 1 }, "ci");
      expect(outcome.record).toMatchObject({ app: "myapp", status: "success" });
      expect(outcome.historyWarning).toContain("myapp");
      expect(outcome.historyWarning).toContain("EACCES");
      expect(outcome.historyWarning).not.toContain(tmpDir);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("EACCES: permission denied, rename"));
      // The record stays in the in-memory list even though the write failed.
      expect(await getHistory("myapp")).toHaveLength(1);
    } finally {
      vi.doUnmock("node:fs/promises");
      warn.mockRestore();
    }

    // The old content survives verbatim, which is the whole point.
    expect(JSON.parse(await readFile(historyFile, "utf-8"))).toEqual(existing);
    // The half-written temp file is removed best effort.
    expect((await readdir(tmpDir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("reports an error without a code as unknown error, without leaking a path, when the rename fails", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.doMock("node:fs/promises", () => ({
      ...actual,
      rename: vi.fn(async () => {
        throw new Error(`rename failed for ${join(tmpDir, ".relay-history.json.1.tmp")}`);
      }),
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { recordDeploy } = await freshHistory();
      const outcome = await recordDeploy("myapp", { success: true, commitBefore: "b", commitAfter: "c", durationMs: 1 }, "ci");
      expect(outcome.historyWarning).toContain("myapp");
      expect(outcome.historyWarning).toContain("unknown error");
      expect(outcome.historyWarning).not.toContain(tmpDir);
    } finally {
      vi.doUnmock("node:fs/promises");
      warn.mockRestore();
    }
  });

  it("keeps the warning out of the stored record when a later write succeeds", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const rename = vi
      .fn(actual.rename)
      .mockRejectedValueOnce(Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" }));
    vi.doMock("node:fs/promises", () => ({ ...actual, rename }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { recordDeploy } = await freshHistory();
      const first = await recordDeploy("myapp", { success: true, commitBefore: "a", commitAfter: "b", durationMs: 1 }, "ci");
      expect(first.historyWarning).toContain("EACCES");
      const second = await recordDeploy("myapp", { success: false, commitBefore: "b", commitAfter: "b", durationMs: 1 }, "ci");
      expect("historyWarning" in second).toBe(false);
    } finally {
      vi.doUnmock("node:fs/promises");
      warn.mockRestore();
    }
    const disk = await readFile(join(tmpDir, ".relay-history.json"), "utf-8");
    expect(disk).not.toContain("historyWarning");
    expect(JSON.parse(disk)).toHaveLength(2);
  });

  it("leaves no temp file behind after a successful save", async () => {
    const { recordDeploy, getHistory } = await freshHistory();
    await recordDeploy("myapp", { success: true, commitBefore: "a", commitAfter: "b", durationMs: 1 }, "ci");
    await recordDeploy("myapp", { success: false, commitBefore: "b", commitAfter: "b", durationMs: 1 }, "ci");

    expect((await readdir(tmpDir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(await getHistory()).toHaveLength(2);
  });
});

// save() queues its writes: each write starts after the previous has settled
// and serialises the list as it is then. Without the queue two overlapping
// saves race, and the older snapshot renamed last silently drops the newer
// entries from the file.
describe("save: writes are queued one after another", () => {
  it("keeps both entries when a second write is requested while the first write's rename is in flight", async () => {
    let onFirstRenameReached: () => void = () => {};
    const firstRenameReached = new Promise<void>((resolve) => {
      onFirstRenameReached = resolve;
    });
    let releaseFirstRename: () => void = () => {};
    const firstRenameReleased = new Promise<void>((resolve) => {
      releaseFirstRename = resolve;
    });
    let onSecondRenameDone: () => void = () => {};
    const secondRenameDone = new Promise<void>((resolve) => {
      onSecondRenameDone = resolve;
    });
    let renameCalls = 0;
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.doMock("node:fs/promises", () => ({
      ...actual,
      rename: vi.fn(async (from: string, to: string) => {
        renameCalls += 1;
        if (renameCalls === 1) {
          onFirstRenameReached();
          await firstRenameReleased;
        }
        await actual.rename(from, to);
        if (renameCalls > 1) onSecondRenameDone();
      }),
    }));
    try {
      const { recordInterrupted } = await freshHistory();
      const first = recordInterrupted("myapp", { commitBefore: "a", durationMs: 1 }, "startup-reconcile", {
        kind: "deploy",
        markerId: "m-first",
      });
      await firstRenameReached;
      const second = recordInterrupted("myapp", { commitBefore: "b", durationMs: 1 }, "startup-reconcile", {
        kind: "rollback",
        markerId: "m-second",
      });
      // Give an unqueued second write the chance to land completely, so that the
      // held first write, released afterwards, overwrites it with its older
      // list. Queued, the second write cannot start while the first rename is
      // held, so the timer fires.
      await Promise.race([secondRenameDone, new Promise((resolve) => setTimeout(resolve, 150))]);
      releaseFirstRename();
      await Promise.all([first, second]);
    } finally {
      vi.doUnmock("node:fs/promises");
    }

    // Whichever write lands last must hold both entries: the file may never
    // regress to the older snapshot, and the marker of the second markerId
    // is deleted only after its entry is durable.
    const disk = JSON.parse(await readFile(join(tmpDir, ".relay-history.json"), "utf-8")) as Array<{ markerId?: string }>;
    expect(disk.map((r) => r.markerId)).toEqual(["m-second", "m-first"]);
  });

  it("still runs the next write after a failed one, which rejects only its own caller", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const rename = vi.fn(async (from: string, to: string) => {
      if (rename.mock.calls.length === 1) {
        throw Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" });
      }
      await actual.rename(from, to);
    });
    vi.doMock("node:fs/promises", () => ({ ...actual, rename }));
    try {
      const { recordInterrupted } = await freshHistory();
      const first = recordInterrupted("myapp", { commitBefore: "a", durationMs: 1 }, "startup-reconcile", {
        kind: "deploy",
        markerId: "m-failing",
      });
      const second = recordInterrupted("myapp", { commitBefore: "b", durationMs: 1 }, "startup-reconcile", {
        kind: "rollback",
        markerId: "m-after-failure",
      });
      await expect(first).rejects.toThrow("EACCES: permission denied, rename");
      const secondRecord = await second;
      expect(secondRecord.markerId).toBe("m-after-failure");
    } finally {
      vi.doUnmock("node:fs/promises");
    }
    const disk = JSON.parse(await readFile(join(tmpDir, ".relay-history.json"), "utf-8")) as Array<{ markerId?: string }>;
    expect(disk.filter((r) => r.markerId === "m-after-failure")).toHaveLength(1);
  });
});

// ── recordInterrupted ────────────────────────────────────────────────────────

describe("recordInterrupted", () => {
  it("stores an interrupted record with the marker's commit and duration, and persists it", async () => {
    const { recordInterrupted, getHistory } = await freshHistory();
    const before = Date.now();
    const record = await recordInterrupted("myapp", { commitBefore: "abc123", durationMs: 4200 }, "startup-reconcile");

    expect(record).toMatchObject({
      id: "d-1",
      app: "myapp",
      status: "interrupted",
      commitBefore: "abc123",
      commitAfter: "",
      durationMs: 4200,
      triggeredBy: "startup-reconcile",
    });
    expect(Date.parse(record.createdAt)).toBeGreaterThanOrEqual(before);
    expect(await getHistory("myapp")).toEqual([record]);
    expect(JSON.parse(await readFile(join(tmpDir, ".relay-history.json"), "utf-8"))).toEqual([record]);
  });

  it("shares the id counter and the 100-record cap with recordDeploy", async () => {
    // 100 records, newest first (d-100 ... d-1), so the next record is d-101 and d-1 falls off.
    const existing = Array.from({ length: 100 }, (_, i) => ({
      id: `d-${100 - i}`,
      app: "myapp",
      status: "success",
      commitBefore: "a",
      commitAfter: "b",
      durationMs: 1,
      triggeredBy: "ci",
      createdAt: new Date().toISOString(),
    }));
    await writeFile(join(tmpDir, ".relay-history.json"), JSON.stringify(existing));

    const { recordInterrupted, recordDeploy, getHistory } = await freshHistory();
    const interrupted = await recordInterrupted("myapp", { commitBefore: "a", durationMs: 1 }, "startup-reconcile");
    const { record: deployed } = await recordDeploy("myapp", { success: true, commitBefore: "a", commitAfter: "b", durationMs: 1 }, "ci");

    expect(interrupted.id).toBe("d-101");
    expect(deployed.id).toBe("d-102");
    const list = await getHistory();
    expect(list).toHaveLength(100);
    expect(list.slice(0, 2).map((r) => r.id)).toEqual(["d-102", "d-101"]);
    expect(list.find((r) => r.id === "d-1" || r.id === "d-2")).toBeUndefined();
  });
});

// ── the interrupted entry's kind and marker id (reconcile correlation) ────────

describe("recordInterrupted — kind and markerId", () => {
  it("carries kind and markerId on an interrupted entry and persists them", async () => {
    const { recordInterrupted, getHistory } = await freshHistory();
    const record = await recordInterrupted(
      "myapp",
      { commitBefore: "abc123", durationMs: 4200 },
      "startup-reconcile",
      { kind: "rollback", markerId: "m-uuid-1" },
    );

    expect(record).toMatchObject({ status: "interrupted", kind: "rollback", markerId: "m-uuid-1" });
    expect((await getHistory("myapp"))[0]).toMatchObject({ kind: "rollback", markerId: "m-uuid-1" });
    expect(JSON.parse(await readFile(join(tmpDir, ".relay-history.json"), "utf-8"))[0]).toMatchObject({
      kind: "rollback",
      markerId: "m-uuid-1",
    });
  });

  it("records an interrupted deploy with kind deploy", async () => {
    const { recordInterrupted } = await freshHistory();
    const record = await recordInterrupted(
      "myapp",
      { commitBefore: "abc", durationMs: 1 },
      "startup-reconcile",
      { kind: "deploy", markerId: "m-deploy-1" },
    );
    expect(record.kind).toBe("deploy");
  });

  // An operation that ran to an outcome is unchanged: a deploy/rollback
  // record carries neither kind nor markerId, only interrupted entries do.
  it("recordDeploy entries carry no kind and no markerId", async () => {
    const { recordDeploy, getHistory } = await freshHistory();
    const { record } = await recordDeploy(
      "myapp",
      { success: true, commitBefore: "a", commitAfter: "b", durationMs: 5 },
      "api",
    );
    expect("kind" in record).toBe(false);
    expect("markerId" in record).toBe(false);
    const stored = (await getHistory("myapp"))[0]!;
    expect("kind" in stored).toBe(false);
    expect("markerId" in stored).toBe(false);
  });

  it("keeps at most one entry per marker id when the same marker is recorded twice", async () => {
    const { recordInterrupted, getHistory } = await freshHistory();
    const first = await recordInterrupted("myapp", { commitBefore: "a", durationMs: 1 }, "startup-reconcile", {
      kind: "deploy",
      markerId: "m-once",
    });
    const second = await recordInterrupted("myapp", { commitBefore: "a", durationMs: 1 }, "startup-reconcile", {
      kind: "deploy",
      markerId: "m-once",
    });

    expect(second.id).toBe(first.id);
    expect(await getHistory("myapp")).toHaveLength(1);
    const disk = JSON.parse(await readFile(join(tmpDir, ".relay-history.json"), "utf-8")) as unknown[];
    expect(disk).toHaveLength(1);
  });

  // A previous start wrote the entry and died before deleting the
  // marker. A freshly loaded module reads that entry from disk and records the
  // same marker id no second time.
  it("adds no second entry for a marker id already on disk (fresh module, previous start left it)", async () => {
    const prior = [
      {
        id: "d-5",
        app: "myapp",
        status: "interrupted",
        commitBefore: "abc",
        commitAfter: "",
        durationMs: 7,
        triggeredBy: "startup-reconcile",
        createdAt: new Date().toISOString(),
        kind: "rollback",
        markerId: "m-prior",
      },
    ];
    await writeFile(join(tmpDir, ".relay-history.json"), JSON.stringify(prior));

    const { recordInterrupted, getHistory } = await freshHistory();
    const again = await recordInterrupted("myapp", { commitBefore: "abc", durationMs: 90 }, "startup-reconcile", {
      kind: "rollback",
      markerId: "m-prior",
    });

    expect(again.id).toBe("d-5");
    const list = await getHistory("myapp");
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ durationMs: 7 }); // the original entry, not a new one
    const disk = JSON.parse(await readFile(join(tmpDir, ".relay-history.json"), "utf-8")) as Array<{ markerId?: string }>;
    expect(disk.filter((r) => r.markerId === "m-prior")).toHaveLength(1);
  });

  // A record whose write failed left nothing on disk, so a later attempt
  // with the same marker id records it exactly once.
  it("records a marker id exactly once when an earlier write of it failed", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.doMock("node:fs/promises", () => ({
      ...actual,
      rename: vi.fn(async () => {
        throw Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" });
      }),
    }));
    try {
      const { recordInterrupted } = await freshHistory();
      await expect(
        recordInterrupted("myapp", { commitBefore: "a", durationMs: 1 }, "startup-reconcile", {
          kind: "deploy",
          markerId: "m-failed",
        }),
      ).rejects.toThrow("EACCES");
    } finally {
      vi.doUnmock("node:fs/promises");
    }
    // The failed write left no entry on disk.
    expect((await readdir(tmpDir)).filter((n) => n === ".relay-history.json")).toEqual([]);

    // The next attempt, on a fresh module with the real fs, records it once.
    vi.resetModules();
    process.env.APPS_DIR = tmpDir;
    const { recordInterrupted, getHistory } = await import("./history.js");
    const rec = await recordInterrupted("myapp", { commitBefore: "a", durationMs: 1 }, "startup-reconcile", {
      kind: "deploy",
      markerId: "m-failed",
    });
    expect(rec).toMatchObject({ markerId: "m-failed" });
    expect(await getHistory("myapp")).toHaveLength(1);
    const disk = JSON.parse(await readFile(join(tmpDir, ".relay-history.json"), "utf-8")) as Array<{ markerId?: string }>;
    expect(disk.filter((r) => r.markerId === "m-failed")).toHaveLength(1);
  });

  it("writes the entry to disk on the second attempt when the first write in the same process failed", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const rename = vi
      .fn(actual.rename)
      .mockRejectedValueOnce(Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" }));
    vi.doMock("node:fs/promises", () => ({ ...actual, rename }));
    try {
      const { recordInterrupted } = await freshHistory();
      const record = () =>
        recordInterrupted("myapp", { commitBefore: "a", durationMs: 1 }, "startup-reconcile", {
          kind: "rollback",
          markerId: "m-retry",
        });
      await expect(record()).rejects.toThrow("EACCES");
      await record();
    } finally {
      vi.doUnmock("node:fs/promises");
    }
    const disk = JSON.parse(await readFile(join(tmpDir, ".relay-history.json"), "utf-8")) as Array<{ markerId?: string }>;
    expect(disk.map((r) => r.markerId)).toEqual(["m-retry"]);
  });

  it("still records two distinct marker ids as two entries", async () => {
    const { recordInterrupted, getHistory } = await freshHistory();
    await recordInterrupted("myapp", { commitBefore: "a", durationMs: 1 }, "startup-reconcile", {
      kind: "deploy",
      markerId: "m-a",
    });
    await recordInterrupted("myapp", { commitBefore: "b", durationMs: 1 }, "startup-reconcile", {
      kind: "rollback",
      markerId: "m-b",
    });
    expect(await getHistory("myapp")).toHaveLength(2);
  });

  // A history read started together with the first recordInterrupted must
  // not lose the entry: without a shared first load each caller reads the file
  // and replaces the list, so the appended entry can be dropped.
  it("does not lose an entry written at start-up when a history read races the first load", async () => {
    const seed = Array.from({ length: 100 }, (_, i) => ({
      id: `d-${i + 1}`,
      app: "other",
      status: "success",
      commitBefore: "a",
      commitAfter: "b",
      durationMs: 1,
      triggeredBy: "ci",
      createdAt: new Date().toISOString(),
    }));
    await writeFile(join(tmpDir, ".relay-history.json"), JSON.stringify(seed));

    const { recordInterrupted, getHistory } = await freshHistory();
    // Neither is awaited before the other is started, so both reach the
    // first load in the same tick.
    const [entry] = await Promise.all([
      recordInterrupted("race", { commitBefore: "x", durationMs: 1 }, "startup-reconcile"),
      getHistory(),
    ]);

    const after = await getHistory();
    expect(after.some((r) => r.id === entry.id)).toBe(true);
    expect(after.filter((r) => r.app === "race")).toHaveLength(1);
    const disk = JSON.parse(await readFile(join(tmpDir, ".relay-history.json"), "utf-8")) as Array<{ app: string }>;
    expect(disk.filter((r) => r.app === "race")).toHaveLength(1);
  });
});

// The write limit: a write that never settles must end the caller's wait, not
// the write. Only setTimeout is faked (captured, fired by hand); the file
// calls themselves run for real, so a held rename is released by the test.
describe("history write limit", () => {
  function fakeWriteTimer() {
    const timers: Array<{ fn: () => void; fired: boolean }> = [];
    vi.stubGlobal("setTimeout", (fn: () => void) => {
      const timer = { fn, fired: false };
      timers.push(timer);
      return timer as unknown as ReturnType<typeof setTimeout>;
    });
    vi.stubGlobal("clearTimeout", () => {});
    return {
      count: () => timers.length,
      fireLatest() {
        const timer = [...timers].reverse().find((t) => !t.fired)!;
        timer.fired = true;
        timer.fn();
      },
    };
  }

  async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
    // Below the test timeout of 5000 ms, so this error is the one reported.
    const deadline = Date.now() + 3000;
    for (;;) {
      if (await predicate()) return;
      if (Date.now() >= deadline) throw new Error("condition not met within 3000 ms");
      await new Promise((r) => setImmediate(r));
    }
  }

  function holdRename() {
    let reached: () => void = () => {};
    const renameReached = new Promise<void>((resolve) => { reached = resolve; });
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    return {
      renameReached,
      release: () => release(),
      mock: async (actual: typeof import("node:fs/promises").rename, from: string, to: string) => {
        if (to.endsWith(".relay-history.json")) {
          reached();
          await released;
        }
        await actual(from, to);
      },
    };
  }

  it("recordDeploy resolves with the record at the limit and warns the record is not on disk yet", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const hold = holdRename();
    vi.doMock("node:fs/promises", () => ({ ...actual, rename: vi.fn((from: string, to: string) => hold.mock(actual.rename, from, to)) }));
    const timer = fakeWriteTimer();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { recordDeploy, getHistory } = await freshHistory();
      const pending = recordDeploy("myapp", { success: true, commitBefore: "a", commitAfter: "b", durationMs: 1 }, "api");
      await hold.renameReached;
      timer.fireLatest();
      const outcome = await pending;
      const { record } = outcome;
      expect(record.status).toBe("success");
      expect("historyWarning" in outcome).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("not on disk yet"));
      // The running relay serves it from memory even before the write lands.
      expect(await getHistory("myapp")).toHaveLength(1);
      hold.release();
      await until(async () => {
        try {
          return (JSON.parse(await readFile(join(tmpDir, ".relay-history.json"), "utf-8")) as unknown[]).length === 1;
        } catch {
          return false;
        }
      });
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.unstubAllGlobals();
      warn.mockRestore();
    }
  });

  it("a recordDeploy issued after the first reached its limit still waits its own limit and both records land once", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const hold = holdRename();
    const renameMock = vi.fn((from: string, to: string) => hold.mock(actual.rename, from, to));
    const mkdir = vi.fn(actual.mkdir);
    vi.doMock("node:fs/promises", () => ({ ...actual, mkdir, rename: renameMock }));
    const timer = fakeWriteTimer();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { recordDeploy } = await freshHistory();
      const first = recordDeploy("first", { success: true, commitBefore: "a", commitAfter: "b", durationMs: 1 }, "api");
      await hold.renameReached;
      timer.fireLatest();
      await expect(first).resolves.toMatchObject({ record: { app: "first" } });
      const second = recordDeploy("second", { success: true, commitBefore: "a", commitAfter: "b", durationMs: 1 }, "api");
      await until(() => timer.count() >= 2);
      timer.fireLatest();
      await expect(second).resolves.toMatchObject({ record: { app: "second" } });
      // The second write is queued behind the stalled first one. mkdir is the
      // first file call of a write and waits for no other, so a write that
      // was not queued would have made it by now.
      expect(mkdir).toHaveBeenCalledTimes(1);
      hold.release();
      await until(async () => {
        try {
          return (JSON.parse(await readFile(join(tmpDir, ".relay-history.json"), "utf-8")) as unknown[]).length === 2;
        } catch {
          return false;
        }
      });
      const disk = JSON.parse(await readFile(join(tmpDir, ".relay-history.json"), "utf-8")) as Array<{ app: string }>;
      expect(disk.map((r) => r.app)).toEqual(["second", "first"]);
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("a history write that fails after its limit is logged and the record stays in memory only", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let reached: () => void = () => {};
    const renameReached = new Promise<void>((resolve) => { reached = resolve; });
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    vi.doMock("node:fs/promises", () => ({
      ...actual,
      rename: vi.fn(async (from: string, to: string) => {
        if (!held && to.endsWith(".relay-history.json")) {
          held = true;
          reached();
          await released;
          throw Object.assign(new Error("EIO: input/output error, rename"), { code: "EIO" });
        }
        await actual.rename(from, to);
      }),
    }));
    const timer = fakeWriteTimer();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { recordDeploy, getHistory } = await freshHistory();
      const pending = recordDeploy("myapp", { success: true, commitBefore: "a", commitAfter: "b", durationMs: 1 }, "api");
      await renameReached;
      timer.fireLatest();
      await expect(pending).resolves.toMatchObject({ record: { app: "myapp" } });
      release();
      await until(() =>
        warn.mock.calls.some(([msg]) => String(msg).includes("failed after the limit") && String(msg).includes("EIO: input/output error") && String(msg).includes("in memory only")),
      );
      expect(await getHistory("myapp")).toHaveLength(1);
      await expect(readFile(join(tmpDir, ".relay-history.json"), "utf-8")).rejects.toThrow();
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.unstubAllGlobals();
      warn.mockRestore();
    }
  });

  it("recordInterrupted rejects at the limit, so the marker is kept for the next start", async () => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const hold = holdRename();
    vi.doMock("node:fs/promises", () => ({ ...actual, rename: vi.fn((from: string, to: string) => hold.mock(actual.rename, from, to)) }));
    const timer = fakeWriteTimer();
    try {
      const { recordInterrupted } = await freshHistory();
      const pending = recordInterrupted("myapp", { commitBefore: "a", durationMs: 1 }, "startup-reconcile", {
        kind: "deploy",
        markerId: "m-stalled",
      });
      await hold.renameReached;
      timer.fireLatest();
      await expect(pending).rejects.toThrow(/did not settle/);
      hold.release();
      await until(async () => {
        try {
          return (JSON.parse(await readFile(join(tmpDir, ".relay-history.json"), "utf-8")) as unknown[]).length === 1;
        } catch {
          return false;
        }
      });
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.unstubAllGlobals();
    }
  });
});
