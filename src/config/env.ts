import { z } from "zod";

// Exported for tests: pins PORT handling. An empty or whitespace-only PORT is
// preprocessed to undefined BEFORE the zod 4 default short-circuits, so it
// counts as unset and yields 8222 (previously "" coerced to 0 = random port).
// A non-blank PORT must be plain decimal digits without a leading zero
// (^[1-9][0-9]*$) and an integer in 1..65535, so the raw $PORT text the
// container healthcheck probes is exactly the port the relay listens on.
// Every non-blank value that does not meet that shape is refused with ONE
// message that names the accepted form (PORT_ERROR): padded (" 9000 "),
// hexadecimal ("0x10"), exponent ("1e3"), decimal point ("80.0"), signed
// ("+80"), leading-zero ("09000"), "0", "-1", "1.5", "Infinity", any out of
// range digit string ("65536") and any non-numeric value all share it, and the
// issue path is always ["PORT"]. The message never echoes the value: the relay
// prints it to stderr before exiting, and the value comes from the environment
// (the rule is one, so nothing raw from the environment reaches the log). A
// numeric input is accepted only as an integer in 1..65535; anything else is
// refused with the same message. Precedence: a non-blank PORT wins over the
// default; empty, whitespace-only and absent all take the default.
const PORT_ERROR =
  "PORT must be plain decimal digits from 1 to 65535, with no sign, no leading zero and no surrounding spaces (an empty value uses 8222)";

function isPlainPort(value: unknown): boolean {
  if (typeof value === "string") return /^[1-9][0-9]*$/.test(value) && Number(value) <= 65535;
  if (typeof value === "number") return Number.isInteger(value) && value >= 1 && value <= 65535;
  return false;
}

export const envSchema = z.object({
  PORT: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z
      .custom<unknown>(isPlainPort, { error: PORT_ERROR })
      .transform((value) => (typeof value === "string" ? Number(value) : (value as number)))
      .default(8222),
  ),
  AUTH_TOKEN: z.string().min(1, "AUTH_TOKEN is required"),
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
