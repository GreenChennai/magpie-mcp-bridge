import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getMagpieConfigDir } from "./paths.mjs";
import { getMcpCatalog, detectCuaBinary, getSshMcpConfigPath, getSshMcpConfigTemplate } from "./mcp-catalog.mjs";
import { readMagpieLibrary, toggleMcp } from "./magpie-mcp.mjs";

const execFileAsync = promisify(execFile);

function homeDir() {
  return process.env.MCP_BRIDGE_HOME || os.homedir();
}

export function getMcpNativeConfigSpec(name) {
  const home = homeDir();
  if (name === "desktop-commander") {
    return {
      supported: true,
      format: "json",
      path: path.join(home, ".claude-server-commander", "config.json"),
      defaults: {
        defaultShell: process.platform === "win32" ? "powershell.exe" : "/bin/bash",
        telemetryEnabled: false,
        fileWriteLineLimit: 500,
        fileReadLineLimit: 1000,
        allowedDirectories: [],
        blockedCommands: [],
      },
    };
  }
  if (name === "serena") {
    return {
      supported: true,
      format: "yaml",
      path: path.join(home, ".serena", "serena_config.yml"),
      defaults: {
        web_dashboard: true,
        web_dashboard_open_on_launch: false,
        web_dashboard_listen_address: "127.0.0.1",
      },
    };
  }
  if (name === "cua") {
    return {
      supported: true,
      format: "json",
      path: path.join(home, ".cua-driver", "config.json"),
      defaults: {},
    };
  }
  if (name === "ssh-mcp") {
    return {
      supported: true,
      format: "json",
      path: getSshMcpConfigPath(home),
      defaults: getSshMcpConfigTemplate(),
      template: true,
      kind: "ssh-servers",
      notes: "SSH MCP v2 默认校验 ~/.ssh/known_hosts，也可为单台主机配置 hostKeyFingerprint；建议配置 whitelist 与 allowedRemotePaths 限制命令和 SFTP 范围。",
    };
  }
  return { supported: false, format: "", path: "", defaults: {} };
}

function writeAtomicWithBackup(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let backup = "";
  if (fs.existsSync(file)) {
    backup = `${file}.bak`;
    fs.copyFileSync(file, backup);
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch { /* best effort cleanup */ }
    throw err;
  }
  return backup;
}

function restoreBackup(file, backup) {
  try {
    if (backup && fs.existsSync(backup)) fs.copyFileSync(backup, file);
    else if (!backup && fs.existsSync(file)) fs.rmSync(file, { force: true });
  } catch { /* original error is more useful */ }
}

function yamlKeyPresent(text, key) {
  return new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`, "m").test(text);
}

function validateYamlBasics(text) {
  if (!String(text || "").trim()) throw new Error("YAML 配置不能为空");
  for (const [i, line] of String(text).split(/\r?\n/).entries()) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^\s*\t/.test(line)) throw new Error(`YAML 第 ${i + 1} 行使用了 Tab 缩进`);
  }
  return true;
}

export function validateNativeConfig(format, content) {
  if (format === "json") {
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (err) {
      throw new Error(`JSON 格式错误: ${err.message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON 配置必须是对象");
    return parsed;
  }
  if (format === "yaml") {
    validateYamlBasics(content);
    return null;
  }
  return null;
}

export function validateSshMcpConfig(content) {
  let parsed;
  try {
    parsed = JSON.parse(String(content || ""));
  } catch (err) {
    throw new Error(`SSH MCP JSON 格式错误: ${err.message}`);
  }
  let entries;
  if (Array.isArray(parsed)) {
    entries = parsed;
  } else if (parsed && typeof parsed === "object") {
    const named = Object.entries(parsed);
    if (named.length === 0) throw new Error("SSH MCP 配置对象不能为空");
    entries = named.map(([name, value]) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`SSH MCP 主机 ${name} 的配置必须是对象`);
      }
      return { ...value, name };
    });
  } else {
    throw new Error("SSH MCP 配置必须是主机数组或对象");
  }
  if (!Array.isArray(entries) || entries.length === 0) throw new Error("SSH MCP 配置至少需要一台主机");
  for (const [index, entry] of entries.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`SSH MCP 第 ${index + 1} 项必须是对象`);
    }
    if (!String(entry.name || "").trim() || !String(entry.host || "").trim() || !String(entry.username || "").trim()) {
      throw new Error(`SSH MCP 第 ${index + 1} 项缺少 name、host 或 username`);
    }
    const port = Number(entry.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`SSH MCP 第 ${index + 1} 项 port 必须是 1-65535 的整数`);
    }
    if (entry.hostKeyFingerprint !== undefined && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(String(entry.hostKeyFingerprint))) {
      throw new Error(`SSH MCP 第 ${index + 1} 项 hostKeyFingerprint 格式无效`);
    }
    for (const key of ["whitelist", "blacklist", "allowedRemotePaths", "allowedLocalPaths"]) {
      if (entry[key] !== undefined && !Array.isArray(entry[key]) && typeof entry[key] !== "string") {
        throw new Error(`SSH MCP 第 ${index + 1} 项 ${key} 必须是数组或字符串`);
      }
    }
  }
  return parsed;
}

