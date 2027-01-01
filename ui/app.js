const TOKEN = document.querySelector('meta[name="mcp-bridge-token"]')?.content || "";
const qs = new URLSearchParams(location.search);
const APP_BASE_URL = new URL(".", document.baseURI || location.href);
const API_BASE = new URL("api/", APP_BASE_URL).href;

function apiUrl(path) {
  return API_BASE + String(path || "").replace(/^\/+/, "").replace(/^api\//, "");
}

// Apply Magpie theme & design tokens passed from page/boot.js
(() => {
  const theme = qs.get("theme");
  if (theme === "dark" || theme === "light") {
    document.documentElement.setAttribute("data-theme", theme);
  }
  const rawTokens = qs.get("tokens");
  if (rawTokens) {
    try {
      const tokens = JSON.parse(decodeURIComponent(escape(atob(rawTokens))));
      const root = document.documentElement.style;
      if (tokens.bg) root.setProperty("--bg", tokens.bg);
      if (tokens.surface) root.setProperty("--surface", tokens.surface);
      if (tokens.fg) root.setProperty("--fg", tokens.fg);
      if (tokens.muted) root.setProperty("--muted", tokens.muted);
      if (tokens.border) root.setProperty("--border", tokens.border);
      if (tokens.accent) root.setProperty("--accent", tokens.accent);
    } catch { /* ignore invalid tokens */ }
  }
})();

const $ = (id) => document.getElementById(id);

let state = {
  status: null,
  config: null,
  mcp: null,
  activeCat: "all",
  activeStatus: "all",
  mcpSearch: "",
  loadedAt: { status: 0, mcp: 0 },
  loading: { status: null, mcp: null },
  loadSequence: { status: 0, mcp: 0 },
  busy: false,
};

function toast(msg, ms = 3200) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  el.setAttribute("role", "status");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove("show"), ms);
}

function setBusy(button, busy, busyLabel = "处理中…") {
  if (!button) return;
  if (busy) {
    if (!button.dataset.label) button.dataset.label = button.textContent.trim();
    button.textContent = busyLabel;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
  } else {
    if (button.dataset.label) button.textContent = button.dataset.label;
    delete button.dataset.label;
    button.disabled = false;
    button.removeAttribute("aria-busy");
  }
}

async function api(path, opts = {}) {
  const res = await fetch(apiUrl(path), {
    method: opts.method || "GET",
    headers: {
      "Content-Type": "application/json",
      "x-mcp-bridge-token": TOKEN,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (data.reload) location.reload();
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function renderSummary() {
  const status = state.status;
  const mcp = state.mcp;
  const router = status?.routerEnabled ?? mcp?.routerEnabled;
  const routerEl = $("dot-router");
  if (routerEl) {
    routerEl.className = `status-dot ${router === undefined ? "" : router ? "ok" : "warn"}`;
    $("summary-router").textContent = router === undefined ? "路由检查中" : router ? "路由已开启" : "路由已关闭";
  }
  const mounted = status?.mountedMcpCount ?? (mcp
    ? mcp.items.filter((item) => item.enabled).length + (mcp.extraMounted || []).filter((item) => item.enabled).length
    : undefined);
  const mcpDot = $("dot-mcp");
  if (mcpDot) mcpDot.className = `status-dot ${mounted === undefined ? "" : mounted > 0 ? "ok" : "off"}`;
  if ($("summary-mcp") && mounted !== undefined) $("summary-mcp").textContent = `${mounted} 个 MCP 在线`;
  if ($("tab-mcp-count") && mcp) {
    const activeMounted = mcp.items.filter((item) => item.enabled).length + (mcp.extraMounted || []).filter((item) => item.enabled).length;
    $("tab-mcp-count").textContent = `${activeMounted}/${mcp.items.length + (mcp.extraMounted || []).length}`;
  }
}

// Tabs
document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => {
      t.classList.remove("active");
      t.setAttribute("aria-selected", "false");
    });
    document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    btn.setAttribute("aria-selected", "true");
    $(`panel-${btn.dataset.tab}`)?.classList.add("active");
    if (btn.dataset.tab === "logs") loadLogs();
    if (btn.dataset.tab === "mcp") {
      renderMcp();
      if (!state.mcp || Date.now() - state.loadedAt.mcp > 15_000) void loadMcp({ silent: true });
    }
    if (btn.dataset.tab === "overview" && state.status && Date.now() - state.loadedAt.status > 15_000) {
      void loadStatus({ silent: true });
    }
  });
});

function renderStatus() {
  const s = state.status;
  if (!s) return;
  const statusView = s.refreshing
    ? {
        ...s,
        ddns: s.ddns?.refreshing ? s.ddns : { ...s.ddns, refreshing: true },
        caddy: s.caddy?.refreshing ? s.caddy : { ...s.caddy, refreshing: true },
      }
    : s;

  // IPv6
  const v6Badge = $("badge-ipv6");
  if (s.ipv6?.ipv6) {
    $("val-ipv6").classList.remove("skeleton-text");
    v6Badge.textContent = "已获取";
    v6Badge.className = "badge ok";
    $("val-ipv6").textContent = s.ipv6.ipv6;
    $("val-ipv6-src").textContent = `来源: ${s.ipv6.source}`;
  } else {
    $("val-ipv6").classList.remove("skeleton-text");
    v6Badge.textContent = "未检测到公网 IPv6";
    v6Badge.className = "badge warn";
    $("val-ipv6").textContent = "未检测到";
    $("val-ipv6-src").textContent = "请检查宽带 IPv6 或网卡设置";
  }

  renderEngine("ddns", statusView.ddns, s.runtime);
  renderEngine("caddy", statusView.caddy, s.runtime);
  if (s.runtimeDir) $("runtime-dir-label").textContent = s.runtimeDir;
  renderLegacyState(s.legacySummary);
  renderEndpoint();
  renderServiceActions(statusView);
  renderSummary();
}

