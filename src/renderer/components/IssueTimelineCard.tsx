import React, { useMemo, useState } from 'react';
import {
  ArrowDownUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitCommitHorizontal,
  GitMerge,
  History,
  PauseCircle,
  Play,
  RefreshCw,
  Rocket,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  UserPlus,
  XCircle,
} from 'lucide-react';
import {
  getTimelineEventCategory,
  summarizeIssueTimeline,
  type IssueTimelineCategory,
} from '../../shared/issueTimeline';
import type { IssueTimelineEvent, IssueTimelineEventKind } from '../../shared/types';
import { StatusPill } from './UiPrimitives';

function EventIcon({ kind, status }: { kind: IssueTimelineEventKind; status: IssueTimelineEvent['status'] }) {
  switch (kind) {
    case 'triaged':
      return <Sparkles size={13} />;
    case 'dispatched':
      return <Play size={12} />;
    case 'commit_push':
      return <GitCommitHorizontal size={14} />;
    case 'branch_integrated':
      return <GitMerge size={13} />;
    case 'deploy':
      return <Rocket size={13} />;
    case 'verified':
      return <ShieldCheck size={13} />;
    case 'reopened':
      return <RefreshCw size={13} />;
    case 'rollback':
      return <RotateCcw size={13} />;
    case 'approval_request':
      return <ShieldAlert size={13} />;
    case 'approval_decision':
      return status === 'success' ? <ShieldCheck size={13} /> : <XCircle size={13} />;
    case 'resolve':
      return <CheckCircle2 size={13} />;
    case 'assign':
      return <UserPlus size={13} />;
    case 'park':
      return <PauseCircle size={13} />;
    case 'task_finished':
      return status === 'success' ? (
        <CheckCircle2 size={13} />
      ) : status === 'error' ? (
        <XCircle size={13} />
      ) : (
        <PauseCircle size={13} />
      );
    default:
      return <History size={13} />;
  }
}

function formatEventTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatViaLabel(via?: string): string {
  if (via === 'mcp') return 'MCP';
  if (via === 'web-form') return 'Web 表单';
  if (via === 'agent') return 'Agent';
  if (via === 'auto') return '自动';
  if (via === 'manual') return '手动';
  return '';
}

const FILTER_TABS: ReadonlyArray<{ id: IssueTimelineCategory; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'code', label: '代码' },
  { id: 'release', label: '发布' },
  { id: 'handoff', label: '流转' },
  { id: 'approval', label: '审批' },
];

