import os from "node:os";
import path from "node:path";
import fs from "node:fs";

export const IS_WIN = process.platform === "win32";
export const EXE = IS_WIN ? ".exe" : "";
const PATH_CACHE_TTL_MS = 20_000;
const pathCache = new Map();

export function getMagpieConfigDir() {
  if (process.env.MAGPIE_CONFIG_DIR) {
    return process.env.MAGPIE_CONFIG_DIR;
  }
  const home = os.homedir();
  return path.join(home, ".config", "magpie");
}

export function getPluginDataDir() {
  if (process.env.MCP_BRIDGE_DATA_DIR) return process.env.MCP_BRIDGE_DATA_DIR;
  return path.join(getMagpieConfigDir(), "magpie-mcp-bridge");
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getBinDir() {
  return ensureDir(path.join(getPluginDataDir(), "bin"));
}

export function getRuntimeDir() {
  return ensureDir(path.join(getPluginDataDir(), "runtime"));
}

export function getRuntimeLayout() {
  const dir = getRuntimeDir();
  return {
    dir,
    ddnsYaml: path.join(dir, "ddns-go.yaml"),
    caddyfile: path.join(dir, "Caddyfile"),
    caddyStorageDir: path.join(dir, "caddy-data"),
  };
}

export function getConfigFilePath() {
  ensureDir(getPluginDataDir());
  return path.join(getPluginDataDir(), "config.json");
}

export function isPathInside(parentDir, candidate) {
  if (!parentDir || !candidate) return false;
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function clearPathCache() {
  pathCache.clear();
}

function pathExtensions() {
  const configured = String(process.env.PATHEXT || (IS_WIN ? ".COM;.EXE;.BAT;.CMD" : ""))
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean);
  return [...new Set(configured.map((ext) => (ext.startsWith(".") ? ext : `.${ext}`).toLowerCase()))];
}

export function findInPath(cmd) {
  const requested = String(cmd || "").trim();
  if (!requested) return "";
  const pathValue = String(process.env.PATH || process.env.Path || "");
  const extensions = pathExtensions();
  const cacheKey = `${pathValue}\0${extensions.join(";")}\0${requested}`;
  const cached = pathCache.get(cacheKey);
  if (cached && Date.now() - cached.at < PATH_CACHE_TTL_MS) return cached.value;

  const hasExtension = path.extname(requested) !== "";
  const names = IS_WIN && !hasExtension
    ? extensions.map((ext) => `${requested}${ext}`)
    : [requested];
  let found = "";
  for (const dir of pathValue.split(path.delimiter)) {
    const cleanDir = dir.trim().replace(/^"|"$/g, "");
    if (!cleanDir) continue;
    for (const name of names) {
      const candidate = path.join(cleanDir, name);
      try {
        if (fs.statSync(candidate).isFile()) {
          found = candidate;
          break;
        }
      } catch { /* continue searching */ }
    }
    if (found) break;
  }
  pathCache.set(cacheKey, { at: Date.now(), value: found });
  return found;
}

export function findMagpieBinary() {
  if (process.env.MAGPIE_BIN !== undefined) {
    const explicit = String(process.env.MAGPIE_BIN || "").trim();
    return explicit && fs.existsSync(explicit) ? explicit : "";
  }
  const candidates = [
    IS_WIN ? "D:\\Agent\\Magpie\\magpie.exe" : "",
    IS_WIN ? path.join(os.homedir(), "AppData", "Local", "Programs", "Magpie", "magpie.exe") : "",
    IS_WIN ? path.join(os.homedir(), "AppData", "Local", "Magpie", "magpie.exe") : "",
    "/usr/local/bin/magpie",
    "/opt/homebrew/bin/magpie",
    path.join(os.homedir(), ".local", "bin", "magpie"),
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return findInPath("magpie") || "";
}

export function detectExistingBinary(name, configuredPath = "") {
  const candidates = [
    configuredPath,
    path.join(getBinDir(), `${name}${EXE}`),
    IS_WIN ? `D:\\Tools\\${name}\\${name}.exe` : "",
    IS_WIN ? `C:\\Tools\\${name}\\${name}.exe` : "",
    `/usr/local/bin/${name}`,
    `/opt/homebrew/bin/${name}`,
    path.join(os.homedir(), ".local", "bin", name),
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return findInPath(name) || "";
}

export function detectExistingLocalConfigs() {
  const runtime = getRuntimeLayout();
  const legacy = getLegacySourcePaths();
  const found = {
    ddnsYaml: runtime.ddnsYaml,
    caddyfile: runtime.caddyfile,
    runtimeDir: runtime.dir,
    legacyDdnsYaml: "",
    legacyCaddyfile: "",
    magpieLibrary: path.join(getMagpieConfigDir(), "library.json"),
    magpieCallerKeys: path.join(getMagpieConfigDir(), "caller-keys.json"),
    magpieGateway: path.join(getMagpieConfigDir(), "gateway.json"),
  };

  const ddnsCandidates = [legacy.ddnsYaml, path.join(os.homedir(), ".ddns_go_config.yaml")].filter(Boolean);
  for (const p of ddnsCandidates) {
    if (fs.existsSync(p)) {
      found.legacyDdnsYaml = p;
      break;
    }
  }

  const caddyCandidates = [legacy.caddyfile].filter(Boolean);
  for (const p of caddyCandidates) {
    if (fs.existsSync(p)) {
      found.legacyCaddyfile = p;
      break;
    }
  }

  return found;
}

export function getLegacySourcePaths() {
  return {
    ddnsYaml:
      process.env.MCP_BRIDGE_LEGACY_DDNS_YAML !== undefined
        ? process.env.MCP_BRIDGE_LEGACY_DDNS_YAML
        : IS_WIN
          ? "D:\\Tools\\ddns-go\\ddns-go.yaml"
          : "",
    caddyfile:
      process.env.MCP_BRIDGE_LEGACY_CADDYFILE !== undefined
        ? process.env.MCP_BRIDGE_LEGACY_CADDYFILE
        : IS_WIN
          ? "D:\\Tools\\caddy\\Caddyfile"
          : "",
  };
}
