// Real-browser regression harness for Magpie's opaque-origin sandbox iframe.
// It starts an isolated temporary plugin server and drives headless Chrome via CDP
// using built-in WebSocket/fetch (Node >= 22), with no test-time npm install.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
].filter(Boolean);

function findChrome() {
  const found = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error("Chrome/Edge executable not found");
  return found;
}

function randomPort() {
  return 35000 + Math.floor(Math.random() * 12000);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectCdp(port) {
  let lastError;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
      const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch (err) {
      lastError = err;
    }
    await delay(100);
  }
  throw lastError || new Error("CDP page target not available");
}

class CdpSession {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const pending = this.pending.get(msg.id);
        if (!pending) return;
        this.pending.delete(msg.id);
        if (msg.error) pending.reject(new Error(msg.error.message || "CDP error"));
        else pending.resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }

  async open() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", () => reject(new Error("CDP websocket error")), { once: true });
    });
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch { /* ignore */ }
  }
}

async function readJson(url, headers = {}) {
  const response = await fetch(url, { headers });
  const data = await response.json();
  return { response, data };
}

function makeConfig() {
  return {
    cloudflare: {
      apiToken: "TEST_ONLY_TOKEN",
      domain: "browser-test.example",
      proxied: false,
      extraDomains: [],
    },
    ddns: {
      autoStart: false,
      ipv6Mode: "netInterface",
      netInterface: "Ethernet",
      intervalSeconds: 300,
    },
    gateway: {
      autoStart: false,
      authMode: "hidden_path_cf",
      tlsMode: "internal",
      secretPath: "TEST_ONLY_SECRET_PATH",
      caddyAdminAddr: "127.0.0.1:2019",
      magpieUpstream: "127.0.0.1:3425",
      magpieHubPath: "/mcp/magpie/hub",
      magpieCallerKey: "TEST_ONLY_CALLER_KEY",
    },
  };
}

