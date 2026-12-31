#!/usr/bin/env node
// Standalone runner for local development or running outside Magpie.
import { startServer } from "./lib/server.mjs";

const port = Number(process.env.MCP_BRIDGE_PORT || process.argv[2] || 3489);

startServer({ port })
  .then((info) => {
    console.log(`[magpie-mcp-bridge] standalone UI running at http://127.0.0.1:${info.port}`);
  })
  .catch((err) => {
    console.error("[magpie-mcp-bridge] fatal:", err);
    process.exit(1);
  });
