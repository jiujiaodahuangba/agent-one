import { AgentConfig, AgentHealthStatus, AgentOptionItem } from '../../shared/types';
import { CommandResult, findCommandInPath, resolveAgentCliPath, spawnCommand } from './cli';
import { getCodexConfiguredModel, discoverCodexModels, resolveCodexSafeModel, HEALTH_CACHE_TTL_MS, agyModelsInFlight, t3ThreadsInFlight, t3AdvertisedInFlight, healthMemCache, getSharedAgyModels, discoverT3Options, getT3ConfiguredDefaultModel, resolveT3DefaultModel, resolveT3FallbackIfDisabled, resetDiscoveryCaches } from './model-discovery';
import {
  CB_HELP_CACHE_TTL_MS,
  codeBuddyHelpCache,
  discoverCodeBuddyModels,
  findCodeBuddyPackageJson,
  getCodeBuddyConfiguredModel,
} from './codebuddy-models';

export function buildAgentHealthCacheKey(agent: AgentConfig, projectPaths: string[]): string {
  return JSON.stringify([
    agent.id,
    agent.enabled,
    agent.kind,
    agent.cliPath || '',
    agent.customCommand || '',
    agent.t3Provider || '',
    projectPaths.slice(0, 2),
  ]);
}

export async function probeAgentVersionFast(
  agent: AgentConfig,
  resolved: string,
): Promise<CommandResult> {
  // CodeBuddy 走 npm 包本地 package.json 秒级识别版本，避免冷启动 Node CLI 耗时 1.6s
  if (agent.kind === 'codebuddy' && !agent.cliPath?.trim()) {
    const pkg = findCodeBuddyPackageJson(resolved);
    if (pkg?.version) {
      return { code: 0, stdout: pkg.version, stderr: '' };
    }
  }
  return spawnCommand(resolved, ['--version'], { timeoutMs: 8_000 });
}

