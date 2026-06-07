/**
 * HTTP entrypoint and route dispatch.
 *
 * Importing `./config` validates the environment as a side effect; a bad config
 * prints a clear message and exits before this module finishes loading. The
 * route handler is exported so it can be unit-tested without binding a socket;
 * the server only starts when this file is run as the entrypoint.
 */

import { config, log } from "./config";
import { handleTokenExchange } from "./exchange";

export async function handleRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);

  if (req.method === "GET" && url.pathname === "/healthz") {
    return Response.json({ ok: true });
  }

  if (req.method === "POST" && url.pathname === "/github-app-token-exchange") {
    return handleTokenExchange(req);
  }

  return Response.json({ error: "not found" }, { status: 404 });
}

if (import.meta.main) {
  const server = Bun.serve({ port: config.port, fetch: handleRequest });
  log("info", `listening on :${server.port}`);
}
