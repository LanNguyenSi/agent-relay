/**
 * Read and write .env files for managed apps.
 *
 * Deliberately minimal: a flat list of key=value entries. No support for
 * export prefixes or interpolation: the panel surfaces a plain key/value
 * editor, so values are literal. The .env format we emit is a
 * Compose-compatible subset (https://docs.docker.com/compose/environment-variables/env-file/);
 * line breaks in a value are written as escapes, so it stays on one line.
 *
 * A write edits the file it finds: `envUnits` gives the lines that set a
 * variable, only the units of changed and removed keys are replaced or
 * dropped, and new keys are appended. Comments, blank lines and the other lines
 * the API does not read keep their bytes; an unread line behind a changed key
 * that sets it again goes too. Whether a write is refused does not depend on
 * which of the sent values are the stored ones (see `refuseWrite`). Documented
 * in docs.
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

// A line that sets a variable as Compose reads it, with the lines of a quoted
// value that runs further. Blank lines, comments and other lines belong to no
// unit.
interface EnvUnit {
  /** Byte offsets in the file; `end` lies behind the line end. */
  start: number;
  end: number;
  /** The line end of the unit's last line. */
  eol: string;
  /** The variable of the unit's first statement. */
  key: string;
  /** The variables of further statements behind closing quotes. */
  later: string[];
  /** The quote of a value of this unit that never closes, or "". */
  open: string;
  /** What the API reads from the unit; null for a line it does not read. */
  entry: EnvEntry | null;
}

// Space as Compose skips it inside a line, U+0085 included.
const SPACE = "[\\t\\v\\f\\r \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]";

// A statement as Compose reads it: a name, then `=` or `:` and maybe the quote
// that opens the value, or nothing more on the line (the name alone). Also
// after `export`, and with names the API does not accept.
const STATEMENT = new RegExp(
  `${SPACE}*(?:export${SPACE}+)?([\\p{L}\\p{N}_.\\-[\\]]+)${SPACE}*(?:[=:]${SPACE}*(["'])?|(?![^\\n]))`,
  "uy",
);

// Where the quote opened before `from` closes, on this line or a later one. A
// backslash takes the next character with it.
function closingQuote(text: string, from: number, quote: string): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === quote) return i;
  }
  return -1;
}

// The line end of the line that holds `at`: where its text stops, and the end.
function lineEnd(text: string, at: number): { stop: number; eol: string } {
  const lf = text.indexOf("\n", at);
  if (lf < 0) return { stop: text.length, eol: "" };
  return text[lf - 1] === "\r" ? { stop: lf - 1, eol: "\r\n" } : { stop: lf, eol: "\n" };
}

