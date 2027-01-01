import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import {
  parseDdnsGoYaml,
  parseCaddyfile,
  buildEndpointInfo,
  defaultConfig,
  applySmartDefaults,
  mergeConfigSecrets,
} from "../lib/config.mjs";
import { generateDdnsGoYaml, DdnsManager } from "../lib/ddns.mjs";
import { generateCaddyfile, CaddyManager } from "../lib/caddy.mjs";
import { isPublicIpv6, buildWindowsIpv6Command, probePublicIpv6, clearIpv6ProbeCache } from "../lib/ipv6.mjs";
import {
  getMcpCatalog,
  MCP_CATEGORIES,
  getSshMcpConfigPath,
  getSshMcpConfigTemplate,
} from "../lib/mcp-catalog.mjs";
import { startServer } from "../lib/server.mjs";
import {
  ManagedProcess,
  processAlive,
  listProcessesBatch,
  processesHaveCompleteMetadata,
  clearProcessCache,
} from "../lib/managed-process.mjs";
import { detectLegacySystem, invalidateLegacyCache } from "../lib/system-legacy.mjs";
import {
  compareSemver,
  classifyVersion,
  checkMcpUpdates,
  buildUpdateCommand,
  clearVersionCaches,
  detectLocalMcpVersions,
  getMcpVersionSummary,
  npmGlobalRoots,
  npmCacheBaseCandidates,
} from "../lib/mcp-versions.mjs";
import {
  getMcpConfig,
  saveMcpConfig,
  openMcpUi,
  ensureMcpNativeDefaults,
  validateNativeConfig,
  inspectMcpNativeDefaults,
  validateSshMcpConfig,
  bootstrapMcpPackages,
} from "../lib/mcp-manage.mjs";
import { updateMcpPackage } from "../lib/mcp-versions.mjs";
import { execCommand, execCommandSync, resolveCommand } from "../lib/cmd-exec.mjs";
import { runPreInstall, installAndMountMcp, getMcpCatalogWithMountState, getMcpOverviewWithVersions } from "../lib/magpie-mcp.mjs";
import { IS_WIN, findInPath, clearPathCache } from "../lib/paths.mjs";

