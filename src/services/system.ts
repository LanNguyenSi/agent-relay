/**
 * Host metrics for `GET /api/system`, with one reader per platform.
 *
 * Every value is read on its own: one that cannot be read is null and leaves
 * the others in place. Nothing here blocks the event loop, and this module
 * loads no deploy module, so the few child processes it starts are its own:
 * fixed commands with fixed arguments, a time limit, no shell.
 */
import { execFile } from "node:child_process";
import { statfs } from "node:fs/promises";
import os from "node:os";
import { readCpuUsage, sumCoreTimes } from "./cpu.js";

export interface MemoryMetrics {
  usedMb: number | null;
  totalMb: number | null;
}

export interface DiskMetrics {
  used: string | null;
  total: string | null;
  percent: string | null;
}

export interface SystemMetrics {
  cpu: { usage: number | null };
  memory: MemoryMetrics;
  disk: DiskMetrics;
}

/** What the readers take from their environment; replaceable in tests. */
export interface SystemDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  cpus: () => os.CpuInfo[];
  totalmem: () => number;
  freemem: () => number;
  statfs: (path: string) => Promise<{ bsize: number; blocks: number; bavail: number }>;
  /** Standard output of a command that exited 0 in time, else null. */
  run: (command: string, args: string[]) => Promise<string | null>;
  /** Time between the two CPU samples; the default of `readCpuUsage` if absent. */
  cpuIntervalMs?: number;
}

const COMMAND_TIMEOUT_MS = 5_000;
const MIB = 1024 * 1024;
const MACOS_DATA_VOLUME = "/System/Volumes/Data";

function runCommand(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        timeout: COMMAND_TIMEOUT_MS,
        killSignal: "SIGKILL",
        // Only what finds the command and keeps its output format stable: none
        // of the relay's own settings (AUTH_TOKEN) reach the child.
        env: { PATH: process.env.PATH, LC_ALL: "C" },
      },
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

function defaultDeps(): SystemDeps {
  return {
    platform: process.platform,
    env: process.env,
    cpus: () => os.cpus(),
    totalmem: () => os.totalmem(),
    freemem: () => os.freemem(),
    statfs: (path) => statfs(path),
    run: runCommand,
  };
}

const NO_MEMORY: MemoryMetrics = { usedMb: null, totalMb: null };
const NO_DISK: DiskMetrics = { used: null, total: null, percent: null };

function integerOrNull(text: string | undefined): number | null {
  const value = Number.parseInt(text ?? "", 10);
  return Number.isFinite(value) ? value : null;
}

/** Total memory as Node reports it, in bytes; null when it reports none. */
function totalBytes(deps: SystemDeps): number | null {
  try {
    const total = deps.totalmem();
    return total > 0 ? total : null;
  } catch {
    return null;
  }
}

// ── Linux: /proc/stat, free, df ─────────────────────────────────────────────

async function linuxMemory(deps: SystemDeps): Promise<MemoryMetrics> {
  // `free -m`: "Mem: total used free ..."
  const row = (await deps.run("free", ["-m"]))?.split("\n").find((l) => l.includes("Mem:"));
  const cols = row?.trim().split(/\s+/) ?? [];
  return { usedMb: integerOrNull(cols[2]), totalMb: integerOrNull(cols[1]) };
}

async function linuxDisk(deps: SystemDeps): Promise<DiskMetrics> {
  // `df -h /`: a header line, then "filesystem size used avail use% mount".
  const row = (await deps.run("df", ["-h", "/"]))?.split("\n")[1];
  const cols = row?.trim().split(/\s+/) ?? [];
  return { used: cols[2] ?? null, total: cols[1] ?? null, percent: cols[4] ?? null };
}

// ── macOS and Windows ───────────────────────────────────────────────────────

/** Bytes in the units `df -h` prints: powers of 1024, rounded up. */
function humanSize(bytes: number): string {
  const units = ["", "K", "M", "G", "T", "P"];
  const roundUp = (n: number) => (n < 10 ? Math.ceil(n * 10) / 10 : Math.ceil(n));
  let value = bytes;
  let unit = 0;
  while (unit < units.length - 1 && roundUp(value) >= 1024) {
    value /= 1024;
    unit += 1;
  }
  const rounded = roundUp(value);
  const digits = unit > 0 && rounded < 10 ? rounded.toFixed(1) : String(rounded);
  return `${digits}${units[unit]}`;
}

