import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { IS_WIN, findInPath } from "./paths.mjs";

export const MCP_CATEGORIES = [
  {
    id: "desktop",
    title: "本地电脑与系统控制",
    subtitle: "赋予 Gemini 终端执行、文件读写与桌面 GUI 操控能力",
  },
  {
    id: "browser",
    title: "浏览器与网页自动化",
    subtitle: "实时调试 Chrome、自动化操作网页、抓取清洗内容",
  },
  {
    id: "code",
    title: "代码仓库与开发智能",
    subtitle: "Git 版本控制、LSP 语义级代码编辑与最新文档检索",
  },
  {
    id: "intelligence",
    title: "思维、记忆与效率工具",
    subtitle: "结构化推理、持久知识图谱与时间工具",
  },
];

export function detectCuaBinary() {
  const candidates = [
    IS_WIN ? path.join(os.homedir(), "AppData", "Local", "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe") : "",
    "/usr/local/bin/cua-driver",
    "/opt/homebrew/bin/cua-driver",
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return findInPath("cua-driver") || "";
}

export function getSshMcpConfigPath(home = process.env.MCP_BRIDGE_HOME || os.homedir()) {
  return path.join(home, ".ssh-mcp-server", "servers.json");
}

export function getSshMcpConfigTemplate() {
  return [
    {
      name: "example",
      host: "example.internal",
      port: 22,
      username: "example-user",
      privateKey: "~/.ssh/id_ed25519",
      whitelist: ["^whoami$"],
      allowedRemotePaths: ["/srv/app"],
    },
  ];
}

export function getMcpCatalog() {
  const cuaBin = detectCuaBinary();
  const dcGlobal = findInPath("desktop-commander");
  const sshMcpGlobal = findInPath("ssh-mcp-server");
  const sshMcpConfigPath = getSshMcpConfigPath();

  return [
    // === 1. 本地电脑与系统控制 ===
    {
      id: "desktop-commander",
      name: "desktop-commander",
      displayName: "Desktop Commander",
      category: "desktop",
      source: "local-deploy",
      starterPack: true,
      runtime: "npm",
      description: "本地终端执行、进程管理、文件读写与精准块编辑，Gemini 接管本机的核心引擎。",
      preInstall: {
        type: "npm-global",
        package: "@wonderwhy-er/desktop-commander",
        alreadyInstalled: Boolean(dcGlobal),
      },
      updateSource: {
        type: "npm",
        package: "@wonderwhy-er/desktop-commander",
        label: "npm @wonderwhy-er/desktop-commander",
        updateCommand: ["npm", "install", "-g", "@wonderwhy-er/desktop-commander@latest"],
      },
      mount: IS_WIN
        ? {
            transport: "stdio",
            command: dcGlobal ? "cmd" : "npx",
            args: dcGlobal ? ["/c", "desktop-commander"] : ["-y", "@wonderwhy-er/desktop-commander@latest"],
            timeout: 60,
            callTimeout: 120,
          }
        : {
            transport: "stdio",
            command: dcGlobal ? "desktop-commander" : "npx",
            args: dcGlobal ? [] : ["-y", "@wonderwhy-er/desktop-commander@latest"],
            timeout: 60,
            callTimeout: 120,
          },
    },
    {
      id: "cua",
      name: "cua",
      displayName: "Cua Driver (GUI Automation)",
      category: "desktop",
      source: "local-deploy",
      starterPack: true,
      runtime: "cua-driver",
      description: "桌面应用与浏览器后台 GUI 操控（截图、点击、键入、窗口管理），不抢占前景焦点。",
      preInstall: {
        type: "cua-driver",
        alreadyInstalled: Boolean(cuaBin),
        installHint: IS_WIN
          ? "支持通过 winget / 官方安装程序自动部署 cua-driver，已安装时自动识别路径挂载。"
          : "安装 cua-driver 后自动识别路径并挂载至 Magpie MCP 路由。",
      },
      updateSource: {
        type: "github",
        repo: "trycua/cua",
        package: "cua-driver",
        label: "GitHub trycua/cua (cua-driver)",
        updateCommand: IS_WIN
          ? ["winget", "upgrade", "--id", "Cua.CuaDriver", "--silent", "--accept-package-agreements", "--accept-source-agreements"]
          : [cuaBin || "cua-driver", "update", "--apply"],
      },
      mount: {
        transport: "stdio",
        command: cuaBin || "cua-driver",
        args: ["mcp"],
        local: true,
        timeout: 45,
        callTimeout: 120,
      },
    },
    {
      id: "ssh-mcp",
      name: "ssh-mcp",
      displayName: "SSH MCP Server",
      category: "desktop",
      source: "local-deploy",
      starterPack: false,
      runtime: "npm",
      repositoryUrl: "https://github.com/classfang/ssh-mcp-server",
      description: "多主机 SSH 管理、远程命令执行、SFTP 文件读写与传输、后台任务、命令白名单/黑名单，并复用 ~/.ssh/config。",
      preInstall: {
        type: "npm-global",
        package: "@fangjunjie/ssh-mcp-server",
        alreadyInstalled: Boolean(sshMcpGlobal),
        fallbackCommand: ["npx", "-y", "@fangjunjie/ssh-mcp-server@latest"],
      },
      updateSource: {
        type: "npm",
        package: "@fangjunjie/ssh-mcp-server",
        label: "npm @fangjunjie/ssh-mcp-server",
        updateCommand: ["npm", "install", "-g", "@fangjunjie/ssh-mcp-server@latest"],
      },
      mount: IS_WIN
        ? {
            transport: "stdio",
            command: sshMcpGlobal ? "cmd" : "npx",
            args: sshMcpGlobal
              ? ["/c", "ssh-mcp-server", "--config-file", sshMcpConfigPath]
              : ["-y", "@fangjunjie/ssh-mcp-server@latest", "--config-file", sshMcpConfigPath],
            timeout: 60,
            callTimeout: 120,
          }
        : {
            transport: "stdio",
            command: sshMcpGlobal ? "ssh-mcp-server" : "npx",
            args: sshMcpGlobal
              ? ["--config-file", sshMcpConfigPath]
              : ["-y", "@fangjunjie/ssh-mcp-server@latest", "--config-file", sshMcpConfigPath],
            timeout: 60,
            callTimeout: 120,
          },
    },
    {
      id: "filesystem",
      name: "filesystem",
      displayName: "Filesystem (Scoped)",
      category: "desktop",
      source: "magpie-market",
      starterPack: false,
      runtime: "npx",
      updateSource: {
        type: "npm",
        package: "@modelcontextprotocol/server-filesystem",
        label: "npm @modelcontextprotocol/server-filesystem",
        updateCommand: ["npm", "install", "-g", "@modelcontextprotocol/server-filesystem@latest"],
      },
      description: "官方受控目录文件系统 MCP，适合只开放特定工作目录给远程 Agent 的安全场景。",
      mount: {
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem@latest", os.homedir()],
        timeout: 30,
        callTimeout: 60,
      },
    },

    // === 2. 浏览器与网页自动化 ===
    {
      id: "chrome-devtools",
      name: "chrome-devtools",
      displayName: "Chrome DevTools MCP",
      category: "browser",
      source: "magpie-market",
      starterPack: true,
      runtime: "npx",
      updateSource: {
        type: "npm",
        package: "chrome-devtools-mcp",
        label: "npm chrome-devtools-mcp",
        updateCommand: ["npm", "install", "-g", "chrome-devtools-mcp@latest"],
      },
      description: "直接操控 Chrome：DOM 快照、点击填表、网络请求、控制台日志、性能追踪与 Lighthouse。",
      mount: {
        transport: "stdio",
        command: "npx",
        args: ["-y", "chrome-devtools-mcp@latest"],
        timeout: 45,
        callTimeout: 90,
      },
    },
    {
      id: "playwright",
      name: "playwright",
      displayName: "Playwright MCP",
      category: "browser",
      source: "magpie-market",
      starterPack: false,
      runtime: "npx",
      updateSource: {
        type: "npm",
        package: "@playwright/mcp",
        label: "npm @playwright/mcp",
        updateCommand: ["npm", "install", "-g", "@playwright/mcp@latest"],
      },
      description: "微软官方 Playwright 浏览器自动化 MCP，支持无头/有头多标签页交互与自动化测试。",
      mount: {
        transport: "stdio",
        command: "npx",
        args: ["-y", "@playwright/mcp@latest"],
        timeout: 45,
        callTimeout: 90,
      },
    },
    {
      id: "fetch",
      name: "fetch",
      displayName: "Web Fetch MCP",
      category: "browser",
      source: "magpie-market",
      starterPack: false,
      runtime: "uvx",
      updateSource: {
        type: "pypi",
        package: "mcp-server-fetch",
        label: "PyPI mcp-server-fetch",
      },
      description: "轻量级网页抓取与 Markdown 清洗转换，适合快速读取文档与接口内容。",
      mount: {
        transport: "stdio",
        command: "uvx",
        args: ["mcp-server-fetch"],
        timeout: 30,
        callTimeout: 60,
      },
    },

    // === 3. 代码仓库与开发智能 ===
    {
      id: "git",
      name: "git",
      displayName: "Git MCP Server",
      category: "code",
      source: "magpie-market",
      starterPack: true,
      runtime: "uvx",
      updateSource: {
        type: "pypi",
        package: "mcp-server-git",
        label: "PyPI mcp-server-git",
      },
      description: "本地 Git 仓库操作：status、diff、log、分支切换、暂存与提交，安全可控。",
      mount: {
        transport: "stdio",
        command: "uvx",
        args: ["mcp-server-git"],
        timeout: 30,
        callTimeout: 60,
      },
    },
    {
      id: "serena",
      name: "serena",
      displayName: "Serena (LSP Code Agent)",
      category: "code",
      source: "local-deploy",
      starterPack: true,
      runtime: "uvx",
      description: "基于 LSP 的符号级代码检索、引用追踪与精准重构引擎，大幅降低大仓库 Token 消耗。",
      preInstall: {
        type: "uvx-warm",
        package: "serena-agent",
      },
      updateSource: {
        type: "pypi",
        package: "serena-agent",
        label: "PyPI serena-agent",
      },
      mount: {
        transport: "stdio",
        command: "uvx",
        args: ["-p", "3.13", "serena-agent", "start-mcp-server", "--project-from-cwd", "--context", "desktop-app"],
        timeout: 60,
        callTimeout: 120,
      },
    },
    {
      id: "context7",
      name: "context7",
      displayName: "Context7 Docs",
      category: "code",
      source: "magpie-market",
      starterPack: false,
      runtime: "http",
      updateSource: { type: "remote-http", label: "Magpie 云端托管" },
      description: "实时拉取最新版框架、SDK 与第三方库的官方文档与代码示例，零本地安装。",
      mount: {
        transport: "http",
        url: "https://mcp.context7.com/mcp",
      },
    },
    {
      id: "deepwiki",
      name: "deepwiki",
      displayName: "DeepWiki",
      category: "code",
      source: "magpie-market",
      starterPack: false,
      runtime: "http",
      updateSource: { type: "remote-http", label: "Magpie 云端托管" },
      description: "直接检索任意 GitHub 开源仓库的源码文档与架构问答，零本地安装。",
      mount: {
        transport: "http",
        url: "https://mcp.deepwiki.com/mcp",
      },
    },

    // === 4. 思维、记忆与效率工具 ===
    {
      id: "sequential-thinking",
      name: "sequential-thinking",
      displayName: "Sequential Thinking",
      category: "intelligence",
      source: "magpie-market",
      starterPack: false,
      runtime: "npx",
      updateSource: {
        type: "npm",
        package: "@modelcontextprotocol/server-sequential-thinking",
        label: "npm @modelcontextprotocol/server-sequential-thinking",
        updateCommand: ["npm", "install", "-g", "@modelcontextprotocol/server-sequential-thinking@latest"],
      },
      description: "官方结构化分步推理工具，帮助 Agent 拆解复杂排障与架构设计。",
      mount: {
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-sequential-thinking@latest"],
        timeout: 30,
        callTimeout: 60,
      },
    },
    {
      id: "memory",
      name: "memory",
      displayName: "Knowledge Graph Memory",
      category: "intelligence",
      source: "magpie-market",
      starterPack: false,
      runtime: "npx",
      updateSource: {
        type: "npm",
        package: "@modelcontextprotocol/server-memory",
        label: "npm @modelcontextprotocol/server-memory",
        updateCommand: ["npm", "install", "-g", "@modelcontextprotocol/server-memory@latest"],
      },
      description: "基于本地知识图谱的持久记忆服务，跨会话保留实体与关系。",
      mount: {
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-memory@latest"],
        timeout: 30,
        callTimeout: 60,
      },
    },
    {
      id: "time",
      name: "time",
      displayName: "Time & Timezone",
      category: "intelligence",
      source: "magpie-market",
      starterPack: false,
      runtime: "uvx",
      updateSource: {
        type: "pypi",
        package: "mcp-server-time",
        label: "PyPI mcp-server-time",
      },
      description: "精确时间与跨时区换算工具，避免云端模型时间错位。",
      mount: {
        transport: "stdio",
        command: "uvx",
        args: ["mcp-server-time"],
        timeout: 30,
        callTimeout: 60,
      },
    },
  ];
}