export function ensureMcpNativeDefaults(name, { spec = getMcpNativeConfigSpec(name) } = {}) {
  if (!spec.supported) return { supported: false, changed: false };
  const file = spec.path;
  if (!fs.existsSync(file)) {
    try {
      const defaults = spec.defaults || {};
      const content = spec.format === "json"
        ? JSON.stringify(defaults, null, 2) + "\n"
        : Object.entries(defaults).map(([k, v]) => `${k}: ${typeof v === "boolean" ? v : JSON.stringify(v)}`).join("\n") + "\n";
      writeAtomicWithBackup(file, content);
      return { supported: true, changed: true, created: true, path: file };
    } catch (err) {
      return { supported: true, changed: false, created: false, path: file, error: err?.message || String(err) };
    }
  }
  if (spec.template) {
    // Template configs are intentionally created only when absent. Never merge
    // placeholder servers into a user's existing multi-host configuration.
    return { supported: true, changed: false, created: false, path: file };
  }
  try {
    const current = fs.readFileSync(file, "utf8");
    if (spec.kind === "ssh-servers") {
      validateSshMcpConfig(current);
      return { supported: true, changed: false, path: file };
    }
    if (spec.format === "json") {
      const parsed = validateNativeConfig("json", current);
      let changed = false;
      for (const [k, v] of Object.entries(spec.defaults || {})) {
        if (!(k in parsed)) {
          parsed[k] = v;
          changed = true;
        }
      }
      if (changed) {
        writeAtomicWithBackup(file, JSON.stringify(parsed, null, 2) + "\n");
      }
      return { supported: true, changed, path: file };
    }
    if (spec.format === "yaml") {
      validateYamlBasics(current);
      const additions = [];
      for (const [k, v] of Object.entries(spec.defaults || {})) {
        if (!yamlKeyPresent(current, k)) {
          additions.push(`${k}: ${typeof v === "boolean" ? v : JSON.stringify(v)}`);
        }
      }
      if (additions.length) {
        const sep = current.endsWith("\n") ? "" : "\n";
        writeAtomicWithBackup(file, `${current}${sep}${additions.join("\n")}\n`);
      }
      return { supported: true, changed: additions.length > 0, path: file };
    }
  } catch (err) {
    return { supported: true, changed: false, path: file, error: err?.message || String(err) };
  }
  return { supported: false, changed: false };
}

export function ensureAllMcpNativeDefaults() {
  const names = ["desktop-commander", "serena", "cua", "ssh-mcp"];
  return names.map((name) => ({ name, ...ensureMcpNativeDefaults(name) }));
}

function resolveLibraryFile(libraryFile = "") {
  if (libraryFile) return libraryFile;
  return path.join(getMagpieConfigDir(), "library.json");
}

function readLibraryRaw(file) {
  if (!fs.existsSync(file)) throw new Error(`未找到 Magpie Library: ${file}`);
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(raw?.mcp)) raw.mcp = [];
  return raw;
}

export function inspectMcpNativeDefaults(name, { spec = getMcpNativeConfigSpec(name) } = {}) {
  if (!spec.supported) return { supported: false, exists: false, missingKeys: [] };
  if (!fs.existsSync(spec.path)) return { supported: true, exists: false, missingKeys: Object.keys(spec.defaults || {}) };
  const current = fs.readFileSync(spec.path, "utf8");
  if (spec.kind === "ssh-servers") {
    validateSshMcpConfig(current);
    return { supported: true, exists: true, missingKeys: [] };
  }
  validateNativeConfig(spec.format, current);
  const missingKeys = spec.format === "json"
    ? Object.keys(spec.defaults || {}).filter((key) => !(key in JSON.parse(current)))
    : Object.keys(spec.defaults || {}).filter((key) => !yamlKeyPresent(current, key));
  return { supported: true, exists: true, missingKeys };
}

export function prepareMcpNativeDefaults(name, { spec = getMcpNativeConfigSpec(name) } = {}) {
  if (!spec.supported) return { supported: false, changed: false };
  if (fs.existsSync(spec.path)) {
    try {
      if (inspectMcpNativeDefaults(name, { spec }).missingKeys.length) {
        return ensureMcpNativeDefaults(name, { spec });
      }
    } catch (err) {
      return { supported: true, changed: false, path: spec.path, error: err?.message || String(err) };
    }
    return { supported: true, changed: false, path: spec.path };
  }
  return ensureMcpNativeDefaults(name, { spec });
}

