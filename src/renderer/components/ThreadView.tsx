import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  FileDiff,
  FolderOpen,
  GitFork,
  Play,
  RefreshCw,
  Rocket,
  RotateCcw,
  ShieldAlert,
  Square,
  Terminal,
  Trash2,
  UserPlus,
  XCircle,
} from 'lucide-react';
import {
  formatOptionShortBadge,
  formatSelectedOptionNote,
  resolveApprovalOptions,
} from '../../shared/approvalOptions';
import { parseUnifiedDiffLines } from '../../shared/codeHighlight';
import { buildMergedIssueTimeline } from '../../shared/issueTimeline';
import {
  formatAutonomyLabel,
  formatDuration,
  formatEffortShortLabel,
  formatModeShortLabel,
  formatPhaseLabel,
} from '../../shared/formatters';
import type {
  AgentConfig,
  AgentHealthStatus,
  AgentiSnapshot,
  ApprovalRecord,
  DeliveryTask,
  DeployLogEntry,
  DispatchMode,
  GitDiffSummaryResult,
  IssueHandoffAction,
  TaskWorkStep,
} from '../../shared/types';
import { ComposerControlBar } from './ComposerControlBar';
import { IssueHandoffModal } from './IssueHandoffModal';
import { IssueTimelineCard } from './IssueTimelineCard';
import { MarkdownView } from './MarkdownView';
import {
  ApprovalOptionsSelector,
  ConfirmDialog,
  DeployStepper,
  NoticeBanner,
  StatusPill,
} from './UiPrimitives';

