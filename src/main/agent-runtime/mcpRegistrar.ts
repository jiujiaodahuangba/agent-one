import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentConfig, AgentMcpCheckResult, McpClientRegistrationStatus } from '../../shared/types';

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
        'agent-one': {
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
    '[mcp_servers.agent-one]',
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
      return Boolean(raw?.mcpServers?.['agent-one'] || raw?.mcpServers?.agenti);
    } catch {
      return false;
    }
  };

  const checkTomlHasAgenti = (filePath: string): boolean => {
    try {
      if (!fs.existsSync(filePath)) return false;
      const raw = fs.readFileSync(filePath, 'utf8');
      return /\[mcp_servers\.(?:agent-one|agenti)\]/i.test(raw);
    } catch {
      return false;
    }
  };

  const checkT3HasAgenti = (): { registered: boolean; configPath?: string } => {
    const candidates = [
      path.join(home, '.t3', 'userdata', 'settings.json'),
      path.join(home, '.t3', 'mcp.json'),
      path.join(home, '.t3', 'settings.json'),
    ];
    for (const filePath of candidates) {
      try {
        if (!fs.existsSync(filePath)) continue;
        const text = fs.readFileSync(filePath, 'utf8');
        if (/"(?:agent-one|agenti)"\s*:/.test(text) && /agenti-mcp\.mjs/i.test(text)) {
          return { registered: true, configPath: filePath };
        }
        const raw = JSON.parse(text);
        if (
          raw?.mcpServers?.['agent-one'] ||
          raw?.mcpServers?.agenti ||
          raw?.mcp?.servers?.['agent-one'] ||
          raw?.mcp?.servers?.agenti
        ) {
          return { registered: true, configPath: filePath };
        }
        if (Array.isArray(raw?.mcpServers)) {
          const hit = raw.mcpServers.some((s: any) => {
            const key = String(s?.name || s?.id || '').toLowerCase();
            return (
              key === 'agent-one' ||
              key === 'agenti' ||
              JSON.stringify(s || '').includes('agenti-mcp.mjs')
            );
          });
          if (hit) return { registered: true, configPath: filePath };
        }
      } catch {
        // ignore parse errors
      }
    }
    return { registered: false, configPath: candidates[0] };
  };

  const claudeConfig = path.join(home, '.claude.json');
  const codexConfig = path.join(home, '.codex', 'config.toml');
  const agyConfig = path.join(home, '.gemini', 'antigravity', 'mcp_config.json');
  const cursorConfig = path.join(home, '.cursor', 'mcp.json');
  const codebuddyConfig = path.join(home, '.codebuddy', 'mcp.json');
  const t3Check = checkT3HasAgenti();

  return [
    {
      client: 'claude',
      label: 'Claude Code',
      configPath: claudeConfig,
      registered: checkJsonHasAgenti(claudeConfig),
      installed: fs.existsSync(claudeConfig) || fs.existsSync(path.join(home, '.claude')),
      snippet: jsonSnippet,
      note: 'Agent One 调度 Claude Code 时亦会自动注入 --mcp-config，无需额外配置即可使用',
    },
    {
      client: 'codex',
      label: 'OpenAI Codex',
      configPath: codexConfig,
      registered: checkTomlHasAgenti(codexConfig),
      installed: fs.existsSync(path.dirname(codexConfig)),
      snippet: codexSnippet,
      note: '注册后可在 Codex 终端与 Agent One 线程中自动发现 agent-one MCP 工具',
    },
    {
      client: 't3',
      label: 'T3 Code',
      configPath: t3Check.configPath,
      registered: t3Check.registered,
      installed: fs.existsSync(path.join(home, '.t3')),
      snippet: jsonSnippet,
      note: t3Check.registered
        ? '已检测到 T3 Code 中注册了 Agent One MCP Server'
        : '在 T3 Code 设置或通过 t3_mcp_server_update 注册 stdio MCP Server',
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
      if (/\[mcp_servers\.(?:agent-one|agenti)\]/i.test(content)) {
        content = content.replace(
          /\[mcp_servers\.(?:agent-one|agenti)\][\s\S]*?(?=\r?\n\[|\s*$)/i,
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
    delete parsed.mcpServers.agenti;
    parsed.mcpServers['agent-one'] = {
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

/**
 * Pre-dispatch MCP connectivity verifier & auto-registrar for an AgentConfig.
 * Ensures supported local engines (Codex / Antigravity / CodeBuddy / Claude) can
 * actually invoke Agenti's MCP tools before a task starts.
 */
export function verifyOrAutoRegisterAgentMcp(params: {
  agent: AgentConfig;
  bridgeScriptPath: string;
  mcpServerListening: boolean;
  autoRegister?: boolean;
}): AgentMcpCheckResult {
  const { agent, bridgeScriptPath, mcpServerListening, autoRegister = false } = params;

  if (agent.kind === 'custom') {
    return {
      agentId: agent.id,
      kind: agent.kind,
      mcpServerListening,
      registered: false,
      canAutoRegister: false,
      message: '自定义 CLI 需自行配置 stdio MCP 桥接',
    };
  }

  if (agent.kind === 'claude') {
    return {
      agentId: agent.id,
      kind: agent.kind,
      mcpServerListening,
      registered: true,
      canAutoRegister: true,
      message: mcpServerListening
        ? 'Claude Code 将在启动时自动注入 --mcp-config，MCP 工具已就绪'
        : '本地 MCP Server 未启动，请先在「设置 → 门禁与 MCP」开启',
    };
  }

  const statuses = inspectMcpClientRegistrations(bridgeScriptPath);
  const status = statuses.find((s) => s.client === agent.kind);
  const canAutoRegister = agent.kind === 'codex' || agent.kind === 'antigravity' || agent.kind === 'codebuddy';

  if (status?.registered) {
    return {
      agentId: agent.id,
      kind: agent.kind,
      mcpServerListening,
      registered: true,
      canAutoRegister,
      configPath: status.configPath,
      message: mcpServerListening
        ? `${agent.name} 已接通 Agent One 本地 MCP 工具`
        : `${agent.name} 已写入 MCP 配置，但本地 MCP Server 当前未开启`,
    };
  }

  if (canAutoRegister && autoRegister && bridgeScriptPath) {
    const res = registerMcpClientConfig(agent.kind, bridgeScriptPath);
    if (res.ok) {
      return {
        agentId: agent.id,
        kind: agent.kind,
        mcpServerListening,
        registered: true,
        autoRegistered: true,
        canAutoRegister,
        configPath: status?.configPath,
        message: `已自动为 ${agent.name} 接通 Agent One MCP（${status?.configPath || '本机配置'}）`,
      };
    }
    return {
      agentId: agent.id,
      kind: agent.kind,
      mcpServerListening,
      registered: false,
      canAutoRegister,
      configPath: status?.configPath,
      message: res.message,
    };
  }

  return {
    agentId: agent.id,
    kind: agent.kind,
    mcpServerListening,
    registered: false,
    canAutoRegister,
    configPath: status?.configPath,
    message:
      agent.kind === 't3'
        ? 'T3 Code 尚未检测到 Agent One MCP 配置，请复制配置片段注册（或使用 t3_mcp_server_update）以解锁 27 个工具'
        : `${agent.name} 尚未注册 Agent One MCP，点击「一键接通」即可自动写入`,
  };
}
