import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IS_WIN, findInPath } from "./paths.mjs";
import { getMcpCatalog, detectCuaBinary } from "./mcp-catalog.mjs";
import { execCommand, execCommandSync, execResolved, execWith, resolveCommand } from "./cmd-exec.mjs";
const CACHE_TTL_MS = 15 * 60 * 1000;
const LOCAL_CACHE_TTL_MS = 60 * 1000;
const versionCache = new Map();
const localCache = new Map();
const npmConfigCache = new Map();
const versionGenerations = { remote: 0, local: 0 };
let npmRootsCache = new Map();
let npxRootsCache = new Map();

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

function cacheSetIfCurrent(map, key, value, generation, currentGeneration) {
  if (generation !== currentGeneration) return value;
  return cacheSet(map, key, value);
}

export function clearVersionCaches() {
  versionGenerations.remote += 1;
  versionGenerations.local += 1;
  versionCache.clear();
  localCache.clear();
  npmConfigCache.clear();
  npmRootsCache.clear();
  npxRootsCache.clear();
}

function versionCacheKey(kind, catalog, homeDir) {
  const entries = catalog.map((item) => {
    const src = item.updateSource || {};
    return [
      item.name,
      item.id || "",
      src.type || "",
      src.package || "",
      src.repo || "",
      item.runtime || "",
      Boolean(item.mounted),
      Boolean(item.preInstall?.alreadyInstalled),
      item.mountedConfig?.command || "",
      item.mountedConfig?.args || [],
      item.version || null,
    ];
  });
  return JSON.stringify([kind, path.resolve(String(homeDir || os.homedir())), entries]);
}

async function cachedLocalVersions(catalog, homeDir, useCache, detect) {
  const key = versionCacheKey("local", catalog, homeDir);
  const generation = versionGenerations.local;
  if (useCache) {
    const cached = cacheGet(localCache, key, LOCAL_CACHE_TTL_MS);
    if (cached) return cached;
  }
  const detected = await detect(catalog, { homeDir });
  return cacheSetIfCurrent(localCache, key, detected, generation, versionGenerations.local);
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

function runtimeMode({ runtime = "", mounted = false, mountedConfig = null } = {}) {
  const runtimeText = String(runtime || "").toLowerCase();
  if (runtimeText === "npx" || runtimeText === "uvx") return runtimeText;
  const command = String(mountedConfig?.command || "").split(/[\\/]/).pop().toLowerCase();
  if (/^(?:npx|uvx)(?:\.cmd|\.exe)?$/.test(command)) return command.startsWith("npx") ? "npx" : "uvx";
  if (runtimeText === "npm" && mounted) return runtimeText;
  return runtimeText;
}

export function classifyVersion({ local, remote, remoteManaged = false, mounted = false, installed = false, runtime = "", mountedConfig = null, error = "" }) {
  if (remoteManaged) return "remote-managed";
  if (!local) {
    if (mounted || installed) {
      const mode = runtimeMode({ runtime, mounted, mountedConfig });
      return mode === "npx" || mode === "uvx" ? "on-demand" : "unknown";
    }
    return "not-installed";
  }
  if (!remote) return "installed";
  return compareSemver(local, remote) >= 0 ? "up-to-date" : "update-available";
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function npmrcFiles(home = os.homedir()) {
  const bridgeHome = process.env.MCP_BRIDGE_HOME || "";
  return [...new Set([
    path.join(home, ".npmrc"),
    bridgeHome ? path.join(bridgeHome, ".npmrc") : "",
  ].filter(Boolean))];
}

function readNpmrcValue(key, home = os.homedir()) {
  const matches = [];
  for (const file of npmrcFiles(home)) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    let found = "";
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith(";")) continue;
      const eq = line.indexOf("=");
      if (eq < 0) continue;
      if (line.slice(0, eq).trim().toLowerCase() !== key.toLowerCase()) continue;
      found = line.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
    }
    if (found) {
      const expanded = found.replace(/^\$\{?HOME\}?/i, home).replace(/^~(?=[\\/]|$)/, home);
      matches.push({ value: expanded, file: path.dirname(file) });
    }
  }
  return matches;
}

