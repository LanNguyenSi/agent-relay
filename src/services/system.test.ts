/**
 * The host-metrics collector, per platform, with its environment injected. A
 * file of its own because it tests a module of its own.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import type { CpuInfo } from "node:os";

const readFileMock = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", async (orig) => ({
  ...(await orig<typeof import("node:fs/promises")>()),
  readFile: readFileMock,
}));
// Loading the collector must not load a deploy module.
vi.mock("../deploy/exec.js", () => {
  throw new Error("system.ts must not load deploy/exec");
});
vi.mock("../deploy/child-env.js", () => {
  throw new Error("system.ts must not load deploy/child-env");
});

import { collectSystemMetrics, type SystemDeps } from "./system.js";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const FREE = [
  "               total        used        free      shared  buff/cache   available",
  "Mem:            4096        1024        2000          10         800        2900",
  "Swap:           1000           5         995",
].join("\n");
const DF = "Filesystem      Size  Used Avail Use% Mounted on\noverlay         228G   50G  150G  25% /\n";

// 16384 bytes per page, so 64 pages are 1 MiB. Used: (6400 - 640 + 1280 + 320)
// pages = 115 MiB; every term changes the result by a different amount.
const VM_STAT_LINES = [
  "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
  "Pages free:                               99999.",
  "Pages active:                             88888.",
  "Pages wired down:                          1280.",
  "Pages purgeable:                            640.",
  "File-backed pages:                        77777.",
  "Anonymous pages:                           6400.",
  "Pages stored in compressor:               66666.",
  "Pages occupied by compressor:               320.",
];
const VM_STAT = VM_STAT_LINES.join("\n");

/** A fake process runner that knows only these command lines. */
function runner(outputs: Record<string, string | null>): SystemDeps["run"] {
  return async (command, args) => outputs[[command, ...args].join(" ")] ?? null;
}

/** A volume of `total` GiB with `available` GiB left. */
function volume(total: number, available: number) {
  return { bsize: 4096, blocks: (total * GIB) / 4096, bavail: (available * GIB) / 4096 };
}

function volumes(table: Record<string, ReturnType<typeof volume>>): SystemDeps["statfs"] {
  return async (path) => {
    const found = table[path];
    if (!found) throw new Error(`ENOENT ${path}`);
    return found;
  };
}

function core(user: number, nice: number, sys: number, idle: number, irq: number): CpuInfo {
  return { model: "x", speed: 1, times: { user, nice, sys, idle, irq } };
}

/** Two successive samples; between them 300 units pass, 100 of them idle. */
function coreSamples(): SystemDeps["cpus"] {
  return vi
    .fn<SystemDeps["cpus"]>()
    .mockReturnValueOnce([core(10, 10, 10, 10, 10), core(0, 0, 0, 50, 0)])
    .mockReturnValueOnce([core(60, 60, 60, 60, 60), core(0, 0, 0, 100, 0)]);
}

const NO_DISK = { used: null, total: null, percent: null };

afterEach(() => readFileMock.mockReset());

describe("collectSystemMetrics on Linux", () => {
  const linux = (outputs: Record<string, string | null>) =>
    collectSystemMetrics({ platform: "linux", run: runner(outputs), cpuIntervalMs: 0 });

  it("reads /proc/stat, free -m and df -h /", async () => {
    readFileMock
      .mockResolvedValueOnce("cpu  100 0 100 700 100 0 0 0\n")
      .mockResolvedValueOnce("cpu  250 0 150 750 150 0 0 0\n");
    expect(await linux({ "free -m": FREE, "df -h /": DF })).toEqual({
      cpu: { usage: 66.7 },
      memory: { usedMb: 1024, totalMb: 4096 },
      disk: { used: "50G", total: "228G", percent: "25%" },
    });
  });

  const memory = { usedMb: 1024, totalMb: 4096 };
  const disk = { used: "50G", total: "228G", percent: "25%" };
  it.each([
    ["free fails", null, DF, { usedMb: null, totalMb: null }, disk],
    ["df fails", FREE, null, memory, NO_DISK],
    ["both print nothing", "", "", { usedMb: null, totalMb: null }, NO_DISK],
    ["the Mem row lacks used", "Mem: 4096", DF, { usedMb: null, totalMb: 4096 }, disk],
    ["free prints no number", "Mem: - 0", DF, { usedMb: 0, totalMb: null }, disk],
    ["the df row stops at used", FREE, "header\noverlay 200G 50G", memory, { used: "50G", total: "200G", percent: null }],
  ])("keeps the readable values when %s", async (_name, free, df, wantMemory, wantDisk) => {
    readFileMock.mockRejectedValue(new Error("ENOENT"));
    expect(await linux({ "free -m": free, "df -h /": df })).toEqual({
      cpu: { usage: null },
      memory: wantMemory,
      disk: wantDisk,
    });
  });

  // /proc/stat exists on Linux only, so the default interval of this reader is
  // measured here, not through the route.
  it("takes the two CPU samples 200 ms apart by default", async () => {
    readFileMock.mockResolvedValue("cpu  100 0 100 700 100 0 0 0\n");
    const startedAt = performance.now();
    await collectSystemMetrics({ platform: "linux", run: runner({}) });
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(190);
  });

  it("starts free and df without waiting for each other", async () => {
    readFileMock.mockRejectedValue(new Error("ENOENT"));
    const pending: Array<() => void> = [];
    const result = collectSystemMetrics({
      platform: "linux",
      run: () => new Promise((resolve) => pending.push(() => resolve(null))),
    });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending.forEach((finish) => finish());
    await result;
  });
});

