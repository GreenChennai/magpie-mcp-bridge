import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  getConfigFilePath,
  getMagpieConfigDir,
  getRuntimeDir,
  getRuntimeLayout,
  isPathInside,
  detectExistingBinary,
  detectExistingLocalConfigs,
} from "./paths.mjs";
import { listIpv6Interfaces, buildWindowsIpv6Command } from "./ipv6.mjs";

export function generateSecretPath(len = 32) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export function generateBearerToken() {
  return "mb_" + crypto.randomBytes(24).toString("hex");
}

export function defaultConfig() {
  const runtime = getRuntimeLayout();
  return {
    cloudflare: {
      apiToken: "",
      domain: "",
      proxied: true,
      extraDomains: [],
      ttl: "",
    },
    ddns: {
      binaryPath: detectExistingBinary("ddns-go"),
      configPath: runtime.ddnsYaml,
      ipv6Mode: "netInterface", // "cmd" | "netInterface" | "url"
      netInterface: "",
      cmd: "",
      probeUrls: "https://myip6.ipip.net,https://speed.neu6.edu.cn/getIP.php,https://v6.ident.me",
      intervalSeconds: 300,
      webPort: 9876,
      disableWebUI: true,
      autoStart: true,
    },
    gateway: {
      caddyBinaryPath: detectExistingBinary("caddy"),
      caddyfilePath: runtime.caddyfile,
      caddyAdminAddr: "127.0.0.1:2019",
      caddyStorageDir: runtime.caddyStorageDir,
      tlsMode: "internal", // "internal" (for CF Full) | "auto" (Let's Encrypt)
      authMode: "hidden_path_cf", // "hidden_path_cf" | "hidden_path" | "bearer" | "strict"
      secretPath: generateSecretPath(32),
      clientBearerToken: "",
      magpieUpstream: "127.0.0.1:3425",
      magpieHubPath: "/mcp/magpie/hub",
      magpieCallerKey: "",
      autoStart: true,
    },
    importedFrom: null,
    updatedAt: null,
  };
}

export function normalizeRuntimePaths(cfg) {
  const runtime = getRuntimeLayout();
  const next = deepMerge(defaultConfig(), cfg);
  const ddns = next.ddns || {};
  const gw = next.gateway || {};
  if (!isPathInside(runtime.dir, ddns.configPath)) {
    ddns.configPath = runtime.ddnsYaml;
  }
  if (!isPathInside(runtime.dir, gw.caddyfilePath)) {
    gw.caddyfilePath = runtime.caddyfile;
  }
  if (!isPathInside(runtime.dir, gw.caddyStorageDir)) {
    gw.caddyStorageDir = runtime.caddyStorageDir;
  }
  next.ddns = ddns;
  next.gateway = gw;
  return next;
}

export function applySmartDefaults(cfg) {
  const next = normalizeRuntimePaths(cfg || {});
  const cf = next.cloudflare || {};
  const ddns = next.ddns || {};
  const gw = next.gateway || {};
  const hasCoreInputs = Boolean(String(cf.apiToken || "").trim() && String(cf.domain || "").trim());
  if (!hasCoreInputs) return next;

  // Only fill values that are still empty; never overwrite an explicit DIY choice.
  const isBlank = (v) => v === undefined || v === null || String(v).trim() === "";
  const runtime = getRuntimeLayout();
  const hasToken = Boolean(String(cf.apiToken || "").trim());

  if (cf.proxied === undefined) cf.proxied = true;
  if (isBlank(ddns.intervalSeconds)) ddns.intervalSeconds = 300;
  if (isBlank(ddns.webPort)) ddns.webPort = 9876;
  if (ddns.disableWebUI === undefined) ddns.disableWebUI = true;
  if (isBlank(ddns.ipv6Mode)) ddns.ipv6Mode = "cmd";
  if (isBlank(ddns.binaryPath)) ddns.binaryPath = detectExistingBinary("ddns-go");
  if (isBlank(ddns.configPath)) ddns.configPath = runtime.ddnsYaml;

  if (isBlank(ddns.netInterface)) {
    const ifaces = listIpv6Interfaces();
    const preferred = ifaces.find((i) => i.publicIpv6.length) || ifaces[0];
    if (preferred) ddns.netInterface = preferred.name;
  }
  if (isBlank(ddns.cmd)) {
    if (ddns.netInterface) ddns.cmd = buildWindowsIpv6Command(ddns.netInterface);
    else if (process.platform === "win32") ddns.cmd = buildWindowsIpv6Command("以太网");
  }

  if (isBlank(gw.secretPath) && hasToken) gw.secretPath = generateSecretPath(32);
  if (isBlank(gw.authMode)) gw.authMode = "hidden_path_cf";
  if (isBlank(gw.tlsMode)) gw.tlsMode = "internal";
  if (isBlank(gw.magpieUpstream)) gw.magpieUpstream = `127.0.0.1:${readMagpieGatewayPort()}`;
  if (isBlank(gw.magpieHubPath)) gw.magpieHubPath = "/mcp/magpie/hub";
  if (isBlank(gw.magpieCallerKey)) gw.magpieCallerKey = readMagpieCallerKey();
  if (isBlank(gw.caddyBinaryPath)) gw.caddyBinaryPath = detectExistingBinary("caddy");
  if (isBlank(gw.caddyfilePath)) gw.caddyfilePath = runtime.caddyfile;
  if (isBlank(gw.caddyAdminAddr)) gw.caddyAdminAddr = "127.0.0.1:2019";
  if (isBlank(gw.caddyStorageDir)) gw.caddyStorageDir = runtime.caddyStorageDir;

  return next;
}