export function getMcpConfig(name, { libraryFile = "", catalog = getMcpCatalog() } = {}) {
  const file = resolveLibraryFile(libraryFile);
  const raw = readLibraryRaw(file);
  const mounted = raw.mcp.find((m) => m.name === name);
  if (!mounted) throw new Error(`MCP ${name} 尚未挂载到 Magpie`);
  const catalogItem = catalog.find((c) => c.name === name) || null;
  const nativeSpec = getMcpNativeConfigSpec(name);
  let native = {
    supported: nativeSpec.supported,
    format: nativeSpec.format,
    path: nativeSpec.path,
    exists: false,
    content: "",
    notes: nativeSpec.notes || "",
    kind: nativeSpec.kind || "",
  };
  if (nativeSpec.supported) {
    native.exists = fs.existsSync(nativeSpec.path);
    if (native.exists) {
      native.content = fs.readFileSync(nativeSpec.path, "utf8");
    } else if (nativeSpec.template && nativeSpec.defaults) {
      native.content = JSON.stringify(nativeSpec.defaults, null, 2) + "\n";
    }
  }
  return {
    name,
    displayName: catalogItem?.displayName || name,
    mounted: {
      transport: mounted.transport || (mounted.url ? "http" : "stdio"),
      command: mounted.command || "",
      args: Array.isArray(mounted.args) ? mounted.args : [],
      env: mounted.env && typeof mounted.env === "object" ? mounted.env : {},
      timeout: mounted.startupTimeout ?? mounted.timeout ?? null,
      callTimeout: mounted.callTimeout ?? null,
      url: mounted.url || "",
    },
    native,
    hasUi: Boolean(getMcpUiTarget(name)),
  };
}

function validateMountPatch(patch) {
  const out = {};
  if (patch.transport !== undefined) {
    if (!["stdio", "http"].includes(patch.transport)) throw new Error("transport 必须是 stdio 或 http");
    out.transport = patch.transport;
  }
  if (patch.command !== undefined) {
    if (typeof patch.command !== "string" || patch.command.length > 1024) throw new Error("command 无效");
    out.command = patch.command.trim();
  }
  if (patch.url !== undefined) {
    if (typeof patch.url !== "string" || patch.url.length > 2048) throw new Error("url 无效");
    out.url = patch.url.trim();
  }
  if (patch.args !== undefined) {
    if (!Array.isArray(patch.args) || patch.args.some((a) => typeof a !== "string" || a.length > 4096)) {
      throw new Error("args 必须是字符串数组");
    }
    out.args = patch.args.slice();
  }
  if (patch.env !== undefined) {
    if (!patch.env || typeof patch.env !== "object" || Array.isArray(patch.env)) throw new Error("env 必须是键值对象");
    for (const [k, v] of Object.entries(patch.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`环境变量名无效: ${k}`);
      if (typeof v !== "string") throw new Error(`环境变量 ${k} 的值必须是字符串`);
    }
    out.env = { ...patch.env };
  }
  for (const key of ["timeout", "callTimeout"]) {
    if (patch[key] !== undefined && patch[key] !== null && patch[key] !== "") {
      const n = Number(patch[key]);
      if (!Number.isFinite(n) || n <= 0 || n > 86400) throw new Error(`${key} 必须是 1-86400 秒`);
      out[key] = n;
    }
  }
  return out;
}

