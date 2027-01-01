/**
 * Pins the env schema's PORT handling after the empty-PORT hardening and the
 * single-message change. An absent, empty or ASCII-blank-only PORT (space, tab,
 * CR, LF: the same four characters the container healthcheck strips, see
 * src/config/port-healthcheck.test.ts) is preprocessed to undefined before the
 * zod 4 default short-circuits, so it counts as unset (8222); a PORT of only
 * other whitespace (a no-break space, U+2028, a BOM, ...) is NOT blank, and a
 * non-blank value must be plain decimal digits without a leading zero and land
 * as an integer in 1..65535. The cases:
 *   - absent PORT / "" / "   "  -> 8222 (from the default, no coercion)
 *   - PORT="9000" or "80"       -> coerced number (a non-empty value wins
 *                                  over the default)
 *   - PORT="0", "-1", "1.5", "65536", "abc", "Infinity", "-Infinity",
 *     " 9000 ", "9000 ", "09000", "0x10", "1e3", "80.0", "+80", every value of
 *     only non-ASCII whitespace (each alone, and each mixed with ASCII blanks)
 *     and every other non-plain-digits form
 *                               -> rejected with the issue path ["PORT"] and
 *                                  ONE message naming the accepted form
 *                                  (PORT_ERROR below); the message is the
 *                                  same for all of them and never echoes the
 *                                  value, so the rejected environment value
 *                                  cannot leak into the start-up log.
 *   - PORT="1", "65535"         -> accepted (the range bounds)
 * (The old "v3 parity" case, PORT="" -> 0, was the bug: Number("") === 0
 * means "any free port" while the container healthcheck probes 8222.)
 * Error message texts are pinned verbatim because env.ts prints them to
 * stderr before exiting; the AUTH_TOKEN minimum-length message must survive,
 * the default texts are the v4 ones captured at migration time. For PORT
 * rejections every case now pins the one PORT_ERROR message and the ["PORT"]
 * path (the schema no longer routes different shapes to different zod checks).
 */
import { describe, it, expect } from "vitest";
import { envSchema } from "./env.js";

// The one message every refused PORT carries. env.ts prints it verbatim to
// stderr before exiting; the tests here pin it so the operator-facing text is
// part of the contract, and assert it never contains the rejected value.
const PORT_ERROR =
  "PORT must be plain decimal digits from 1 to 65535, with no sign, no leading zero and no surrounding spaces (an empty value uses 8222)";

// The one message every too-short AUTH_TOKEN carries, pinned verbatim for the
// same reason: it names the variable and the 32-character minimum and never the
// value, so a rejected token cannot leak into the start-up log.
const AUTH_TOKEN_ERROR =
  "AUTH_TOKEN must be at least 32 characters (generate one with: openssl rand -hex 32)";

// A valid bearer token for the cases that only care about PORT or APPS_DIR: 36
// characters, so it clears the 32-character minimum (the length rule itself is
// pinned in the AUTH_TOKEN describe below). Same value as the one
// vitest.setup.ts gives the whole suite, so every test reads the same token.
const TEST_TOKEN = "test-token-x".repeat(3);

function parsePort(env: Record<string, string>) {
  return envSchema.safeParse({ AUTH_TOKEN: TEST_TOKEN, ...env });
}

function assertRefused(port: string) {
  const result = parsePort({ PORT: port });
  expect(result.success, `expected ${JSON.stringify(port)} to be refused`).toBe(false);
  const issues = result.error?.issues ?? [];
  expect(issues, "a refused PORT is one issue").toHaveLength(1);
  expect(issues[0]?.path).toEqual(["PORT"]);
  expect(issues[0]?.message).toBe(PORT_ERROR);
}

