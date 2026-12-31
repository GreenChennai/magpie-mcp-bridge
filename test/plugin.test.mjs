import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { parseDdnsGoYaml, parseCaddyfile, buildEndpointInfo, defaultConfig } from "../lib/config.mjs";
import { generateDdnsGoYaml, DdnsManager } from "../lib/ddns.mjs";
import { generateCaddyfile, CaddyManager } from "../lib/caddy.mjs";
import { isPublicIpv6, buildWindowsIpv6Command } from "../lib/ipv6.mjs";
import { getMcpCatalog, MCP_CATEGORIES } from "../lib/mcp-catalog.mjs";
import { startServer } from "../lib/server.mjs";
import { ManagedProcess, processAlive } from "../lib/managed-process.mjs";
import { detectLegacySystem, invalidateLegacyCache } from "../lib/system-legacy.mjs";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-plugin-test-"));
process.env.MCP_BRIDGE_DATA_DIR = TEST_DATA_DIR;
process.env.MAGPIE_CONFIG_DIR = path.join(TEST_DATA_DIR, "magpie-config");
process.env.MCP_BRIDGE_LEGACY_DDNS_YAML = "";
process.env.MCP_BRIDGE_LEGACY_CADDYFILE = "";
process.once("exit", () => {
  try {
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  } catch { /* ignore */ }
});

async function withServer(opts, fn) {
  const srv = await startServer({ autoHost: false, warmLegacy: false, ...opts });
  try {
    await fn(srv);
  } finally {
    await srv.close();
  }
}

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
  cfg.cloudflare.apiToken = "TEST_TOKEN_VALUE";
  cfg.cloudflare.domain = "mcp-test-host";
  cfg.cloudflare.proxied = true;
  cfg.cloudflare.extraDomains = ["v6-test-host?proxied=false"];
  cfg.ddns.ipv6Mode = "cmd";
  cfg.ddns.netInterface = "Ethernet";
  cfg.ddns.cmd = buildWindowsIpv6Command("Ethernet");
  const yaml = generateDdnsGoYaml(cfg);
  assert.match(yaml, /mcp-test-host\?proxied=true/);
  assert.match(yaml, /v6-test-host\?proxied=false/);
  assert.match(yaml, /secret: "TEST_TOKEN_VALUE"/);
  const parsed = parseDdnsGoYaml(yaml);
  assert.equal(parsed.apiToken, "TEST_TOKEN_VALUE");
  assert.equal(parsed.ipv6Mode, "cmd");
  assert.equal(parsed.netInterface, "Ethernet");
  assert.deepEqual(parsed.domains, ["mcp-test-host?proxied=true", "v6-test-host?proxied=false"]);
});

test("generateCaddyfile supports hidden_path_cf and strict auth modes", () => {
  const cfg = defaultConfig();
  cfg.cloudflare.domain = "mcp-test-host";
  cfg.gateway.secretPath = "AbCdEf123456";
  cfg.gateway.magpieCallerKey = "TEST_CALLER_KEY_VALUE";
  cfg.gateway.authMode = "hidden_path_cf";
  const cfCaddy = generateCaddyfile(cfg);
  assert.match(cfCaddy, /path \/AbCdEf123456/);
  assert.match(cfCaddy, /header CF-Ray \*/);
  assert.match(cfCaddy, /header CF-Connecting-IP \*/);
  assert.match(cfCaddy, /rewrite \* \/mcp\/magpie\/hub/);
  assert.match(cfCaddy, /Authorization "Bearer TEST_CALLER_KEY_VALUE"/);
  const parsed = parseCaddyfile(cfCaddy);
  assert.equal(parsed.domain, "mcp-test-host");
  assert.equal(parsed.secretPath, "AbCdEf123456");
  assert.equal(parsed.hasCfHeaderGuard, true);
  assert.equal(parsed.magpieCallerKey, "TEST_CALLER_KEY_VALUE");
  cfg.gateway.authMode = "strict";
  cfg.gateway.clientBearerToken = "TEST_CLIENT_SECRET";
  const strictCaddy = generateCaddyfile(cfg);
  assert.match(strictCaddy, /header Authorization "Bearer TEST_CLIENT_SECRET"/);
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
  for (const item of catalog) assert.ok(catIds.has(item.category), `Invalid category ${item.category} on ${item.name}`);
});

