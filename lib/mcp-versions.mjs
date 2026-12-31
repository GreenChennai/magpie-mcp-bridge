import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { IS_WIN, findInPath } from "./paths.mjs";
import { getMcpCatalog, detectCuaBinary } from "./mcp-catalog.mjs";

const execFileAsync = promisify(execFile);
const CACHE_TTL_MS = 15 * 60 * 1000;
const LOCAL_CACHE_TTL_MS = 60 * 1000;
const versionCache = new Map();
const localCache = new Map();

function cacheGet(map, key, ttl) {
  const hit = map.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > ttl) {
    map.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(map, key, value) {
  map.set(key, { at: Date.now(), value });
  return value;
}

export function clearVersionCaches() {
  versionCache.clear();
  localCache.clear();
}

export function compareSemver(a, b) {
  const norm = (v) => {
    const m = String(v || "").trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/i);
    return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null;
  };
  const av = norm(a);
  const bv = norm(b);
  if (!av || !bv) return 0;
  for (let i = 0; i < 3; i++) {
    if (av[i] !== bv[i]) return av[i] > bv[i] ? 1 : -1;
  }
  return 0;
}

export function classifyVersion({ local, remote, remoteManaged = false, error = "" }) {
  if (remoteManaged) return "remote-managed";
  if (!local) return "not-installed";
  if (!remote) return "unknown";
  return compareSemver(local, remote) >= 0 ? "up-to-date" : "update-available";
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function npmGlobalRoots() {
  const roots = [];
  if (process.env.MCP_BRIDGE_NPM_GLOBAL_DIR) roots.push(process.env.MCP_BRIDGE_NPM_GLOBAL_DIR);
  if (process.env.NPM_CONFIG_PREFIX) {
    roots.push(path.join(process.env.NPM_CONFIG_PREFIX, IS_WIN ? "node_modules" : "lib", "node_modules"));
  }
  if (IS_WIN) {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    roots.push(path.join(appData, "npm", "node_modules"));
  }
  roots.push(path.join(path.dirname(process.execPath), "node_modules"));
  roots.push("/usr/local/lib/node_modules", "/opt/homebrew/lib/node_modules");
  return [...new Set(roots.filter(Boolean))];
}

export function readNpmInstalledVersion(pkg, roots = npmGlobalRoots()) {
  for (const root of roots) {
    const pj = readJson(path.join(root, ...pkg.split("/"), "package.json"));
    if (pj?.version) return String(pj.version);
  }
  return "";
}

function mountedCommandArgs(item) {
  const raw = item?.mountedConfig || null;
  return {
    command: String(raw?.command || item?.mount?.command || ""),
    args: Array.isArray(raw?.args) ? raw.args : Array.isArray(item?.mount?.args) ? item.mount.args : [],
  };
}

function npmPackageFromArgs(args, pkg) {
  return args.find((arg) => typeof arg === "string" && (arg === pkg || arg.startsWith(`${pkg}@`))) || "";
}

function printCachedPackageVersion(pkg) {
  return `const fs=require("node:fs"),path=require("node:path"),os=require("node:os");const base=process.env.npm_config_cache||(process.platform==="win32"?path.join(process.env.LOCALAPPDATA||path.join(os.homedir(),"AppData","Local"),"npm-cache"):path.join(os.homedir(),".npm"));const root=path.join(base,"_npx");function find(dir){for(const e of fs.readdirSync(dir,{withFileTypes:true})){if(!e.isDirectory())continue;const f=path.join(dir,e.name,"node_modules",${JSON.stringify(pkg)},"package.json");if(fs.existsSync(f))return f;}}const hit=find(root);if(!hit)process.exit(1);console.log(JSON.parse(fs.readFileSync(hit,"utf8")).version)`;
}

function updateCommandAndArgs(item, src, command, args) {
  const binName = command.split(/[\\/]/).pop().toLowerCase();
  if (item.runtime === "npx" || (item.runtime === "npm" && /^npx(?:\.cmd)?$/.test(binName))) {
    const packageArg = npmPackageFromArgs(args, src.package);
    if (packageArg && packageArg !== src.package && packageArg !== `${src.package}@latest`) {
      throw new Error(`${item.name} 当前固定了 ${packageArg}，请先在配置中移除版本锁定后再更新`);
    }
    if (!packageArg) return { command, args: ["install", "-g", `${src.package}@latest`] };
    return {
      command,
      args: [
        "--yes",
        "--prefer-online",
        "--package",
        `${src.package}@latest`,
        "--",
        "node",
        "-e",
        printCachedPackageVersion(src.package),
      ],
    };
  }
  if (item.runtime === "npm") {
    return { command, args: ["install", "-g", `${src.package}@latest`] };
  }
  if (item.runtime === "uvx") {
    if (/^(?:uvx|uvx\.exe)$/i.test(binName)) {
      const packageArg = uvPackageFromArgs(args, src.package);
      const at = packageArg.indexOf("@");
      if (at >= 0 && packageArg !== `${src.package}@latest`) {
        throw new Error(`${item.name} 当前固定了 ${packageArg}，请先在配置中移除版本锁定后再更新`);
      }
      return {
        command,
        args: ["--refresh", "--from", `${src.package}@latest`, "python", "-c", `import importlib.metadata as m; print(m.version('${src.package}'))`],
      };
    }
    return { command: "uv", args: ["tool", "upgrade", src.package] };
  }
  if (item.runtime === "cua-driver") {
    if (item.name !== "cua") throw new Error(`${item.name} 不提供自动更新`);
    return { command, args: ["update", "--apply"] };
  }
  return { command, args };
}

function uvPackageFromArgs(args, pkg) {
  const normalized = pkg.replace(/-/g, "_");
  return args.find((arg) => typeof arg === "string"
    && (arg === pkg || arg.startsWith(`${pkg}@`) || arg === normalized || arg.startsWith(`${normalized}@`))) || "";
}

function findPackageInCache(root, pkg, depth = 0) {
  if (!root || depth > 4) return "";
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return "";
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const pj = readJson(path.join(dir, "package.json"));
    if (pj?.name === pkg && pj?.version) return String(pj.version);
    const pkgPath = path.join(dir, ...pkg.split("/"));
    const pkgJson = readJson(path.join(pkgPath, "package.json"));
    if (pkgJson?.version) return String(pkgJson.version);
    const nested = findPackageInCache(path.join(dir, "node_modules"), pkg, depth + 1);
    if (nested) return nested;
  }
  return "";
}