describe("envSchema PORT default/coercion", () => {
  it("applies the number default 8222 when PORT is absent", () => {
    const result = parsePort({});
    expect(result.success).toBe(true);
    expect(result.data?.PORT).toBe(8222);
  });

  it("treats an empty PORT as unset and applies the default 8222 (not 0)", () => {
    const result = parsePort({ PORT: "" });
    expect(result.success).toBe(true);
    expect(result.data?.PORT).toBe(8222);
  });

  it("treats a whitespace-only PORT as unset and applies the default 8222", () => {
    const result = parsePort({ PORT: "   " });
    expect(result.success).toBe(true);
    expect(result.data?.PORT).toBe(8222);
  });

  it("coerces the string \"9000\" to the number 9000 (coerce wins over default)", () => {
    const result = parsePort({ PORT: "9000" });
    expect(result.success).toBe(true);
    expect(result.data?.PORT).toBe(9000);
  });

  it("passes a numeric PORT value through unchanged", () => {
    const result = parsePort({ PORT: "80" });
    expect(result.success).toBe(true);
    expect(result.data?.PORT).toBe(80);
  });

  it("rejects PORT \"0\" (0 means a random port; valid ports start at 1)", () => {
    assertRefused("0");
  });

  it("rejects a negative PORT \"-1\"", () => {
    assertRefused("-1");
  });

  it("rejects a fractional PORT \"1.5\"", () => {
    assertRefused("1.5");
  });

  it("rejects PORT \"65536\" (above the max valid port)", () => {
    assertRefused("65536");
  });

  it("rejects a non-numeric PORT with the accepted-form message (was the zod NaN text)", () => {
    assertRefused("abc");
  });

  it("rejects non-finite PORT \"Infinity\" (zod 4 numbers reject Infinity)", () => {
    assertRefused("Infinity");
  });

  it("rejects non-finite PORT \"-Infinity\"", () => {
    assertRefused("-Infinity");
  });

  it("rejects PORT \"09000\" (leading zero) with the accepted-form message", () => {
    assertRefused("09000");
  });

  it("rejects PORT \" 9000 \" (surrounding spaces) with the accepted-form message", () => {
    assertRefused(" 9000 ");
  });

  it("rejects PORT \"+80\" (sign) with the accepted-form message", () => {
    assertRefused("+80");
  });
});

describe("envSchema required/default fields", () => {
  it("rejects a missing AUTH_TOKEN (v4 required text pinned)", () => {
    const result = envSchema.safeParse({});
    expect(result.success).toBe(false);
    const issue = result.error?.issues[0];
    expect(issue?.path).toEqual(["AUTH_TOKEN"]);
    expect(issue?.message).toBe("Invalid input: expected string, received undefined");
  });

  it("applies the APPS_DIR default /apps", () => {
    const result = envSchema.safeParse({ AUTH_TOKEN: TEST_TOKEN });
    expect(result.success).toBe(true);
    expect(result.data?.APPS_DIR).toBe("/apps");
  });
});

// The bearer token gates every write the relay does, so a value shorter than 32
// characters stops the relay at start-up. One message names the variable and the
// minimum and never the value; 32 characters is the lowest accepted length.
// Each input combination is one table row (empty, one short value of each
// length class, the 31/32 boundary, a long value), and the message must hold no
// part of the rejected value (the relay prints it to stderr before exiting).
describe("envSchema AUTH_TOKEN length (minimum 32)", () => {
  const refused: Array<[string, string]> = [
    ["empty", ""],
    ["one character", "t"],
    ["a 31-character value", "a".repeat(31)],
  ];

  for (const [name, token] of refused) {
    it(`refuses an AUTH_TOKEN of ${name} with the accepted-length message and the AUTH_TOKEN path`, () => {
      const result = envSchema.safeParse({ AUTH_TOKEN: token });
      expect(result.success, `expected the ${name} token to be refused`).toBe(false);
      const issues = result.error?.issues ?? [];
      expect(issues, "a refused AUTH_TOKEN is one issue").toHaveLength(1);
      expect(issues[0]?.path).toEqual(["AUTH_TOKEN"]);
      expect(issues[0]?.message).toBe(AUTH_TOKEN_ERROR);
      // Equality with this constant message is itself the proof that nothing of
      // the value is echoed: the refused text never depends on the token.
    });
  }

  it.each([
    ["exactly 32 characters", "a".repeat(32)],
    ["a 64-character hex token", "0123456789abcdef".repeat(4)],
  ])("accepts an AUTH_TOKEN of %s", (_name, token) => {
    const result = envSchema.safeParse({ AUTH_TOKEN: token });
    expect(result.success).toBe(true);
    expect(result.data?.AUTH_TOKEN).toBe(token);
  });
});

