// magpie-mcp-bridge: Magpie service-backed Page plugin
// Starts a loopback HTTP management service for IPv6 DDNS-GO, Cloudflare, Caddy auth gateway,
// and categorized MCP one-click deployment into Magpie's MCP Router.

import { startServer } from "./lib/server.mjs";

let started = null;
let activeServer = null;

function start(options) {
  if (!started) {
    const port = Number(options?.port);
    started = startServer({
      port: Number.isFinite(port) && port > 0 ? port : 3489,
    })
      .then((info) => {
        activeServer = info;
        if (info?.listening) {
          console.log(`[magpie-mcp-bridge] listening on http://127.0.0.1:${info.port}`);
        }
        return info;
      })
      .catch((err) => {
        console.error("[magpie-mcp-bridge] failed to start:", err?.message || err);
        return null;
      });
  }
  return started;
}

async function stop() {
  if (activeServer?.cleanup) await activeServer.cleanup();
  activeServer = null;
  started = null;
}

export default {
  id: "magpie-mcp-bridge",
  server: async (_input, options) => {
    await start(options);
    return {};
  },
  stop,
  cleanup: stop,
};