function StepTimeline({ steps }: { steps: TaskWorkStep[] }) {
  const [open, setOpen] = useState(false);
  if (!steps || steps.length === 0) return null;
  return (
    <div style={{ marginBottom: 8 }}>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        style={{ paddingLeft: 4 }}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        执行步骤 ({steps.length})
      </button>
      {open && (
        <div
          style={{
            marginTop: 4,
            padding: '8px 10px',
            borderRadius: 7,
            background: 'var(--bg-surface-2)',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            fontSize: 12,
          }}
        >
          {steps.map((s) => (
            <div key={s.id} style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
              <span
                style={{
                  color:
                    s.status === 'error'
                      ? 'var(--danger)'
                      : s.status === 'done'
                        ? 'var(--success)'
                        : 'var(--accent-text)',
                }}
              >
                {s.status === 'error' ? '✕' : s.status === 'done' ? '✓' : '⋯'}
              </span>
              <span className="mono" style={{ fontWeight: 550 }}>
                {s.title}
              </span>
              {s.detail && <span style={{ color: 'var(--text-muted)' }}>{s.detail}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function ThreadView({
  snapshot,
  task,
  agentHealthMap,
  onRefreshHealth,
  onDeleted,
}: {
  snapshot: AgentiSnapshot;
  task: DeliveryTask;
  agentHealthMap: Record<string, AgentHealthStatus>;
  onRefreshHealth?: (force?: boolean, targetAgents?: AgentConfig[]) => Promise<void>;
  onDeleted: () => void;
}) {
  const { config, approvals, issues, workflowPrefs } = snapshot;
  const [inputText, setInputText] = useState('');
  const [composerAgentId, setComposerAgentId] = useState(task.agentId);
  const [composerT3Provider, setComposerT3Provider] = useState(task.t3Provider || '');
  const [composerModel, setComposerModel] = useState(task.model || '');
  const [composerEffort, setComposerEffort] = useState<AgentConfig['reasoningEffort']>(
    task.reasoningEffort || '',
  );
  const [composerMode, setComposerMode] = useState<DispatchMode>(task.mode);
  const [approvalNotes, setApprovalNotes] = useState<Record<string, string>>({});
  const [selectedApprovalOptions, setSelectedApprovalOptions] = useState<Record<string, string>>({});
  const [decidingId, setDecidingId] = useState('');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'info' | 'success' | 'warn' | 'error'; text: string } | null>(null);
  const [handoffAction, setHandoffAction] = useState<IssueHandoffAction | null>(null);
  const [showRawLog, setShowRawLog] = useState(false);
  const [impactCollapsed, setImpactCollapsed] = useState(false);
  const [diffCollapsed, setDiffCollapsed] = useState(false);
  const [expandedInitialPrompt, setExpandedInitialPrompt] = useState(false);
  const [copiedMsgIdx, setCopiedMsgIdx] = useState<number | null>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [pendingRollbackDep, setPendingRollbackDep] = useState<{ serviceId: string; serviceName: string } | null>(null);
  const [liveElapsedMs, setLiveElapsedMs] = useState(0);

  // Live deploy logs bound to this task
  const [taskDeployLogs, setTaskDeployLogs] = useState<Record<string, DeployLogEntry[]>>({});

  // Git Diff panel
  const [diffSummary, setDiffSummary] = useState<GitDiffSummaryResult | null>(null);
  const [expandedFile, setExpandedFile] = useState<string | null>(null);
  const [fileDiffText, setFileDiffText] = useState<string>('');
  const [loadingDiff, setLoadingDiff] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const taskAgent = config.agents.find((a) => a.id === task.agentId);
    setComposerAgentId(task.agentId);
    setComposerT3Provider(task.t3Provider || taskAgent?.t3Provider || '');
    setComposerModel(task.model || '');
    setComposerEffort(task.reasoningEffort || '');
    setComposerMode(task.mode);
    setExpandedFile(null);
    setFileDiffText('');
    setExpandedInitialPrompt(false);
    // Immediately sync T3 Code state when opening a T3 thread
    if (task.agentKind === 't3' && task.sessionId) {
      void window.agenti.refreshTask(task.id);
    }
  }, [task.id]);

  // Keep composer provider/model aligned if updated remotely inside T3 Code
  useEffect(() => {
    if (task.agentKind !== 't3') return;
    if (task.t3Provider) setComposerT3Provider(task.t3Provider);
    if (task.model) setComposerModel(task.model);
  }, [task.id, task.agentKind, task.t3Provider, task.model]);

  useEffect(() => {
    return window.agenti.onDeployLog((payload) => {
      if (payload.taskId === task.id) {
        setTaskDeployLogs((prev) => ({
          ...prev,
          [payload.deploymentId]: [...(prev[payload.deploymentId] || []).slice(-160), payload.entry],
        }));
      }
    });
  }, [task.id]);

  const loadDiff = async () => {
    const dir = task.workDir || task.repoPath;
    if (!dir) return;
    setLoadingDiff(true);
    try {
      const res = await window.agenti.getRepoDiffSummary(
        dir,
        task.baseBranch,
        task.baselineDirtyFiles,
      );
      setDiffSummary(res);
    } finally {
      setLoadingDiff(false);
    }
  };

  useEffect(() => {
    void loadDiff();
  }, [task.id, task.workDir, task.status, task.messages.length]);

  const taskApprovals = useMemo(
    () => approvals.filter((a) => a.taskId === task.id),
    [approvals, task.id],
  );
  const issueTimeline = useMemo(
    () =>
      task.issueKey && !task.issueKey.startsWith('chat:')
        ? buildMergedIssueTimeline(task.issueKey, snapshot)
        : [],
    [task.issueKey, snapshot.issueEvents, snapshot.tasks, snapshot.approvals, snapshot.recentDeployments],
  );

  const pendingApprovals = useMemo(
    () => taskApprovals.filter((a) => a.status === 'pending'),
    [taskApprovals],
  );

  const boundIssue = useMemo(
    () => issues.find((i) => i.key === task.issueKey),
    [issues, task.issueKey],
  );

  const selectedComposerAgent = useMemo(
    () => config.agents.find((a) => a.id === composerAgentId) || null,
    [config.agents, composerAgentId],
  );
  const selectedAgentHealth = agentHealthMap[composerAgentId];

  const handleSend = async (startFresh = false) => {
    const msg = inputText.trim();
    if (!msg && !startFresh) return;
    setSending(true);
    setNotice(null);
    try {
      const res = await window.agenti.continueTaskWithAgent({
        taskId: task.id,
        agentId: composerAgentId,
        t3Provider: selectedComposerAgent?.kind === 't3' ? composerT3Provider : undefined,
        mode: composerMode,
        model: composerModel || undefined,
        reasoningEffort: composerEffort || undefined,
        message: msg || undefined,
        startFresh,
      });
      if (!res.ok) {
        setNotice({ tone: 'error', text: res.error || '发送失败' });
      } else {
        setInputText('');
      }
    } finally {
      setSending(false);
    }
  };

  const handleApprovalDecision = async (apr: ApprovalRecord, approve: boolean) => {
    setDecidingId(apr.id);
    setNotice(null);
    try {
      const options = resolveApprovalOptions(apr, task.messages);
      const selectedOption =
        options.find((o) => o.id === selectedApprovalOptions[apr.id]) ||
        options.find((o) => o.recommended) ||
        options[0];
      const rawNote = approvalNotes[apr.id]?.trim() || undefined;
      const note =
        approve && selectedOption
          ? formatSelectedOptionNote(selectedOption, rawNote)
          : rawNote;
      const res = approve
        ? await window.agenti.approveRequest({ approvalId: apr.id, userNote: note })
        : await window.agenti.rejectRequest({ approvalId: apr.id, userNote: rawNote });
      if (!res.ok) {
        setNotice({ tone: 'error', text: res.error || '处理审批失败' });
      } else {
        setNotice({
          tone: approve ? 'success' : 'warn',
          text: approve
            ? `已批准「${apr.title}」${selectedOption ? `（${formatOptionShortBadge(selectedOption)}）` : ''}，正在自动恢复 ${task.agentName} 继续执行。`
            : `已拒绝「${apr.title}」，已通知 ${task.agentName} 调整处理。`,
        });
      }
    } finally {
      setDecidingId('');
    }
  };

  const handleToggleFileDiff = async (filePath: string) => {
    if (expandedFile === filePath) {
      setExpandedFile(null);
      return;
    }
    setExpandedFile(filePath);
    setFileDiffText('加载中...');
    const res = await window.agenti.getRepoFileDiff({
      workDir: task.workDir || task.repoPath,
      filePath,
      scope: diffSummary?.scope === 'branch-commits' ? 'branch-commits' : 'working-tree',
      baseRef: diffSummary?.baseRef,
    });
    setFileDiffText(res.ok ? res.diffText : res.error || '无法加载 Diff');
  };

  const isRunning = task.status === 'running' || task.status === 'queued';

  useEffect(() => {
    if (!isRunning || !task.runStartedAt) {
      setLiveElapsedMs(0);
      return;
    }
    const startTs = Date.parse(task.runStartedAt);
    if (Number.isNaN(startTs)) return;
    const update = () => setLiveElapsedMs(Math.max(0, Date.now() - startTs));
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [isRunning, task.runStartedAt]);

  return (
    <div className="thread-layout">
      {/* Header */}
      <div className="view-header">
        <div className="view-header-title">
          <span className={`thread-dot ${task.status}`} style={{ marginTop: 0 }} />
          <h1 title={task.issueTitle}>
            {task.issueKey.startsWith('chat:') ? task.issueTitle : `#${task.externalId} ${task.issueTitle}`}
          </h1>
          <StatusPill
            tone={
              task.phase === 'waiting_approval'
                ? 'warn'
                : task.status === 'completed'
                  ? 'success'
                  : task.status === 'failed'
                    ? 'danger'
                    : 'accent'
            }
          >
            {formatPhaseLabel(task.phase)}
          </StatusPill>
        </div>

        <div className="view-header-actions">
          {boundIssue && (
            <>
              <button type="button" className="btn btn-sm" onClick={() => setHandoffAction('resolve')}>
                <CheckCircle2 size={13} /> 修复
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setHandoffAction('assign')}>
                <UserPlus size={13} /> 指派
              </button>
            </>
          )}
          {task.agentKind === 't3' && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void window.agenti.refreshTask(task.id)}
              title="同步 T3 线程状态"
            >
              <RefreshCw size={13} />
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void window.agenti.openPath(task.workDir || task.repoPath)}
            title="打开本地工作目录"
          >
            <FolderOpen size={13} />
          </button>
          {(task.agentKind === 't3' || task.agentKind === 'codex') && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void window.agenti.openInAgent(task.id)}
              title={`打开 ${task.agentName}`}
            >
              <ExternalLink size={13} />
            </button>
          )}
          {isRunning ? (
            <button
              type="button"
              className="btn btn-sm btn-danger"
              onClick={async () => {
                const res = await window.agenti.stopTask(task.id);
                if (res.warning) {
                  setNotice({ tone: 'warn', text: res.warning });
                } else if (!res.ok && res.error) {
                  setNotice({ tone: 'error', text: res.error });
                }
              }}
            >
              <Square size={12} /> 停止
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={async () => {
                await window.agenti.deleteTask(task.id);
                onDeleted();
              }}
              title="删除该线程记录"
            >
              <Trash2 size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Meta strip */}
      <div className="thread-meta-bar">
        <StatusPill tone="accent">
          {task.agentName}
          {task.agentKind === 't3' && task.t3Provider ? ` · ${task.t3Provider}` : ''}
        </StatusPill>
        {task.model && (
          <StatusPill>
            {task.model}
            {task.reasoningEffort ? ` · ${formatEffortShortLabel(task.reasoningEffort)}` : ''}
          </StatusPill>
        )}
        <StatusPill tone={task.autonomyLevel === 'full-auto' ? 'success' : 'purple'}>
          {formatAutonomyLabel(task.autonomyLevel)}
        </StatusPill>
        <StatusPill>{formatModeShortLabel(task.mode)}</StatusPill>
        {isRunning && liveElapsedMs > 0 ? (
          <StatusPill tone="accent">
            <Clock size={11} /> 运行中 {formatDuration(liveElapsedMs)}
          </StatusPill>
        ) : task.totalDurationMs ? (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <Clock size={12} /> {formatDuration(task.totalDurationMs)}
          </span>
        ) : null}
        <span className="mono" style={{ marginLeft: 'auto', fontSize: 11.5, color: 'var(--text-muted)' }}>
          {task.sourceName} · {task.branchName || task.baseBranch || '当前分支'}
        </span>
      </div>

      {/* Scrollable Thread Canvas */}
      <div
        ref={scrollContainerRef}
        className="thread-messages"
        onScroll={(e) => {
          const el = e.currentTarget;
          const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
          setShowScrollBottom(distFromBottom > 180);
        }}
      >
        <div className="thread-messages-inner">
        {notice && (
          <NoticeBanner tone={notice.tone} text={notice.text} onDismiss={() => setNotice(null)} />
        )}

        {/* 0. Cross-thread Bug Lifecycle History (collapsible summary card) */}
        {issueTimeline.length > 0 && (
          <IssueTimelineCard
            events={issueTimeline}
            defaultCollapsed
            compact
          />
        )}

        {/* 1. Structured Pending Approval Cards */}
        {pendingApprovals.map((apr) => {
          const options = resolveApprovalOptions(apr, task.messages);
          const selectedOption =
            options.find((o) => o.id === selectedApprovalOptions[apr.id]) ||
            options.find((o) => o.recommended) ||
            options[0];
          const hasPreviewDetails = Boolean(
            apr.preview.proposedAction ||
              (apr.preview.services && apr.preview.services.length > 0) ||
              (apr.preview.files && apr.preview.files.length > 0) ||
              apr.preview.proposedAssignee ||
              apr.preview.proposedComment,
          );
          return (
          <div key={apr.id} className="delivery-card approval-card">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <ShieldAlert size={18} style={{ color: 'var(--warn)' }} />
                <div>
                  <div style={{ fontWeight: 700, fontSize: 14 }}>待人工审批：{apr.title}</div>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{apr.reason}</div>
                </div>
              </div>
              <StatusPill tone="warn">{apr.kind}</StatusPill>
            </div>

            {apr.preview.riskSignals && apr.preview.riskSignals.length > 0 && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
                {apr.preview.riskSignals.map((sig) => (
                  <StatusPill key={sig} tone="danger">
                    <AlertTriangle size={11} /> {sig}
                  </StatusPill>
                ))}
              </div>
            )}

            {options.length > 0 && (
              <ApprovalOptionsSelector
                options={options}
                selectedId={selectedOption?.id || ''}
                onSelect={(optionId) =>
                  setSelectedApprovalOptions((prev) => ({ ...prev, [apr.id]: optionId }))
                }
              />
            )}

            {hasPreviewDetails && (
            <div
              style={{
                marginTop: 10,
                padding: '9px 12px',
                borderRadius: 8,
                background: 'var(--bg-surface-2)',
                fontSize: 12.5,
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
              }}
            >
              {apr.preview.proposedAction && (
                <div>
                  <strong>拟执行操作：</strong>
                  <span className="mono">{apr.preview.proposedAction}</span>
                </div>
              )}
              {apr.preview.services && apr.preview.services.length > 0 && (
                <div>
                  <strong>涉及服务：</strong>
                  {apr.preview.services.join(' → ')}
                </div>
              )}
              {apr.preview.files && apr.preview.files.length > 0 && (
                <div>
                  <strong>涉及文件：</strong>
                  <span className="mono">{apr.preview.files.join(', ')}</span>
                </div>
              )}
              {apr.preview.proposedAssignee && (
                <div>
                  <strong>拟指派人：</strong>
                  {apr.preview.proposedAssignee}
                </div>
              )}
              {apr.preview.proposedComment && (
                <div>
                  <strong>拟写入备注：</strong>
                  <pre style={{ margin: '4px 0 0', whiteSpace: 'pre-wrap', fontFamily: 'inherit' }}>
                    {apr.preview.proposedComment}
                  </pre>
                </div>
              )}
            </div>
            )}

            <div style={{ display: 'flex', gap: 8, marginTop: 12, alignItems: 'center' }}>
              <input
                className="input input-sm"
                placeholder="可选：补充指示给 AI（例如：仅发后端、或改转派给前端）..."
                value={approvalNotes[apr.id] || ''}
                onChange={(e) =>
                  setApprovalNotes((prev) => ({ ...prev, [apr.id]: e.target.value }))
                }
              />
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={decidingId === apr.id}
                onClick={() => void handleApprovalDecision(apr, false)}
              >
                <XCircle size={13} /> 拒绝
              </button>
              <button
                type="button"
                className="btn btn-sm btn-success"
                disabled={decidingId === apr.id}
                onClick={() => void handleApprovalDecision(apr, true)}
              >
                <Check size={13} />{' '}
                {selectedOption
                  ? `确认 ${formatOptionShortBadge(selectedOption)} 并继续`
                  : '批准并自动继续'}
              </button>
            </div>
          </div>
          );
        })}

        {/* 2. Impact & Release Plan Card */}
        {task.impact && (
          <div className="delivery-card">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: impactCollapsed ? 0 : 8,
                cursor: 'pointer',
              }}
              onClick={() => setImpactCollapsed((v) => !v)}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 650 }}>
                {impactCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                <GitFork size={15} style={{ color: 'var(--accent-text)' }} />
                影响范围与拓扑发布计划
              </div>
              <StatusPill tone={task.impact.riskSignals.length > 0 ? 'warn' : 'success'}>
                {task.impact.impactedServices.length} 个服务
              </StatusPill>
            </div>
            {!impactCollapsed && (
              <>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginBottom: 8 }}>
                  {task.impact.summary}
                </div>
                {task.impact.riskSignals.length > 0 && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                    {task.impact.riskSignals.map((sig) => (
                      <StatusPill key={sig} tone="warn">
                        {sig}
                      </StatusPill>
                    ))}
                  </div>
                )}
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {task.impact.releasePlan.map((step) => (
                    <StatusPill key={step.serviceId} tone="accent">
                      {step.order}. {step.serviceName} ({step.action})
                    </StatusPill>
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        {/* 3. Embedded Live Deployment Cards */}
        {task.deployments.length > 0 &&
          task.deployments.slice(0, 4).map((dep) => {
            const logs = taskDeployLogs[dep.id] || [];
            return (
              <div key={dep.id} className="delivery-card">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <Rocket size={15} style={{ color: 'var(--accent-text)' }} />
                    <strong>
                      {dep.action === 'rollback' ? '回滚' : '发布'}：{dep.serviceName}
                    </strong>
                    <StatusPill>{dep.stack}</StatusPill>
                    <StatusPill
                      tone={
                        dep.status === 'success'
                          ? 'success'
                          : dep.status === 'failed'
                            ? 'danger'
                            : dep.status === 'queued'
                              ? 'warn'
                              : 'accent'
                      }
                    >
                      {dep.status}
                    </StatusPill>
                  </div>
                  {(dep.backupName || dep.status === 'failed') && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        setPendingRollbackDep({ serviceId: dep.serviceId, serviceName: dep.serviceName })
                      }
                    >
                      <RotateCcw size={12} /> 一键回滚
                    </button>
                  )}
                </div>

                {dep.steps.length > 0 && (
                  <DeployStepper
                    steps={dep.steps}
                    status={dep.status}
                    action={dep.action}
                    startedAt={dep.startedAt}
                    finishedAt={dep.finishedAt}
                    compact
                  />
                )}

                {dep.summary && (
                  <div style={{ fontSize: 12.5, marginTop: 8, color: 'var(--text-secondary)' }}>
                    {dep.summary}
                  </div>
                )}

                {(logs.length > 0 || dep.tailLog) && (
                  <details style={{ marginTop: 8 }}>
                    <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--text-muted)' }}>
                      展开构建与发布日志
                    </summary>
                    <pre className="log-terminal mono" style={{ marginTop: 6, maxHeight: 200 }}>
                      {logs.length > 0
                        ? logs.map((l) => `[${l.timestamp}] ${l.text}`).join('\n')
                        : dep.tailLog}
                    </pre>
                  </details>
                )}
              </div>
            );
          })}

        {/* Conversation Messages */}
        {task.messages.map((m, idx) => {
          const isInitialLongPrompt = idx === 0 && m.role === 'user' && m.text.length > 360;
          const firstLine = m.text.split(/\r?\n/)[0] || '初始派发指令';
          return (
            <div key={idx} className={`msg-bubble ${m.role}`}>
              {m.role !== 'system' && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: isInitialLongPrompt && !expandedInitialPrompt ? 0 : 6,
                    fontSize: 11.5,
                    color: 'var(--text-muted)',
                  }}
                >
                  <span style={{ fontWeight: 600 }}>
                    {m.role === 'user'
                      ? isInitialLongPrompt
                        ? `初始派发指令 · ${firstLine}`
                        : '用户指令'
                      : m.meta?.agentName || task.agentName}
                    {m.meta?.model ? ` · ${m.meta.model}` : ''}
                    {m.meta?.durationMs ? ` · ${formatDuration(m.meta.durationMs)}` : ''}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    {isInitialLongPrompt && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ height: 22, padding: '0 6px' }}
                        onClick={() => setExpandedInitialPrompt((v) => !v)}
                      >
                        {expandedInitialPrompt ? '收起指令' : '展开完整派发指令'}
                      </button>
                    )}
                    <span>{new Date(m.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}</span>
                  </div>
                </div>
              )}
              {(!isInitialLongPrompt || expandedInitialPrompt) && (
                <>
                  {m.steps && m.steps.length > 0 && <StepTimeline steps={m.steps} />}
                  <MarkdownView content={m.text} baseDir={task.workDir || task.repoPath} />
                  {m.role === 'assistant' && (
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'flex-end',
                        marginTop: 8,
                        paddingTop: 6,
                        borderTop: '1px solid var(--border-subtle)',
                      }}
                    >
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ height: 23, padding: '0 7px', fontSize: 11.5 }}
                        onClick={() => {
                          void navigator.clipboard.writeText(m.text);
                          setCopiedMsgIdx(idx);
                          setTimeout(() => setCopiedMsgIdx(null), 1500);
                        }}
                      >
                        {copiedMsgIdx === idx ? <Check size={11} /> : <Copy size={11} />}
                        {copiedMsgIdx === idx ? '已复制' : '复制全文'}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          );
        })}

        {/* Live Streaming Output */}
        {isRunning && (task.streamingText || (task.streamingSteps && task.streamingSteps.length > 0)) && (
          <div className="msg-bubble">
            <div style={{ fontSize: 11.5, color: 'var(--accent-text)', fontWeight: 600, marginBottom: 6 }}>
              {task.agentName} 正在执行中...
            </div>
            {task.streamingSteps && <StepTimeline steps={task.streamingSteps} />}
            {task.streamingText && (
              <MarkdownView content={task.streamingText} baseDir={task.workDir || task.repoPath} />
            )}
          </div>
        )}

        {task.error && <NoticeBanner tone="error" text={`执行出错：${task.error}`} />}

        {/* Git Diff Card */}
        {diffSummary?.isGitRepo && diffSummary.files.length > 0 && (
          <div className="delivery-card">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: diffCollapsed ? 0 : 8,
              }}
            >
              <div
                style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 650, cursor: 'pointer' }}
                onClick={() => setDiffCollapsed((v) => !v)}
              >
                {diffCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                <FileDiff size={15} style={{ color: 'var(--accent-text)' }} />
                {diffSummary.scopeLabel || '代码改动'} ({diffSummary.files.length} 个文件)
                <span style={{ color: 'var(--success)', fontSize: 12 }}>+{diffSummary.totalAdditions}</span>
                <span style={{ color: 'var(--danger)', fontSize: 12 }}>-{diffSummary.totalDeletions}</span>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={loadingDiff}
                onClick={() => void loadDiff()}
              >
                <RefreshCw size={12} /> 刷新 Diff
              </button>
            </div>
            {!diffCollapsed && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {diffSummary.files.map((f) => {
                  const isOpen = expandedFile === f.path;
                  return (
                    <div
                      key={f.path}
                      style={{ border: '1px solid var(--border-subtle)', borderRadius: 9, overflow: 'hidden' }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          padding: '6px 10px',
                          cursor: 'pointer',
                          background: 'var(--bg-surface-2)',
                          fontSize: 12.5,
                        }}
                        onClick={() => void handleToggleFileDiff(f.path)}
                      >
                        <span className="mono" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          {f.path}
                        </span>
                        <span className="mono" style={{ fontSize: 11.5 }}>
                          <span style={{ color: 'var(--success)', marginRight: 6 }}>+{f.additions}</span>
                          <span style={{ color: 'var(--danger)' }}>-{f.deletions}</span>
                        </span>
                      </div>
                      {isOpen && (
                        <div style={{ maxHeight: 300, overflow: 'auto', background: 'var(--bg-code)', padding: 8 }}>
                          <div className="mono" style={{ fontSize: 12, lineHeight: 1.5 }}>
                            {parseUnifiedDiffLines(fileDiffText).map((dl, idx) => (
                              <div key={idx} className={`diff-line-${dl.kind}`} style={{ whiteSpace: 'pre' }}>
                                {dl.text || ' '}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Raw CLI Log Drawer */}
        {task.rawLog && (
          <div>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setShowRawLog((v) => !v)}
            >
              <Terminal size={13} /> {showRawLog ? '隐藏原始 CLI 日志' : '展开原始 CLI 日志'}
            </button>
            {showRawLog && (
              <pre className="log-terminal mono" style={{ marginTop: 6 }}>
                {task.rawLog}
              </pre>
            )}
          </div>
        )}

        <div ref={bottomRef} />
        {showScrollBottom && (
          <button
            type="button"
            className="btn btn-sm scroll-bottom-fab"
            onClick={() => bottomRef.current?.scrollIntoView({ behavior: 'smooth' })}
          >
            <ArrowDown size={13} /> 回到底部
          </button>
        )}
        </div>
      </div>

      {/* Compact Single-Row Composer */}
      <div className="composer-shell">
        <div className="composer-box">
          <textarea
            className="textarea"
            style={{ border: 'none', background: 'transparent', boxShadow: 'none', minHeight: 54, padding: 2 }}
            placeholder={`向 ${task.agentName} 追加指令（Enter 发送，Shift+Enter 换行）...`}
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSend(false);
              }
            }}
          />
          <div className="composer-toolbar">
            <ComposerControlBar
              agents={config.agents}
              agentHealthMap={agentHealthMap}
              agentId={composerAgentId}
              t3Provider={composerT3Provider}
              model={composerModel}
              effort={composerEffort}
              mode={composerMode}
              onAgentChange={(nextId) => {
                setComposerAgentId(nextId);
                const nextAg = config.agents.find((a) => a.id === nextId);
                setComposerT3Provider(nextAg?.t3Provider || '');
                setComposerModel(nextAg?.model || '');
                setComposerEffort(nextAg?.reasoningEffort || '');
              }}
              onT3ProviderChange={(nextProvider) => {
                setComposerT3Provider(nextProvider);
                setComposerModel('');
                if (selectedComposerAgent) {
                  void onRefreshHealth?.(false, [
                    { ...selectedComposerAgent, t3Provider: nextProvider, model: '' },
                  ]);
                }
              }}
              onModelChange={setComposerModel}
              onEffortChange={setComposerEffort}
              onModeChange={setComposerMode}
            />

            <div className="composer-actions">
              <button
                type="button"
                className="btn btn-sm"
                disabled={sending || isRunning}
                onClick={() => void handleSend(true)}
                title="新起会话重新处理"
              >
                重新开始
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={sending || isRunning || !inputText.trim()}
                onClick={() => void handleSend(false)}
              >
                <Play size={12} /> 继续处理
              </button>
            </div>
          </div>
        </div>
      </div>

      {handoffAction && boundIssue && (
        <IssueHandoffModal
          issue={boundIssue}
          initialAction={handoffAction}
          taskId={task.id}
          workflowPrefs={workflowPrefs}
          onClose={() => setHandoffAction(null)}
          onCompleted={(msg) => setNotice({ tone: 'success', text: msg })}
        />
      )}
      {pendingRollbackDep && (
        <ConfirmDialog
          title={`回滚服务 ${pendingRollbackDep.serviceName}`}
          description={`确认将远端服务「${pendingRollbackDep.serviceName}」回滚至最近一份可用备份，并自动执行健康校验？`}
          confirmLabel="确认回滚"
          danger
          onCancel={() => setPendingRollbackDep(null)}
          onConfirm={async () => {
            const target = pendingRollbackDep;
            setPendingRollbackDep(null);
            const res = await window.agenti.rollbackService({
              serviceId: target.serviceId,
              latest: true,
              taskId: task.id,
            });
            setNotice({ tone: res.ok ? 'success' : 'error', text: res.summary });
          }}
        />
      )}
    </div>
  );
}
