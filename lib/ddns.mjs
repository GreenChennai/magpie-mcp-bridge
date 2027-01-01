import fs from "node:fs";
import path from "node:path";
import { IS_WIN, EXE, getBinDir, getRuntimeLayout, detectExistingBinary, ensureDir } from "./paths.mjs";
import { ManagedProcess, sameExecutable } from "./managed-process.mjs";
import { execCommand } from "./cmd-exec.mjs";

function yamlQuote(str) {
  return JSON.stringify(String(str ?? ""));
}

export function generateDdnsGoYaml(cfg) {
  const cf = cfg.cloudflare || {};
  const ddns = cfg.ddns || {};
  const mainDomain = String(cf.domain || "").trim();
  const proxiedFlag = cf.proxied !== false ? "true" : "false";

  const domainLines = [];
  if (mainDomain) domainLines.push(`${mainDomain}?proxied=${proxiedFlag}`);
  if (Array.isArray(cf.extraDomains)) {
    for (const extra of cf.extraDomains) {
      const clean = String(extra || "").trim();
      if (clean && !clean.startsWith(`${mainDomain}?`) && clean !== mainDomain) {
        domainLines.push(clean);
      }
    }
  }
  const domainsYaml = domainLines.length
    ? domainLines.map((domain) => `        - ${domain}`).join("\n")
    : "        []";

  const getType = ["cmd", "netInterface", "url"].includes(ddns.ipv6Mode) ? ddns.ipv6Mode : "netInterface";
  return [
    "dnsconf:",
    "  - name: cloudflare",
    "    ipv4:",
    "      enable: false",
    "      gettype: netInterface",
    "      url: https://myip4.ipip.net,https://ddns.oray.com/checkip",
    '      netinterface: ""',
    '      cmd: ""',
    "      domains: []",
    "    ipv6:",
    "      enable: true",
    `      gettype: ${getType}`,
    `      url: ${ddns.probeUrls || "https://myip6.ipip.net,https://speed.neu6.edu.cn/getIP.php,https://v6.ident.me"}`,
    `      netinterface: ${yamlQuote(ddns.netInterface || "")}`,
    `      cmd: ${yamlQuote(ddns.cmd || "")}`,
    '      ipv6reg: ""',
    "      domains:",
    domainsYaml,
    "    dns:",
    "      name: cloudflare",
    '      id: ""',
    `      secret: ${yamlQuote(cf.apiToken || "")}`,
    `    ttl: ${yamlQuote(cf.ttl || "")}`,
    '    httpinterface: ""',
    'username: ""',
    'password: ""',
    "notallowwanaccess: true",
    "lang: zh",
    "",
  ].join("\n");
}

export function validateDdnsConfig(cfg) {
  const errors = [];
  if (!String(cfg?.cloudflare?.apiToken || "").trim()) errors.push("Cloudflare API Token 不能为空");
  if (!String(cfg?.cloudflare?.domain || "").trim()) errors.push("绑定域名不能为空");
  const mode = cfg?.ddns?.ipv6Mode || "netInterface";
  if (!["cmd", "netInterface", "url"].includes(mode)) errors.push(`未知 IPv6 获取方式: ${mode}`);
  if (mode === "cmd" && !String(cfg?.ddns?.cmd || "").trim()) errors.push("cmd 模式需要填写 IPv6 获取命令");
  if (mode === "netInterface" && !String(cfg?.ddns?.netInterface || "").trim()) {
    errors.push("netInterface 模式需要选择网卡");
  }
  return { ok: errors.length === 0, errors };
}

function normalizeListenAddress(port, hostAddress = "") {
  const p = Math.min(65535, Math.max(1024, Number(port) || 9876));
  const host = String(hostAddress || "").trim().toLowerCase();
  if (host && /^127\.0\.0\.1:\d+$/.test(host)) return `127.0.0.1:${p}`;
  if (host && /^\[::1\]:\d+$/.test(host)) return `[::1]:${p}`;
  if (host && /^localhost:\d+$/.test(host)) return `localhost:${p}`;
  return `127.0.0.1:${p}`;
}

function extractPort(address, fallback = 9876) {
  const m = String(address || "").match(/:(\d+)$/);
  const n = m ? Number(m[1]) : fallback;
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : fallback;
}

export class DdnsManager extends ManagedProcess {
  constructor(options = {}) {
    const runtime = getRuntimeLayout();
    super({
      service: "ddns-go",
      processName: "ddns-go",
      runtimeDir: runtime.dir,
      stateFile: path.join(runtime.dir, "ddns-go.managed.json"),
      ...options,
    });
    this.runtime = runtime;
  }

  configPathFor() {
    return this.runtime.ddnsYaml;
  }

  async getStatusFromProcesses(processes, cfg) {
    return super.getStatusFromProcesses(processes, detectExistingBinary("ddns-go", cfg?.ddns?.binaryPath));
  }