export function IssueTimelineCard({
  events,
  onOpenTask,
  defaultCollapsed = false,
  compact = false,
}: {
  events: IssueTimelineEvent[];
  onOpenTask?: (taskId: string) => void;
  defaultCollapsed?: boolean;
  compact?: boolean;
}) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [category, setCategory] = useState<IssueTimelineCategory>('all');
  const [newestFirst, setNewestFirst] = useState(false);

  const summary = useMemo(() => summarizeIssueTimeline(events), [events]);

  const displayedEvents = useMemo(() => {
    const filtered =
      category === 'all'
        ? events
        : events.filter((ev) => getTimelineEventCategory(ev.kind) === category);
    return newestFirst ? [...filtered].reverse() : filtered;
  }, [events, category, newestFirst]);

  return (
    <div className={`card issue-timeline-card ${compact ? 'is-compact' : ''}`}>
      <div
        className="issue-timeline-head"
        style={{ marginBottom: collapsed ? 0 : 10, cursor: 'pointer' }}
        onClick={() => setCollapsed((v) => !v)}
      >
        <div className="issue-timeline-title-row">
          {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          <History size={15} style={{ color: 'var(--accent-text)', flexShrink: 0 }} />
          <strong>处理过程</strong>
          <StatusPill tone={events.length > 0 ? 'accent' : 'neutral'}>{events.length}</StatusPill>
          {summary.commits > 0 && (
            <StatusPill tone="purple">提交 {summary.commits}</StatusPill>
          )}
          {summary.deploys > 0 && (
            <StatusPill tone="accent">发布 {summary.deploys}</StatusPill>
          )}
          {summary.rollbacks > 0 && (
            <StatusPill tone="warn">回滚 {summary.rollbacks}</StatusPill>
          )}
          {summary.resolved && <StatusPill tone="success">已修复</StatusPill>}
          {!summary.resolved && summary.assigned && (
            <StatusPill tone="purple">
              已指派{summary.lastAssignedTo ? ` · ${summary.lastAssignedTo}` : ''}
            </StatusPill>
          )}
        </div>

        {!collapsed && events.length >= 2 && (
          <div
            className="issue-timeline-controls"
            onClick={(e) => e.stopPropagation()}
          >
            {events.length >= 4 && (
              <div className="tabs issue-timeline-tabs">
                {FILTER_TABS.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`tab-btn ${category === t.id ? 'active' : ''}`}
                    onClick={() => setCategory(t.id)}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            )}
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              style={{ height: 24, padding: '0 6px', fontSize: 11.25 }}
              title={newestFirst ? '切换为按时间正序' : '切换为最新在前'}
              onClick={() => setNewestFirst((v) => !v)}
            >
              <ArrowDownUp size={11} />
              {newestFirst ? '最新在前' : '正序'}
            </button>
          </div>
        )}
      </div>

      {!collapsed && (
        displayedEvents.length === 0 ? (
          <div className="issue-timeline-empty">
            {events.length === 0
              ? '暂无处理记录。派发 AI、提交代码、发布测试版本、修复或指派后，每一步都会自动记录在这里。'
              : '当前分类下暂无记录'}
          </div>
        ) : (
          <div className="issue-timeline-list">
            {displayedEvents.map((ev, idx) => {
              const isLast = idx === displayedEvents.length - 1;
              const viaLabel = formatViaLabel(ev.meta?.via);
              return (
                <div key={ev.id} className="issue-timeline-item">
                  <div className="issue-timeline-rail">
                    <span className={`issue-timeline-node is-${ev.status}`}>
                      <EventIcon kind={ev.kind} status={ev.status} />
                    </span>
                    {!isLast && <span className="issue-timeline-line" />}
                  </div>

                  <div className="issue-timeline-body">
                    <div className="issue-timeline-item-head">
                      <div className="issue-timeline-item-title-group">
                        <span className="issue-timeline-item-title">{ev.title}</span>
                        {viaLabel && <span className="issue-timeline-via">{viaLabel}</span>}
                        {ev.actor && !viaLabel && (
                          <span className="issue-timeline-via">{ev.actor}</span>
                        )}
                      </div>
                      <div className="issue-timeline-item-right">
                        <span className="issue-timeline-time mono">
                          {formatEventTime(ev.createdAt)}
                        </span>
                        {onOpenTask && ev.taskId && (
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            style={{ height: 20, padding: '0 6px', fontSize: 11 }}
                            onClick={() => onOpenTask(ev.taskId!)}
                          >
                            线程
                          </button>
                        )}
                      </div>
                    </div>

                    {ev.summary && (
                      <div className="issue-timeline-summary">{ev.summary}</div>
                    )}

                    {/* Structured metadata pills (commit hash, branch, files, backup, resolve meta) */}
                    {(ev.meta?.commitHash ||
                      ev.meta?.branch ||
                      (ev.meta?.files && ev.meta.files.length > 0) ||
                      ev.meta?.backupName ||
                      ev.meta?.resolvedBuild ||
                      ev.meta?.consumed !== undefined) && (
                      <div className="issue-timeline-meta">
                        {ev.meta.commitHash && (
                          <span className="issue-timeline-chip mono">
                            #{ev.meta.commitHash.slice(0, 7)}
                          </span>
                        )}
                        {ev.meta.branch && (
                          <span className="issue-timeline-chip mono">{ev.meta.branch}</span>
                        )}
                        {ev.meta.pushed !== undefined && ev.kind === 'commit_push' && (
                          <span className={`issue-timeline-chip ${ev.meta.pushed ? 'is-ok' : ''}`}>
                            {ev.meta.pushed ? '已推送远端' : '仅本地提交'}
                          </span>
                        )}
                        {ev.meta.files && ev.meta.files.length > 0 && (
                          <span
                            className="issue-timeline-chip"
                            title={ev.meta.files.join('\n')}
                          >
                            {ev.meta.files.length} 个文件
                          </span>
                        )}
                        {ev.meta.backupName && (
                          <span className="issue-timeline-chip mono" title={ev.meta.backupName}>
                            备份 {ev.meta.backupName}
                          </span>
                        )}
                        {ev.meta.resolution && (
                          <span className="issue-timeline-chip">{ev.meta.resolution}</span>
                        )}
                        {ev.meta.resolvedBuild && (
                          <span className="issue-timeline-chip mono">
                            版本 {ev.meta.resolvedBuild}
                          </span>
                        )}
                        {ev.meta.consumed !== undefined && (
                          <span className="issue-timeline-chip">{ev.meta.consumed}h</span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )
      )}
    </div>
  );
}