function renderServiceActions(s) {
  const setState = (button, show) => {
    if (!button) return;
    button.classList.toggle("hidden", !show);
    button.disabled = !show || state.busy;
  };
  const running = (service) => !service?.refreshing && service?.running === true;
  const ddns = s.ddns || {};
  const caddy = s.caddy || {};
  const ddnsRefreshing = Boolean(ddns.refreshing);
  const caddyRefreshing = Boolean(caddy.refreshing);
  setState($("btn-ddns-start"), !ddnsRefreshing && !running(ddns));
  setState($("btn-ddns-stop"), running(ddns));
  setState($("btn-ddns-restart"), running(ddns));
  if ($("btn-ddns-stop")) $("btn-ddns-stop").title = ddns.managed ? "停止由插件托管的 DDNS-GO" : "检测到外部进程时不会直接停止，请先接管";
  setState($("btn-ddns-adopt"), !ddnsRefreshing && running(ddns) && (ddns.externalPids || []).length > 0);
  setState($("btn-ddns-dl"), !ddnsRefreshing && !ddns.binaryFound);
  setState($("btn-caddy-start"), !caddyRefreshing && !running(caddy));
  setState($("btn-caddy-stop"), running(caddy));
  setState($("btn-caddy-restart"), running(caddy));
  setState($("btn-caddy-reload"), running(caddy));
  if ($("btn-caddy-stop")) $("btn-caddy-stop").title = caddy.managed ? "停止由插件托管的 Caddy" : "检测到外部进程时不会直接停止，请先接管";
  if ($("btn-caddy-reload")) $("btn-caddy-reload").title = caddy.managed ? "热重载当前托管的 Caddy 配置" : "外部 Caddy 不能被本插件重载，请先接管";
  setState($("btn-caddy-adopt"), !caddyRefreshing && running(caddy) && (caddy.externalPids || []).length > 0);
  setState($("btn-caddy-dl"), !caddyRefreshing && !caddy.binaryFound);
}

function renderEngine(key, service, runtime) {
  const isDdns = key === "ddns";
  const badge = $(isDdns ? "badge-ddns" : "badge-caddy");
  const info = $(isDdns ? "val-ddns-info" : "val-caddy-info");
  const engine = $(isDdns ? "val-ddns-engine" : "val-caddy-engine");
  const errBox = $(isDdns ? "ws-ddns-error" : "ws-caddy-error");
  const adoptBtn = $(isDdns ? "btn-ddns-adopt" : "btn-caddy-adopt");
  const downloadBtn = $(isDdns ? "btn-ddns-dl" : "btn-caddy-dl");
  if (!service) return;

  const externalCount = (service.externalPids || []).length;
  const coexistence = Boolean(service.coexistence);
  if (service.refreshing || service.known === false) {
    badge.textContent = "检查中";
    badge.className = "badge";
    info.classList.remove("skeleton-text");
    badge.classList.remove("skeleton-text");
    info.classList.add("skeleton-text");
    info.textContent = "正在确认运行状态";
    engine.textContent = runtime ? `运行时: ${runtime}` : "";
    engine.classList.toggle("hidden", !runtime);
    errBox.textContent = "";
    adoptBtn.classList.add("hidden");
    for (const id of isDdns
      ? ["btn-ddns-start", "btn-ddns-stop", "btn-ddns-restart"]
      : ["btn-caddy-start", "btn-caddy-stop", "btn-caddy-restart", "btn-caddy-reload"]) {
      $(id)?.classList.add("hidden");
    }
    downloadBtn.classList.toggle("hidden", Boolean(service.binaryFound));
    return;
  }
  badge.classList.remove("skeleton-text");
  let label = "已停止";
  let cls = "warn";
  if (service.running) {
    label = service.managed && (externalCount || coexistence) ? "混合运行" : service.managed ? "Magpie 托管" : "外部运行";
    cls = service.managed && !externalCount && !coexistence ? "ok" : "warn";
  }
  badge.textContent = label;
  badge.className = `badge ${cls}`;

  const parts = [];
  if (service.managed) parts.push(`托管 PID ${service.managedPid || service.pid || "—"}`);
  if (externalCount) parts.push(`外部 PID ${service.externalPids.join(", ")}`);
  if (!parts.length && service.binaryFound) parts.push("就绪");
  info.textContent = service.binaryFound ? parts.join(" · ") : `未找到 ${isDdns ? "ddns-go" : "caddy"} 二进制文件`;
  info.classList.remove("skeleton-text");
  engine.textContent = runtime ? `运行时: ${runtime}` : "";
  engine.classList.toggle("hidden", !runtime);
  downloadBtn.classList.toggle("hidden", Boolean(service.binaryFound));

  adoptBtn.title = externalCount ? `将停止 PID ${service.externalPids.join(", ")} 并改用插件 runtime 配置后重新启动` : "";

  const message = service.lastError || service.message || "";
  errBox.textContent = message;
  errBox.className = `small status-note ${service.lastError ? "err" : "warn"} ${message ? "" : "hidden"}`;
}

function renderLegacyState(summary) {
  if (!summary) return;
  const card = $("legacy-card");
  const badge = $("badge-legacy");
  card.classList.remove("hidden");
  if (summary.pending) {
    badge.textContent = "后台检测中";
    badge.className = "badge";
    $("legacy-summary").textContent = "遗留托管检测在后台执行，不会阻塞页面和配置加载。";
    return;
  }
  badge.textContent = summary.detected ? "发现独立托管" : "未发现";
  badge.className = `badge ${summary.detected ? "warn" : "ok"}`;
  $("legacy-summary").textContent = summary.detected
    ? `独立治理项 ${summary.labels.join(" · ")}`
    : "未检测到独立的 ddns-go / caddy 服务、计划任务或进程";
}