// A non-blank PORT must be plain decimal digits without a leading zero
// (^[1-9][0-9]*$) before the integer 1..65535 range check: the image
// healthcheck probes the raw $PORT text, so anything the relay started with
// has to be exactly that text (see src/config/port-healthcheck.test.ts). All
// of them now share the one PORT_ERROR message and the ["PORT"] issue path.
describe("envSchema PORT rejects anything but plain decimal digits with one message", () => {
  const rejected = [" 9000 ", "9000 ", "9000\t", "0x10", "1e3", "80.0", "80,0", "09000", "+80", "٣", "1_000", "65536 ", "9 000"];

  for (const port of rejected) {
    it(`refuses the non-plain-digits PORT ${JSON.stringify(port)} with the PORT issue path and the accepted-form message`, () => {
      assertRefused(port);
    });
  }

  it("accepts the lowest valid plain-digits PORT \"1\"", () => {
    const result = parsePort({ PORT: "1" });
    expect(result.success).toBe(true);
    expect(result.data?.PORT).toBe(1);
  });

  it("accepts the highest valid plain-digits PORT \"65535\"", () => {
    const result = parsePort({ PORT: "65535" });
    expect(result.success).toBe(true);
    expect(result.data?.PORT).toBe(65535);
  });

  it("names the accepted form and never echoes the value for a value carrying a control character", () => {
    // "9\u202e0" puts a RIGHT-TO-LEFT OVERRIDE between two digits so the raw
    // text is visually confusing if it ever reaches a terminal; the refused
    // message must be the fixed text and hold no part of the value. The value
    // is built from escapes so the test source carries no raw control bytes.
    const value = "9\u202e0";
    const result = parsePort({ PORT: value });
    expect(result.success).toBe(false);
    const issue = result.error?.issues[0];
    expect(issue?.path).toEqual(["PORT"]);
    expect(issue?.message).toBe(PORT_ERROR);
    expect(issue?.message).not.toContain(value);
    for (const char of value) {
      expect(issue?.message).not.toContain(char);
    }
  });
});

// Blankness is defined as ASCII blanks only (space, tab, CR, LF), which is
// exactly the character set the container healthcheck strips when it decides
// whether $PORT is blank, so the two readers of PORT cannot disagree about it.
// Every other whitespace code point is therefore a non-blank, non-plain-digits
// value and shares the one refusal. One case per class, each value alone and
// each mixed with ASCII blanks; all values are built from escapes so this test
// source holds no raw invisible bytes. The relay wins: it refuses to start, so
// no container ever runs with a PORT whose raw text the healthcheck would probe.
describe("envSchema PORT blankness is ASCII-only", () => {
  const nonAsciiBlanks = [
    ["U+000B (vertical tab)", "\v"],
    ["U+000C (form feed)", "\f"],
    ["U+00A0 (no-break space)", "\u00a0"],
    ["U+1680 (Ogham space mark)", "\u1680"],
    ["U+2000 (en quad)", "\u2000"],
    ["U+200A (hair space)", "\u200a"],
    ["U+2028 (line separator)", "\u2028"],
    ["U+2029 (paragraph separator)", "\u2029"],
    ["U+202F (narrow no-break space)", "\u202f"],
    ["U+205F (medium mathematical space)", "\u205f"],
    ["U+3000 (ideographic space)", "\u3000"],
    ["U+FEFF (byte order mark)", "\ufeff"],
  ] as const;

  for (const [name, blank] of nonAsciiBlanks) {
    it(`refuses a PORT of only ${name} (not blank, not digits) with the accepted-form message`, () => {
      assertRefused(blank);
    });

    it(`refuses a PORT of ${name} mixed with ASCII blanks (" \\t" + the value)`, () => {
      assertRefused(` \t${blank}`);
    });

    it(`refuses a PORT of ${name} around a plain port (" " + the value + "9000")`, () => {
      assertRefused(` ${blank}9000`);
    });
  }

  // The consumer's reading: loadEnv calls envSchema.safeParse(process.env) and
  // prints the issue messages, so a PORT that is one invisible non-ASCII blank
  // must arrive as the fixed PORT_ERROR text and must not carry the value.
  it("refuses a one-character invisible PORT read straight from process.env without echoing it", () => {
    const savedPort = process.env.PORT;
    const savedAuthToken = process.env.AUTH_TOKEN;
    const value = "\u00a0";
    process.env.PORT = value;
    if (!process.env.AUTH_TOKEN) process.env.AUTH_TOKEN = TEST_TOKEN;
    try {
      const result = envSchema.safeParse(process.env);
      expect(result.success).toBe(false);
      const issues = result.error?.issues ?? [];
      const portIssues = issues.filter((issue) => issue.path.join(".") === "PORT");
      expect(portIssues).toHaveLength(1);
      expect(portIssues[0]?.message).toBe(PORT_ERROR);
      for (const issue of issues) {
        expect(issue.message).not.toContain(value);
        for (const char of value) {
          expect(issue.message).not.toContain(char);
        }
      }
    } finally {
      if (savedPort === undefined) delete process.env.PORT;
      else process.env.PORT = savedPort;
      if (savedAuthToken === undefined) delete process.env.AUTH_TOKEN;
      else process.env.AUTH_TOKEN = savedAuthToken;
    }
  });
});

