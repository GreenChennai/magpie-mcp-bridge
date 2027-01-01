import os from "node:os";
import { execCommand } from "./cmd-exec.mjs";

const PROBE_CACHE_TTL_MS = 30_000;
const probeCache = new Map();
const probeInflight = new Map();
let probeGeneration = 0;

export function isPublicIpv6(addr) {
  const ip = String(addr || "").toLowerCase().split("%")[0].trim();
  if (!ip || !ip.includes(":")) return false;
  if (ip === "::1" || ip === "::") return false;
  // Link-local fe80::/10
  if (/^fe[89ab][0-9a-f]:/.test(ip)) return false;
  // Unique local fc00::/7 (fc.. or fd..)
  if (/^f[cd][0-9a-f]{2}:/.test(ip)) return false;
  // Multicast ff00::/8
  if (/^ff/.test(ip)) return false;
  // Global unicast 2000::/3 (2000..3fff)
  return /^[23][0-9a-f]{3}:/.test(ip);
}

export function listIpv6Interfaces() {
  const ifaces = os.networkInterfaces();
  const result = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!Array.isArray(entries)) continue;
    const publicV6 = entries
      .filter((e) => !e.internal && (e.family === "IPv6" || e.family === 6) && isPublicIpv6(e.address))
      .map((e) => e.address);
    const anyV6 = entries
      .filter((e) => !e.internal && (e.family === "IPv6" || e.family === 6))
      .map((e) => e.address);
    if (publicV6.length || anyV6.length) {
      result.push({
        name,
        publicIpv6: publicV6,
        allIpv6: anyV6,
      });
    }
  }
  result.sort((a, b) => b.publicIpv6.length - a.publicIpv6.length);
  return result;
}

export function buildWindowsIpv6Command(interfaceName) {
  const escaped = String(interfaceName || "以太网").replace(/'/g, "''");
  return `$ip = Get-NetIPAddress -AddressFamily IPv6 -InterfaceAlias '${escaped}' -ErrorAction SilentlyContinue | Where-Object { $_.AddressState -eq 'Preferred' -and $_.PrefixOrigin -eq 'RouterAdvertisement' -and $_.SuffixOrigin -eq 'Link' -and $_.IPAddress -notlike 'fe80*' } | Select-Object -First 1 -ExpandProperty IPAddress; if ($ip) { $ip }`;
}

function probeCacheKey(cfg) {
  return JSON.stringify([
    cfg?.ddns?.ipv6Mode || "",
    cfg?.ddns?.netInterface || "",
    cfg?.ddns?.cmd || "",
    cfg?.ddns?.probeUrls || "",
  ]);
}

function interfaceResult(cfg, interfaces = listIpv6Interfaces()) {
  const preferred = cfg?.ddns?.netInterface
    ? interfaces.find((item) => item.name === cfg.ddns.netInterface)
    : null;
  const selected = preferred?.publicIpv6.length
    ? preferred
    : interfaces.find((item) => item.publicIpv6.length);
  return selected
    ? { ipv6: selected.publicIpv6[0], source: `interface:${selected.name}`, interfaces }
    : { ipv6: "", source: "none", interfaces };
}

export function clearIpv6ProbeCache() {
  probeGeneration += 1;
  probeCache.clear();
  probeInflight.clear();
}

async function runProbe(cfg) {
  const generation = probeGeneration;
  const interfaces = listIpv6Interfaces();
  let detected = "";
  let source = "none";

  // 1. If Windows + cmd mode + configured cmd, try running it
  if (process.platform === "win32" && cfg?.ddns?.ipv6Mode === "cmd" && cfg?.ddns?.cmd) {
    try {
      const { stdout } = await execCommand(
        "powershell.exe",
        ["-NoProfile", "-Command", cfg.ddns.cmd],
        { timeout: 5000, windowsHide: true },
      );
      const line = stdout.trim().split(/\r?\n/).find((l) => isPublicIpv6(l.trim()));
      if (line) {
        detected = line.trim();
        source = "cmd";
      }
    } catch { /* fall through */ }
  }

  // 2. Local interface lookup
  if (!detected) {
    const preferred = cfg?.ddns?.netInterface
      ? interfaces.find((i) => i.name === cfg.ddns.netInterface)
      : null;
    if (preferred && preferred.publicIpv6.length) {
      detected = preferred.publicIpv6[0];
      source = `interface:${preferred.name}`;
    } else {
      const first = interfaces.find((i) => i.publicIpv6.length);
      if (first) {
        detected = first.publicIpv6[0];
        source = `interface:${first.name}`;
      }
    }
  }

  // 3. External URL fallback
  if (!detected) {
    const urls = String(cfg?.ddns?.probeUrls || "https://v6.ident.me")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const u of urls) {
      try {
        const res = await fetch(u, { signal: AbortSignal.timeout(4000) });
        if (res.ok) {
          const text = (await res.text()).trim();
          const match = text.match(/([0-9a-fA-F:]{6,39})/);
          if (match && isPublicIpv6(match[1])) {
            detected = match[1];
            source = `url:${u}`;
            break;
          }
        }
      } catch { /* try next */ }
    }
  }

  const result = {
    ipv6: detected,
    source,
    interfaces,
  };
  if (generation === probeGeneration) {
    probeCache.set(probeCacheKey(cfg), { at: Date.now(), value: result });
  }
  return result;
}