async function loadLegacyDetails() {
  try {
    const legacy = await api("/system/legacy");
    const lines = [];
    for (const svc of legacy.services || []) {
      lines.push(`[Windows 服务] ${svc.name} | ${svc.state} | ${svc.startMode} | ${svc.startName} | PID ${svc.processId || "—"}`);
      lines.push(`  ${svc.pathName}`);
    }
    for (const task of legacy.scheduledTasks || []) {
      lines.push(`[计划任务] ${task.taskPath || "\\"}${task.taskName} | ${task.state} | ${task.runLevel || ""}`);
      lines.push(`  ${task.actions}`);
    }
    for (const [name, list] of Object.entries(legacy.processes || {})) {
      for (const proc of list) {
        lines.push(`[进程] ${name} PID ${proc.pid} | 父 PID ${proc.parentPid || "—"} | 身份 ${proc.owner || "未知"}`);
        lines.push(`  ${proc.commandLine}`);
      }
    }
    for (const warning of legacy.warnings || []) lines.push(`[检测警告] ${warning}`);
    $("legacy-details").textContent = lines.length ? lines.join("\n") : "无独立托管条目";
    renderLegacyState({
      detected: Boolean(legacy.legacyDetected),
      labels: [
        ...(legacy.services || []).map((x) => `service:${x.name}`),
        ...(legacy.scheduledTasks || []).map((x) => `task:${x.taskName}`),
        ...Object.values(legacy.processes || {}).flat().map((x) => `pid:${x.pid}`),
      ],
    });
  } catch (err) {
    $("legacy-details").textContent = `检测失败: ${err.message}`;
  }
}
/* endpoint */
function renderEndpoint() {
  const s = state.status;
  if (!s) return;
  const ep = s.endpoint || {};
  $("val-endpoint-url").textContent = ep.url || "请先在「Cloudflare 与鉴权设置」中填写域名";
  const pills = [];
  if (ep.geminiCompatible) pills.push(`<span class="badge ok">Gemini 网页端直连兼容</span>`);
  else pills.push(`<span class="badge warn">需 Bearer Header（适合支持自定义头的客户端）</span>`);
  if (ep.requiresCloudflareProxy) pills.push(`<span class="badge accent">CF 边缘代理头校验已开启</span>`);
  pills.push(`<span class="badge ${s.routerEnabled ? "ok" : "warn"}">Magpie 路由: ${s.routerEnabled ? "已开启" : "未开启"}</span>`);
  pills.push(`<span class="badge">已挂载 MCP: ${s.mountedMcpCount} 个</span>`);
  $("endpoint-pills").innerHTML = pills.join("");

  // Client snippet
  const snippetObj = {
    mcpServers: {
      "magpie-home-hub": {
        url: ep.url || "https://mcp.example.com/<secret-path>",
        ...(ep.usesBearer ? { headers: { Authorization: "Bearer <your-client-bearer-token>" } } : {}),
      },
    },
  };
  $("val-client-snippet").textContent = JSON.stringify(snippetObj, null, 2);
}

function populateSettingsForm() {
  const cfg = state.config;
  if (!cfg) return;
  $("cf-token").value = cfg.cloudflare?.apiToken || "";
  $("cf-domain").value = cfg.cloudflare?.domain || "";
  $("cf-proxied").checked = cfg.cloudflare?.proxied !== false;
  $("cf-extra-domains").value = (cfg.cloudflare?.extraDomains || []).join("\n");

  $("ddns-ipv6-mode").value = cfg.ddns?.ipv6Mode || "cmd";
  $("ddns-interval").value = cfg.ddns?.intervalSeconds || 300;
  $("ddns-autostart").checked = Boolean(cfg.ddns?.autoStart);
  const openbox = $("openbox-autostart");
  if (openbox) openbox.checked = Boolean(cfg.ddns?.autoStart && cfg.gateway?.autoStart);
  $("ddns-cmd").value = cfg.ddns?.cmd || "";
  $("ddns-bin").value = cfg.ddns?.binaryPath || "";
  $("ddns-yaml").value = cfg.ddns?.configPath || "";
  $("ddns-web-port").value = cfg.ddns?.webPort || 9876;
  $("ddns-disable-webui").checked = cfg.ddns?.disableWebUI !== false;

  populateInterfaceOptions();

  $("gw-auth-mode").value = cfg.gateway?.authMode || "hidden_path_cf";
  $("gw-tls-mode").value = cfg.gateway?.tlsMode || "internal";
  $("gateway-autostart").checked = Boolean(cfg.gateway?.autoStart);
  $("gw-secret-path").value = cfg.gateway?.secretPath || "";
  $("gw-client-bearer").value = cfg.gateway?.clientBearerToken || "";
  $("gw-upstream").value = cfg.gateway?.magpieUpstream || "127.0.0.1:3425";
  $("gw-hub-path").value = cfg.gateway?.magpieHubPath || "/mcp/magpie/hub";
  $("gw-caller-key").value = cfg.gateway?.magpieCallerKey || "";
  $("gw-caddy-bin").value = cfg.gateway?.caddyBinaryPath || "";
  $("gw-caddyfile").value = cfg.gateway?.caddyfilePath || "";
  $("gw-admin-addr").value = cfg.gateway?.caddyAdminAddr || "127.0.0.1:2019";
  $("gw-storage-dir").value = cfg.gateway?.caddyStorageDir || "";
}

function populateInterfaceOptions() {
  const cfg = state.config;
  const ifaceSelect = $("ddns-iface");
  if (!cfg || !ifaceSelect) return;
  const ifaces = state.status?.ipv6?.interfaces || [];
  const savedIface = cfg.ddns?.netInterface || "";
  const names = new Set(ifaces.map((i) => i.name));
  if (savedIface) names.add(savedIface);
  ifaceSelect.innerHTML = `<option value="">自动选择</option>` +
    [...names].map((name) => `<option value="${escapeHtml(name)}" ${name === savedIface ? "selected" : ""}>${escapeHtml(name)}</option>`).join("");
}

