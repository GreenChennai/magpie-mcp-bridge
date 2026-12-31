#!/usr/bin/env node
// Standalone runner for local development or running outside Magpie.
import { startServer } from "./lib/server.mjs";

const port = Number(process.env.MCP_BRIDGE_PORT || process.argv[2] || 3489);

let active = null;

startServer({ port })
  .then((info) => {
    active = info;
    console.log(`[magpie-mcp-bridge] standalone UI running at http://127.0.0.1:${info.port}`);
  })
  .catch((err) => {
    console.error("[magpie-mcp-bridge] fatal:", err);
    process.exit(1);
  });

async function shutdown(signal) {
  try {
    if (active) await active.close();
  } catch (err) {
    console.error(`[magpie-mcp-bridge] shutdown (${signal}) error:`, err?.message || err);
  }
  process.exit(0);
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
