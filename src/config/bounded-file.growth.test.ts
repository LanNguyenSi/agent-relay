import { describe, it, expect, vi, beforeEach } from "vitest";

// A file can grow between the fstat and the read, and a read can return fewer
// bytes than asked. Real files are hard to shape on cue, so these tests stand
// in a handle whose fstat and read behaviour each test sets, and also count
// close calls.

interface FakeHandle {
  isFile: boolean;
  statSize: number;
  // Bytes still available to read; Infinity models a file that never ends.
  available: number;
  // Most bytes one read call returns.
  perRead: number;
  statThrows: boolean;
  readThrows: boolean;
}

const fake: FakeHandle = {
  isFile: true,
  statSize: 4,
  available: Infinity,
  perRead: Infinity,
  statThrows: false,
  readThrows: false,
};
let bytesServed = 0;
let readCalls = 0;
let closeCalls = 0;

vi.mock("node:fs/promises", () => ({
  open: async () => ({
    stat: async () => {
      if (fake.statThrows) throw new Error("stat failed");
      return { isFile: () => fake.isFile, size: fake.statSize };
    },
    read: async (buf: Buffer, offset: number, length: number) => {
      readCalls += 1;
      if (fake.readThrows) throw new Error("read failed");
      const n = Math.min(length, fake.perRead, fake.available - bytesServed);
      // Serve the byte values 0x30 + position (digits first) so order shows.
      for (let i = 0; i < n; i++) buf[offset + i] = 0x30 + ((bytesServed + i) % 10);
      bytesServed += n;
      return { bytesRead: n, buffer: buf };
    },
    close: async () => {
      closeCalls += 1;
    },
  }),
}));

import { readBoundedRegularFile } from "./bounded-file.js";

beforeEach(() => {
  Object.assign(fake, {
    isFile: true,
    statSize: 4,
    available: Infinity,
    perRead: Infinity,
    statThrows: false,
    readThrows: false,
  });
  bytesServed = 0;
  readCalls = 0;
  closeCalls = 0;
});

const opts = { maxBytes: 64, followSymlinks: false };

describe("readBoundedRegularFile read bound", () => {
  it("stops at maxBytes + 1 when the file grows after the size check", async () => {
    const outcome = await readBoundedRegularFile("/ignored", opts);
    expect(outcome).toEqual({ kind: "too_large" });
    expect(bytesServed).toBe(65);
    expect(closeCalls).toBe(1);
  });

  it("refuses on the reported size alone, without reading, when fstat says the file is over the cap", async () => {
    fake.statSize = 65;
    const outcome = await readBoundedRegularFile("/ignored", opts);
    expect(outcome).toEqual({ kind: "too_large" });
    expect(bytesServed).toBe(0);
    expect(closeCalls).toBe(1);
  });
});

describe("readBoundedRegularFile short reads", () => {
  it("keeps reading until end of file when each read returns one byte", async () => {
    fake.statSize = 10;
    fake.available = 10;
    fake.perRead = 1;
    const outcome = await readBoundedRegularFile("/ignored", opts);
    expect(outcome).toEqual({ kind: "content", content: "0123456789" });
    expect(readCalls).toBe(11); // ten one-byte reads, then the zero-byte read that ends the loop
    expect(closeCalls).toBe(1);
  });

  it("still refuses a growing file whose reads are short", async () => {
    fake.statSize = 4;
    fake.perRead = 1;
    const outcome = await readBoundedRegularFile("/ignored", opts);
    expect(outcome).toEqual({ kind: "too_large" });
    expect(bytesServed).toBe(65);
    expect(closeCalls).toBe(1);
  });
});

describe("readBoundedRegularFile closes the handle on every path", () => {
  it("closes once after returning content", async () => {
    fake.statSize = 3;
    fake.available = 3;
    const outcome = await readBoundedRegularFile("/ignored", opts);
    expect(outcome.kind).toBe("content");
    expect(closeCalls).toBe(1);
  });

  it("closes once after refusing a handle that is not a regular file", async () => {
    fake.isFile = false;
    const outcome = await readBoundedRegularFile("/ignored", opts);
    expect(outcome).toEqual({ kind: "not_regular" });
    expect(readCalls).toBe(0);
    expect(closeCalls).toBe(1);
  });

  it("closes once and rethrows when fstat fails", async () => {
    fake.statThrows = true;
    await expect(readBoundedRegularFile("/ignored", opts)).rejects.toThrow("stat failed");
    expect(closeCalls).toBe(1);
  });

  it("closes once and rethrows when a read fails", async () => {
    fake.readThrows = true;
    await expect(readBoundedRegularFile("/ignored", opts)).rejects.toThrow("read failed");
    expect(closeCalls).toBe(1);
  });
});