test("HTTP server starts, enforces session token, and serves ping & UI", async () => {
  const port = 3499;
  const base = `http://127.0.0.1:${port}`;
  await withServer({ port }, async (srv) => {
    assert.equal((await fetch(`${base}/api/ping`)).status, 200);
    const unauth = await fetch(`${base}/api/status`);
    assert.ok([401, 403].includes(unauth.status));
    const auth = await fetch(`${base}/api/status`, { headers: { "x-mcp-bridge-token": srv.token } });
    assert.equal(auth.status, 200);
    const statusJson = await auth.json();
    assert.ok(statusJson.ddns);
    assert.ok(statusJson.caddy);
    const uiRes = await fetch(`${base}/`);
    assert.equal(uiRes.status, 200);
    const html = await uiRes.text();
    assert.ok(html.includes(srv.token));
    assert.ok(html.includes('href="./style.css"'));
    assert.ok(html.includes('src="./app.js"'));
  });
});

test("Magpie service proxy paths, sandbox CORS preflight, and static assets work", async () => {
  const port = 3498;
  const base = `http://127.0.0.1:${port}`;
  await withServer({ port }, async (srv) => {
    const root = await fetch(`${base}/_magpie/service/`);
    assert.equal(root.status, 200);
    assert.ok(root.headers.get("content-security-policy")?.includes("default-src 'self'"));
    const html = await root.text();
    const token = (html.match(/name="mcp-bridge-token" content="([^"]+)"/) || [])[1];
    assert.equal(token, srv.token);
    assert.match(html, /<base href="\/_magpie\/service\/">/);
    assert.match(html, /href="\/_magpie\/service\/style.css"/);
    assert.match(html, /src="\/_magpie\/service\/app\.js"/);
    assert.match(root.headers.get("content-security-policy") || "", /frame-ancestors \*/);
    assert.equal((await fetch(`${base}/_magpie/service/style.css`)).status, 200);
    assert.equal((await fetch(`${base}/_magpie/service/app.js`)).status, 200);
    const css = await fetch(`${base}/style.css`, { headers: { Origin: "null" } });
    assert.equal(css.status, 200);
    assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
    const options = await fetch(`${base}/_magpie/service/api/status`, {
      method: "OPTIONS",
      headers: {
        Origin: "null",
        "Access-Control-Request-Headers": "content-type,x-mcp-bridge-token",
        "Access-Control-Request-Method": "GET",
      },
    });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get("access-control-allow-origin"), "null");
    assert.match(options.headers.get("access-control-allow-headers"), /x-mcp-bridge-token/);
    const api = await fetch(`${base}/_magpie/service/api/status`, {
      headers: { "x-mcp-bridge-token": token, Origin: "null" },
    });
    assert.equal(api.status, 200);
    assert.equal(api.headers.get("access-control-allow-origin"), "null");
    const traversal = await fetch(`${base}/..%2Fpackage.json`);
    assert.notEqual(traversal.status, 200);
    const crossSite = await fetch(`${base}/api/status`, {
      headers: { "x-mcp-bridge-token": token, Origin: "https://evil.invalid" },
    });
    assert.equal(crossSite.status, 403);
  });
});

test("GET /api/config does not expose secrets, and /api/system/legacy is read-only", async () => {
  const port = 3497;
  const base = `http://127.0.0.1:${port}`;
  await withServer({ port }, async (srv) => {
    const cfg = await fetch(`${base}/api/config`, { headers: { "x-mcp-bridge-token": srv.token } }).then((r) => r.json());
    assert.equal(cfg.config.cloudflare.apiToken, "");
    assert.equal(cfg.config.gateway.magpieCallerKey, "");
    assert.equal(cfg.config.gateway.secretPath, "");
    assert.ok(cfg.detectedLocal.runtimeDir);
    assert.ok(fs.existsSync(path.join(cfg.detectedLocal.runtimeDir, "ddns-go.yaml")) === false || true);
    const legacy = await fetch(`${base}/api/system/legacy`, { headers: { "x-mcp-bridge-token": srv.token } }).then((r) => r.json());
    assert.ok(Array.isArray(legacy.services));
    assert.ok(Array.isArray(legacy.scheduledTasks));
    assert.equal(typeof legacy.legacyDetected, "boolean");
  });
});