function readSettingsForm() {
  const autoStart = Boolean($("ddns-autostart").checked && $("gateway-autostart").checked);
  const extraDomains = $("cf-extra-domains")
    .value.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    cloudflare: {
      apiToken: $("cf-token").value.trim(),
      domain: $("cf-domain").value.trim(),
      proxied: $("cf-proxied").checked,
      extraDomains,
    },
    ddns: {
      autoStart,
      ipv6Mode: $("ddns-ipv6-mode").value,
      netInterface: $("ddns-iface").value,
      intervalSeconds: Number($("ddns-interval").value) || 300,
      cmd: $("ddns-cmd").value.trim(),
      binaryPath: $("ddns-bin").value.trim(),
      configPath: $("ddns-yaml").value.trim(),
      probeUrls: state.config?.ddns?.probeUrls || "https://myip6.ipip.net,https://speed.neu6.edu.cn/getIP.php,https://v6.ident.me",
      webPort: Number($("ddns-web-port").value) || 9876,
      disableWebUI: $("ddns-disable-webui").checked,
    },
    gateway: {
      autoStart,
      authMode: $("gw-auth-mode").value,
      tlsMode: $("gw-tls-mode").value,
      secretPath: $("gw-secret-path").value.trim(),
      clientBearerToken: $("gw-client-bearer").value.trim(),
      magpieUpstream: $("gw-upstream").value.trim() || "127.0.0.1:3425",
      magpieHubPath: $("gw-hub-path").value.trim() || "/mcp/magpie/hub",
      magpieCallerKey: $("gw-caller-key").value.trim(),
      caddyBinaryPath: $("gw-caddy-bin").value.trim(),
      caddyfilePath: $("gw-caddyfile").value.trim(),
      caddyAdminAddr: $("gw-admin-addr").value.trim() || "127.0.0.1:2019",
      caddyStorageDir: $("gw-storage-dir").value.trim(),
    },
  };
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderMcp() {
  const m = state.mcp;
  if (!m) return;

  const rBadge = $("badge-router");
  rBadge.textContent = m.routerEnabled ? "路由已开启 (/mcp/magpie/hub)" : "路由未开启";
  rBadge.className = `badge ${m.routerEnabled ? "ok" : "warn"}`;
  $("btn-toggle-router").textContent = m.routerEnabled ? "关闭路由" : "开启 Magpie MCP 路由";
  $("btn-toggle-router").classList.toggle("btn-danger", m.routerEnabled);

  // Runtimes
  const rt = m.runtimes || {};
  const rtItems = [
    ["Magpie CLI", Boolean(rt.magpie)],
    ["Node / npx", Boolean(rt.npx)],
    ["uvx (Python)", Boolean(rt.uvx)],
    ["Desktop Commander", Boolean(rt.desktopCommander)],
    ["Cua Driver", Boolean(rt.cuaDriver)],
    ["SSH MCP", Boolean(rt.sshMcpServer)],
  ];
  $("runtime-bar").innerHTML = rtItems
    .map(([name, ok]) => `<span class="badge ${ok ? "ok" : "warn"}">${name}: ${ok ? "就绪" : "未安装"}</span>`)
    .join("");

  // Category pills
  const pills = [{ id: "all", title: "全部推荐" }, ...m.categories];
  $("cat-pills").innerHTML = pills
    .map(
      (c) =>
        `<button class="cat-pill ${state.activeCat === c.id ? "active" : ""}" data-cat="${c.id}">${escapeHtml(c.title)}</button>`,
    )
    .join("");
  $("cat-pills").querySelectorAll(".cat-pill").forEach((b) => {
    b.addEventListener("click", () => {
      state.activeCat = b.dataset.cat;
      renderMcp();
    });
  });

  // Grid
  const query = state.mcpSearch.trim().toLowerCase();
  const filtered = m.items.filter((item) => {
    const categoryOk = state.activeCat === "all" || item.category === state.activeCat;
    const statusOk = state.activeStatus === "all"
      || (state.activeStatus === "mounted" && item.mounted)
      || (state.activeStatus === "updates" && item.version?.status === "update-available");
    const haystack = `${item.displayName || ""} ${item.name || ""} ${item.description || ""} ${item.updateSource?.package || ""} ${item.runtime || ""}`.toLowerCase();
    return categoryOk && statusOk && (!query || haystack.includes(query));
  });
  $("mcp-summary").textContent = `${filtered.length} 个服务 · ${filtered.filter((i) => i.mounted).length} 个已挂载`;
  $("mcp-status-filters")?.querySelectorAll("[data-status]").forEach((button) => {
    button.classList.toggle("active", button.dataset.status === state.activeStatus);
  });
  renderSummary();
  $("mcp-grid").innerHTML = filtered
    .map((item) => {
      const srcBadge =
        item.source === "magpie-market"
          ? `<span class="badge accent">Magpie 市场自带</span>`
          : `<span class="badge warn">本地一键部署</span>`;
      const coreBadge = item.starterPack ? `<span class="badge ok">Gemini 控机核心</span>` : "";
      const nativeHint = item.nativeConfig?.supported
        ? item.nativeConfig.exists
          ? item.nativeConfig.missingKeys?.length
            ? `<div class="small status-note warn">本地原生配置缺少 ${escapeHtml(item.nativeConfig.missingKeys.join(", "))}，保存配置时会补齐</div>`
            : `<div class="small muted">本地原生配置已就绪</div>`
          : `<div class="small status-note warn">本地原生配置尚未创建，首次保存配置时会创建</div>`
        : "";
      const statusBadge = item.mounted
        ? item.enabled
          ? `<span class="badge ok">已挂载路由</span>`
          : `<span class="badge warn">已暂停</span>`
        : `<span class="badge">未挂载</span>`;

      const ver = item.version || {};
      const statusLabels = {
        "up-to-date": ["最新", "ok"],
        "update-available": ["有更新", "warn"],
        "not-installed": ["未安装", "warn"],
        "remote-managed": ["云端托管", "accent"],
        "unknown": ["版本未知", ""],
        "on-demand": ["按需运行", "accent"],
        installed: ["已安装", "ok"],
      };
      const [vLabel, vCls] = statusLabels[ver.status] || ["未检查", ""];
      const versionLine = ver.localVersion
        ? `当前 ${escapeHtml(ver.localVersion)}${ver.remoteVersion ? ` → 远端 ${escapeHtml(ver.remoteVersion)}` : ""}`
        : ver.remoteVersion
          ? `${ver.status === "on-demand" ? "按需运行" : "当前版本未检测到"} → 远端 ${escapeHtml(ver.remoteVersion)}`
          : ver.status === "on-demand"
            ? "按需运行（首次调用自动拉取）"
            : "当前版本未检测到";
      const versionBadge = `<span class="badge ${vCls}" data-version-status="${escapeHtml(ver.status || "")}">${vLabel}</span>`;
      const versionMeta = `<div class="mcp-version-line small muted" data-version-name="${escapeHtml(item.name)}">${versionLine} ${versionBadge}</div>`;

      const manageButtons = item.mounted
        ? `
          <button class="btn btn-sm" data-act="config" data-name="${escapeHtml(item.name)}">配置</button>
          <button class="btn btn-sm" data-act="restart" data-name="${escapeHtml(item.name)}">重启</button>
          ${item.hasUi ? `<button class="btn btn-sm" data-act="open-ui" data-name="${escapeHtml(item.name)}">打开界面</button>` : ""}
        `
        : "";
      const updateButton = ver.status === "update-available"
        ? `<button class="btn btn-primary btn-sm" data-act="update" data-name="${escapeHtml(item.name)}">一键更新</button>`
        : item.mounted && !ver.localVersion && ver.remoteVersion && (ver.status === "on-demand" || ver.status === "unknown")
          ? `<button class="btn btn-primary btn-sm" data-act="update" data-name="${escapeHtml(item.name)}">拉取最新</button>`
        : "";

      const actionButtons = item.mounted
        ? `
          <button class="btn btn-sm" data-act="toggle" data-name="${escapeHtml(item.name)}" data-enable="${!item.enabled}">
            ${item.enabled ? "暂停" : "启用"}
          </button>
          ${manageButtons}
          <button class="btn btn-danger btn-sm" data-act="remove" data-name="${escapeHtml(item.name)}">移除</button>
        `
        : `
          <button class="btn btn-primary btn-sm" data-act="install" data-id="${escapeHtml(item.id)}">
            ${item.source === "local-deploy" ? "一键部署并挂载" : "挂载到路由"}
          </button>
        `;

      return `
        <div class="mcp-card">
          <div class="mcp-card-top">
            <div class="mcp-title-row">
              <span class="mcp-name">${escapeHtml(item.displayName)}</span>
              ${statusBadge}
            </div>
            <p class="mcp-desc">${escapeHtml(item.description)}</p>
            <div class="mcp-tags">
              ${coreBadge}
              ${srcBadge}
              <span class="badge">${escapeHtml(item.runtime)}</span>
            </div>
            ${versionMeta}
            ${nativeHint}
          </div>
          <div class="mcp-actions">
            <div class="mcp-id-row">
              <span class="mono small muted">${escapeHtml(item.name)}</span>
            </div>
            ${updateButton ? `<div class="mcp-update-row">${updateButton}</div>` : ""}
            <div class="btn-row mcp-action-row">${actionButtons}</div>
          </div>
        </div>
      `;
    })
    .join("");

  $("mcp-grid").querySelectorAll("button[data-act]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const act = btn.dataset.act;
      setBusy(btn, true);
      try {
        if (act === "install") {
          toast(`正在部署并挂载 ${btn.dataset.id}，请稍候…`, 6000);
          const res = await api("/api/mcp/install", { method: "POST", body: { id: btn.dataset.id } });
          commitMcpState(res.overview);
          if (res.result?.status === "failed") {
            toast(`${btn.dataset.id} 未挂载成功：${res.result.error}`, 7000);
          } else {
            toast(`${btn.dataset.id} 已挂载到 Magpie MCP 路由`);
          }
        } else if (act === "toggle") {
          const enable = btn.dataset.enable === "true";
          const res = await api("/api/mcp/toggle", { method: "POST", body: { name: btn.dataset.name, enabled: enable } });
          commitMcpState(res.overview);
          toast(`${btn.dataset.name} 已${enable ? "启用" : "暂停"}`);
        } else if (act === "remove") {
          const res = await api("/api/mcp/remove", { method: "POST", body: { name: btn.dataset.name } });
          commitMcpState(res.overview);
          toast(`已从 Magpie 移除 ${btn.dataset.name}`);
        } else if (act === "check") {
          const res = await api("/api/mcp/check-updates", { method: "POST" });
          commitMcpState(res.overview);
          toast("版本检查完成");
        } else if (act === "update") {
          toast(`正在更新 ${btn.dataset.name}，请稍候…`, 8000);
          const res = await api("/api/mcp/update", { method: "POST", body: { name: btn.dataset.name } });
          commitMcpState(res.overview);
          toast(`${btn.dataset.name} 已更新${res.result?.restartError ? `（重启提示：${res.result.restartError}）` : "并刷新挂载"}`);
        } else if (act === "config") {
          await openMcpConfig(btn.dataset.name);
          return;
        } else if (act === "restart") {
          toast(`正在重启 ${btn.dataset.name}…`, 6000);
          const res = await api("/api/mcp/restart", { method: "POST", body: { name: btn.dataset.name } });
          commitMcpState(res.overview);
          toast(`${btn.dataset.name} 已重启`);
        } else if (act === "open-ui") {
          await api("/api/mcp/open-ui", { method: "POST", body: { name: btn.dataset.name } });
          toast(`已打开 ${btn.dataset.name} 界面`);
        }
        void loadStatus({ supersede: true });
      } catch (err) {
        toast(`操作失败: ${err.message}`, 5000);
      } finally {
        if (document.body.contains(btn)) setBusy(btn, false);
      }
    });
  });

  // Extra mounted servers
  const extraList = $("extra-mcp-list");
  if (m.extraMounted?.length) {
    $("extra-mcp-card").classList.remove("hidden");
    extraList.innerHTML = m.extraMounted
      .map(
        (e) =>
          `<div class="extra-item">
            <span class="badge ${e.enabled ? "ok" : ""}">${escapeHtml(e.name)} (${escapeHtml(e.transport)})</span>
            <button class="btn btn-sm" data-act="config" data-name="${escapeHtml(e.name)}">配置</button>
            <button class="btn btn-sm" data-act="restart" data-name="${escapeHtml(e.name)}">重启</button>
          </div>`,
      )
      .join("");
    extraList.querySelectorAll("button[data-act]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          if (btn.dataset.act === "config") {
            await openMcpConfig(btn.dataset.name);
          } else {
            const res = await api("/api/mcp/restart", { method: "POST", body: { name: btn.dataset.name } });
            commitMcpState(res.overview);
            toast(`${btn.dataset.name} 已重启`);
          }
        } catch (err) {
          toast(`操作失败: ${err.message}`, 5000);
        } finally {
          btn.disabled = false;
        }
      });
    });
  } else {
    $("extra-mcp-card").classList.add("hidden");
  }
}