function npxCacheRoots() {
  const roots = [];
  if (process.env.MCP_BRIDGE_NPX_CACHE) roots.push(process.env.MCP_BRIDGE_NPX_CACHE);
  if (IS_WIN) {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    roots.push(path.join(local, "npm-cache", "_npx"));
  } else {
    roots.push(path.join(os.homedir(), ".npm", "_npx"));
  }
  return [...new Set(roots.filter(Boolean))];
}

function findUvPackageVersion(pkg) {
  const normalized = pkg.replace(/-/g, "_");
  const roots = [];
  if (process.env.MCP_BRIDGE_UV_CACHE) roots.push(process.env.MCP_BRIDGE_UV_CACHE);
  if (IS_WIN) {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    roots.push(path.join(local, "uv", "cache", "archive-v0"));
    const roaming = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    roots.push(path.join(roaming, "uv", "tools"));
  } else {
    roots.push(path.join(os.homedir(), ".cache", "uv", "archive-v0"));
    roots.push(path.join(os.homedir(), ".local", "share", "uv", "tools"));
  }
  const candidates = [...new Set([pkg, normalized])];
  const walk = (dir, depth) => {
    if (depth > 3) return "";
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return "";
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const child = path.join(dir, entry.name);
      for (const name of candidates) {
        const directDist = findDistInfo(child, [name]);
        if (directDist) return directDist;
        if (entry.name.toLowerCase().startsWith(`${name.toLowerCase()}-`) && entry.name.toLowerCase().endsWith(".dist-info")) {
          const metaFile = path.join(dir, entry.name, "METADATA");
          if (fs.existsSync(metaFile)) {
            const m = fs.readFileSync(metaFile, "utf8").match(/^Version:\s*(\S+)/m);
            if (m) return m[1];
          }
        }
        const direct = path.join(child, name);
        if (fs.existsSync(direct)) {
          const versionFile = path.join(direct, "METADATA");
          if (fs.existsSync(versionFile)) {
            const m = fs.readFileSync(versionFile, "utf8").match(/^Version:\s*(\S+)/m);
            if (m) return m[1];
          }
        }
      }
      const nested = walk(child, depth + 1);
      if (nested) return nested;
    }
    return "";
  };
  // archive-v0 stores <hash>/<name>-<version>.dist-info directly; tools stores <tool>/lib/python*/site-packages/...
  for (const root of roots) {
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(root, entry.name);
      if (root.endsWith("archive-v0")) {
        const hit = findDistInfo(dir, candidates) || walk(dir, 0);
        if (hit) return hit;
      } else {
        const hit = walk(dir, 0);
        if (hit) return hit;
      }
    }
  }
  return "";
}

