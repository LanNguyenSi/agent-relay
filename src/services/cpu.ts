/**
 * Host CPU usage as the busy share between two samples of cumulative CPU time.
 *
 * The default sample is /proc/stat (Linux): the runtime image is Alpine
 * (BusyBox), whose `top` prints no `Cpu(s)` line, so grepping `top` for it
 * matched top's own process rows and returned a process id, not a CPU
 * percentage. Systems without /proc/stat sample Node's per-core times.
 */
import { readFile } from "node:fs/promises";
import type { CpuInfo } from "node:os";

export interface CpuSample {
  /** Sum of all time columns that count towards the total (user..steal). */
  total: number;
  /** idle + iowait. */
  idle: number;
}

/**
 * Parse the aggregate `cpu` line of /proc/stat. Columns are
 * user nice system idle iowait irq softirq steal guest guest_nice; guest time
 * is already included in user/nice, so only the first eight columns are
 * summed. Returns null when no aggregate line with numeric columns exists.
 */
export function parseProcStat(contents: string): CpuSample | null {
  const line = contents.split("\n").find((l) => /^cpu\s/.test(l));
  if (!line) return null;
  const cols = line.trim().split(/\s+/).slice(1, 9).map(Number);
  if (cols.length < 4 || cols.some((n) => !Number.isFinite(n))) return null;
  const total = cols.reduce((a, b) => a + b, 0);
  const idle = (cols[3] ?? 0) + (cols[4] ?? 0);
  return { total, idle };
}

/** Sum Node's per-core times into one sample; no cores sum to an empty one. */
export function sumCoreTimes(cores: CpuInfo[]): CpuSample {
  let total = 0;
  let idle = 0;
  for (const { times } of cores) {
    total += times.user + times.nice + times.sys + times.idle + times.irq;
    idle += times.idle;
  }
  return { total, idle };
}

/** Busy percentage (0-100, one decimal) between two samples; null when no time elapsed. */
export function cpuUsageBetween(a: CpuSample, b: CpuSample): number | null {
  const totalDelta = b.total - a.total;
  const idleDelta = b.idle - a.idle;
  if (totalDelta <= 0) return null;
  const busy = ((totalDelta - idleDelta) / totalDelta) * 100;
  return Math.round(Math.min(100, Math.max(0, busy)) * 10) / 10;
}

const SAMPLE_INTERVAL_MS = 200;

async function readProcStatSample(): Promise<CpuSample | null> {
  return parseProcStat(await readFile("/proc/stat", "utf8"));
}

/** Sample twice and return the busy percentage; null when unreadable. */
export async function readCpuUsage(
  intervalMs: number = SAMPLE_INTERVAL_MS,
  readSample: () => Promise<CpuSample | null> = readProcStatSample,
): Promise<number | null> {
  try {
    const first = await readSample();
    if (!first) return null;
    await new Promise((r) => setTimeout(r, intervalMs));
    const second = await readSample();
    if (!second) return null;
    return cpuUsageBetween(first, second);
  } catch {
    return null;
  }
}
