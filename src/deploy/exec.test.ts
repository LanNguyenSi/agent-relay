/**
 * Tests for the process-spawn wrapper in src/deploy/exec.ts.
 * Runs against REAL child processes to verify:
 * - stdout/stderr capture
 * - exitCode mapping: numeric (N), success (0), string code→1 (ENOENT)
 * - spawn errors (ENOENT, EACCES) surface their error.message in stderr
 */
import { describe, it, expect } from "vitest";
import { mkdtemp, chmod, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runExec, runShell, DEFAULT_MAX_BUFFER_BYTES } from "./exec.js";

const cwd = "/tmp";

describe("runExec — stdout/stderr capture", () => {
  it("captures stdout from a successful command", async () => {
    const result = await runExec("node", ["-e", "process.stdout.write('hello')"], cwd);
    expect(result.stdout).toBe("hello");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  it("captures stderr from a command that writes to stderr", async () => {
    const result = await runExec("node", ["-e", "process.stderr.write('err-out')"], cwd);
    expect(result.stderr).toBe("err-out");
    expect(result.exitCode).toBe(0);
  });
});

describe("runExec — exitCode mapping", () => {
  it("returns exitCode=0 for a successful process", async () => {
    const result = await runExec("node", ["-e", ""], cwd);
    expect(result.exitCode).toBe(0);
  });

  it("returns the exact numeric exit code when process exits non-zero (code=2)", async () => {
    const result = await runExec("node", ["-e", "process.exit(2)"], cwd);
    expect(result.exitCode).toBe(2);
  });

  it("returns the exact numeric exit code for exit(127)", async () => {
    const result = await runExec("node", ["-e", "process.exit(127)"], cwd);
    expect(result.exitCode).toBe(127);
  });

  it("normalizes a string error code (ENOENT from nonexistent command) to exitCode=1", async () => {
    // When the binary itself doesn't exist, execFile's error has code='ENOENT' (string).
    // The normalization branch: typeof 'ENOENT' !== 'number' → exitCode = 1.
    const result = await runExec("__nonexistent_binary_xyz__", [], cwd);
    expect(result.exitCode).toBe(1);
  });
});

describe("runExec — both stdout and stderr", () => {
  it("captures both stdout and stderr from the same process", async () => {
    const result = await runExec(
      "node",
      ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"],
      cwd,
    );
    expect(result.stdout).toBe("out");
    expect(result.stderr).toBe("err");
    expect(result.exitCode).toBe(3);
  });
});

describe("runShell", () => {
  it("wraps a shell command string and returns result", async () => {
    // `printf`, not `echo -n`: whether a shell's `echo` builtin treats `-n`
    // as a flag or a literal argument is implementation/mode-dependent (e.g.
    // bash invoked as `sh` — which is what /bin/sh is on macOS — ignores
    // echo's options entirely in POSIX mode). `printf` has no such ambiguity
    // across `/bin/sh` implementations.
    const result = await runShell("printf hello", cwd);
    expect(result.stdout.trim()).toBe("hello");
    expect(result.exitCode).toBe(0);
  });

  it("propagates non-zero exit code from shell command", async () => {
    const result = await runShell("exit 5", cwd);
    expect(result.exitCode).toBe(5);
  });
});

describe("runExec: spawn errors surface in stderr", () => {
  it("appends the spawn error message for a nonexistent cwd", async () => {
    const result = await runExec("node", ["-e", "process.exit(0)"], "/nonexistent-cwd-dir-xyz");
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/spawn node ENOENT/);
  });

  it("appends the spawn error message for a nonexistent binary", async () => {
    const result = await runExec("__nonexistent_binary_xyz__", [], cwd);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/spawn __nonexistent_binary_xyz__ ENOENT/);
  });

  it("appends the spawn error message for a non-executable file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "exec-eacces-"));
    try {
      const file = join(dir, "not-executable");
      await writeFile(file, "#!/bin/sh\necho hi\n");
      await chmod(file, 0o644);
      const result = await runExec(file, [], cwd);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      const expected = new RegExp(`spawn ${file.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} EACCES`);
      expect(result.stderr).toMatch(expected);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("runExec: non-spawn outcomes keep stderr untouched", () => {
  it("does not append any error message for a numeric exit code", async () => {
    const result = await runExec(
      "node",
      ["-e", "process.stderr.write('err'); process.exit(4)"],
      cwd,
    );
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toBe("err");
  });

  it("does not append any error message on a timeout kill", async () => {
    const result = await runExec("node", ["-e", "setTimeout(() => {}, 10000)"], cwd, {
      timeoutMs: 300,
    });
    expect(result.killReason).toBe("timeout");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("");
  });

  it("does not append any error message on a max-buffer kill", async () => {
    // stderr is written first: stderr is synchronous on POSIX, so it is
    // buffered before the oversized stdout write triggers the kill.
    const result = await runExec(
      "node",
      ["-e", "process.stderr.write('real-err'); process.stdout.write('y'.repeat(200000))"],
      cwd,
      { maxBufferBytes: 1024 },
    );
    expect(result.killReason).toBe("maxbuffer");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("real-err");
  });
});

describe("runExec: configurable timeout and maxBuffer", () => {
  it("reports the default timeoutMs and no killReason for a normal call", async () => {
    const result = await runExec("node", ["-e", "process.exit(0)"], cwd);
    expect(result.timeoutMs).toBe(300_000);
    expect(result.killReason).toBeUndefined();
  });

  it("pins DEFAULT_MAX_BUFFER_BYTES to 16 MiB per stream", () => {
    expect(DEFAULT_MAX_BUFFER_BYTES).toBe(16 * 1024 * 1024);
  });

  it("reports maxBufferBytes === DEFAULT_MAX_BUFFER_BYTES for a default call", async () => {
    const result = await runExec("node", ["-e", "process.exit(0)"], cwd);
    expect(result.maxBufferBytes).toBe(DEFAULT_MAX_BUFFER_BYTES);
  });

  it("kills a long-running process once opts.timeoutMs elapses and reports killReason 'timeout'", async () => {
    const start = Date.now();
    const result = await runExec(
      "node",
      ["-e", "setTimeout(() => {}, 10000)"],
      cwd,
      { timeoutMs: 300 },
    );
    const elapsed = Date.now() - start;
    expect(result.killReason).toBe("timeout");
    expect(result.exitCode).toBe(1);
    expect(result.timeoutMs).toBe(300);
    expect(elapsed).toBeLessThan(5000);
  });

  it("kills a process that exceeds opts.maxBufferBytes and reports killReason 'maxbuffer'", async () => {
    const result = await runExec(
      "node",
      ["-e", "process.stdout.write('x'.repeat(200000))"],
      cwd,
      { maxBufferBytes: 1024 },
    );
    expect(result.killReason).toBe("maxbuffer");
    expect(result.exitCode).toBe(1);
  });

  it("runShell forwards opts through to runExec (timeout case)", async () => {
    const result = await runShell("sleep 10", cwd, { timeoutMs: 300 });
    expect(result.killReason).toBe("timeout");
    expect(result.exitCode).toBe(1);
    expect(result.timeoutMs).toBe(300);
  });
});

// Who ended the child decides `killReason`, not how the child reacted: docker
// compose handles execFile's SIGTERM and exits 130 on its own, so a timeout
// must not be read off the exit status. Real children, `/bin/sh` so the trap is
// installed well within the limit.
describe("runExec: killReason is timeout only when the time limit ended the child", () => {
  const trap = (exit: number) => `trap 'kill $!; exit ${exit}' TERM; sleep 10 & wait`;
  it.each([
    { child: "handles SIGTERM and exits 130", script: trap(130), timeoutMs: 1000, killReason: "timeout", exitCode: 130 },
    { child: "handles SIGTERM and exits 0", script: trap(0), timeoutMs: 1000, killReason: "timeout", exitCode: 1 },
    { child: "dies by the signal", script: "exec sleep 10", timeoutMs: 1000, killReason: "timeout", exitCode: 1 },
    { child: "exits 130 by itself before the limit", script: "exit 130", timeoutMs: 10_000, killReason: undefined, exitCode: 130 },
    { child: "is killed from outside", script: "kill -TERM $$", timeoutMs: 10_000, killReason: undefined, exitCode: 1 },
    // Its background process keeps the pipes open until the limit passes.
    { child: "has exited by itself when the limit passes", script: "sleep 2 & exit 3", timeoutMs: 1000, killReason: undefined, exitCode: 3 },
  ])("a child that $child", async ({ script, timeoutMs, killReason, exitCode }) => {
    const result = await runExec("/bin/sh", ["-c", script], cwd, { timeoutMs });
    expect({ killReason: result.killReason, exitCode: result.exitCode }).toEqual({ killReason, exitCode });
  });
});
