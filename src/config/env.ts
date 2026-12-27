import { z } from "zod";

// Exported for tests: pins PORT handling. An absent, empty or ASCII-blank-only
// PORT (space, tab, CR, LF) is preprocessed to undefined BEFORE the zod 4
// default short-circuits, so it counts as unset and yields 8222 (previously ""
// coerced to 0 = random port). The blank test is ASCII-only on purpose: it
// accepts exactly the four characters the container healthcheck strips from a
// copy of the value to test blankness (`tr -d ' \t\n\r'`, Dockerfile), so the
// two readers of PORT agree about what blank means. Every other whitespace code
// point (a vertical tab U+000B, a no-break space U+00A0, an Ogham space mark
// U+1680, any of the U+2000..U+200A spaces, the line and paragraph separators
// U+2028 and U+2029, U+202F, U+205F, an ideographic space U+3000, a BOM
// U+FEFF) is therefore NOT blank: the healthcheck probes such a value as
// written, so accepting it (as a general trim() does) would have the relay
// listen on 8222 while the probe asks for something else. Being non-blank and
// not plain digits, such a value is refused with PORT_ERROR.
// A non-blank PORT must be plain decimal digits without a leading zero
// (^[1-9][0-9]*$) and an integer in 1..65535, so the raw $PORT text the
// container healthcheck probes is exactly the port the relay listens on.
// Every non-blank value that does not meet that shape is refused with ONE
// message that names the accepted form (PORT_ERROR): padded (" 9000 "),
// hexadecimal ("0x10"), exponent ("1e3"), decimal point ("80.0"), signed
// ("+80"), leading-zero ("09000"), "0", "-1", "1.5", "Infinity", any out of
// range digit string ("65536"), a value of only non-ASCII whitespace (a
// no-break space) and any other non-numeric value all share it, and the issue
// path is always ["PORT"]. The message never echoes the value: the relay
// prints it to stderr before exiting, and the value comes from the environment
// (the rule is one, so nothing raw from the environment reaches the log). A
// numeric input is accepted only as an integer in 1..65535; anything else is
// refused with the same message. Precedence: a non-blank PORT wins over the
// default; empty, ASCII-blank-only and absent all take the default.
const PORT_ERROR =
  "PORT must be plain decimal digits from 1 to 65535, with no sign, no leading zero and no surrounding spaces (an empty value uses 8222)";

function isPlainPort(value: unknown): boolean {
  if (typeof value === "string") return /^[1-9][0-9]*$/.test(value) && Number(value) <= 65535;
  if (typeof value === "number") return Number.isInteger(value) && value >= 1 && value <= 65535;
  return false;
}

// The bearer token gates every write the relay does (deploy, rollback, env
// write, self-update), so a short one is the one secret worth a brute-force.
// An AUTH_TOKEN shorter than 32 characters stops the relay at start-up: the
// message names the variable and the minimum and never echoes the value (the
// value comes from the environment, and loadEnv prints the issue to stderr
// before exiting, so as with PORT nothing raw from the environment reaches the
// log). A value of exactly 32 characters and up is accepted; the installer
// generates 64 hex characters with `openssl rand -hex 32`.
const AUTH_TOKEN_ERROR =
  "AUTH_TOKEN must be at least 32 characters (generate one with: openssl rand -hex 32)";

export const envSchema = z.object({
  PORT: z.preprocess(
    (value) => (typeof value === "string" && /^[ \t\n\r]*$/.test(value) ? undefined : value),
    z
      .custom<unknown>(isPlainPort, { error: PORT_ERROR })
      .transform((value) => (typeof value === "string" ? Number(value) : (value as number)))
      .default(8222),
  ),
  AUTH_TOKEN: z.string().min(32, AUTH_TOKEN_ERROR),
  APPS_DIR: z.string().default("/apps"),
});

function loadEnv() {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    console.error("Invalid environment configuration:");
    for (const issue of result.error.issues) {
      console.error(`  ${issue.path.join(".")}: ${issue.message}`);
    }
    process.exit(1);
  }
  return result.data;
}

export const env = loadEnv();
