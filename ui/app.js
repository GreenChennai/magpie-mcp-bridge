const TOKEN = document.querySelector('meta[name="mcp-bridge-token"]')?.content || "";
const qs = new URLSearchParams(location.search);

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
  busy: false,
};

function toast(msg, ms = 3200) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove("show"), ms);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || "GET",
    headers: {
      "Content-Type": "application/json",
      "x-mcp-bridge-token": TOKEN,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (data.reload) location.reload();
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

// Tabs
document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    $(`panel-${btn.dataset.tab}`)?.classList.add("active");
    if (btn.dataset.tab === "logs") loadLogs();
    if (btn.dataset.tab === "mcp") loadMcp();
  });
});

function renderStatus() {
  const s = state.status;
  if (!s) return;

  // IPv6
  const v6Badge = $("badge-ipv6");
  if (s.ipv6?.ipv6) {
    v6Badge.textContent = "已获取";
    v6Badge.className = "badge ok";
    $("val-ipv6").textContent = s.ipv6.ipv6;
    $("val-ipv6-src").textContent = `来源: ${s.ipv6.source}`;
  } else {
    v6Badge.textContent = "未检测到公网 IPv6";
    v6Badge.className = "badge warn";
    $("val-ipv6").textContent = "未检测到";
    $("val-ipv6-src").textContent = "请检查宽带 IPv6 或网卡设置";
  }

  // DDNS-GO
  const dBadge = $("badge-ddns");
  dBadge.textContent = s.ddns.running ? "运行中" : "已停止";
  dBadge.className = `badge ${s.ddns.running ? "ok" : "warn"}`;
  $("val-ddns-info").textContent = s.ddns.binaryFound
    ? `PID: ${s.ddns.pid || "—"} · ${s.ddns.managed ? "插件托管" : s.ddns.running ? "系统外部运行" : "就绪"}`
    : "未找到 ddns-go 二进制文件";
  $("btn-ddns-dl").classList.toggle("hidden", s.ddns.binaryFound);

  // Caddy
  const cBadge = $("badge-caddy");
  cBadge.textContent = s.caddy.running ? "运行中" : "已停止";
  cBadge.className = `badge ${s.caddy.running ? "ok" : "warn"}`;
  $("val-caddy-info").textContent = s.caddy.binaryFound
    ? `PID: ${s.caddy.pid || "—"} · ${s.caddy.managed ? "插件托管" : s.caddy.running ? "系统外部运行" : "就绪"}`
    : "未找到 caddy 二进制文件";
  $("btn-caddy-dl").classList.toggle("hidden", s.caddy.binaryFound);

  // Endpoint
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
  $("ddns-cmd").value = cfg.ddns?.cmd || "";
  $("ddns-bin").value = cfg.ddns?.binaryPath || "";
  $("ddns-yaml").value = cfg.ddns?.configPath || "";

  // Populate interfaces
  const ifaceSelect = $("ddns-iface");
  const ifaces = state.status?.ipv6?.interfaces || [];
  const savedIface = cfg.ddns?.netInterface || "";
  const names = new Set(ifaces.map((i) => i.name));
  if (savedIface) names.add(savedIface);
  ifaceSelect.innerHTML = `<option value="">自动选择</option>` +
    [...names].map((n) => `<option value="${escapeHtml(n)}" ${n === savedIface ? "selected" : ""}>${escapeHtml(n)}</option>`).join("");

  $("gw-auth-mode").value = cfg.gateway?.authMode || "hidden_path_cf";
  $("gw-tls-mode").value = cfg.gateway?.tlsMode || "internal";
  $("gw-secret-path").value = cfg.gateway?.secretPath || "";
  $("gw-client-bearer").value = cfg.gateway?.clientBearerToken || "";
  $("gw-upstream").value = cfg.gateway?.magpieUpstream || "127.0.0.1:3425";
  $("gw-hub-path").value = cfg.gateway?.magpieHubPath || "/mcp/magpie/hub";
  $("gw-caller-key").value = cfg.gateway?.magpieCallerKey || "";
  $("gw-caddy-bin").value = cfg.gateway?.caddyBinaryPath || "";
  $("gw-caddyfile").value = cfg.gateway?.caddyfilePath || "";
}

