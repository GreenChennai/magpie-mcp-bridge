import fs from "node:fs";
import path from "node:path";
import { IS_WIN, getMagpieConfigDir, findMagpieBinary, findInPath, detectExistingLocalConfigs, clearPathCache } from "./paths.mjs";
import { MCP_CATEGORIES, getMcpCatalog, detectCuaBinary } from "./mcp-catalog.mjs";
import { getMcpVersionSummary } from "./mcp-versions.mjs";
import { inspectMcpNativeDefaults, prepareMcpNativeDefaults, getMcpUiTarget, getMcpNativeConfigSpec } from "./mcp-manage.mjs";
import { execCommand, execWith } from "./cmd-exec.mjs";

const CONFIG_SCAN_TTL_MS = 10_000;
let localConfigSnapshot = null;
let localConfigSnapshotAt = 0;

export function clearOverviewCaches() {
  localConfigSnapshot = null;
  localConfigSnapshotAt = 0;
}

export function detectExistingLocalConfigsCached() {
  if (localConfigSnapshot && Date.now() - localConfigSnapshotAt < CONFIG_SCAN_TTL_MS) {
    return localConfigSnapshot;
  }
  localConfigSnapshot = Object.freeze({ ...detectExistingLocalConfigs() });
  localConfigSnapshotAt = Date.now();
  return localConfigSnapshot;
}

export function readMagpieLibrary() {
  const file = path.join(getMagpieConfigDir(), "library.json");
  if (!fs.existsSync(file)) {
    return { exists: false, file, mcpHub: false, mcp: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      exists: true,
      file,
      mcpHub: Boolean(raw?.mcpHub),
      mcp: Array.isArray(raw?.mcp) ? raw.mcp : [],
    };
  } catch {
    return { exists: true, file, mcpHub: false, mcp: [] };
  }
}

const RUNTIMES_TTL_MS = 10_000;
let runtimesSnapshot = null;
let runtimesSnapshotAt = 0;

export function detectRuntimes() {
  const now = Date.now();
  const pathSignature = `${process.env.PATH || process.env.Path || ""}\0${process.env.PATHEXT || ""}\0${process.env.MAGPIE_BIN || ""}`;
  if (runtimesSnapshot && runtimesSnapshot.pathSignature === pathSignature
    && now - runtimesSnapshotAt < RUNTIMES_TTL_MS) {
    return { ...runtimesSnapshot.value };
  }
  const value = {
    magpie: findMagpieBinary(),
    node: findInPath("node"),
    npm: findInPath("npm"),
    npx: findInPath("npx"),
    uvx: findInPath("uvx"),
    cuaDriver: detectCuaBinary(),
    desktopCommander: findInPath("desktop-commander"),
    sshMcpServer: findInPath("ssh-mcp-server"),
  };
  runtimesSnapshot = { value, pathSignature, at: now };
  runtimesSnapshotAt = now;
  return { ...value };
}

export function clearRuntimeCache() {
  runtimesSnapshot = null;
  runtimesSnapshotAt = 0;
  clearPathCache();
}