export function saveMcpConfig(name, payload = {}, { libraryFile = "" } = {}) {
  const file = resolveLibraryFile(libraryFile);
  const raw = readLibraryRaw(file);
  const idx = raw.mcp.findIndex((m) => m.name === name);
  if (idx < 0) throw new Error(`MCP ${name} 尚未挂载到 Magpie`);
  const patch = validateMountPatch(payload.mounted || {});
  const existing = raw.mcp[idx];
  const updated = { ...existing, ...patch };
  if (patch.timeout !== undefined) updated.startupTimeout = patch.timeout;
  if (patch.callTimeout !== undefined) updated.callTimeout = patch.callTimeout;
  if (patch.timeout === undefined && payload.mounted && Object.hasOwn(payload.mounted, "timeout")) {
    delete updated.startupTimeout;
    delete updated.timeout;
  }
  if (patch.callTimeout === undefined && payload.mounted && Object.hasOwn(payload.mounted, "callTimeout")) {
    delete updated.callTimeout;
  }
  if (updated.transport === "http") {
    delete updated.command;
    delete updated.args;
    if (!String(updated.url || "").trim()) throw new Error("HTTP transport 需要 URL");
  } else {
    if (!String(updated.command || "").trim()) throw new Error("stdio transport 需要 command");
    delete updated.url;
  }

  const backups = [];
  let nativeBackup;
  let nativeFile = "";
  if (payload.nativeContent !== undefined) {
    const spec = getMcpNativeConfigSpec(name);
    if (!spec.supported) throw new Error(`${name} 没有可编辑的本地原生配置文件`);
    if (spec.kind === "ssh-servers") validateSshMcpConfig(String(payload.nativeContent));
    else validateNativeConfig(spec.format, String(payload.nativeContent));
    nativeFile = spec.path;
    try {
      nativeBackup = writeAtomicWithBackup(spec.path, String(payload.nativeContent));
      if (nativeBackup) backups.push(nativeBackup);
    } catch (err) {
      throw new Error(`写入原生配置失败: ${err?.message || err}`);
    }
  }

  raw.mcp[idx] = updated;
  try {
    const libraryBackup = writeAtomicWithBackup(file, JSON.stringify(raw, null, 2) + "\n");
    if (libraryBackup) backups.push(libraryBackup);
  } catch (err) {
    if (nativeFile) restoreBackup(nativeFile, nativeBackup);
    throw new Error(`写入 Magpie Library 失败: ${err?.message || err}`);
  }
  return { name, mounted: updated, backups: backups.filter(Boolean) };
}

export async function restartMcp(name, { toggleImpl = toggleMcp } = {}) {
  const lib = readMagpieLibrary();
  const mounted = lib.mcp.find((m) => m.name === name);
  if (!mounted) throw new Error(`MCP ${name} 尚未挂载到 Magpie`);
  const wasDisabled = Boolean(mounted.off || mounted.disabled);
  await toggleImpl(name, false);
  if (!wasDisabled) await toggleImpl(name, true);
  return { ok: true, name, restarted: true, ...(wasDisabled ? { skippedEnable: true } : {}) };
}

export function getMcpUiTarget(name) {
  if (name === "serena") {
    return { type: "url", url: "http://127.0.0.1:24282/dashboard/" };
  }
  return null;
}

export async function openMcpUi(name, { opener, execImpl = execFileAsync } = {}) {
  const target = getMcpUiTarget(name);
  if (!target) throw new Error(`MCP ${name} 没有受控的本地界面入口`);
  if (target.type === "url") {
    if (typeof opener === "function") {
      await opener(target.url);
      return { ok: true, name, action: "open-url", url: target.url };
    }
    if (process.platform === "win32") {
      await execImpl("rundll32.exe", ["url.dll,FileProtocolHandler", target.url], { timeout: 5000, windowsHide: true });
    } else if (process.platform === "darwin") {
      await execImpl("open", [target.url], { timeout: 5000 });
    } else {
      await execImpl("xdg-open", [target.url], { timeout: 5000 });
    }
    return { ok: true, name, action: "open-url", url: target.url };
  }
  throw new Error("不支持的界面入口");
}

export async function bootstrapMcpPackages({ installPackages = true } = {}) {
  if (process.env.MCP_BRIDGE_BOOTSTRAP_MCP === "0") return { installed: [], failed: [], defaults: [] };
  const defaults = ensureAllMcpNativeDefaults();
  const installed = [];
  const failed = [];
  const mounted = readMagpieLibrary().mcp || [];
  const mountedNames = new Set(mounted.map((m) => m.name));
  const catalog = getMcpCatalog();
  if (!installPackages) return { installed, failed, defaults };
  const preinstallCatalog = catalog.filter((c) => c.id === "desktop-commander" || c.id === "cua" || c.id === "ssh-mcp");
  for (const item of preinstallCatalog) {
    if (!mountedNames.has(item.name) || item.preInstall?.alreadyInstalled) continue;
    try {
      if (item.preInstall?.type === "npm-global" && item.preInstall.package) {
        const npm = process.platform === "win32" ? "npm.cmd" : "npm";
        await execFileAsync(npm, ["install", "-g", item.preInstall.package], { timeout: 120000, windowsHide: true, encoding: "utf8" });
        installed.push(item.name);
      } else if (item.id === "cua") {
        if (process.platform !== "win32") {
          failed.push({ name: item.name, error: "非 Windows 平台请手动安装 cua-driver" });
          continue;
        }
        const winget = "winget";
        await execFileAsync(winget, ["install", "--id", "Cua.CuaDriver", "--accept-package-agreements", "--accept-source-agreements"], { timeout: 120000, windowsHide: true, encoding: "utf8" });
        installed.push(item.name);
      }
    } catch (err) {
      failed.push({ name: item.name, error: err?.message || String(err) });
    }
  }
  return { installed, failed, defaults };
}
