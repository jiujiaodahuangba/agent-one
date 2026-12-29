import type { AgentConfig, AutonomyLevel, DispatchMode, ServiceStack, TaskPhase } from './types';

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