// The entry the API reads from a line, or from the lines of a multi-line value.
// Lines that do not match `KEY=VALUE` give none: a noisy parser would make the
// panel refuse to open existing real-world files.
function readEntry(text: string): EnvEntry | null {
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

function bomLength(data: Buffer): number {
  return data.subarray(0, BOM.length).equals(BOM) ? BOM.length : 0;
}

// The one split reading and writing share: the units in file order. The file is
// their bytes and the bytes between them, so an edit copies what it does not
// replace. A quote that never closes adds no line to its unit. Nothing is kept
// per line: a 1 MiB file of short lines stays cheap.
function* envUnits(data: Buffer): Generator<EnvUnit> {
  const skip = bomLength(data);
  const text = data.toString("utf8", skip);
  // The start of the current line, in characters and in bytes.
  let at = 0;
  let start = skip;
  while (at < text.length) {
    STATEMENT.lastIndex = at;
    let statement = STATEMENT.exec(text);
    const key = statement?.[1];
    const later: string[] = [];
    let last = at;
    let multiline = false;
    let open = "";
    while (statement) {
      const quote = statement[2];
      const close = quote ? closingQuote(text, STATEMENT.lastIndex, quote) : -1;
      if (close < 0) {
        open = quote ?? "";
        break;
      }
      // Only the first statement starts at the line start.
      if (last === at) multiline = close > lineEnd(text, at).stop;
      last = close;
      // Compose reads on behind a closing quote.
      STATEMENT.lastIndex = close + 1;
      statement = STATEMENT.exec(text);
      if (statement) later.push(statement[1]!);
    }

    const { stop, eol } = lineEnd(text, last);
    const from = at;
    let end = start;
    while (at <= stop && at < text.length) {
      const lf = text.indexOf("\n", at);
      at = lf < 0 ? text.length : lf + 1;
      const byte = data.indexOf("\n", end);
      end = byte < 0 ? data.length : byte + 1;
    }
    if (key !== undefined) {
      const entry = readEntry(text.slice(from, multiline ? stop : lineEnd(text, from).stop));
      yield { start, end, eol, key, later, open, entry };
    }
    start = end;
  }
}

// The value of each key the API reads; a later unit of a key wins.
function readValues(data: Buffer): Map<string, string> {
  const values = new Map<string, string>();
  for (const { entry } of envUnits(data)) {
    if (entry) values.set(entry.key, entry.value);
  }
  return values;
}

// The line end most lines of the file use.
function dominantEol(data: Buffer): string {
  let crlf = 0;
  let lf = 0;
  for (let at = data.indexOf("\n"); at >= 0; at = data.indexOf("\n", at + 1)) {
    if (data[at - 1] === 0x0d) crlf++;
    else lf++;
  }
  return crlf > lf ? "\r\n" : "\n";
}

// Parse a .env file: one entry per key the API reads.
export function parseEnv(contents: string): EnvEntry[] {
  const values = readValues(Buffer.from(contents, "utf8"));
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

// The refusals of a write. None of the texts holds a value.
const setAgainRefusal = (key: string) =>
  new Error(`Cannot write ${key}: an assignment behind a closing quote on a later line of the .env file sets it again`);
const takenInRefusal = (key: string) =>
  new Error(`Cannot write ${key}: a quote in the .env file that never closes would take the line in`);
const tooLargeRefusal = () =>
  new Error("The .env file would exceed 1 MiB; reduce the number or size of the values");

// Refuses a write before the edit. Every sent key counts as one that may be
// rewritten and every other key as removed; which sent values equal the stored
// ones plays no part, so the answer says nothing about that. `lines` holds the
// written line of each sent key, `lastOfKey` where the last entry of each key
// of the file starts.
function refuseWrite(current: Buffer, lines: Map<string, string>, lastOfKey: Map<string, number>): void {
  // Where a key is written: at its last entry, a new one behind the file.
  const writtenAt = (key: string) => lastOfKey.get(key) ?? Infinity;
  // An upper bound of the size of the result, in bytes.
  let size = current.length;
  let unterminated = current.length > bomLength(current) && current.at(-1) !== 0x0a;
  // Per sent key, the bytes of the lines a change of it replaces or drops, and
  // the line end of its last entry.
  const stored = new Map<string, number>();
  const ends = new Map<string, string>();
  // The units with a quote that never closes. Such a quote is the last of its
  // kind in the file, so there are two at most.
  const open: EnvUnit[] = [];
  for (const unit of envUnits(current)) {
    const { start, end, key, entry } = unit;
    if (entry && !lines.has(key)) {
      // The line of a removed key goes, whatever is sent.
      size -= end - start;
      if (end === current.length) unterminated = false;
      continue;
    }
    if (unit.open) open.push(unit);
    if (lines.has(key) && (entry || start > writtenAt(key))) stored.set(key, (stored.get(key) ?? 0) + end - start);
    if (start === writtenAt(key)) ends.set(key, unit.eol);
    // A change of the line's own key removes such a line, so that key is out.
    const set = unit.later.find((later) => later !== key && lines.has(later) && start > writtenAt(later));
    if (set !== undefined) throw setAgainRefusal(set);
  }

  const eol = dominantEol(current);
  let appends = false;
  for (const [key, line] of lines) {
    // A line of the key itself with such a quote goes when the key is written.
    const takenIn = open.some(
      (unit) => unit.entry?.key !== key && writtenAt(key) > unit.start && closingQuote(line, 0, unit.open) >= 0,
    );
    if (takenIn) throw takenInRefusal(key);
    // The larger of the two forms: the stored lines stay or the new one comes.
    const written = Buffer.byteLength(line + (ends.get(key) ?? eol));
    size += Math.max(0, written - (stored.get(key) ?? 0));
    if (!lastOfKey.has(key)) appends = true;
  }
  if (appends && unterminated) size += eol.length;
  if (size > ENV_MAX_BYTES) throw tooLargeRefusal();
}

// The file that holds `entries`, edited from `current`. A key with the value
// the API reads keeps all its lines. A changed key is written where its last
// unit stands; it loses the earlier ones and every line behind that sets it
// again. A key not in `entries` loses its units. A new key is appended. All
// other bytes stay where they are.
function editEnv(current: Buffer, entries: EnvEntry[]): Buffer {
  const serialized = new Map(entries.map((entry) => [entry.key, serializeEnv([entry]).slice(0, -1)]));
  const requested = new Map(entries.map((entry) => [entry.key, entry.value]));

  const values = new Map<string, string>();
  const lastOfKey = new Map<string, number>();
  for (const { start, entry } of envUnits(current)) {
    if (!entry) continue;
    values.set(entry.key, entry.value);
    lastOfKey.set(entry.key, start);
  }
  refuseWrite(current, serialized, lastOfKey);
  // The keys whose value is new or different.
  const changed = new Map([...requested].filter(([key, value]) => values.get(key) !== value));
  // Whether a statement for `key` in the unit at `start` would override the new
  // value: it stands behind the place where that is written.
  const overrides = (key: string, start: number) =>
    changed.has(key) && start > (lastOfKey.get(key) ?? Infinity);

  const out: Buffer[] = [];
  let done = 0;
  const replace = ({ start, end }: EnvUnit, line = "") => {
    if (start > done) out.push(current.subarray(done, start));
    if (line) out.push(Buffer.from(line));
    done = end;
  };
  for (const unit of envUnits(current)) {
    const key = unit.entry?.key;
    if (key !== undefined && requested.get(key) !== values.get(key)) {
      const written = requested.has(key) && lastOfKey.get(key) === unit.start;
      replace(unit, written ? serialized.get(key) + unit.eol : "");
    } else if (overrides(unit.key, unit.start)) {
      replace(unit);
    } else {
      const set = unit.later.find((later) => overrides(later, unit.start));
      // refuseWrite has refused this; a safety net, like the check below.
      if (set !== undefined) throw setAgainRefusal(set);
    }
  }
  out.push(current.subarray(done));

  let result = Buffer.concat(out);
  const added = entries.filter(({ key }) => !values.has(key));
  if (added.length > 0) {
    const eol = dominantEol(current);
    const open = result.length > bomLength(result) && result.at(-1) !== 0x0a;
    const lines = added.map(({ key }) => serialized.get(key) + eol).join("");
    result = Buffer.concat([result, Buffer.from(open ? eol + lines : lines)]);
  }

  // A kept line that opens a quote and never closes it would take in the
  // quote of a line written behind it, and that line would no longer be read.
  const after = readValues(result);
  for (const [key, value] of changed) {
    if (after.get(key) !== value) {
      throw takenInRefusal(key);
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

// The bytes a write edits. A missing file, one readAppEnv refuses and one that
// is not a regular file count as empty, so the write replaces them without
// reading through them.
async function currentEnv(name: string, path: string): Promise<Buffer> {
  try {
    const outcome = await readBoundedRegularBytes(path, {
      maxBytes: ENV_MAX_BYTES,
      followSymlinks: false,
      refuseHardlinks: true,
    });
    return outcome.kind === "content" ? outcome.content : Buffer.alloc(0);
  } catch {
    // A socket cannot even be opened; what is no regular file is replaced.
    const found = await lstat(path).catch(() => null);
    if (found && !found.isFile()) return Buffer.alloc(0);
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
  if (body.length > ENV_MAX_BYTES) throw tooLargeRefusal();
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