export function mergeConfigSecrets(current, patch) {
  const next = normalizeRuntimePaths(patch || {});
  const old = normalizeRuntimePaths(current || {});
  // Empty strings mean "keep the existing secret" (the UI never receives real
  // secrets), while any non-empty value from the user replaces the old one.
  // This must happen before smart defaults so an intentionally preserved
  // secretPath is never replaced by a newly generated random path.
  const keepOld = (provided, oldValue) => {
    const nextValue = String(provided ?? "").trim();
    return nextValue === "" ? String(oldValue ?? "") : nextValue;
  };
  next.cloudflare.apiToken = keepOld(next.cloudflare.apiToken, old.cloudflare.apiToken);
  next.gateway.secretPath = keepOld(next.gateway.secretPath, old.gateway.secretPath);
  next.gateway.clientBearerToken = keepOld(next.gateway.clientBearerToken, old.gateway.clientBearerToken);
  next.gateway.magpieCallerKey = keepOld(next.gateway.magpieCallerKey, old.gateway.magpieCallerKey);
  return applySmartDefaults(next);
}

export function validateConfig(cfg) {
  const errors = [];
  const warnings = [];
  const ddns = cfg?.ddns || {};
  const gw = cfg?.gateway || {};

  if (ddns.autoStart) {
    if (!String(cfg?.cloudflare?.apiToken || "").trim()) warnings.push("ddns.autoStart 已开启，但尚未填写 Cloudflare API Token");
    if (!String(cfg?.cloudflare?.domain || "").trim()) warnings.push("ddns.autoStart 已开启，但尚未填写绑定域名");
  }
  if (gw.autoStart) {
    if (!String(cfg?.cloudflare?.domain || "").trim()) warnings.push("gateway.autoStart 已开启，但尚未填写绑定域名");
    if (!String(gw.secretPath || "").trim() && ["hidden_path_cf", "hidden_path", "strict"].includes(gw.authMode)) {
      warnings.push("gateway.autoStart 已开启，但尚未生成隐藏路径");
    }
  }

  const interval = Number(ddns.intervalSeconds ?? 300);
  if (!Number.isFinite(interval) || interval < 30) warnings.push("ddns.intervalSeconds 小于 30，将按 30 秒运行");

  return { ok: errors.length === 0, errors, warnings };
}

function deepMerge(base, patch) {
  if (!patch || typeof patch !== "object") return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === "object" && !Array.isArray(v) && base && typeof base[k] === "object" && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function readMagpieCallerKey() {
  const file = path.join(getMagpieConfigDir(), "caller-keys.json");
  if (!fs.existsSync(file)) return "";
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const keys = Array.isArray(raw) ? raw : Array.isArray(raw?.keys) ? raw.keys : [];
    for (const item of keys) {
      if (item && typeof item.key === "string" && item.key.trim()) {
        return item.key.trim();
      }
      if (item && typeof item.token === "string" && item.token.trim()) {
        return item.token.trim();
      }
    }
  } catch { /* ignore */ }
  return "";
}

export function readMagpieGatewayPort() {
  const file = path.join(getMagpieConfigDir(), "gateway.json");
  if (!fs.existsSync(file)) return 3425;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const m = String(raw?.addr || "").match(/:(\d+)$/);
    if (m) return Number(m[1]);
  } catch { /* ignore */ }
  return 3425;
}