export async function checkAgentHealth(
  agent: AgentConfig,
  context: {
    projectPaths?: string[];
    force?: boolean;
    quickOnly?: boolean;
    agyModelsCache?: AgentOptionItem[];
  } = {},
): Promise<AgentHealthStatus> {
  const projectPaths = context.projectPaths || [];
  const checkedAt = new Date().toISOString();
  const bin = resolveAgentCliPath(agent);
  const resolved = bin ? findCommandInPath(bin) : null;
  const t3Static =
    agent.kind === 't3'
      ? await discoverT3Options(resolved, agent.t3Provider, projectPaths, {
          agyModelsCache: context.agyModelsCache,
          force: context.force,
          quickOnly: context.quickOnly,
        })
      : null;
  const fallbackModels =
    agent.kind === 'codex'
      ? discoverCodexModels()
      : agent.kind === 't3'
        ? t3Static?.models
        : agent.kind === 'claude'
          ? [
              { value: 'sonnet', label: 'Sonnet（最新推荐别名）', group: '常用别名' },
              { value: 'opus', label: 'Opus（最强推理别名）', group: '常用别名' },
              { value: 'haiku', label: 'Haiku（轻量快速别名）', group: '常用别名' },
              { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', group: '指定版本' },
              { value: 'claude-opus-4-6', label: 'Claude Opus 4.6', group: '指定版本' },
              { value: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', group: '指定版本' },
              { value: 'claude-opus-4-5', label: 'Claude Opus 4.5', group: '指定版本' },
              { value: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', group: '指定版本' },
            ]
          : undefined;

  if (!bin) {
    return {
      agentId: agent.id,
      kind: agent.kind,
      available: false,
      cliPath: '',
      error: '未配置可执行命令路径',
      detectedModels: fallbackModels,
      detectedProviders: t3Static?.providers,
      checkedAt,
    };
  }
  if (!resolved) {
    return {
      agentId: agent.id,
      kind: agent.kind,
      available: false,
      cliPath: bin,
      error: `未在本机找到可执行命令：${bin}`,
      detectedModels: fallbackModels,
      detectedProviders: t3Static?.providers,
      checkedAt,
    };
  }
  try {
    const res = await probeAgentVersionFast(agent, resolved);
    if (res.code === 0) {
      const line = (res.stdout || res.stderr).split(/\r?\n/).find((l) => l.trim()) || '可用';
      let detectedModels = fallbackModels;
      let loadingModels = t3Static?.loadingModels;
      let defaultModelHint: string | undefined;

      if (agent.kind === 'codex') {
        defaultModelHint =
          resolveCodexSafeModel() || getCodexConfiguredModel() || fallbackModels?.[0]?.value;
      } else if (agent.kind === 'antigravity') {
        if (context.agyModelsCache) {
          detectedModels = context.agyModelsCache;
        } else {
          const agyRes = await getSharedAgyModels(resolved, {
            force: context.force,
            quickOnly: context.quickOnly,
          });
          detectedModels = agyRes.items;
          if (agyRes.pending) loadingModels = true;
        }
        defaultModelHint = detectedModels?.[0]?.value;
      } else if (agent.kind === 'codebuddy') {
        const cachedHelp = codeBuddyHelpCache.get(resolved);
        const helpFresh =
          cachedHelp &&
          !context.force &&
          Date.now() - cachedHelp.fetchedAt < CB_HELP_CACHE_TTL_MS &&
          cachedHelp.slugs.length > 0;
        const skipHelp = Boolean(context.quickOnly && !helpFresh);
        detectedModels = await discoverCodeBuddyModels(resolved, {
          skipCliHelp: skipHelp,
          forceHelp: Boolean(context.force && !context.quickOnly),
        });
        if (skipHelp) {
          loadingModels = true;
        }
        defaultModelHint = getCodeBuddyConfiguredModel();
      } else if (agent.kind === 't3') {
        defaultModelHint = agent.t3Provider
          ? resolveT3DefaultModel(agent.t3Provider) || t3Static?.models?.[0]?.value
          : getT3ConfiguredDefaultModel() ||
            resolveT3FallbackIfDisabled()?.model ||
            t3Static?.models?.[0]?.value;
      }

      return {
        agentId: agent.id,
        kind: agent.kind,
        available: true,
        cliPath: resolved,
        version: line.slice(0, 80),
        detectedModels,
        detectedProviders: t3Static?.providers,
        defaultModelHint,
        loadingModels,
        checkedAt,
      };
    }
    return {
      agentId: agent.id,
      kind: agent.kind,
      available: false,
      cliPath: resolved,
      error: (res.stderr || res.stdout || `退出码 ${res.code}`).slice(0, 140),
      detectedModels: fallbackModels,
      detectedProviders: t3Static?.providers,
      checkedAt,
    };
  } catch (err) {
    return {
      agentId: agent.id,
      kind: agent.kind,
      available: false,
      cliPath: resolved,
      error: (err as Error).message,
      detectedModels: fallbackModels,
      detectedProviders: t3Static?.providers,
      checkedAt,
    };
  }
}

export async function checkAllAgentsHealth(
  agents: AgentConfig[],
  options: {
    projectPaths?: string[];
    force?: boolean;
    onPartialUpdate?: (items: AgentHealthStatus[]) => void;
  } = {},
): Promise<AgentHealthStatus[]> {
  const projectPaths = options.projectPaths || [];
  const now = Date.now();

  if (!options.force) {
    const cached = agents.map((a) => {
      const entry = healthMemCache.get(buildAgentHealthCacheKey(a, projectPaths));
      if (entry && now - entry.fetchedAt < HEALTH_CACHE_TTL_MS && !entry.status.loadingModels) {
        return entry.status;
      }
      return null;
    });
    if (cached.every((item): item is AgentHealthStatus => Boolean(item))) {
      return cached;
    }
  } else {
    for (const a of agents) {
      healthMemCache.delete(buildAgentHealthCacheKey(a, projectPaths));
    }
    resetDiscoveryCaches();
    codeBuddyHelpCache.clear();
  }

  // 第一阶段：极速检查（~150-300ms 完成版本探测 + 本地/缓存模型读取），不让界面白等 6s+
  const fastResults = await Promise.all(
    agents.map((a) =>
      checkAgentHealth(a, {
        projectPaths,
        force: false,
        quickOnly: true,
      }),
    ),
  );

  for (let i = 0; i < agents.length; i++) {
    const item = fastResults[i];
    if (!item.loadingModels) {
      healthMemCache.set(buildAgentHealthCacheKey(agents[i], projectPaths), {
        fetchedAt: Date.now(),
        status: item,
      });
    }
  }

  const needsSlowRefresh = fastResults.some((r) => r.loadingModels);
  if (!needsSlowRefresh) {
    return fastResults;
  }

  if (options.onPartialUpdate) {
    options.onPartialUpdate(fastResults);
  }

  const finishSlowRefresh = async (): Promise<AgentHealthStatus[]> => {
    const pendingJobs: Promise<unknown>[] = Array.from(agyModelsInFlight.values());
    for (const p of t3ThreadsInFlight.values()) pendingJobs.push(p);
    for (const p of t3AdvertisedInFlight.values()) pendingJobs.push(p);
    if (pendingJobs.length > 0) {
      await Promise.allSettled(pendingJobs);
    }

    const updated = await Promise.all(
      agents.map(async (a, idx) => {
        const fastItem = fastResults[idx];
        if (!fastItem.loadingModels) return fastItem;
        const fresh = await checkAgentHealth(a, {
          projectPaths,
          force: false,
          quickOnly: false,
        });
        const finalItem: AgentHealthStatus = { ...fresh, loadingModels: false };
        healthMemCache.set(buildAgentHealthCacheKey(a, projectPaths), {
          fetchedAt: Date.now(),
          status: finalItem,
        });
        return finalItem;
      }),
    );

    options.onPartialUpdate?.(updated);
    return updated;
  };

  if (options.force) {
    return finishSlowRefresh();
  }

  // 非强刷模式下先立即秒回 Fast Pass（含本地磁盘缓存模型），后台悄悄补齐最新 CLI 模型后推送 UI
  void finishSlowRefresh();
  return fastResults;
}