/** The volume that holds `path`; used is the total minus what is available. */
async function volumeUsage(deps: SystemDeps, path: string): Promise<DiskMetrics> {
  const stats = await deps.statfs(path).catch(() => null);
  if (stats === null) return NO_DISK;
  const { bsize, blocks, bavail } = stats;
  const total = bsize * blocks;
  if (!(total > 0)) return NO_DISK;
  const used = total - bsize * bavail;
  return {
    used: humanSize(used),
    total: humanSize(total),
    percent: `${Math.ceil((used / total) * 100)}%`,
  };
}

/**
 * The memory Activity Monitor counts as used, from `vm_stat`: anonymous minus
 * purgeable pages (app memory), wired pages and the pages the compressor
 * occupies. Null when the page size or one of the counters is missing.
 */
function macUsedBytes(vmStat: string): number | null {
  const pageSize = integerOrNull(/page size of (\d+) bytes/.exec(vmStat)?.[1]);
  const pages = (label: string) =>
    integerOrNull(new RegExp(`^${label}:\\s+(\\d+)`, "m").exec(vmStat)?.[1]);
  const anonymous = pages("Anonymous pages");
  const purgeable = pages("Pages purgeable");
  const wired = pages("Pages wired down");
  const compressed = pages("Pages occupied by compressor");
  if (pageSize === null || anonymous === null || purgeable === null || wired === null || compressed === null) {
    return null;
  }
  return (anonymous - purgeable + wired + compressed) * pageSize;
}

async function macMemory(deps: SystemDeps): Promise<MemoryMetrics> {
  const total = totalBytes(deps);
  const vmStat = await deps.run("vm_stat", []);
  const used = vmStat === null ? null : macUsedBytes(vmStat);
  return {
    usedMb: used === null ? null : Math.floor(used / MIB),
    totalMb: total === null ? null : Math.floor(total / MIB),
  };
}

async function windowsMemory(deps: SystemDeps): Promise<MemoryMetrics> {
  const total = totalBytes(deps);
  if (total === null) return NO_MEMORY;
  let usedMb: number | null = null;
  try {
    usedMb = Math.floor((total - deps.freemem()) / MIB);
  } catch {
    // free memory unreadable: the total still stands
  }
  return { usedMb, totalMb: Math.floor(total / MIB) };
}

// ── Readers ─────────────────────────────────────────────────────────────────

interface Reader {
  cpu: (deps: SystemDeps) => Promise<number | null>;
  memory: (deps: SystemDeps) => Promise<MemoryMetrics>;
  disk: (deps: SystemDeps) => Promise<DiskMetrics>;
}

const coreTimesCpu = (deps: SystemDeps) =>
  readCpuUsage(deps.cpuIntervalMs, async () => sumCoreTimes(deps.cpus()));

const linuxReader: Reader = {
  cpu: (deps) => readCpuUsage(deps.cpuIntervalMs),
  memory: linuxMemory,
  disk: linuxDisk,
};

const macReader: Reader = {
  cpu: coreTimesCpu,
  memory: macMemory,
  disk: (deps) => volumeUsage(deps, MACOS_DATA_VOLUME),
};

const windowsReader: Reader = {
  cpu: coreTimesCpu,
  memory: windowsMemory,
  disk: (deps) => volumeUsage(deps, `${deps.env.SystemDrive || "C:"}\\`),
};

/** Read all host metrics with the reader of the platform. Never rejects. */
export async function collectSystemMetrics(overrides: Partial<SystemDeps> = {}): Promise<SystemMetrics> {
  const given = { ...defaultDeps(), ...overrides };
  // A command that cannot even be started is one more unreadable value.
  const deps: SystemDeps = { ...given, run: (command, args) => given.run(command, args).catch(() => null) };
  const reader =
    deps.platform === "darwin" ? macReader : deps.platform === "win32" ? windowsReader : linuxReader;
  const [usage, memory, disk] = await Promise.all([
    reader.cpu(deps),
    reader.memory(deps),
    reader.disk(deps),
  ]);
  return { cpu: { usage }, memory, disk };
}
