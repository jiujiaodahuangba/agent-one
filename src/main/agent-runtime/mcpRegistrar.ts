import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { McpClientRegistrationStatus } from '../../shared/types';

export function getInstalledBridgeDir(): string {
  return path.join(os.homedir(), '.agenti', 'mcp');
}

export function getInstalledBridgeScriptPath(): string {
  return path.join(getInstalledBridgeDir(), 'agenti-mcp.mjs');
}

/**
 * Locate bundled `mcp-bridge` directory (works in packaged Electron extraResources and dev repo).
 */
export function resolveBundledBridgeDir(devRepoRoot: string): string | null {
  const candidates: string[] = [];
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'mcp-bridge'));
  }
  candidates.push(path.join(devRepoRoot, 'mcp-bridge'));

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'agenti-mcp.mjs'))) {
      return path.resolve(dir);
    }
  }
  return null;
}

/**
 * Copy latest `agenti-mcp.mjs` and companion files to stable `~/.agenti/mcp/` path so
 * external MCP clients keep a fixed command path across Agenti upgrades.
 */
export function syncBridgeToStableUserDir(devRepoRoot: string): {
  ok: boolean;
  bridgeScriptPath: string;
  error?: string;
} {
  const sourceDir = resolveBundledBridgeDir(devRepoRoot);
  const targetDir = getInstalledBridgeDir();
  const targetScript = getInstalledBridgeScriptPath();
  if (!sourceDir) {
    return { ok: false, bridgeScriptPath: targetScript, error: '未找到内置 mcp-bridge 目录' };
  }
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    for (const fileName of ['agenti-mcp.mjs', 'SKILL.md']) {
      const src = path.join(sourceDir, fileName);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(targetDir, fileName));
      }
    }
    return { ok: true, bridgeScriptPath: targetScript };
  } catch (err) {
    return {
      ok: false,
      bridgeScriptPath: targetScript,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function buildStdioMcpJsonSnippet(bridgeScriptPath: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        agenti: {
          command: 'node',
          args: [bridgeScriptPath],
        },
      },
    },
    null,
    2,
  );
}

export function buildCodexTomlSnippet(bridgeScriptPath: string): string {
  const escaped = bridgeScriptPath.replace(/\\/g, '\\\\');
  return [
    '[mcp_servers.agenti]',
    'command = "node"',
    `args = ["${escaped}"]`,
  ].join('\n');
}

export function inspectMcpClientRegistrations(bridgeScriptPath: string): McpClientRegistrationStatus[] {
  const home = os.homedir();
  const jsonSnippet = buildStdioMcpJsonSnippet(bridgeScriptPath);
  const codexSnippet = buildCodexTomlSnippet(bridgeScriptPath);

  const checkJsonHasAgenti = (filePath: string): boolean => {
    try {
      if (!fs.existsSync(filePath)) return false;
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return Boolean(raw?.mcpServers?.agenti);
    } catch {
      return false;
    }
  };

  const checkTomlHasAgenti = (filePath: string): boolean => {
    try {
      if (!fs.existsSync(filePath)) return false;
      const raw = fs.readFileSync(filePath, 'utf8');
      return /\[mcp_servers\.agenti\]/i.test(raw);
    } catch {
      return false;
    }
  };

  const claudeConfig = path.join(home, '.claude.json');
  const codexConfig = path.join(home, '.codex', 'config.toml');
  const agyConfig = path.join(home, '.gemini', 'antigravity', 'mcp_config.json');
  const cursorConfig = path.join(home, '.cursor', 'mcp.json');
  const codebuddyConfig = path.join(home, '.codebuddy', 'mcp.json');

  return [
    {
      client: 'claude',
      label: 'Claude Code',
      configPath: claudeConfig,
      registered: checkJsonHasAgenti(claudeConfig),
      installed: fs.existsSync(claudeConfig) || fs.existsSync(path.join(home, '.claude')),
      snippet: jsonSnippet,
      note: 'Agenti 调度 Claude Code 时亦会自动注入 --mcp-config，无需额外配置即可使用',
    },
    {
      client: 'codex',
      label: 'OpenAI Codex',
      configPath: codexConfig,
      registered: checkTomlHasAgenti(codexConfig),
      installed: fs.existsSync(path.dirname(codexConfig)),
      snippet: codexSnippet,
      note: '注册后可在 Codex 终端与 Agenti 线程中自动发现 agenti MCP 工具',
    },
    {
      client: 't3',
      label: 'T3 Code',
      registered: false,
      installed: fs.existsSync(path.join(home, '.t3')),
      snippet: jsonSnippet,
      note: '在 T3 Code 设置或通过 t3_mcp_server_update 注册 stdio MCP Server',
    },
    {
      client: 'antigravity',
      label: 'Antigravity',
      configPath: agyConfig,
      registered: checkJsonHasAgenti(agyConfig),
      installed: fs.existsSync(path.dirname(agyConfig)),
      snippet: jsonSnippet,
    },
    {
      client: 'codebuddy',
      label: 'CodeBuddy CLI',
      configPath: codebuddyConfig,
      registered: checkJsonHasAgenti(codebuddyConfig),
      installed: fs.existsSync(path.dirname(codebuddyConfig)),
      snippet: jsonSnippet,
    },
    {
      client: 'cursor',
      label: 'Cursor',
      configPath: cursorConfig,
      registered: checkJsonHasAgenti(cursorConfig),
      installed: fs.existsSync(path.dirname(cursorConfig)),
      snippet: jsonSnippet,
    },
  ];
}