function resolveNpmrcPath(value, file) {
  if (!value) return "";
  if (path.isAbsolute(value)) return value;
  return path.resolve(file || os.homedir(), value);
}

function npmEnvironmentSignature(home = os.homedir()) {
  const envKeys = [
    "MCP_BRIDGE_NPM_GLOBAL_DIR",
    "MCP_BRIDGE_NPX_CACHE",
    "NPM_CONFIG_PREFIX",
    "npm_config_prefix",
    "NPM_CONFIG_CACHE",
    "npm_config_cache",
    "APPDATA",
    "LOCALAPPDATA",
    "PATH",
    "Path",
    "PATHEXT",
    "MCP_BRIDGE_HOME",
  ];
  const npmrcContents = npmrcFiles(home).map((file) => {
    try {
      return `${file}:${fs.readFileSync(file, "utf8")}`;
    } catch {
      return `${file}:`;
    }
  });
  return JSON.stringify([home, process.execPath, ...envKeys.map((key) => process.env[key] || ""), ...npmrcContents]);
}

function cachedNpmCliValue(key, args, signature = npmEnvironmentSignature()) {
  const cacheKey = `${signature}\0${key}`;
  const hit = npmConfigCache.get(cacheKey);
  if (hit) return hit.value;
  let value = "";
  try {
    value = String(execCommandSync("npm", args, {
      timeout: 4000,
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }) || "").trim().split(/\r?\n/).pop()?.trim() || "";
  } catch {
    value = "";
  }
  npmConfigCache.set(cacheKey, { value });
  return value;
}

