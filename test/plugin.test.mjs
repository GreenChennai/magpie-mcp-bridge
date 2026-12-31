import test from "node:test";
import assert from "node:assert/strict";
import { parseDdnsGoYaml, parseCaddyfile, buildEndpointInfo, defaultConfig } from "../lib/config.mjs";
import { generateDdnsGoYaml } from "../lib/ddns.mjs";
import { generateCaddyfile } from "../lib/caddy.mjs";
import { isPublicIpv6, buildWindowsIpv6Command } from "../lib/ipv6.mjs";
import { getMcpCatalog, MCP_CATEGORIES } from "../lib/mcp-catalog.mjs";
import { startServer } from "../lib/server.mjs";

test("isPublicIpv6 distinguishes global unicast from link-local/ULA/loopback", () => {
  assert.equal(isPublicIpv6("240e:390:1234:5678::1"), true);
  assert.equal(isPublicIpv6("2606:4700:4700::1111"), true);
  assert.equal(isPublicIpv6("fe80::1"), false);
  assert.equal(isPublicIpv6("fd00::1"), false);
  assert.equal(isPublicIpv6("::1"), false);
  assert.equal(isPublicIpv6("192.168.1.1"), false);
});

test("generateDdnsGoYaml and parseDdnsGoYaml round-trip cleanly", () => {
  const cfg = defaultConfig();
  cfg.cloudflare.apiToken = "cf_test_token_123456";
  cfg.cloudflare.domain = "mcp-test-host";
  cfg.cloudflare.proxied = true;
  cfg.cloudflare.extraDomains = ["v6-test-host?proxied=false"];
  cfg.ddns.ipv6Mode = "cmd";
  cfg.ddns.netInterface = "Ethernet";
  cfg.ddns.cmd = buildWindowsIpv6Command("Ethernet");

  const yaml = generateDdnsGoYaml(cfg);
  assert.match(yaml, /mcp-test-host\?proxied=true/);
  assert.match(yaml, /v6-test-host\?proxied=false/);
  assert.match(yaml, /secret: "cf_test_token_123456"/);

  const parsed = parseDdnsGoYaml(yaml);
  assert.equal(parsed.apiToken, "cf_test_token_123456");
  assert.equal(parsed.ipv6Mode, "cmd");
  assert.equal(parsed.netInterface, "Ethernet");
  assert.deepEqual(parsed.domains, ["mcp-test-host?proxied=true", "v6-test-host?proxied=false"]);
});

test("generateCaddyfile supports hidden_path_cf and strict auth modes", () => {
  const cfg = defaultConfig();
  cfg.cloudflare.domain = "mcp-test-host";
  cfg.gateway.secretPath = "AbCdEf123456";
  cfg.gateway.magpieCallerKey = "sk-magpie-test-key";
  cfg.gateway.authMode = "hidden_path_cf";

  const cfCaddy = generateCaddyfile(cfg);
  assert.match(cfCaddy, /path \/AbCdEf123456/);
  assert.match(cfCaddy, /header CF-Ray \*/);
  assert.match(cfCaddy, /header CF-Connecting-IP \*/);
  assert.match(cfCaddy, /rewrite \* \/mcp\/magpie\/hub/);
  assert.match(cfCaddy, /Authorization "Bearer sk-magpie-test-key"/);

  const parsed = parseCaddyfile(cfCaddy);
  assert.equal(parsed.domain, "mcp-test-host");
  assert.equal(parsed.secretPath, "AbCdEf123456");
  assert.equal(parsed.hasCfHeaderGuard, true);
  assert.equal(parsed.magpieCallerKey, "sk-magpie-test-key");

  cfg.gateway.authMode = "strict";
  cfg.gateway.clientBearerToken = "mb_client_secret";
  const strictCaddy = generateCaddyfile(cfg);
  assert.match(strictCaddy, /header Authorization "Bearer mb_client_secret"/);

  const ep = buildEndpointInfo(cfg);
  assert.equal(ep.geminiCompatible, false);
  assert.equal(ep.requiresCloudflareProxy, true);
});

test("MCP catalog includes all 5 core Gemini PC-control servers and valid categories", () => {
  const catalog = getMcpCatalog();
  const names = new Set(catalog.map((c) => c.name));
  for (const required of ["desktop-commander", "git", "cua", "chrome-devtools", "serena"]) {
    assert.ok(names.has(required), `Missing required MCP server: ${required}`);
  }
  const catIds = new Set(MCP_CATEGORIES.map((c) => c.id));
  for (const item of catalog) {
    assert.ok(catIds.has(item.category), `Invalid category ${item.category} on ${item.name}`);
  }
});

test("HTTP server starts, enforces session token, and serves ping & UI", async () => {
  const port = 3499;
  const base = `http://127.0.0.1:${port}`;
  const srv = await startServer({ port });
  try {
    const ping = await fetch(`${base}/api/ping`);
    assert.equal(ping.status, 200);
    const pingJson = await ping.json();
    assert.equal(pingJson.ok, true);

    const unauth = await fetch(`${base}/api/status`);
    assert.equal(unauth.status, 403);

    const auth = await fetch(`${base}/api/status`, {
      headers: { "x-mcp-bridge-token": srv.token },
    });
    assert.equal(auth.status, 200);
    const statusJson = await auth.json();
    assert.ok(statusJson.ddns);
    assert.ok(statusJson.caddy);

    const uiRes = await fetch(`${base}/`);
    assert.equal(uiRes.status, 200);
    const html = await uiRes.text();
    assert.ok(html.includes(srv.token));
  } finally {
    await srv.close();
  }
});
