import fs from "node:fs";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { IS_WIN, ensureDir } from "./paths.mjs";

const execFileAsync = promisify(execFile);
const MAX_LOGS = 300;

function quotePowerShell(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function parsePid(text) {
  const n = Number(String(text || "").trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function processAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function normalizeProcessName(name) {
  return String(name || "").toLowerCase().replace(/\.exe$/i, "");
}

export async function listProcesses(processName) {
  const target = normalizeProcessName(processName);
  if (!target) return [];
  try {
    if (IS_WIN) {
      const script = [
        `$target = ${quotePowerShell(target)}`,
        "$procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -and $_.Name.ToLower().Replace('.exe','') -eq $target }",
        "foreach ($p in $procs) {",
        "  $owner = Invoke-CimMethod -InputObject $p -MethodName GetOwner -ErrorAction SilentlyContinue",
        "  $identity = if ($owner -and $owner.User) { ($owner.Domain + '\\' + $owner.User) } else { $p.GetOwner().User }",
        "  [pscustomobject]@{ pid=[int]$p.ProcessId; parentPid=[int]$p.ParentProcessId; name=$p.Name; commandLine=[string]$p.CommandLine; owner=[string]$identity } | ConvertTo-Json -Compress",
        "}",
      ].join("; ");
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { timeout: 8000, windowsHide: true, encoding: "utf8", maxBuffer: 1024 * 1024 },
      );
      return String(stdout || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          try {
            const x = JSON.parse(line);
            return {
              pid: Number(x.pid),
              parentPid: Number(x.parentPid) || null,
              name: String(x.name || processName),
              commandLine: String(x.commandLine || ""),
              owner: String(x.owner || ""),
              exe: extractCommandExe(x.commandLine),
            };
          } catch {
            return null;
          }
        })
        .filter((x) => x && Number.isInteger(x.pid) && x.pid > 0);
    }
    const { stdout } = await execFileAsync("pgrep", ["-x", target], { timeout: 3000 });
    const pids = String(stdout || "")
      .split(/\r?\n/)
      .map(parsePid)
      .filter(Boolean);
    const out = [];
    for (const pid of pids) {
      let commandLine = "";
      try {
        const cmd = await execFileAsync("ps", ["-p", String(pid), "-o", "command="], { timeout: 3000 });
        commandLine = String(cmd.stdout || "").trim();
      } catch { /* ignore */ }
      out.push({ pid, parentPid: null, name: target, commandLine, owner: "", exe: extractCommandExe(commandLine) });
    }
    return out;
  } catch {
    return [];
  }
}

function extractCommandExe(commandLine) {
  const line = String(commandLine || "").trim();
  if (!line) return "";
  const quoted = line.match(/^"([^"]+)"/);
  if (quoted) return quoted[1];
  const first = line.match(/^(\S+)/);
  return first ? first[1] : "";
}