/**
 * Safely register Agenti's stdio MCP bridge into supported local client config files
 * (non-destructive merge preserving all existing MCP servers and settings).
 */
export function registerMcpClientConfig(
  client: McpClientRegistrationStatus['client'],
  bridgeScriptPath: string,
): { ok: boolean; message: string; statuses: McpClientRegistrationStatus[] } {
  const home = os.homedir();

  if (client === 't3') {
    return {
      ok: false,
      message: 'T3 Code 请复制右侧 JSON 片段并在 T3 Code 设置中注册 MCP Server',
      statuses: inspectMcpClientRegistrations(bridgeScriptPath),
    };
  }

  try {
    if (client === 'codex') {
      const tomlPath = path.join(home, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(tomlPath), { recursive: true });
      let content = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, 'utf8') : '';
      const block = buildCodexTomlSnippet(bridgeScriptPath);
      if (/\[mcp_servers\.agenti\]/i.test(content)) {
        content = content.replace(
          /\[mcp_servers\.agenti\][\s\S]*?(?=\r?\n\[|\s*$)/i,
          block,
        );
      } else {
        content = `${content.trimEnd()}${content.trim() ? '\n\n' : ''}${block}\n`;
      }
      fs.writeFileSync(tomlPath, content, 'utf8');
      return {
        ok: true,
        message: `已写入 Codex MCP 配置: ${tomlPath}`,
        statuses: inspectMcpClientRegistrations(bridgeScriptPath),
      };
    }

    const jsonTargetMap: Record<string, string> = {
      claude: path.join(home, '.claude.json'),
      antigravity: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
      codebuddy: path.join(home, '.codebuddy', 'mcp.json'),
      cursor: path.join(home, '.cursor', 'mcp.json'),
    };
    const filePath = jsonTargetMap[client];
    if (!filePath) {
      return {
        ok: false,
        message: `不支持的客户端: ${client}`,
        statuses: inspectMcpClientRegistrations(bridgeScriptPath),
      };
    }

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    let parsed: Record<string, any> = {};
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (raw) parsed = JSON.parse(raw);
    }
    if (!parsed.mcpServers || typeof parsed.mcpServers !== 'object') {
      parsed.mcpServers = {};
    }
    parsed.mcpServers.agenti = {
      command: 'node',
      args: [bridgeScriptPath],
    };
    fs.writeFileSync(filePath, JSON.stringify(parsed, null, 2), 'utf8');
    return {
      ok: true,
      message: `已写入 MCP 配置: ${filePath}`,
      statuses: inspectMcpClientRegistrations(bridgeScriptPath),
    };
  } catch (err) {
    return {
      ok: false,
      message: `写入 MCP 配置失败: ${err instanceof Error ? err.message : String(err)}`,
      statuses: inspectMcpClientRegistrations(bridgeScriptPath),
    };
  }
}
