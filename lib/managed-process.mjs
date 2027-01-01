import fs from "node:fs";
import path from "node:path";
import { IS_WIN, ensureDir } from "./paths.mjs";
import { execCommand, spawnWith } from "./cmd-exec.mjs";

const MAX_LOGS = 300;
const PROCESS_CACHE_TTL_MS = 4_000;
const processCache = new Map();
const processInflight = new Map();
let processCacheGeneration = 0;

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

export function clearProcessCache() {
  processCacheGeneration += 1;
  processCache.clear();
  processInflight.clear();
}

function parseProcessRows(text, fallbackName) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return [];
  let values;
  try {
    const parsed = JSON.parse(trimmed);
    values = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    values = trimmed.split(/\r?\n/).map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    }).filter(Boolean);
  }
  return values.map((x) => ({
    pid: Number(x.pid),
    parentPid: Number(x.parentPid) || null,
    name: String(x.name || fallbackName),
    commandLine: String(x.commandLine || ""),
    owner: String(x.owner || ""),
    exe: extractCommandExe(x.commandLine),
    metadataComplete: true,
  })).filter((x) => Number.isInteger(x.pid) && x.pid > 0);
}

function fastTasklist(targets) {
  if (!IS_WIN || process.platform !== "win32") return Promise.resolve(null);
  const unique = [...new Set(targets)];
  return Promise.all(unique.map((target) => new Promise((resolve) => {
    execCommand("tasklist.exe", ["/FI", `IMAGENAME eq ${target}.exe`, "/FO", "CSV", "/NH"], {
      timeout: 3000,
      windowsHide: true,
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
    }).then(({ stdout }) => {
      const rows = [];
      for (const raw of String(stdout || "").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("INFO:")) continue;
        const cols = line.split('","').map((part) => part.replace(/^"|"$/g, ""));
        const pid = Number(cols[1]);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        rows.push({
          pid,
          parentPid: null,
          name: cols[0] || `${target}.exe`,
          commandLine: "",
          owner: "",
          exe: "",
          metadataComplete: false,
        });
      }
      resolve(rows);
    }).catch(() => resolve(null));
  }))).then((lists) => (lists.some((list) => list === null) ? null : lists.flat()));
}

