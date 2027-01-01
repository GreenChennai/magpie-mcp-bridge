import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  loadConfig,
  saveConfig,
  importLocalSetup,
  generateSecretPath,
  generateBearerToken,
  buildEndpointInfo,
  normalizeRuntimePaths,
  validateConfig,
  applySmartDefaults,
  mergeConfigSecrets,
} from "./config.mjs";
import { probePublicIpv6, buildWindowsIpv6Command, verifyCloudflareToken } from "./ipv6.mjs";
import { ddnsManager, generateDdnsGoYaml, validateDdnsConfig } from "./ddns.mjs";
import { caddyManager, generateCaddyfile, validateCaddyConfig } from "./caddy.mjs";
import {
  getMcpOverview,
  getMcpCatalogWithMountState,
  setMagpieMcpRouter,
  installAndMountMcp,
  toggleMcp,
  removeMcp,
  installStarterPack,
  getMcpOverviewWithVersions,
  clearOverviewCaches,
  detectExistingLocalConfigsCached,
  clearRuntimeCache,
} from "./magpie-mcp.mjs";
import { checkMcpUpdates, updateMcpPackage } from "./mcp-versions.mjs";
import {
  getMcpConfig,
  saveMcpConfig,
  restartMcp,
  openMcpUi,
  ensureAllMcpNativeDefaults,
  bootstrapMcpPackages,
} from "./mcp-manage.mjs";
import { detectExistingLocalConfigs, getRuntimeLayout, isPathInside, clearPathCache } from "./paths.mjs";
import { detectLegacySystem, getCachedLegacySystem, summarizeLegacy } from "./system-legacy.mjs";
import { listProcessesBatch, clearProcessCache } from "./managed-process.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "ui");
const TOKEN_HEADER = "x-mcp-bridge-token";
const BRIDGE_PREFIX = "/_magpie/service";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
};

const STATUS_CACHE_TTL_MS = 8_000;
const MCP_CACHE_TTL_MS = 15_000;
function createSnapshotState() {
  return {
    statusSnapshot: { at: 0, value: null },
    mcpSnapshot: { at: 0, value: null },
    statusInflight: new Map(),
    mcpInflight: new Map(),
    statusGeneration: 0,
    mcpGeneration: 0,
  };
}

function snapshotIsFresh(snapshot, ttl) {
  return Boolean(snapshot.value) && Date.now() - snapshot.at < ttl;
}

function beginRefresh(state) {
  state.statusGeneration += 1;
  state.mcpGeneration += 1;
  state.statusSnapshot.at = 0;
  state.statusSnapshot.value = null;
  state.mcpSnapshot.at = 0;
  state.mcpSnapshot.value = null;
  state.statusInflight.clear();
  state.mcpInflight.clear();
}

function invalidateMcp(state) {
  state.mcpGeneration += 1;
  state.mcpSnapshot.at = 0;
  state.mcpSnapshot.value = null;
  state.mcpInflight.clear();
  clearOverviewCaches();
  clearPathCache();
}

function clearServiceSnapshots(state) {
  state.statusGeneration += 1;
  state.statusSnapshot.value = null;
  state.statusSnapshot.at = 0;
  state.statusInflight.clear();
  clearProcessCache();
}

async function refreshStatus(state, loadConfig, buildStatus, buildFastStatus, { force = false } = {}) {
  const { statusSnapshot, statusInflight } = state;
  const generation = state.statusGeneration;
  const cacheKey = force ? `${generation}:fresh` : `${generation}:normal`;
  if (statusInflight.has(cacheKey)) return statusInflight.get(cacheKey);
  let pending;
  pending = buildStatus(loadConfig(), { force }).then(async (value) => {
    if (generation === state.statusGeneration) {
      statusSnapshot.value = value;
      statusSnapshot.at = Date.now();
      return value;
    }
    return { ...(await buildFastStatus(loadConfig())), refreshing: true };
  }).finally(() => {
    if (statusInflight.get(cacheKey) === pending) statusInflight.delete(cacheKey);
  });
  statusInflight.set(cacheKey, pending);
  return pending;
}

async function refreshMcp(state, { force = false } = {}) {
  const { mcpSnapshot, mcpInflight } = state;
  const generation = state.mcpGeneration;
  const cacheKey = force ? `${generation}:fresh` : `${generation}:normal`;
  if (mcpInflight.has(cacheKey)) return mcpInflight.get(cacheKey);
  let pending;
  pending = getMcpOverviewWithVersions({ force }).then(async (value) => {
    if (generation === state.mcpGeneration) {
      mcpSnapshot.value = value;
      mcpSnapshot.at = Date.now();
      return value;
    }
    if (mcpSnapshot.value) {
      return { ...mcpSnapshot.value, refreshing: true };
    }
    const fresh = await getMcpOverviewWithVersions({ force: false });
    if (generation === state.mcpGeneration) {
      mcpSnapshot.value = fresh;
      mcpSnapshot.at = Date.now();
      return fresh;
    }
    return { ...getMcpOverview(), refreshing: true };
  }).finally(() => {
    if (mcpInflight.get(cacheKey) === pending) mcpInflight.delete(cacheKey);
  });
  mcpInflight.set(cacheKey, pending);
  return pending;
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1024 * 1024) throw new Error("Payload too large");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function redactString(text) {
  return String(text || "")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi, "$1***")
    .replace(/("(?:apiToken|secret|password|authorization|magpieCallerKey|clientBearerToken)"\s*:\s*")[^"]*"/gi, '$1***"')
    .replace(/(secret:\s*)"[^"]*"/gi, '$1"***"')
    .replace(/(header_up\s+Authorization\s+)"[^"]*"/gi, '$1"Bearer ***"')
    .replace(/(Authorization:\s*Bearer\s+)[A-Za-z0-9._~+\/-]+/gi, "$1***");
}

