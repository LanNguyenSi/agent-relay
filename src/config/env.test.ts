/**
 * Pins the env schema's PORT handling after the empty-PORT hardening and the
 * single-message change. An empty or whitespace-only PORT is preprocessed to
 * undefined before the zod 4 default short-circuits, so it counts as unset
 * (8222); a non-blank value must be plain decimal digits without a leading
 * zero and land as an integer in 1..65535. The cases:
 *   - absent PORT / "" / "   "  -> 8222 (from the default, no coercion)
 *   - PORT="9000" or "80"       -> coerced number (a non-empty value wins
 *                                  over the default)
 *   - PORT="0", "-1", "1.5", "65536", "abc", "Infinity", "-Infinity",
 *     " 9000 ", "9000 ", "09000", "0x10", "1e3", "80.0", "+80" and every
 *     other non-plain-digits form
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
 * stderr before exiting; the AUTH_TOKEN custom message must survive, the
 * default texts are the v4 ones captured at migration time. For PORT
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

function parsePort(env: Record<string, string>) {
  return envSchema.safeParse({ AUTH_TOKEN: "test-token", ...env });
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

  it("rejects an empty AUTH_TOKEN with the identical custom message", () => {
    const result = envSchema.safeParse({ AUTH_TOKEN: "" });
    expect(result.success).toBe(false);
    const issue = result.error?.issues[0];
    expect(issue?.path).toEqual(["AUTH_TOKEN"]);
    expect(issue?.message).toBe("AUTH_TOKEN is required");
  });

  it("applies the APPS_DIR default /apps", () => {
    const result = envSchema.safeParse({ AUTH_TOKEN: "t" });
    expect(result.success).toBe(true);
    expect(result.data?.APPS_DIR).toBe("/apps");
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

// process.env only ever holds strings, but envSchema is exported and also
// accepts a number: the numeric branch keeps the same range and the same
// message as the string form.
describe("envSchema PORT numeric input", () => {
  function parseNumeric(port: unknown) {
    return envSchema.safeParse({ AUTH_TOKEN: "test-token", PORT: port });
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
