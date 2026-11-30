/**
 * Pins the agreement between the two readers of PORT: the relay (envSchema,
 * `env.ts`) and the image's container healthcheck (the Dockerfile HEALTHCHECK
 * command). For every value in the PORT precedence table either the relay
 * refuses to start (a PORT issue) or the port the healthcheck command builds
 * equals the port the relay listens on:
 *   - absent, "", "   ", a tab, CR/LF-only  -> relay 8222, probe 8222
 *     (blank counts as unset on both sides; the healthcheck tests blankness
 *     on a whitespace-stripped copy and probes the raw text)
 *   - plain digits ("1", "80", "9000", "65535") -> that number on both sides
 *   - padded (" 9000 ", "9000 "), leading zero ("09000"), hexadecimal
 *     ("0x10"), exponent ("1e3"), decimal point ("80.0"), sign ("+80"),
 *     out of range ("0", "-1", "1.5", "65536") and non-numeric ("abc",
 *     "Infinity") -> the relay stops at start-up, so no container ever runs
 *     with a PORT whose raw text the healthcheck would probe elsewhere.
 * The healthcheck command is read from the Dockerfile and run through `sh -c`
 * with a stub `wget` first on PATH that records the URL it was called with,
 * so this test cannot drift from the image.
 */
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { envSchema } from "./env.js";

const dockerfile = readFileSync(fileURLToPath(new URL("../../Dockerfile", import.meta.url)), "utf8");
const healthcheckLine = /^HEALTHCHECK[^\n]* CMD (.*)$/m.exec(dockerfile);
if (!healthcheckLine) {
  throw new Error("no HEALTHCHECK CMD line found in the Dockerfile");
}
const healthcheckCmd = healthcheckLine[1];

const scratch = mkdtempSync(join(tmpdir(), "relay-port-healthcheck-"));
const urlFile = join(scratch, "wget-url");
writeFileSync(
  join(scratch, "wget"),
  ['#!/bin/sh', 'for a in "$@"; do url="$a"; done', 'printf \'%s\\n\' "$url" > "$WGET_URL_FILE"'].join("\n") + "\n",
);
chmodSync(join(scratch, "wget"), 0o755);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Which side wins for one PORT value: the parsed port, or the rejection path. */
function relayOutcome(port: string | undefined): { accepted: true; port: number } | { accepted: false; path: string[] } {
  const env: Record<string, string> = { AUTH_TOKEN: "test-token" };
  if (port !== undefined) env.PORT = port;
  const result = envSchema.safeParse(env);
  if (result.success) return { accepted: true, port: result.data.PORT };
  const issue = result.error.issues[0];
  return { accepted: false, path: issue ? issue.path.map(String) : [] };
}

/** The port the Dockerfile healthcheck command asks wget for. */
function healthcheckPort(port: string | undefined): string {
  rmSync(urlFile, { force: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${scratch}:${process.env.PATH ?? ""}`,
    WGET_URL_FILE: urlFile,
  };
  if (port === undefined) delete env.PORT;
  else env.PORT = port;
  const run = spawnSync("sh", ["-c", healthcheckCmd], { env, encoding: "utf8" });
  expect(run.status, `healthcheck command exited ${run.status}: ${run.stderr.trim()}`).toBe(0);
  expect(existsSync(urlFile), "the healthcheck command never called wget").toBe(true);
  const url = readFileSync(urlFile, "utf8").trim();
  const probe = /^http:\/\/127\.0\.0\.1:(.*)\/health$/.exec(url);
  if (!probe) throw new Error(`unexpected probe URL ${JSON.stringify(url)}`);
  return probe[1];
}

function label(port: string | undefined): string {
  return port === undefined ? "absent" : JSON.stringify(port);
}

describe("PORT: the relay and the container healthcheck agree", () => {
  describe("blank PORT takes the default 8222 on both sides", () => {
    for (const port of [undefined, "", " ", "   ", "\t", " \t ", "\r\n"]) {
      it(`${label(port)}: relay 8222, healthcheck probes 8222`, () => {
        expect(relayOutcome(port)).toEqual({ accepted: true, port: 8222 });
        expect(healthcheckPort(port)).toBe("8222");
      });
    }
  });

  describe("plain-digits PORT is the same port on both sides", () => {
    for (const port of ["1", "80", "3000", "9000", "65535"]) {
      it(`${label(port)}: relay ${port}, healthcheck probes ${port}`, () => {
        expect(relayOutcome(port)).toEqual({ accepted: true, port: Number(port) });
        expect(healthcheckPort(port)).toBe(port);
      });
    }
  });

  describe("every other PORT stops the relay instead of diverging", () => {
    for (const port of [" 9000 ", "9000 ", "\t9000", "9000\n", "09000", "0x10", "1e3", "80.0", "+80", "0", "-1", "1.5", "65536", "abc", "Infinity"]) {
      it(`${label(port)}: relay refuses to start with a PORT issue`, () => {
        expect(relayOutcome(port)).toEqual({ accepted: false, path: ["PORT"] });
      });
    }
  });

  // Why the restriction exists: for a non-blank value the healthcheck builds
  // the URL from the raw text (it only tests blankness on a stripped copy and
  // never coerces), so a PORT the relay would accept but the shell reads
  // differently (or reads as an invalid URL) is exactly the divergence this
  // test file pins.
  describe("a non-blank PORT is probed as written, so the relay has to reject the rest", () => {
    for (const port of [" 9000 ", "09000", "0x10", "1e3", "80.0"]) {
      it(`${label(port)}: probe port is the raw text, not ${Number(port)}`, () => {
        expect(healthcheckPort(port)).toBe(port);
        expect(relayOutcome(port).accepted).toBe(false);
      });
    }
  });
});
