/**
 * The bodies of `GET /api/health` and `GET /api/system`, shared by the full
 * relay (./routes.ts) and the metrics role (../metrics-server.ts). The metrics
 * role loads this module, so it imports nothing from ../deploy or ../mcp and no
 * app service.
 */
import type { env } from "../config/env.js";
import { getRelayRevision, RELAY_VERSION } from "../config/version.js";
import { collectSystemMetrics } from "../services/system.js";

export function healthBody(role: (typeof env)["RELAY_ROLE"]) {
  return {
    status: "ok",
    version: RELAY_VERSION,
    revision: getRelayRevision(),
    uptime: process.uptime(),
    role,
    platform: process.platform,
  };
}

// The values come from src/services/system.ts; one that cannot be read is null.
export async function systemBody() {
  return { ...(await collectSystemMetrics()), uptime: process.uptime() };
}