function redactLogs(logs) {
  return logs.map((entry) => ({ ...entry, msg: redactString(entry.msg) }));
}

function publicConfig(cfg) {
  const copy = structuredClone(cfg);
  copy.cloudflare.apiToken = "";
  copy.gateway.magpieCallerKey = "";
  copy.gateway.clientBearerToken = "";
  copy.gateway.secretPath = "";
  return copy;
}

function redactGeneratedConfigs(cfg) {
  const copy = structuredClone(cfg);
  copy.cloudflare.apiToken = "••••••••";
  copy.gateway.magpieCallerKey = "••••••••";
  copy.gateway.clientBearerToken = "••••••••";
  copy.gateway.secretPath = "••••••••";
  return {
    ddnsYaml: generateDdnsGoYaml(copy),
    caddyfile: generateCaddyfile(copy),
  };
}

export async function startServer(opts = {}) {
  const port = Number(opts.port) || 3489;
  const sessionToken = crypto.randomBytes(24).toString("hex");
  const cacheState = createSnapshotState();
  const { statusSnapshot, mcpSnapshot, statusInflight, mcpInflight } = cacheState;
  // The UI in a Magpie sandboxed iframe has an opaque origin ("null"), so CSP
  // 'self' does NOT match this loopback service. Include the concrete loopback
  // origins (plus the gateway/proxy origin that Magpie may inject) explicitly.
  const selfOrigins = [
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
  ];
  const allowedHosts = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
  ]);
  let gatewayOrigin = "";
  try {
    const gateway = new URL(String(opts.gatewayUrl || process.env.MAGPIE_GATEWAY_URL || "http://127.0.0.1:3425"));
    if (gateway.protocol === "http:" || gateway.protocol === "https:") gatewayOrigin = gateway.origin;
  } catch {
    gatewayOrigin = "";
  }
  const isLoopbackHost = (hostname) => {
    const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || /^127\./.test(h);
  };
  const isPrivateIpv4 = (hostname) => {
    const m = String(hostname || "").match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return false;
    const octets = m.slice(1).map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return false;
    const [a, b] = octets;
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  };
  const isPrivateIpv6 = (hostname) => {
    const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    return h === "::1" || /^f[cd][0-9a-f]{0,2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h);
  };
  const isPrivateHost = (hostname) => isLoopbackHost(hostname) || isPrivateIpv4(hostname) || isPrivateIpv6(hostname);
  const isHttpOrigin = (origin) => {
    try {
      const u = new URL(origin);
      return (u.protocol === "http:" || u.protocol === "https:") && u.origin === origin;
    } catch {
      return false;
    }
  };
  const isLoopbackOrigin = (origin) => {
    if (!isHttpOrigin(origin)) return false;
    try {
      return isLoopbackHost(new URL(origin).hostname);
    } catch {
      return false;
    }
  };
  const normalizedHostPort = (host, protocol) => {
    if (!host || /[/?#@\\\s]/.test(host)) return "";
    try {
      const u = new URL(`${protocol}//${host}`);
      if (u.username || u.password || u.pathname !== "/" || u.search || u.hash) return "";
      return u.host.toLowerCase();
    } catch {
      return "";
    }
  };
  const sameOriginProxyAllowed = (req, origin) => {
    if (!isHttpOrigin(origin)) return false;
    const originUrl = new URL(origin);
    const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
    if (secFetchSite && secFetchSite !== "same-origin") return false;
    const rawFwdHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
    if (rawFwdHost) {
      const rawFwdProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
      if (rawFwdProto && `${rawFwdProto}:` !== originUrl.protocol) return false;
      const expectedHost = normalizedHostPort(rawFwdHost, originUrl.protocol);
      if (expectedHost && expectedHost === originUrl.host.toLowerCase()) return true;
    }
    if (secFetchSite === "same-origin") {
      const referer = String(req.headers.referer || "").trim();
      if (referer) {
        try {
          const refUrl = new URL(referer);
          if (refUrl.origin === originUrl.origin && refUrl.pathname.includes("/_magpie/service/")) return true;
        } catch { /* ignore invalid referer */ }
      }
    }
    const host = String(req.headers.host || "").toLowerCase();
    if (originUrl.host.toLowerCase() === host && isPrivateHost(originUrl.hostname)) return true;
    return false;
  };
  const requestOrigins = (req) => {
    const origins = [...selfOrigins];
    if (gatewayOrigin && !origins.includes(gatewayOrigin)) origins.push(gatewayOrigin);
    const candidates = [];
    const requestOrigin = String(req?.headers?.origin || "");
    if (requestOrigin && requestOrigin !== "null") candidates.push(requestOrigin);
    const host = String(req?.headers?.host || "").toLowerCase();
    if (host) {
      candidates.push(`http://${host}`);
      candidates.push(`https://${host}`);
    }
    for (const candidate of candidates) {
      if (originAllowed(req, candidate) && isHttpOrigin(candidate) && !origins.includes(candidate)) {
        origins.push(candidate);
      }
    }
    return origins;
  };
  const lifecycle = {
    startup: null,
    cleanupRegistered: false,
    closed: false,
  };

  function hostAllowed(req) {
    const h = String(req.headers.host || "").toLowerCase();
    if (allowedHosts.has(h) || h.startsWith("127.0.0.1:") || h.startsWith("localhost:") || h.startsWith("[::1]:")) {
      return true;
    }
    // Magpie's /_magpie/service proxy (and `magpie web` / LAN access) may forward
    // a private LAN IP Host or the configured Magpie gateway.
    const hostNoPort = h.replace(/:\d+$/, "");
    const hostname = hostNoPort.replace(/^\[|\]$/g, "");
    if (isPrivateHost(hostname)) return true;
    if (gatewayOrigin) {
      try {
        if (new URL(gatewayOrigin).host.toLowerCase() === h) return true;
      } catch { /* ignore */ }
    }
    return false;
  }

  function tokenValid(req) {
    const got = Buffer.from(String(req.headers[TOKEN_HEADER] || ""));
    const want = Buffer.from(sessionToken);
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  }

  function applySecurityHeaders(req, res, includeCsp = false) {
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (includeCsp) {
      const sources = [`'self'`, ...requestOrigins(req)];
      const src = sources.join(" ");
      res.setHeader(
        "Content-Security-Policy",
        [
          `default-src ${src}`,
          `script-src ${src}`,
          `style-src ${src} 'unsafe-inline'`,
          `img-src ${src} data: https:`,
          `connect-src ${src}`,
          "base-uri 'self'",
          "form-action 'self'",
          "frame-ancestors *",
        ].join("; "),
      );
    }
  }

  function applyCors(req, res) {
    const requestOrigin = String(req.headers.origin || "");
    const ownOrigin = selfOrigins.includes(requestOrigin) || isLoopbackOrigin(requestOrigin) || sameOriginProxyAllowed(req, requestOrigin);
    if (requestOrigin === "null") res.setHeader("Access-Control-Allow-Origin", "null");
    else if (ownOrigin) res.setHeader("Access-Control-Allow-Origin", requestOrigin);
    else if (!requestOrigin) res.setHeader("Access-Control-Allow-Origin", `http://127.0.0.1:${port}`);
    else res.removeHeader("Access-Control-Allow-Origin");
    res.setHeader("Access-Control-Allow-Headers", `content-type, accept, ${TOKEN_HEADER}`);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Vary", "Origin");
  }

  function originAllowed(req, candidateOrigin = req.headers.origin) {
    const requestOrigin = candidateOrigin;
    if (!requestOrigin || requestOrigin === "null") return true;
    if (selfOrigins.includes(requestOrigin)) return true;
    if (isLoopbackOrigin(requestOrigin)) return true;
    // Magpie's own GUI/Wails and loopback gateway origins, plus same-origin
    // proxy hops (the token is still required on every API request).
    if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(requestOrigin)) return true;
    if (gatewayOrigin && requestOrigin === gatewayOrigin) return true;
    if (/^https?:\/\/wails\.localhost(?::\d+)?$/.test(requestOrigin)) return true;
    if (sameOriginProxyAllowed(req, requestOrigin)) return true;
    return false;
  }

  async function buildStatus(cfg, { force = false } = {}) {
    const [processes, ipv6] = await Promise.all([
      listProcessesBatch(["ddns-go", "caddy"]),
      probePublicIpv6(cfg, { force }),
    ]);
    const [ddns, caddy] = await Promise.all([
      ddnsManager.getStatusFromProcesses(processes["ddns-go"] || [], cfg),
      caddyManager.getStatusFromProcesses(processes.caddy || [], cfg),
    ]);
    const mcp = getMcpOverview();
    const detectedLocal = detectExistingLocalConfigsCached();
    return {
      ddns,
      caddy,
      ipv6,
      endpoint: buildEndpointInfo(cfg),
      routerEnabled: mcp.routerEnabled,
      mountedMcpCount:
        mcp.items.filter((item) => item.enabled).length + mcp.extraMounted.filter((item) => item.enabled).length,
      detectedLocal,
      runtimeDir: getRuntimeLayout().dir,
      lifecycle: {
        running: true,
        startup: lifecycle.startup,
        cleanupRegistered: lifecycle.cleanupRegistered,
      },
      platform: process.platform,
      runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`,
    };
  }

  async function buildFastStatus(cfg) {
    const ipv6 = await probePublicIpv6(cfg, { fast: true });
    const mcp = snapshotIsFresh(mcpSnapshot, MCP_CACHE_TTL_MS) ? mcpSnapshot.value : getMcpOverview();
    return {
      ddns: ddnsManager.getFastStatus(cfg),
      caddy: caddyManager.getFastStatus(cfg),
      ipv6,
      endpoint: buildEndpointInfo(cfg),
      routerEnabled: mcp.routerEnabled,
      mountedMcpCount:
        mcp.items.filter((item) => item.enabled).length + mcp.extraMounted.filter((item) => item.enabled).length,
      detectedLocal: detectExistingLocalConfigsCached(),
      runtimeDir: getRuntimeLayout().dir,
      lifecycle: {
        running: true,
        startup: lifecycle.startup,
        cleanupRegistered: lifecycle.cleanupRegistered,
      },
      platform: process.platform,
      runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`,
      refreshing: true,
    };
  }

  async function autoHostServices(cfg) {
    const result = { attempted: [], started: [], failed: [], skipped: [] };
    if (!cfg?.ddns?.autoStart && !cfg?.gateway?.autoStart) {
      result.skipped.push("all: autoStart disabled");
      return result;
    }
    const validation = validateConfig(cfg);
    if (!validation.ok) {
      result.failed.push({ service: "config", error: validation.errors.join("；") });
      ddnsManager.pushLog("error", `配置不完整，跳过自动托管: ${validation.errors.join("；")}`);
      return result;
    }
    for (const service of ["ddns", "caddy"]) {
      const settings = service === "ddns" ? cfg.ddns : cfg.gateway;
      if (!settings?.autoStart) {
        result.skipped.push(`${service}: autoStart disabled`);
        continue;
      }
      result.attempted.push(service);
      try {
        if (service === "ddns") {
          const validation = validateDdnsConfig(cfg);
          if (!validation.ok) throw new Error(validation.errors.join("；"));
          await ddnsManager.start(cfg, { adopt: true });
        } else {
          const validation = validateCaddyConfig(cfg);
          if (!validation.ok) throw new Error(validation.errors.join("；"));
          await caddyManager.start(cfg, { adopt: true });
        }
        result.started.push(service);
      } catch (err) {
        const message = `自动托管 ${service} 失败: ${err?.message || err}`;
        result.failed.push({ service, error: err?.message || String(err) });
        if (service === "ddns") ddnsManager.pushLog("error", message);
        else caddyManager.pushLog("error", message);
        console.error(`[magpie-mcp-bridge] ${message}`);
      }
    }
    return result;
  }

  function prepareRuntimeConfigs(cfg) {
    const prepared = [];
    const runtime = getRuntimeLayout();
    prepared.push(runtime.dir);
    if (validateDdnsConfig(cfg).ok) {
      try {
        prepared.push(ddnsManager.writeConfig(cfg));
      } catch (err) {
        ddnsManager.pushLog("warn", `无法生成 runtime ddns-go.yaml: ${err?.message || err}`);
      }
    }
    if (validateCaddyConfig(cfg).ok) {
      try {
        prepared.push(caddyManager.writeConfig(cfg));
      } catch (err) {
        caddyManager.pushLog("warn", `无法生成 runtime Caddyfile: ${err?.message || err}`);
      }
    }
    return prepared;
  }

  async function cleanupManaged() {
    if (lifecycle.closed) return;
    lifecycle.closed = true;
    beginRefresh(cacheState);
    await Promise.all([ddnsManager.cleanup(), caddyManager.cleanup()]);
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!hostAllowed(req) || !originAllowed(req)) {
        return sendJson(res, 403, { error: "Forbidden host" });
      }

      const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const pathname = url.pathname;
      const proxied = pathname.startsWith(`${BRIDGE_PREFIX}/`);
      const routePath = proxied ? pathname.slice(BRIDGE_PREFIX.length) || "/" : pathname;

      if (req.method === "OPTIONS") {
        applyCors(req, res);
        res.writeHead(204, { "Access-Control-Max-Age": "600" });
        return res.end();
      }

      if (pathname === "/api/ping") {
        applyCors(req, res);
        return sendJson(res, 200, { ok: true, service: "magpie-mcp-bridge", port });
      }

      if (routePath.startsWith("/api/")) {
        applyCors(req, res);
        if (!tokenValid(req)) {
          return sendJson(res, 401, { error: "会话令牌无效或已过期，请重新加载插件页面", reload: true });
        }
        applySecurityHeaders(req, res);

        const cfg = loadConfig();

        if (req.method === "GET" && routePath === "/api/status") {
          const force = url.searchParams.get("fresh") === "1";
          if (force) {
            if (!statusInflight.has(`${cacheState.statusGeneration}:fresh`)) cacheState.statusGeneration += 1;
            return sendJson(res, 200, await refreshStatus(cacheState, loadConfig, buildStatus, buildFastStatus, { force: true }));
          }
          if (snapshotIsFresh(statusSnapshot, STATUS_CACHE_TTL_MS)) {
            return sendJson(res, 200, { ...statusSnapshot.value, fastSnapshot: true });
          }
          if (statusSnapshot.value) {
            const stale = statusSnapshot.value;
            const force = stale.ddns?.running === null || stale.caddy?.running === null;
            void refreshStatus(cacheState, loadConfig, buildStatus, buildFastStatus, { force }).catch(() => {});
            return sendJson(res, 200, { ...stale, refreshing: true });
          }
          await Promise.race([
            refreshStatus(cacheState, loadConfig, buildStatus, buildFastStatus).catch(() => null),
            new Promise((resolve) => setTimeout(resolve, 150)),
          ]);
          if (snapshotIsFresh(statusSnapshot, STATUS_CACHE_TTL_MS)) {
            const { refreshing: _refreshing, ...cached } = statusSnapshot.value;
            return sendJson(res, 200, { ...cached, fastSnapshot: true });
          }
          const fast = await buildFastStatus(cfg);
          return sendJson(res, 200, fast);
        }

        if (req.method === "GET" && routePath === "/api/config") {
          const legacy = getCachedLegacySystem();
          return sendJson(res, 200, {
            config: publicConfig(cfg),
            endpoint: buildEndpointInfo(cfg),
            detectedLocal: detectExistingLocalConfigs(),
            validation: validateConfig(cfg),
            legacySummary: summarizeLegacy(legacy),
          });
        }

        if (req.method === "POST" && routePath === "/api/config") {
          const body = await readJsonBody(req);
          const merged = mergeConfigSecrets(cfg, body.config || body);
          const validation = validateConfig(merged);
          if (!validation.ok) {
            return sendJson(res, 400, { error: `配置校验失败: ${validation.errors.join("；")}`, validation });
          }
          const next = saveConfig(merged);
          beginRefresh(cacheState);
          clearRuntimeCache();
          clearOverviewCaches();
          const actions = [];
          if (body.applyServices) {
            const ds = await ddnsManager.getStatus(next);
            if (ds.running) {
              try {
                ddnsManager.writeConfig(next);
                actions.push("ddns-go.yaml updated");
                await ddnsManager.restart(next);
                actions.push("ddns-go restarted");
              } catch (e) {
                actions.push(`ddns-go: ${e.message}`);
              }
            }
            const cs = await caddyManager.getStatus(next);
            if (cs.running) {
              try {
                caddyManager.writeConfig(next);
                actions.push("Caddyfile updated");
                await caddyManager.reload(next);
                actions.push("caddy reloaded");
              } catch (e) {
                actions.push(`caddy: ${e.message}`);
              }
            }
          }
          return sendJson(res, 200, {
            ok: true,
            config: publicConfig(next),
            endpoint: buildEndpointInfo(next),
            actions,
          });
        }

        if (req.method === "POST" && routePath === "/api/config/import-local") {
          const { config: importedCfg, imported } = importLocalSetup(cfg);
          const saved = saveConfig(importedCfg);
          beginRefresh(cacheState);
          clearRuntimeCache();
          clearOverviewCaches();
          ddnsManager.writeConfig(saved);
          caddyManager.writeConfig(saved);
          return sendJson(res, 200, {
            ok: true,
            imported,
            config: publicConfig(saved),
            endpoint: buildEndpointInfo(saved),
          });
        }

        if (req.method === "POST" && routePath === "/api/config/rotate-secret") {
          const body = await readJsonBody(req);
          const target = body.target || "secretPath";
          if (target === "clientBearerToken") {
            cfg.gateway.clientBearerToken = generateBearerToken();
          } else {
            cfg.gateway.secretPath = generateSecretPath(32);
          }
          const saved = saveConfig(cfg);
          beginRefresh(cacheState);
          return sendJson(res, 200, {
            ok: true,
            secretValue: target === "clientBearerToken" ? saved.gateway.clientBearerToken : saved.gateway.secretPath,
            config: publicConfig(saved),
            endpoint: buildEndpointInfo(saved),
          });
        }

        if (req.method === "GET" && routePath === "/api/preview-configs") {
          return sendJson(res, 200, redactGeneratedConfigs(cfg));
        }

        if (req.method === "POST" && routePath === "/api/cloudflare/verify") {
          const body = await readJsonBody(req);
          const token = body.apiToken || cfg.cloudflare.apiToken;
          const domain = body.domain || cfg.cloudflare.domain;
          const result = await verifyCloudflareToken(token, domain);
          return sendJson(res, 200, result);
        }

        if (req.method === "POST" && routePath === "/api/ipv6/probe") {
          const body = await readJsonBody(req);
          const probe = await probePublicIpv6(cfg, { force: true });
          const recommendedCmd = body.netInterface
            ? buildWindowsIpv6Command(body.netInterface)
            : probe.interfaces[0]
              ? buildWindowsIpv6Command(probe.interfaces[0].name)
              : "";
          return sendJson(res, 200, { ...probe, recommendedCmd });
        }

        // DDNS-GO lifecycle
        if (req.method === "POST" && routePath === "/api/ddns/start") {
          clearServiceSnapshots(cacheState);
          clearPathCache();
          const status = await ddnsManager.start(cfg);
          beginRefresh(cacheState);
          return sendJson(res, 200, { ok: true, status, message: status.message || "" });
        }
        if (req.method === "POST" && routePath === "/api/ddns/stop") {
          clearServiceSnapshots(cacheState);
          const body = await readJsonBody(req);
          const status = await ddnsManager.stop(cfg, { force: Boolean(body.force) });
          clearServiceSnapshots(cacheState);
          return sendJson(res, 200, { ok: true, status });
        }
        if (req.method === "POST" && routePath === "/api/ddns/restart") {
          clearServiceSnapshots(cacheState);
          const status = await ddnsManager.restart(cfg);
          clearServiceSnapshots(cacheState);
          return sendJson(res, 200, { ok: true, status });
        }
        if (req.method === "POST" && routePath === "/api/ddns/adopt") {
          clearServiceSnapshots(cacheState);
          const status = await ddnsManager.adopt(cfg);
          clearServiceSnapshots(cacheState);
          return sendJson(res, 200, { ok: true, status });
        }
        if (req.method === "POST" && routePath === "/api/ddns/download") {
          clearServiceSnapshots(cacheState);
          clearPathCache();
          const dl = await ddnsManager.downloadBinary();
          cfg.ddns.binaryPath = dl.binaryPath;
          const saved = saveConfig(cfg);
          clearServiceSnapshots(cacheState);
          return sendJson(res, 200, { ok: true, ...dl, status: await ddnsManager.getStatus(cfg) });
        }

        // Caddy lifecycle
        if (req.method === "POST" && routePath === "/api/caddy/start") {
          clearServiceSnapshots(cacheState);
          clearPathCache();
          const status = await caddyManager.start(cfg);
          clearServiceSnapshots(cacheState);
          return sendJson(res, 200, { ok: true, status, message: status.message || "" });
        }
        if (req.method === "POST" && routePath === "/api/caddy/stop") {
          clearServiceSnapshots(cacheState);
          const body = await readJsonBody(req);
          const status = await caddyManager.stop(cfg, { force: Boolean(body.force) });
          clearServiceSnapshots(cacheState);
          return sendJson(res, 200, { ok: true, status });
        }
        if (req.method === "POST" && routePath === "/api/caddy/restart") {
          clearServiceSnapshots(cacheState);
          const status = await caddyManager.restart(cfg);
          clearServiceSnapshots(cacheState);
          return sendJson(res, 200, { ok: true, status });
        }
        if (req.method === "POST" && routePath === "/api/caddy/reload") {
          clearServiceSnapshots(cacheState);
          const status = await caddyManager.reload(cfg);
          clearServiceSnapshots(cacheState);
          return sendJson(res, 200, { ok: true, status });
        }
        if (req.method === "POST" && routePath === "/api/caddy/adopt") {
          clearServiceSnapshots(cacheState);
          const status = await caddyManager.adopt(cfg);
          clearServiceSnapshots(cacheState);
          return sendJson(res, 200, { ok: true, status });
        }
        if (req.method === "POST" && routePath === "/api/caddy/download") {
          clearServiceSnapshots(cacheState);
          clearPathCache();
          const dl = await caddyManager.downloadBinary();
          cfg.gateway.caddyBinaryPath = dl.binaryPath;
          const saved = saveConfig(cfg);
          clearServiceSnapshots(cacheState);
          return sendJson(res, 200, { ok: true, ...dl, status: await caddyManager.getStatus(cfg) });
        }

        // Local Magpie Hub health check
        if (req.method === "POST" && routePath === "/api/health/test-hub") {
          const upstream = cfg.gateway.magpieUpstream || "127.0.0.1:3425";
          const hubPath = cfg.gateway.magpieHubPath || "/mcp/magpie/hub";
          const targetUrl = `http://${upstream}${hubPath}`;
          const headers = {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          };
          if (cfg.gateway.magpieCallerKey) {
            headers.Authorization = `Bearer ${cfg.gateway.magpieCallerKey}`;
          }
          try {
            const r = await fetch(targetUrl, {
              method: "POST",
              headers,
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                  protocolVersion: "2024-11-05",
                  capabilities: {},
                  clientInfo: { name: "magpie-mcp-bridge-health", version: "1.0.0" },
                },
              }),
              signal: AbortSignal.timeout(5000),
            });
            const text = await r.text();
            return sendJson(res, 200, {
              ok: r.ok,
              httpStatus: r.status,
              targetUrl,
              snippet: text.slice(0, 300),
            });
          } catch (err) {
            return sendJson(res, 200, {
              ok: false,
              targetUrl,
              error: err?.message || String(err),
            });
          }
        }

        // MCP catalog & Magpie Router integration
        if (req.method === "GET" && routePath === "/api/mcp/overview") {
          const force = url.searchParams.get("fresh") === "1";
          if (force) {
            if (!mcpInflight.has(`${cacheState.mcpGeneration}:fresh`)) cacheState.mcpGeneration += 1;
            return sendJson(res, 200, await refreshMcp(cacheState, { force: true }));
          }
          if (snapshotIsFresh(mcpSnapshot, MCP_CACHE_TTL_MS)) {
            return sendJson(res, 200, { ...mcpSnapshot.value, fastSnapshot: true });
          }
          if (mcpSnapshot.value) {
            const stale = mcpSnapshot.value;
            void refreshMcp(cacheState).catch(() => {});
            return sendJson(res, 200, { ...stale, refreshing: true });
          }
          const timed = await Promise.race([
            refreshMcp(cacheState).then((value) => ({ value })).catch(() => null),
            new Promise((resolve) => setTimeout(() => resolve(null), 150)),
          ]);
          if (timed?.value) return sendJson(res, 200, timed.value);
          return sendJson(res, 200, {
            ...getMcpOverview(),
            refreshing: true,
          });
        }
        if (req.method === "POST" && routePath === "/api/mcp/check-updates") {
          invalidateMcp(cacheState);
          const updates = await checkMcpUpdates({ useCache: false, catalog: getMcpCatalogWithMountState() });
          invalidateMcp(cacheState);
          return sendJson(res, 200, { ok: true, updates, overview: getMcpOverview(updates) });
        }
        if (req.method === "POST" && routePath === "/api/mcp/update") {
          invalidateMcp(cacheState);
          const body = await readJsonBody(req);
          const result = await updateMcpPackage(body.name);
          try {
            await restartMcp(body.name);
          } catch (err) {
            result.restartError = err?.message || String(err);
          }
          const updates = await checkMcpUpdates({ useCache: false, catalog: getMcpCatalogWithMountState() });
          invalidateMcp(cacheState);
          return sendJson(res, 200, { ok: true, result, updates, overview: getMcpOverview(updates) });
        }
        if (req.method === "GET" && routePath === "/api/mcp/config") {
          const name = url.searchParams.get("name") || "";
          if (!name) return sendJson(res, 400, { error: "缺少 MCP name" });
          return sendJson(res, 200, getMcpConfig(name));
        }
        if (req.method === "POST" && routePath === "/api/mcp/config") {
          const body = await readJsonBody(req);
          if (!body.name) return sendJson(res, 400, { error: "缺少 MCP name" });
          const saved = saveMcpConfig(body.name, body);
          invalidateMcp(cacheState);
          return sendJson(res, 200, { ok: true, ...saved });
        }
        if (req.method === "POST" && routePath === "/api/mcp/restart") {
          invalidateMcp(cacheState);
          const body = await readJsonBody(req);
          if (!body.name) return sendJson(res, 400, { error: "缺少 MCP name" });
          const result = await restartMcp(body.name);
          invalidateMcp(cacheState);
          return sendJson(res, 200, { ...result, overview: await getMcpOverviewWithVersions({ force: true }) });
        }
        if (req.method === "POST" && routePath === "/api/mcp/open-ui") {
          const body = await readJsonBody(req);
          if (!body.name) return sendJson(res, 400, { error: "缺少 MCP name" });
          const result = await openMcpUi(body.name);
          return sendJson(res, 200, result);
        }
        if (req.method === "POST" && routePath === "/api/mcp/router") {
          invalidateMcp(cacheState);
          const body = await readJsonBody(req);
          await setMagpieMcpRouter(Boolean(body.enabled));
          invalidateMcp(cacheState);
          return sendJson(res, 200, { ok: true, overview: await getMcpOverviewWithVersions({ force: true }) });
        }
        if (req.method === "POST" && routePath === "/api/mcp/install") {
          invalidateMcp(cacheState);
          const body = await readJsonBody(req);
          const result = await installAndMountMcp(body.id, { ensureRouter: true });
          invalidateMcp(cacheState);
          return sendJson(res, 200, { ok: true, result, overview: await getMcpOverviewWithVersions({ force: true }) });
        }
        if (req.method === "POST" && routePath === "/api/mcp/toggle") {
          invalidateMcp(cacheState);
          const body = await readJsonBody(req);
          await toggleMcp(body.name, Boolean(body.enabled));
          invalidateMcp(cacheState);
          return sendJson(res, 200, { ok: true, overview: await getMcpOverviewWithVersions({ force: true }) });
        }
        if (req.method === "POST" && routePath === "/api/mcp/remove") {
          invalidateMcp(cacheState);
          const body = await readJsonBody(req);
          await removeMcp(body.name);
          invalidateMcp(cacheState);
          return sendJson(res, 200, { ok: true, overview: await getMcpOverviewWithVersions({ force: true }) });
        }
        if (req.method === "POST" && routePath === "/api/mcp/starter-pack") {
          invalidateMcp(cacheState);
          const results = await installStarterPack();
          invalidateMcp(cacheState);
          return sendJson(res, 200, { ok: true, results, overview: await getMcpOverviewWithVersions({ force: true }) });
        }

        if (req.method === "GET" && routePath === "/api/logs") {
          const merged = [...ddnsManager.logs, ...caddyManager.logs].sort((a, b) =>
            a.ts.localeCompare(b.ts),
          );
          return sendJson(res, 200, { logs: redactLogs(merged.slice(-200)) });
        }

        if (req.method === "GET" && routePath === "/api/system/legacy") {
          return sendJson(res, 200, await detectLegacySystem());
        }

        return sendJson(res, 404, { error: "Unknown API route" });
      }

      // Static UI files
      const rel = routePath === "/" ? "index.html" : routePath.replace(/^\/+/, "");
      const safePath = path.normalize(path.join(UI_DIR, rel));
      if (!isPathInside(UI_DIR, safePath) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("Not found");
      }

      const ext = path.extname(safePath);
      const mime = MIME[ext] || "application/octet-stream";

      if (rel === "index.html") {
        let html = fs.readFileSync(safePath, "utf8");
        html = html.replace("__SESSION_TOKEN__", sessionToken);
        if (proxied) {
          html = html
            .replaceAll('href="./style.css"', `href="${BRIDGE_PREFIX}/style.css"`)
            .replaceAll('href="/style.css"', `href="${BRIDGE_PREFIX}/style.css"`)
            .replaceAll('src="./app.js"', `src="${BRIDGE_PREFIX}/app.js"`)
            .replaceAll('src="/app.js"', `src="${BRIDGE_PREFIX}/app.js"`)
            .replace("<head>", `<head>\n  <base href="${BRIDGE_PREFIX}/">`);
        }
        applyCors(req, res);
        applySecurityHeaders(req, res, true);
        res.writeHead(200, {
          "Content-Type": mime,
          "Cache-Control": "no-store",
        });
        return res.end(html);
      }

      // Sandboxed Magpie iframes have opaque origin ("null"). Non-module scripts
      // and CSS are requested with CORS when Origin is "null", so echo it back.
      applyCors(req, res);
      applySecurityHeaders(req, res, true);
      res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-cache" });
      fs.createReadStream(safePath).pipe(res);
    } catch (err) {
      sendJson(res, 500, { error: redactString(err?.message || String(err)) });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const cfg = loadConfig();
      const startup = { startedAt: new Date().toISOString(), attempted: [], started: [], failed: [], skipped: [] };
      lifecycle.startup = startup;
      if (process.platform !== "win32") {
        process.once("SIGTERM", () => {
          void cleanupManaged();
        });
        process.once("SIGINT", () => {
          void cleanupManaged();
        });
        lifecycle.cleanupRegistered = true;
      } else {
        process.once("SIGTERM", () => {
          void cleanupManaged();
        });
        process.once("SIGINT", () => {
          void cleanupManaged();
        });
        lifecycle.cleanupRegistered = true;
      }
      ddnsManager.onCleanup = () => {};
      caddyManager.onCleanup = () => {};
      startup.runtimeConfigs = prepareRuntimeConfigs(cfg);
      if (opts.warmLegacy !== false) {
        void detectLegacySystem().catch((err) => {
          console.error(`[magpie-mcp-bridge] legacy detection failed: ${err?.message || err}`);
        });
      }
      if (opts.bootstrapMcp !== false) {
        void bootstrapMcpPackages({ installPackages: false }).catch((err) => {
          console.error(`[magpie-mcp-bridge] MCP bootstrap failed: ${err?.message || err}`);
        });
      }
      if (opts.skipWarmup !== true) {
        void refreshStatus(cacheState, loadConfig, buildStatus, buildFastStatus).catch(() => {});
        void refreshMcp(cacheState).catch(() => {});
      } else {
        void refreshMcp(cacheState).catch(() => {});
      }
      const autonomyPromise = opts.autoHost === false ? Promise.resolve() : autoHostServices(cfg);
      autonomyPromise
        .then((result) => {
          clearServiceSnapshots(cacheState);
          Object.assign(startup, result);
          if (result.failed.length) {
            console.error(`[magpie-mcp-bridge] autoHost errors: ${result.failed.map((x) => x.service).join(", ")}`);
          }
        })
        .catch((err) => {
          clearServiceSnapshots(cacheState);
          startup.failed.push({ service: "autoHost", error: err?.message || String(err) });
        });
      resolve({
        listening: true,
        port,
        server,
        token: sessionToken,
        startup,
        autonomyPromise,
        close: async () => {
          beginRefresh(cacheState);
          await cleanupManaged();
          await new Promise((r) => server.close(r));
        },
        hostServices: async () => {
          try {
            return await autoHostServices(loadConfig());
          } finally {
            clearServiceSnapshots(cacheState);
          }
        },
        cleanup: cleanupManaged,
      });
    });
  });
}
