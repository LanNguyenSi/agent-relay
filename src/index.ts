import type { AddressInfo } from "node:net";
import { env } from "./config/env.js";

// The role picks the server before any of it is loaded: the imports are dynamic
// so that the metrics role never loads the deploy, MCP or app service modules.
const server =
  env.RELAY_ROLE === "metrics"
    ? (await import("./metrics-server.js")).createMetricsServer()
    : (await import("./server.js")).createRelayServer();

// A port in use, or an address the host does not have (yet): end with an error,
// so that the service manager starts the relay again.
server.on("error", (err) => {
  console.error(`[relay] cannot listen: ${err.message}`);
  process.exit(1);
});

// Without LISTEN_HOST (full role only) Node listens on all interfaces.
server.listen(env.PORT, env.LISTEN_HOST, () => {
  const { address } = server.address() as AddressInfo;
  console.log(`agent-relay listening on port ${env.PORT}`);
  console.log(`  Role: ${env.RELAY_ROLE}`);
  console.log(`  Address: ${address}`);
  if (env.RELAY_ROLE === "full") {
    console.log("  API:  /api");
    console.log("  MCP:  /mcp");
    console.log("  Tools: relay_deploy, relay_status, relay_rollback, relay_logs, relay_preflight");
  }
});
