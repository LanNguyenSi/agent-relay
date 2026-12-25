import { execFile } from "node:child_process";
import { childEnv } from "./child-env.js";

/** Default per-step timeout, in milliseconds. Overridable via `.relay.yml`'s
 * `step_timeout_seconds` (see src/config/relay.ts) and passed through
 * `ExecOptions.timeoutMs`. */
export const DEFAULT_STEP_TIMEOUT_MS = 300_000;

/** Default cap on stdout/stderr buffering, applied per stream (stdout and
 * stderr each get their own budget) before execFile kills the child process
 * with ERR_CHILD_PROCESS_STDIO_MAXBUFFER. Node's own default is 1 MB, which
 * is too easy for a chatty build to hit; 16 MiB per stream gives real
 * headroom while still bounding memory use. The combined step output stored
 * on a DeployStep is capped separately (see STEP_OUTPUT_MAX_CHARS in
 * engine.ts). */
export const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/** Default time between the SIGTERM of a limit and SIGKILL, the 10 s
 * `docker stop` uses: time for a child to stop its own helpers in order. */
const DEFAULT_KILL_GRACE_MS = 10_000;

export interface ExecOptions {
  timeoutMs?: number;
  maxBufferBytes?: number;
  /**
   * How long a child gets to end after it was sent SIGTERM for its time or
   * output limit, before it is sent SIGKILL. Default 10 s.
   */
  killGraceMs?: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /**
   * The effective timeout, in milliseconds, used for this call. Always set
   * by runExec/runShell; optional on the type only so unrelated call sites
   * that build an ExecResult-shaped literal by hand (e.g. mocked test
   * fixtures in files outside this task's scope) keep compiling.
   */
  timeoutMs?: number;
  /**
   * The effective per-stream maxBuffer, in bytes, used for this call.
   * Always set by runExec/runShell, same reasoning as timeoutMs above.
   */
  maxBufferBytes?: number;
  /**
   * Set when execFile ended the process, over its time limit or its buffer
   * cap. A time limit counts whatever the process then did with the signal:
   * one that handles SIGTERM and exits (docker compose exits 130) is a
   * timeout too, also with exit 0, and `exitCode` is then never 0. One that
   * ignores the signal is killed after `killGraceMs`. Absent when
   * the process was seen to exit on its own or was signalled from outside.
   */
  killReason?: "timeout" | "maxbuffer";
}

/** Runs `command` without a shell. The child's environment is `childEnv()`
 * (an allowlist, see child-env.ts), not the relay's `process.env`. */
export function runExec(
  command: string,
  args: string[],
  cwd: string,
  opts: ExecOptions = {},
): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const maxBufferBytes = opts.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  const killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  return new Promise((resolve) => {
    let killTimer: NodeJS.Timeout | undefined;
    const child = execFile(
      command,
      args,
      { cwd, env: childEnv(), timeout: timeoutMs, maxBuffer: maxBufferBytes },
      (error, stdout, stderr) => {
        clearTimeout(killTimer);
        let killReason: "timeout" | "maxbuffer" | undefined;
        if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          killReason = "maxbuffer";
        } else if (child.killed) {
          // True only when execFile's own signal reached a child not yet reaped
          // (one that just ended counts too): outside the cap, the limit. The
          // child may have handled it and exited with a code, 0 included
          // (no `error` at all), so neither `error` nor its code can tell.
          // `error.killed` cannot either: it is also set for a child that had
          // already exited and only left its pipes open past the limit.
          killReason = "timeout";
        }
        let stderrText = stderr?.toString() ?? "";
        if (
          error
          && typeof error.code === "string"
          && error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
        ) {
          // Spawn-level failures (ENOENT for a missing binary or cwd, EACCES
          // for a non-executable file) never write to the child's stderr, so
          // error.message ("spawn docker ENOENT") is the only diagnostic;
          // without it callers that print stderr show a silent failure. The
          // max-buffer kill keeps its stderr untouched (the child may have
          // written real output before the kill).
          stderrText = stderrText ? `${stderrText}\n${error.message}` : error.message;
        }
        resolve({
          stdout: stdout?.toString() ?? "",
          stderr: stderrText,
          // A killed child that exited 0 carries no `error`: still a failure.
          exitCode: error?.code !== undefined ? (typeof error.code === "number" ? error.code : 1) : killReason ? 1 : 0,
          timeoutMs,
          maxBufferBytes,
          ...(killReason ? { killReason } : {}),
        });
      },
    );
    // At each limit execFile sends SIGTERM and then waits for the child, however
    // long that takes; a second SIGTERM follows when the other limit is reached
    // too, and `??=` keeps the grace period of the first. It sends through
    // `child.kill`, the one place that also sees the output limit, so the grace
    // period starts here. SIGKILL goes to the direct child only and does nothing
    // to one that has exited.
    const kill = child.kill.bind(child);
    child.kill = (signal) => {
      killTimer ??= setTimeout(() => kill("SIGKILL"), killGraceMs);
      return kill(signal);
    };
  });
}

/**
 * Trust boundary: runShell executes an arbitrary shell command string via
 * /bin/sh -c. Exactly two sources of `command` are allowed: (1) .relay.yml
 * fields under operator control (pre_update, post_update, command), where
 * operators who have push access to .relay.yml are trusted to supply these
 * values; and (2) fixed command strings chosen by the code itself, with no
 * caller-, request- or config-derived part in them (the `free -m | awk` and
 * `df -h / | awk` pipelines in GET /api/system are the example). Nothing
 * else may reach this function: user-supplied or network-derived input is
 * NOT safe here, and all docker and git invocations that accept external
 * data must use runExec with an arg array instead.
 */
export async function runShell(
  command: string,
  cwd: string,
  opts: ExecOptions = {},
): Promise<ExecResult> {
  return runExec("/bin/sh", ["-c", command], cwd, opts);
}