export function parseDdnsGoYaml(text) {
  const out = {
    apiToken: "",
    ipv6Mode: "",
    netInterface: "",
    cmd: "",
    probeUrls: "",
    domains: [],
  };
  const secretMatch = text.match(/^\s*secret:\s*["']?([^"'\r\n]+)["']?/m);
  if (secretMatch) out.apiToken = secretMatch[1].trim();

  // Extract ipv6 block
  const ipv6Idx = text.search(/^\s*ipv6:\s*$/m);
  if (ipv6Idx >= 0) {
    const tail = text.slice(ipv6Idx);
    const dnsIdx = tail.search(/^\s*dns:\s*$/m);
    const block = dnsIdx >= 0 ? tail.slice(0, dnsIdx) : tail;

    const gt = block.match(/^\s*gettype:\s*["']?([^"'\r\n]+)["']?/m);
    if (gt) out.ipv6Mode = gt[1].trim();

    const iface = block.match(/^\s*netinterface:\s*["']?([^"'\r\n]*)["']?/m);
    if (iface) out.netInterface = iface[1].trim();

    const url = block.match(/^\s*url:\s*["']?([^"'\r\n]*)["']?/m);
    if (url) out.probeUrls = url[1].trim();

    const cmd = block.match(/^\s*cmd:\s*"((?:[^"\\]|\\.)*)"/m);
    if (cmd) out.cmd = cmd[1].replace(/\\"/g, '"').trim();

    const domainsMatch = block.match(/^\s*domains:\s*\r?\n((?:\s*-\s+[^\r\n]+\r?\n?)*)/m);
    if (domainsMatch) {
      out.domains = domainsMatch[1]
        .split(/\r?\n/)
        .map((line) => line.replace(/^\s*-\s+/, "").trim())
        .filter(Boolean);
    }
  }
  return out;
}

export function parseCaddyfile(text) {
  const out = {
    domain: "",
    secretPath: "",
    hasCfHeaderGuard: false,
    magpieCallerKey: "",
    magpieUpstream: "",
    magpieHubPath: "",
    tlsMode: "internal",
  };
  // Find active (non-commented) https:// site block that proxies to /mcp/magpie/hub
  const lines = text.split(/\r?\n/);
  const activeLines = lines.filter((l) => !l.trim().startsWith("#"));
  const activeText = activeLines.join("\n");

  const blocks = activeText.split(/(?=^https?:\/\/)/m);
  let targetBlock = blocks.find((b) => b.includes("/mcp/magpie/hub")) || activeText;

  const domainMatch = targetBlock.match(/^https?:\/\/([^\s{]+)/m);
  if (domainMatch) out.domain = domainMatch[1].trim();

  const pathMatch = targetBlock.match(/\bpath\s+\/([A-Za-z0-9._~/-]+)/);
  if (pathMatch) out.secretPath = pathMatch[1].trim();

  if (/\bheader\s+CF-Ray\b/i.test(targetBlock) && /\bheader\s+CF-Connecting-IP\b/i.test(targetBlock)) {
    out.hasCfHeaderGuard = true;
  }

  const authMatch = targetBlock.match(/header_up\s+Authorization\s+"Bearer\s+([^"]+)"/i);
  if (authMatch) out.magpieCallerKey = authMatch[1].trim();

  const proxyMatch = targetBlock.match(/reverse_proxy\s+([0-9a-zA-Z.:_-]+)/);
  if (proxyMatch) out.magpieUpstream = proxyMatch[1].trim();

  const rewriteMatch = targetBlock.match(/rewrite\s+\*\s+(\/[^\s]+)/);
  if (rewriteMatch) out.magpieHubPath = rewriteMatch[1].trim();

  if (!/\btls\s+internal\b/.test(targetBlock)) {
    out.tlsMode = "auto";
  }

  return out;
}