async function main() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-bridge-browser-"));
  const dataDir = path.join(tempRoot, "data");
  const chromeProfile = path.join(tempRoot, "chrome-profile");
  const appPort = randomPort();
  const hostPort = randomPort();
  const debugPort = randomPort();
  const appUrl = `http://127.0.0.1:${appPort}/`;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify(makeConfig(), null, 2), "utf8");
  const tempMagpieDir = path.join(tempRoot, "magpie-config");
  fs.mkdirSync(tempMagpieDir, { recursive: true });
  const tempLibrary = {
    mcpHub: true,
    mcp: [
      {
        name: "desktop-commander",
        transport: "stdio",
        command: "cmd",
        args: ["/c", "desktop-commander"],
        env: {},
        startupTimeout: 60,
        callTimeout: 120,
      },
      {
        name: "serena",
        transport: "stdio",
        command: "uvx",
        args: ["-p", "3.13", "serena-agent", "start-mcp-server"],
        env: {},
        startupTimeout: 60,
        callTimeout: 120,
      },
    ],
  };
  fs.writeFileSync(path.join(tempMagpieDir, "library.json"), JSON.stringify(tempLibrary, null, 2), "utf8");
  process.env.MCP_BRIDGE_DATA_DIR = dataDir;
  process.env.MAGPIE_CONFIG_DIR = tempMagpieDir;
  process.env.MCP_BRIDGE_HOME = path.join(tempRoot, "home");
  process.env.MCP_BRIDGE_LEGACY_DDNS_YAML = "";
  process.env.MCP_BRIDGE_LEGACY_CADDYFILE = "";
  process.env.MCP_BRIDGE_BOOTSTRAP_MCP = "0";
  process.env.MAGPIE_BIN = "";
  const { startServer } = await import("../lib/server.mjs");
  const server = await startServer({ port: appPort, autoHost: false, warmLegacy: false, bootstrapMcp: false });
  const hostPage = `<!doctype html><meta charset="utf-8"><title>Magpie Sandbox Harness</title>
<style>html,body,#frame{margin:0;width:100%;height:100%;border:0}</style>
<iframe id="frame" src="${appUrl}" sandbox="allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads"></iframe>`;
  const hostServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(hostPage);
  });
  await new Promise((resolve, reject) => {
    hostServer.once("error", reject);
    hostServer.listen(hostPort, "127.0.0.1", resolve);
  });

  const chrome = spawn(
    findChrome(),
    [
      "--headless=new",
      "--disable-gpu",
      "--disable-site-isolation-trials",
      "--disable-features=IsolateOrigins,site-per-process",
      "--no-first-run",
      "--no-default-browser-check",
      "--autoplay-policy=no-user-gesture-required",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${chromeProfile}`,
      "about:blank",
    ],
    { stdio: "ignore", windowsHide: true },
  );
  let cdp;
  try {
    const wsUrl = await connectCdp(debugPort);
    cdp = new CdpSession(wsUrl);
    await cdp.open();
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Network.enable");
    await cdp.send("Page.enable");
    await cdp.send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
    cdp.ws.addEventListener("message", async (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.method !== "Target.attachedToTarget") return;
      try {
        await cdp.send("Runtime.enable", {}, msg.params.sessionId);
        await cdp.send("Log.enable", {}, msg.params.sessionId);
        await cdp.send("Network.enable", {}, msg.params.sessionId);
        await cdp.send("Page.enable", {}, msg.params.sessionId);
      } catch (err) {
        console.error("attach init error", err.message);
      }
    });
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${hostPort}/` });

    let contextId = null;
    let frameId = null;
    let sessionId = null;
    for (let attempt = 0; attempt < 100 && !contextId; attempt += 1) {
      const contexts = cdp.events.filter((event) => event.method === "Runtime.executionContextCreated");
      for (const event of contexts) {
        const ctx = event.params?.context;
        if (!ctx?.id) continue;
        try {
          const probe = await cdp.send("Runtime.evaluate", {
            expression: "document.querySelector('#badge-ipv6') ? 'bridge-ui' : ((document.querySelector('#frame') || document.body) ? 'host-ui' : 'other')",
            contextId: ctx.id,
            returnByValue: true,
          }, event.sessionId);
          if (probe.result?.value === "bridge-ui") {
            contextId = ctx.id;
            frameId = ctx.auxData?.frameId || null;
            sessionId = event.sessionId;
            break;
          }
        } catch { /* context may have been destroyed */ }
      }
      if (!contextId) await delay(100);
    }
    if (!contextId) throw new Error("Sandboxed iframe execution context not found");

    const evaluate = async (expression) => {
      const result = await cdp.send("Runtime.evaluate", {
        expression,
        contextId,
        returnByValue: true,
        awaitPromise: true,
      }, sessionId);
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.text || "Runtime.evaluate failed");
      }
      return result.result?.value;
    };

    await evaluate(`(() => {
      const frame = document.querySelector("#frame");
      if (frame) frame.src = "/_magpie/service/";
    })()`);

    let uiState = null;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      uiState = await evaluate(`(() => ({
        ready: document.readyState,
        badgeIpv6: document.querySelector("#badge-ipv6")?.textContent || "",
        ipv6: document.querySelector("#val-ipv6")?.textContent || "",
        ddnsBadge: document.querySelector("#badge-ddns")?.textContent || "",
        ddnsInfo: document.querySelector("#val-ddns-info")?.textContent || "",
        caddyBadge: document.querySelector("#badge-caddy")?.textContent || "",
        caddyInfo: document.querySelector("#val-caddy-info")?.textContent || "",
        endpointReady: /^https:\\/\\/[^/\\s]+\\/.+/.test(document.querySelector("#val-endpoint-url")?.textContent || ""),
        activeTab: document.querySelector(".tab.active")?.dataset?.tab || ""
      }))()`);
      if (
        uiState?.ready === "complete" &&
        uiState.badgeIpv6 !== "检测中" &&
        uiState.ddnsBadge !== "检查中" &&
        uiState.caddyBadge !== "检查中" &&
        uiState.ddnsInfo !== "PID: —" &&
        uiState.caddyInfo !== "PID: —" &&
        uiState.endpointReady
      ) {
        break;
      }
      await delay(250);
    }
    if (
      !uiState ||
      uiState.badgeIpv6 === "检测中" ||
      uiState.ddnsBadge === "检查中" ||
      uiState.caddyBadge === "检查中" ||
      uiState.ddnsInfo === "PID: —" ||
      uiState.caddyInfo === "PID: —" ||
      !uiState.endpointReady
    ) {
      throw new Error(`UI stayed on placeholders: ${JSON.stringify(uiState)}`);
    }
    await evaluate(`!document.querySelector('.tab[data-tab="settings"]').click()`);
    await delay(200);
    const tabAfter = await evaluate(`document.querySelector(".tab.active")?.dataset?.tab || ""`);
    const detailsDefault = await evaluate(`(() => {
      const details = document.querySelector("#advanced-settings");
      if (!details) return { exists: false };
      const initiallyOpen = details.open;
      const summary = details.querySelector("summary");
      if (summary) summary.click();
      return { exists: true, initiallyOpen, openAfterClick: details.open };
    })()`);
    if (!detailsDefault.exists || detailsDefault.initiallyOpen || !detailsDefault.openAfterClick) {
      throw new Error(`Advanced settings details behavior is wrong: ${JSON.stringify(detailsDefault)}`);
    }
    await evaluate(`!document.querySelector('.tab[data-tab="overview"]').click()`);
    const refreshClicked = await evaluate(`(() => {
      const button = document.querySelector("#btn-refresh");
      if (!button) return false;
      button.click();
      return true;
    })()`);
    if (tabAfter !== "settings" || !refreshClicked) throw new Error("Tab or refresh click did not respond");

    await evaluate(`!document.querySelector('.tab[data-tab="mcp"]').click()`);
    let mcpState = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      mcpState = await evaluate(`(() => ({
        activeTab: document.querySelector(".tab.active")?.dataset?.tab || "",
        cards: document.querySelectorAll("#mcp-grid .mcp-card").length,
        versionLines: document.querySelectorAll("#mcp-grid .mcp-version-line").length,
        hasCheckButton: Boolean(document.querySelector("#btn-check-updates")),
        hasInstallButton: Boolean(document.querySelector('#mcp-grid button[data-act="install"]'))
      }))()`);
      if (mcpState?.activeTab === "mcp" && mcpState.cards > 0 && mcpState.versionLines > 0 && mcpState.hasCheckButton) break;
      await delay(150);
    }
    if (!mcpState || mcpState.cards === 0 || mcpState.versionLines !== mcpState.cards || !mcpState.hasCheckButton) {
      throw new Error(`MCP page did not render versions/cards: ${JSON.stringify(mcpState)}`);
    }

    await evaluate(`!document.querySelector('#mcp-grid button[data-act="config"]').click()`);
    let modalReady = null;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      modalReady = await evaluate(`(() => {
        const modal = document.querySelector("#mcp-config-modal");
        if (!modal || modal.classList.contains("hidden")) return null;
        return {
          title: document.querySelector("#mcp-config-title")?.textContent || "",
          command: document.querySelector("#mcp-cfg-command")?.value || "",
          hasNative: !document.querySelector("#mcp-cfg-native-wrap")?.classList.contains("hidden"),
          saveButton: Boolean(document.querySelector("#btn-save-mcp-config")),
          restartButton: Boolean(document.querySelector("#btn-save-restart-mcp")),
          toast: document.querySelector("#toast")?.textContent || "",
          configButtons: document.querySelectorAll('#mcp-grid button[data-act="config"]').length
        };
      })()`);
      if (modalReady?.command && modalReady.saveButton && modalReady.restartButton) break;
      await delay(150);
    }
    if (!modalReady || !modalReady.command || !modalReady.saveButton || !modalReady.restartButton) {
      throw new Error(`MCP config modal did not open/populate: ${JSON.stringify(modalReady)} state=${JSON.stringify(mcpState)}`);
    }
    await evaluate(`document.querySelector("#btn-close-mcp-config")?.click()`);
    await evaluate(`document.querySelector('#mcp-grid button[data-act="config"]')?.click()`);
    let modalReady2 = null;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      modalReady2 = await evaluate(`(() => {
        const modal = document.querySelector("#mcp-config-modal");
        if (!modal || modal.classList.contains("hidden")) return null;
        return { command: document.querySelector("#mcp-cfg-command")?.value || "" };
      })()`);
      if (modalReady2?.command) break;
      await delay(100);
    }
    if (!modalReady2?.command) throw new Error("MCP config modal did not reopen for mounted card");
    await evaluate(`document.querySelector("#btn-close-mcp-config")?.click()`);

    const errors = cdp.events
      .filter((event) => {
        if (event.method === "Runtime.exceptionThrown") return true;
        if (event.method === "Log.entryAdded" && ["error", "warning"].includes(event.params?.entry?.level)) {
          const text = String(event.params?.entry?.text || "");
          return !/favicon|DevTools/i.test(text);
        }
        if (event.method === "Network.loadingFailed") {
          const text = String(event.params?.errorText || "");
          return !/ERR_ABORTED|favicon/i.test(text);
        }
        return false;
      })
      .map((event) => JSON.stringify(event.params || {}));
    if (errors.length) throw new Error(`Browser console/network errors: ${errors.join(" | ")}`);

    const html = await fetch(appUrl).then((r) => r.text());
    const token = (html.match(/name="mcp-bridge-token" content="([^"]+)"/) || [])[1];
    const status = await readJson(`${appUrl}api/status`, { "x-mcp-bridge-token": token, Origin: "null" });
    if (status.response.status !== 200) throw new Error(`/api/status returned ${status.response.status}`);
    if (typeof status.data.ddns?.running !== "boolean" || typeof status.data.caddy?.running !== "boolean") {
      throw new Error("/api/status did not include lifecycle state");
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: "isolated",
          iframeSandbox: "allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads",
          browserErrors: 0,
          cspOrCorsBlocks: 0,
          appScriptExecuted: true,
          rendered: {
            ipv6Badge: uiState.badgeIpv6,
            ddnsBadge: uiState.ddnsBadge,
            ddnsInfo: uiState.ddnsInfo,
            caddyBadge: uiState.caddyBadge,
            caddyInfo: uiState.caddyInfo,
            endpointReady: uiState.endpointReady,
          },
          tabSwitch: tabAfter,
          refreshClick: refreshClicked,
          advancedDetails: detailsDefault,
          mcp: { ...mcpState, modal: modalReady, modalReopen: modalReady2 },
        },
        null,
        2,
      ),
    );
  } finally {
    cdp?.close();
    try { chrome.kill(); } catch { /* ignore */ }
    await new Promise((resolve) => hostServer.close(resolve)).catch(() => {});
    try { await server.close(); } catch { /* ignore */ }
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exit(1);
});
