import { describe, it, expect, vi } from "vitest";

// A file can grow between the fstat and the read. Real files are hard to
// grow on cue, so this test stands in a handle whose fstat reports a small
// regular file while the read side never ends, and asserts that the helper
// stops at maxBytes + 1 bytes and refuses.

let bytesServed = 0;
let statSize = 4;

vi.mock("node:fs/promises", () => ({
  open: async () => ({
    stat: async () => ({ isFile: () => true, size: statSize }),
    read: async (buf: Buffer, offset: number, length: number) => {
      buf.fill(0x61, offset, offset + length);
      bytesServed += length;
      return { bytesRead: length, buffer: buf };
    },
    close: async () => undefined,
  }),
}));

import { readBoundedRegularFile } from "./bounded-file.js";

describe("readBoundedRegularFile read bound", () => {
  it("stops at maxBytes + 1 when the file grows after the size check", async () => {
    bytesServed = 0;
    statSize = 4;
    const outcome = await readBoundedRegularFile("/ignored", { maxBytes: 64, followSymlinks: false });
    expect(outcome).toEqual({ kind: "too_large" });
    expect(bytesServed).toBe(65);
  });

  it("refuses on the reported size alone, without reading, when fstat says the file is over the cap", async () => {
    bytesServed = 0;
    statSize = 65;
    const outcome = await readBoundedRegularFile("/ignored", { maxBytes: 64, followSymlinks: false });
    expect(outcome).toEqual({ kind: "too_large" });
    expect(bytesServed).toBe(0);
  });
});