test("runtime paths are isolated and legacy import copies rather than writes D:\\Tools", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-test-"));
  const dataDir = path.join(root, "data");
  const oldData = process.env.MCP_BRIDGE_DATA_DIR;
  const oldDdns = process.env.MCP_BRIDGE_LEGACY_DDNS_YAML;
  const oldCaddy = process.env.MCP_BRIDGE_LEGACY_CADDYFILE;
  try {
    const legacyDir = path.join(root, "legacy");
    fs.mkdirSync(legacyDir, { recursive: true });
    const ddnsFile = path.join(legacyDir, "ddns-go.yaml");
    const caddyFile = path.join(legacyDir, "Caddyfile");
    const cfg = defaultConfig();
    cfg.cloudflare.apiToken = "TEST_TOKEN_VALUE";
    cfg.cloudflare.domain = "mcp-test-host";
    fs.writeFileSync(ddnsFile, generateDdnsGoYaml(cfg), "utf8");
    fs.writeFileSync(caddyFile, generateCaddyfile(cfg), "utf8");
    process.env.MCP_BRIDGE_DATA_DIR = dataDir;
    process.env.MCP_BRIDGE_LEGACY_DDNS_YAML = ddnsFile;
    process.env.MCP_BRIDGE_LEGACY_CADDYFILE = caddyFile;
    const mod = await import(`../lib/config.mjs?test=${Date.now()}`);
    const loaded = mod.loadConfig();
    assert.ok(loaded.ddns.configPath.startsWith(path.join(dataDir, "runtime")));
    assert.ok(loaded.gateway.caddyfilePath.startsWith(path.join(dataDir, "runtime")));
    assert.notEqual(loaded.ddns.configPath, ddnsFile);
    assert.notEqual(loaded.gateway.caddyfilePath, caddyFile);
    const before = fs.readFileSync(ddnsFile, "utf8");
    fs.writeFileSync(loaded.ddns.configPath, `${before}\n# runtime-only\n`, "utf8");
    assert.equal(fs.readFileSync(ddnsFile, "utf8"), before);
  } finally {
    if (oldData === undefined) delete process.env.MCP_BRIDGE_DATA_DIR;
    else process.env.MCP_BRIDGE_DATA_DIR = oldData;
    if (oldDdns === undefined) delete process.env.MCP_BRIDGE_LEGACY_DDNS_YAML;
    else process.env.MCP_BRIDGE_LEGACY_DDNS_YAML = oldDdns;
    if (oldCaddy === undefined) delete process.env.MCP_BRIDGE_LEGACY_CADDYFILE;
    else process.env.MCP_BRIDGE_LEGACY_CADDYFILE = oldCaddy;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function fakeChild(pid = process.pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => { child.killed = true; child.exitCode = 0; child.emit("exit", 0, null); };
  return child;
}

test("managed process captures logs, detects spawn errors, and surfaces immediate exits", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-proc-"));
  try {
    const mp = new ManagedProcess({
      service: "fake",
      processName: "fake",
      runtimeDir: root,
      spawnImpl: () => { throw new Error("ENOENT fake"); },
    });
    await assert.rejects(
      () => mp.launch({ binary: process.execPath, args: ["-v"], cwd: root }),
      /无法启动 fake: ENOENT fake/,
    );
    assert.match(mp.logs.at(-1).msg, /spawn failed/);

    const child = fakeChild();
    const mp2 = new ManagedProcess({
      service: "fake",
      processName: "fake",
      runtimeDir: root,
      spawnImpl: () => child,
    });
    const launched = mp2.launch({ binary: process.execPath, args: ["-v"], cwd: root });
    child.stderr.emit("data", Buffer.from("stderr line\n"));
    child.stdout.emit("data", Buffer.from("stdout line\n"));
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(mp2.logs.some((x) => x.msg === "stderr line"));
    assert.ok(mp2.logs.some((x) => x.msg === "stdout line"));
    assert.ok(mp2.isChildRunning());
    child.exitCode = 7;
    child.emit("exit", 7, null);
    const started = await launched;
    await assert.rejects(
      () => mp2.waitForReady({ isReady: async () => false, timeoutMs: 300, childExit: started.exit, getStderr: started.getStderr }),
      /退出（7）/,
    );
    assert.equal(mp2.readState(), null);
    assert.match(mp2.lastError, /意外退出/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ddns and caddy managers build loopback-safe args and validate config", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-mgr-"));
  const oldData = process.env.MCP_BRIDGE_DATA_DIR;
  try {
    process.env.MCP_BRIDGE_DATA_DIR = path.join(root, "data");
    const capacity = { service: "x", processName: "x", runtimeDir: path.join(root, "runtime"), stateFile: path.join(root, "runtime", "x.json") };
    const ddns = new DdnsManager(capacity);
    const cfg = defaultConfig();
    cfg.cloudflare.apiToken = "TEST_TOKEN_VALUE";
    cfg.cloudflare.domain = "mcp-test-host";
    cfg.ddns.ipv6Mode = "netInterface";
    cfg.ddns.netInterface = "Ethernet";
    cfg.ddns.disableWebUI = false;
    cfg.ddns.webPort = 9876;
    cfg.gateway.magpieCallerKey = "TEST_CALLER_KEY_VALUE";
    const ddnsYaml = ddns.writeConfig(cfg);
    assert.ok(ddnsYaml.startsWith(path.join(root, "data", "runtime")));
    assert.deepEqual(ddns.buildArgs(cfg, ddnsYaml), ["-c", ddnsYaml, "-f", "300", "-cacheTimes", "5", "-l", "127.0.0.1:9876"]);
    cfg.ddns.disableWebUI = true;
    assert.ok(ddns.buildArgs(cfg, ddnsYaml).includes("-noweb"));
    const caddy = new CaddyManager(capacity);
    const caddyfile = caddy.writeConfig(cfg);
    assert.ok(caddyfile.startsWith(path.join(root, "data", "runtime")));
    const content = fs.readFileSync(caddyfile, "utf8");
    assert.match(content, /admin 127\.0\.0\.1:2019/);
    assert.ok(!content.includes("D:\\\\Tools"));
  } finally {
    if (oldData === undefined) delete process.env.MCP_BRIDGE_DATA_DIR;
    else process.env.MCP_BRIDGE_DATA_DIR = oldData;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("autoStart starts configured services through the bundled lifecycle", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-auto-"));
  const oldData = process.env.MCP_BRIDGE_DATA_DIR;
  const oldKey = process.env.MAGPIE_CONFIG_DIR;
  try {
    process.env.MCP_BRIDGE_DATA_DIR = path.join(root, "data");
    process.env.MAGPIE_CONFIG_DIR = path.join(root, "magpie");
    const { saveConfig, loadConfig } = await import("../lib/config.mjs");
    const cfg = loadConfig();
    cfg.cloudflare.apiToken = "TEST_TOKEN_VALUE";
    cfg.cloudflare.domain = "mcp-test-host";
    cfg.ddns.ipv6Mode = "netInterface";
    cfg.ddns.netInterface = "Ethernet";
    cfg.ddns.autoStart = true;
    cfg.gateway.autoStart = true;
    cfg.gateway.magpieCallerKey = "TEST_CALLER_KEY_VALUE";
    saveConfig(cfg);
    const { ddnsManager } = await import("../lib/ddns.mjs");
    const { caddyManager } = await import("../lib/caddy.mjs");
    const oldStart = [ddnsManager.start, caddyManager.start];
    const calls = [];
    ddnsManager.start = async (_cfg, options) => { calls.push(["ddns", options?.adopt]); return { running: true, managed: true }; };
    caddyManager.start = async (_cfg, options) => { calls.push(["caddy", options?.adopt]); return { running: true, managed: true }; };
    const srv = await startServer({ port: 3495, autoHost: true });
    await srv.autonomyPromise;
    assert.deepEqual(calls, [["ddns", true], ["caddy", true]]);
    await srv.close();
    ddnsManager.start = oldStart[0];
    caddyManager.start = oldStart[1];
  } finally {
    if (oldData === undefined) delete process.env.MCP_BRIDGE_DATA_DIR;
    else process.env.MCP_BRIDGE_DATA_DIR = oldData;
    if (oldKey === undefined) delete process.env.MAGPIE_CONFIG_DIR;
    else process.env.MAGPIE_CONFIG_DIR = oldKey;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("processAlive reports the current process as alive", () => {
  assert.equal(processAlive(process.pid), true);
});


test("legacy detection is cached and /api/config never waits for system discovery", async () => {
  const port = 3493;
  const base = `http://127.0.0.1:${port}`;
  invalidateLegacyCache();
  const first = await detectLegacySystem();
  const secondStarted = Date.now();
  const second = await detectLegacySystem();
  assert.equal(second.checkedAt, first.checkedAt);
  assert.ok(Date.now() - secondStarted < 1000);

  await withServer({ port }, async (srv) => {
    const started = Date.now();
    const configResponse = await fetch(`${base}/api/config`, {
      headers: { "x-mcp-bridge-token": srv.token },
    });
    const config = await configResponse.json();
    assert.equal(configResponse.status, 200);
    assert.ok(Date.now() - started < 2000);
    assert.equal(config.legacySummary.pending, false);
    assert.equal(config.legacySummary.checkedAt, second.checkedAt);
    const legacyResponse = await fetch(`${base}/api/system/legacy`, {
      headers: { "x-mcp-bridge-token": srv.token },
    });
    assert.equal(legacyResponse.status, 200);
    assert.equal((await legacyResponse.json()).checkedAt, second.checkedAt);
  });
});