async function runMagpieCli(args, timeout = 30000, execImpl) {
  const bin = findMagpieBinary();
  if (!bin) {
    throw new Error("未找到 magpie 可执行文件，请确保 Magpie 已安装或已加入 PATH");
  }
  const { stdout, stderr } = await execWith(execImpl, bin, args, {
    timeout,
    windowsHide: true,
    encoding: "utf8",
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

export async function setMagpieMcpRouter(enabled) {
  return runMagpieCli(["library", "mcp", "router", enabled ? "on" : "off"]);
}

export function getMcpOverview(versionSummary = null) {
  const lib = readMagpieLibrary();
  const runtimes = detectRuntimes();
  const catalog = getMcpCatalog();
  const mountedMap = new Map(lib.mcp.map((m) => [m.name, m]));

  const versions = versionSummary?.byName || {};
  const items = catalog.map((entry) => {
    const mounted = mountedMap.get(entry.name) || null;
    const isDisabled = Boolean(mounted?.off || mounted?.disabled);
    const runtimeOk =
      entry.runtime === "http"
        ? true
        : entry.runtime === "npm" || entry.runtime === "npx"
          ? Boolean(runtimes.npx || runtimes.npm)
          : entry.runtime === "uvx"
            ? Boolean(runtimes.uvx)
            : entry.runtime === "cua-driver"
              ? Boolean(runtimes.cuaDriver)
              : true;

    return {
      ...entry,
      mounted: Boolean(mounted),
      enabled: Boolean(mounted) && !isDisabled,
      mountedAgents: Array.isArray(mounted?.agents) ? mounted.agents : [],
      mountedConfig: mounted,
      runtimeOk,
      version: versions[entry.name] || null,
      hasUi: Boolean(getMcpUiTarget(entry.name)),
      nativeConfig: inspectMcpNativeDefaults(entry.name),
    };
  });

  // Also list other MCP servers already in Magpie's Library (e.g. magpie-artifacts, memorysql, calc)
  const catalogIds = new Set(catalog.map((c) => c.name));
  const extraMounted = lib.mcp
    .filter((m) => !catalogIds.has(m.name))
    .map((m) => ({
      name: m.name,
      transport: m.transport || (m.url ? "http" : "stdio"),
      plugin: m.plugin || "",
      enabled: !m.off && !m.disabled,
      agents: Array.isArray(m.agents) ? m.agents : [],
      hasUi: Boolean(getMcpUiTarget(m.name)),
      hasNativeConfig: getMcpNativeConfigSpec(m.name).supported,
    }));

  return {
    routerEnabled: lib.mcpHub,
    libraryFile: lib.file,
    magpieFound: Boolean(runtimes.magpie),
    runtimes,
    categories: MCP_CATEGORIES,
    items,
    extraMounted,
  };
}

export function getMcpCatalogWithMountState() {
  const lib = readMagpieLibrary();
  const mountedMap = new Map(lib.mcp.map((m) => [m.name, m]));
  return getMcpCatalog().map((entry) => {
    const mounted = mountedMap.get(entry.name) || null;
    return {
      ...entry,
      mounted: Boolean(mounted),
      enabled: Boolean(mounted) && !mounted.off && !mounted.disabled,
      mountedConfig: mounted,
    };
  });
}

export async function getMcpOverviewWithVersions({ force = false } = {}) {
  const catalog = getMcpCatalogWithMountState();
  const summary = await getMcpVersionSummary(catalog, { useCache: true, force });
  return getMcpOverview(summary);
}

export async function runPreInstall(item, { execImpl } = {}) {
  if (!item.preInstall) return null;
  if (item.preInstall.type === "npm-global" && !item.preInstall.alreadyInstalled) {
    const npmCmd = IS_WIN ? "npm.cmd" : "npm";
    const { stdout, stderr } = await execWith(
      execImpl,
      npmCmd,
      ["install", "-g", item.preInstall.package],
      { timeout: 120000, windowsHide: true, encoding: "utf8" },
    );
    return { step: `npm install -g ${item.preInstall.package}`, output: (stdout || stderr).slice(-500) };
  }
  if (item.preInstall.type === "cua-driver" && !item.preInstall.alreadyInstalled) {
    if (IS_WIN && findInPath("winget")) {
      try {
        const { stdout } = await execWith(
          execImpl,
          "winget",
          ["install", "--id", "Cua.CuaDriver", "--accept-package-agreements", "--accept-source-agreements"],
          { timeout: 120000, windowsHide: true, encoding: "utf8" },
        );
        return { step: "winget install Cua.CuaDriver", output: stdout.slice(-500) };
      } catch {
        throw new Error(
          "本机尚未检测到 cua-driver，自动安装失败。请先安装 Cua Driver 后再次点击「一键挂载」",
        );
      }
    }
    throw new Error("本机尚未检测到 cua-driver 可执行文件，请先安装 Cua Driver 后再挂载");
  }
  return null;
}

export async function installAndMountMcp(id, options = {}) {
  const catalog = getMcpCatalog();
  const item = catalog.find((c) => c.id === id || c.name === id);
  if (!item) throw new Error(`未知的 MCP 目录项: ${id}`);

  const beforeMount = readMagpieLibrary();
  const alreadyMounted = beforeMount.mcp.some((m) => m.name === item.name);
  const preResult = await runPreInstall(item, { execImpl: options.execImpl });

  // Re-evaluate catalog after preInstall (e.g. desktop-commander or cua-driver now in PATH)
  const freshItem = getMcpCatalog().find((c) => c.id === id) || item;
  const defaultsResult = prepareMcpNativeDefaults(freshItem.name);
  const mount = freshItem.mount;
  const mountArgs = mount.args || [];
  const args = ["library", "mcp", "add", freshItem.name];

  if (mount.transport === "http") {
    args.push(mount.url);
  } else {
    if (mount.timeout) args.push(`timeout=${mount.timeout}`);
    if (mount.callTimeout) args.push(`call-timeout=${mount.callTimeout}`);
    if (mount.local) args.push("--local");
    args.push("--", mount.command, ...mountArgs);
  }

  let cliResult;
  try {
    cliResult = await runMagpieCli(args, 30000, options.execImpl);
  } catch (err) {
    if (alreadyMounted) throw err;
    return {
      id: freshItem.id,
      name: freshItem.name,
      preInstall: preResult,
      defaults: defaultsResult,
      status: "failed",
      error: err?.message || String(err),
    };
  }
  if (alreadyMounted) {
    const afterMount = readMagpieLibrary();
    const beforeEntry = beforeMount.mcp.find((m) => m.name === item.name);
    const afterEntry = afterMount.mcp.find((m) => m.name === item.name);
    if (JSON.stringify(beforeEntry) === JSON.stringify(afterEntry) && JSON.stringify(beforeMount) === JSON.stringify(afterMount)) {
      return {
        id: freshItem.id,
        name: freshItem.name,
        preInstall: preResult,
        defaults: defaultsResult,
        status: "failed",
        error: `Magpie 未更新 ${freshItem.name} 的挂载配置`,
      };
    }
  }

  // Ensure Magpie MCP Router is enabled so remote Gemini can route to it
  if (options.ensureRouter !== false) {
    const lib = readMagpieLibrary();
    if (!lib.mcpHub) {
      await setMagpieMcpRouter(true);
    }
  }

  return {
    id: freshItem.id,
    name: freshItem.name,
    preInstall: preResult,
    defaults: defaultsResult,
    cli: cliResult,
  };
}

export async function toggleMcp(name, enable) {
  return runMagpieCli(["library", "mcp", enable ? "on" : "off", name]);
}

export async function removeMcp(name) {
  return runMagpieCli(["library", "mcp", "rm", name]);
}

export async function installStarterPack() {
  const catalog = getMcpCatalog().filter((c) => c.starterPack);
  const lib = readMagpieLibrary();
  const mountedNames = new Set(lib.mcp.map((m) => m.name));
  const results = [];

  for (const item of catalog) {
    if (mountedNames.has(item.name)) {
      results.push({ id: item.id, status: "already_mounted" });
      continue;
    }
    try {
      const res = await installAndMountMcp(item.id, { ensureRouter: false });
      results.push({ id: item.id, status: "installed", detail: res });
    } catch (err) {
      results.push({ id: item.id, status: "error", error: err?.message || String(err) });
    }
  }

  if (!readMagpieLibrary().mcpHub) {
    try {
      await setMagpieMcpRouter(true);
    } catch { /* ignore */ }
  }

  return results;
}
