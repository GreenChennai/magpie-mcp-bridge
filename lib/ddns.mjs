import fs from "node:fs";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { IS_WIN, EXE, getBinDir, getRuntimeDir, detectExistingBinary, ensureDir } from "./paths.mjs";

const execFileAsync = promisify(execFile);

const MAX_LOGS = 200;

function yamlQuote(str) {
  return JSON.stringify(String(str ?? ""));
}

export function generateDdnsGoYaml(cfg) {
  const cf = cfg.cloudflare || {};
  const ddns = cfg.ddns || {};
  const mainDomain = String(cf.domain || "").trim();
  const proxiedFlag = cf.proxied !== false ? "true" : "false";

  const domainLines = [];
  if (mainDomain) {
    domainLines.push(`${mainDomain}?proxied=${proxiedFlag}`);
  }
  if (Array.isArray(cf.extraDomains)) {
    for (const extra of cf.extraDomains) {
      const clean = String(extra || "").trim();
      if (clean && !clean.startsWith(`${mainDomain}?`) && clean !== mainDomain) {
        domainLines.push(clean);
      }
    }
  }

  const domainsYaml = domainLines.length
    ? domainLines.map((d) => `        - ${d}`).join("\n")
    : "        []";

  const getType = ["cmd", "netInterface", "url"].includes(ddns.ipv6Mode)
    ? ddns.ipv6Mode
    : "netInterface";

  const lines = [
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
  ];
  return lines.join("\n");
}

class DdnsManager {
  constructor() {
    this.child = null;
    this.logs = [];
    this.startedAt = null;
    this.lastExit = null;
  }

  pushLog(level, line) {
    const text = String(line || "").trim();
    if (!text) return;
    this.logs.push({
      ts: new Date().toISOString(),
      service: "ddns-go",
      level,
      msg: text,
    });
    if (this.logs.length > MAX_LOGS) {
      this.logs.splice(0, this.logs.length - MAX_LOGS);
    }
  }