let editingMcpName = "";

async function openMcpConfig(name) {
  const data = await api(`/api/mcp/config?name=${encodeURIComponent(name)}`);
  editingMcpName = name;
  $("mcp-config-title").textContent = `配置 · ${data.displayName || name}`;
  $("mcp-config-subtitle").textContent = `Magpie Library 路由挂载参数${data.native?.supported ? " + 本地原生配置" : ""}`;
  $("mcp-cfg-transport").value = data.mounted?.transport || "stdio";
  $("mcp-cfg-timeout").value = data.mounted?.timeout ?? "";
  $("mcp-cfg-call-timeout").value = data.mounted?.callTimeout ?? "";
  $("mcp-cfg-url").value = data.mounted?.url || "";
  $("mcp-cfg-command").value = data.mounted?.command || "";
  $("mcp-cfg-args").value = (data.mounted?.args || []).join("\n");
  $("mcp-cfg-env").value = JSON.stringify(data.mounted?.env || {}, null, 2);
  const nativeWrap = $("mcp-cfg-native-wrap");
  if (data.native?.supported) {
    nativeWrap.classList.remove("hidden");
    const note = data.native.notes ? ` — ${data.native.notes}` : "";
    $("mcp-cfg-native-label").textContent = `本地原生配置 · ${data.native.path}${data.native.exists ? "" : "（尚不存在，保存时创建）"}${note}`;
    $("mcp-cfg-native").value = data.native.content || "";
  } else {
    nativeWrap.classList.add("hidden");
    $("mcp-cfg-native").value = "";
  }
  $("mcp-cfg-status").textContent = "";
  $("mcp-cfg-status").className = "small status-note";
  syncMcpConfigFields();
  $("mcp-config-modal").classList.remove("hidden");
}

