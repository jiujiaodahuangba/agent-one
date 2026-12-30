import type {
  AgentiSnapshot,
  IssueTimelineEvent,
  IssueTimelineEventKind,
} from './types';

export interface IssueTimelineSummary {
  total: number;
  commits: number;
  pushes: number;
  deploys: number;
  rollbacks: number;
  approvals: number;
  resolved: boolean;
  assigned: boolean;
  dispatches: number;
  lastAssignedTo?: string;
}

export type IssueTimelineCategory = 'all' | 'code' | 'release' | 'handoff' | 'approval';

export function getTimelineEventCategory(kind: IssueTimelineEventKind): Exclude<IssueTimelineCategory, 'all'> | 'other' {
  switch (kind) {
    case 'commit_push':
    case 'branch_integrated':
      return 'code';
    case 'deploy':
    case 'verified':
    case 'rollback':
      return 'release';
    case 'resolve':
    case 'assign':
    case 'reopened':
    case 'park':
      return 'handoff';
    case 'approval_request':
    case 'approval_decision':
      return 'approval';
    default:
      return 'other';
  }
}

/**
 * Merges persisted per-issue events with reconstructed milestones from historical
 * tasks, approvals, and deployments so older bugs still display a complete timeline.
 */
export function buildMergedIssueTimeline(
  issueKey: string,
  snapshot: Pick<AgentiSnapshot, 'issueEvents' | 'tasks' | 'approvals' | 'recentDeployments'>,
): IssueTimelineEvent[] {
  if (!issueKey || issueKey.startsWith('chat:')) return [];

  const persisted = (snapshot.issueEvents?.[issueKey] || []).slice();
  const events: IssueTimelineEvent[] = [...persisted];

  const relatedTasks = snapshot.tasks.filter((t) => t.issueKey === issueKey);
  const relatedTaskIds = new Set(relatedTasks.map((t) => t.id));

  const hasSimilarEvent = (kind: IssueTimelineEventKind, taskId?: string, serviceName?: string) =>
    persisted.some((ev) => {
      if (ev.kind !== kind) return false;
      if (taskId && ev.taskId && ev.taskId !== taskId) return false;
      if (serviceName && ev.meta?.serviceName && ev.meta.serviceName !== serviceName) return false;
      return true;
    });

  for (const task of relatedTasks) {
    if (!hasSimilarEvent('dispatched', task.id)) {
      events.push({
        id: `legacy-dispatch-${task.id}`,
        issueKey,
        kind: 'dispatched',
        status: 'info',
        title: `派发给 ${task.agentName}`,
        summary: task.ruleName ? `命中规则「${task.ruleName}」` : undefined,
        taskId: task.id,
        actor: task.agentName,
        createdAt: task.createdAt,
        meta: {
          agentName: task.agentName,
          mode: task.mode,
          autonomyLevel: task.autonomyLevel,
          branch: task.branchName,
        },
      });
    }

    for (const dep of task.deployments || []) {
      const kind: IssueTimelineEventKind = dep.action === 'rollback' ? 'rollback' : 'deploy';
      if (!hasSimilarEvent(kind, task.id, dep.serviceName)) {
        events.push({
          id: `legacy-dep-${dep.id}`,
          issueKey,
          kind,
          status:
            dep.status === 'success'
              ? 'success'
              : dep.status === 'failed'
                ? 'error'
                : 'info',
          title: `${dep.action === 'rollback' ? '回滚' : '发布测试版本'}：${dep.serviceName}`,
          summary: dep.summary || `状态：${dep.status}`,
          taskId: task.id,
          createdAt: dep.finishedAt || dep.startedAt,
          meta: {
            serviceName: dep.serviceName,
            backupName: dep.backupName,
          },
        });
      }
    }

    if (
      (task.status === 'completed' || task.status === 'failed' || task.status === 'stopped') &&
      !hasSimilarEvent('task_finished', task.id)
    ) {
      events.push({
        id: `legacy-finish-${task.id}`,
        issueKey,
        kind: 'task_finished',
        status:
          task.status === 'completed'
            ? 'success'
            : task.status === 'failed'
              ? 'error'
              : 'warn',
        title:
          task.status === 'completed'
            ? 'AI 任务完成'
            : task.status === 'failed'
              ? 'AI 任务失败'
              : 'AI 任务已停止',
        summary: task.error || task.summary,
        taskId: task.id,
        actor: task.agentName,
        createdAt: task.updatedAt,
      });
    }
  }

  for (const apr of snapshot.approvals) {
    if (!relatedTaskIds.has(apr.taskId)) continue;
    if (!hasSimilarEvent('approval_request', apr.taskId)) {
      events.push({
        id: `legacy-apr-req-${apr.id}`,
        issueKey,
        kind: 'approval_request',
        status: 'warn',
        title: apr.title,
        summary: apr.reason,
        taskId: apr.taskId,
        createdAt: apr.createdAt,
      });
    }
    if ((apr.status === 'approved' || apr.status === 'rejected') && !hasSimilarEvent('approval_decision', apr.taskId)) {
      events.push({
        id: `legacy-apr-dec-${apr.id}`,
        issueKey,
        kind: 'approval_decision',
        status: apr.status === 'approved' ? 'success' : 'warn',
        title: apr.status === 'approved' ? `已批准：${apr.title}` : `已拒绝：${apr.title}`,
        summary: apr.userNote,
        taskId: apr.taskId,
        createdAt: apr.decidedAt || apr.createdAt,
      });
    }
  }

  // Also include recentDeployments linked to relatedTaskIds not already inside task.deployments
  for (const dep of snapshot.recentDeployments || []) {
    if (!dep.taskId || !relatedTaskIds.has(dep.taskId)) continue;
    const alreadyInList = events.some((ev) => ev.id === `legacy-dep-${dep.id}`);
    const kind: IssueTimelineEventKind = dep.action === 'rollback' ? 'rollback' : 'deploy';
    if (!alreadyInList && !hasSimilarEvent(kind, dep.taskId, dep.serviceName)) {
      events.push({
        id: `legacy-dep-${dep.id}`,
        issueKey,
        kind,
        status:
          dep.status === 'success'
            ? 'success'
            : dep.status === 'failed'
              ? 'error'
              : 'info',
        title: `${dep.action === 'rollback' ? '回滚' : '发布测试版本'}：${dep.serviceName}`,
        summary: dep.summary || `状态：${dep.status}`,
        taskId: dep.taskId,
        createdAt: dep.finishedAt || dep.startedAt,
        meta: {
          serviceName: dep.serviceName,
          backupName: dep.backupName,
        },
      });
    }
  }

  return events.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

export function summarizeIssueTimeline(events: IssueTimelineEvent[]): IssueTimelineSummary {
  let commits = 0;
  let pushes = 0;
  let deploys = 0;
  let rollbacks = 0;
  let approvals = 0;
  let resolved = false;
  let assigned = false;
  let dispatches = 0;
  let lastAssignedTo: string | undefined;

  for (const ev of events) {
    if (ev.kind === 'commit_push' && ev.status !== 'error') {
      commits += 1;
      if (ev.meta?.pushed) pushes += 1;
    } else if (ev.kind === 'deploy') {
      deploys += 1;
    } else if (ev.kind === 'rollback') {
      rollbacks += 1;
    } else if (ev.kind === 'approval_request') {
      approvals += 1;
    } else if (ev.kind === 'resolve' && ev.status === 'success') {
      resolved = true;
      if (ev.meta?.assignedTo) lastAssignedTo = ev.meta.assignedTo;
    } else if (ev.kind === 'assign' && ev.status === 'success') {
      assigned = true;
      if (ev.meta?.assignedTo) lastAssignedTo = ev.meta.assignedTo;
    } else if (ev.kind === 'dispatched') {
      dispatches += 1;
    }
  }

  return {
    total: events.length,
    commits,
    pushes,
    deploys,
    rollbacks,
    approvals,
    resolved,
    assigned,
    dispatches,
    lastAssignedTo,
  };
}