export function importLocalSetup(currentConfig) {
  const detected = detectExistingLocalConfigs();
  const next = normalizeRuntimePaths(currentConfig);
  const imported = [];

  if (detected.legacyDdnsYaml && fs.existsSync(detected.legacyDdnsYaml)) {
    const parsed = parseDdnsGoYaml(fs.readFileSync(detected.legacyDdnsYaml, "utf8"));
    if (parsed.apiToken) next.cloudflare.apiToken = parsed.apiToken;
    if (parsed.ipv6Mode) next.ddns.ipv6Mode = parsed.ipv6Mode;
    if (parsed.netInterface) next.ddns.netInterface = parsed.netInterface;
    if (parsed.cmd) next.ddns.cmd = parsed.cmd;
    if (parsed.probeUrls) next.ddns.probeUrls = parsed.probeUrls;
    if (parsed.domains.length) {
      const proxiedEntry = parsed.domains.find((d) => /proxied=true/i.test(d)) || parsed.domains[0];
      const [host, qs = ""] = proxiedEntry.split("?");
      next.cloudflare.domain = host.trim();
      next.cloudflare.proxied = !/proxied=false/i.test(qs);
      next.cloudflare.extraDomains = parsed.domains.filter((d) => d !== proxiedEntry);
    }
    imported.push({ type: "ddns-go", source: detected.legacyDdnsYaml });
  }

  if (detected.legacyCaddyfile && fs.existsSync(detected.legacyCaddyfile)) {
    const parsed = parseCaddyfile(fs.readFileSync(detected.legacyCaddyfile, "utf8"));
    if (parsed.domain) next.cloudflare.domain = parsed.domain;
    if (parsed.secretPath) next.gateway.secretPath = parsed.secretPath;
    if (parsed.magpieCallerKey) next.gateway.magpieCallerKey = parsed.magpieCallerKey;
    if (parsed.magpieUpstream) next.gateway.magpieUpstream = parsed.magpieUpstream;
    if (parsed.magpieHubPath) next.gateway.magpieHubPath = parsed.magpieHubPath;
    next.gateway.tlsMode = parsed.tlsMode;
    next.gateway.authMode = parsed.hasCfHeaderGuard ? "hidden_path_cf" : "hidden_path";
    imported.push({ type: "caddy", source: detected.legacyCaddyfile });
  }

  if (!next.gateway.magpieCallerKey) {
    const k = readMagpieCallerKey();
    if (k) next.gateway.magpieCallerKey = k;
  }

  const gwPort = readMagpieGatewayPort();
  if (!next.gateway.magpieUpstream) {
    next.gateway.magpieUpstream = `127.0.0.1:${gwPort}`;
  }

  next.importedFrom = imported.map((x) => x.source);
  next.updatedAt = new Date().toISOString();
  return { config: next, imported };
}

export function loadConfig() {
  const file = getConfigFilePath();
  if (!fs.existsSync(file)) {
    const base = defaultConfig();
    const detected = detectExistingLocalConfigs();
    // Auto-detect Magpie caller key & port without modifying external files
    const callerKey = readMagpieCallerKey();
    if (callerKey) base.gateway.magpieCallerKey = callerKey;
    base.gateway.magpieUpstream = `127.0.0.1:${readMagpieGatewayPort()}`;
    if (detected.legacyDdnsYaml || detected.legacyCaddyfile) {
      const { config } = importLocalSetup(base);
      saveConfig(config);
      return config;
    }
    const initialized = saveConfig(base);
    return initialized;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const normalized = normalizeRuntimePaths(raw);
    const runtime = getRuntimeLayout();
    normalized.ddns.configPath = runtime.ddnsYaml;
    normalized.gateway.caddyfilePath = runtime.caddyfile;
    normalized.gateway.caddyStorageDir = runtime.caddyStorageDir;
    const pathsChanged =
      raw?.ddns?.configPath !== runtime.ddnsYaml ||
      raw?.gateway?.caddyfilePath !== runtime.caddyfile ||
      raw?.gateway?.caddyStorageDir !== runtime.caddyStorageDir;
    if (pathsChanged) saveConfig(normalized);
    return normalized;
  } catch {
    return normalizeRuntimePaths(defaultConfig());
  }
}

export function saveConfig(cfg) {
  const file = getConfigFilePath();
  const runtime = getRuntimeLayout();
  const next = applySmartDefaults(cfg);
  next.ddns.configPath = runtime.ddnsYaml;
  next.gateway.caddyfilePath = runtime.caddyfile;
  next.gateway.caddyStorageDir = runtime.caddyStorageDir;
  next.updatedAt = new Date().toISOString();
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2), "utf8");
  fs.renameSync(`${file}.tmp`, file);
  return next;
}

export function buildEndpointInfo(cfg) {
  const domain = String(cfg?.cloudflare?.domain || "").trim();
  const authMode = cfg?.gateway?.authMode || "hidden_path_cf";
  const secretPath = String(cfg?.gateway?.secretPath || "").replace(/^\/+/, "");
  const usesPath = authMode === "hidden_path_cf" || authMode === "hidden_path" || authMode === "strict";
  const usesBearer = authMode === "bearer" || authMode === "strict";
  const url = domain
    ? `https://${domain}/${usesPath ? secretPath : "mcp"}`
    : "";

  return {
    url,
    domain,
    authMode,
    usesPath,
    usesBearer,
    requiresCloudflareProxy: authMode === "hidden_path_cf" || authMode === "strict",
    geminiCompatible: !usesBearer,
  };
}