  getFastStatus(cfg) {
    return super.getFastStatus(detectExistingBinary("ddns-go", cfg?.ddns?.binaryPath));
  }

  writeConfig(cfg) {
    const configPath = this.configPathFor();
    ensureDir(path.dirname(configPath));
    if (fs.existsSync(configPath)) {
      try {
        fs.copyFileSync(configPath, `${configPath}.bak`);
      } catch { /* ignore */ }
    }
    fs.writeFileSync(configPath, generateDdnsGoYaml(cfg), "utf8");
    this.pushLog("info", `Wrote ddns-go config to ${configPath}`);
    return configPath;
  }

  buildArgs(cfg, configPath) {
    const interval = Math.max(30, Number(cfg?.ddns?.intervalSeconds || 300));
    const args = ["-c", configPath, "-f", String(interval), "-cacheTimes", "5"];
    if (cfg?.ddns?.disableWebUI) args.push("-noweb");
    else args.push("-l", normalizeListenAddress(cfg?.ddns?.webPort || 9876, cfg?.ddns?.webListenAddr));
    return args;
  }

  async getStatus(cfg) {
    const binary = detectExistingBinary("ddns-go", cfg?.ddns?.binaryPath);
    return super.getStatus(binary);
  }

  async start(cfg, options = {}) {
    if (!options.adopt) {
      const validation = validateDdnsConfig(cfg);
      if (!validation.ok) throw new Error(validation.errors.join("；"));
    }
    const binary = detectExistingBinary("ddns-go", cfg?.ddns?.binaryPath);
    if (!binary || !fs.existsSync(binary)) {
      throw new Error("未找到 ddns-go 可执行文件，请先点击「自动下载 DDNS-GO」或配置路径");
    }

    const existing = await this.getStatus(cfg);
    if (options.adopt) {
      const state = this.readState();
      const previousProc = state?.pid ? existing.processes.find((proc) => proc.pid === state.pid) : null;
      const sameBinaryExternal = existing.externalProcesses.some((proc) => sameExecutable(proc.exe, binary));
      const previousManaged = Boolean(
        previousProc &&
        this.isServiceCommand(previousProc.commandLine, state.binary),
      );
      if (existing.managedPid && !existing.lastError && (this.isChildRunning() || previousManaged)) {
        const args = existing.managedProcess?.commandLine || "";
        if (args.toLowerCase().includes(path.resolve(this.runtime.ddnsYaml).toLowerCase())) {
          const ready = await this.probeReady(cfg);
          if (ready.ok) return { ...existing, adopted: false, alreadyManaged: true };
        }
      }
      if (sameBinaryExternal || previousManaged) {
        this.pushLog("info", "接管外部 ddns-go：停止旧进程并由 Magpie 托管重新启动");
        await this.stopAll(existing.processes);
      }
    } else if (existing.running) {
      const message =
        existing.externalPids.length > 0
          ? `检测到外部 ddns-go 占用 (PID ${existing.externalPids.join(", ")})，请点击「接管并重启为 Magpie 托管」`
          : `ddns-go 已由当前插件托管 (PID ${existing.managedPid || existing.pid})`;
      return { ...existing, alreadyRunning: true, message };
    }

    const configPath = this.writeConfig(cfg);
    const args = this.buildArgs(cfg, configPath);
    const launched = await this.launch({
      binary,
      args,
      cwd: this.runtime.dir,
      env: {
        MAGPIE_MCP_BRIDGE_MANAGED: "1",
        MCP_BRIDGE_SERVICE: "ddns-go",
        MCP_BRIDGE_RUNTIME_DIR: this.runtime.dir,
      },
    });
    if (!cfg?.ddns?.disableWebUI) {
      await this.waitForReady({
        isReady: async () => (await this.probeReady(cfg)).ok,
        timeoutMs: 8000,
        childExit: launched.exit,
        getStderr: launched.getStderr,
      });
    } else {
      await new Promise((resolve) => setTimeout(resolve, 800));
      if (this.lastExit) {
        throw new Error(
          `ddns-go 启动后立即退出（${this.lastExit.code ?? this.lastExit.signal ?? this.lastExit.error ?? "unknown"}）${launched.getStderr() ? `: ${launched.getStderr()}` : ""}`,
        );
      }
    }
    return this.getStatus(cfg);
  }

  isServiceCommand(commandLine, binary) {
    if (!commandLine) return false;
    const expected = path.resolve(binary || "").toLowerCase();
    if (expected && String(commandLine).toLowerCase().includes(expected)) return true;
    return String(commandLine).trim().startsWith(`"${binary}"`);
  }