function syncMcpConfigFields() {
  const isHttp = $("mcp-cfg-transport").value === "http";
  $("mcp-cfg-url").disabled = !isHttp;
  $("mcp-cfg-command").disabled = isHttp;
  $("mcp-cfg-args").disabled = isHttp;
  $("mcp-cfg-url").closest(".field")?.classList.toggle("is-inactive", !isHttp);
  $("mcp-cfg-command").closest(".field")?.classList.toggle("is-inactive", isHttp);
  $("mcp-cfg-args").closest(".field")?.classList.toggle("is-inactive", isHttp);
}

function closeMcpConfig() {
  editingMcpName = "";
  $("mcp-config-modal").classList.add("hidden");
}

async function submitMcpConfig(restart) {
  if (!editingMcpName) return;
  let env;
  try {
    env = JSON.parse($("mcp-cfg-env").value || "{}");
  } catch (err) {
    $("mcp-cfg-status").textContent = `Env JSON 格式错误: ${err.message}`;
    $("mcp-cfg-status").className = "small status-note err";
    return;
  }
  const body = {
    name: editingMcpName,
    mounted: {
      transport: $("mcp-cfg-transport").value,
      command: $("mcp-cfg-command").value,
      args: $("mcp-cfg-args").value.split(/\r?\n/).filter((line) => line !== ""),
      env,
      timeout: $("mcp-cfg-timeout").value || null,
      callTimeout: $("mcp-cfg-call-timeout").value || null,
      url: $("mcp-cfg-url").value,
    },
  };
  if (!$("mcp-cfg-native-wrap").classList.contains("hidden")) {
    body.nativeContent = $("mcp-cfg-native").value;
  }
  setBusy($("btn-save-mcp-config"), true, "保存中…");
  setBusy($("btn-save-restart-mcp"), true, restart ? "保存并重启中…" : "保存中…");
  const targetName = editingMcpName;
  try {
    await api("/api/mcp/config", { method: "POST", body });
    if (restart) {
      const res = await api("/api/mcp/restart", { method: "POST", body: { name: targetName } });
      commitMcpState(res.overview);
    } else {
      state.loadSequence.mcp += 1;
      state.loading.mcp = null;
    }
    closeMcpConfig();
    renderMcp();
    toast(restart ? `${targetName} 已保存并重启` : "MCP 配置已保存");
  } catch (err) {
    $("mcp-cfg-status").textContent = `保存失败: ${err.message}`;
    $("mcp-cfg-status").className = "small status-note err";
  } finally {
    setBusy($("btn-save-mcp-config"), false);
    setBusy($("btn-save-restart-mcp"), false);
  }
}

async function loadStatus({ fresh = false, silent = false, supersede = false } = {}) {
  if (state.loading.status && !fresh && !supersede) return state.loading.status;
  const sequence = ++state.loadSequence.status;
  const pending = (async () => {
    const data = await api(fresh ? "/api/status?fresh=1" : "/api/status");
    if (sequence !== state.loadSequence.status) return null;
    state.status = data;
    state.loadedAt.status = Date.now();
    populateInterfaceOptions();
    renderStatus();
    if (data.refreshing && !fresh) {
      state.loading.status = null;
      setTimeout(() => {
        if (sequence === state.loadSequence.status) void loadStatus({ silent: true }).catch(() => {});
      }, 400);
    }
    return data;
  })();
  state.loading.status = pending;
  try {
    return await pending;
  } finally {
    if (state.loading.status === pending) state.loading.status = null;
  }
}

function commitStatusState(data) {
  if (!data) return;
  state.loadSequence.status += 1;
  state.loading.status = null;
  state.status = data;
  state.loadedAt.status = Date.now();
  populateInterfaceOptions();
  renderStatus();
}

async function loadConfig({ silent = false } = {}) {
  try {
    const res = await api("/api/config");
    state.config = res.config;
    populateSettingsForm();
    scheduleLegacyDetails(res.legacySummary);
  } catch (err) {
    if (!silent && state.config) toast(`读取配置失败: ${err.message}`);
    throw err;
  }
}

let legacyDetailsStarted = false;

function scheduleLegacyDetails(summary) {
  if (legacyDetailsStarted) return;
  if (!summary?.pending) {
    legacyDetailsStarted = true;
    void loadLegacyDetails();
    return;
  }
  let attempts = 0;
  const timer = setInterval(async () => {
    attempts += 1;
    if (legacyDetailsStarted || attempts > 40) {
      clearInterval(timer);
      return;
    }
    try {
      const latest = await api("/api/config");
      if (!latest.legacySummary?.pending) {
        clearInterval(timer);
        legacyDetailsStarted = true;
        void loadLegacyDetails();
      }
    } catch {
      clearInterval(timer);
    }
  }, 2000);
}

async function loadMcp({ fresh = false, silent = false } = {}) {
  if (state.loading.mcp && !fresh) return state.loading.mcp;
  const sequence = ++state.loadSequence.mcp;
  const pending = (async () => {
    const data = await api(fresh ? "/api/mcp/overview?fresh=1" : "/api/mcp/overview");
    if (sequence !== state.loadSequence.mcp) return null;
    state.mcp = data;
    state.loadedAt.mcp = Date.now();
    renderMcp();
    if (data.refreshing && !fresh) {
      state.loading.mcp = null;
      setTimeout(() => {
        if (sequence === state.loadSequence.mcp) void loadMcp({ silent: true }).catch(() => {});
      }, 400);
    }
    return data;
  })();
  state.loading.mcp = pending;
  try {
    return await pending;
  } finally {
    if (state.loading.mcp === pending) state.loading.mcp = null;
  }
}

function commitMcpState(data) {
  if (!data) return;
  state.loadSequence.mcp += 1;
  state.loading.mcp = null;
  state.mcp = data;
  state.loadedAt.mcp = Date.now();
  renderMcp();
}

async function loadLogs() {
  const res = await api("/api/logs");
  const filter = $("log-filter").value;
  const keyword = ($("log-search")?.value || "").trim().toLowerCase();
  const lines = (res.logs || [])
    .filter((l) => filter === "all" || l.service === filter)
    .filter((l) => !keyword || String(l.msg || "").toLowerCase().includes(keyword))
    .map((l) => `[${l.ts.slice(11, 19)}] [${l.service}] ${l.msg}`);
  $("log-box").textContent = lines.length ? lines.join("\n") : "暂无运行日志（若服务由系统外部启动，重启为插件托管后即可在此实时查看日志）";
}