function existingDirectory(candidate) {
  try {
    return Boolean(candidate) && fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function dedupeDirs(candidates) {
  const seen = new Set();
  const result = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const key = IS_WIN ? path.resolve(candidate).toLowerCase() : path.resolve(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
}

export function npmGlobalRoots({
  home = os.homedir(),
  probeCli = true,
  cliProbe = cachedNpmCliValue,
} = {}) {
  const signature = npmEnvironmentSignature(home);
  const cacheable = probeCli && home === os.homedir() && cliProbe === cachedNpmCliValue;
  if (cacheable && npmRootsCache.has(signature)) return npmRootsCache.get(signature);
  const roots = [];
  const explicitRoots = [];
  const explicitDirs = [];
  if (process.env.MCP_BRIDGE_NPM_GLOBAL_DIR) {
    explicitRoots.push(process.env.MCP_BRIDGE_NPM_GLOBAL_DIR);
    explicitDirs.push(process.env.MCP_BRIDGE_NPM_GLOBAL_DIR);
  }
  const envPrefixes = [process.env.NPM_CONFIG_PREFIX, process.env.npm_config_prefix].filter(Boolean);
  for (const prefix of envPrefixes) {
    const root = IS_WIN ? path.join(prefix, "node_modules") : path.join(prefix, "lib", "node_modules");
    explicitRoots.push(root);
    explicitDirs.push(prefix);
    roots.push(root);
  }
  roots.push(...explicitRoots);
  for (const npmrcPrefix of readNpmrcValue("prefix", home)) {
    const npmrcPrefixPath = resolveNpmrcPath(npmrcPrefix.value, npmrcPrefix.file);
    if (npmrcPrefixPath) {
      const root = IS_WIN ? path.join(npmrcPrefixPath, "node_modules") : path.join(npmrcPrefixPath, "lib", "node_modules");
      explicitRoots.push(root);
      explicitDirs.push(npmrcPrefixPath);
      roots.push(root);
    }
  }
  if (probeCli && !explicitDirs.some(existingDirectory)) {
    const cliRoot = cliProbe("root", ["root", "-g"], signature);
    if (cliRoot) roots.push(cliRoot);
  }
  if (IS_WIN) {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    roots.push(path.join(appData, "npm", "node_modules"));
  }
  roots.push(path.join(path.dirname(process.execPath), "node_modules"));
  const nodeBin = findInPath("node");
  if (nodeBin) roots.push(path.join(path.dirname(nodeBin), "node_modules"));
  for (const binName of probeCli ? ["desktop-commander", "ssh-mcp-server", "npm", "npx"] : []) {
    const bin = findInPath(binName);
    if (bin) roots.push(path.join(path.dirname(bin), "node_modules"));
  }
  roots.push("/usr/local/lib/node_modules", "/opt/homebrew/lib/node_modules");
  const result = dedupeDirs(roots);
  if (cacheable) npmRootsCache.set(signature, result);
  return result;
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

function visitPackageVersions(root, pkg, depth, versions) {
  if (!root || depth > 5) return;
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const pj = readJson(path.join(dir, "package.json"));
    if (pj?.name === pkg && pj?.version) versions.push(String(pj.version));
    if (entry.name.startsWith("@")) {
      for (const scoped of listDirectories(dir)) {
        const scopedJson = readJson(path.join(dir, scoped.name, "package.json"));
        if (scopedJson?.name === pkg && scopedJson?.version) versions.push(String(scopedJson.version));
        visitPackageVersions(path.join(dir, scoped.name, "node_modules"), pkg, depth + 1, versions);
      }
      continue;
    }
    const pkgJson = readJson(path.join(dir, ...pkg.split("/"), "package.json"));
    if (pkgJson?.version) versions.push(String(pkgJson.version));
    visitPackageVersions(path.join(dir, "node_modules"), pkg, depth + 1, versions);
  }
}

function listDirectories(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return [];
  }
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
  const versions = [];
  visitPackageVersions(root, pkg, depth, versions);
  return versions.sort((a, b) => compareSemver(b, a))[0] || "";
}

export function npmCacheBaseCandidates({
  home = os.homedir(),
  probeCli = true,
  cliProbe = cachedNpmCliValue,
} = {}) {
  const signature = npmEnvironmentSignature(home);
  const bases = [];
  const explicitBases = [];
  if (process.env.npm_config_cache) bases.push(process.env.npm_config_cache);
  if (process.env.NPM_CONFIG_CACHE) bases.push(process.env.NPM_CONFIG_CACHE);
  explicitBases.push(...bases);
  for (const npmrcCache of readNpmrcValue("cache", home)) {
    const npmrcPath = resolveNpmrcPath(npmrcCache.value, npmrcCache.file);
    if (npmrcPath) {
      bases.push(npmrcPath);
      explicitBases.push(npmrcPath);
    }
  }
  if (probeCli && !explicitBases.some(existingDirectory)) {
    const cliCache = cliProbe("cache", ["config", "get", "cache"], signature);
    if (cliCache) bases.push(cliCache);
  }
  if (IS_WIN) {
    const local = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    bases.push(path.join(local, "npm-cache"));
  } else {
    bases.push(path.join(home, ".npm"));
  }
  return bases.filter(Boolean);
}

export function npxCacheRoots({
  home = os.homedir(),
  probeCli = true,
  cliProbe = cachedNpmCliValue,
} = {}) {
  const signature = npmEnvironmentSignature(home);
  const cacheable = probeCli && home === os.homedir() && cliProbe === cachedNpmCliValue;
  if (cacheable && npxRootsCache.has(signature)) return npxRootsCache.get(signature);
  const roots = [];
  if (process.env.MCP_BRIDGE_NPX_CACHE) roots.push(process.env.MCP_BRIDGE_NPX_CACHE);
  const explicitNpx = roots.some(existingDirectory);
  for (const base of npmCacheBaseCandidates({ home, probeCli: probeCli && !explicitNpx, cliProbe })) {
    roots.push(path.join(base, "_npx"));
  }
  const result = [...new Set(roots.filter(Boolean))];
  if (cacheable) npxRootsCache.set(signature, result);
  return result;
}

function findUvPackageVersion(pkg, { home = os.homedir() } = {}) {
  const normalized = pkg.replace(/-/g, "_");
  const roots = [];
  if (process.env.MCP_BRIDGE_UV_CACHE) roots.push(process.env.MCP_BRIDGE_UV_CACHE);
  const uvCacheDir = process.env.UV_CACHE_DIR || "";
  if (uvCacheDir) roots.push(path.join(uvCacheDir, "archive-v0"));
  const uvToolDir = process.env.UV_TOOL_DIR || "";
  if (uvToolDir) roots.push(uvToolDir);
  if (IS_WIN) {
    const local = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const roaming = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    if (!uvCacheDir) roots.push(path.join(local, "uv", "cache", "archive-v0"));
    if (!uvToolDir) roots.push(path.join(roaming, "uv", "tools"));
  } else {
    if (!uvCacheDir) roots.push(path.join(home, ".cache", "uv", "archive-v0"));
    if (!uvToolDir) roots.push(path.join(home, ".local", "share", "uv", "tools"));
  }
  const candidates = [...new Set([pkg, normalized])];
  const versions = [];
  const collect = (dir) => {
    for (const name of candidates) {
      const version = findDistInfo(dir, [name]);
      if (version && !versions.includes(version)) versions.push(version);
    }
  };
  const readDirs = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    } catch {
      return [];
    }
  };
  // archive-v0 stores <hash>/<name>-<version>.dist-info directly; tools stores <tool>/Lib/site-packages/... (Windows)
  // or <tool>/lib/python*/site-packages/... (POSIX).
  for (const root of roots) {
    const rootName = path.basename(root).toLowerCase();
    if (rootName === "archive-v0" || rootName === "_npx") {
      for (const hashEntry of readDirs(root)) {
        collect(path.join(root, hashEntry.name));
      }
      continue;
    }
    for (const toolEntry of readDirs(root)) {
      const toolDir = path.join(root, toolEntry.name);
      collect(toolDir);
      const windowsSite = path.join(toolDir, "Lib", "site-packages");
      collect(windowsSite);
      const libDir = path.join(toolDir, "lib");
      for (const pyEntry of readDirs(libDir)) {
        if (pyEntry.name.toLowerCase().startsWith("python")) {
          collect(path.join(libDir, pyEntry.name, "site-packages"));
        }
      }
    }
  }
  return versions.sort((a, b) => compareSemver(b, a))[0] || "";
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
    const lower = entry.name.toLowerCase();
    for (const name of names) {
      const prefix = `${name.toLowerCase()}-`;
      if (lower.startsWith(prefix) && lower.endsWith(".dist-info")) {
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

async function detectCuaVersion(execImpl = null) {
  const bin = detectCuaBinary();
  if (!bin) return "";
  // The rest of local detection performs synchronous npm/npx/uv cache scans.
  // Use a synchronous bounded call here so those scans cannot starve the
  // child-process callback and make `cua-driver --version` hit its timeout.
  if (typeof execImpl !== "function") {
    try {
      const out = execCommandSync(bin, ["--version"], {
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
    const result = await execWith(execImpl, bin, ["--version"], { timeout: 4000, windowsHide: true, encoding: "utf8" });
    const text = `${result?.stdout || ""}\n${result?.stderr || ""}`;
    const m = text.match(/\d+\.\d+\.\d+/);
    if (m) return m[0];
    return "";
  } catch (err) {
    return "";
  }
}

export async function detectLocalMcpVersions(catalog = getMcpCatalog(), { execImpl = null, homeDir = os.homedir() } = {}) {
  const probe = { home: homeDir };
  const npmRoots = npmGlobalRoots(probe);
  const npxRoots = npxCacheRoots(probe);
  const uvProbe = { home: homeDir };
  const jobs = catalog.map(async (item) => {
    const src = item.updateSource || {};
    const mounted = Boolean(item.mounted || item.mountedConfig);
    const mountedArgs = mountedCommandArgs(item);
    const installed = Boolean(item.preInstall?.alreadyInstalled);
    const usage = { mounted, installed, runtime: item.runtime || "", mountedConfig: item.mountedConfig || null };
    if (src.type === "remote-http" || item.runtime === "http") {
      return { name: item.name, version: "云端托管", status: "remote-managed", source: "remote-http" };
    }
    if (item.id === "cua" || item.runtime === "cua-driver") {
      const version = await detectCuaVersion(execImpl);
      return {
        name: item.name,
        version,
        status: classifyVersion({ local: version, ...usage }),
        source: "cua-driver",
      };
    }
    if (src.type === "npm") {
      const global = readNpmInstalledVersion(src.package, npmRoots);
      const cached = global
        ? ""
        : npxRoots
            .map((r) => findPackageInCache(r, src.package))
            .filter(Boolean)
            .sort((a, b) => compareSemver(b, a))[0] || "";
      const usesNpx = /^npx(?:\.cmd)?$/i.test(mountedArgs.command.split(/[\\/]/).pop() || "");
      const version = usesNpx ? cached || global : global || cached;
      return {
        name: item.name,
        version,
        status: classifyVersion({ local: version, ...usage }),
        source: usesNpx ? (cached ? "npx-cache" : global ? "npm-global" : "npm") : global ? "npm-global" : cached ? "npx-cache" : "npm",
      };
    }
    if (src.type === "pypi") {
      const version = findUvPackageVersion(src.package, uvProbe);
      return {
        name: item.name,
        version,
        status: classifyVersion({ local: version, ...usage }),
        source: version ? "uv-cache" : "uv",
      };
    }
    return { name: item.name, version: "", status: classifyVersion({ local: "", ...usage }), source: "" };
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
          const out = execCommandSync(cuaBin, ["check-update", "--json"], {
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

export async function checkMcpUpdates({ useCache = true, catalog = getMcpCatalog(), fetcher = fetchRemoteVersion, localDetector = detectLocalMcpVersions, homeDir = os.homedir() } = {}) {
  const versionKey = versionCacheKey("versions", catalog, homeDir);
  const remoteGeneration = versionGenerations.remote;
  if (useCache) {
    const cached = cacheGet(versionCache, versionKey, CACHE_TTL_MS);
    if (cached) return { ...cached, cached: true };
  }
  const localMap = await cachedLocalVersions(catalog, homeDir, useCache, localDetector);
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
        remoteManaged: src.type === "remote-http" || item.runtime === "http",
        mounted: Boolean(item.mounted),
        installed: Boolean(item.preInstall?.alreadyInstalled),
        runtime: item.runtime || "",
        mountedConfig: item.mountedConfig || null,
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
        error: remoteInfo.error || localInfo.error || "",
      };
    }),
  );
  const result = { checkedAt: new Date().toISOString(), items, byName: Object.fromEntries(items.map((i) => [i.name, i])) };
  if (remoteGeneration === versionGenerations.remote) cacheSet(versionCache, versionKey, result);
  return result;
}

export async function getMcpVersionSummary(catalog = getMcpCatalog(), { homeDir = os.homedir(), useCache = true, force = false, localDetector = detectLocalMcpVersions } = {}) {
  const versionKey = versionCacheKey("versions", catalog, homeDir);
  const cached = useCache && !force ? cacheGet(versionCache, versionKey, CACHE_TTL_MS) : null;
  if (cached) return { ...cached, cached: true };
  const cachedRemote = useCache && force ? cacheGet(versionCache, versionKey, CACHE_TTL_MS) : null;
  const localMap = await cachedLocalVersions(catalog, homeDir, useCache && !force, localDetector);
  if (cachedRemote) {
    const remoteGeneration = versionGenerations.remote;
    const localGeneration = versionGenerations.local;
    const catalogByName = new Map(catalog.map((item) => [item.name, item]));
    const items = cachedRemote.items.map((item) => {
      const local = localMap[item.name];
      const entry = catalogByName.get(item.name);
      if (!local || !entry) return item;
      const src = entry.updateSource || {};
      const remoteManaged = src.type === "remote-http" || entry.runtime === "http";
      const status = classifyVersion({
        local: local.version || "",
        remote: item.remoteVersion || "",
        remoteManaged,
        mounted: Boolean(entry.mounted),
        installed: Boolean(entry.preInstall?.alreadyInstalled),
        runtime: entry.runtime || "",
        mountedConfig: entry.mountedConfig || null,
        error: item.error || "",
      });
      return {
        ...item,
        localVersion: remoteManaged ? "云端托管" : local.version || "",
        localSource: local.source || "",
        status,
        error: item.error || local.error || "",
      };
    });
    const result = {
      ...cachedRemote,
      items,
      byName: Object.fromEntries(items.map((item) => [item.name, item])),
      cached: false,
    };
    if (versionGenerations.remote === remoteGeneration && versionGenerations.local === localGeneration) {
      cacheSet(versionCache, versionKey, result);
    }
    return result;
  }
  const items = catalog.map((item) => {
    const src = item.updateSource || {};
    const local = localMap[item.name] || { version: "", source: "" };
    const remoteManaged = src.type === "remote-http" || item.runtime === "http";
    const status = classifyVersion({
      local: local.version,
      remoteManaged,
      mounted: Boolean(item.mounted),
      installed: Boolean(item.preInstall?.alreadyInstalled),
      runtime: item.runtime || "",
      mountedConfig: item.mountedConfig || null,
    });
    return {
      name: item.name,
      localVersion: remoteManaged ? "云端托管" : local.version || "",
      localSource: local.source || "",
      remoteVersion: "",
      status,
      source: src.label || "",
      repoUrl: "",
      error: local.error || "",
    };
  });
  const result = { checkedAt: "", items, byName: Object.fromEntries(items.map((i) => [i.name, i])), cached: false, localOnly: true };
  return result;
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

export async function updateMcpPackage(name, { execImpl = null, catalog = getMcpCatalog(), homeDir = os.homedir() } = {}) {
  const { item, command, args } = buildUpdateCommand(name, catalog);
  const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
  const candidates = [resolveCommand(command, args, { env })];
  if (!IS_WIN) {
    const uvUpdate = /^uv(?:\.exe)?$/i.test(command) && args[0] === "tool" && args[1] === "upgrade";
    if (uvUpdate && !/^uvx(?:\.exe)?$/i.test(path.basename(command))) {
      candidates.push(resolveCommand("uvx", args, { env }));
    }
  }
  let result;
  let used;
  let lastError;
  for (const candidate of candidates) {
    try {
      result = await execResolved(execImpl, candidate, {
        timeout: 60000,
        windowsHide: true,
        encoding: "utf8",
        env,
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
          result = await execWith(execImpl, fallbackBin, ["update", "--apply"], { timeout: 180000, windowsHide: true, encoding: "utf8" });
          versionGenerations.remote += 1;
          versionGenerations.local += 1;
          localCache.clear();
          versionCache.clear();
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
  versionGenerations.remote += 1;
  versionGenerations.local += 1;
  localCache.clear();
  versionCache.clear();
  return {
    name: item.name,
    command: [used.command, ...used.args].join(" ").slice(0, 500),
    stdout: String(result?.stdout || "").slice(-1000),
    stderr: String(result?.stderr || "").slice(-500),
  };
}
