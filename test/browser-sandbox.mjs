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
      {
        name: "ssh-mcp",
        transport: "stdio",
        command: "cmd",
        args: ["/c", "ssh-mcp-server", "--config-file", path.join(tempRoot, "home", ".ssh-mcp-server", "servers.json")],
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
    const switches = await evaluate(`(() => {
      const proxied = document.querySelector("#cf-proxied");
      const ddns = document.querySelector("#ddns-autostart");
      const gateway = document.querySelector("#gateway-autostart");
      if (!proxied || !ddns || !gateway) return null;
      const before = { proxied: proxied.checked, autostart: ddns.checked };
      proxied.click();
      ddns.click();
      const independent = { ddns: ddns.checked, gateway: gateway.checked };
      gateway.click();
      const after = { proxied: proxied.checked, autostart: ddns.checked && gateway.checked };
      proxied.click();
      ddns.click();
      gateway.click();
      return {
        before,
        independent,
        after,
        restored: { proxied: proxied.checked, autostart: ddns.checked && gateway.checked },
      };
    })()`);
    if (!switches || switches.before.proxied === switches.after.proxied || switches.before.autostart === switches.after.autostart
      || !switches.independent.ddns || switches.independent.gateway
      || switches.before.proxied !== switches.restored.proxied || switches.before.autostart !== switches.restored.autostart) {
      throw new Error(`Switch controls did not toggle exclusively through their inputs: ${JSON.stringify(switches)}`);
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
        hasSshCard: Array.from(document.querySelectorAll("#mcp-grid .mcp-card")).some((card) => card.textContent.includes("SSH MCP Server")),
        sshVersion: document.querySelector('[data-version-name="ssh-mcp"]')?.textContent || "",
        hasCheckButton: Boolean(document.querySelector("#btn-check-updates")),
        hasInstallButton: Boolean(document.querySelector('#mcp-grid button[data-act="install"]'))
      }))()`);
      if (mcpState?.activeTab === "mcp" && mcpState.cards > 0 && mcpState.versionLines > 0 && mcpState.hasCheckButton) break;
      await delay(150);
    }
    if (!mcpState || mcpState.cards === 0 || mcpState.versionLines !== mcpState.cards || !mcpState.hasCheckButton || !mcpState.hasSshCard) {
      throw new Error(`MCP page did not render versions/cards: ${JSON.stringify(mcpState)}`);
    }
    const mcpFilters = await evaluate(`(() => {
      const search = document.querySelector("#mcp-search");
      const all = document.querySelector('#mcp-status-filters [data-status="all"]');
      const total = document.querySelectorAll("#mcp-grid .mcp-card").length;
      if (!search || !all) return { ok: false };
      search.value = "ssh";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      const searchCards = [...document.querySelectorAll("#mcp-grid .mcp-card")];
      const searchOk = searchCards.length > 0 && searchCards.every((card) => /ssh/i.test(card.textContent));
      search.value = "";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      const mounted = document.querySelector('#mcp-status-filters [data-status="mounted"]');
      const updates = document.querySelector('#mcp-status-filters [data-status="updates"]');
      mounted.click();
      const mountedOk = [...document.querySelectorAll("#mcp-grid .mcp-card")].every((card) => /已挂载路由|已暂停/.test(card.textContent));
      updates.click();
      const updatesOk = [...document.querySelectorAll("#mcp-grid .mcp-card")].every((card) => /有更新/.test(card.textContent));
      all.click();
      return { ok: searchOk && mountedOk && updatesOk, total, restored: document.querySelectorAll("#mcp-grid .mcp-card").length };
    })()`);
    if (!mcpFilters.ok || mcpFilters.restored !== mcpFilters.total) {
      throw new Error(`MCP search/status filters failed: ${JSON.stringify(mcpFilters)}`);
    }

    // Deterministic rendering checks for the version line and update button rules.
    const versionDisplay = await evaluate(`(() => {
      const original = state.mcp;
      const fixture = structuredClone(original);
      const byName = Object.fromEntries(fixture.items.map((item) => [item.name, item]));
      const cases = [
        { name: "desktop-commander", mounted: true, version: { status: "update-available", localVersion: "0.3.0", remoteVersion: "0.4.0" } },
        { name: "ssh-mcp", mounted: true, version: { status: "installed", localVersion: "2.0.3", remoteVersion: "" } },
        { name: "filesystem", mounted: true, version: { status: "on-demand", localVersion: "", remoteVersion: "2.0.0" } },
        { name: "cua", mounted: true, version: { status: "unknown", localVersion: "", remoteVersion: "0.90.0" } },
        { name: "memory", mounted: true, version: { status: "on-demand", localVersion: "", remoteVersion: "" } },
        { name: "serena", mounted: false, version: { status: "not-installed", localVersion: "", remoteVersion: "2.2.0" } },
      ];
      for (const entry of cases) {
        const item = byName[entry.name];
        item.mounted = entry.mounted;
        item.version = entry.version;
      }
      state.mcp = fixture;
      renderMcp();
      const read = (name) => {
        const line = document.querySelector('[data-version-name="' + name + '"]');
        const card = line?.closest(".mcp-card");
        return {
          text: (line?.textContent || "").replace(/\\s+/g, " ").trim(),
          status: line?.querySelector("[data-version-status]")?.dataset.versionStatus || "",
          label: line?.querySelector("[data-version-status]")?.textContent || "",
          update: [...(card?.querySelectorAll('button[data-act="update"]') || [])].map((button) => button.textContent.trim()),
        };
      };
      const out = Object.fromEntries(cases.map((entry) => [entry.name, read(entry.name)]));
      state.mcp = original;
      renderMcp();
      return out;
    })()`);
    const sameUpdateButton = versionDisplay.filesystem.update.length === 1 && versionDisplay.filesystem.update[0] === "拉取最新"
      && versionDisplay.cua.update.length === 1 && versionDisplay.cua.update[0] === "拉取最新"
      && versionDisplay["desktop-commander"].update.length === 1 && versionDisplay["desktop-commander"].update[0] === "一键更新";
    if (!versionDisplay["desktop-commander"].text.includes("当前 0.3.0 → 远端 0.4.0")
      || !versionDisplay["ssh-mcp"].text.includes("当前 2.0.3") || versionDisplay["ssh-mcp"].text.includes("→")
      || versionDisplay["ssh-mcp"].update.length !== 0
      || !versionDisplay.filesystem.text.includes("按需运行 → 远端 2.0.0") || versionDisplay.filesystem.label !== "按需运行"
      || !versionDisplay.cua.text.includes("当前版本未检测到 → 远端 0.90.0") || versionDisplay.cua.label !== "版本未知"
      || !versionDisplay.memory.text.includes("按需运行（首次调用自动拉取）") || versionDisplay.memory.update.length !== 0
      || !versionDisplay.serena.text.includes("当前版本未检测到 → 远端 2.2.0") || versionDisplay.serena.update.length !== 0
      || !sameUpdateButton) {
      throw new Error(`MCP version line/update button rendering is wrong: ${JSON.stringify(versionDisplay)}`);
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
    await evaluate(`document.querySelector("#btn-cancel-mcp-config")?.click()`);
    const sshConfigButton = await evaluate(`(() => {
      const card = Array.from(document.querySelectorAll("#mcp-grid .mcp-card"))
        .find((el) => el.textContent.includes("SSH MCP Server"));
      const button = card?.querySelector('button[data-act="config"]');
      if (!button) return false;
      button.click();
      return true;
    })()`);
    let sshModal = null;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      sshModal = await evaluate(`(() => {
        const modal = document.querySelector("#mcp-config-modal");
        if (!modal || modal.classList.contains("hidden")) return null;
        return {
          title: document.querySelector("#mcp-config-title")?.textContent || "",
          args: document.querySelector("#mcp-cfg-args")?.value || "",
          nativeVisible: !document.querySelector("#mcp-cfg-native-wrap")?.classList.contains("hidden"),
          nativeLabel: document.querySelector("#mcp-cfg-native-label")?.textContent || "",
          nativeValue: document.querySelector("#mcp-cfg-native")?.value || ""
        };
      })()`);
      if (sshModal?.title.includes("SSH MCP Server") && sshModal.nativeVisible) break;
      await delay(120);
    }
    if (!sshConfigButton || !sshModal || !sshModal.nativeVisible || !sshModal.args.includes("--config-file")
      || !sshModal.nativeLabel.includes("servers.json") || !sshModal.nativeValue.includes("example.internal")) {
      throw new Error(`SSH MCP config modal is wrong: ${JSON.stringify(sshModal)}`);
    }
    await evaluate(`document.querySelector("#btn-cancel-mcp-config")?.click()`);
    await evaluate(`document.querySelector('#mcp-grid .mcp-card button[data-act="config"]')?.click()`);
    await delay(250);
    const modalTrap = await evaluate(`(() => {
      const transport = document.querySelector("#mcp-cfg-transport");
      const command = document.querySelector("#mcp-cfg-command");
      const url = document.querySelector("#mcp-cfg-url");
      const before = {
        commandDisabled: command.disabled,
        urlDisabled: url.disabled,
        commandInactive: command.closest(".field").classList.contains("is-inactive"),
        urlInactive: url.closest(".field").classList.contains("is-inactive"),
      };
      transport.value = "http";
      transport.dispatchEvent(new Event("change", { bubbles: true }));
      const httpState = {
        commandDisabled: command.disabled,
        urlDisabled: !url.disabled,
        commandInactive: command.closest(".field").classList.contains("is-inactive"),
        urlInactive: !url.closest(".field").classList.contains("is-inactive"),
      };
      transport.value = "stdio";
      transport.dispatchEvent(new Event("change", { bubbles: true }));
      document.querySelector("#btn-cancel-mcp-config")?.click();
      return {
        before,
        httpState,
        closed: document.querySelector("#mcp-config-modal")?.classList.contains("hidden"),
        restored: transport.value === "stdio" && !command.disabled && url.disabled
          && !command.closest(".field").classList.contains("is-inactive")
          && url.closest(".field").classList.contains("is-inactive"),
      };
    })()`);
    if (!modalTrap.before.urlDisabled || modalTrap.before.commandDisabled || modalTrap.before.commandInactive
      || !modalTrap.before.urlInactive || !modalTrap.httpState.commandInactive
      || !modalTrap.httpState.urlInactive || !modalTrap.closed || !modalTrap.restored) {
      throw new Error(`MCP config modal fields/cancel are wrong: ${JSON.stringify(modalTrap)}`);
    }

    for (const viewport of [{ width: 1280, height: 900, name: "desktop" }, { width: 390, height: 844, name: "mobile" }]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      }, sessionId);
      await evaluate(`!document.querySelector('.tab[data-tab="settings"]').click()`);
      const layout = await evaluate(`(() => {
        const target = document.querySelector("#openbox-autostart")?.closest(".switch-row");
        const rect = target.getBoundingClientRect();
        const tabs = document.querySelector(".tabs");
        return {
          viewportWidth: window.innerWidth,
          documentWidth: document.documentElement.scrollWidth,
          tabsWidth: Math.round(tabs.getBoundingClientRect().width),
          tabsScrollWidth: tabs.scrollWidth,
          switchHeight: rect.height,
          switchVisible: rect.width > 0 && rect.height >= 40,
          horizontalOverflow: [...document.querySelectorAll("body *")].some((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.right > window.innerWidth + 1;
          }),
        };
      })()`);
      if (layout.horizontalOverflow) {
        layout.offenders = await evaluate(`(() => {
          return [...document.querySelectorAll("body *")].map((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.right > window.innerWidth + 1
              ? { tag: el.tagName, id: el.id, cls: el.className, right: Math.round(r.right), width: Math.round(r.width) }
              : null;
          }).filter(Boolean).slice(0, 12);
        })()`);
      }
      if (layout.documentWidth > layout.viewportWidth + 1 || !layout.switchVisible
        || layout.tabsScrollWidth > layout.tabsWidth + 1 || layout.horizontalOverflow) {
        throw new Error(`Responsive layout overflow at ${viewport.name}: ${JSON.stringify(layout)}`);
      }
      const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, sessionId);
      fs.mkdirSync(path.join(repoRoot, "test-output"), { recursive: true });
      fs.writeFileSync(path.join(repoRoot, "test-output", `ui-${viewport.name}.png`), Buffer.from(shot.data, "base64"));
      await evaluate(`!document.querySelector('.tab[data-tab="mcp"]').click()`);
      if (viewport.name === "desktop") {
        await delay(100);
        const mcpShot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, sessionId);
        fs.writeFileSync(path.join(repoRoot, "test-output", "ui-mcp.png"), Buffer.from(mcpShot.data, "base64"));
        await evaluate(`!document.querySelector('.tab[data-tab="overview"]').click()`);
        await delay(100);
        const overviewShot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, sessionId);
        fs.writeFileSync(path.join(repoRoot, "test-output", "ui-overview.png"), Buffer.from(overviewShot.data, "base64"));
        await evaluate(`!document.querySelector('.tab[data-tab="mcp"]').click()`);
      }
      const mcpLayout = await evaluate(`(() => {
        const card = document.querySelector("#mcp-grid .mcp-card");
        const actions = card.querySelector(".mcp-action-row");
        return {
          documentWidth: document.documentElement.scrollWidth,
          viewportWidth: window.innerWidth,
          cardWidth: card.getBoundingClientRect().width,
          actionButtons: [...actions.querySelectorAll("button")].map((b) => Math.round(b.getBoundingClientRect().height)),
        };
      })()`);
      if (mcpLayout.documentWidth > mcpLayout.viewportWidth + 1
        || mcpLayout.actionButtons.some((h) => h < 28)) {
        throw new Error(`MCP controls overflow/touch target too small at ${viewport.name}: ${JSON.stringify(mcpLayout)}`);
      }
    }
    await cdp.send("Emulation.clearDeviceMetricsOverride", {}, sessionId);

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
    const overviewRes = await readJson(`${appUrl}api/mcp/overview`, { "x-mcp-bridge-token": token, Origin: "null" });
    if (overviewRes.response.status !== 200) throw new Error(`/api/mcp/overview returned ${overviewRes.response.status}`);
    const mountedVersions = Object.fromEntries(
      (overviewRes.data.items || [])
        .filter((item) => ["desktop-commander", "serena", "ssh-mcp"].includes(item.name))
        .map((item) => [item.name, { mounted: item.mounted, status: item.version?.status || "", localVersion: item.version?.localVersion || "" }]),
    );
    if (Object.keys(mountedVersions).length !== 3
      || Object.values(mountedVersions).some((entry) => !entry.mounted || !entry.status || entry.status === "not-installed")) {
      throw new Error(`Mounted MCP overview is wrong: ${JSON.stringify(mountedVersions)}`);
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
          switches,
          mcp: { ...mcpState, modal: modalReady, modalReopen: modalReady2 },
          versionDisplay,
          mcpFilters,
          mountedVersions,
          modalTrap,
          responsive: true,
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
