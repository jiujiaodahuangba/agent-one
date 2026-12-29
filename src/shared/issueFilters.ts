import type { DeliveryTask, IssueItem } from './types';

export type IssueStatusBucket = 'open' | 'resolved' | 'closed';

const CLOSED_STATUS_RE =
  /^(closed|done|completed|cancelled|canceled|rejected|wontfix|已关闭|已完成|已取消|已拒绝)$/i;
const RESOLVED_STATUS_RE = /^(resolved|fixed|verified|已解决|已修复|待验证)$/i;

export function classifyIssueStatus(status?: string): IssueStatusBucket {
  const s = (status || '').trim();
  if (!s) return 'open';
  if (CLOSED_STATUS_RE.test(s)) return 'closed';
  if (RESOLVED_STATUS_RE.test(s)) return 'resolved';
  return 'open';
}

export function isIssueOpen(issue: Pick<IssueItem, 'status'>): boolean {
  return classifyIssueStatus(issue.status) === 'open';
}

export function formatIssueStatusLabel(status: string): string {
  const s = (status || '').trim();
  const lower = s.toLowerCase();
  if (lower === 'active') return '未解决 (active)';
  if (lower === 'open' || lower === 'opened') return `未解决 (${s})`;
  if (lower === 'resolved') return '已解决 (resolved)';
  if (lower === 'closed') return '已关闭 (closed)';
  return s || '未知';
}

function priorityRank(priority: string): number {
  const p = (priority || '').trim().toLowerCase();
  if (/^p?0$|blocker|critical|urgent|紧急|致命/.test(p)) return 0;
  if (/^p?1$|high|高/.test(p)) return 1;
  if (/^p?2$|medium|中/.test(p)) return 2;
  if (/^p?3$|normal|普通/.test(p)) return 3;
  if (/^p?4$|low|低/.test(p)) return 4;
  return 50;
}

export function collectIssueStatusOptions(issues: IssueItem[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const bucketRank: Record<IssueStatusBucket, number> = { open: 0, resolved: 1, closed: 2 };
  for (const item of issues) {
    const s = (item.status || '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out.sort((a, b) => {
    const diff = bucketRank[classifyIssueStatus(a)] - bucketRank[classifyIssueStatus(b)];
    return diff !== 0 ? diff : a.localeCompare(b);
  });
}

export function collectPriorityOptions(issues: IssueItem[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of issues) {
    const p = (item.priority || '').trim();
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out.sort((a, b) => {
    const diff = priorityRank(a) - priorityRank(b);
    return diff !== 0 ? diff : a.localeCompare(b, undefined, { numeric: true });
  });
}

export interface IssueFilterParams {
  sourceFilter: string;
  hideClosed: boolean;
  issueStatus: string;
  priorityFilter: string;
  taskFilter: 'all' | 'pending' | 'running' | 'completed';
  query: string;
}

export function filterIssues(
  issues: IssueItem[],
  taskMap: Map<string, Pick<DeliveryTask, 'status'>>,
  params: IssueFilterParams,
): IssueItem[] {
  const q = params.query.trim().toLowerCase();
  return issues.filter((item) => {
    if (params.sourceFilter !== 'all' && item.sourceId !== params.sourceFilter) return false;
    if (params.issueStatus !== 'all') {
      if ((item.status || '').trim() !== params.issueStatus) return false;
    } else if (params.hideClosed && !isIssueOpen(item)) {
      return false;
    }
    if (params.priorityFilter !== 'all' && (item.priority || '').trim() !== params.priorityFilter) {
      return false;
    }
    if (params.taskFilter !== 'all') {
      const t = taskMap.get(item.key);
      if (params.taskFilter === 'pending' && t && t.status !== 'failed' && t.status !== 'stopped') {
        return false;
      }
      if (
        params.taskFilter === 'running' &&
        (!t || (t.status !== 'running' && t.status !== 'queued' && t.status !== 'waiting_approval'))
      ) {
        return false;
      }
      if (params.taskFilter === 'completed' && (!t || t.status !== 'completed')) {
        return false;
      }
    }
    if (!q) return true;
    return (
      item.externalId.toLowerCase().includes(q) ||
      item.title.toLowerCase().includes(q) ||
      item.assignee.toLowerCase().includes(q) ||
      item.projectName.toLowerCase().includes(q) ||
      item.sourceName.toLowerCase().includes(q) ||
      (item.moduleTitle || '').toLowerCase().includes(q) ||
      (item.labels || []).some((l) => l.toLowerCase().includes(q))
    );
  });
}
