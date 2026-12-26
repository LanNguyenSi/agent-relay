import { constants } from "node:fs";
import { open } from "node:fs/promises";

// Reads that an app checkout can influence (`.relay.yml`, the compose file)
// go through here. The checkout is attacker-plantable content: a symlink to a
// host file, a FIFO, a device node or a huge file must neither hang the relay
// nor make it read without bound.
//
// How the guarantees are built:
//  - O_NONBLOCK keeps the open of a FIFO from waiting for a writer.
//  - O_NOFOLLOW (unless `followSymlinks`) turns the open of a symlink into
//    ELOOP, dangling links included.
//  - The check that the handle is a regular file happens on the opened
//    handle (fstat), not on a path beforehand, so there is no window between
//    check and use. A device reached through an allowed symlink (for example
//    /dev/zero) opens but is refused here, and is never read.
//  - The size is checked against the cap, and the read itself is bounded to
//    `maxBytes + 1` bytes, so a file that grows after the fstat cannot make
//    the relay buffer more than the cap plus one byte.
//  - With `refuseHardlinks`, a file with more than one hard link is refused,
//    again on the opened handle. O_NOFOLLOW does not see a hard link: a second
//    name for some other file on the same filesystem opens like any regular
//    file, so the link count is the only signal that the path was not created
//    as a file of its own.
//  - The handle is closed in a `finally`.

export type BoundedReadOutcome<T = string> =
  | { kind: "content"; content: T }
  | { kind: "missing" }
  | { kind: "symlink" }
  | { kind: "not_regular" }
  | { kind: "hardlinked" }
  | { kind: "too_large" };

export interface BoundedReadOptions {
  /** Largest accepted file in bytes; a file of exactly this size is read. */
  maxBytes: number;
  /** When false the open uses O_NOFOLLOW and a symlink is refused. */
  followSymlinks: boolean;
  /**
   * When true a regular file whose link count is above one is refused
   * (`hardlinked`) and never read. Absent or false keeps hard links readable.
   */
  refuseHardlinks?: boolean;
}

export async function readBoundedRegularFile(
  path: string,
  options: BoundedReadOptions,
): Promise<BoundedReadOutcome> {
  const outcome = await readBoundedRegularBytes(path, options);
  if (outcome.kind !== "content") return outcome;
  return { kind: "content", content: outcome.content.toString("utf8") };
}

/** The same read, with the bytes as they are in the file. */
export async function readBoundedRegularBytes(
  path: string,
  options: BoundedReadOptions,
): Promise<BoundedReadOutcome<Buffer>> {
  const { maxBytes, followSymlinks, refuseHardlinks = false } = options;
  let flags = constants.O_RDONLY | constants.O_NONBLOCK;
  if (!followSymlinks) flags |= constants.O_NOFOLLOW;

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "missing" };
    // A loop of links (followSymlinks) or O_NOFOLLOW on a link both report
    // ELOOP; only the second is a refusal of a symlink as such.
    if (code === "ELOOP") return { kind: followSymlinks ? "not_regular" : "symlink" };
    throw err;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) return { kind: "not_regular" };
    if (refuseHardlinks && st.nlink > 1) return { kind: "hardlinked" };
    if (st.size > maxBytes) return { kind: "too_large" };

    const limit = maxBytes + 1;
    const buffer = Buffer.alloc(limit);
    let total = 0;
    while (total < limit) {
      const { bytesRead } = await handle.read(buffer, total, limit - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > maxBytes) return { kind: "too_large" };
    return { kind: "content", content: buffer.subarray(0, total) };
  } finally {
    await handle.close();
  }
}