  async findExternalPids() {
    try {
      if (IS_WIN) {
        const { stdout } = await execFileAsync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            "Get-Process -Name ddns-go -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id",
          ],
          { timeout: 4000, windowsHide: true },
        );
        return stdout
          .split(/\r?\n/)
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n) && n > 0);
      }
      const { stdout } = await execFileAsync("pgrep", ["-x", "ddns-go"], { timeout: 3000 });
      return stdout
        .split(/\r?\n/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
    } catch {
      return [];
    }
  }

  async getStatus(cfg) {
    const binary = detectExistingBinary("ddns-go", cfg?.ddns?.binaryPath);
    const managedRunning = Boolean(this.child && this.child.exitCode === null && !this.child.killed);
    const externalPids = await this.findExternalPids();
    const pid = managedRunning ? this.child.pid : externalPids[0] || null;
    const running = managedRunning || externalPids.length > 0;

    return {
      running,
      managed: managedRunning,
      pid,
      externalPids,
      binary,
      binaryFound: Boolean(binary),
      configPath: cfg?.ddns?.configPath || path.join(getRuntimeDir(), "ddns-go.yaml"),
      startedAt: this.startedAt,
      lastExit: this.lastExit,
    };
  }

  writeConfig(cfg) {
    const configPath = cfg?.ddns?.configPath || path.join(getRuntimeDir(), "ddns-go.yaml");
    ensureDir(path.dirname(configPath));
    const yaml = generateDdnsGoYaml(cfg);
    fs.writeFileSync(configPath, yaml, "utf8");
    this.pushLog("info", `Wrote ddns-go config to ${configPath}`);
    return configPath;
  }

  async start(cfg) {
    const binary = detectExistingBinary("ddns-go", cfg?.ddns?.binaryPath);
    if (!binary) {
      throw new Error("未找到 ddns-go 可执行文件，请先点击「自动下载 ddns-go」或配置路径");
    }
    if (!cfg?.cloudflare?.apiToken || !cfg?.cloudflare?.domain) {
      throw new Error("请先填写 Cloudflare API Token 和绑定域名");
    }

    const status = await this.getStatus(cfg);
    if (status.running) {
      this.pushLog("info", `ddns-go already running (PID ${status.pid})`);
      return status;
    }

    const configPath = this.writeConfig(cfg);
    const interval = Math.max(30, Number(cfg?.ddns?.intervalSeconds || 300));
    const args = ["-c", configPath, "-f", String(interval)];
    if (cfg?.ddns?.disableWebUI) {
      args.push("-noweb");
    } else {
      args.push("-l", `127.0.0.1:${Number(cfg?.ddns?.webPort || 9876)}`);
    }

    this.pushLog("info", `Starting ${binary} ${args.join(" ")}`);
    const child = spawn(binary, args, {
      cwd: path.dirname(configPath),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.startedAt = new Date().toISOString();
    this.lastExit = null;

    child.stdout?.on("data", (buf) => {
      for (const line of buf.toString("utf8").split(/\r?\n/)) {
        this.pushLog("info", line);
      }
    });
    child.stderr?.on("data", (buf) => {
      for (const line of buf.toString("utf8").split(/\r?\n/)) {
        this.pushLog("warn", line);
      }
    });
    child.on("exit", (code, signal) => {
      this.lastExit = { code, signal, at: new Date().toISOString() };
      this.pushLog("warn", `ddns-go exited (code=${code}, signal=${signal})`);
      if (this.child === child) this.child = null;
    });

    await new Promise((r) => setTimeout(r, 600));
    return this.getStatus(cfg);
  }

  async stop(cfg) {
    if (this.child && this.child.exitCode === null) {
      this.pushLog("info", `Stopping managed ddns-go (PID ${this.child.pid})`);
      this.child.kill();
      await new Promise((r) => setTimeout(r, 500));
    }
    const remaining = await this.findExternalPids();
    for (const pid of remaining) {
      try {
        if (IS_WIN) {
          await execFileAsync("taskkill", ["/F", "/PID", String(pid)], {
            timeout: 4000,
            windowsHide: true,
          });
        } else {
          process.kill(pid, "SIGTERM");
        }
        this.pushLog("info", `Stopped ddns-go process PID ${pid}`);
      } catch (err) {
        this.pushLog("warn", `Failed to stop PID ${pid}: ${err.message}`);
      }
    }
    this.child = null;
    await new Promise((r) => setTimeout(r, 300));
    return this.getStatus(cfg);
  }

  async restart(cfg) {
    await this.stop(cfg);
    return this.start(cfg);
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
    const archTag = process.arch === "arm64" ? "arm64" : "x86_64";
    const ext = IS_WIN ? ".zip" : ".tar.gz";

    const asset = assets.find((a) => {
      const n = String(a.name || "").toLowerCase();
      return n.includes(osTag) && n.includes(archTag) && n.endsWith(ext);
    });
    if (!asset) {
      throw new Error(`未找到匹配平台 (${osTag}/${archTag}) 的 ddns-go 发行包`);
    }

    const binDir = getBinDir();
    const archivePath = path.join(binDir, asset.name);
    const dlRes = await fetch(asset.browser_download_url, {
      headers: { "User-Agent": "magpie-mcp-bridge" },
      signal: AbortSignal.timeout(60000),
    });
    if (!dlRes.ok) throw new Error(`下载 ddns-go 失败: HTTP ${dlRes.status}`);
    const buf = Buffer.from(await dlRes.arrayBuffer());
    fs.writeFileSync(archivePath, buf);

    const extractDir = path.join(binDir, "_ddns_extract");
    fs.rmSync(extractDir, { recursive: true, force: true });
    ensureDir(extractDir);

    if (IS_WIN) {
      await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
        ],
        { timeout: 30000, windowsHide: true },
      );
    } else {
      await execFileAsync("tar", ["-xzf", archivePath, "-C", extractDir], { timeout: 30000 });
    }

    const extractedBin = path.join(extractDir, `ddns-go${EXE}`);
    const targetBin = path.join(binDir, `ddns-go${EXE}`);
    if (!fs.existsSync(extractedBin)) {
      throw new Error("解压后未找到 ddns-go 可执行文件");
    }
    fs.copyFileSync(extractedBin, targetBin);
    if (!IS_WIN) fs.chmodSync(targetBin, 0o755);
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.rmSync(archivePath, { force: true });

    this.pushLog("info", `Downloaded ddns-go ${release.tag_name} to ${targetBin}`);
    return { binaryPath: targetBin, version: release.tag_name };
  }
}

export const ddnsManager = new DdnsManager();