// process.env only ever holds strings, but envSchema is exported and also
// accepts a number: the numeric branch keeps the same range and the same
// message as the string form.
describe("envSchema PORT numeric input", () => {
  function parseNumeric(port: unknown) {
    return envSchema.safeParse({ AUTH_TOKEN: TEST_TOKEN, PORT: port });
  }

  it.each([1, 9000, 65535])("accepts the integer %s", (port) => {
    const result = parseNumeric(port);
    expect(result.success).toBe(true);
    expect(result.data?.PORT).toBe(port);
  });

  it.each([0, -1, 1.5, 65536, Number.NaN, Number.POSITIVE_INFINITY, null, true])(
    "refuses %s with the one message",
    (port) => {
      const result = parseNumeric(port);
      expect(result.success).toBe(false);
      const issues = result.error?.issues ?? [];
      expect(issues).toHaveLength(1);
      expect(issues[0]?.path).toEqual(["PORT"]);
      expect(issues[0]?.message).toBe(PORT_ERROR);
    },
  );
});

// RELAY_ROLE picks the server the start file builds, LISTEN_HOST the address it
// binds. Empty counts as unset for both. The refusals carry a fixed message and
// so cannot repeat the value.
const RELAY_ROLE_ERROR = 'RELAY_ROLE must be "full" or "metrics" (unset or empty is "full")';
const LISTEN_HOST_ERROR = "LISTEN_HOST must be an IPv4 or IPv6 address";
const LISTEN_HOST_REQUIRED_ERROR = "LISTEN_HOST is required with RELAY_ROLE=metrics (the IP address to listen on)";

describe("envSchema RELAY_ROLE and LISTEN_HOST", () => {
  it.each<[string | undefined, string | undefined, "full" | "metrics", string | undefined]>([
    [undefined, undefined, "full", undefined],
    ["", "", "full", undefined],
    ["full", undefined, "full", undefined],
    [undefined, "127.0.0.1", "full", "127.0.0.1"],
    ["full", "::1", "full", "::1"],
    ["metrics", "100.64.0.10", "metrics", "100.64.0.10"],
    ["metrics", "0.0.0.0", "metrics", "0.0.0.0"],
    ["metrics", "fd7a:115c:a1e0::1", "metrics", "fd7a:115c:a1e0::1"],
  ])("RELAY_ROLE %j with LISTEN_HOST %j gives role %s on %j", (role, host, wantRole, wantHost) => {
    const result = envSchema.safeParse({ AUTH_TOKEN: TEST_TOKEN, RELAY_ROLE: role, LISTEN_HOST: host });
    expect(result.success).toBe(true);
    expect(result.data?.RELAY_ROLE).toBe(wantRole);
    expect(result.data?.LISTEN_HOST).toBe(wantHost);
  });

  it.each<[string | undefined, string | undefined, string, string]>([
    ["Metrics", "127.0.0.1", "RELAY_ROLE", RELAY_ROLE_ERROR],
    ["FULL", undefined, "RELAY_ROLE", RELAY_ROLE_ERROR],
    ["metrics ", "127.0.0.1", "RELAY_ROLE", RELAY_ROLE_ERROR],
    [" ", undefined, "RELAY_ROLE", RELAY_ROLE_ERROR],
    ["off", undefined, "RELAY_ROLE", RELAY_ROLE_ERROR],
    [undefined, "localhost", "LISTEN_HOST", LISTEN_HOST_ERROR],
    [undefined, " ", "LISTEN_HOST", LISTEN_HOST_ERROR],
    ["full", "127.0.0.1:8222", "LISTEN_HOST", LISTEN_HOST_ERROR],
    ["full", "[::1]", "LISTEN_HOST", LISTEN_HOST_ERROR],
    ["metrics", "mini.local", "LISTEN_HOST", LISTEN_HOST_ERROR],
    ["metrics", undefined, "LISTEN_HOST", LISTEN_HOST_REQUIRED_ERROR],
    ["metrics", "", "LISTEN_HOST", LISTEN_HOST_REQUIRED_ERROR],
  ])("refuses RELAY_ROLE %j with LISTEN_HOST %j", (role, host, path, message) => {
    const result = envSchema.safeParse({ AUTH_TOKEN: TEST_TOKEN, RELAY_ROLE: role, LISTEN_HOST: host });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => [issue.path.join("."), issue.message])).toEqual([[path, message]]);
  });
});
