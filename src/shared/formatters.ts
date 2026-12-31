import type {
  AgentConfig,
  AutonomyLevel,
  DeliveryTask,
  DispatchMode,
  ServiceStack,
  TaskMessage,
  TaskPhase,
} from './types';

export function formatDuration(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return '<1s';
  const totalSec = Math.floor(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

/**
 * Computes active AI execution time by summing each (user -> last assistant) turn interval,
 * excluding idle gaps while waiting for the user or approvals between turns.
 */
export function computeActiveMessagesDurationMs(messages?: TaskMessage[]): number {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  let total = 0;
  let turnStartMs: number | null = null;
  let turnEndMs: number | null = null;

  for (const m of messages) {
    if (m.role === 'system') continue;
    const ts = Date.parse(m.createdAt || '');
    if (!Number.isFinite(ts)) continue;

    if (m.role === 'user') {
      if (turnStartMs !== null && turnEndMs !== null && turnEndMs >= turnStartMs) {
        total += turnEndMs - turnStartMs;
      }
      turnStartMs = ts;
      turnEndMs = null;
    } else if (m.role === 'assistant' && turnStartMs !== null && ts >= turnStartMs) {
      turnEndMs = ts;
    }
  }
  if (turnStartMs !== null && turnEndMs !== null && turnEndMs >= turnStartMs) {
    total += turnEndMs - turnStartMs;
  }
  return total;
}

/**
 * Computes the duration of the turn that produced the assistant message at `assistantIdx`.
 */
export function computeTurnDurationMs(
  messages: TaskMessage[] | undefined,
  assistantIdx: number,
): number | undefined {
  if (!Array.isArray(messages)) return undefined;
  const target = messages[assistantIdx];
  if (!target || target.role !== 'assistant') return undefined;
  const endTs = Date.parse(target.createdAt || '');
  if (!Number.isFinite(endTs)) return undefined;
  for (let i = assistantIdx - 1; i >= 0; i -= 1) {
    if (messages[i].role !== 'user') continue;
    const startTs = Date.parse(messages[i].createdAt || '');
    if (Number.isFinite(startTs) && endTs >= startTs) {
      return endTs - startTs;
    }
    return undefined;
  }
  return undefined;
}

/**
 * Computes the duration of the latest completed (user -> assistant) turn pair.
 */
export function computeLatestTurnDurationMs(messages?: TaskMessage[]): number {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'assistant') {
      return computeTurnDurationMs(messages, i) || 0;
    }
  }
  return 0;
}

/**
 * Accurate task duration for badges and telemetry:
 * Async T3 Code threads previously recorded only the 1-2s `t3 thread start/send` CLI enqueue call,
 * so prefer actual message turn intervals for T3 tasks (and fallback cleanly for CLI agents).
 */
export function computeTaskDisplayDurationMs(
  task: Pick<DeliveryTask, 'agentKind' | 'messages' | 'totalDurationMs' | 'lastDurationMs'>,
): number {
  const fromMessages = computeActiveMessagesDurationMs(task.messages);
  const stored = task.totalDurationMs || task.lastDurationMs || 0;
  if (task.agentKind === 't3') {
    return fromMessages > 0 ? fromMessages : stored;
  }
  return stored > 0 ? stored : fromMessages;
}

export function formatModeShortLabel(mode: DispatchMode): string {
  if (mode === 'worktree-fix') return 'Worktree 修复';
  if (mode === 'current-branch-fix') return '当前分支修复';
  return '仅分析';
}

export function formatEffortShortLabel(effort?: AgentConfig['reasoningEffort']): string {
  if (effort === 'low') return 'Low';
  if (effort === 'medium') return 'Medium';
  if (effort === 'high') return 'High';
  if (effort === 'xhigh') return 'XHigh';
  return '';
}

export function formatAutonomyLabel(level: AutonomyLevel): string {
  switch (level) {
    case 'analyze-only':
      return '只读研判';
    case 'approve-before-push':
      return '修完待审';
    case 'approve-before-release':
      return '发版前确认';
    case 'full-auto':
      return '全自动闭环';
  }
}

export function formatStackLabel(stack: ServiceStack): string {
  switch (stack) {
    case 'maven':
      return 'Java / Maven';
    case 'frontend':
      return '前端 Vue / React';
    case 'node':
      return 'Node.js 服务';
    case 'custom':
      return '自定义服务';
  }
}

export function formatPhaseLabel(phase: TaskPhase): string {
  switch (phase) {
    case 'queued':
      return '排队中';
    case 'investigating':
      return '排查修复中';
    case 'waiting_approval':
      return '待人工审批';
    case 'deploying':
      return '构建发版中';
    case 'verifying':
      return '健康校验中';
    case 'closing':
      return '缺陷流转中';
    case 'completed':
      return '已闭环';
    case 'failed':
      return '执行失败';
    case 'stopped':
      return '已中止';
  }
}
