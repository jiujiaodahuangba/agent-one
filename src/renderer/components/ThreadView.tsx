import { useEffect, useMemo, useRef, useState } from 'react';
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
  EyeOff,
  FileDiff,
  FolderOpen,
  GitFork,
  GitMerge,
  Play,
  RefreshCw,
  Rocket,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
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
  computeTaskDisplayDurationMs,
  computeTurnDurationMs,
  formatAutonomyLabel,
  formatDuration,
  formatEffortShortLabel,
  formatModeShortLabel,
  formatPhaseLabel,
  formatStackLabel,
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
  const [busyAction, setBusyAction] = useState('');
  const [notice, setNotice] = useState<{ tone: 'info' | 'success' | 'warn' | 'error'; text: string } | null>(null);
  const [handoffAction, setHandoffAction] = useState<IssueHandoffAction | null>(null);
  const [showRawLog, setShowRawLog] = useState(false);
  const [impactCollapsed, setImpactCollapsed] = useState(() => task.status === 'completed');
  const [expandedDeploys, setExpandedDeploys] = useState<Record<string, boolean>>({});
  const [diffCollapsed, setDiffCollapsed] = useState(true);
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
    setImpactCollapsed(task.status === 'completed');
    setExpandedDeploys({});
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

  const shouldShowDiff =
    task.mode === 'worktree-fix' ||
    task.status === 'running' ||
    task.status === 'waiting_approval' ||
    task.status === 'queued';

  const loadDiff = async () => {
    const dir = task.workDir || task.repoPath;
    if (!dir || !shouldShowDiff) {
      setDiffSummary(null);
      return;
    }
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
  }, [task.id, task.workDir, task.status, task.messages.length, shouldShowDiff]);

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

  // Auto-scroll to bottom when opening a thread with pending approval or when a new approval arrives
  useEffect(() => {
    if (pendingApprovals.length > 0) {
      requestAnimationFrame(() => {
        bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
      });
    }
  }, [task.id, pendingApprovals.length]);

  const boundIssue = useMemo(
    () => issues.find((i) => i.key === task.issueKey),
    [issues, task.issueKey],
  );

  const selectedComposerAgent = useMemo(
    () => config.agents.find((a) => a.id === composerAgentId) || null,
    [config.agents, composerAgentId],
  );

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

  const handleDismissApproval = async (apr: ApprovalRecord) => {
    setDecidingId(apr.id);
    setNotice(null);
    try {
      const rawNote = approvalNotes[apr.id]?.trim() || undefined;
      const res = await window.agenti.dismissApproval({ approvalId: apr.id, userNote: rawNote });
      if (!res.ok) {
        setNotice({ tone: 'error', text: res.error || '忽略审批失败' });
      } else {
        setNotice({
          tone: 'info',
          text: `已忽略审批「${apr.title}」，未唤醒 ${task.agentName}。`,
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

  const taskDisplayDurationMs = useMemo(
    () => computeTaskDisplayDurationMs(task),
    [task.agentKind, task.messages, task.totalDurationMs, task.lastDurationMs],
  );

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
        {task.integratedIntoBranch && (
          <StatusPill tone="success" title={task.integratedCommitHash || ''}>
            <GitMerge size={11} /> 已合入 {task.integratedIntoBranch}
          </StatusPill>
        )}
        {task.verifiedAt && (
          <StatusPill tone="success" title={`业务接口自验通过于 ${task.verifiedAt}`}>
            <ShieldCheck size={11} /> 业务已自验
          </StatusPill>
        )}
        {isRunning && liveElapsedMs > 0 ? (
          <StatusPill tone="accent">
            <Clock size={11} /> 运行中 {formatDuration(liveElapsedMs)}
          </StatusPill>
        ) : taskDisplayDurationMs > 0 ? (
          <span
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
            title="按各轮 AI 实际执行耗时累计（不含人工等待间隔）"
          >
            <Clock size={12} /> {formatDuration(taskDisplayDurationMs)}
          </span>
        ) : null}
        <div style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {task.mode === 'worktree-fix' && !task.integratedIntoBranch && !isRunning && (
            <button
              type="button"
              className="btn btn-sm"
              style={{ height: 22, padding: '0 8px', fontSize: 11.25 }}
              disabled={busyAction === 'integrate'}
              title={`将 ${task.branchName || 'Worktree 分支'} 无冲突合入测试基线分支并推送`}
              onClick={async () => {
                setBusyAction('integrate');
                try {
                  const res = await window.agenti.integrateTaskBranch({ taskId: task.id });
                  setNotice({ tone: res.ok ? 'success' : 'error', text: res.summary });
                } finally {
                  setBusyAction('');
                }
              }}
            >
              <GitMerge size={11} />
              {busyAction === 'integrate'
                ? '合入中...'
                : `合入 ${task.resolvedBaseBranch || task.baseBranch || '基线'}`}
            </button>
          )}
          {task.mode === 'worktree-fix' &&
            task.workDir &&
            task.workDir !== task.repoPath &&
            !task.worktreeCleanedAt &&
            !isRunning && (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                style={{ height: 22, padding: '0 6px', fontSize: 11.25 }}
                disabled={busyAction === 'cleanup-wt'}
                title="安全回收当前隔离 Worktree 目录（若有未提交改动会自动保护拒绝）"
                onClick={async () => {
                  setBusyAction('cleanup-wt');
                  try {
                    const res = await window.agenti.cleanupTaskWorktree({ taskId: task.id });
                    setNotice({ tone: res.ok ? 'success' : 'warn', text: res.message });
                  } finally {
                    setBusyAction('');
                  }
                }}
              >
                {busyAction === 'cleanup-wt' ? '清理中...' : '清理 Worktree'}
              </button>
            )}
          <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            {task.sourceName} · {task.branchName || task.baseBranch || '当前分支'}
          </span>
        </div>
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

        {/* 0b. Structured Triage Verdict Escalation Card */}
        {task.triageVerdict && (
          <div className="delivery-card" style={{ borderColor: 'var(--accent-border, var(--border-strong))' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 650 }}>
                <Sparkles size={15} style={{ color: 'var(--accent-text)' }} />
                AI 初诊结论
                <StatusPill tone={task.triageVerdict.confidence === 'high' ? 'success' : 'warn'}>
                  置信度：{task.triageVerdict.confidence}
                </StatusPill>
                <StatusPill tone="purple">归属：{task.triageVerdict.ownerRole}</StatusPill>
                {task.triageVerdict.targetServiceName && (
                  <StatusPill tone="accent">{task.triageVerdict.targetServiceName}</StatusPill>
                )}
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {task.mode === 'analyze-only' && !isRunning && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={busyAction === 'escalate'}
                    onClick={async () => {
                      setBusyAction('escalate');
                      try {
                        const res = await window.agenti.escalateTaskToFix({
                          taskId: task.id,
                          serviceId: task.triageVerdict?.targetServiceId,
                        });
                        setNotice({
                          tone: res.ok ? 'success' : 'error',
                          text: res.ok
                            ? '已切入目标服务 Worktree 修复模式并继续执行'
                            : res.error || '升档修复失败',
                        });
                      } finally {
                        setBusyAction('');
                      }
                    }}
                  >
                    <Play size={12} />
                    {busyAction === 'escalate' ? '升档中...' : '切入 Worktree 立即修复'}
                  </button>
                )}
                {boundIssue && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setHandoffAction('assign')}
                  >
                    <UserPlus size={12} /> 采纳转派
                  </button>
                )}
              </div>
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 8 }}>
              {task.triageVerdict.rootCause}
            </div>
            {task.triageVerdict.suspectFiles && task.triageVerdict.suspectFiles.length > 0 && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                {task.triageVerdict.suspectFiles.map((f) => (
                  <StatusPill key={f}>{f}</StatusPill>
                ))}
              </div>
            )}
          </div>
        )}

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
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {task.impact.releasePlan.map((step) => {
                      const actionLabel =
                        step.action === 'build-and-deploy'
                          ? '构建发布'
                          : step.action === 'local-install'
                            ? '本地安装'
                            : '仅文档跳过';
                      return (
                        <StatusPill key={step.serviceId} tone="accent">
                          {step.order}. {step.serviceName} · {actionLabel}
                        </StatusPill>
                      );
                    })}
                  </div>
                  {task.impact.releasePlan.some((s) => s.action !== 'skip-docs-only') && !isRunning && (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busyAction === 'deploy-plan'}
                      onClick={async () => {
                        setBusyAction('deploy-plan');
                        try {
                          const res = await window.agenti.runDeployPlan({ taskId: task.id });
                          setNotice({ tone: res.ok ? 'success' : 'error', text: res.summary });
                        } finally {
                          setBusyAction('');
                        }
                      }}
                    >
                      <Rocket size={12} />
                      {busyAction === 'deploy-plan' ? '拓扑发布中...' : '按拓扑序一键发布'}
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {/* 3. Embedded Live Deployment Cards (collapsed by default once succeeded so chat stays visible) */}
        {task.deployments.length > 0 &&
          task.deployments.slice(0, 4).map((dep) => {
            const logs = taskDeployLogs[dep.id] || [];
            const isDefaultExpanded = dep.status === 'running' || dep.status === 'queued' || dep.status === 'failed';
            const isExpanded =
              dep.id in expandedDeploys ? expandedDeploys[dep.id] : isDefaultExpanded;
            const depStatusLabel =
              dep.status === 'success'
                ? '已完成'
                : dep.status === 'failed'
                  ? '失败'
                  : dep.status === 'running'
                    ? '执行中'
                    : dep.status === 'queued'
                      ? '排队中'
                      : '已取消';
            const doneSteps = dep.steps.filter((s) => s.status === 'success' || s.status === 'skipped').length;
            const depDurationMs = (() => {
              const s = Date.parse(dep.startedAt || '');
              const e = Date.parse(dep.finishedAt || '');
              return Number.isFinite(s) && Number.isFinite(e) && e >= s ? e - s : undefined;
            })();
            return (
              <div key={dep.id} className="delivery-card">
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    cursor: 'pointer',
                  }}
                  onClick={() =>
                    setExpandedDeploys((prev) => ({ ...prev, [dep.id]: !isExpanded }))
                  }
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', minWidth: 0 }}>
                    {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <Rocket size={14} style={{ color: 'var(--accent-text)', flexShrink: 0 }} />
                    <strong style={{ fontSize: 13.25 }}>
                      {dep.action === 'rollback' ? '回滚' : '发布'}：{dep.serviceName}
                    </strong>
                    <StatusPill>{formatStackLabel(dep.stack)}</StatusPill>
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
                      {depStatusLabel}
                    </StatusPill>
                    {dep.steps.length > 0 && (
                      <span
                        className="mono"
                        style={{ fontSize: 11.5, color: 'var(--text-muted)' }}
                      >
                        {doneSteps}/{dep.steps.length} 步
                        {depDurationMs !== undefined ? ` · ${formatDuration(depDurationMs)}` : ''}
                      </span>
                    )}
                  </div>
                  {(dep.backupName || dep.status === 'failed') && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        setPendingRollbackDep({ serviceId: dep.serviceId, serviceName: dep.serviceName });
                      }}
                    >
                      <RotateCcw size={12} /> 一键回滚
                    </button>
                  )}
                </div>

                {isExpanded && (
                  <>
                    {dep.steps.length > 0 && (
                      <DeployStepper
                        steps={dep.steps}
                        status={dep.status}
                        action={dep.action}
                        startedAt={dep.startedAt}
                        finishedAt={dep.finishedAt}
                        compact
                        embedded
                      />
                    )}

                    {dep.summary && (
                      <div style={{ fontSize: 12.25, marginTop: 8, color: 'var(--text-secondary)' }}>
                        {dep.summary}
                      </div>
                    )}

                    {(logs.length > 0 || dep.tailLog) && (
                      <details style={{ marginTop: 8 }}>
                        <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--text-muted)' }}>
                          查看构建与发布日志
                        </summary>
                        <pre className="log-terminal mono" style={{ marginTop: 6, maxHeight: 200 }}>
                          {logs.length > 0
                            ? logs.map((l) => `[${l.timestamp}] ${l.text}`).join('\n')
                            : dep.tailLog}
                        </pre>
                      </details>
                    )}
                  </>
                )}
              </div>
            );
          })}

        {/* Conversation Messages */}
        {(() => {
          const firstUserIdx = task.messages.findIndex((msg) => msg.role === 'user');
          return task.messages.map((m, idx) => {
            const isInitialLongPrompt =
              idx === firstUserIdx && m.role === 'user' && m.text.length > 360;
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
                    {m.role === 'assistant'
                      ? (() => {
                          const turnMs =
                            task.agentKind === 't3'
                              ? computeTurnDurationMs(task.messages, idx)
                              : m.meta?.durationMs ?? computeTurnDurationMs(task.messages, idx);
                          return turnMs ? ` · ${formatDuration(turnMs)}` : '';
                        })()
                      : m.meta?.durationMs
                        ? ` · ${formatDuration(m.meta.durationMs)}`
                        : ''}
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
          });
        })()}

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

        {task.error && task.status !== 'completed' && (
          <NoticeBanner tone="error" text={`执行出错：${task.error}`} />
        )}

        {/* Git Diff Card (hidden for finished current-branch tasks sharing the live repo tree) */}
        {shouldShowDiff && diffSummary?.isGitRepo && diffSummary.files.length > 0 && (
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

        {/* Pending Approval Cards (anchored at bottom of conversation right above composer) */}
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

            <div className="approval-card-actions">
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
                className="btn btn-sm btn-ghost"
                title="静默关闭此审批单，不唤醒 AI"
                disabled={decidingId === apr.id}
                onClick={() => void handleDismissApproval(apr)}
              >
                <EyeOff size={13} /> 忽略
              </button>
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
          llmNotePolishReady={Boolean(
            config.llm?.enabled && config.llm?.enableForNotePolish && config.llm?.apiKey?.trim(),
          )}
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