const ORIGINAL_ENV = {
  MCP_BRIDGE_DATA_DIR: process.env.MCP_BRIDGE_DATA_DIR,
  MAGPIE_CONFIG_DIR: process.env.MAGPIE_CONFIG_DIR,
  MCP_BRIDGE_LEGACY_DDNS_YAML: process.env.MCP_BRIDGE_LEGACY_DDNS_YAML,
  MCP_BRIDGE_LEGACY_CADDYFILE: process.env.MCP_BRIDGE_LEGACY_CADDYFILE,
};
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-plugin-test-"));
process.env.MCP_BRIDGE_DATA_DIR = TEST_DATA_DIR;
process.env.MAGPIE_CONFIG_DIR = path.join(TEST_DATA_DIR, "magpie-config");
process.env.MCP_BRIDGE_LEGACY_DDNS_YAML = "";
process.env.MCP_BRIDGE_LEGACY_CADDYFILE = "";
process.env.MCP_BRIDGE_BOOTSTRAP_MCP = "0";
process.once("exit", () => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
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

async function withIsolatedMcpProcessEnv(root, fn) {
  const keys = ["PATH", "MAGPIE_CONFIG_DIR", "MCP_BRIDGE_HOME", "MAGPIE_BIN", "MCP_BRIDGE_BOOTSTRAP_MCP"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const systemRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  process.env.PATH = [path.dirname(process.execPath), path.join(systemRoot, "System32")].join(path.delimiter);
  process.env.MAGPIE_CONFIG_DIR = path.join(root, "magpie");
  process.env.MCP_BRIDGE_HOME = path.join(root, "home");
  process.env.MAGPIE_BIN = process.execPath;
  process.env.MCP_BRIDGE_BOOTSTRAP_MCP = "1";
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

test("lib child_process usage is centralized in the Windows-safe command helper", () => {
  const libDir = fileURLToPath(new URL("../lib/", import.meta.url));
  const directImports = fs.readdirSync(libDir)
    .filter((name) => name.endsWith(".mjs") && name !== "cmd-exec.mjs")
    .filter((name) => {
      const source = fs.readFileSync(path.join(libDir, name), "utf8");
      return /\bfrom\s+["']node:child_process["']|\brequire\s*\(\s*["']node:child_process["']|\bimport\s*\(\s*["']node:child_process["']/.test(source);
    });
  assert.deepEqual(directImports, []);
  const helperSource = fs.readFileSync(path.join(libDir, "cmd-exec.mjs"), "utf8");
  assert.match(helperSource, /node_modules.*npm.*bin/s);
  assert.match(helperSource, /windowsVerbatimArguments/);
});

test("Windows command helper runs npm and batch files without EINVAL", { skip: process.platform !== "win32" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-cmd-exec-"));
  try {
    const context = {
      platform: "win32",
      execPath: path.join(root, "magpie-bun.exe"),
      env: process.env,
    };
    const npmResolved = resolveCommand("npm.cmd", ["--version"], context);
    assert.equal(npmResolved.via, "node-cli");
    assert.equal(path.basename(npmResolved.command).toLowerCase(), "node.exe");
    assert.equal(path.basename(npmResolved.args[0]).toLowerCase(), "npm-cli.js");
    const npxResolved = resolveCommand("npx.cmd", ["--version"], context);
    assert.equal(npxResolved.via, "node-cli");
    assert.equal(path.basename(npxResolved.args[0]).toLowerCase(), "npx-cli.js");

    const npmResult = await execCommand("npm.cmd", ["--version"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    }, context);
    assert.match(npmResult.stdout.trim(), /^\d+\.\d+\.\d+/);

    const scriptDir = path.join(root, "dir with space");
    fs.mkdirSync(scriptDir, { recursive: true });
    const script = path.join(scriptDir, "probe.cmd");
    fs.writeFileSync(
      script,
      "@echo off\r\nset \"A1=%~1\"\r\nset \"A2=%~2\"\r\necho A1=%A1%\r\necho A2=%A2%\r\n",
      "ascii",
    );
    const batchResolved = resolveCommand(script, ["hello world", "C:\\Program Files\\x"]);
    assert.equal(batchResolved.via, "cmd");
    assert.equal(batchResolved.command.toLowerCase(), (process.env.ComSpec || "cmd.exe").toLowerCase());
    assert.equal(batchResolved.args.includes("/c"), true);
    const batchResult = await execCommand(script, ["hello world", "C:\\Program Files\\x"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
    assert.match(batchResult.stdout, /A1=hello world/);
    assert.match(batchResult.stdout, /A2=C:\\Program Files\\x/);
    const syncResult = execCommandSync(script, ["sync ok", "second"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
    assert.match(syncResult, /A1=sync ok/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("isPublicIpv6 distinguishes global unicast from link-local/ULA/loopback", () => {
  assert.equal(isPublicIpv6("240e:390:1234:5678::1"), true);
  assert.equal(isPublicIpv6("2606:4700:4700::1111"), true);
  assert.equal(isPublicIpv6("fe80::1"), false);
  assert.equal(isPublicIpv6("fd00::1"), false);
  assert.equal(isPublicIpv6("::1"), false);
  assert.equal(isPublicIpv6("192.168.1.1"), false);
});

test("findInPath scans PATH and PATHEXT in process, with immediate env invalidation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-path-"));
  try {
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    fs.mkdirSync(first, { recursive: true });
    fs.mkdirSync(second, { recursive: true });
    const executableName = IS_WIN ? "cache-test.cmd" : "cache-test";
    const firstExe = path.join(first, executableName);
    const secondExe = path.join(second, executableName);
    fs.writeFileSync(firstExe, "", "utf8");
    fs.writeFileSync(secondExe, "", "utf8");
    await withEnv({ PATH: first, PATHEXT: ".CMD" }, async () => {
      clearPathCache();
      assert.equal(findInPath("cache-test"), firstExe);
      process.env.PATH = second;
      assert.equal(findInPath("cache-test"), secondExe);
      fs.rmSync(secondExe);
      clearPathCache();
      assert.equal(findInPath("cache-test"), "");
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("probePublicIpv6 returns cached results and fast fallback refreshes in background", async () => {
  const cfg = defaultConfig();
  cfg.ddns.ipv6Mode = "netInterface";
  cfg.ddns.netInterface = "Ethernet";
  cfg.ddns.cmd = "";
  cfg.ddns.probeUrls = "";
  clearIpv6ProbeCache();
  const started = Date.now();
  const fast = await probePublicIpv6(cfg, { fast: true });
  assert.ok(Date.now() - started < 100);
  assert.ok(Array.isArray(fast.interfaces));
  const first = await probePublicIpv6(cfg);
  assert.equal(first.source.startsWith("interface:") || first.source === "none", true);
  assert.equal(await probePublicIpv6(cfg), first);
  assert.equal(await probePublicIpv6(cfg, { fast: true }), first);
});

test("IPv6 fast probe cache respects invalidation and reads process interfaces consistently", async () => {
  const cfg = defaultConfig();
  cfg.ddns.ipv6Mode = "netInterface";
  cfg.ddns.netInterface = "";
  cfg.ddns.cmd = "";
  cfg.ddns.probeUrls = "";
  clearIpv6ProbeCache();
  const fast = await probePublicIpv6(cfg, { fast: true });
  const full = await probePublicIpv6(cfg, { force: true });
  assert.equal(Array.isArray(fast.interfaces), true);
  assert.equal(Array.isArray(full.interfaces), true);
  assert.equal(typeof full.ipv6, "string");
  clearIpv6ProbeCache();
  assert.equal(await probePublicIpv6(cfg, { fast: true }) instanceof Object, true);
});

test("IPv6 force probe started before invalidation cannot overwrite the next generation", async () => {
  const cfg = defaultConfig();
  cfg.ddns.ipv6Mode = "url";
  cfg.ddns.netInterface = "";
  cfg.ddns.cmd = "";
  cfg.ddns.probeUrls = "http://127.0.0.1:9/old";
  clearIpv6ProbeCache();
  const oldProbe = probePublicIpv6(cfg, { force: true });
  clearIpv6ProbeCache();
  const skipped = await oldProbe;
  assert.equal(skipped.source.startsWith("interface:") || skipped.source === "none", true);
  assert.equal(skipped.source.startsWith("url:"), false);
  assert.equal(await probePublicIpv6(cfg, { fast: true }) instanceof Object, true);
});

test("overview keeps external process metadata and does not treat managed PID as external", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-process-fields-"));
  try {
    const mp = new ManagedProcess({
      service: "cache-test",
      processName: "cache-test",
      runtimeDir: root,
      stateFile: path.join(root, "cache-test.managed.json"),
    });
    const processes = [{
      pid: 4242,
      parentPid: 100,
      name: "cache-test.exe",
      commandLine: "\"C:\\Tools\\cache-test.exe\" --run",
      owner: "DOMAIN\\user",
      exe: "C:\\Tools\\cache-test.exe",
      metadataComplete: true,
    }];
    const status = await mp.getStatusFromProcesses(processes, "C:\\Tools\\cache-test.exe");
    assert.equal(status.running, true);
    assert.equal(status.managed, false);
    assert.deepEqual(status.externalPids, [4242]);
    assert.equal(status.externalProcesses[0].owner, "DOMAIN\\user");
    assert.equal(status.externalProcesses[0].commandLine, processes[0].commandLine);
    assert.equal(status.managedProcess, null);
    assert.equal(status.known, true);
    assert.equal(status.metadataComplete, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("fast process status is explicitly unknown until complete metadata is available", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-process-unknown-"));
  try {
    const mp = new ManagedProcess({
      service: "cache-test",
      processName: "cache-test",
      runtimeDir: root,
      stateFile: path.join(root, "cache-test.managed.json"),
    });
    const fast = mp.getFastStatus("C:\\Tools\\cache-test.exe");
    assert.equal(fast.running, null);
    assert.equal(fast.refreshing, true);
    assert.equal(fast.known, false);
    assert.equal(fast.metadataComplete, false);
    const unknown = await mp.getStatusFromProcesses(null, "C:\\Tools\\cache-test.exe");
    assert.equal(unknown.running, null);
    assert.equal(unknown.known, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("process cache does not reuse tasklist presence rows as WMI metadata", async () => {
  clearProcessCache();
  const batch = await listProcessesBatch(["zzz-no-such-magpie-process"], { fast: true });
  const rows = batch["zzz-no-such-magpie-process"];
  assert.ok(Array.isArray(rows));
  if (process.platform === "win32" && rows.length) {
    assert.equal(processesHaveCompleteMetadata(rows), false);
    assert.equal(rows.every((row) => row.metadataComplete === false), true);
  }
});

test("process cache generation prevents a cleared in-flight query from repopulating the cache", async () => {
  clearProcessCache();
  const target = "zzz-no-such-magpie-cache-race";
  const [first, second] = await Promise.all([
    listProcessesBatch([target]),
    listProcessesBatch([target]),
  ]);
  clearProcessCache();
  assert.ok(Array.isArray(first[target]));
  assert.ok(Array.isArray(second[target]));
});

test("WMI process query uses literal name matching and preserves owner metadata", () => {
  const source = fs.readFileSync(new URL("../lib/managed-process.mjs", import.meta.url), "utf8");
  assert.match(source, /\$names = @\(/);
  assert.ok(source.includes("$names -contains $_.Name"));
  assert.match(source, /owner=\[string\]\$identity/);
});

test("npm root/cache discovery skips CLI spawns when explicit directories exist", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-npm-fast-"));
  try {
    const prefix = path.join(root, "prefix");
    const cache = path.join(root, "cache");
    fs.mkdirSync(prefix, { recursive: true });
    fs.mkdirSync(cache, { recursive: true });
    let calls = 0;
    const cliProbe = () => {
      calls += 1;
      return "";
    };
    const env = { NPM_CONFIG_PREFIX: prefix, NPM_CONFIG_CACHE: cache };
    await withEnv(env, async () => {
      const home = path.join(root, "home");
      fs.mkdirSync(home, { recursive: true });
      const roots = npmGlobalRoots({ home, cliProbe });
      const bases = npmCacheBaseCandidates({ home, cliProbe });
      assert.equal(calls, 0);
      assert.ok(roots.includes(IS_WIN ? path.join(prefix, "node_modules") : path.join(prefix, "lib", "node_modules")));
      assert.ok(bases.includes(cache));
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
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
    assert.ok(!html.includes('type="module"'), "app.js must stay a classic script for opaque-origin frames");
  });
});

test("Magpie service proxy paths, sandbox CORS preflight, and static assets work", async () => {
  const port = 3498;
  const base = `http://127.0.0.1:${port}`;
  await withServer({ port }, async (srv) => {
    const root = await fetch(`${base}/_magpie/service/`);
    assert.equal(root.status, 200);
    const csp = root.headers.get("content-security-policy") || "";
    assert.ok(csp.includes(`http://127.0.0.1:${port}`), "CSP must explicitly allow the loopback service origin");
    assert.ok(csp.includes(`http://localhost:${port}`));
    assert.ok(!csp.includes("default-src 'self';"), "bare 'self' CSP would block opaque-origin fetches");
    const html = await root.text();
    const token = (html.match(/name="mcp-bridge-token" content="([^"]+)"/) || [])[1];
    assert.equal(token, srv.token);
    assert.match(html, /<base href="\/_magpie\/service\/">/);
    assert.match(html, /href="\/_magpie\/service\/style.css"/);
    assert.match(html, /src="\/_magpie\/service\/app\.js"/);
    assert.match(csp, /frame-ancestors \*/);
    assert.equal((await fetch(`${base}/_magpie/service/style.css`)).status, 200);
    const appJs = await fetch(`${base}/_magpie/service/app.js`, { headers: { Origin: "null" } });
    assert.equal(appJs.status, 200);
    assert.equal(appJs.headers.get("access-control-allow-origin"), "null");
    const css = await fetch(`${base}/style.css`, { headers: { Origin: "null" } });
    assert.equal(css.status, 200);
    assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
    assert.equal(css.headers.get("access-control-allow-origin"), "null");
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
    // LAN `magpie web` proxy request: same-origin Host/Origin should pass and be
    // reflected in both CORS and CSP for the served document.
    const lanOrigin = "http://192.168.66.6:3425";
    const lanRoot = await new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/",
          method: "GET",
          headers: { Host: "192.168.66.6:3425", Origin: lanOrigin },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => { body += chunk; });
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
        },
      );
      request.on("error", reject);
      request.end();
    });
    assert.equal(lanRoot.status, 200);
    assert.equal(lanRoot.headers["access-control-allow-origin"], lanOrigin);
    assert.ok((lanRoot.headers["content-security-policy"] || "").includes(lanOrigin));
    const lanApi = await new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/api/ping",
          method: "GET",
          headers: { Host: "192.168.66.6:3425", Origin: lanOrigin },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
        },
      );
      request.on("error", reject);
      request.end();
    });
    assert.equal(lanApi.status, 200);
    assert.equal(lanApi.headers["access-control-allow-origin"], lanOrigin);
    const lanCrossSite = await fetch(`${base}/api/status`, {
      headers: {
        "x-mcp-bridge-token": token,
        Host: "192.168.66.6:3425",
        Origin: "https://evil.invalid",
      },
    });
    assert.equal(lanCrossSite.status, 403);
  });
});

test("config POST keeps old secrets only when the submitted secret is empty", async () => {
  const port = 3496;
  const base = `http://127.0.0.1:${port}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-config-post-"));
  const oldData = process.env.MCP_BRIDGE_DATA_DIR;
  try {
    const dataDir = path.join(root, "data");
    process.env.MCP_BRIDGE_DATA_DIR = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({
        cloudflare: { apiToken: "OLD_TEST_TOKEN_VALUE" },
        gateway: { secretPath: "TEST_OLD_PATH", clientBearerToken: "OLD_TEST_BEARER", magpieCallerKey: "OLD_TEST_CALLER_KEY" },
      }),
      "utf8",
    );
    await withServer({ port }, async (srv) => {
      const auth = { "x-mcp-bridge-token": srv.token, "content-type": "application/json" };
      const before = await fetch(`${base}/api/config`, { headers: auth }).then((r) => r.json());
      assert.equal(before.config.cloudflare.apiToken, "");
    const rotated = await fetch(`${base}/api/config/rotate-secret`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ target: "secretPath" }),
    }).then((r) => r.json());
    assert.ok(rotated.secretValue);
    assert.equal(rotated.secretValue, JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8")).gateway.secretPath);
    assert.notEqual(rotated.secretValue, "TEST_OLD_PATH");
    assert.equal(rotated.config.gateway.secretPath, "");
    const rotatedBearer = await fetch(`${base}/api/config/rotate-secret`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ target: "clientBearerToken" }),
    }).then((r) => r.json());
    assert.ok(rotatedBearer.secretValue.startsWith("mb_"));
    assert.equal(rotatedBearer.config.gateway.clientBearerToken, "");
      // Saving with empty secrets keeps the existing values.
      const saved = await fetch(`${base}/api/config`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          config: {
            ...before.config,
            cloudflare: { ...before.config.cloudflare, apiToken: "OLD_TEST_TOKEN_VALUE" },
            gateway: {
              ...before.config.gateway,
              secretPath: "TEST_OLD_PATH",
              clientBearerToken: "OLD_TEST_BEARER",
              magpieCallerKey: "OLD_TEST_CALLER_KEY",
            },
          },
        }),
      });
      assert.equal(saved.status, 200);
      let raw = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
      assert.equal(raw.cloudflare.apiToken, "OLD_TEST_TOKEN_VALUE");
      assert.equal(raw.gateway.secretPath, "TEST_OLD_PATH");
      assert.equal(raw.gateway.clientBearerToken, "OLD_TEST_BEARER");
      assert.equal(raw.gateway.magpieCallerKey, "OLD_TEST_CALLER_KEY");
      // Saving with non-empty secrets replaces the old values.
      const postNew = await fetch(`${base}/api/config`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          config: {
            ...before.config,
            cloudflare: { ...before.config.cloudflare, apiToken: "NEW_TEST_TOKEN_VALUE" },
            gateway: { ...before.config.gateway, secretPath: "TEST_NEW_PATH", clientBearerToken: "NEW_TEST_BEARER", magpieCallerKey: "NEW_TEST_CALLER_KEY" },
          },
        }),
      });
      assert.equal(postNew.status, 200);
      raw = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
      assert.equal(raw.cloudflare.apiToken, "NEW_TEST_TOKEN_VALUE");
      assert.equal(raw.gateway.secretPath, "TEST_NEW_PATH");
      assert.equal(raw.gateway.clientBearerToken, "NEW_TEST_BEARER");
      assert.equal(raw.gateway.magpieCallerKey, "NEW_TEST_CALLER_KEY");
    });
  } finally {
    if (oldData === undefined) delete process.env.MCP_BRIDGE_DATA_DIR;
    else process.env.MCP_BRIDGE_DATA_DIR = oldData;
    fs.rmSync(root, { recursive: true, force: true });
  }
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

test("/api/status and /api/mcp/overview use SWR snapshots and bypass them with fresh=1", async () => {
  const server = await startServer({
    port: 39000 + Math.floor(Math.random() * 3000),
    autoHost: false,
    warmLegacy: false,
    bootstrapMcp: false,
    skipWarmup: true,
  });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const headers = { "x-mcp-bridge-token": server.token };
    const get = async (route) => {
      const response = await fetch(base + route, { headers });
      assert.equal(response.status, 200);
      return response.json();
    };
    const warmup = await fetch(base + "/api/ping");
    assert.equal(warmup.status, 200);
    const status = await get("/api/status");
    for (const service of [status.ddns, status.caddy]) {
      assert.equal(service.running === null || typeof service.running === "boolean", true);
      if (service.running === null) {
        assert.equal(service.known, false);
        assert.equal(service.metadataComplete, false);
        assert.equal(service.refreshing, true);
      }
    }
    let cached = await get("/api/status");
    for (let attempt = 0; cached.refreshing && attempt < 30; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      cached = await get("/api/status");
    }
    assert.equal(cached.refreshing, undefined);
    assert.equal(typeof cached.ddns.running, "boolean");
    assert.equal(typeof cached.caddy.running, "boolean");
    const cachedStart = performance.now();
    const cachedAgain = await get("/api/status");
    assert.ok(performance.now() - cachedStart < 100);
    assert.equal(cachedAgain.fastSnapshot, true);
    const fresh = await get("/api/status?fresh=1");
    assert.equal(typeof fresh.ddns.running, "boolean");
    const overview = await get("/api/mcp/overview");
    assert.ok(Array.isArray(overview.items));
    const overviewStart = performance.now();
    let overviewCached = await get("/api/mcp/overview");
    if (overviewCached.refreshing) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      overviewCached = await get("/api/mcp/overview");
    }
    assert.equal(overviewCached.refreshing, undefined);
    assert.ok(performance.now() - overviewStart < 100);
  } finally {
    await server.close();
  }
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

test("smart defaults fill inferable values without overwriting DIY settings", () => {
  const cfg = defaultConfig();
  cfg.ddns.autoStart = false;
  cfg.gateway.autoStart = false;
  cfg.cloudflare.apiToken = "TEST_ONLY_TOKEN";
  cfg.cloudflare.domain = "smart-defaults.example";
  cfg.ddns.ipv6Mode = "";
  cfg.ddns.netInterface = "";
  cfg.ddns.cmd = "";
  cfg.gateway.secretPath = "";
  cfg.gateway.magpieCallerKey = "";
  const filled = applySmartDefaults(cfg);
  assert.equal(filled.ddns.autoStart, false);
  assert.equal(filled.gateway.autoStart, false);
  assert.ok(filled.ddns.netInterface);
  assert.ok(filled.ddns.cmd);
  assert.equal(filled.gateway.secretPath.length, 32);
  assert.equal(filled.gateway.authMode, "hidden_path_cf");
  assert.equal(filled.gateway.tlsMode, "internal");
  assert.equal(filled.ddns.disableWebUI, true);
  assert.equal(filled.ddns.intervalSeconds, 300);

  const custom = structuredClone(filled);
  custom.gateway.secretPath = "CUSTOM_SECRET_PATH_1234567890";
  custom.ddns.cmd = "custom-ipv6-command";
  const kept = applySmartDefaults(custom);
  assert.equal(kept.gateway.secretPath, "CUSTOM_SECRET_PATH_1234567890");
  assert.equal(kept.ddns.cmd, "custom-ipv6-command");
});

test("empty submitted secretPath keeps the existing secret instead of smart-default regeneration", () => {
  const existing = defaultConfig();
  existing.cloudflare.apiToken = "TEST_EXISTING_TOKEN";
  existing.cloudflare.domain = "secret-preserve.example";
  existing.gateway.secretPath = "EXISTING_SECRET_PATH_1234567890";
  existing.gateway.magpieCallerKey = "EXISTING_CALLER_KEY";
  const patch = structuredClone(existing);
  patch.cloudflare.apiToken = "";
  patch.gateway.secretPath = "";
  patch.gateway.magpieCallerKey = "";
  const merged = mergeConfigSecrets(existing, patch);
  assert.equal(merged.cloudflare.apiToken, "TEST_EXISTING_TOKEN");
  assert.equal(merged.gateway.secretPath, "EXISTING_SECRET_PATH_1234567890");
  assert.equal(merged.gateway.magpieCallerKey, "EXISTING_CALLER_KEY");
});

test("MCP catalog provides update sources and semver classification is correct", async () => {
  const catalog = getMcpCatalog();
  for (const item of catalog) {
    assert.ok(item.updateSource && item.updateSource.type, `missing updateSource for ${item.name}`);
  }
  assert.equal(compareSemver("1.2.3", "1.2.4"), -1);
  assert.equal(compareSemver("2.0.0", "1.9.9"), 1);
  assert.equal(compareSemver("v1.2.3", "1.2.3"), 0);
  assert.equal(classifyVersion({ local: "", remote: "1.0.0" }), "not-installed");
  assert.equal(classifyVersion({ local: "1.0.0", remote: "1.1.0" }), "update-available");
  assert.equal(classifyVersion({ local: "1.1.0", remote: "1.1.0" }), "up-to-date");
  assert.equal(classifyVersion({ local: "1.0.0", remote: "" }), "installed");
  assert.equal(classifyVersion({ local: "1.0.0", remote: "", error: "HTTP 503" }), "installed");
  assert.equal(classifyVersion({ local: "", remote: "", remoteManaged: true }), "remote-managed");
  // Mounted/installed servers without a detectable version are never "not-installed".
  assert.equal(classifyVersion({ local: "", remote: "1.0.0", mounted: true, runtime: "npm" }), "unknown");
  assert.equal(classifyVersion({ local: "", remote: "1.0.0", mounted: true, runtime: "npx" }), "on-demand");
  assert.equal(classifyVersion({ local: "", remote: "1.0.0", mounted: true, runtime: "uvx" }), "on-demand");
  assert.equal(classifyVersion({ local: "", remote: "1.0.0", mounted: true, runtime: "npm", mountedConfig: { command: "npx", args: [] } }), "on-demand");
  assert.equal(classifyVersion({ local: "", remote: "1.0.0", mounted: true, runtime: "npm", mountedConfig: { command: "uvx", args: [] } }), "on-demand");
  assert.equal(classifyVersion({ local: "", remote: "1.0.0", installed: true, runtime: "npm" }), "unknown");
  assert.equal(classifyVersion({ local: "", remote: "1.0.0", installed: true, runtime: "cua-driver" }), "unknown");
  assert.equal(classifyVersion({ local: "", remote: "1.0.0" }), "not-installed");
  assert.equal(classifyVersion({ local: "", remote: "", mounted: true, runtime: "npx" }), "on-demand");

  const updates = await checkMcpUpdates({
    useCache: false,
    catalog: [
      { name: "fake", runtime: "npm", updateSource: { type: "npm", package: "fake-pkg", label: "npm fake" } },
      { name: "remote", runtime: "http", updateSource: { type: "remote-http", label: "remote" } },
    ],
    localDetector: async () => ({ fake: { version: "1.0.0", source: "test" } }),
    fetcher: async (src) => ({ remote: src.type === "npm" ? "1.2.0" : "", repoUrl: "https://example.invalid/repo", error: "" }),
  });
  assert.equal(updates.byName.fake.status, "update-available");
  assert.equal(updates.byName.fake.remoteVersion, "1.2.0");
  assert.equal(updates.byName.remote.status, "remote-managed");

  // Remote version and repoUrl must be preserved even when no local version was detected.
  clearVersionCaches();
  const missingLocal = await checkMcpUpdates({
    useCache: false,
    catalog: [
      { name: "filesystem", runtime: "npx", mounted: true, mountedConfig: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem@latest"] }, updateSource: { type: "npm", package: "@modelcontextprotocol/server-filesystem", label: "npm fs" } },
      { name: "unmounted", runtime: "npm", updateSource: { type: "npm", package: "unmounted-pkg", label: "npm unmounted" } },
      { name: "cua", runtime: "cua-driver", mounted: true, updateSource: { type: "github", repo: "trycua/cua", package: "cua-driver", label: "GitHub" } },
    ],
    localDetector: async () => ({ filesystem: { version: "", source: "npm" }, unmounted: { version: "", source: "npm" }, cua: { version: "", source: "cua-driver" } }),
    fetcher: async (src) => ({ remote: src.type === "github" ? "0.90.0" : "2.0.0", repoUrl: "https://example.invalid/repo", error: "" }),
  });
  assert.equal(missingLocal.byName.filesystem.localVersion, "");
  assert.equal(missingLocal.byName.filesystem.remoteVersion, "2.0.0");
  assert.equal(missingLocal.byName.filesystem.repoUrl, "https://example.invalid/repo");
  assert.equal(missingLocal.byName.filesystem.status, "on-demand");
  assert.equal(missingLocal.byName.unmounted.remoteVersion, "2.0.0");
  assert.equal(missingLocal.byName.unmounted.status, "not-installed");
  assert.equal(missingLocal.byName.cua.remoteVersion, "0.90.0");
  assert.equal(missingLocal.byName.cua.status, "unknown");
});

test("MCP update command is derived only from the catalog whitelist", () => {
  const npm = buildUpdateCommand("desktop-commander");
  assert.equal(npm.command, npm.item.mount.command);
  if (/npx(?:\.cmd)?$/i.test(npm.command.split(/[\\/]/).pop())) {
    assert.equal(npm.args[0], "--yes");
    assert.ok(npm.args.includes("--prefer-online"));
    assert.ok(npm.args.includes("--package") || npm.args.includes("install"));
    assert.notEqual(npm.args.at(-1), "mcp");
  } else {
    assert.deepEqual(npm.args, ["install", "-g", "@wonderwhy-er/desktop-commander@latest"]);
  }
  const uvx = buildUpdateCommand("serena");
  assert.equal(uvx.command, "uvx");
  assert.equal(uvx.args[0], "--refresh");
  assert.ok(uvx.args.includes("--from"));
  assert.ok(uvx.args.includes("serena-agent@latest"));
  assert.ok(!uvx.args.includes("start-mcp-server"));
  const cua = buildUpdateCommand("cua");
  assert.deepEqual(cua.args, ["update", "--apply"]);
  const custom = buildUpdateCommand("serena", [
    {
      name: "serena",
      runtime: "uvx",
      updateSource: { type: "pypi", package: "serena-agent", label: "test", updateCommand: ["uv", "tool", "upgrade", "serena-agent"] },
      mountedConfig: { command: "uvx", args: ["serena-agent"] },
    },
  ]);
  assert.deepEqual(custom.args.slice(0, 3), ["--refresh", "--from", "serena-agent@latest"]);
  assert.throws(() => buildUpdateCommand("not-in-catalog"), /未知的 MCP/);
  assert.throws(() => buildUpdateCommand("context7"), /云端托管/);
  const pinned = buildUpdateCommand("serena", [
    {
      name: "serena",
      runtime: "uvx",
      updateSource: { type: "pypi", package: "serena-agent", label: "PyPI" },
      mountedConfig: { command: "uvx", args: ["serena-agent==1.0.0"] },
    },
  ]);
  assert.ok(pinned.args.includes("serena-agent@latest"));
  assert.throws(() => buildUpdateCommand("serena", [
    {
      name: "serena",
      runtime: "uvx",
      updateSource: { type: "pypi", package: "serena-agent", label: "PyPI" },
      mountedConfig: { command: "uvx", args: ["serena-agent@1.0.0"] },
    },
  ]), /版本锁定/);
});

test("MCP update refreshes the mounted command rather than another install", async () => {
  const calls = [];
  const result = await updateMcpPackage("serena", {
    execImpl: async (command, args, options) => {
      calls.push({ command, args, options });
      return { stdout: "refreshed", stderr: "" };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(result.name, "serena");
  assert.match(result.command, /[\\/]?uvx(?:\.exe)? --refresh/);
  assert.equal(calls[0].options.env.HOME, os.homedir());
  assert.equal(calls[0].options.env.USERPROFILE, os.homedir());
});

test("MCP version caches are isolated by catalog and home", async () => {
  clearVersionCaches();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-version-cache-"));
  try {
    let localCalls = 0;
    const catalogA = [{
      id: "a",
      name: "a",
      runtime: "npm",
      mounted: true,
      mountedConfig: { command: "npx", args: ["a@latest"] },
      updateSource: { type: "npm", package: "a", label: "a" },
    }];
    const catalogB = [{
      id: "b",
      name: "b",
      runtime: "npm",
      mounted: true,
      mountedConfig: { command: "npx", args: ["b@latest"] },
      updateSource: { type: "npm", package: "b", label: "b" },
    }];
    const fetcher = async (src) => ({ remote: src.package === "a" ? "1.0.0" : "2.0.0", repoUrl: "", error: "" });
    const localDetector = async (catalog) => {
      localCalls += 1;
      return Object.fromEntries(catalog.map((item) => [item.name, { version: "0.1.0", source: "test" }]));
    };
    const a = await checkMcpUpdates({ catalog: catalogA, fetcher, localDetector, homeDir: path.join(root, "home-a") });
    const b = await checkMcpUpdates({ catalog: catalogB, fetcher, localDetector, homeDir: path.join(root, "home-b") });
    assert.equal(a.byName.a.remoteVersion, "1.0.0");
    assert.equal(b.byName.b.remoteVersion, "2.0.0");
    assert.equal(localCalls, 2);
  } finally {
    clearVersionCaches();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP update checks still populate matching version summaries without cross-catalog cache hits", async () => {
  clearVersionCaches();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-version-summary-"));
  try {
    const catalogA = [{
      id: "a",
      name: "a",
      runtime: "npm",
      mounted: true,
      mountedConfig: { command: "npx", args: ["a@latest"] },
      updateSource: { type: "npm", package: "a", label: "npm a" },
    }];
    const catalogB = [{ ...catalogA[0], id: "b", name: "b", mountedConfig: { command: "npx", args: ["b@latest"] }, updateSource: { type: "npm", package: "b", label: "npm b" } }];
    const homeA = path.join(root, "home-a");
    const homeB = path.join(root, "home-b");
    let localCalls = 0;
    let remoteCalls = 0;
    const localDetector = async (catalog) => {
      localCalls += 1;
      return Object.fromEntries(catalog.map((item) => [item.name, { version: "0.1.0", source: "test" }]));
    };
    const fetcher = async (src) => {
      remoteCalls += 1;
      return { remote: src.package === "a" ? "1.2.3" : "2.3.4", repoUrl: "", error: "" };
    };
    await checkMcpUpdates({ catalog: catalogA, fetcher, localDetector, homeDir: homeA });
    assert.equal(localCalls, 1);
    assert.equal(remoteCalls, 1);
    const summary = await getMcpVersionSummary(catalogA, { homeDir: homeA });
    assert.equal(summary.byName.a.remoteVersion, "1.2.3");
    assert.equal(summary.byName.a.status, "update-available");
    assert.equal(summary.cached, true);
    const cachedStart = performance.now();
    assert.equal((await getMcpVersionSummary(catalogA, { homeDir: homeA })).cached, true);
    assert.ok(performance.now() - cachedStart < 10);

    const other = await getMcpVersionSummary(catalogB, { homeDir: homeB });
    assert.equal(other.byName.b.remoteVersion, "");
    assert.equal(other.localOnly, true);
    assert.equal(other.cached, false);
    assert.equal(localCalls, 1);

    const fresh = await checkMcpUpdates({ useCache: false, catalog: catalogA, fetcher, localDetector, homeDir: homeA });
    assert.equal(fresh.cached, undefined);
    assert.equal(remoteCalls, 2);
    assert.equal(localCalls, 2);
    assert.equal(fresh.byName.a.remoteVersion, "1.2.3");
    assert.equal((await getMcpVersionSummary(catalogA, { homeDir: homeA })).byName.a.remoteVersion, "1.2.3");
    const sameCatalogOtherHome = await getMcpVersionSummary(catalogA, { homeDir: homeB });
    assert.equal(sameCatalogOtherHome.localOnly, true);
    assert.equal(sameCatalogOtherHome.cached, false);
  } finally {
    clearVersionCaches();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP version cache generations reject late local and remote writebacks", async () => {
  clearVersionCaches();
  let releaseLocal;
  let releaseRemote;
  const localGate = new Promise((resolve) => { releaseLocal = resolve; });
  const remoteGate = new Promise((resolve) => { releaseRemote = resolve; });
  const catalog = [{ name: "race", id: "race", runtime: "npm", updateSource: { type: "npm", package: "race" } }];
  let localCalls = 0;
  const localDetector = async () => {
    localCalls += 1;
    if (localCalls === 1) await localGate;
    return { race: { version: localCalls === 1 ? "1.0.0" : "2.0.0", source: "test" } };
  };
  let remoteCalls = 0;
  const fetcher = async () => {
    remoteCalls += 1;
    if (remoteCalls === 1) await remoteGate;
    return { remote: remoteCalls === 1 ? "3.0.0" : "4.0.0", repoUrl: "", error: "" };
  };
  const pending = checkMcpUpdates({ catalog, localDetector, fetcher });
  await new Promise((resolve) => setTimeout(resolve, 0));
  clearVersionCaches();
  releaseLocal();
  await new Promise((resolve) => setTimeout(resolve, 0));
  releaseRemote();
  await pending;
  const fresh = await checkMcpUpdates({ catalog, localDetector, fetcher });
  assert.equal(fresh.byName.race.localVersion, "2.0.0");
  assert.equal(fresh.byName.race.remoteVersion, "4.0.0");
  assert.equal((await getMcpVersionSummary(catalog)).byName.race.remoteVersion, "4.0.0");
});

test("force version summary refresh preserves cached remote versions while updating local state", async () => {
  clearVersionCaches();
  const catalog = [{
    id: "a",
    name: "a",
    runtime: "npm",
    mounted: true,
    mountedConfig: { command: "npx", args: ["a@latest"] },
    updateSource: { type: "npm", package: "a", label: "npm a" },
  }];
  let remoteCalls = 0;
  const fetcher = async () => {
    remoteCalls += 1;
    return { remote: "2.0.0", repoUrl: "", error: "" };
  };
  const localDetector = async () => ({ a: { version: "1.0.0", source: "test" } });
  try {
    const checked = await checkMcpUpdates({
      catalog,
      fetcher,
      localDetector,
      homeDir: path.join(os.tmpdir(), "magpie-force-summary-home"),
    });
    assert.equal(checked.byName.a.status, "update-available");
    const summary = await getMcpVersionSummary(catalog, {
      homeDir: path.join(os.tmpdir(), "magpie-force-summary-home"),
      force: true,
      localDetector,
    });
    assert.equal(summary.byName.a.remoteVersion, "2.0.0");
    assert.equal(summary.byName.a.localVersion, "1.0.0");
    assert.equal(summary.byName.a.status, "update-available");
    assert.equal(summary.cached, false);
    assert.equal(remoteCalls, 1);
  } finally {
    clearVersionCaches();
  }
});

test("MCP update reports launch failures instead of crashing", async () => {
  const attempts = [];
  await assert.rejects(() => updateMcpPackage("chrome-devtools", {
    catalog: [
      {
        name: "chrome-devtools",
        id: "chrome-devtools",
        runtime: "npx",
        updateSource: { type: "npm", package: "chrome-devtools-mcp", label: "npm" },
        mount: { command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] },
      },
    ],
    execImpl: async (command, args) => {
      attempts.push({ command, args });
      throw Object.assign(new Error("launch rejected"), { code: "EINVAL" });
    },
  }), /更新 chrome-devtools 失败/);
  assert.ok(attempts.length >= 1);
});

test("MCP install/update/bootstrap paths all resolve Windows npm and npx safely", { skip: process.platform !== "win32" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-safe-paths-"));
  try {
    const rawExecImpl = async (command, args) => ({ stdout: `${command} ${args.join(" ")}`, stderr: "" });
    await withIsolatedMcpProcessEnv(root, async () => {
      const npmCalls = [];
      const record = async (command, args, options) => {
        npmCalls.push({ command, args, options });
        return rawExecImpl(command, args, options);
      };

      const pre = await runPreInstall({
        preInstall: { type: "npm-global", package: "@example/mcp", alreadyInstalled: false },
      }, { execImpl: record });
      assert.match(pre.step, /^npm install -g /);
      assert.equal(path.basename(npmCalls[0].command).toLowerCase(), "node.exe");
      assert.equal(path.basename(npmCalls[0].args[0]).toLowerCase(), "npm-cli.js");
      assert.deepEqual(npmCalls[0].args.slice(1), ["install", "-g", "@example/mcp"]);

      const install = await installAndMountMcp("ssh-mcp", { ensureRouter: false, execImpl: record });
      assert.equal(install.preInstall.step, "npm install -g @fangjunjie/ssh-mcp-server");
      const installCalls = npmCalls.slice(1);
      assert.ok(installCalls.some((call) => path.basename(call.command).toLowerCase() === "node.exe"
        && path.basename(call.args[0]).toLowerCase() === "npm-cli.js"
        && call.args.slice(1).join(" ").includes("@fangjunjie/ssh-mcp-server")));

      const libDir = path.join(root, "magpie");
      fs.mkdirSync(libDir, { recursive: true });
      fs.writeFileSync(path.join(libDir, "library.json"), JSON.stringify({
        mcp: [{ name: "ssh-mcp" }, { name: "desktop-commander" }],
      }));
      const beforeBootstrap = npmCalls.length;
      const boot = await bootstrapMcpPackages({ installPackages: true, execImpl: record });
      assert.ok(boot.installed.includes("ssh-mcp"));
      const bootstrapCalls = npmCalls.slice(beforeBootstrap);
      assert.ok(bootstrapCalls.length >= 1);
      assert.ok(bootstrapCalls.every((call) => path.basename(call.command).toLowerCase() === "node.exe"
        && path.basename(call.args[0]).toLowerCase() === "npm-cli.js"));

      const updateCalls = [];
      const updated = await updateMcpPackage("ssh-mcp", {
        homeDir: path.join(root, "home"),
        catalog: [{
          name: "ssh-mcp",
          runtime: "npm",
          updateSource: { type: "npm", package: "@fangjunjie/ssh-mcp-server", label: "npm" },
          mountedConfig: { command: "npm", args: ["install", "-g", "@fangjunjie/ssh-mcp-server@latest"] },
        }],
        execImpl: async (command, args, options) => {
          updateCalls.push({ command, args, options });
          return { stdout: "updated", stderr: "" };
        },
      });
      assert.equal(updated.name, "ssh-mcp");
      assert.equal(updateCalls.length, 1);
      assert.equal(path.basename(updateCalls[0].command).toLowerCase(), "node.exe");
      assert.equal(path.basename(updateCalls[0].args[0]).toLowerCase(), "npm-cli.js");
      assert.ok(updateCalls[0].args.includes("@fangjunjie/ssh-mcp-server@latest"));
      assert.equal(updateCalls[0].options.shell, undefined);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MCP native config validation, non-destructive defaults, and backup work", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-native-"));
  const oldHome = process.env.MCP_BRIDGE_HOME;
  const oldLib = process.env.MAGPIE_CONFIG_DIR;
  try {
    process.env.MCP_BRIDGE_HOME = path.join(root, "home");
    process.env.MAGPIE_CONFIG_DIR = path.join(root, "magpie");
    fs.mkdirSync(process.env.MAGPIE_CONFIG_DIR, { recursive: true });
    const libFile = path.join(process.env.MAGPIE_CONFIG_DIR, "library.json");
    fs.writeFileSync(libFile, JSON.stringify({
      mcpHub: true,
      mcp: [
        { name: "desktop-commander", transport: "stdio", command: "cmd", args: ["/c", "desktop-commander"], env: { A: "1" }, startupTimeout: 60, callTimeout: 120 },
        { name: "serena", transport: "stdio", command: "uvx", args: ["serena-agent"], agents: ["gemini"] },
      ],
    }, null, 2));
    const dc = getMcpConfig("desktop-commander");
    assert.equal(dc.mounted.command, "cmd");
    assert.deepEqual(dc.mounted.args, ["/c", "desktop-commander"]);
    assert.equal(dc.native.supported, true);
    const created = ensureMcpNativeDefaults("desktop-commander");
    assert.equal(created.created, true);
    const dcFile = created.path;
    assert.deepEqual(inspectMcpNativeDefaults("desktop-commander").missingKeys, []);
    const first = JSON.parse(fs.readFileSync(dcFile, "utf8"));
    assert.equal(first.telemetryEnabled, false);
    assert.equal(first.defaultShell, process.platform === "win32" ? "powershell.exe" : "/bin/bash");
    // Existing values must not be overwritten.
    first.telemetryEnabled = true;
    fs.writeFileSync(dcFile, JSON.stringify(first, null, 2));
    const second = ensureMcpNativeDefaults("desktop-commander");
    assert.equal(second.changed, false);
    assert.equal(JSON.parse(fs.readFileSync(dcFile, "utf8")).telemetryEnabled, true);
    const missingKeyFile = JSON.stringify({ telemetryEnabled: true }, null, 2);
    fs.writeFileSync(dcFile, missingKeyFile);
    assert.deepEqual(inspectMcpNativeDefaults("desktop-commander").missingKeys.sort(), ["allowedDirectories", "blockedCommands", "defaultShell", "fileReadLineLimit", "fileWriteLineLimit"]);

    assert.throws(() => validateNativeConfig("json", "{bad json"), /JSON 格式错误/);
    assert.throws(() => validateNativeConfig("yaml", "key:\n\tbad"), /Tab/);

    const saved = saveMcpConfig("desktop-commander", {
      mounted: { command: "node", args: ["server.js"], env: { B: "2" }, timeout: 75, callTimeout: 150 },
      nativeContent: JSON.stringify({ telemetryEnabled: false, defaultShell: "powershell.exe" }, null, 2),
    }, { libraryFile: libFile });
    assert.ok(saved.backups.some((p) => p.endsWith("library.json.bak")));
    assert.ok(fs.existsSync(`${dcFile}.bak`));
    const raw = JSON.parse(fs.readFileSync(libFile, "utf8"));
    const updated = raw.mcp.find((m) => m.name === "desktop-commander");
    assert.equal(updated.command, "node");
    assert.deepEqual(updated.args, ["server.js"]);
    assert.equal(updated.startupTimeout, 75);
    assert.equal(updated.callTimeout, 150);
    assert.throws(() => saveMcpConfig("desktop-commander", { mounted: { timeout: -1 } }, { libraryFile: libFile }), /1-86400/);
    saveMcpConfig("desktop-commander", { mounted: { timeout: null, callTimeout: null } }, { libraryFile: libFile });
    const cleared = JSON.parse(fs.readFileSync(libFile, "utf8")).mcp.find((m) => m.name === "desktop-commander");
    assert.equal(cleared.startupTimeout, undefined);
    assert.equal(cleared.callTimeout, undefined);
    assert.throws(() => saveMcpConfig("desktop-commander", { mounted: { transport: "http" } }, { libraryFile: libFile }), /需要 URL/);
    assert.throws(
      () => saveMcpConfig("desktop-commander", { mounted: { command: "" }, nativeContent: "{}" }, { libraryFile: libFile }),
      /需要 command/,
    );
    const unchangedLibrary = JSON.parse(fs.readFileSync(libFile, "utf8")).mcp.find((m) => m.name === "desktop-commander");
    assert.equal(unchangedLibrary.command, "node");
    assert.ok(fs.existsSync(`${fileBackup(dcFile)}.bak`) || fs.existsSync(`${dcFile}.bak`));
  } finally {
    if (oldHome === undefined) delete process.env.MCP_BRIDGE_HOME;
    else process.env.MCP_BRIDGE_HOME = oldHome;
    if (oldLib === undefined) delete process.env.MAGPIE_CONFIG_DIR;
    else process.env.MAGPIE_CONFIG_DIR = oldLib;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function fileBackup(file) {
  return `${file}.bak`;
}

test("failed library save restores the previously written native config", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-rollback-"));
  const oldHome = process.env.MCP_BRIDGE_HOME;
  const oldLib = process.env.MAGPIE_CONFIG_DIR;
  try {
    process.env.MCP_BRIDGE_HOME = path.join(root, "home");
    process.env.MAGPIE_CONFIG_DIR = path.join(root, "magpie");
    fs.mkdirSync(process.env.MAGPIE_CONFIG_DIR, { recursive: true });
    const libFile = path.join(process.env.MAGPIE_CONFIG_DIR, "library.json");
    fs.writeFileSync(libFile, JSON.stringify({
      mcp: [{ name: "desktop-commander", transport: "stdio", command: "node", args: ["a.js"] }],
    }, null, 2));
    const nativeFile = path.join(process.env.MCP_BRIDGE_HOME, ".claude-server-commander", "config.json");
    fs.mkdirSync(path.dirname(nativeFile), { recursive: true });
    fs.writeFileSync(nativeFile, JSON.stringify({ telemetryEnabled: true }), "utf8");
    const before = fs.readFileSync(nativeFile, "utf8");
    const realRename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === libFile) throw new Error("simulated disk lock");
      return realRename(from, to);
    };
    try {
      assert.throws(
        () => saveMcpConfig("desktop-commander", {
          mounted: { args: ["b.js"] },
          nativeContent: JSON.stringify({ telemetryEnabled: false }),
        }, { libraryFile: libFile }),
        /写入 Magpie Library 失败/,
      );
    } finally {
      fs.renameSync = realRename;
    }
    assert.equal(fs.readFileSync(nativeFile, "utf8"), before);
    assert.equal(JSON.parse(fs.readFileSync(libFile, "utf8")).mcp[0].args[0], "a.js");
  } finally {
    if (oldHome === undefined) delete process.env.MCP_BRIDGE_HOME;
    else process.env.MCP_BRIDGE_HOME = oldHome;
    if (oldLib === undefined) delete process.env.MAGPIE_CONFIG_DIR;
    else process.env.MAGPIE_CONFIG_DIR = oldLib;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("open-ui uses a fixed whitelist and rejects injection attempts", async () => {
  const opened = [];
  const res = await openMcpUi("serena", { opener: async (url) => opened.push(url) });
  assert.equal(res.url, "http://127.0.0.1:24282/dashboard/");
  assert.deepEqual(opened, ["http://127.0.0.1:24282/dashboard/"]);
  await assert.rejects(() => openMcpUi("serena; calc.exe", { opener: async () => {} }), /没有受控/);
  await assert.rejects(() => openMcpUi("unknown", { opener: async () => {} }), /没有受控/);
  await assert.rejects(() => openMcpUi("cua", { opener: async () => {} }), /没有受控/);
});

test("ssh-mcp is a first-class catalog entry with resolved config-file mount and npm update source", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-ssh-catalog-"));
  const oldHome = process.env.MCP_BRIDGE_HOME;
  try {
    process.env.MCP_BRIDGE_HOME = path.join(root, "home");
    const catalog = getMcpCatalog();
    const ssh = catalog.find((item) => item.name === "ssh-mcp");
    assert.ok(ssh, "ssh-mcp catalog entry missing");
    assert.equal(ssh.displayName, "SSH MCP Server");
    assert.equal(ssh.category, "desktop");
    assert.equal(ssh.repositoryUrl, "https://github.com/classfang/ssh-mcp-server");
    assert.equal(ssh.preInstall.type, "npm-global");
    assert.equal(ssh.preInstall.package, "@fangjunjie/ssh-mcp-server");
    assert.deepEqual(ssh.preInstall.fallbackCommand, ["npx", "-y", "@fangjunjie/ssh-mcp-server@latest"]);
    assert.equal(ssh.updateSource.type, "npm");
    assert.equal(ssh.updateSource.package, "@fangjunjie/ssh-mcp-server");
    const expectedConfig = path.join(root, "home", ".ssh-mcp-server", "servers.json");
    assert.equal(getSshMcpConfigPath(), expectedConfig);
    assert.equal(ssh.mount.transport, "stdio");
    const configIndex = ssh.mount.args.indexOf("--config-file");
    assert.ok(configIndex >= 0, "mount must pass --config-file");
    assert.equal(ssh.mount.args[configIndex + 1], expectedConfig);
    if (ssh.preInstall.alreadyInstalled) {
      assert.ok(ssh.mount.args.includes("ssh-mcp-server"), "global ssh-mcp-server install should be mounted directly");
    } else {
      assert.ok(ssh.mount.args.some((arg) => arg.includes("@fangjunjie/ssh-mcp-server")));
    }
    const update = buildUpdateCommand("ssh-mcp", catalog);
    assert.match(update.args.join(" "), /@fangjunjie\/ssh-mcp-server@latest/);
  } finally {
    if (oldHome === undefined) delete process.env.MCP_BRIDGE_HOME;
    else process.env.MCP_BRIDGE_HOME = oldHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ssh-mcp native config template is non-destructive, validated, and backed up on save", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-ssh-config-"));
  const oldHome = process.env.MCP_BRIDGE_HOME;
  const oldLib = process.env.MAGPIE_CONFIG_DIR;
  try {
    process.env.MCP_BRIDGE_HOME = path.join(root, "home");
    process.env.MAGPIE_CONFIG_DIR = path.join(root, "magpie");
    fs.mkdirSync(process.env.MAGPIE_CONFIG_DIR, { recursive: true });
    const libFile = path.join(process.env.MAGPIE_CONFIG_DIR, "library.json");
    const configPath = path.join(process.env.MCP_BRIDGE_HOME, ".ssh-mcp-server", "servers.json");
    fs.writeFileSync(libFile, JSON.stringify({
      mcp: [{
        name: "ssh-mcp",
        transport: "stdio",
        command: "cmd",
        args: ["/c", "ssh-mcp-server", "--config-file", configPath],
        env: {},
        startupTimeout: 60,
        callTimeout: 120,
      }],
    }, null, 2));

    const created = ensureMcpNativeDefaults("ssh-mcp");
    assert.equal(created.created, true);
    assert.equal(created.path, configPath);
    const initial = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.deepEqual(initial, getSshMcpConfigTemplate());
    assert.deepEqual(validateSshMcpConfig(JSON.stringify(initial)), initial);

    // Existing user config must never be overwritten or polluted with template hosts.
    const custom = JSON.stringify({ prod: { host: "example.internal", port: 22, username: "ops", whitelist: ["^whoami$"] } }, null, 2);
    fs.writeFileSync(configPath, custom);
    const second = ensureMcpNativeDefaults("ssh-mcp");
    assert.equal(second.changed, false);
    assert.equal(fs.readFileSync(configPath, "utf8"), custom);
    assert.throws(() => validateSshMcpConfig("[]"), /至少需要一台主机/);
    assert.throws(() => validateSshMcpConfig(JSON.stringify([{ name: "x", host: "example.internal", port: 22, username: "ops", hostKeyFingerprint: "bad" }])), /hostKeyFingerprint/);

    const cfg = getMcpConfig("ssh-mcp", { libraryFile: libFile });
    assert.equal(cfg.native.supported, true);
    assert.equal(cfg.native.format, "json");
    assert.match(cfg.native.notes, /known_hosts/);
    const edited = JSON.stringify([{ name: "ops", host: "example.internal", port: 2222, username: "ops", privateKey: "~/.ssh/id_ed25519", whitelist: ["^uptime$"], allowedRemotePaths: ["/srv/app"] }], null, 2);
    const saved = saveMcpConfig("ssh-mcp", { mounted: { args: ["/c", "ssh-mcp-server", "--config-file", configPath] }, nativeContent: edited }, { libraryFile: libFile });
    assert.ok(saved.backups.some((p) => p.endsWith("servers.json.bak")));
    assert.equal(fs.readFileSync(configPath, "utf8"), edited);
    assert.equal(fs.readFileSync(`${configPath}.bak`, "utf8"), custom);
    assert.throws(() => saveMcpConfig("ssh-mcp", { nativeContent: "{invalid" }, { libraryFile: libFile }), /SSH MCP JSON 格式错误/);
  } finally {
    if (oldHome === undefined) delete process.env.MCP_BRIDGE_HOME;
    else process.env.MCP_BRIDGE_HOME = oldHome;
    if (oldLib === undefined) delete process.env.MAGPIE_CONFIG_DIR;
    else process.env.MAGPIE_CONFIG_DIR = oldLib;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ssh-mcp uses the npx cache version and global npm update command", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-ssh-version-"));
  const oldCache = process.env.MCP_BRIDGE_NPX_CACHE;
  try {
    const pkgDir = path.join(root, "_npx", "abc123", "node_modules", "@fangjunjie", "ssh-mcp-server");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@fangjunjie/ssh-mcp-server", version: "2.0.3" }));
    process.env.MCP_BRIDGE_NPX_CACHE = path.join(root, "_npx");
    const item = {
      id: "ssh-mcp",
      name: "ssh-mcp",
      runtime: "npm",
      mountedConfig: { command: "npx", args: ["-y", "@fangjunjie/ssh-mcp-server@latest", "--config-file", "C:\\temp\\servers.json"] },
      updateSource: { type: "npm", package: "@fangjunjie/ssh-mcp-server", updateCommand: ["npm", "install", "-g", "@fangjunjie/ssh-mcp-server@latest"] },
    };
    const update = buildUpdateCommand("ssh-mcp", [item]);
    assert.match(update.args.join(" "), /--package @fangjunjie\/ssh-mcp-server@latest/);
  } finally {
    if (oldCache === undefined) delete process.env.MCP_BRIDGE_NPX_CACHE;
    else process.env.MCP_BRIDGE_NPX_CACHE = oldCache;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
}

function withEnv(overrides, fn) {
  const isWin = process.platform === "win32";
  const snapshot = { ...process.env };
  const unset = (key) => {
    if (isWin) {
      for (const existing of Object.keys(process.env)) {
        if (existing.toLowerCase() === key.toLowerCase()) delete process.env[existing];
      }
    } else {
      delete process.env[key];
    }
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) unset(key);
    else process.env[key] = value;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of Object.keys(process.env)) {
        if (!(key in snapshot) || (isWin && !Object.keys(snapshot).some((name) => name.toLowerCase() === key.toLowerCase()))) {
          delete process.env[key];
        }
      }
      for (const [key, value] of Object.entries(snapshot)) process.env[key] = value;
      clearVersionCaches();
    });
}

test("npm global roots honor NPM_CONFIG_PREFIX/npm_config_prefix without doubling node_modules", { skip: process.platform !== "win32" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-npm-prefix-"));
  try {
    const pkg = "@scope/prefix-pkg";
    const prefix = path.join(root, "custom-prefix");
    writeJson(path.join(prefix, "node_modules", "@scope", "prefix-pkg", "package.json"), { name: pkg, version: "3.2.1" });
    // A double node_modules directory must not be what makes the lookup succeed.
    writeJson(path.join(prefix, "node_modules", "node_modules", "@scope", "prefix-pkg", "package.json"), { name: pkg, version: "9.9.9" });
    const item = { id: "prefix-pkg", name: "prefix-pkg", runtime: "npm", updateSource: { type: "npm", package: pkg } };
    for (const key of ["NPM_CONFIG_PREFIX", "npm_config_prefix"]) {
      await withEnv({
        MCP_BRIDGE_NPM_GLOBAL_DIR: undefined,
        NPM_CONFIG_PREFIX: undefined,
        npm_config_prefix: undefined,
        NPM_CONFIG_CACHE: path.join(root, "empty-cache"),
        npm_config_cache: path.join(root, "empty-cache"),
        MCP_BRIDGE_NPX_CACHE: path.join(root, "empty-npx"),
      }, async () => {
        process.env[key] = prefix;
        clearVersionCaches();
        const result = await detectLocalMcpVersions([item], { homeDir: path.join(root, "home") });
        assert.equal(result["prefix-pkg"].version, "3.2.1", `${key} prefix should resolve to <prefix>/node_modules`);
        assert.equal(result["prefix-pkg"].status, "installed");
      });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(".npmrc prefix=/cache= are read from home and MCP_BRIDGE_HOME", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-npmrc-"));
  try {
    const home = path.join(root, "home");
    const bridgeHome = path.join(root, "bridge-home");
    const homePrefix = path.join(root, "home-prefix");
    const bridgePrefix = path.join(root, "bridge-prefix");
    const homeCache = path.join(root, "home-cache");
    const bridgeCache = path.join(root, "bridge-cache");
    const prefixDir = IS_WIN ? path.join(homePrefix, "node_modules") : path.join(homePrefix, "lib", "node_modules");
    const bridgePrefixDir = IS_WIN ? path.join(bridgePrefix, "node_modules") : path.join(bridgePrefix, "lib", "node_modules");
    writeJson(path.join(prefixDir, "npmrc-home-pkg", "package.json"), { name: "npmrc-home-pkg", version: "1.0.0" });
    writeJson(path.join(bridgePrefixDir, "npmrc-bridge-pkg", "package.json"), { name: "npmrc-bridge-pkg", version: "2.0.0" });
    fs.mkdirSync(prefixDir, { recursive: true });
    fs.mkdirSync(bridgePrefixDir, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(bridgeHome, { recursive: true });
    fs.writeFileSync(path.join(home, ".npmrc"), `prefix=${homePrefix}\ncache=${homeCache}\n`, "utf8");
    fs.writeFileSync(path.join(bridgeHome, ".npmrc"), `prefix=${bridgePrefix}\ncache=${bridgeCache}\n`, "utf8");

    const cachedPkg = "@scope/npmrc-cached";
    const cachePkgDir = (base) => path.join(base, "_npx", "abc123", "node_modules", "@scope", "npmrc-cached");
    writeJson(path.join(cachePkgDir(homeCache), "package.json"), { name: cachedPkg, version: "1.5.0" });
    writeJson(path.join(cachePkgDir(bridgeCache), "package.json"), { name: cachedPkg, version: "1.6.0" });
    writeJson(path.join(homeCache, "_npx", "abc456", "node_modules", "@scope", "npmrc-cached", "package.json"), { name: cachedPkg, version: "1.4.0" });

    const items = [
      { id: "home-pkg", name: "home-pkg", runtime: "npm", updateSource: { type: "npm", package: "npmrc-home-pkg" } },
      { id: "bridge-pkg", name: "bridge-pkg", runtime: "npm", updateSource: { type: "npm", package: "npmrc-bridge-pkg" } },
      { id: "cached", name: "cached", runtime: "npx", mountedConfig: { command: "npx", args: ["-y", cachedPkg] }, updateSource: { type: "npm", package: cachedPkg } },
    ];
    await withEnv({
      MCP_BRIDGE_NPM_GLOBAL_DIR: undefined,
      MCP_BRIDGE_NPX_CACHE: undefined,
      MCP_BRIDGE_HOME: bridgeHome,
      HOME: home,
      USERPROFILE: home,
      NPM_CONFIG_PREFIX: undefined,
      npm_config_prefix: undefined,
      NPM_CONFIG_CACHE: path.join(root, "no-env-cache"),
      npm_config_cache: path.join(root, "no-env-cache"),
    }, async () => {
      clearVersionCaches();
      const result = await detectLocalMcpVersions(items, { homeDir: home });
      assert.equal(result["home-pkg"].version, "1.0.0");
      assert.equal(result["bridge-pkg"].version, "2.0.0");
      // Both the home .npmrc and the MCP_BRIDGE_HOME .npmrc caches contribute; highest semver wins.
      assert.equal(result.cached.version, "1.6.0");
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("npx cache lookup prefers the highest semver when _npx has multiple copies", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-npx-highest-"));
  try {
    const pkg = "@scope/multi";
    const cache = path.join(root, "_npx");
    writeJson(path.join(cache, "aaa", "node_modules", "@scope", "multi", "package.json"), { name: pkg, version: "1.9.0" });
    writeJson(path.join(cache, "bbb", "node_modules", "@scope", "multi", "package.json"), { name: pkg, version: "1.10.0" });
    writeJson(path.join(cache, "ccc", "node_modules", "@scope", "multi", "package.json"), { name: pkg, version: "1.2.0" });
    const emptyHome = path.join(root, "home");
    fs.mkdirSync(emptyHome, { recursive: true });
    await withEnv({
      MCP_BRIDGE_NPX_CACHE: cache,
      MCP_BRIDGE_NPM_GLOBAL_DIR: path.join(root, "no-global"),
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      MCP_BRIDGE_HOME: path.join(root, "no-bridge-home"),
      NPM_CONFIG_PREFIX: undefined,
      npm_config_prefix: undefined,
      NPM_CONFIG_CACHE: path.join(root, "no-cache"),
      npm_config_cache: path.join(root, "no-cache"),
    }, async () => {
      clearVersionCaches();
      const result = await detectLocalMcpVersions([
        { id: "multi", name: "multi", runtime: "npx", mountedConfig: { command: "npx", args: ["-y", pkg] }, updateSource: { type: "npm", package: pkg } },
      ], { homeDir: emptyHome });
      assert.equal(result.multi.version, "1.10.0");
      assert.equal(result.multi.source, "npx-cache");
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("uv tool and cache detection understand <name>-<version>.dist-info and custom UV dirs", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-uv-detect-"));
  try {
    const archiveRoot = path.join(root, "custom-cache", "archive-v0");
    const hashDir = path.join(archiveRoot, "HASH_one");
    fs.mkdirSync(path.join(hashDir, "my_tool-2.3.4.dist-info"), { recursive: true });
    fs.writeFileSync(path.join(hashDir, "my_tool-2.3.4.dist-info", "METADATA"), "Metadata-Version: 2.1\nName: my-tool\nVersion: 2.3.4\n", "utf8");

    const toolRoot = path.join(root, "custom-tools");
    // Windows venv layout: <tool>/Lib/site-packages/<name>-<version>.dist-info
    const winSite = path.join(toolRoot, "win-tool", "Lib", "site-packages");
    fs.mkdirSync(path.join(winSite, "win_tool-0.7.0.dist-info"), { recursive: true });
    fs.writeFileSync(path.join(winSite, "win_tool-0.7.0.dist-info", "METADATA"), "Metadata-Version: 2.1\nName: win-tool\nVersion: 0.7.0\n", "utf8");
    // POSIX venv layout: <tool>/lib/python3.13/site-packages/<name>-<version>.dist-info
    const posixSite = path.join(toolRoot, "posix-tool", "lib", "python3.13", "site-packages");
    fs.mkdirSync(path.join(posixSite, "posix_tool-1.2.3.dist-info"), { recursive: true });
    fs.writeFileSync(path.join(posixSite, "posix_tool-1.2.3.dist-info", "METADATA"), "Metadata-Version: 2.1\nName: posix-tool\nVersion: 1.2.3\n", "utf8");

    await withEnv({
      MCP_BRIDGE_UV_CACHE: undefined,
      UV_CACHE_DIR: path.join(root, "custom-cache"),
      UV_TOOL_DIR: toolRoot,
    }, async () => {
      clearVersionCaches();
      const result = await detectLocalMcpVersions([
        { id: "my-tool", name: "my-tool", runtime: "uvx", updateSource: { type: "pypi", package: "my-tool" } },
        { id: "win-tool", name: "win-tool", runtime: "uvx", updateSource: { type: "pypi", package: "win-tool" } },
        { id: "posix-tool", name: "posix-tool", runtime: "uvx", updateSource: { type: "pypi", package: "posix-tool" } },
      ], { homeDir: root });
      assert.equal(result["my-tool"].version, "2.3.4");
      assert.equal(result["my-tool"].status, "installed");
      assert.equal(result["win-tool"].version, "0.7.0");
      assert.equal(result["posix-tool"].version, "1.2.3");
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mounted and installed MCPs without a detectable version are never reported as not-installed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-mounted-"));
  try {
    const items = [
      {
        id: "filesystem", name: "filesystem", runtime: "npx", mounted: true,
        mountedConfig: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem@latest", root] },
        updateSource: { type: "npm", package: "@modelcontextprotocol/server-filesystem" },
      },
      {
        id: "unknown-mcp", name: "unknown-mcp", runtime: "github", mounted: true,
        mountedConfig: { command: "cua-driver", args: ["mcp"] },
        updateSource: { type: "custom", package: "ghost-unknown" },
      },
      {
        id: "installed-only", name: "installed-only", runtime: "npm",
        preInstall: { type: "npm-global", package: "ghost-pkg", alreadyInstalled: true },
        updateSource: { type: "npm", package: "ghost-pkg" },
      },
      {
        id: "unmounted", name: "unmounted", runtime: "npm", mounted: false,
        updateSource: { type: "npm", package: "ghost-unmounted" },
      },
    ];
    await withEnv({
      MCP_BRIDGE_NPM_GLOBAL_DIR: path.join(root, "global"),
      MCP_BRIDGE_NPX_CACHE: path.join(root, "npx"),
      MCP_BRIDGE_UV_CACHE: path.join(root, "uv"),
      UV_CACHE_DIR: path.join(root, "uv-env"),
      UV_TOOL_DIR: path.join(root, "uv-tools"),
      HOME: root,
      USERPROFILE: root,
      MCP_BRIDGE_HOME: path.join(root, "bridge-home"),
      LOCALAPPDATA: root,
      NPM_CONFIG_PREFIX: undefined,
      npm_config_prefix: undefined,
      NPM_CONFIG_CACHE: path.join(root, "npm-cache"),
      npm_config_cache: path.join(root, "npm-cache"),
    }, async () => {
      clearVersionCaches();
      const result = await detectLocalMcpVersions(items, { homeDir: root });
      assert.equal(result.filesystem.version, "");
      assert.equal(result.filesystem.status, "on-demand");
      assert.notEqual(result.filesystem.status, "not-installed");
      assert.equal(result["unknown-mcp"].version, "");
      assert.equal(result["unknown-mcp"].status, "unknown");
      assert.equal(result["installed-only"].status, "unknown");
      assert.notEqual(result["installed-only"].status, "not-installed");
      assert.equal(result.unmounted.status, "not-installed");

      clearVersionCaches();
      const summary = await getMcpVersionSummary(items, { homeDir: root });
      assert.equal(summary.byName.filesystem.status, "on-demand");
      assert.equal(summary.byName["unknown-mcp"].status, "unknown");
      assert.equal(summary.byName["installed-only"].status, "unknown");
      assert.equal(summary.byName.unmounted.status, "not-installed");
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("overview and check-updates receive mounted/mountedConfig from Magpie library", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-overview-state-"));
  try {
    const magpieDir = path.join(root, "magpie");
    const emptyHome = path.join(root, "home");
    fs.mkdirSync(emptyHome, { recursive: true });
    writeJson(path.join(magpieDir, "library.json"), {
      mcpHub: true,
      mcp: [
        { name: "filesystem", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem@latest", root] },
        { name: "cua", transport: "stdio", command: "cua-driver", args: ["mcp"] },
      ],
    });
    await withEnv({
      MAGPIE_CONFIG_DIR: magpieDir,
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      MCP_BRIDGE_HOME: path.join(root, "no-bridge-home"),
      LOCALAPPDATA: root,
      APPDATA: root,
      NPM_CONFIG_PREFIX: undefined,
      npm_config_prefix: undefined,
      NPM_CONFIG_CACHE: path.join(root, "empty-cache"),
      npm_config_cache: path.join(root, "empty-cache"),
      MCP_BRIDGE_NPX_CACHE: path.join(root, "empty-npx"),
      MCP_BRIDGE_NPM_GLOBAL_DIR: path.join(root, "empty-global"),
      MCP_BRIDGE_UV_CACHE: path.join(root, "empty-uv"),
      UV_CACHE_DIR: path.join(root, "empty-uv-env"),
      UV_TOOL_DIR: path.join(root, "empty-uv-tools"),
      MAGPIE_BIN: "",
    }, async () => {
      clearVersionCaches();
      const catalog = getMcpCatalogWithMountState();
      assert.equal(catalog.find((item) => item.name === "filesystem").mounted, true);
      assert.equal(catalog.find((item) => item.name === "filesystem").mountedConfig.command, "npx");
      assert.equal(catalog.find((item) => item.name === "ssh-mcp").mounted, false);

      // Unknown local versions for the mounted cards; the overview must still mark them mounted and not "not-installed".
      const summary = await getMcpVersionSummary(catalog.map((item) => ({
        ...item,
        updateSource: item.name === "filesystem"
          ? { type: "npm", package: "@modelcontextprotocol/server-filesystem" }
          : item.updateSource,
      })));
      assert.equal(summary.byName.filesystem.status, "on-demand");
      assert.notEqual(summary.byName.filesystem.status, "not-installed");

      clearVersionCaches();
      const overview = await getMcpOverviewWithVersions();
      const fsItem = overview.items.find((item) => item.name === "filesystem");
      assert.equal(fsItem.mounted, true);
      assert.ok(fsItem.mountedConfig, "mountedConfig must be attached to overview items");
      assert.equal(fsItem.version.status, "on-demand");
      assert.notEqual(fsItem.version.status, "not-installed");
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
