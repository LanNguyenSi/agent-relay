/**
 * The server of the metrics role (`RELAY_ROLE=metrics`): the routes listed here
 * and nothing else. The start file (./index.ts) loads this module instead of
 * ./server.ts, so no deploy module, MCP module or app service is loaded and
 * nothing in this role reads or writes APPS_DIR. Keep the imports that way.
 *
 * A request is matched by method and by the path as it was sent: nothing is
 * decoded or normalised, and HEAD is not GET.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import { healthBody, systemBody } from "./api/host-info.js";
import { isAuthorized } from "./config/auth.js";

const ROUTES: ReadonlyMap<string, () => object | Promise<object>> = new Map<string, () => object | Promise<object>>([
  ["GET /health", () => ({ status: "ok" })],
  ["GET /api/health", () => healthBody("metrics")],
  ["GET /api/system", systemBody],
]);

/** /api, /mcp and everything below them answer 401 without the token. */
const NEEDS_TOKEN = /^\/(api|mcp)(\/|$)/;

function send(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/** Not listening yet; the caller binds the address and port. */
export function createMetricsServer(): Server {
  return createServer(async (req, res) => {
    const path = (req.url ?? "").split("?", 1)[0];
    if (NEEDS_TOKEN.test(path) && !isAuthorized(req.headers.authorization)) {
      return send(res, 401, { error: "unauthorized" });
    }
    const route = ROUTES.get(`${req.method} ${path}`);
    if (!route) return send(res, 404, { error: "not found" });
    send(res, 200, await route());
  });
}