function cachedProbe(cfg) {
  const key = probeCacheKey(cfg);
  const hit = probeCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= PROBE_CACHE_TTL_MS) {
    probeCache.delete(key);
    return null;
  }
  return hit.value;
}

export async function probePublicIpv6(cfg, { fast = false, force = false } = {}) {
  const key = probeCacheKey(cfg);
  if (force) probeGeneration += 1;
  const generation = probeGeneration;
  if (!force) {
    const cached = cachedProbe(cfg);
    if (cached) return cached;
    if (fast) {
      const quick = interfaceResult(cfg);
      if (!probeInflight.has(key)) {
        const pending = runProbe(cfg).catch(() => {}).finally(() => {
          if (probeInflight.get(key) === pending) probeInflight.delete(key);
        });
        probeInflight.set(key, pending);
      }
      return quick;
    }
    if (probeInflight.has(key)) return probeInflight.get(key);
  }
  const pending = runProbe(cfg).catch(() => interfaceResult(cfg)).finally(() => {
    if (probeInflight.get(key) === pending) probeInflight.delete(key);
  });
  probeInflight.set(key, pending);
  const value = await pending;
  return generation === probeGeneration ? value : interfaceResult(cfg);
}

export async function verifyCloudflareToken(apiToken, domain = "") {
  const token = String(apiToken || "").trim();
  if (!token) {
    return { ok: false, error: "Cloudflare API Token 不能为空" };
  }
  try {
    const verifyRes = await fetch("https://api.cloudflare.com/client/v4/user/tokens/verify", {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    const verifyJson = await verifyRes.json();
    if (!verifyRes.ok || !verifyJson?.success) {
      const msg = verifyJson?.errors?.[0]?.message || `HTTP ${verifyRes.status}`;
      return { ok: false, error: `Token 校验失败: ${msg}` };
    }

    let zoneInfo = null;
    if (domain) {
      const parts = domain.trim().toLowerCase().split(".");
      // Try parent zones from subdomain up to apex domain
      for (let i = 0; i <= Math.max(0, parts.length - 2); i++) {
        const candidate = parts.slice(i).join(".");
        const zRes = await fetch(
          `https://api.cloudflare.com/client/v4/zones?name=${encodeURIComponent(candidate)}`,
          {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(8000),
          },
        );
        const zJson = await zRes.json();
        if (zRes.ok && zJson?.success && Array.isArray(zJson.result) && zJson.result.length > 0) {
          zoneInfo = {
            id: zJson.result[0].id,
            name: zJson.result[0].name,
            status: zJson.result[0].status,
          };
          break;
        }
      }
    }

    return {
      ok: true,
      tokenStatus: verifyJson.result?.status || "active",
      zone: zoneInfo,
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}