function readSettingsForm() {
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
      ipv6Mode: $("ddns-ipv6-mode").value,
      netInterface: $("ddns-iface").value,
      intervalSeconds: Number($("ddns-interval").value) || 300,
      cmd: $("ddns-cmd").value.trim(),
      binaryPath: $("ddns-bin").value.trim(),
      configPath: $("ddns-yaml").value.trim(),
    },
    gateway: {
      authMode: $("gw-auth-mode").value,
      tlsMode: $("gw-tls-mode").value,
      secretPath: $("gw-secret-path").value.trim(),
      clientBearerToken: $("gw-client-bearer").value.trim(),
      magpieUpstream: $("gw-upstream").value.trim() || "127.0.0.1:3425",
      magpieHubPath: $("gw-hub-path").value.trim() || "/mcp/magpie/hub",
      magpieCallerKey: $("gw-caller-key").value.trim(),
      caddyBinaryPath: $("gw-caddy-bin").value.trim(),
      caddyfilePath: $("gw-caddyfile").value.trim(),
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

  // Runtimes
  const rt = m.runtimes || {};
  const rtItems = [
    ["Magpie CLI", Boolean(rt.magpie)],
    ["Node / npx", Boolean(rt.npx)],
    ["uvx (Python)", Boolean(rt.uvx)],
    ["Desktop Commander", Boolean(rt.desktopCommander)],
    ["Cua Driver", Boolean(rt.cuaDriver)],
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
  const filtered = state.activeCat === "all" ? m.items : m.items.filter((i) => i.category === state.activeCat);
  $("mcp-grid").innerHTML = filtered
    .map((item) => {
      const srcBadge =
        item.source === "magpie-market"
          ? `<span class="badge accent">Magpie 市场自带</span>`
          : `<span class="badge warn">本地一键部署</span>`;
      const coreBadge = item.starterPack ? `<span class="badge ok">Gemini 控机核心</span>` : "";
      const statusBadge = item.mounted
        ? item.enabled
          ? `<span class="badge ok">已挂载路由</span>`
          : `<span class="badge warn">已暂停</span>`
        : `<span class="badge">未挂载</span>`;

      const actionButtons = item.mounted
        ? `
          <button class="btn btn-sm" data-act="toggle" data-name="${escapeHtml(item.name)}" data-enable="${!item.enabled}">
            ${item.enabled ? "暂停" : "启用"}
          </button>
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
          </div>
          <div class="mcp-actions">
            <span class="mono small muted">${escapeHtml(item.name)}</span>
            <div class="btn-row">${actionButtons}</div>
          </div>
        </div>
      `;
    })
    .join("");

  $("mcp-grid").querySelectorAll("button[data-act]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const act = btn.dataset.act;
      btn.disabled = true;
      try {
        if (act === "install") {
          toast(`正在部署并挂载 ${btn.dataset.id}，请稍候…`, 6000);
          const res = await api("/api/mcp/install", { method: "POST", body: { id: btn.dataset.id } });
          state.mcp = res.overview;
          toast(`${btn.dataset.id} 已挂载到 Magpie MCP 路由`);
        } else if (act === "toggle") {
          const enable = btn.dataset.enable === "true";
          const res = await api("/api/mcp/toggle", { method: "POST", body: { name: btn.dataset.name, enabled: enable } });
          state.mcp = res.overview;
          toast(`${btn.dataset.name} 已${enable ? "启用" : "暂停"}`);
        } else if (act === "remove") {
          const res = await api("/api/mcp/remove", { method: "POST", body: { name: btn.dataset.name } });
          state.mcp = res.overview;
          toast(`已从 Magpie 移除 ${btn.dataset.name}`);
        }
        renderMcp();
        loadStatus();
      } catch (err) {
        toast(`操作失败: ${err.message}`, 5000);
      } finally {
        btn.disabled = false;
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
          `<span class="badge ${e.enabled ? "ok" : ""}">${escapeHtml(e.name)} (${escapeHtml(e.transport)})</span>`,
      )
      .join("");
  } else {
    $("extra-mcp-card").classList.add("hidden");
  }
}

async function loadStatus() {
  state.status = await api("/api/status");
  renderStatus();
}

async function loadConfig() {
  const res = await api("/api/config");
  state.config = res.config;
  populateSettingsForm();
}

async function loadMcp() {
  state.mcp = await api("/api/mcp/overview");
  renderMcp();
}

async function loadLogs() {
  const res = await api("/api/logs");
  const filter = $("log-filter").value;
  const lines = (res.logs || [])
    .filter((l) => filter === "all" || l.service === filter)
    .map((l) => `[${l.ts.slice(11, 19)}] [${l.service}] ${l.msg}`);
  $("log-box").textContent = lines.length ? lines.join("\n") : "暂无运行日志（若服务由系统外部启动，重启为插件托管后即可在此实时查看日志）";
}

async function runServiceAction(url, label) {
  try {
    toast(`正在${label}…`);
    await api(url, { method: "POST" });
    await loadStatus();
    toast(`${label}完成`);
  } catch (err) {
    toast(`${label}失败: ${err.message}`, 5000);
  }
}

// Wire buttons
$("btn-refresh").addEventListener("click", async () => {
  await Promise.all([loadStatus(), loadMcp()]);
  toast("状态已刷新");
});

$("btn-import-local").addEventListener("click", async () => {
  try {
    const res = await api("/api/config/import-local", { method: "POST" });
    state.config = res.config;
    populateSettingsForm();
    await loadStatus();
    toast(res.imported?.length ? `已导入 ${res.imported.length} 份本机配置` : "未发现额外本机配置文件，已同步 Magpie 密钥");
  } catch (err) {
    toast(`导入失败: ${err.message}`, 5000);
  }
});

$("btn-ddns-start").addEventListener("click", () => runServiceAction("/api/ddns/start", "启动 DDNS-GO"));
$("btn-ddns-stop").addEventListener("click", () => runServiceAction("/api/ddns/stop", "停止 DDNS-GO"));
$("btn-ddns-restart").addEventListener("click", () => runServiceAction("/api/ddns/restart", "重启 DDNS-GO"));
$("btn-ddns-dl").addEventListener("click", () => runServiceAction("/api/ddns/download", "下载 DDNS-GO"));

$("btn-caddy-start").addEventListener("click", () => runServiceAction("/api/caddy/start", "启动 Caddy"));
$("btn-caddy-stop").addEventListener("click", () => runServiceAction("/api/caddy/stop", "停止 Caddy"));
$("btn-caddy-restart").addEventListener("click", () => runServiceAction("/api/caddy/restart", "重启 Caddy"));
$("btn-caddy-reload").addEventListener("click", () => runServiceAction("/api/caddy/reload", "热重载 Caddy"));
$("btn-caddy-dl").addEventListener("click", () => runServiceAction("/api/caddy/download", "下载 Caddy"));

$("btn-copy-url").addEventListener("click", async () => {
  const txt = state.status?.endpoint?.url;
  if (!txt) return toast("请先配置域名");
  await navigator.clipboard.writeText(txt);
  toast("已复制 Endpoint URL");
});

$("btn-copy-snippet").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("val-client-snippet").textContent);
  toast("已复制客户端 JSON 配置");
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
  const res = await api("/api/ipv6/probe", {
    method: "POST",
    body: { netInterface: $("ddns-iface").value },
  });
  if (res.recommendedCmd) {
    $("ddns-cmd").value = res.recommendedCmd;
    $("ddns-ipv6-mode").value = "cmd";
    toast("已填入当前网卡的 Windows IPv6 优选命令");
  }
});