async function runServiceAction(url, label, body) {
  const button = currentActionKey ? document.querySelector(`[data-action-key="${currentActionKey}"]`) : null;
  const priorBusy = state.busy;
  state.busy = true;
  renderServiceActions(state.status || {});
  setBusy(button, true, `正在${label}…`);
  try {
    toast(`正在${label}…`);
    const res = await api(url, { method: "POST", body });
    await loadStatus({ supersede: true });
    const note = res.message || res.status?.message || res.error || "";
    toast(note ? `${label}：${note}` : `${label}完成`, note ? 5500 : 3200);
  } catch (err) {
    await loadStatus({ supersede: true, silent: true }).catch(() => {});
    toast(`${label}失败: ${err.message}`, 5000);
  } finally {
    state.busy = priorBusy;
    setBusy(button, false);
    renderServiceActions(state.status || {});
  }
}

// Wire buttons
$("btn-refresh").addEventListener("click", async () => {
  try {
    await Promise.all([loadStatus({ fresh: true, silent: true }), loadMcp({ fresh: true, silent: true })]);
    toast("状态已刷新");
  } catch (err) {
    toast(`刷新失败: ${err.message}`, 5000);
  }
});

$("openbox-autostart").addEventListener("change", (e) => {
  $("ddns-autostart").checked = e.target.checked;
  $("gateway-autostart").checked = e.target.checked;
});

$("btn-openbox-save").addEventListener("click", () => saveForm(true));
$("btn-openbox-import").addEventListener("click", () => $("btn-import-local").click());

$("btn-import-local").addEventListener("click", async () => {
  try {
    const res = await api("/api/config/import-local", { method: "POST" });
    state.config = res.config;
    populateSettingsForm();
    await loadStatus({ supersede: true });
    toast(
      res.imported?.length
        ? `已兼容读取 ${res.imported.length} 份本机配置，并生成插件 runtime 独立配置`
        : "未发现额外本机配置文件，已同步 Magpie 密钥",
    );
  } catch (err) {
    toast(`导入失败: ${err.message}`, 5000);
  }
});

const SERVICE_ACTIONS = [
  ["btn-ddns-start", "/api/ddns/start", "启动 DDNS-GO"],
  ["btn-ddns-stop", "/api/ddns/stop", "停止 DDNS-GO"],
  ["btn-ddns-restart", "/api/ddns/restart", "重启 DDNS-GO"],
  ["btn-ddns-adopt", "/api/ddns/adopt", "接管 DDNS-GO"],
  ["btn-ddns-dl", "/api/ddns/download", "下载 DDNS-GO"],
  ["btn-caddy-start", "/api/caddy/start", "启动 Caddy"],
  ["btn-caddy-stop", "/api/caddy/stop", "停止 Caddy"],
  ["btn-caddy-restart", "/api/caddy/restart", "重启 Caddy"],
  ["btn-caddy-reload", "/api/caddy/reload", "热重载 Caddy"],
  ["btn-caddy-adopt", "/api/caddy/adopt", "接管 Caddy"],
  ["btn-caddy-dl", "/api/caddy/download", "下载 Caddy"],
];
let currentActionKey = "";
for (const [id, url, label] of SERVICE_ACTIONS) {
  const button = $(id);
  button.dataset.actionKey = id;
  button.title = label;
  button.addEventListener("click", async () => {
    if (state.busy) return;
    currentActionKey = id;
    await runServiceAction(url, label);
    currentActionKey = "";
  });
}

$("btn-copy-artifacts").addEventListener("click", async () => {
  try {
    const res = await api("/api/config/import-local", { method: "POST" });
    state.config = res.config;
    populateSettingsForm();
    await loadStatus({ supersede: true });
    toast(
      res.imported?.length
        ? `已兼容读取 ${res.imported.length} 份本机配置，并生成插件 runtime 独立配置`
        : "未发现额外本机配置；已同步 Magpie 密钥并生成独立 runtime 配置",
      5000,
    );
  } catch (err) {
    toast(`兼容复制失败: ${err.message}`, 5000);
  }
});

async function copyText(text, successMessage) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand("copy");
      textarea.remove();
      if (!copied) throw new Error("浏览器不允许自动复制");
    }
    toast(successMessage);
  } catch (err) {
    toast(`复制失败，请手动选择文本复制：${err.message}`, 5000);
  }
}

$("btn-copy-url").addEventListener("click", async () => {
  const txt = state.status?.endpoint?.url;
  if (!txt) return toast("请先配置域名");
  await copyText(txt, "已复制 Endpoint URL");
});

$("btn-copy-snippet").addEventListener("click", async () => {
  await copyText($("val-client-snippet").textContent, "已复制客户端 JSON 配置");
});

$("btn-test-hub").addEventListener("click", async () => {
  const box = $("hub-test-result");
  box.classList.remove("hidden");
  box.textContent = "正在探测本机 Magpie MCP Hub…";
  try {
    const r = await api("/api/health/test-hub", { method: "POST" });
    box.textContent = r.ok
      ? `✅ 本机 Magpie MCP Hub 响应正常（HTTP ${r.httpStatus} · ${r.targetUrl}）`
      : `⚠️ 探测失败（${r.httpStatus || "网络错误"} · ${r.targetUrl}）：${r.error || r.snippet}`;
  } catch (err) {
    box.textContent = `❌ 探测出错：${err.message}`;
  }
});

$("btn-toggle-cf-token").addEventListener("click", () => {
  const inp = $("cf-token");
  inp.type = inp.type === "password" ? "text" : "password";
  $("btn-toggle-cf-token").textContent = inp.type === "password" ? "显示" : "隐藏";
});

$("btn-verify-cf").addEventListener("click", async () => {
  const out = $("cf-verify-result");
  out.textContent = "正在向 Cloudflare API 校验 Token…";
  try {
    const r = await api("/api/cloudflare/verify", {
      method: "POST",
      body: { apiToken: $("cf-token").value.trim(), domain: $("cf-domain").value.trim() },
    });
    if (r.ok) {
      out.textContent = r.zone
        ? `✅ Token 有效 (${r.tokenStatus})，已匹配托管 Zone: ${r.zone.name} (${r.zone.status})`
        : `✅ Token 有效 (${r.tokenStatus})`;
    } else {
      out.textContent = `❌ ${r.error}`;
    }
  } catch (err) {
    out.textContent = `❌ 校验异常: ${err.message}`;
  }
});