function findDistInfo(dir, names) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return "";
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    for (const name of names) {
      if (entry.name.toLowerCase() === `${name.toLowerCase()}-dist-info`) {
        const metaFile = path.join(dir, entry.name, "METADATA");
        if (fs.existsSync(metaFile)) {
          const m = fs.readFileSync(metaFile, "utf8").match(/^Version:\s*(\S+)/m);
          if (m) return m[1];
        }
      }
    }
  }
  return "";
}

async function detectCuaVersion(execImpl = execFileAsync) {
  const bin = detectCuaBinary();
  if (!bin) return "";
  // The rest of local detection performs synchronous npm/npx/uv cache scans.
  // Use a synchronous bounded call here so those scans cannot starve the
  // child-process callback and make `cua-driver --version` hit its timeout.
  if (execImpl === execFileAsync) {
    try {
      const out = execFileSync(bin, ["--version"], {
        timeout: 5000,
        windowsHide: true,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const m = String(out).match(/\d+\.\d+\.\d+/);
      if (m) return m[0];
    } catch { /* fall through to async fallback */ }
  }
  try {
    const result = await execImpl(bin, ["--version"], { timeout: 4000, windowsHide: true, encoding: "utf8" });
    const text = `${result?.stdout || ""}\n${result?.stderr || ""}`;
    const m = text.match(/\d+\.\d+\.\d+/);
    if (m) return m[0];
    return "";
  } catch (err) {
    return "";
  }
}

export async function detectLocalMcpVersions(catalog = getMcpCatalog(), { execImpl = execFileAsync } = {}) {
  const jobs = catalog.map(async (item) => {
    const src = item.updateSource || {};
    if (src.type === "remote-http" || item.runtime === "http") {
      return { name: item.name, version: "云端托管", status: "remote-managed", source: "remote-http" };
    }
    if (item.id === "cua" || item.runtime === "cua-driver") {
      const version = await detectCuaVersion(execImpl);
      return { name: item.name, version, status: version ? "installed" : "not-installed", source: "cua-driver" };
    }
    if (src.type === "npm") {
      const global = readNpmInstalledVersion(src.package);
      const cached = global ? "" : npxCacheRoots().map((r) => findPackageInCache(r, src.package)).find(Boolean) || "";
      const mounted = mountedCommandArgs(item);
      const usesNpx = /^npx(?:\.cmd)?$/i.test(mounted.command.split(/[\\/]/).pop() || "");
      const version = usesNpx ? cached || global : global || cached;
      return {
        name: item.name,
        version,
        status: version ? "installed" : "not-installed",
        source: usesNpx ? (cached ? "npx-cache" : global ? "npm-global" : "npm") : global ? "npm-global" : cached ? "npx-cache" : "npm",
      };
    }
    if (src.type === "pypi") {
      const version = findUvPackageVersion(src.package);
      return { name: item.name, version, status: version ? "installed" : "not-installed", source: version ? "uv-cache" : "uv" };
    }
    return { name: item.name, version: "", status: "unknown", source: "" };
  });
  const results = await Promise.all(jobs);
  return Object.fromEntries(results.map((r) => [r.name, r]));
}

async function fetchJson(url, timeoutMs = 8000) {
  const res = await fetch(url, {
    headers: { "User-Agent": "magpie-mcp-bridge", Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function fetchRemoteVersion(updateSource) {
  if (!updateSource) return { remote: "", repoUrl: "", error: "缺少更新源" };
  if (updateSource.type === "remote-http") {
    return { remote: "云端托管", repoUrl: "", error: "" };
  }
  if (updateSource.type === "npm") {
    try {
      const data = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(updateSource.package).replace("%40", "@")}/latest`);
      return { remote: String(data?.version || ""), repoUrl: "", error: "" };
    } catch (err) {
      return { remote: "", repoUrl: "", error: err?.message || String(err) };
    }
  }
  if (updateSource.type === "pypi") {
    try {
      const data = await fetchJson(`https://pypi.org/pypi/${encodeURIComponent(updateSource.package)}/json`);
      return { remote: String(data?.info?.version || ""), repoUrl: String(data?.info?.project_urls?.Homepage || data?.info?.project_url || ""), error: "" };
    } catch (err) {
      return { remote: "", repoUrl: "", error: err?.message || String(err) };
    }
  }
  if (updateSource.type === "github") {
    if (updateSource.repo === "trycua/cua" && updateSource.package === "cua-driver") {
      const cuaBin = detectCuaBinary();
      if (cuaBin) {
        try {
          const out = execFileSync(cuaBin, ["check-update", "--json"], {
            timeout: 8000,
            windowsHide: true,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          });
          const data = JSON.parse(String(out));
          if (data?.latest_version) {
            return {
              remote: String(data.latest_version).replace(/^v/i, ""),
              repoUrl: String(data.release_notes_url || "https://github.com/trycua/cua/releases"),
              error: "",
            };
          }
        } catch { /* fall back to GitHub Releases API */ }
      }
    }
    try {
      const data = await fetchJson(`https://api.github.com/repos/${updateSource.repo}/releases?per_page=100`);
      const releases = Array.isArray(data) ? data : [];
      const pkg = String(updateSource.package || "cua-driver").toLowerCase();
      const matched = releases
        .filter((r) => !r?.draft && !r?.prerelease)
        .map((r) => {
          const haystack = `${r?.tag_name || ""} ${r?.name || ""} ${(r?.assets || []).map((a) => a?.name || "").join(" ")}`.toLowerCase();
          const m = String(r?.tag_name || "").match(new RegExp(`${pkg}[-_/ ]?v?(\\d+(?:\\.\\d+){1,3})`, "i"))
            || String(r?.name || "").match(new RegExp(`${pkg}[-_/ ]?v?(\\d+(?:\\.\\d+){1,3})`, "i"));
          return { release: r, version: m ? m[1] : "", matched: haystack.includes(pkg) };
        })
        .filter((x) => x.matched && x.version)
        .sort((a, b) => compareSemver(b.version, a.version));
      const chosen = matched[0]?.release || releases.find((r) => !r?.draft && !r?.prerelease);
      const version = matched[0]?.version || String(chosen?.tag_name || "").replace(/^v/i, "");
      return { remote: version, repoUrl: String(chosen?.html_url || `https://github.com/${updateSource.repo}`), error: "" };
    } catch (err) {
      return { remote: "", repoUrl: `https://github.com/${updateSource.repo}`, error: err?.message || String(err) };
    }
  }
  return { remote: "", repoUrl: "", error: "未知更新源类型" };
}

export async function checkMcpUpdates({ useCache = true, catalog = getMcpCatalog(), fetcher = fetchRemoteVersion, localDetector = detectLocalMcpVersions } = {}) {
  if (useCache) {
    const cached = cacheGet(versionCache, "all", CACHE_TTL_MS);
    if (cached) return { ...cached, cached: true };
  }
  const localMap = cacheGet(localCache, "all", LOCAL_CACHE_TTL_MS) || cacheSet(localCache, "all", await localDetector(catalog));
  const items = await Promise.all(
    catalog.map(async (item) => {
      const src = item.updateSource || {};
      const localInfo = localMap[item.name] || { version: "", source: "" };
      if (src.type === "remote-http" || item.runtime === "http") {
        return {
          name: item.name,
          localVersion: "云端托管",
          remoteVersion: "云端托管",
          status: "remote-managed",
          source: src.label || "remote-http",
          repoUrl: "",
          error: "",
        };
      }
      const remoteInfo = await fetcher(src);
      const status = classifyVersion({
        local: localInfo.version,
        remote: remoteInfo.remote,
        error: remoteInfo.error,
      });
      return {
        name: item.name,
        localVersion: localInfo.version || "",
        localSource: localInfo.source || "",
        remoteVersion: remoteInfo.remote || "",
        status,
        source: src.label || "",
        repoUrl: remoteInfo.repoUrl || "",
        error: remoteInfo.error || "",
      };
    }),
  );
  const result = { checkedAt: new Date().toISOString(), items, byName: Object.fromEntries(items.map((i) => [i.name, i])) };
  cacheSet(versionCache, "all", result);
  return result;
}

export async function getMcpVersionSummary(catalog = getMcpCatalog()) {
  const cached = cacheGet(versionCache, "all", CACHE_TTL_MS);
  if (cached) return { ...cached, cached: true };
  const localMap = cacheGet(localCache, "all", LOCAL_CACHE_TTL_MS) || cacheSet(localCache, "all", await detectLocalMcpVersions(catalog));
  const items = catalog.map((item) => {
    const src = item.updateSource || {};
    const local = localMap[item.name] || { version: "", source: "" };
    const remoteManaged = src.type === "remote-http" || item.runtime === "http";
    return {
      name: item.name,
      localVersion: remoteManaged ? "云端托管" : local.version || "",
      localSource: local.source || "",
      remoteVersion: "",
      status: remoteManaged ? "remote-managed" : local.version ? "installed" : "not-installed",
      source: src.label || "",
      repoUrl: "",
      error: "",
    };
  });
  return { checkedAt: "", items, byName: Object.fromEntries(items.map((i) => [i.name, i])), cached: false, localOnly: true };
}

export function buildUpdateCommand(name, catalog = getMcpCatalog()) {
  const item = catalog.find((c) => c.name === name || c.id === name);
  if (!item) throw new Error(`未知的 MCP: ${name}`);
  const src = item.updateSource;
  if (!src || src.type === "remote-http") throw new Error(`${name} 为云端托管服务，无需本地更新`);
  // The catalog mount is the single source of truth. Running a different
  // global/tool install leaves the actual stdio command pinned to its old
  // version, so derive the refresh from the mounted command instead.
  const mounted = mountedCommandArgs(item);
  const fallbackCommand = Array.isArray(src.updateCommand) && src.updateCommand.length ? src.updateCommand[0] : "";
  const fallbackArgs = Array.isArray(src.updateCommand) ? src.updateCommand.slice(1) : [];
  const command = mounted.command || fallbackCommand;
  const args = mounted.args.length ? mounted.args.slice() : fallbackArgs;
  if (!command) throw new Error(`${name} 缺少可识别的更新命令`);
  if (!src.type) throw new Error(`${name} 缺少受控更新源`);
  const next = updateCommandAndArgs(item, src, command, args);
  return { item, command: next.command, args: next.args };
}

export async function updateMcpPackage(name, { execImpl = execFileAsync, catalog = getMcpCatalog(), homeDir = os.homedir() } = {}) {
  const { item, command, args } = buildUpdateCommand(name, catalog);
  const binName = command.split(/[\\/]/).pop();
  const windowsBatch = IS_WIN && /\.(?:cmd|exe)$/i.test(binName);
  const isNpmTool = item.runtime === "npx" || item.runtime === "npm";
  const candidates = [];
  if (IS_WIN && (windowsBatch || isNpmTool)) {
    const nodeDir = path.dirname(process.execPath);
    const npmCli = path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
    const npxCli = path.join(nodeDir, "node_modules", "npm", "bin", "npx-cli.js");
    if ((/^npm(?:\.cmd)?$/i.test(binName)) && fs.existsSync(npmCli)) {
      candidates.push({ bin: process.execPath, args: [npmCli, ...args] });
    } else if ((/^npx(?:\.cmd)?$/i.test(binName)) && fs.existsSync(npxCli)) {
      candidates.push({ bin: process.execPath, args: [npxCli, ...args] });
    }
  }
  if (!candidates.length || !IS_WIN) {
    const direct = command.includes("\\") || command.includes("/") ? command : findInPath(command) || command;
    candidates.push({ bin: direct, args });
  }
  if (IS_WIN && !/\.exe$/i.test(binName)) {
    const batch = findInPath(`${command}.cmd`);
    if (batch && !candidates.some((candidate) => candidate.bin.toLowerCase() === batch.toLowerCase())) {
      candidates.push({ bin: batch, args });
    }
  }
  if (!candidates.length) candidates.push({ bin: command, args });
  let result;
  let used;
  let lastError;
  for (const candidate of candidates) {
    try {
      result = await execImpl(candidate.bin, candidate.args, {
        timeout: 60000,
        windowsHide: true,
        encoding: "utf8",
        env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
      });
      used = candidate;
      break;
    } catch (err) {
      lastError = err;
    }
  }
  if (!result) {
    const err = lastError;
    if (item.id === "cua" && /^winget(?:\.exe)?$/i.test(command)) {
      const fallbackBin = detectCuaBinary();
      if (fallbackBin) {
        try {
          result = await execImpl(fallbackBin, ["update", "--apply"], { timeout: 180000, windowsHide: true, encoding: "utf8" });
          localCache.delete("all");
          versionCache.delete("all");
          return {
            name: item.name,
            command: `${fallbackBin} update --apply`,
            stdout: String(result?.stdout || "").slice(-1000),
            stderr: String(result?.stderr || "").slice(-500),
            fallback: true,
          };
        } catch { /* surface original winget error below */ }
      }
    }
    throw new Error(`更新 ${item.name} 失败: ${err?.stderr || err?.message || err}`);
  }
  localCache.delete("all");
  versionCache.delete("all");
  return {
    name: item.name,
    command: [used.bin, ...used.args].join(" ").slice(0, 500),
    stdout: String(result?.stdout || "").slice(-1000),
    stderr: String(result?.stderr || "").slice(-500),
  };
}
