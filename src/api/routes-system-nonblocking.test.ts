/**
 * HTTP-layer test of GET /system with the real child processes: it does not
 * block the event loop, the platform picks the reader, and the children get a
 * time limit and none of the relay's environment.
 *
 * Nothing is mocked: stub `free`, `df` and `vm_stat` executables created under
 * `.ap-logs/` are prepended to PATH and `process.platform` is set per case.
 * Each stub sleeps and prints real-format output. A setInterval heartbeat
 * (every 5 ms) counts event-loop turns while the request is pending, both in
 * absolute terms and relative to how long the request stayed pending: a
 * synchronous child process blocks the thread, so the ticks that should have
 * fired during that window are missing and the ratio collapses.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { api } from "./routes.js";
import { env } from "../config/env.js";

const AUTH = `Bearer ${env.AUTH_TOKEN}`;

const HEARTBEAT_MS = 5;
const STUB_SLEEP_S = "0.45";

let stubDir = "";
let previousPath: string | undefined;

function request(pathname: string) {
  return api.fetch(new Request(`http://test${pathname}`, {
    headers: { Authorization: AUTH },
  }));
}

function writeStub(name: string, script: string) {
  writeFileSync(path.join(stubDir, name), `#!/bin/sh\n${script}\n`);
  chmodSync(path.join(stubDir, name), 0o755);
}

function freeStub(total: string) {
  // "Mem: total used free shared buff/cache available"
  writeStub("free", `sleep ${STUB_SLEEP_S}\necho "Mem:  ${total} 1024 2000 10 800 2900"`);
}

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
function setPlatform(value: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { ...platform, value });
}

afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  delete process.env.RELAY_STUB_SECRET;
});

beforeAll(() => {
  const logsRoot = path.join(process.cwd(), ".ap-logs");
  mkdirSync(logsRoot, { recursive: true });
  stubDir = mkdtempSync(path.join(logsRoot, "system-stub-bin-"));

  freeStub("4096");
  // `df -h /`: header line, then "fs size used avail capacity mount".
  writeStub(
    "df",
    `sleep ${STUB_SLEEP_S}\necho 'Filesystem Size Used Avail Capacity Mounted on'\necho '/dev/stub 228Gi 50Gi 150Gi 25% /'`,
  );
  // 64 pages of 16384 bytes are 1 MiB.
  writeStub(
    "vm_stat",
    `sleep ${STUB_SLEEP_S}
cat <<'OUT'
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages wired down: 640.
Pages purgeable: 0.
Anonymous pages: 0.
Pages occupied by compressor: 0.
OUT`,
  );

  previousPath = process.env.PATH;
  process.env.PATH = `${stubDir}:${previousPath ?? ""}`;
});

afterAll(() => {
  if (previousPath !== undefined) process.env.PATH = previousPath;
  rmSync(stubDir, { recursive: true, force: true });
});

type Body = {
  cpu: { usage: number | null };
  memory: { usedMb: number | null; totalMb: number | null };
  disk: { used: string | null; total: string | null; percent: string | null };
};

describe("GET /api/system with real child processes", () => {
  it.each<[NodeJS.Platform, (body: Body) => void]>([
    [
      "linux",
      (body) => {
        expect(body.memory).toEqual({ usedMb: 1024, totalMb: 4096 });
        expect(body.disk).toEqual({ used: "50Gi", total: "228Gi", percent: "25%" });
      },
    ],
    ["darwin", (body) => expect(body.memory.usedMb).toBe(10)],
  ])("keeps the event loop turning while the %s commands sleep", async (os, check) => {
    setPlatform(os);
    // Calibrate the heartbeat's real period on this machine right before
    // measuring (short timers coalesce well above their nominal 5-10 ms),
    // then require that at least 70% of the ticks the calibration period
    // predicts for the pending window actually fired.
    let ticks = 0;
    const heartbeat = setInterval(() => {
      ticks += 1;
    }, HEARTBEAT_MS);
    try {
      const calibrationStart = performance.now();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const msPerTick = (performance.now() - calibrationStart) / ticks;
      ticks = 0;

      const startedAt = performance.now();
      const res = await request("/system");
      const elapsedMs = performance.now() - startedAt;

      expect(res.status).toBe(200);
      // Values only exist if the PATH stubs actually ran and were parsed.
      check((await res.json()) as Body);

      expect(ticks).toBeGreaterThanOrEqual(20);
      expect(ticks).toBeGreaterThanOrEqual(Math.floor((elapsedMs / msPerTick) * 0.7));
    } finally {
      clearInterval(heartbeat);
    }
  });

  it("gives the commands none of the relay's environment", async () => {
    setPlatform("linux");
    process.env.RELAY_STUB_SECRET = "7";
    freeStub("${RELAY_STUB_SECRET:-4096}");
    const res = await request("/system");
    expect(((await res.json()) as Body).memory.totalMb).toBe(4096);
    freeStub("4096");
  });

  it("stops a command after 5 s and still answers with the other values", async () => {
    setPlatform("linux");
    writeStub("free", "echo 'Mem: 4096 1024'\nexec sleep 30");
    const startedAt = performance.now();
    const res = await request("/system");
    const elapsedMs = performance.now() - startedAt;

    expect(res.status).toBe(200);
    const body = (await res.json()) as Body;
    expect(body.memory).toEqual({ usedMb: null, totalMb: null });
    expect(body.disk.used).toBe("50Gi");
    expect(elapsedMs).toBeGreaterThanOrEqual(4_500);
    expect(elapsedMs).toBeLessThan(8_000);
    freeStub("4096");
  }, 15_000);
});
