import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";

const rawExecFileAsync = promisify(execFile);
const WINDOWS_EXECUTABLE_EXTENSIONS = [".com", ".exe", ".bat", ".cmd"];
const NPM_COMMAND_RE = /^(npm|npx)(?:\.cmd)?$/i;

function environmentValue(env, name) {
  if (!env) return "";
  if (env === process.env) return env[name] ?? "";
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key ? env[key] : "";
}

function contextFor(options, context) {
  const platform = context.platform || process.platform;
  const env = context.env || options?.env || process.env;
  return {
    platform,
    env,
    execPath: context.execPath || process.execPath,
  };
}

function dedupePaths(values, platform) {
  const seen = new Set();
  return values.filter((value) => {
    if (!value) return false;
    const key = platform === "win32" ? value.toLowerCase() : value;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function pathDirectories(env, platform) {
  const delimiter = platform === "win32" ? ";" : path.delimiter;
  return String(environmentValue(env, "PATH") || "")
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
}

function windowsExecutableExtensions(env) {
  const configured = String(environmentValue(env, "PATHEXT") || "")
    .split(";")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => WINDOWS_EXECUTABLE_EXTENSIONS.includes(entry));
  return [...new Set([...configured, ...WINDOWS_EXECUTABLE_EXTENSIONS])];
}

function findNodeExecutables(env, execPath, platform) {
  const candidates = pathDirectories(env, platform).map((dir) => path.win32.join(dir, "node.exe"));
  if (path.win32.basename(String(execPath || "")).toLowerCase() === "node.exe") {
    candidates.push(execPath);
  }
  return dedupePaths(candidates, platform).filter((candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

function resolveNpmInvocation(command, args, context) {
  const baseName = path.win32.basename(String(command || "").trim().replace(/^"(.*)"$/, "$1"));
  const match = baseName.match(NPM_COMMAND_RE);
  if (!match) return null;
  const cliName = `${match[1].toLowerCase()}-cli.js`;
  for (const nodeExe of findNodeExecutables(context.env, context.execPath, context.platform)) {
    const cliPath = path.win32.join(path.win32.dirname(nodeExe), "node_modules", "npm", "bin", cliName);
    try {
      if (fs.statSync(cliPath).isFile()) {
        return { command: nodeExe, args: [cliPath, ...args], via: "node-cli" };
      }
    } catch {
      /* try the next node.exe candidate */
    }
  }
  return null;
}

function assertNoLineBreaks(value) {
  if (/[\r\n]/.test(String(value))) {
    throw new TypeError("Windows 批处理命令和参数不能包含换行符");
  }
}

function quoteBatchArgument(value) {
  let quoted = '"';
  let backslashes = 0;
  for (const char of String(value)) {
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    if (char === '"') {
      quoted += "\\".repeat(backslashes * 2) + '""';
    } else {
      quoted += "\\".repeat(backslashes) + char;
    }
    backslashes = 0;
  }
  return `${quoted}${"\\".repeat(backslashes * 2)}"`;
}

function escapeBatchPercent(value) {
  return String(value).replace(/%/g, "%%cd:~,%");
}

function buildBatchInvocation(comspec, batchPath, args) {
  const command = escapeBatchPercent(batchPath);
  assertNoLineBreaks(command);
  if (command.includes('"')) {
    throw new TypeError("Windows 批处理路径不能包含双引号");
  }
  const commandLine = [
    `"${command}"`,
    ...args.map((arg) => {
      assertNoLineBreaks(arg);
      return escapeBatchPercent(quoteBatchArgument(arg));
    }),
  ].join(" ");
  return {
    command: comspec,
    args: ["/d", "/e:on", "/v:off", "/s", "/c", `"${commandLine}"`],
    via: "cmd",
    windowsVerbatimArguments: true,
  };
}

function resolveWindowsExecutable(command, env) {
  const input = String(command || "").trim().replace(/^"(.*)"$/, "$1");
  if (!input) return "";
  const extension = path.win32.extname(input).toLowerCase();
  const extensions = windowsExecutableExtensions(env);
  const hasExplicitExtension = Boolean(extension);
  const hasDirectory = /[\\/]/.test(input) || /^[a-zA-Z]:/.test(input);
  const candidates = [];
  if (hasDirectory) {
    candidates.push(input);
    if (!hasExplicitExtension) {
      for (const ext of extensions) candidates.push(`${input}${ext}`);
    }
  } else if (hasExplicitExtension) {
    for (const dir of pathDirectories(env, "win32")) candidates.push(path.win32.join(dir, input));
  } else {
    for (const dir of pathDirectories(env, "win32")) {
      for (const ext of extensions) candidates.push(path.win32.join(dir, `${input}${ext}`));
    }
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* try the next PATH candidate */
    }
  }
  return hasDirectory && (hasExplicitExtension || extensions.some((ext) => input.toLowerCase().endsWith(ext)))
    ? input
    : "";
}

export function resolveCommand(command, args = [], context = {}) {
  const resolvedContext = contextFor({}, context);
  const commandText = String(command || "");
  const argList = Array.from(args || []);
  if (resolvedContext.platform !== "win32") {
    return { command: commandText, args: argList, via: "direct" };
  }
  const npmInvocation = resolveNpmInvocation(commandText, argList, resolvedContext);
  if (npmInvocation) return npmInvocation;
  const target = resolveWindowsExecutable(commandText, resolvedContext.env) || commandText;
  if (/\.(?:cmd|bat)$/i.test(target)) {
    const comspec = environmentValue(resolvedContext.env, "ComSpec") || "cmd.exe";
    return buildBatchInvocation(comspec, target, argList);
  }
  return { command: target, args: argList, via: "direct" };
}

function invocationOptions(invocation, options, context) {
  const resolvedContext = contextFor(options, context);
  if (resolvedContext.platform === "win32" && invocation.via === "cmd") {
    return {
      ...(options || {}),
      windowsHide: true,
      shell: false,
      windowsVerbatimArguments: Boolean(invocation.windowsVerbatimArguments),
    };
  }
  return options || {};
}

export async function execResolved(execImpl, invocation, options = {}, context = {}) {
  const resolvedContext = contextFor(options, context);
  const finalOptions = invocationOptions(invocation, options, resolvedContext);
  if (typeof execImpl === "function") {
    return execImpl(invocation.command, invocation.args, finalOptions);
  }
  return rawExecFileAsync(invocation.command, invocation.args, finalOptions);
}

export async function execWith(execImpl, command, args = [], options = {}, context = {}) {
  const resolvedContext = contextFor(options, context);
  const invocation = resolveCommand(command, args, resolvedContext);
  return execResolved(execImpl, invocation, options, resolvedContext);
}

export function execCommand(command, args = [], options = {}, context = {}) {
  return execWith(null, command, args, options, context);
}

export function execCommandSync(command, args = [], options = {}, context = {}) {
  const resolvedContext = contextFor(options, context);
  const invocation = resolveCommand(command, args, resolvedContext);
  return execFileSync(invocation.command, invocation.args, invocationOptions(invocation, options, resolvedContext));
}

export function spawnCommand(command, args = [], options = {}, context = {}) {
  const resolvedContext = contextFor(options, context);
  const invocation = resolveCommand(command, args, resolvedContext);
  return spawn(invocation.command, invocation.args, invocationOptions(invocation, options, resolvedContext));
}

export function spawnWith(spawnImpl, command, args = [], options = {}, context = {}) {
  const resolvedContext = contextFor(options, context);
  const invocation = resolveCommand(command, args, resolvedContext);
  const finalOptions = invocationOptions(invocation, options, resolvedContext);
  return (typeof spawnImpl === "function" ? spawnImpl : spawn)(invocation.command, invocation.args, finalOptions);
}

export function spawnCommandSync(command, args = [], options = {}, context = {}) {
  const resolvedContext = contextFor(options, context);
  const invocation = resolveCommand(command, args, resolvedContext);
  return spawnSync(invocation.command, invocation.args, invocationOptions(invocation, options, resolvedContext));
}
