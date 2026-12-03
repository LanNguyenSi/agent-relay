import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { link, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { readBoundedRegularFile } from "./bounded-file.js";

// Real-filesystem tests: every file, link and FIFO is created under the OS
// temp directory. A FIFO is the case that hangs a plain read, so each test
// that touches one carries its own short timeout.

const MAX = 16;
const FIFO_TIMEOUT_MS = 3000;

describe("readBoundedRegularFile (real fs)", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(resolve(tmpdir(), "agent-relay-bounded-file-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  for (const followSymlinks of [false, true]) {
    describe(`followSymlinks: ${followSymlinks}`, () => {
      const opts = { maxBytes: MAX, followSymlinks };

      it("reads a regular file", async () => {
        const path = resolve(root, "f");
        await writeFile(path, "name: app\n");
        await expect(readBoundedRegularFile(path, opts)).resolves.toEqual({
          kind: "content",
          content: "name: app\n",
        });
      });

      it("reads an empty regular file", async () => {
        const path = resolve(root, "empty");
        await writeFile(path, "");
        await expect(readBoundedRegularFile(path, opts)).resolves.toEqual({
          kind: "content",
          content: "",
        });
      });

      it("accepts a file of exactly maxBytes", async () => {
        const path = resolve(root, "exact");
        await writeFile(path, "a".repeat(MAX));
        await expect(readBoundedRegularFile(path, opts)).resolves.toEqual({
          kind: "content",
          content: "a".repeat(MAX),
        });
      });

      it("refuses a file of maxBytes + 1", async () => {
        const path = resolve(root, "over");
        await writeFile(path, "a".repeat(MAX + 1));
        await expect(readBoundedRegularFile(path, opts)).resolves.toEqual({ kind: "too_large" });
      });

      it("reports a missing path", async () => {
        await expect(readBoundedRegularFile(resolve(root, "nope"), opts)).resolves.toEqual({
          kind: "missing",
        });
      });

      it("refuses a directory", async () => {
        const path = resolve(root, "dir");
        await mkdir(path);
        await expect(readBoundedRegularFile(path, opts)).resolves.toEqual({ kind: "not_regular" });
      });

      it(
        "refuses a FIFO without blocking",
        async () => {
          const path = resolve(root, "fifo");
          execFileSync("mkfifo", [path]);
          await expect(readBoundedRegularFile(path, opts)).resolves.toEqual({
            kind: "not_regular",
          });
        },
        FIFO_TIMEOUT_MS,
      );

      it(
        "refuses a symlink to a FIFO without blocking",
        async () => {
          const fifo = resolve(root, "fifo");
          execFileSync("mkfifo", [fifo]);
          const link = resolve(root, "link-to-fifo");
          await symlink(fifo, link);
          const outcome = await readBoundedRegularFile(link, opts);
          expect(outcome.kind).toBe(followSymlinks ? "not_regular" : "symlink");
        },
        FIFO_TIMEOUT_MS,
      );

      it("refuses a symlink to /dev/zero as not readable", async () => {
        const link = resolve(root, "zero");
        await symlink("/dev/zero", link);
        const outcome = await readBoundedRegularFile(link, opts);
        expect(outcome.kind).toBe(followSymlinks ? "not_regular" : "symlink");
      });
    });
  }

  it("refuses a symlink to a regular file when links are not followed", async () => {
    const target = resolve(root, "target");
    await writeFile(target, "secret: yes\n");
    const link = resolve(root, "link");
    await symlink(target, link);
    await expect(
      readBoundedRegularFile(link, { maxBytes: MAX, followSymlinks: false }),
    ).resolves.toEqual({ kind: "symlink" });
  });

  it("refuses a dangling symlink when links are not followed", async () => {
    const link = resolve(root, "dangling");
    await symlink(resolve(root, "gone"), link);
    await expect(
      readBoundedRegularFile(link, { maxBytes: MAX, followSymlinks: false }),
    ).resolves.toEqual({ kind: "symlink" });
  });

  it("follows a symlink to a regular file when links are followed", async () => {
    const target = resolve(root, "target");
    await writeFile(target, "ok\n");
    const link = resolve(root, "link");
    await symlink(target, link);
    await expect(
      readBoundedRegularFile(link, { maxBytes: MAX, followSymlinks: true }),
    ).resolves.toEqual({ kind: "content", content: "ok\n" });
  });

  it("reports a dangling symlink as missing when links are followed", async () => {
    const link = resolve(root, "dangling");
    await symlink(resolve(root, "gone"), link);
    await expect(
      readBoundedRegularFile(link, { maxBytes: MAX, followSymlinks: true }),
    ).resolves.toEqual({ kind: "missing" });
  });

  it("refuses a symlink loop as not regular when links are followed", async () => {
    const a = resolve(root, "a");
    const b = resolve(root, "b");
    await symlink(b, a);
    await symlink(a, b);
    await expect(
      readBoundedRegularFile(a, { maxBytes: MAX, followSymlinks: true }),
    ).resolves.toEqual({ kind: "not_regular" });
  });

  it("rethrows an error that is not one of the typed outcomes", async () => {
    const path = resolve(root, "file");
    await writeFile(path, "x");
    // A path through a regular file fails with ENOTDIR, not a typed outcome.
    await expect(
      readBoundedRegularFile(resolve(path, "child"), { maxBytes: MAX, followSymlinks: false }),
    ).rejects.toMatchObject({ code: "ENOTDIR" });
  });
});

// A hard link is a second name for a file that already exists elsewhere on
// the same filesystem. O_NOFOLLOW does not notice it, so a path that must be
// a file of its own is checked by link count on the opened handle.
describe("readBoundedRegularFile: refuseHardlinks (real fs)", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(resolve(tmpdir(), "agent-relay-bounded-hardlink-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function hardlinked(content: string): Promise<string> {
    const original = resolve(root, "original");
    await writeFile(original, content);
    const second = resolve(root, "second-name");
    await link(original, second);
    return second;
  }

  // Each combination of the option (absent, false, true) and the link count
  // (one, two) is its own case. Only `true` with two links refuses.
  it("option absent, one link: reads the file", async () => {
    const path = resolve(root, "single");
    await writeFile(path, "a: 1\n");
    await expect(
      readBoundedRegularFile(path, { maxBytes: MAX, followSymlinks: false }),
    ).resolves.toEqual({ kind: "content", content: "a: 1\n" });
  });

  it("option absent, two links: reads the file", async () => {
    const path = await hardlinked("a: 1\n");
    await expect(
      readBoundedRegularFile(path, { maxBytes: MAX, followSymlinks: false }),
    ).resolves.toEqual({ kind: "content", content: "a: 1\n" });
  });

  it("option false, one link: reads the file", async () => {
    const path = resolve(root, "single");
    await writeFile(path, "a: 1\n");
    await expect(
      readBoundedRegularFile(path, { maxBytes: MAX, followSymlinks: false, refuseHardlinks: false }),
    ).resolves.toEqual({ kind: "content", content: "a: 1\n" });
  });

  it("option false, two links: reads the file", async () => {
    const path = await hardlinked("a: 1\n");
    await expect(
      readBoundedRegularFile(path, { maxBytes: MAX, followSymlinks: false, refuseHardlinks: false }),
    ).resolves.toEqual({ kind: "content", content: "a: 1\n" });
  });

  it("option true, one link: reads the file", async () => {
    const path = resolve(root, "single");
    await writeFile(path, "a: 1\n");
    await expect(
      readBoundedRegularFile(path, { maxBytes: MAX, followSymlinks: false, refuseHardlinks: true }),
    ).resolves.toEqual({ kind: "content", content: "a: 1\n" });
  });

  it("option true, two links: refuses the file as hardlinked", async () => {
    const path = await hardlinked("a: 1\n");
    await expect(
      readBoundedRegularFile(path, { maxBytes: MAX, followSymlinks: false, refuseHardlinks: true }),
    ).resolves.toEqual({ kind: "hardlinked" });
  });

  it("refuses through either name of the pair", async () => {
    await hardlinked("a: 1\n");
    await expect(
      readBoundedRegularFile(resolve(root, "original"), {
        maxBytes: MAX,
        followSymlinks: false,
        refuseHardlinks: true,
      }),
    ).resolves.toEqual({ kind: "hardlinked" });
  });

  it("reads the file again once the second name is gone", async () => {
    const second = await hardlinked("a: 1\n");
    await rm(second);
    await expect(
      readBoundedRegularFile(resolve(root, "original"), {
        maxBytes: MAX,
        followSymlinks: false,
        refuseHardlinks: true,
      }),
    ).resolves.toEqual({ kind: "content", content: "a: 1\n" });
  });

  // The link count is checked before the size, so an oversize hard link is
  // reported as a hard link.
  it("reports an oversize hard link as hardlinked, not too_large", async () => {
    const path = await hardlinked("a".repeat(MAX + 1));
    await expect(
      readBoundedRegularFile(path, { maxBytes: MAX, followSymlinks: false, refuseHardlinks: true }),
    ).resolves.toEqual({ kind: "hardlinked" });
  });

  it("refuses a followed symlink whose target has two links", async () => {
    const target = await hardlinked("a: 1\n");
    const viaLink = resolve(root, "via-symlink");
    await symlink(target, viaLink);
    await expect(
      readBoundedRegularFile(viaLink, { maxBytes: MAX, followSymlinks: true, refuseHardlinks: true }),
    ).resolves.toEqual({ kind: "hardlinked" });
  });
});