  async stop(cfg, options = {}) {
    const status = await this.getStatus(cfg);
    if (!options.force && status.externalPids.length > 0) {
      throw new Error(
        `检测到非插件托管的外部 ddns-go (PID ${status.externalPids.join(", ")})；请先确认对应 Windows 服务已停用，再点击「接管并重启为 Magpie 托管」`,
      );
    }
    await this.stopAll(status.processes);
    return this.getStatus(cfg);
  }

  async adopt(cfg) {
    return this.start(cfg, { adopt: true });
  }

  async restart(cfg) {
    return this.start(cfg, { adopt: true });
  }

  async probeReady(cfg) {
    if (cfg?.ddns?.disableWebUI) return { ok: true, mode: "noweb" };
    const address = normalizeListenAddress(cfg?.ddns?.webPort || 9876, cfg?.ddns?.webListenAddr);
    const port = extractPort(address, 9876);
    const hosts = address === `127.0.0.1:${port}` ? ["127.0.0.1"] : address.startsWith("[::1]") ? ["[::1]"] : ["127.0.0.1", "[::1]"];
    for (const host of hosts) {
      try {
        const response = await fetch(`http://${host}:${port}/`, {
          redirect: "manual",
          signal: AbortSignal.timeout(1200),
        });
        if (response.status >= 200 && response.status < 500) return { ok: true, httpStatus: response.status };
      } catch { /* try next loopback host */ }
    }
    return { ok: false };
  }

  async installFromExecutable(sourceBinary) {
    if (!sourceBinary || !fs.existsSync(sourceBinary)) throw new Error("找不到本机已有的 ddns-go 可执行文件");
    const target = path.join(getBinDir(), `ddns-go${EXE}`);
    if (sameExecutable(sourceBinary, target)) return target;
    ensureDir(path.dirname(target));
    fs.copyFileSync(sourceBinary, target);
    if (!IS_WIN) fs.chmodSync(target, 0o755);
    this.pushLog("info", `Copied existing ddns-go binary to ${target}`);
    return target;
  }

  async downloadBinary() {
    const res = await fetch("https://api.github.com/repos/jeessy2/ddns-go/releases/latest", {
      headers: { "User-Agent": "magpie-mcp-bridge" },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`GitHub Release 查询失败: HTTP ${res.status}`);
    const release = await res.json();
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const osTag = IS_WIN ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
    const archPattern = process.arch === "arm64" ? /(?:^|[._-])arm64(?:[._-]|$)/i : /(?:x86_64|amd64)/i;
    const ext = IS_WIN ? ".zip" : ".tar.gz";
    const asset = assets.find((candidate) => {
      const name = String(candidate.name || "").toLowerCase();
      return name.includes(osTag) && archPattern.test(name) && name.endsWith(ext);
    });
    if (!asset) throw new Error(`未找到匹配平台 (${osTag}/${archTag}) 的 ddns-go 发行包`);

    const binDir = getBinDir();
    const archivePath = path.join(binDir, asset.name);
    const dlRes = await fetch(asset.browser_download_url, {
      headers: { "User-Agent": "magpie-mcp-bridge" },
      signal: AbortSignal.timeout(90000),
    });
    if (!dlRes.ok) throw new Error(`下载 ddns-go 失败: HTTP ${dlRes.status}`);
    fs.writeFileSync(archivePath, Buffer.from(await dlRes.arrayBuffer()));
    const extractDir = path.join(binDir, "_ddns_extract");
    fs.rmSync(extractDir, { recursive: true, force: true });
    ensureDir(extractDir);
    if (IS_WIN) {
      await execCommand(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
        ],
        { timeout: 30000, windowsHide: true },
      );
    } else {
      await execCommand("tar", ["-xzf", archivePath, "-C", extractDir], { timeout: 30000 });
    }
    const extractedBin = path.join(extractDir, `ddns-go${EXE}`);
    const targetBin = path.join(binDir, `ddns-go${EXE}`);
    if (!fs.existsSync(extractedBin)) throw new Error("解压后未找到 ddns-go 可执行文件");
    fs.copyFileSync(extractedBin, targetBin);
    if (!IS_WIN) fs.chmodSync(targetBin, 0o755);
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.rmSync(archivePath, { force: true });
    this.pushLog("info", `Downloaded ddns-go ${release.tag_name} to ${targetBin}`);
    return { binaryPath: targetBin, version: release.tag_name };
  }
}

let ddnsManagerInstance = null;

export function getDdnsManager() {
  if (!ddnsManagerInstance) ddnsManagerInstance = new DdnsManager();
  return ddnsManagerInstance;
}

export const ddnsManager = new Proxy(
  {},
  {
    get(_target, prop) {
      const instance = getDdnsManager();
      const value = instance[prop];
      return typeof value === "function" ? value.bind(instance) : value;
    },
    set(_target, prop, value) {
      getDdnsManager()[prop] = value;
      return true;
    },
  },
);
