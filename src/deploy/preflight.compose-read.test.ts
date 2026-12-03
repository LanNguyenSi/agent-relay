import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { runPreflightChecks } from "./preflight.js";
import type { RelayConfig } from "../config/relay.js";

// Real-filesystem tests for how the two compose-file checks read the file:
// a symlink inside the apps directory is followed, anything that is not a
// regular file after the follow, and anything over 1 MiB, fails the check
// with the same shapes as an unreadable file. FIFOs get their own timeout.

const config: RelayConfig = {
  name: "demo",
  health: "/health",
  compose_file: "docker-compose.yml",
  pre_update: [],
  post_update: [],
  rollback: true,
};

const COMPOSE = "services:\n  app:\n    image: example/app:latest\n    labels:\n      - traefik.enable=true\n";
const ONE_MIB = 1024 * 1024;

describe("compose file reads (real fs)", () => {
  let root: string;
  let appDir: string;

  beforeEach(async () => {
    root = await mkdtemp(resolve(tmpdir(), "agent-relay-compose-read-"));
    appDir = resolve(root, "demo");
    await mkdir(appDir);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function run() {
    const report = await runPreflightChecks({
      appDir,
      config,
      only: ["traefik_labels", "compose_bind_mount_sources_exist"],
    });
    const traefik = report.checks.find((c) => c.name === "traefik_labels");
    const mounts = report.checks.find((c) => c.name === "compose_bind_mount_sources_exist");
    expect(traefik).toBeDefined();
    expect(mounts).toBeDefined();
    return { traefik: traefik!, mounts: mounts! };
  }

  it("passes both checks for a regular compose file", async () => {
    await writeFile(resolve(appDir, "docker-compose.yml"), COMPOSE);
    const { traefik, mounts } = await run();
    expect(traefik.passed).toBe(true);
    expect(mounts.passed).toBe(true);
  });

  it("still follows a compose symlink that stays inside the apps directory", async () => {
    await mkdir(resolve(root, "shared"));
    await writeFile(resolve(root, "shared", "compose.yml"), COMPOSE);
    await symlink(resolve(root, "shared", "compose.yml"), resolve(appDir, "docker-compose.yml"));
    const { traefik, mounts } = await run();
    expect(traefik.passed).toBe(true);
    expect(mounts.passed).toBe(true);
  });

  it("accepts a compose file of exactly 1 MiB", async () => {
    const pad = "#".repeat(ONE_MIB - COMPOSE.length - 1) + "\n";
    const content = COMPOSE + pad;
    expect(Buffer.byteLength(content)).toBe(ONE_MIB);
    await writeFile(resolve(appDir, "docker-compose.yml"), content);
    const { traefik, mounts } = await run();
    expect(traefik.passed).toBe(true);
    expect(mounts.passed).toBe(true);
  });

  it("fails critically on the mounts check and non-critically on traefik_labels for a compose file over 1 MiB", async () => {
    const pad = "#".repeat(ONE_MIB + 1 - COMPOSE.length - 1) + "\n";
    await writeFile(resolve(appDir, "docker-compose.yml"), COMPOSE + pad);
    const { traefik, mounts } = await run();
    expect(mounts.passed).toBe(false);
    expect(mounts.critical).toBe(true);
    expect(mounts.message).toMatch(/larger than 1 MiB/);
    expect(traefik.passed).toBe(false);
    expect(traefik.critical).toBe(false);
    expect(traefik.message).toBe("Could not read compose file");
  });

  it(
    "fails critically on the mounts check and non-critically on traefik_labels for a FIFO compose file",
    async () => {
      execFileSync("mkfifo", [resolve(appDir, "docker-compose.yml")]);
      const { traefik, mounts } = await run();
      expect(mounts.passed).toBe(false);
      expect(mounts.critical).toBe(true);
      expect(mounts.message).toMatch(/not a regular file/);
      expect(traefik.passed).toBe(false);
      expect(traefik.critical).toBe(false);
    },
    5000,
  );

  it("fails both checks for a compose symlink to /dev/zero", async () => {
    await symlink("/dev/zero", resolve(appDir, "docker-compose.yml"));
    const { traefik, mounts } = await run();
    expect(mounts.passed).toBe(false);
    expect(mounts.critical).toBe(true);
    expect(mounts.message).toMatch(/not a regular file/);
    expect(traefik.passed).toBe(false);
    expect(traefik.critical).toBe(false);
  });

  it("fails both checks for a directory named like the compose file", async () => {
    await mkdir(resolve(appDir, "docker-compose.yml"));
    const { traefik, mounts } = await run();
    expect(mounts.passed).toBe(false);
    expect(mounts.critical).toBe(true);
    expect(traefik.passed).toBe(false);
    expect(traefik.critical).toBe(false);
  });

  it("fails both checks when the compose file is missing", async () => {
    const { traefik, mounts } = await run();
    expect(mounts.passed).toBe(false);
    expect(mounts.critical).toBe(true);
    expect(mounts.message).toMatch(/file not found/);
    expect(traefik.passed).toBe(false);
    expect(traefik.critical).toBe(false);
  });

  it("names only line and column, not the file text, when the compose file is not valid YAML", async () => {
    await writeFile(
      resolve(appDir, "docker-compose.yml"),
      "services:\n  app:\n    environment:\n      TOKEN: [plantedsecretvalue\n",
    );
    const { mounts } = await run();
    expect(mounts.passed).toBe(false);
    expect(mounts.critical).toBe(true);
    expect(mounts.message).toMatch(/^Could not parse docker-compose\.yml as YAML at line \d+, column \d+$/);
    expect(mounts.message).not.toContain("plantedsecretvalue");
    expect(mounts.message).not.toContain("TOKEN");
  });
});
