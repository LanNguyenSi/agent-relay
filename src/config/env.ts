import { z } from "zod";

// Exported for tests: pins PORT handling. An empty or whitespace-only PORT
// is preprocessed to undefined BEFORE the zod 4 default short-circuits, so it
// counts as unset and yields 8222 (previously "" coerced to 0 = random port).
// A non-blank PORT must be plain decimal digits without a leading zero
// (^[1-9][0-9]*$) and an integer in 1..65535, so the raw $PORT text the
// container healthcheck probes is exactly the port the relay listens on:
// padded (" 9000 "), hexadecimal ("0x10"), exponent ("1e3"), decimal point
// ("80.0"), signed ("+80") or leading-zero ("09000") forms are mapped to NaN
// and rejected at start-up with the same PORT issue path and NaN message as a
// non-numeric value; "0", "-1", "1.5" and "Infinity" now take that NaN path
// too, while any other digit string (for example "65536") still lands on the
// int/min/max checks with a PORT issue. Non-string input is passed through
// unchanged. Precedence: a non-blank PORT wins over the default; empty,
// whitespace-only and absent all take the default.
export const envSchema = z.object({
  PORT: z.preprocess(
    (value) => {
      if (typeof value !== "string") return value;
      if (value.trim() === "") return undefined;
      return /^[1-9][0-9]*$/.test(value) ? value : Number.NaN;
    },
    z.coerce.number().int().min(1).max(65535).default(8222),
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