export function sameExecutable(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(String(a));
  const nb = path.resolve(String(b));
  return IS_WIN ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export class ManagedProcess {
  constructor(options) {
    this.service = options.service;
    this.processName = options.processName;
    this.logs = [];
    this.child = null;
    this.startedAt = null;
    this.lastExit = null;
    this.lastError = "";
    this.intentionalStop = false;
    this.stateFile =
      options.stateFile ||
      path.join(options.runtimeDir || process.cwd(), `${options.service}-managed.json`);
    this.dataDir = options.runtimeDir || process.cwd();
    this.onCleanup = options.onCleanup || null;
    this.spawnImpl = options.spawnImpl || spawn;
    this.exited = new Promise((resolve) => {
      this._resolveExit = resolve;
    });
  }

  pushLog(level, line) {
    const text = String(line || "").trim();
    if (!text) return;
    this.logs.push({ ts: new Date().toISOString(), service: this.service, level, msg: text });
    if (this.logs.length > MAX_LOGS) this.logs.splice(0, this.logs.length - MAX_LOGS);
  }

  readState() {
    try {
      if (!fs.existsSync(this.stateFile)) return null;
      const data = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      if (!Number.isInteger(data.pid) || data.pid <= 0) return null;
      return data;
    } catch {
      return null;
    }
  }

  writeState(entry) {
    try {
      ensureDir(path.dirname(this.stateFile));
      fs.writeFileSync(this.stateFile, JSON.stringify(entry, null, 2), "utf8");
    } catch (err) {
      this.pushLog("warn", `无法写入托管状态: ${err?.message || err}`);
    }
  }

  clearState() {
    try {
      if (fs.existsSync(this.stateFile)) fs.unlinkSync(this.stateFile);
    } catch { /* ignore */ }
  }

  isChildRunning() {
    return Boolean(
      this.child &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      !this.child.killed &&
      processAlive(this.child.pid),
    );
  }

  isManagedProcessAlive() {
    if (this.isChildRunning()) return true;
    const state = this.readState();
    return Boolean(state && processAlive(state.pid));
  }

  async getStatus(binaryPath = "") {
    const processes = await listProcesses(this.processName);
    const state = this.readState();
    const childRunning = this.isChildRunning();
    const stateAlive = Boolean(state && processes.some((p) => p.pid === state.pid));
    const managedPid = childRunning ? this.child.pid : stateAlive ? state.pid : null;
    const managed = Boolean(managedPid);
    const external = processes.filter((p) => p.pid !== managedPid);
    const managedProcess = managedPid ? processes.find((p) => p.pid === managedPid) || null : null;
    return {
      running: managed || external.length > 0,
      managed,
      pid: managedPid || external[0]?.pid || null,
      managedPid,
      externalPids: external.map((p) => p.pid),
      externalProcesses: external,
      processes,
      managedProcess,
      coexistence: Boolean(managed && external.length),
      binary: binaryPath || managedProcess?.exe || "",
      binaryFound: Boolean(binaryPath || managedProcess?.exe),
      startedAt: this.startedAt || state?.startedAt || null,
      lastExit: this.lastExit,
      lastError: this.lastError,
    };
  }

  async terminatePid(pid) {
    try {
      if (IS_WIN) {
        await execFileAsync("taskkill", ["/T", "/F", "/PID", String(pid)], {
          timeout: 8000,
          windowsHide: true,
        });
      } else {
        process.kill(pid, "SIGTERM");
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline && processAlive(pid)) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (processAlive(pid)) process.kill(pid, "SIGKILL");
      }
    } catch (err) {
      if (!processAlive(pid)) return;
      throw err;
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && processAlive(pid)) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (processAlive(pid)) {
      throw new Error(`PID ${pid} 在终止后仍存活，可能由 SYSTEM 服务或高权限计划任务自动拉起`);
    }
  }

  async launch({ binary, args, cwd, env = {} }) {
    if (!binary || !fs.existsSync(binary)) {
      throw new Error(`未找到可执行文件: ${binary || "(空)"}`);
    }
    this.intentionalStop = false;
    this.lastError = "";
    this.lastExit = null;
    this.pushLog("info", `Starting ${binary} ${args.join(" ")}`);
    let child;
    try {
      child = this.spawnImpl(binary, args, {
        cwd,
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      this.lastError = err?.message || String(err);
      this.pushLog("error", `spawn failed: ${this.lastError}`);
      throw new Error(`无法启动 ${this.service}: ${this.lastError}`);
    }
    this.child = child;
    this.startedAt = new Date().toISOString();
    this.writeState({
      service: this.service,
      pid: child.pid,
      binary,
      args,
      startedAt: this.startedAt,
    });
    this.exited = new Promise((resolve) => {
      let settled = false;
      const finish = (detail) => {
        if (settled) return;
        settled = true;
        this.lastExit = { ...detail, at: new Date().toISOString() };
        if (this.child === child) this.child = null;
        const state = this.readState();
        if (state?.pid === child.pid) this.clearState();
        if (!this.intentionalStop) this.lastError = `${this.service} 意外退出 (code=${detail.code ?? "null"}, signal=${detail.signal ?? "null"})`;
        this.pushLog("warn", `${this.service} exited (code=${detail.code}, signal=${detail.signal})`);
        this._resolveExit(detail);
        resolve(detail);
      };
      child.once("error", (err) => {
        this.lastError = err?.message || String(err);
        this.pushLog("error", `process error: ${this.lastError}`);
        finish({ code: null, signal: null, error: this.lastError });
      });
      child.once("exit", (code, signal) => finish({ code, signal }));
    });

    let stderrTail = "";
    child.stderr?.on("data", (buf) => {
      for (const line of buf.toString("utf8").split(/\r?\n/)) {
        if (line.trim()) {
          stderrTail = `${stderrTail}\n${line}`.slice(-2000);
          this.pushLog("warn", line);
        }
      }
    });
    child.stdout?.on("data", (buf) => {
      for (const line of buf.toString("utf8").split(/\r?\n/)) {
        if (line.trim()) this.pushLog("info", line);
      }
    });

    return { child, exit: this.exited, getStderr: () => stderrTail.trim() };
  }

  async waitForReady({ isReady, timeoutMs = 8000, childExit, getStderr }) {
    const deadline = Date.now() + timeoutMs;
    let exited = false;
    let exitDetail = null;
    Promise.race([childExit, new Promise((r) => setTimeout(r, timeoutMs + 100))]).then(() => {
      exited = true;
    });
    while (Date.now() < deadline) {
      if (this.lastExit) {
        exitDetail = this.lastExit;
        exited = true;
        break;
      }
      try {
        if (await isReady()) return;
      } catch { /* retry */ }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!exited && this.lastExit) exitDetail = this.lastExit;
    const detail = exitDetail || this.lastExit;
    const stderr = getStderr?.() || "";
    if (detail) {
      const code = detail.code ?? detail.signal ?? detail.error ?? "unknown";
      throw new Error(
        `${this.service} 启动后立即退出（${code}）${stderr ? `: ${stderr}` : detail.error ? `: ${detail.error}` : ""}`,
      );
    }
    this.child?.kill();
    throw new Error(`${this.service} 在 ${Math.round(timeoutMs / 1000)} 秒内未就绪${stderr ? `: ${stderr}` : ""}`);
  }

  async stopManaged() {
    this.intentionalStop = true;
    const state = this.readState();
    if (this.isChildRunning()) {
      this.pushLog("info", `Stopping managed ${this.service} (PID ${this.child.pid})`);
      await this.terminatePid(this.child.pid);
    } else if (state && processAlive(state.pid)) {
      const processes = await listProcesses(this.processName);
      if (processes.some((p) => p.pid === state.pid)) {
        this.pushLog("info", `Stopping previous managed ${this.service} (PID ${state.pid})`);
        await this.terminatePid(state.pid);
      }
    }
    this.child = null;
    this.clearState();
    this.startedAt = null;
  }

  async stopAll(processes) {
    this.intentionalStop = true;
    await this.stopManaged();
    const all = processes || (await listProcesses(this.processName));
    for (const proc of all) {
      if (!proc?.pid || !processAlive(proc.pid)) continue;
      this.pushLog("info", `Stopping ${this.service} process PID ${proc.pid}${proc.owner ? ` (${proc.owner})` : ""}`);
      await this.terminatePid(proc.pid);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  async cleanup() {
    try {
      await this.stopManaged();
      this.onCleanup?.();
    } catch (err) {
      this.pushLog("warn", `cleanup failed: ${err?.message || err}`);
    }
    try {
      this.child?.stdout?.destroy();
      this.child?.stderr?.destroy();
    } catch { /* ignore */ }
  }
}
