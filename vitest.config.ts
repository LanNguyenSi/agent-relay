import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./vitest.setup.ts"],
    // The same module doubles as global setup: its teardown removes the
    // per-worker `agent-relay-test-apps-default-*` directories from the temp
    // directory after the run (a leftover one holds a `.relay-history.json` the
    // next run reads). The teardown runs in the main process, which exits
    // cleanly; a per-worker teardown is not reliable (workers are killed).
    globalSetup: ["./vitest.setup.ts"],
    // Restrict discovery to source tests. The build (tsc -p
    // tsconfig.build.json) excludes `src/**/*.test.ts`, so a current build
    // emits no tests; what this filter guards against is a `dist/` left over
    // from an older build that still holds `dist/**/*.test.js`. Vitest's
    // default glob would match those too and run the stale dist copies
    // alongside the src ones, so two copies of the same test would race on
    // shared fs fixtures (EEXIST on mkdir of
    // `/tmp/agent-relay-test-apps-default/demo`).
    include: ["src/**/*.{test,spec}.ts"],
    coverage: {
      provider: "v8",
      // Include only source files, not test files or generated dist output.
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.test.ts",
        "src/**/*.spec.ts",
        // Entry point — starts the server and binds the port.
        // It cannot be unit-tested without a real network stack,
        // so exclude it from the enforced threshold.
        "src/index.ts",
      ],
      // Thresholds ratcheted to measured coverage after the 2026-06-28
      // test-coverage pass (with src/index.ts excluded; baseline before
      // new tests: 0 coverage on 5 gaps). Set slightly below actuals
      // to give headroom for minor fluctuations while locking in gains.
      // Actuals with new tests: stmts 79.18%, branch 70.67%,
      // funcs 81.48%, lines 81.66%.
      thresholds: {
        statements: 79,
        branches: 70,
        functions: 81,
        lines: 81,
      },
    },
  },
});