$("btn-fill-win-cmd").addEventListener("click", async () => {
  const button = $("btn-fill-win-cmd");
  setBusy(button, true, "生成中…");
  try {
    const res = await api("/api/ipv6/probe", {
      method: "POST",
      body: { netInterface: $("ddns-iface").value },
    });
    if (res.recommendedCmd) {
      $("ddns-cmd").value = res.recommendedCmd;
      $("ddns-ipv6-mode").value = "cmd";
      toast("已填入当前网卡的 Windows IPv6 优选命令");
    } else {
      toast("未获取到推荐命令，请检查网卡选择", 4500);
    }
  } catch (err) {
    toast(`生成命令失败: ${err.message}`, 5000);
  } finally {
    setBusy(button, false);
  }
});

$("btn-rotate-path").addEventListener("click", async () => {
  const res = await api("/api/config/rotate-secret", { method: "POST", body: { target: "secretPath" } });
  state.config = res.config;
  $("gw-secret-path").value = res.secretValue || "";
  toast("已生成新随机路径（请点击「保存并热重载服务」生效）");
});

$("btn-rotate-bearer").addEventListener("click", async () => {
  const res = await api("/api/config/rotate-secret", { method: "POST", body: { target: "clientBearerToken" } });
  state.config = res.config;
  $("gw-client-bearer").value = res.secretValue || "";
  toast("已生成新 Bearer Token");
});

async function saveForm(applyServices) {
  try {
    const config = readSettingsForm();
    const res = await api("/api/config", { method: "POST", body: { config, applyServices } });
    state.config = res.config;
    await loadStatus({ supersede: true });
    const details = (res.actions || []).join(" · ");
    toast(applyServices ? `已保存并应用${details ? `：${details}` : "（服务未运行，配置将在启动或自动托管时生效）"}` : "配置已保存", 5000);
  } catch (err) {
    toast(`保存失败: ${err.message}`, 5000);
  }
}

$("settings-form").addEventListener("submit", (e) => {
  e.preventDefault();
  void saveForm(false);
});
$("btn-save-apply").addEventListener("click", () => saveForm(true));

$("btn-preview-cfg").addEventListener("click", async () => {
  try {
    const config = readSettingsForm();
    const res = await api("/api/config", { method: "POST", body: { config, applyServices: false } });
    state.config = res.config;
    const preview = await api("/api/preview-configs");
    $("preview-caddy").textContent = preview.caddyfile;
    $("preview-ddns").textContent = preview.ddnsYaml;
    $("preview-card").classList.remove("hidden");
  } catch (err) {
    toast(`生成预览失败: ${err.message}`, 5000);
  }
});
$("btn-close-preview").addEventListener("click", () => $("preview-card").classList.add("hidden"));

$("btn-toggle-router").addEventListener("click", async () => {
  try {
    const next = !state.mcp?.routerEnabled;
    const res = await api("/api/mcp/router", { method: "POST", body: { enabled: next } });
    commitMcpState(res.overview);
    await loadStatus({ supersede: true });
    toast(`Magpie MCP 路由已${next ? "开启" : "关闭"}`);
  } catch (err) {
    toast(`切换失败: ${err.message}`, 5000);
  }
});

$("btn-check-updates").addEventListener("click", async () => {
  const btn = $("btn-check-updates");
  btn.disabled = true;
  toast("正在检查全部 MCP 版本更新…", 6000);
  try {
    const res = await api("/api/mcp/check-updates", { method: "POST" });
    commitMcpState(res.overview);
    const count = (res.updates?.items || []).filter((i) => i.status === "update-available").length;
    toast(count ? `发现 ${count} 个可更新 MCP` : "全部本地 MCP 均为最新版本");
  } catch (err) {
    toast(`检查更新失败: ${err.message}`, 5000);
  } finally {
    btn.disabled = false;
  }
});

$("btn-close-mcp-config").addEventListener("click", closeMcpConfig);
$("btn-cancel-mcp-config").addEventListener("click", closeMcpConfig);
$("mcp-cfg-transport").addEventListener("change", syncMcpConfigFields);
$("btn-save-mcp-config").addEventListener("click", () => submitMcpConfig(false));
$("btn-save-restart-mcp").addEventListener("click", () => submitMcpConfig(true));
$("mcp-config-modal").addEventListener("click", (e) => {
  if (e.target === $("mcp-config-modal")) closeMcpConfig();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("mcp-config-modal").classList.contains("hidden")) closeMcpConfig();
});

$("btn-starter-pack").addEventListener("click", async () => {
  const btn = $("btn-starter-pack");
  btn.disabled = true;
  toast("正在批量检查并挂载 Gemini 控机 5 件套，请稍候…", 8000);
  try {
    const res = await api("/api/mcp/starter-pack", { method: "POST" });
    commitMcpState(res.overview);
    await loadStatus({ supersede: true });
    const errItems = res.results.filter((r) => r.status === "error" || r.detail?.status === "failed");
    const okCount = res.results.length - errItems.length;
    toast(
      errItems.length
        ? `完成 ${okCount}/${res.results.length}，失败项：${errItems.map((e) => e.id).join(", ")}`
        : `Gemini 控机 5 件套全部就绪 (${okCount}/5)`,
      5000,
    );
  } catch (err) {
    toast(`批量部署失败: ${err.message}`, 5000);
  } finally {
    btn.disabled = false;
  }
});

$("btn-refresh-logs").addEventListener("click", loadLogs);
$("log-filter").addEventListener("change", loadLogs);
$("log-search")?.addEventListener("input", () => {
  clearTimeout(loadLogs._filterTimer);
  loadLogs._filterTimer = setTimeout(() => void loadLogs(), 100);
});
$("btn-copy-logs")?.addEventListener("click", async () => {
  await copyText($("log-box").textContent || "", "日志已复制");
});

$("mcp-search")?.addEventListener("input", (event) => {
  state.mcpSearch = event.target.value || "";
  if (state.mcp) renderMcp();
});
$("mcp-status-filters")?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-status]");
  if (!button) return;
  state.activeStatus = button.dataset.status;
  if (state.mcp) renderMcp();
});

// Initial load
(async () => {
  const results = await Promise.allSettled([
    loadStatus(),
    loadConfig(),
    loadMcp(),
  ]);
  const failed = results.find((result) => result.status === "rejected");
  if (failed) toast(`初始化失败: ${failed.reason.message}`, 6000);
})();
