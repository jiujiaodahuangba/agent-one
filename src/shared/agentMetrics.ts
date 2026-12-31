import { computeTaskDisplayDurationMs } from './formatters';
import type {
  AgentDeliveryMetrics,
  AgentiSnapshot,
  MemoryEntry,
} from './types';

function normPath(p?: string): string {
  return (p || '').trim().replace(/[\\/]+$/, '').toLowerCase();
}

/**
 * Selects only the scoped memories relevant to the current task
 * (global + matching source + matching serviceIds + matching repoPaths),
 * eliminating cross-project rule bleed and conserving prompt tokens.
 */
export function selectScopedMemoriesForTask(params: {
  entries?: MemoryEntry[];
  legacyGlobalMemory?: string;
  sourceId?: string;
  serviceIds?: string[];
  repoPaths?: string[];
  maxEntries?: number;
}): {
  globalLines: string[];
  scopedLines: Array<{ scopeLabel: string; rule: string }>;
} {
  const maxEntries = params.maxEntries ?? 25;
  const entries = (params.entries || []).filter((e) => e && e.enabled !== false && e.rule.trim());

  // Fallback to legacy flat string if structured memoryEntries hasn't been populated yet
  if (entries.length === 0) {
    const legacyLines = (params.legacyGlobalMemory || '')
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^[-*•]\s*/, ''))
      .filter(Boolean)
      .slice(0, maxEntries);
    return { globalLines: legacyLines, scopedLines: [] };
  }

  const serviceIdSet = new Set((params.serviceIds || []).filter(Boolean));
  const repoSet = new Set((params.repoPaths || []).map(normPath).filter(Boolean));

  const globalLines: string[] = [];
  const scopedLines: Array<{ scopeLabel: string; rule: string }> = [];

  for (const entry of entries) {
    if (entry.scope === 'global') {
      globalLines.push(entry.rule.trim());
    } else if (entry.scope === 'source' && params.sourceId && entry.scopeTargetId === params.sourceId) {
      scopedLines.push({
        scopeLabel: entry.scopeLabel || '来源规范',
        rule: entry.rule.trim(),
      });
    } else if (entry.scope === 'service' && entry.scopeTargetId && serviceIdSet.has(entry.scopeTargetId)) {
      scopedLines.push({
        scopeLabel: entry.scopeLabel || '服务约定',
        rule: entry.rule.trim(),
      });
    } else if (entry.scope === 'repo' && entry.scopeTargetId && repoSet.has(normPath(entry.scopeTargetId))) {
      scopedLines.push({
        scopeLabel: entry.scopeLabel || '仓库约定',
        rule: entry.rule.trim(),
      });
    }
  }

  // Prioritize scoped memories first when capping
  const keptScoped = scopedLines.slice(0, Math.min(scopedLines.length, 15));
  const remaining = Math.max(0, maxEntries - keptScoped.length);
  return {
    globalLines: globalLines.slice(0, remaining),
    scopedLines: keptScoped,
  };
}

/**
 * Pure local telemetry derivation for AgentHomeView delivery metrics bar.
 */
export function computeAgentDeliveryMetrics(
  snapshot: Pick<AgentiSnapshot, 'tasks' | 'approvals' | 'recentDeployments' | 'issueEvents'>,
): AgentDeliveryMetrics {
  const tasks = snapshot.tasks || [];
  const completedTasks = tasks.filter((t) => t.status === 'completed').length;
  const failedTasks = tasks.filter((t) => t.status === 'failed').length;
  const waitingApprovalTasks = tasks.filter((t) => t.status === 'waiting_approval').length;

  const durations = tasks
    .map((t) => computeTaskDisplayDurationMs(t))
    .filter((ms) => ms > 0);
  const avgDurationMs =
    durations.length > 0
      ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
      : null;

  let autoDispatchedIssues = 0;
  let resolvedIssues = 0;
  let reopenedIssues = 0;

  for (const events of Object.values(snapshot.issueEvents || {})) {
    if (!Array.isArray(events)) continue;
    if (events.some((e) => e.kind === 'triaged' || (e.kind === 'dispatched' && e.meta?.via === 'auto'))) {
      autoDispatchedIssues += 1;
    }
    const wasResolved = events.some((e) => e.kind === 'resolve' && e.status === 'success');
    const wasReopened = events.some((e) => e.kind === 'reopened');
    if (wasResolved) resolvedIssues += 1;
    if (wasReopened) reopenedIssues += 1;
  }

  const firstPassRate =
    resolvedIssues > 0
      ? Math.max(0, Math.round(((resolvedIssues - reopenedIssues) / resolvedIssues) * 100))
      : null;

  const deploys = (snapshot.recentDeployments || []).filter((d) => d.action === 'deploy');
  const finishedDeploys = deploys.filter((d) => d.status === 'success' || d.status === 'failed');
  const succeededDeploys = finishedDeploys.filter((d) => d.status === 'success').length;
  const deploySuccessRate =
    finishedDeploys.length > 0
      ? Math.round((succeededDeploys / finishedDeploys.length) * 100)
      : null;

  return {
    totalTasks: tasks.length,
    completedTasks,
    failedTasks,
    waitingApprovalTasks,
    autoDispatchedIssues,
    resolvedIssues,
    reopenedIssues,
    firstPassRate,
    avgDurationMs,
    approvalInterceptions: (snapshot.approvals || []).length,
    totalDeploys: deploys.length,
    deploySuccessRate,
  };
}
