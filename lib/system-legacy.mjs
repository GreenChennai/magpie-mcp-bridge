import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { IS_WIN } from "./paths.mjs";
import { listProcesses } from "./managed-process.mjs";

const execFileAsync = promisify(execFile);
const CACHE_TTL_MS = Number(process.env.MCP_BRIDGE_LEGACY_CACHE_MS || 20000);

function commandMentions(command, terms) {
  const lower = String(command || "").toLowerCase();
  return terms.some((term) => lower.includes(String(term).toLowerCase()));
}

function parseJsonLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function inspectWindowsGovernance() {
  const script = [
    "$names = @('ddns-go','caddy');",
    "$svcRows = foreach ($n in $names) {",
    "  $s = Get-CimInstance Win32_Service -Filter (\"Name='\" + $n + \"'\") -ErrorAction SilentlyContinue;",
    "  if ($s) { [pscustomobject]@{ kind='service'; name=[string]$s.Name; displayName=[string]$s.DisplayName; state=[string]$s.State; startMode=[string]$s.StartMode; pathName=[string]$s.PathName; startName=[string]$s.StartName; processId=[int]$s.ProcessId } }",
    "  $all = Get-CimInstance Win32_Service -ErrorAction SilentlyContinue | Where-Object { $_.Name -notin $names -and $_.PathName -and ($_.PathName -match 'ddns-go|caddy') };",
    "  foreach ($s in $all) { [pscustomobject]@{ kind='service'; name=[string]$s.Name; displayName=[string]$s.DisplayName; state=[string]$s.State; startMode=[string]$s.StartMode; pathName=[string]$s.PathName; startName=[string]$s.StartName; processId=[int]$s.ProcessId } }",
    "};",
    "$taskRows = foreach ($t in Get-ScheduledTask -ErrorAction SilentlyContinue) {",
    "  $a = @($t.Actions | ForEach-Object { [string]$_.Execute + ' ' + [string]$_.Arguments });",
    "  $joined = ($a -join '; ');",
    "  if (($t.TaskName -match 'ddns-go|caddy') -or ($t.TaskPath -match 'ddns-go|caddy') -or ($joined -match 'ddns-go|caddy')) { [pscustomobject]@{ kind='task'; taskName=[string]$t.TaskName; taskPath=[string]$t.TaskPath; state=[string]$t.State; userId=[string]$t.Principal.UserId; runLevel=[string]$t.Principal.RunLevel; actions=$joined } }",
    "};",
    "@($svcRows) + @($taskRows) | Where-Object { $_ } | ConvertTo-Json -Compress -Depth 3",
  ].join(" ");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { timeout: 20000, windowsHide: true, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
  );
  const trimmed = String(stdout || "").trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function inspectLegacySystemUncached() {
  const processNames = ["ddns-go", "caddy"];
  const [processLists, governanceProbe] = await Promise.all([
    Promise.all(processNames.map((name) => listProcesses(name))),
    IS_WIN
      ? inspectWindowsGovernance().then(
          (rows) => ({ ok: true, rows }),
          (err) => ({ ok: false, error: err?.message || String(err) }),
        )
      : Promise.resolve({ ok: true, rows: [] }),
  ]);
  const processes = Object.fromEntries(processNames.map((name, i) => [name, processLists[i]]));

  const result = {
    platform: process.platform,
    detectionSupported: IS_WIN,
    processes,
    services: [],
    scheduledTasks: [],
    warnings: [],
    legacyDetected: false,
    checkedAt: new Date().toISOString(),
  };

  if (!governanceProbe.ok) {
    result.warnings.push(`Windows 服务/计划任务检测失败: ${governanceProbe.error}`);
  } else {
    for (const row of governanceProbe.rows) {
      if (row.kind === "service") {
        result.services.push({
          name: String(row.name || ""),
          displayName: String(row.displayName || ""),
          state: String(row.state || ""),
          startMode: String(row.startMode || ""),
          pathName: String(row.pathName || ""),
          startName: String(row.startName || ""),
          processId: Number(row.processId) || null,
        });
      } else if (row.kind === "task") {
        result.scheduledTasks.push({
          taskName: String(row.taskName || ""),
          taskPath: String(row.taskPath || ""),
          state: String(row.state || ""),
          userId: String(row.userId || ""),
          runLevel: String(row.runLevel || ""),
          actions: String(row.actions || ""),
        });
      }
    }
  }

  const governance = [];
  for (const svc of result.services) {
    if (svc.name.toLowerCase() === "ddns-go" || commandMentions(svc.pathName, ["ddns-go", "caddy"])) {
      governance.push({
        kind: "windows-service",
        name: svc.name,
        state: svc.state,
        startMode: svc.startMode,
        processId: svc.processId,
      });
    }
  }
  for (const task of result.scheduledTasks) {
    if (commandMentions(`${task.taskName} ${task.taskPath} ${task.actions}`, ["ddns-go", "caddy"])) {
      governance.push({
        kind: "scheduled-task",
        name: task.taskName,
        path: task.taskPath,
        state: task.state,
        actions: task.actions,
      });
    }
  }
  const manualProcesses = Object.values(processes)
    .flat()
    .filter((proc) => proc.pid && proc.pid > 0)
    .map((proc) => ({ kind: "process", pid: proc.pid, name: proc.name, owner: proc.owner, exe: proc.exe }));
  result.governance = governance;
  result.legacyDetected = governance.length > 0 || manualProcesses.length > 0;
  return result;
}

let legacyCache = null;
let legacyCacheAt = 0;
let legacyInflight = null;

export function invalidateLegacyCache() {
  legacyCacheAt = 0;
}

export function getCachedLegacySystem() {
  if (!legacyCache) return null;
  if (Date.now() - legacyCacheAt >= CACHE_TTL_MS) return null;
  return structuredClone(legacyCache);
}

export function detectLegacySystem(options = {}) {
  const { force = false } = options;
  if (!force) {
    const cached = getCachedLegacySystem();
    if (cached) return Promise.resolve(cached);
  }
  if (legacyInflight) return legacyInflight.then((result) => structuredClone(result));
  legacyInflight = inspectLegacySystemUncached()
    .then((result) => {
      legacyCache = structuredClone({ ...result, cacheMs: CACHE_TTL_MS });
      legacyCacheAt = Date.now();
      return result;
    })
    .finally(() => {
      legacyInflight = null;
    });
  return legacyInflight.then((result) => structuredClone(result));
}

export function summarizeLegacy(legacy) {
  if (!legacy) {
    return {
      detected: false,
      pending: true,
      processCount: 0,
      serviceCount: 0,
      taskCount: 0,
      labels: [],
    };
  }
  const procs = Object.values(legacy.processes || {})
    .flat()
    .map((proc) => proc.pid)
    .filter(Boolean);
  const services = (legacy.services || []).map((svc) => svc.name);
  const tasks = (legacy.scheduledTasks || []).map((task) => task.taskName || task.name).filter(Boolean);
  return {
    detected: Boolean(legacy.legacyDetected),
    pending: false,
    checkedAt: legacy.checkedAt || null,
    processCount: procs.length,
    serviceCount: services.length,
    taskCount: tasks.length,
    labels: [
      ...services.map((name) => `service:${name}`),
      ...tasks.map((name) => `task:${name}`),
      ...procs.map((pid) => `pid:${pid}`),
    ],
  };
}
