/**
 * Read and write .env files for managed apps.
 *
 * Deliberately minimal: a flat list of key=value entries. No support for
 * export prefixes or interpolation: the panel surfaces a plain key/value
 * editor, so values are literal. The .env format we emit is a
 * Compose-compatible subset (https://docs.docker.com/compose/environment-variables/env-file/);
 * line breaks in a value are written as escapes, so it stays on one line.
 *
 * A write edits the file it finds: `splitEnv` cuts it into units, and only the
 * unit of a changed or removed key is replaced or dropped, and new keys are
 * appended. Comments, blank lines and lines the API does not read keep their
 * bytes. Documented in docs.
 */
import { lstat, open, readdir, rename, rm, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { safeAppDir } from "./apps.js";
import { readBoundedRegularBytes, readBoundedRegularFile } from "../config/bounded-file.js";

export interface EnvEntry {
  key: string;
  value: string;
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

// The escapes Compose decodes inside a double-quoted value. Other sequences
// stay as written; Compose's `\0` plus octal digits form is not mirrored.
const ENV_ESCAPES: Record<string, string> = {
  "\\": "\\",
  '"': '"',
  $: "$",
  n: "\n",
  r: "\r",
  t: "\t",
  a: "\x07",
  b: "\b",
  f: "\f",
  v: "\v",
};

// A comment, a blank line, a line the API does not read, or one entry, with
// the line ends that belong to it. An entry whose quoted value runs over
// several lines is one unit.
interface EnvUnit {
  raw: Buffer;
  /** The line end of the unit's last line. */
  end: string;
  /** What the API reads from the unit; null for a unit it does not read. */
  entry: EnvEntry | null;
}

interface EnvLine {
  raw: Buffer;
  /** The line without its end; bytes that are not UTF-8 are replaced here only. */
  text: string;
  end: string;
}

// Only LF ends a line, alone or after a CR.
function splitLines(data: Buffer): EnvLine[] {
  const lines: EnvLine[] = [];
  let start = 0;
  while (start < data.length) {
    const lf = data.indexOf("\n", start);
    const next = lf < 0 ? data.length : lf + 1;
    const end = lf < 0 ? "" : lf > start && data[lf - 1] === 0x0d ? "\r\n" : "\n";
    lines.push({ raw: data.subarray(start, next), text: data.toString("utf8", start, next - end.length), end });
    start = next;
  }
  return lines;
}

// A statement as Compose reads it, up to the quote that opens its value: also
// after `export`, with `:` for `=`, and with keys the API does not read.
const QUOTED_VALUE_START = /\s*(?:export\s+)?[\p{L}\p{N}_.\-[\]]+\s*[=:]\s*(["'])/uy;

// Where the quote opened before `from` on line `first` closes. A backslash
// takes the next character with it; a line end does the same for a last one.
function closingQuote(lines: EnvLine[], first: number, from: number, quote: string) {
  for (let line = first; line < lines.length; line++) {
    const { text } = lines[line]!;
    for (let i = line === first ? from : 0; i < text.length; i++) {
      if (text[i] === "\\") i++;
      else if (text[i] === quote) return { line, after: i + 1 };
    }
  }
  return null;
}

// The last line of the unit that starts on line `first`, and whether the value
// of its first statement runs over lines. Compose reads on behind a closing
// quote, so a later statement on that line can carry the unit further. A quote
// that never closes adds no line.
function unitExtent(lines: EnvLine[], first: number): { last: number; multiline: boolean } {
  let last = first;
  let from = 0;
  let multiline = false;
  for (let statement = 0; ; statement++) {
    QUOTED_VALUE_START.lastIndex = from;
    const open = QUOTED_VALUE_START.exec(lines[last]!.text);
    if (!open) break;
    const close = closingQuote(lines, last, QUOTED_VALUE_START.lastIndex, open[1]!);
    if (!close) break;
    if (statement === 0) multiline = close.line > first;
    last = close.line;
    from = close.after;
  }
  return { last, multiline };
}

// The entry the API reads from a line, or from the lines of a multi-line value.
// Blank lines, comments and lines that do not match `KEY=VALUE` give none: a
// noisy parser would make the panel refuse to open existing real-world files.
function readEntry(text: string): EnvEntry | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const eq = text.indexOf("=");
  if (eq < 0) return null;
  const key = text.slice(0, eq).trim();
  if (!ENV_KEY.test(key)) return null;
  let value = text.slice(eq + 1);
  // Strip a single pair of surrounding quotes if present. Escapes are
  // decoded inside double quotes only, in one pass, so that an escaped
  // backslash followed by `n` does not turn into a line break.
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value
      .slice(1, -1)
      .replace(/\\([\\"$nrtabfv])/g, (_, c: string) => ENV_ESCAPES[c]!);
  } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    value = value.slice(1, -1);
  }
  return { key, value };
}

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

// The one split reading and writing share: `bom` and the units' `raw` joined
// give the file again. `eol` is the line end most lines use.
function splitEnv(data: Buffer): { bom: Buffer; units: EnvUnit[]; eol: string } {
  const bom = data.subarray(0, data.subarray(0, BOM.length).equals(BOM) ? BOM.length : 0);
  const lines = splitLines(data.subarray(bom.length));
  const units: EnvUnit[] = [];
  for (let first = 0; first < lines.length; ) {
    const { last, multiline } = unitExtent(lines, first);
    const own = lines.slice(first, last + 1);
    // A multi-line value keeps its inner line ends, as Compose reads it.
    const text = multiline
      ? own.map((line, i) => (i < own.length - 1 ? line.text + line.end : line.text)).join("")
      : own[0]!.text;
    units.push({ raw: Buffer.concat(own.map((line) => line.raw)), end: lines[last]!.end, entry: readEntry(text) });
    first = last + 1;
  }
  const crlf = lines.filter((line) => line.end === "\r\n").length;
  const lf = lines.filter((line) => line.end === "\n").length;
  return { bom, units, eol: crlf > lf ? "\r\n" : "\n" };
}

// The value of each key the API reads; a later unit of a key wins.
function readValues(units: EnvUnit[]): Map<string, string> {
  return new Map(units.flatMap(({ entry }) => (entry ? [[entry.key, entry.value] as const] : [])));
}

// Parse a .env file: one entry per key the API reads.
export function parseEnv(contents: string): EnvEntry[] {
  const values = readValues(splitEnv(Buffer.from(contents, "utf8")).units);
  return Array.from(values, ([key, value]) => ({ key, value }));
}

// Serialize entries back to canonical .env. Values containing whitespace or
// shell metacharacters are double-quoted with `\`, `"`, `$`, line feed and
// carriage return escaped, so Compose reads them literally; everything else is
// emitted bare. A value the file cannot carry is refused.
export function serializeEnv(entries: EnvEntry[]): string {
  const out: string[] = [];
  for (const { key, value } of entries) {
    if (!ENV_KEY.test(key)) {
      throw new Error(`Invalid env key: ${JSON.stringify(key)}`);
    }
    // No process environment can hold a NUL character.
    if (value.includes("\0")) {
      throw new Error(`Value for ${key} contains a NUL character`);
    }
    // Writing an unpaired surrogate as UTF-8 would replace it.
    if (/\p{Surrogate}/u.test(value)) {
      throw new Error(`Value for ${key} contains an unpaired surrogate`);
    }
    out.push(`${key}=${quoteIfNeeded(value)}`);
  }
  return out.join("\n") + (out.length ? "\n" : "");
}

function quoteIfNeeded(value: string): string {
  // Bare-emit only if the value is printable ASCII without whitespace,
  // quotes, backslashes, or shell metacharacters. Otherwise double-quote and
  // escape.
  if (/^[A-Za-z0-9_./:@+-]*$/.test(value)) return value;
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r");
  return '"' + escaped + '"';
}

// The read cap for an app `.env`: 1 MiB. An env file the panel can edit fits
// far under this; a larger file is refused unread rather than buffered.
const ENV_MAX_BYTES = 1024 * 1024;

// A `.env` that readAppEnv refuses to read: a symlink (O_NOFOLLOW turns the
// open into ELOOP, dangling targets included), a non-regular file that still
// opens (directory, FIFO, device), a regular file with a second hard link, or
// one larger than ENV_MAX_BYTES. The message is deliberately generic (no path,
// no link target, no size, no content) because the route returns it to API
// callers. Decision: an error mapped to 409, not an empty list: an empty list
// would make a compromised or broken app look like it has no env vars and let
// the next PUT rename-replace the link (writeAppEnv writes to a fresh file),
// silently hiding the plant from the operator.
export class EnvFileUnusableError extends Error {
  constructor(name: string) {
    super(
      `Refusing to read ${name}'s .env: it is a symlink, a hard link, larger than 1 MiB or not a regular file`,
    );
    this.name = "EnvFileUnusableError";
  }
}

// Read <appDir>/.env as a bounded regular file (see src/config/bounded-file.ts
// for how the guarantees are built): the open does not follow symlinks
// (O_NOFOLLOW, so a tracked `.env -> /some/host/file` cannot make the relay,
// root in its container, leak any file it can read) and does not block on a
// FIFO (O_NONBLOCK); on the opened handle it is checked to be a regular file,
// to have a link count of one (O_NOFOLLOW does not see a hard link, so a second
// name for some other file on the same filesystem opens like any regular file
// and the link count is the only signal it was not made as a file of its own;
// writeAppEnv's temp-and-rename always leaves exactly one), and to be at most
// ENV_MAX_BYTES, and the read itself is bounded to that cap plus one byte so a
// file that grows after the fstat cannot make the relay buffer more than that.
// A missing .env keeps its long-standing meaning: an empty list. Every other
// outcome (symlink, non-regular, hard link, oversize) throws the same
// EnvFileUnusableError, mapped to 409 by the route.
export async function readAppEnv(name: string): Promise<EnvEntry[]> {
  const dir = await safeAppDir(name);
  const path = resolve(dir, ".env");
  const outcome = await readBoundedRegularFile(path, {
    maxBytes: ENV_MAX_BYTES,
    followSymlinks: false,
    refuseHardlinks: true,
  });
  if (outcome.kind === "missing") return [];
  if (outcome.kind === "content") return parseEnv(outcome.content);
  throw new EnvFileUnusableError(name);
}

// Leftovers of a writeAppEnv that died between creating its temp file and
// renaming it keep the secrets at mode 0600. They are swept before the next
// write, but only when older than this, so a concurrent writer's live temp
// file is never removed.
export const STALE_ENV_TMP_AGE_MS = 10 * 60 * 1000;

// Exactly the names writeAppEnv generates: `.env.<pid>.<uuid>.tmp`.
const ENV_TMP_NAME =
  /^\.env\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

// Best effort: removes stale temp leftovers directly inside `dir` (no
// recursion). An entry goes only if lstat (never following a link) shows a
// regular file owned by this process's uid and older than the threshold;
// removal is unlink by that exact path. Every error is swallowed, and at most
// a count is logged (never names or contents).
async function sweepStaleEnvTmp(dir: string): Promise<void> {
  let removed = 0;
  try {
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    const now = Date.now();
    for (const name of await readdir(dir)) {
      if (!ENV_TMP_NAME.test(name)) continue;
      try {
        const path = resolve(dir, name);
        const st = await lstat(path);
        if (!st.isFile()) continue;
        if (uid === undefined || st.uid !== uid) continue;
        if (!(now - st.mtimeMs > STALE_ENV_TMP_AGE_MS)) continue;
        await unlink(path);
        removed += 1;
      } catch {
        // gone mid-sweep or not removable: skip it
      }
    }
  } catch {
    // unreadable dir: the write below reports its own errors
  }
  if (removed > 0) console.warn(`[env] removed ${removed} stale .env temp file(s) left by an interrupted write`);
}

// The file that holds `entries`, edited from `current`. A key with the value
// the API reads keeps all its units; a changed key is written where its last
// unit stands and loses the earlier ones; a key not in `entries` loses all of
// them; a new key is appended. Every other unit keeps its bytes and its place.
function editEnv(current: Buffer, entries: EnvEntry[]): Buffer {
  const serialized = new Map(entries.map((entry) => [entry.key, serializeEnv([entry]).slice(0, -1)]));
  const requested = new Map(entries.map((entry) => [entry.key, entry.value]));
  const { bom, units, eol } = splitEnv(current);
  const values = readValues(units);
  const lastOfKey = new Map(units.flatMap((unit) => (unit.entry ? [[unit.entry.key, unit] as const] : [])));

  const out: Buffer[] = [];
  for (const unit of units) {
    const key = unit.entry?.key;
    if (key === undefined || requested.get(key) === values.get(key)) out.push(unit.raw);
    else if (requested.has(key) && lastOfKey.get(key) === unit) out.push(Buffer.from(serialized.get(key) + unit.end));
  }
  const added = entries.filter(({ key }) => !values.has(key));
  if (added.length > 0) {
    if (out.length > 0 && out.at(-1)!.at(-1) !== 0x0a) out.push(Buffer.from(eol));
    for (const { key } of added) out.push(Buffer.from(serialized.get(key) + eol));
  }
  const result = Buffer.concat([bom, ...out]);

  // A kept line that opens a quote and never closes it would take in the
  // quote of a line written behind it, and that line would no longer be read.
  const after = readValues(splitEnv(result).units);
  for (const { key, value } of entries) {
    if (values.get(key) !== value && after.get(key) !== value) {
      throw new Error(`Cannot write ${key}: a quote in the .env file that never closes would take the line in`);
    }
  }
  return result;
}

// An existing `.env` that could not be read for a reason readAppEnv has no
// answer for. The message carries no path: the route returns it to callers.
export class EnvFileReadError extends Error {
  constructor(name: string) {
    super(`Cannot read ${name}'s .env; nothing was changed`);
    this.name = "EnvFileReadError";
  }
}

// The bytes a write edits. A missing file and one readAppEnv refuses count as
// empty, so the write replaces them without reading through them.
async function currentEnv(name: string, path: string): Promise<Buffer> {
  try {
    const outcome = await readBoundedRegularBytes(path, {
      maxBytes: ENV_MAX_BYTES,
      followSymlinks: false,
      refuseHardlinks: true,
    });
    return outcome.kind === "content" ? outcome.content : Buffer.alloc(0);
  } catch {
    throw new EnvFileReadError(name);
  }
}

// The last write queued per `.env` path. Writes of one app run one after the
// other, so each edits what the one before it left.
const envWrites = new Map<string, Promise<unknown>>();

// Store `entries` in <appDir>/.env, keeping the lines of the keys they leave
// as they are (see editEnv).
export async function writeAppEnv(name: string, entries: EnvEntry[]): Promise<void> {
  const dir = await safeAppDir(name);
  const path = resolve(dir, ".env");
  const turn = (envWrites.get(path) ?? Promise.resolve()).then(() => replaceEnvFile(name, dir, entries));
  envWrites.set(path, turn.catch(() => undefined));
  await turn;
}

// Write the edited file atomically: create a uniquely named temp
// file in the app dir exclusively (`wx` = O_CREAT|O_EXCL, which fails on any
// existing path, symlink included, so a link planted in the app checkout
// cannot redirect the write), write and fsync through the handle, force the
// mode to 0600 on the handle (immune to umask, and never chmod by path,
// which would follow a symlink), then rename. Prevents a half-written file
// if the process dies mid-write and keeps secrets at rw------- so non-root
// users on the box can't read them via a volume mount that mishandles
// permissions. If `.env` itself is a symlink, rename replaces the link, not
// its target: the link is just a file in the app checkout and the secrets
// land in a fresh regular file the relay owns. A failed write removes the
// temp file it created (best effort, by its exact path) and rethrows; stale
// temp files of earlier crashed writes are swept first. A result larger than
// ENV_MAX_BYTES is refused before the temp file is created: readAppEnv would
// not read it back.
async function replaceEnvFile(name: string, dir: string, entries: EnvEntry[]): Promise<void> {
  const path = resolve(dir, ".env");
  await sweepStaleEnvTmp(dir);
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const body = editEnv(await currentEnv(name, path), entries);
  if (body.length > ENV_MAX_BYTES) {
    throw new Error("The .env file would exceed 1 MiB; reduce the number or size of the values");
  }
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.chmod(0o600);
    await handle.writeFile(body);
    await handle.sync();
    await handle.close();
    await rename(tmp, path);
  } catch (err) {
    await handle.close().catch(() => undefined);
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}