async function queryProcesses(targets) {
  try {
    if (IS_WIN) {
      const script = [
        `$names = @(${targets.map((target) => quotePowerShell(`${target}.exe`)).join(", ")})`,
        "$procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -and $names -contains $_.Name }",
        "foreach ($p in $procs) {",
        "  $owner = Invoke-CimMethod -InputObject $p -MethodName GetOwner -ErrorAction SilentlyContinue;",
        "  $identity = if ($owner -and $owner.User) { ($owner.Domain + '\\' + $owner.User) } else { '' };",
        "  [pscustomobject]@{ pid=[int]$p.ProcessId; parentPid=[int]$p.ParentProcessId; name=$p.Name; commandLine=[string]$p.CommandLine; owner=[string]$identity } | ConvertTo-Json -Compress",
        "}",
      ].join("; ");
      const { stdout } = await execCommand(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { timeout: 8000, windowsHide: true, encoding: "utf8", maxBuffer: 1024 * 1024 },
      );
      return parseProcessRows(stdout, targets[0]);
    }
    const out = [];
    for (const target of targets) {
      const { stdout } = await execCommand("pgrep", ["-x", target], { timeout: 3000 });
      const pids = String(stdout || "").split(/\r?\n/).map(parsePid).filter(Boolean);
      for (const pid of pids) {
        let commandLine = "";
        try {
          const cmd = await execCommand("ps", ["-p", String(pid), "-o", "command="], { timeout: 3000 });
          commandLine = String(cmd.stdout || "").trim();
        } catch { /* ignore */ }
        out.push({ pid, parentPid: null, name: target, commandLine, owner: "", exe: extractCommandExe(commandLine) });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function listProcessesBatch(processNames, { fast = false } = {}) {
  const targets = [...new Set((Array.isArray(processNames) ? processNames : [processNames])
    .map(normalizeProcessName).filter(Boolean))].sort();
  if (!targets.length) return {};
  const key = `${fast ? "fast" : "full"}:${process.platform}:${targets.join("|")}`;
  const generation = processCacheGeneration;
  const cached = processCache.get(key);
  if (cached && Date.now() - cached.at < PROCESS_CACHE_TTL_MS) {
    if (cached.generation !== processCacheGeneration) {
      processCache.delete(key);
    } else {
      return Object.fromEntries(targets.map((target) => [target, cached.value[target] || []]));
    }
  }
  let pending = processInflight.get(key);
  if (!pending || pending.generation !== generation) {
    pending = null;
  }
  if (!pending) {
    pending = (IS_WIN && fast
      ? fastTasklist(targets).then((rows) => rows ?? queryProcesses(targets))
      : queryProcesses(targets)).then((rows) => {
      const batch = Object.fromEntries(targets.map((target) => [target, []]));
      for (const row of rows) {
        const target = normalizeProcessName(row.name);
        if (batch[target]) batch[target].push(row);
      }
      if (generation === processCacheGeneration) {
        processCache.set(key, { at: Date.now(), value: batch, generation });
      }
      return batch;
    }).finally(() => {
      if (processInflight.get(key) === pending) processInflight.delete(key);
    });
    pending.generation = generation;
    processInflight.set(key, pending);
  }
  const batch = await pending;
  return Object.fromEntries(targets.map((target) => [target, batch[target] || []]));
}

export function processesHaveCompleteMetadata(processes) {
  return Array.isArray(processes) && processes.every((item) => item?.metadataComplete === true);
}

export async function listProcesses(processName) {
  const target = normalizeProcessName(processName);
  if (!target) return [];
  const batch = await listProcessesBatch([target]);
  return batch[target] || [];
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
    this.spawnImpl = options.spawnImpl || null;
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

  invalidateProcessStatus() {
    clearProcessCache();
  }

  getFastStatus(binaryPath = "") {
    const state = this.readState();
    const childRunning = this.isChildRunning();
    const stateAlive = Boolean(state && processAlive(state.pid));
    const managedPid = childRunning ? this.child.pid : stateAlive ? state.pid : null;
    return {
      running: managedPid ? true : null,
      known: false,
      metadataComplete: false,
      managed: Boolean(managedPid),
      pid: managedPid,
      managedPid,
      externalPids: [],
      externalProcesses: [],
      processes: [],
      managedProcess: null,
      coexistence: false,
      binary: binaryPath,
      binaryFound: Boolean(binaryPath),
      startedAt: this.startedAt || state?.startedAt || null,
      lastExit: this.lastExit,
      lastError: this.lastError,
      refreshing: true,
    };
  }

  async getStatus(binaryPath = "") {
    const processes = await listProcesses(this.processName);
    return this.getStatusFromProcesses(processes, binaryPath);
  }

  async getStatusFromProcesses(processes, binaryPath = "") {
    const known = Array.isArray(processes);
    const metadataComplete = known && processesHaveCompleteMetadata(processes);
    processes = known ? processes : [];
    const state = this.readState();
    const childRunning = this.isChildRunning();
    const stateAlive = Boolean(state && processes.some((p) => p.pid === state.pid));
    const managedPid = childRunning ? this.child.pid : stateAlive ? state.pid : null;
    const managed = Boolean(managedPid);
    const external = processes.filter((p) => p.pid !== managedPid);
    let managedProcess = managedPid ? processes.find((p) => p.pid === managedPid) || null : null;
    if (childRunning && managedProcess) {
      managedProcess = {
        ...managedProcess,
        commandLine: managedProcess.commandLine || `"${state?.binary || ""}" ${(state?.args || []).join(" ")}`.trim(),
        exe: managedProcess.exe || state?.binary || "",
      };
    }
    return {
      running: known ? managed || external.length > 0 : null,
      known,
      metadataComplete,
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
        await execCommand("taskkill", ["/T", "/F", "/PID", String(pid)], {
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
      clearProcessCache();
      child = spawnWith(this.spawnImpl, binary, args, {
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
        clearProcessCache();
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
    clearProcessCache();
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
    clearProcessCache();
    this.intentionalStop = true;
    await this.stopManaged();
    const all = processes || (await listProcesses(this.processName));
    for (const proc of all) {
      if (!proc?.pid || !processAlive(proc.pid)) continue;
      this.pushLog("info", `Stopping ${this.service} process PID ${proc.pid}${proc.owner ? ` (${proc.owner})` : ""}`);
      await this.terminatePid(proc.pid);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    clearProcessCache();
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
