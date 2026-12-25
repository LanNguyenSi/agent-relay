/**
 * Tests for the process-spawn wrapper in src/deploy/exec.ts.
 * Runs against REAL child processes to verify:
 * - stdout/stderr capture
 * - exitCode mapping: numeric (N), success (0), string code→1 (ENOENT)
 * - spawn errors (ENOENT, EACCES) surface their error.message in stderr
 */
import { describe, it, expect, vi } from "vitest";
import { access, mkdtemp, chmod, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Not the global setTimeout, so fake timers leave it real.
import { setTimeout as realDelay, setImmediate as nextTurn } from "node:timers/promises";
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
    { child: "takes a moment after SIGTERM and exits 130", script: "trap 'kill $!; sleep 0.5; exit 130' TERM; sleep 10 & wait", timeoutMs: 1000, killReason: "timeout", exitCode: 130 },
    // Its background process keeps the pipes open until the limit passes.
    { child: "has exited by itself when the limit passes", script: "sleep 2 & exit 3", timeoutMs: 1000, killReason: undefined, exitCode: 3 },
  ])("a child that $child", async ({ script, timeoutMs, killReason, exitCode }) => {
    const result = await runExec("/bin/sh", ["-c", script], cwd, { timeoutMs });
    expect({ killReason: result.killReason, exitCode: result.exitCode }).toEqual({ killReason, exitCode });
  });
});

// execFile only ever sends SIGTERM. A child that ignores it is left 4 s to
// end by itself and then leaves a file behind: with SIGKILL the call returns
// first and the file is never written.
describe("runExec: a child that ignores SIGTERM is killed after the grace period", () => {
  it.each([
    { limit: "time limit", output: "", opts: { timeoutMs: 1000 }, killReason: "timeout" },
    // More than the cap, in one write; the default time limit stays far off.
    { limit: "output limit", output: "printf '%04096d' 0; ", opts: { maxBufferBytes: 1024 }, killReason: "maxbuffer" },
  ])("at the $limit", async ({ output, opts, killReason }) => {
    const dir = await mkdtemp(join(tmpdir(), "exec-sigkill-"));
    try {
      const survived = join(dir, "survived");
      const script = `trap '' TERM; ${output}sleep 4; : > "$0"`;
      const result = await runExec("/bin/sh", ["-c", script, survived], cwd, { ...opts, killGraceMs: 200 });
      expect(result.killReason).toBe(killReason);
      expect(result.exitCode).not.toBe(0);
      await expect(access(survived)).rejects.toThrow("ENOENT");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("waits 10 s after the signal before SIGKILL when the call names no grace period", async () => {
    const dir = await mkdtemp(join(tmpdir(), "exec-sigkill-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const survived = join(dir, "survived");
      // The output limit, so the signal arrives only after the trap is set.
      const script = `trap '' TERM; printf '%04096d' 0; sleep 4; : > "$0"`;
      let settled = false;
      const call = runExec("/bin/sh", ["-c", script, survived], cwd, { maxBufferBytes: 1024 }).finally(() => {
        settled = true;
      });
      // The only faked timer is the grace period (execFile's own limit is not).
      while (vi.getTimerCount() === 0 && !settled) await nextTurn();
      await vi.advanceTimersByTimeAsync(9_999);
      await realDelay(200);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await call).killReason).toBe("maxbuffer");
      await expect(access(survived)).rejects.toThrow("ENOENT");
    } finally {
      vi.useRealTimers();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { after: "the time limit", script: "exec sleep 10", opts: { timeoutMs: 300 }, killReason: "timeout" },
    // The child ignores SIGTERM, so execFile sends it a second time at the
    // time limit; then it ends by itself.
    {
      after: "the output limit and then the time limit",
      script: "trap '' TERM; printf '%04096d' 0; sleep 1",
      opts: { timeoutMs: 300, maxBufferBytes: 1024 },
      killReason: "maxbuffer",
    },
  ])("leaves no timer behind when the child ends within the grace period after $after", async ({ script, opts, killReason }) => {
    // The grace period is the only timer faked here, so it is all that is counted.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = await runExec("/bin/sh", ["-c", script], cwd, opts);
      expect(result.killReason).toBe(killReason);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// The two lists docs/operations.md gives operators.
describe("runExec: the child's environment", () => {
  const passedOn = [
    "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TZ", "TERM",
    "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_NUMERIC", "LC_TIME", "LC_COLLATE", "LC_MONETARY",
    "LC_MESSAGES", "LC_PAPER", "LC_NAME", "LC_ADDRESS", "LC_TELEPHONE", "LC_MEASUREMENT", "LC_IDENTIFICATION",
    "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "SSL_CERT_FILE", "SSL_CERT_DIR",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
    "SSH_AUTH_SOCK", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT", "GIT_ASKPASS", "GIT_TERMINAL_PROMPT",
    "GIT_ALLOW_PROTOCOL", "GIT_SSL_CAINFO", "GIT_SSL_CAPATH",
    "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_COUNT",
    "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_KEY_12", "GIT_CONFIG_VALUE_12",
    "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
    "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS", "DOCKER_TLS_VERIFY",
    "DOCKER_API_VERSION", "DOCKER_BUILDKIT", "DOCKER_DEFAULT_PLATFORM", "DOCKER_AUTH_CONFIG",
    "BUILDKIT_HOST", "BUILDKIT_PROGRESS", "BUILDX_BUILDER", "BUILDX_CONFIG",
    "COMPOSE_PARALLEL_LIMIT", "COMPOSE_BAKE", "COMPOSE_PROGRESS", "COMPOSE_ANSI",
  ];
  const leftOut = [
    "AUTH_TOKEN", "PORT", "APPS_DIR", "OPERATOR_SETTING", "RELAY_BUILD_CACHE_KEEP", "NODE_OPTIONS",
    "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE",
    "COMPOSE_FILE", "COMPOSE_PROJECT_NAME", "COMPOSE_PROFILES", "COMPOSE_ENV_FILES",
    // Near misses of listed names: no prefix, suffix or case-insensitive match.
    "GIT_TOKEN", "DOCKER_PASSWORD", "LC_OPERATOR", "GIT_CONFIG_KEY_", "GIT_CONFIG_KEY_1_X", "MY_PATH",
    "USER_PASSWORD", "DOCKER_CONFIG_JSON", "X_GIT_CONFIG_KEY_0", "docker_host",
  ];

  it("has the listed variables of the relay process and no other", async () => {
    const saved = { ...process.env };
    const expected: Record<string, string> = { PATH: saved.PATH! };
    for (const name of passedOn) expected[name] = `value of ${name}`;
    for (const name of Object.keys(process.env)) delete process.env[name];
    try {
      Object.assign(process.env, expected);
      for (const name of leftOut) process.env[name] = `value of ${name}`;

      const result = await runExec("env", [], cwd);

      const seen = result.stdout.trimEnd().split("\n").map((line) => {
        const eq = line.indexOf("=");
        return [line.slice(0, eq), line.slice(eq + 1)];
      });
      expect(Object.fromEntries(seen)).toEqual(expected);
    } finally {
      for (const name of Object.keys(process.env)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  });
});
