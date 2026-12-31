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
} from "./config.mjs";
import { probePublicIpv6, buildWindowsIpv6Command, verifyCloudflareToken } from "./ipv6.mjs";
import { ddnsManager, generateDdnsGoYaml } from "./ddns.mjs";
import { caddyManager, generateCaddyfile } from "./caddy.mjs";
import {
  getMcpOverview,
  setMagpieMcpRouter,
  installAndMountMcp,
  toggleMcp,
  removeMcp,
  installStarterPack,
} from "./magpie-mcp.mjs";
import { detectExistingLocalConfigs } from "./paths.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "ui");
const TOKEN_HEADER = "x-mcp-bridge-token";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
};

function maskSecret(val) {
  const s = String(val || "");
  if (!s) return "";
  if (s.length <= 8) return "••••••••";
  return `${s.slice(0, 4)}••••••••${s.slice(-4)}`;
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

export async function startServer(opts = {}) {
  const port = Number(opts.port) || 3489;
  const sessionToken = crypto.randomBytes(24).toString("hex");
  const allowedHosts = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
  ]);

  function hostAllowed(req) {
    const h = String(req.headers.host || "").toLowerCase();
    return allowedHosts.has(h) || h.startsWith("127.0.0.1:") || h.startsWith("localhost:");
  }

  function tokenValid(req) {
    const got = Buffer.from(String(req.headers[TOKEN_HEADER] || ""));
    const want = Buffer.from(sessionToken);
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!hostAllowed(req)) {
        return sendJson(res, 403, { error: "Forbidden host" });
      }

      const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const pathname = url.pathname;

      if (pathname === "/api/ping") {
        return sendJson(res, 200, { ok: true, service: "magpie-mcp-bridge", port });
      }

      if (pathname.startsWith("/api/")) {
        if (!tokenValid(req)) {
          return sendJson(res, 403, { error: "Session token invalid, please reload", reload: true });
        }

        const cfg = loadConfig();

        if (req.method === "GET" && pathname === "/api/status") {
          const [ddns, caddy, ipv6] = await Promise.all([
            ddnsManager.getStatus(cfg),
            caddyManager.getStatus(cfg),
            probePublicIpv6(cfg),
          ]);
          const mcp = getMcpOverview();
          const detectedLocal = detectExistingLocalConfigs();
          return sendJson(res, 200, {
            ddns,
            caddy,
            ipv6,
            endpoint: buildEndpointInfo(cfg),
            routerEnabled: mcp.routerEnabled,
            mountedMcpCount: mcp.items.filter((i) => i.enabled).length + mcp.extraMounted.filter((e) => e.enabled).length,
            detectedLocal,
            platform: process.platform,
          });
        }

        if (req.method === "GET" && pathname === "/api/config") {
          return sendJson(res, 200, {
            config: cfg,
            endpoint: buildEndpointInfo(cfg),
            detectedLocal: detectExistingLocalConfigs(),
          });
        }

        if (req.method === "POST" && pathname === "/api/config") {
          const body = await readJsonBody(req);
          const next = saveConfig(body.config || body);
          const actions = [];
          if (body.applyServices) {
            try {
              ddnsManager.writeConfig(next);
              actions.push("ddns-go.yaml updated");
              const ds = await ddnsManager.getStatus(next);
              if (ds.running) {
                await ddnsManager.restart(next);
                actions.push("ddns-go restarted");
              }
            } catch (e) {
              actions.push(`ddns-go: ${e.message}`);
            }
            try {
              caddyManager.writeConfig(next);
              actions.push("Caddyfile updated");
              const cs = await caddyManager.getStatus(next);
              if (cs.running) {
                await caddyManager.reload(next);
                actions.push("caddy reloaded");
              }
            } catch (e) {
              actions.push(`caddy: ${e.message}`);
            }
          }
          return sendJson(res, 200, {
            ok: true,
            config: next,
            endpoint: buildEndpointInfo(next),
            actions,
          });
        }

        if (req.method === "POST" && pathname === "/api/config/import-local") {
          const { config: importedCfg, imported } = importLocalSetup(cfg);
          const saved = saveConfig(importedCfg);
          return sendJson(res, 200, {
            ok: true,
            imported,
            config: saved,
            endpoint: buildEndpointInfo(saved),
          });
        }

        if (req.method === "POST" && pathname === "/api/config/rotate-secret") {
          const body = await readJsonBody(req);
          const target = body.target || "secretPath";
          if (target === "clientBearerToken") {
            cfg.gateway.clientBearerToken = generateBearerToken();
          } else {
            cfg.gateway.secretPath = generateSecretPath(32);
          }
          const saved = saveConfig(cfg);
          return sendJson(res, 200, {
            ok: true,
            config: saved,
            endpoint: buildEndpointInfo(saved),
          });
        }

        if (req.method === "GET" && pathname === "/api/preview-configs") {
          const safeCfg = structuredClone(cfg);
          safeCfg.cloudflare.apiToken = maskSecret(safeCfg.cloudflare.apiToken);
          safeCfg.gateway.magpieCallerKey = maskSecret(safeCfg.gateway.magpieCallerKey);
          safeCfg.gateway.clientBearerToken = maskSecret(safeCfg.gateway.clientBearerToken);
          return sendJson(res, 200, {
            ddnsYaml: generateDdnsGoYaml(safeCfg),
            caddyfile: generateCaddyfile(safeCfg),
          });
        }

        if (req.method === "POST" && pathname === "/api/cloudflare/verify") {
          const body = await readJsonBody(req);
          const token = body.apiToken || cfg.cloudflare.apiToken;
          const domain = body.domain || cfg.cloudflare.domain;
          const result = await verifyCloudflareToken(token, domain);
          return sendJson(res, 200, result);
        }

        if (req.method === "POST" && pathname === "/api/ipv6/probe") {
          const body = await readJsonBody(req);
          const probe = await probePublicIpv6(cfg);
          const recommendedCmd = body.netInterface
            ? buildWindowsIpv6Command(body.netInterface)
            : probe.interfaces[0]
              ? buildWindowsIpv6Command(probe.interfaces[0].name)
              : "";
          return sendJson(res, 200, { ...probe, recommendedCmd });
        }

        // DDNS-GO lifecycle
        if (req.method === "POST" && pathname === "/api/ddns/start") {
          return sendJson(res, 200, { ok: true, status: await ddnsManager.start(cfg) });
        }
        if (req.method === "POST" && pathname === "/api/ddns/stop") {
          return sendJson(res, 200, { ok: true, status: await ddnsManager.stop(cfg) });
        }
        if (req.method === "POST" && pathname === "/api/ddns/restart") {
          return sendJson(res, 200, { ok: true, status: await ddnsManager.restart(cfg) });
        }
        if (req.method === "POST" && pathname === "/api/ddns/download") {
          const dl = await ddnsManager.downloadBinary();
          cfg.ddns.binaryPath = dl.binaryPath;
          saveConfig(cfg);
          return sendJson(res, 200, { ok: true, ...dl, status: await ddnsManager.getStatus(cfg) });
        }

        // Caddy lifecycle
        if (req.method === "POST" && pathname === "/api/caddy/start") {
          return sendJson(res, 200, { ok: true, status: await caddyManager.start(cfg) });
        }
        if (req.method === "POST" && pathname === "/api/caddy/stop") {
          return sendJson(res, 200, { ok: true, status: await caddyManager.stop(cfg) });
        }
        if (req.method === "POST" && pathname === "/api/caddy/restart") {
          return sendJson(res, 200, { ok: true, status: await caddyManager.restart(cfg) });
        }
        if (req.method === "POST" && pathname === "/api/caddy/reload") {
          return sendJson(res, 200, { ok: true, status: await caddyManager.reload(cfg) });
        }
        if (req.method === "POST" && pathname === "/api/caddy/download") {
          const dl = await caddyManager.downloadBinary();
          cfg.gateway.caddyBinaryPath = dl.binaryPath;
          saveConfig(cfg);
          return sendJson(res, 200, { ok: true, ...dl, status: await caddyManager.getStatus(cfg) });
        }

        // Local Magpie Hub health check
        if (req.method === "POST" && pathname === "/api/health/test-hub") {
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
        if (req.method === "GET" && pathname === "/api/mcp/overview") {
          return sendJson(res, 200, getMcpOverview());
        }
        if (req.method === "POST" && pathname === "/api/mcp/router") {
          const body = await readJsonBody(req);
          await setMagpieMcpRouter(Boolean(body.enabled));
          return sendJson(res, 200, { ok: true, overview: getMcpOverview() });
        }
        if (req.method === "POST" && pathname === "/api/mcp/install") {
          const body = await readJsonBody(req);
          const result = await installAndMountMcp(body.id, { ensureRouter: true });
          return sendJson(res, 200, { ok: true, result, overview: getMcpOverview() });
        }
        if (req.method === "POST" && pathname === "/api/mcp/toggle") {
          const body = await readJsonBody(req);
          await toggleMcp(body.name, Boolean(body.enabled));
          return sendJson(res, 200, { ok: true, overview: getMcpOverview() });
        }
        if (req.method === "POST" && pathname === "/api/mcp/remove") {
          const body = await readJsonBody(req);
          await removeMcp(body.name);
          return sendJson(res, 200, { ok: true, overview: getMcpOverview() });
        }
        if (req.method === "POST" && pathname === "/api/mcp/starter-pack") {
          const results = await installStarterPack();
          return sendJson(res, 200, { ok: true, results, overview: getMcpOverview() });
        }

        if (req.method === "GET" && pathname === "/api/logs") {
          const merged = [...ddnsManager.logs, ...caddyManager.logs].sort((a, b) =>
            a.ts.localeCompare(b.ts),
          );
          return sendJson(res, 200, { logs: merged.slice(-200) });
        }

        return sendJson(res, 404, { error: "Unknown API route" });
      }

      // Static UI files
      const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const safePath = path.normalize(path.join(UI_DIR, rel));
      if (!safePath.startsWith(UI_DIR) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("Not found");
      }

      const ext = path.extname(safePath);
      const mime = MIME[ext] || "application/octet-stream";

      if (rel === "index.html") {
        let html = fs.readFileSync(safePath, "utf8");
        html = html.replace("__SESSION_TOKEN__", sessionToken);
        res.writeHead(200, {
          "Content-Type": mime,
          "Cache-Control": "no-store",
        });
        return res.end(html);
      }

      res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-cache" });
      fs.createReadStream(safePath).pipe(res);
    } catch (err) {
      sendJson(res, 500, { error: err?.message || String(err) });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve({
        listening: true,
        port,
        server,
        token: sessionToken,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}