describe("collectSystemMetrics on macOS", () => {
  const mac = (overrides: Partial<SystemDeps> = {}) =>
    collectSystemMetrics({
      platform: "darwin",
      cpus: coreSamples(),
      cpuIntervalMs: 0,
      totalmem: () => 8 * GIB,
      run: runner({ vm_stat: VM_STAT }),
      statfs: volumes({ "/": volume(100, 90), "/System/Volumes/Data": volume(200, 50) }),
      ...overrides,
    });

  it("reads core times, vm_stat and the data volume", async () => {
    expect(await mac()).toEqual({
      cpu: { usage: 66.7 },
      memory: { usedMb: 115, totalMb: 8192 },
      disk: { used: "150G", total: "200G", percent: "75%" },
    });
  });

  it.each([
    "page size",
    "Anonymous pages",
    "Pages purgeable",
    "Pages wired down",
    "Pages occupied by compressor",
  ])("has no used memory when vm_stat lacks the %s", async (missing) => {
    const output = VM_STAT_LINES.filter((line) => !line.includes(missing)).join("\n");
    expect((await mac({ run: runner({ vm_stat: output }) })).memory).toEqual({ usedMb: null, totalMb: 8192 });
  });

  const throws = () => {
    throw new Error("unreadable");
  };
  it.each<[string, Partial<SystemDeps>, object]>([
    ["vm_stat", { run: runner({}) }, { memory: { usedMb: null, totalMb: 8192 } }],
    ["vm_stat (cannot be started)", { run: async () => Promise.reject(new Error("EMFILE")) }, { memory: { usedMb: null, totalMb: 8192 } }],
    ["the total memory (throws)", { totalmem: throws }, { memory: { usedMb: 115, totalMb: null } }],
    ["the total memory (0)", { totalmem: () => 0 }, { memory: { usedMb: 115, totalMb: null } }],
    ["the volume (rejects)", { statfs: volumes({}) }, { disk: NO_DISK }],
    ["the volume (no blocks)", { statfs: async () => volume(0, 0) }, { disk: NO_DISK }],
    ["the core list (empty)", { cpus: () => [] }, { cpu: { usage: null } }],
    ["the core list (throws)", { cpus: throws }, { cpu: { usage: null } }],
  ])("reports only %s as null", async (_name, overrides, changed) => {
    expect(await mac(overrides)).toEqual({
      cpu: { usage: 66.7 },
      memory: { usedMb: 115, totalMb: 8192 },
      disk: { used: "150G", total: "200G", percent: "75%" },
      ...changed,
    });
  });

  // The strings follow `df -h`: powers of 1024, rounded up, one decimal below 10.
  it.each([
    [512, 0, "512", "512", "100%"],
    [1024 * MIB * 4.44, 0, "4.5G", "4.5G", "100%"],
    [1024 * GIB * 2, 1024 * GIB, "1.0T", "2.0T", "50%"],
    [1000 * GIB, 999.5 * GIB, "512M", "1000G", "1%"],
    [1023.5 * MIB, 0, "1.0G", "1.0G", "100%"],
  ])("formats a volume of %d bytes with %d available", async (total, available, used, size, percent) => {
    const got = await mac({ statfs: async () => ({ bsize: 1, blocks: total, bavail: available }) });
    expect(got.disk).toEqual({ used, total: size, percent });
  });
});

describe("collectSystemMetrics on Windows", () => {
  const windows = (overrides: Partial<SystemDeps> = {}) =>
    collectSystemMetrics({
      platform: "win32",
      env: {},
      cpus: coreSamples(),
      cpuIntervalMs: 0,
      totalmem: () => 8 * GIB,
      freemem: () => 3 * GIB,
      run: async () => {
        throw new Error("Windows starts no process");
      },
      statfs: volumes({ "C:\\": volume(100, 40), "D:\\": volume(200, 50) }),
      ...overrides,
    });

  it.each([
    ["the system drive the environment names", { SystemDrive: "D:" }, { used: "150G", total: "200G", percent: "75%" }],
    ["C: when it names none", {}, { used: "60G", total: "100G", percent: "60%" }],
  ])("reads %s, with core times and Node's memory", async (_name, env, disk) => {
    expect(await windows({ env })).toEqual({
      cpu: { usage: 66.7 },
      memory: { usedMb: 5120, totalMb: 8192 },
      disk,
    });
  });

  const throws = () => {
    throw new Error("unreadable");
  };
  it.each<[string, Partial<SystemDeps>, object]>([
    ["free memory", { freemem: throws }, { usedMb: null, totalMb: 8192 }],
    ["total memory", { totalmem: throws }, { usedMb: null, totalMb: null }],
  ])("has null for unreadable %s", async (_name, overrides, memory) => {
    expect((await windows(overrides)).memory).toEqual(memory);
  });
});
