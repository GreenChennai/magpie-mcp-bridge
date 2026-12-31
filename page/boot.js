// Magpie sandboxed lead page: redirects the plugin frame to the local HTTP service
// (or to magpie.service when opened remotely via `magpie web`).
(async () => {
  const DEFAULT_PORT = 3489;
  let port = DEFAULT_PORT;
  let theme = "";
  let lang = "";
  let tokens = null;
  let service = "";

  try {
    const info = await window.magpie?.ready;
    if (info) {
      if (typeof info.dark === "boolean") theme = info.dark ? "dark" : "light";
      if (typeof info.lang === "string" && info.lang) lang = info.lang;
      if (info.tokens && typeof info.tokens === "object") tokens = info.tokens;
    }
  } catch { /* fallback to default theme */ }

  try {
    const s = window.magpie?.service;
    if (typeof s === "string" && /^https?:\/\//.test(s)) service = s;
  } catch { /* older Magpie without magpie.service */ }

  try {
    const opts = await window.magpie?.options?.get?.();
    if (opts && Number.isFinite(Number(opts.port)) && Number(opts.port) > 0) {
      port = Number(opts.port);
    }
  } catch { /* fallback to default port */ }

  const q = new URLSearchParams();
  if (theme) q.set("theme", theme);
  if (lang) q.set("lang", lang);

  if (tokens) {
    const slim = {};
    for (const [k, v] of Object.entries(tokens)) {
      const val = String(v ?? "").trim();
      if (val) slim[k] = val;
    }
    if (Object.keys(slim).length) {
      try {
        q.set("tokens", btoa(unescape(encodeURIComponent(JSON.stringify(slim)))));
      } catch { /* ignore encoding failure */ }
    }
  }

  function armTimeout(p) {
    setTimeout(() => {
      const said = document.getElementById("said");
      if (!said) return;
      said.textContent = `本地 MCP Bridge 服务未响应（127.0.0.1:${p}）。请确认插件已启用或重新加载 Magpie。`;
      if (document.getElementById("boot-retry")) return;
      const btn = document.createElement("button");
      btn.id = "boot-retry";
      btn.type = "button";
      btn.textContent = "重试连接";
      btn.addEventListener("click", () => location.reload());
      said.parentNode.appendChild(btn);
    }, 5000);
  }

  if (service) {
    armTimeout(port);
    location.replace(service + (service.includes("?") ? "&" : "?") + q.toString());
    return;
  }

  const target = `http://127.0.0.1:${port}/?${q.toString()}`;
  if (!isLoopback(location.hostname)) {
    showRemote(port, target);
    return;
  }

  armTimeout(port);
  location.replace(target);
})();

function isLoopback(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "" || h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\./.test(h);
}

function showRemote(port, target) {
  const said = document.getElementById("said");
  if (!said) return;
  const host = location.hostname.replace(/^\[|\]$/g, "");
  said.textContent = "";
  const p = (text) => {
    const el = document.createElement("p");
    el.textContent = text;
    said.appendChild(el);
    return el;
  };
  p(`MCP Bridge 服务监听在 Magpie 所在主机的 127.0.0.1:${port}，当前浏览器无法直接访问。`);
  p("请先建立 SSH 端口转发，再点击继续：");
  const code = p(`ssh -N -L ${port}:127.0.0.1:${port} <user>@${host}`);
  code.style.fontFamily = "ui-monospace, Menlo, Consolas, monospace";
  code.style.userSelect = "all";
  const go = document.createElement("button");
  go.type = "button";
  go.textContent = "继续";
  go.addEventListener("click", () => location.replace(target));
  said.appendChild(go);
}