$("btn-rotate-path").addEventListener("click", async () => {
  const res = await api("/api/config/rotate-secret", { method: "POST", body: { target: "secretPath" } });
  state.config = res.config;
  $("gw-secret-path").value = res.config.gateway.secretPath;
  toast("已生成新随机路径（请点击「保存并热重载服务」生效）");
});

$("btn-rotate-bearer").addEventListener("click", async () => {
  const res = await api("/api/config/rotate-secret", { method: "POST", body: { target: "clientBearerToken" } });
  state.config = res.config;
  $("gw-client-bearer").value = res.config.gateway.clientBearerToken;
  toast("已生成新 Bearer Token");
});

async function saveForm(applyServices) {
  try {
    const config = readSettingsForm();
    const res = await api("/api/config", { method: "POST", body: { config, applyServices } });
    state.config = res.config;
    await loadStatus();
    toast(applyServices ? `已保存并应用：${(res.actions || []).join(" · ")}` : "配置已保存");
  } catch (err) {
    toast(`保存失败: ${err.message}`, 5000);
  }
}

$("settings-form").addEventListener("submit", (e) => {
  e.preventDefault();
  saveForm(false);
});
$("btn-save-apply").addEventListener("click", () => saveForm(true));

$("btn-preview-cfg").addEventListener("click", async () => {
  await saveForm(false);
  const res = await api("/api/preview-configs");
  $("preview-caddy").textContent = res.caddyfile;
  $("preview-ddns").textContent = res.ddnsYaml;
  $("preview-card").classList.remove("hidden");
});
$("btn-close-preview").addEventListener("click", () => $("preview-card").classList.add("hidden"));

$("btn-toggle-router").addEventListener("click", async () => {
  try {
    const next = !state.mcp?.routerEnabled;
    const res = await api("/api/mcp/router", { method: "POST", body: { enabled: next } });
    state.mcp = res.overview;
    renderMcp();
    await loadStatus();
    toast(`Magpie MCP 路由已${next ? "开启" : "关闭"}`);
  } catch (err) {
    toast(`切换失败: ${err.message}`, 5000);
  }
});

$("btn-starter-pack").addEventListener("click", async () => {
  const btn = $("btn-starter-pack");
  btn.disabled = true;
  toast("正在批量检查并挂载 Gemini 控机 5 件套，请稍候…", 8000);
  try {
    const res = await api("/api/mcp/starter-pack", { method: "POST" });
    state.mcp = res.overview;
    renderMcp();
    await loadStatus();
    const okCount = res.results.filter((r) => r.status !== "error").length;
    const errItems = res.results.filter((r) => r.status === "error");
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

// Initial load
(async () => {
  try {
    await loadStatus();
    await Promise.all([loadConfig(), loadMcp()]);
  } catch (err) {
    toast(`初始化失败: ${err.message}`, 6000);
  }
})();
