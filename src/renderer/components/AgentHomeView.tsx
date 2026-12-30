import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Brain,
  Check,
  Download,
  FolderSearch,
  GitFork,
  Inbox,
  Play,
  Plug,
  Rocket,
  RotateCcw,
  Send,
  ShieldAlert,
  Sparkles,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import {
  formatOptionShortBadge,
  formatSelectedOptionNote,
  resolveApprovalOptions,
} from '../../shared/approvalOptions';
import { computeAgentDeliveryMetrics } from '../../shared/agentMetrics';
import { formatDuration } from '../../shared/formatters';
import { isIssueOpen } from '../../shared/issueFilters';
import type {
  AgentConfig,
  AgentHealthStatus,
  AgentiSnapshot,
  DispatchMode,
} from '../../shared/types';
import type { SettingsSection } from './AppSettingsView';
import { ComposerControlBar } from './ComposerControlBar';
import { ApprovalOptionsSelector, NoticeBanner, StatusPill } from './UiPrimitives';

const QUICK_PROMPTS = [
  {
    icon: Inbox,
    label: '排查最新待办缺陷',
    text: '请列出当前待处理的活跃缺陷，优先挑选最高优先级的一条读取详情和截图，结合本地代码仓定位根因并给出修复方案。',
  },
  {
    icon: GitFork,
    label: '分析改动与影响范围',
    text: '请调用 workspace_detect_impact 扫描当前本地代码仓的改动，分析受影响的服务清单、依赖拓扑与发布顺序，并汇报是否存在风险信号。',
  },
  {
    icon: Activity,
    label: '巡检远端服务状态',
    text: '请检查已配置可发布服务的远端运行状态（deploy_status），汇总各服务 PID、端口和异常情况。',
  },
  {
    icon: Rocket,
    label: '构建并发布测试环境',
    text: '请先检查本地改动涉及的服务，执行发布预演（deploy_dry_run），确认无误后构建并发布到测试环境并验证启动日志。',
  },
];

export function AgentHomeView({
  snapshot,
  agentHealthMap,
  onRefreshHealth,
  onOpenTask,
  onOpenInbox,
  onOpenSetup,
  onOpenSettings,
}: {
  snapshot: AgentiSnapshot;
  agentHealthMap: Record<string, AgentHealthStatus>;
  onRefreshHealth: (force?: boolean, targetAgents?: AgentConfig[]) => Promise<void>;
  onOpenTask: (taskId: string) => void;
  onOpenInbox: (issueKey?: string) => void;
  onOpenSetup: () => void;
  onOpenSettings?: (section?: SettingsSection) => void;
}) {
  const { config, issues, parkedIssues, approvals, serviceAlerts = [], memorySuggestions = [], mcpClientStatuses = [], status } = snapshot;

  const availableAgents = useMemo(() => {
    return config.agents.filter((a) => a.enabled);
  }, [config.agents]);

  const initialAgent = useMemo(() => {
    return (
      config.agents.find((a) => a.id === config.defaultAgentId && a.enabled) ||
      availableAgents[0] ||
      config.agents[0]
    );
  }, [config.agents, config.defaultAgentId, availableAgents]);

  const [prompt, setPrompt] = useState('');
  const [agentId, setAgentId] = useState<string>(() => initialAgent?.id || '');
  const [t3Provider, setT3Provider] = useState<string>(() => initialAgent?.t3Provider || '');
  const [model, setModel] = useState<string>(() => initialAgent?.model || '');
  const [effort, setEffort] = useState<AgentConfig['reasoningEffort']>(
    () => initialAgent?.reasoningEffort || '',
  );
  const [mode, setMode] = useState<DispatchMode>(config.dispatch.defaultMode || 'worktree-fix');
  const [selectedServiceId, setSelectedServiceId] = useState('');
  const [customRepoPath, setCustomRepoPath] = useState('');
  const [sending, setSending] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const [selectedApprovalOptions, setSelectedApprovalOptions] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ tone: 'info' | 'success' | 'warn' | 'error'; text: string } | null>(null);

  const selectedAgent = useMemo(
    () => config.agents.find((a) => a.id === agentId) || config.agents[0] || null,
    [config.agents, agentId],
  );

  // Sync defaults when user updates default agent/model in Settings
  useEffect(() => {
    if (!selectedAgent) return;
    setT3Provider(selectedAgent.t3Provider || '');
    setModel(selectedAgent.model || '');
    setEffort(selectedAgent.reasoningEffort || '');
  }, [selectedAgent?.id, selectedAgent?.t3Provider, selectedAgent?.model, selectedAgent?.reasoningEffort]);

  // Auto-prefer an actually available local CLI engine if default is unavailable
  useEffect(() => {
    if (!agentId) return;
    const curHealth = agentHealthMap[agentId];
    if (curHealth && !curHealth.available) {
      const firstAvail = availableAgents.find((a) => agentHealthMap[a.id]?.available);
      if (firstAvail) setAgentId(firstAvail.id);
    }
  }, [agentHealthMap, availableAgents]);

  const openIssues = useMemo(
    () => issues.filter((i) => isIssueOpen(i) && !parkedIssues[i.key]),
    [issues, parkedIssues],
  );
  const pendingApprovals = useMemo(
    () => approvals.filter((a) => a.status === 'pending'),
    [approvals],
  );
  const openServiceAlerts = useMemo(
    () => serviceAlerts.filter((a) => !a.acknowledged),
    [serviceAlerts],
  );
  const metrics = useMemo(() => computeAgentDeliveryMetrics(snapshot), [snapshot]);

  // D. Pre-dispatch MCP connectivity check for currently selected engine
  const selectedAgentMcpStatus = useMemo(() => {
    if (!selectedAgent || selectedAgent.kind === 'custom') return null;
    if (selectedAgent.kind === 'claude') {
      return { registered: true, canAutoRegister: true };
    }
    const found = mcpClientStatuses.find((s) => s.client === selectedAgent.kind);
    return {
      registered: Boolean(found?.registered),
      canAutoRegister:
        selectedAgent.kind === 'codex' ||
        selectedAgent.kind === 'antigravity' ||
        selectedAgent.kind === 'codebuddy',
    };
  }, [selectedAgent, mcpClientStatuses]);

  const handleAutoConnectMcp = async () => {
    if (!selectedAgent) return;
    setBusyAction('mcp-connect');
    try {
      const res = await window.agenti.verifyAgentMcp(selectedAgent.id, { autoFix: true });
      setNotice({
        tone: res.registered ? 'success' : 'warn',
        text: res.message,
      });
    } finally {
      setBusyAction('');
    }
  };

  const handleInvestigateAlert = async (alertId: string) => {
    setBusyAction(`alert-ai-${alertId}`);
    try {
      const res = await window.agenti.investigateServiceAlert(alertId);
      if (!res.ok || !res.task) {
        setNotice({ tone: 'error', text: res.error || '启动 AI 异常排查失败' });
        return;
      }
      onOpenTask(res.task.id);
    } finally {
      setBusyAction('');
    }
  };

  const handleRollbackAlert = async (serviceId: string, alertId: string) => {
    setBusyAction(`alert-rb-${alertId}`);
    try {
      const res = await window.agenti.rollbackService({ serviceId, latest: true });
      if (res.ok) {
        await window.agenti.dismissServiceAlert(alertId);
        setNotice({ tone: 'success', text: res.summary });
      } else {
        setNotice({ tone: 'error', text: res.summary });
      }
    } finally {
      setBusyAction('');
    }
  };

  const handleSend = async (overrideText?: string) => {
    const text = (overrideText ?? prompt).trim();
    if (!text || sending) return;
    setSending(true);
    setNotice(null);
    try {
      const res = await window.agenti.startChatTask({
        prompt: text,
        agentId: agentId || undefined,
        t3Provider: selectedAgent?.kind === 't3' ? t3Provider : undefined,
        model: model || undefined,
        reasoningEffort: effort || undefined,
        mode,
        serviceId: selectedServiceId || undefined,
        repoPath: customRepoPath.trim() || undefined,
      });
      if (!res.ok || !res.task) {
        setNotice({ tone: 'error', text: res.error || '启动 Agent 对话失败' });
        return;
      }
      setPrompt('');
      onOpenTask(res.task.id);
    } finally {
      setSending(false);
    }
  };

  const handleQuickDispatchIssue = async (issueKey: string) => {
    setBusyAction(issueKey);
    setNotice(null);
    try {
      const res = await window.agenti.dispatchIssue({
        issueKey,
        agentId: agentId || undefined,
      });
      if (!res.ok || !res.task) {
        setNotice({ tone: 'error', text: res.error || '派发失败，请先在「连接与记忆」中扫描项目目录' });
        return;
      }
      onOpenTask(res.task.id);
    } finally {
      setBusyAction('');
    }
  };

  const handleScanFolder = async () => {
    const dir = await window.agenti.selectFolder();
    if (!dir) return;
    setBusyAction('scan');
    setNotice(null);
    try {
      const res = await window.agenti.scanWorkspace(dir);
      if (!res.ok) {
        setNotice({ tone: 'error', text: res.error || '扫描目录失败' });
      } else {
        setNotice({
          tone: 'success',
          text: `已自动发现 ${res.discoveredCount} 个项目服务（新增 ${res.addedCount} 个）：${res.serviceNames.slice(0, 6).join('、') || dir}`,
        });
      }
    } finally {
      setBusyAction('');
    }
  };

  const handleImportLegacy = async () => {
    setBusyAction('import');
    setNotice(null);
    try {
      const res = await window.agenti.importLegacyConfigs();
      if (!res.ok || !res.summary) {
        setNotice({ tone: 'warn', text: res.error || '未检测到旧版 BugPilot / Deploy 配置' });
        return;
      }
      const s = res.summary;
      setNotice({
        tone: 'success',
        text: `已自动导入：来源 ${s.importedSources} · 服务器 ${s.importedServers} · 服务 ${s.importedServices} · 环境 ${s.importedEnvironments}`,
      });
    } finally {
      setBusyAction('');
    }
  };

  const isBlankWorkspace = config.sources.length === 0 && config.services.length === 0;

  return (
    <div className="agent-home-layout">
      {/* Centered Conversational Canvas */}
      <div className="agent-home-scroll">
        <div className="agent-home-inner">
          {notice && (
            <NoticeBanner tone={notice.tone} text={notice.text} onDismiss={() => setNotice(null)} />
          )}

          {/* Pending Approvals Urgent Dock */}
          {pendingApprovals.map((apr) => {
            const linkedTask = snapshot.tasks.find((t) => t.id === apr.taskId);
            const options = resolveApprovalOptions(apr, linkedTask?.messages);
            const selectedOption =
              options.find((o) => o.id === selectedApprovalOptions[apr.id]) ||
              options.find((o) => o.recommended) ||
              options[0];
            return (
              <div key={apr.id} className="delivery-card approval-card">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0, flex: 1 }}>
                    <ShieldAlert size={18} style={{ color: 'var(--warn)', flexShrink: 0 }} />
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 650, fontSize: 13.5 }}>待你拍板：{apr.title}</div>
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{apr.reason}</div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    {apr.taskId && (
                      <button type="button" className="btn btn-sm" onClick={() => onOpenTask(apr.taskId)}>
                        进线程看详情
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      onClick={() => void window.agenti.rejectRequest({ approvalId: apr.id })}
                    >
                      <XCircle size={12} /> 拒绝
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-success"
                      onClick={() =>
                        void window.agenti.approveRequest({
                          approvalId: apr.id,
                          userNote: selectedOption ? formatSelectedOptionNote(selectedOption) : undefined,
                        })
                      }
                    >
                      <Check size={12} />{' '}
                      {selectedOption
                        ? `批准 ${formatOptionShortBadge(selectedOption)}`
                        : '批准继续'}
                    </button>
                  </div>
                </div>
                {options.length > 0 && (
                  <ApprovalOptionsSelector
                    options={options}
                    selectedId={selectedOption?.id || ''}
                    onSelect={(optionId) =>
                      setSelectedApprovalOptions((prev) => ({ ...prev, [apr.id]: optionId }))
                    }
                    compact
                  />
                )}
              </div>
            );
          })}

          {/* B. Proactive Service Anomaly Alert Cards */}
          {openServiceAlerts.map((alert) => (
            <div key={alert.id} className="delivery-card service-alert-card">
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 9, minWidth: 0, flex: 1 }}>
                  <AlertTriangle size={18} style={{ color: 'var(--danger-solid)', flexShrink: 0, marginTop: 2 }} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span style={{ fontWeight: 650, fontSize: 13.5 }}>服务异常告警：{alert.serviceName}</span>
                      <StatusPill tone="danger">{alert.status === 'stopped' ? '已停止' : '状态异常'}</StatusPill>
                      {alert.suspectIssueExternalId && (
                        <StatusPill tone="warn">
                          疑似与 #{alert.suspectIssueExternalId} 刚发版有关
                        </StatusPill>
                      )}
                      <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{alert.summary}</span>
                    </div>
                    {alert.errorHighlight && (
                      <pre className="service-alert-log mono">{alert.errorHighlight}</pre>
                    )}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0, flexWrap: 'wrap' }}>
                  {alert.suspectTaskId && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => onOpenTask(alert.suspectTaskId!)}
                    >
                      原发版线程
                    </button>
                  )}
                  {alert.investigateTaskId ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => onOpenTask(alert.investigateTaskId!)}
                    >
                      查看排查线程
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busyAction === `alert-ai-${alert.id}`}
                      onClick={() => void handleInvestigateAlert(alert.id)}
                    >
                      <Sparkles size={12} />
                      {busyAction === `alert-ai-${alert.id}` ? '启动中...' : 'AI 排查日志'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyAction === `alert-rb-${alert.id}`}
                    onClick={() => void handleRollbackAlert(alert.serviceId, alert.id)}
                  >
                    <RotateCcw size={12} /> 一键回滚
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    title="忽略并关闭此告警"
                    onClick={() => void window.agenti.dismissServiceAlert(alert.id)}
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>
            </div>
          ))}

          {/* Delivery Telemetry Strip (derived locally from tasks & issueEvents) */}
          {metrics.totalTasks > 0 && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
                padding: '7px 12px',
                borderRadius: 'var(--radius-md)',
                background: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
                fontSize: 12,
                color: 'var(--text-secondary)',
              }}
            >
              <Activity size={13} style={{ color: 'var(--accent-text)' }} />
              <strong>交付效能</strong>
              <StatusPill tone="accent">任务 {metrics.completedTasks}/{metrics.totalTasks}</StatusPill>
              {metrics.firstPassRate !== null && (
                <StatusPill tone={metrics.firstPassRate >= 80 ? 'success' : 'warn'}>
                  一次通过率 {metrics.firstPassRate}%
                </StatusPill>
              )}
              {metrics.deploySuccessRate !== null && (
                <StatusPill tone={metrics.deploySuccessRate >= 80 ? 'success' : 'warn'}>
                  发版成功 {metrics.deploySuccessRate}% ({metrics.totalDeploys})
                </StatusPill>
              )}
              {metrics.avgDurationMs !== null && (
                <StatusPill>平均耗时 {formatDuration(metrics.avgDurationMs)}</StatusPill>
              )}
              {metrics.approvalInterceptions > 0 && (
                <StatusPill tone="purple">门禁审批 {metrics.approvalInterceptions}</StatusPill>
              )}
            </div>
          )}

          {/* Hero Greeting + Floating Glass Chat Composer */}
          <div className="agent-hero">
            <div className="agent-hero-emblem" aria-hidden="true">
              <Sparkles size={22} />
            </div>
            <h2>有什么研发、排查或发版任务交给我？</h2>
            <p>
              直接用自然语言下达指令，我会自主读取缺陷、分析代码依赖、构建发版并在关键节点向你汇报。
            </p>
          </div>

          {/* D. Compact Pre-Dispatch MCP Connectivity Banner (only when disconnected) */}
          {selectedAgent &&
            selectedAgentMcpStatus &&
            (!status.mcpListening || !selectedAgentMcpStatus.registered) && (
              <div className="mcp-preflight-bar">
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                  <Plug size={14} style={{ color: 'var(--warn)', flexShrink: 0 }} />
                  <span style={{ fontSize: 12.25, color: 'var(--text-secondary)' }}>
                    {!status.mcpListening
                      ? '本地 MCP Server 未启动，执行器暂无法调用 20 个安全交付工具。'
                      : `当前执行器「${selectedAgent.name}」尚未接通 Agent One MCP（20 个交付工具）。`}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  {status.mcpListening && selectedAgentMcpStatus.canAutoRegister ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busyAction === 'mcp-connect'}
                      onClick={() => void handleAutoConnectMcp()}
                    >
                      {busyAction === 'mcp-connect' ? '接通中...' : '一键接通 MCP'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => (onOpenSettings ? onOpenSettings('policy') : onOpenSetup())}
                    >
                      前往接入
                    </button>
                  )}
                </div>
              </div>
            )}

          <div className="composer-box agent-home-composer">
            <textarea
              className="textarea"
              style={{
                border: 'none',
                background: 'transparent',
                boxShadow: 'none',
                minHeight: 82,
                padding: '4px 4px',
                fontSize: 13.75,
              }}
              placeholder="例如：排查今天新指派给我的缺陷并修复发布到测试环境；或：检查 order-api 服务运行日志..."
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />

            <div className="composer-toolbar">
              <ComposerControlBar
                agents={config.agents}
                agentHealthMap={agentHealthMap}
                agentId={agentId}
                t3Provider={t3Provider}
                model={model}
                effort={effort}
                mode={mode}
                onAgentChange={(nextId) => {
                  setAgentId(nextId);
                  const nextAg = config.agents.find((a) => a.id === nextId);
                  setT3Provider(nextAg?.t3Provider || '');
                  setModel(nextAg?.model || '');
                  setEffort(nextAg?.reasoningEffort || '');
                }}
                onT3ProviderChange={(nextProvider) => {
                  setT3Provider(nextProvider);
                  setModel('');
                  if (selectedAgent) {
                    void onRefreshHealth(false, [{ ...selectedAgent, t3Provider: nextProvider, model: '' }]);
                  }
                }}
                onModelChange={setModel}
                onEffortChange={setEffort}
                onModeChange={setMode}
                workspace={{
                  services: config.services,
                  selectedServiceId,
                  customRepoPath,
                  onSelectService: (sid) => {
                    setSelectedServiceId(sid);
                    setCustomRepoPath('');
                  },
                  onPickFolder: async () => {
                    const dir = await window.agenti.selectFolder();
                    if (dir) {
                      setCustomRepoPath(dir);
                      setSelectedServiceId('');
                    }
                  },
                }}
              />

              <div className="composer-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  style={{ height: 30, padding: '0 14px' }}
                  disabled={sending || !prompt.trim()}
                  onClick={() => void handleSend()}
                >
                  <Send size={13} />
                  {sending ? '启动中...' : '发送'}
                </button>
              </div>
            </div>
          </div>

          {/* 4 Quick Action Chips */}
          <div className="quick-prompts-row">
            {QUICK_PROMPTS.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.label}
                  type="button"
                  className="quick-prompt-chip"
                  onClick={() => setPrompt(item.text)}
                >
                  <Icon size={13} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>

          {/* C. Auto-Extracted Memory Suggestions Dock */}
          {memorySuggestions.length > 0 && (
            <div className="card" style={{ marginTop: 2 }}>
              <div className="card-header" style={{ marginBottom: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                  <Brain size={15} style={{ color: 'var(--accent-text)' }} />
                  <h3 className="card-title">Agent 学到了 {memorySuggestions.length} 条新习惯</h3>
                </div>
                <button type="button" className="btn btn-ghost btn-sm" onClick={onOpenSetup}>
                  管理记忆 <ArrowRight size={12} />
                </button>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                {memorySuggestions.slice(0, 3).map((sug) => (
                  <div key={sug.id} className="memory-suggestion-row">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 12.75, fontWeight: 550 }}>{sug.rule}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                        {sug.reason}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 5, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={async () => {
                          const res = await window.agenti.acceptMemorySuggestion(sug.id);
                          if (res.ok) setNotice({ tone: 'success', text: '已采纳并写入 Agent 长期记忆' });
                        }}
                      >
                        <Check size={12} /> 采纳
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        title="忽略"
                        onClick={() => void window.agenti.dismissMemorySuggestion(sug.id)}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* First-run Zero-Form Quick Start */}
          {isBlankWorkspace && (
            <div className="card" style={{ marginTop: 6 }}>
              <div className="card-header" style={{ marginBottom: 10 }}>
                <div>
                  <h3 className="card-title">30 秒让 Agent One 认识你的项目（无需手填复杂表单）</h3>
                  <p className="card-desc">
                    只需要给目录或一键导入旧配置，服务清单、依赖关系和构建命令都会由 Agent 自动识别
                  </p>
                </div>
              </div>
              <div className="grid-3">
                <button
                  type="button"
                  className="onboarding-tile"
                  disabled={busyAction === 'import'}
                  onClick={() => void handleImportLegacy()}
                >
                  <Download size={18} style={{ color: 'var(--accent-text)' }} />
                  <strong>一键导入旧配置</strong>
                  <span>自动合并本机 BugPilot + Deploy 账号与服务</span>
                </button>
                <button
                  type="button"
                  className="onboarding-tile"
                  disabled={busyAction === 'scan'}
                  onClick={() => void handleScanFolder()}
                >
                  <FolderSearch size={18} style={{ color: 'var(--accent-text)' }} />
                  <strong>选目录自动发现项目</strong>
                  <span>自动扫描 Java / Vue / React / Node 服务</span>
                </button>
                <button type="button" className="onboarding-tile" onClick={onOpenSetup}>
                  <Wrench size={18} style={{ color: 'var(--accent-text)' }} />
                  <strong>连接钥匙与 Agent 记忆</strong>
                  <span>粘贴禅道/GitHub 链接、SSH 与工作习惯</span>
                </button>
              </div>
            </div>
          )}

          {/* Live Open Issues Feed (Compact, 1-click Hand Off to Agent) */}
          {openIssues.length > 0 && (
            <div className="card" style={{ marginTop: 4 }}>
              <div className="card-header" style={{ marginBottom: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <h3 className="card-title">待处理缺陷</h3>
                  <StatusPill tone="accent">{openIssues.length} 条活跃</StatusPill>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => onOpenInbox()}
                >
                  查看全部 <ArrowRight size={12} />
                </button>
              </div>
              <div className="grid-2">
                {openIssues.slice(0, 4).map((item) => (
                  <div key={item.key} className="home-issue-mini">
                    <div
                      style={{ flex: 1, minWidth: 0, cursor: 'pointer' }}
                      onClick={() => onOpenInbox(item.key)}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 }}>
                        <span className="mono" style={{ fontSize: 11.5, fontWeight: 650, color: 'var(--accent-text)' }}>
                          #{item.externalId}
                        </span>
                        <StatusPill>{item.sourceName}</StatusPill>
                        {item.priority && <StatusPill>{item.priority}</StatusPill>}
                      </div>
                      <div
                        style={{
                          fontWeight: 600,
                          fontSize: 12.75,
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                        title={item.title}
                      >
                        {item.title}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busyAction === item.key}
                      onClick={() => void handleQuickDispatchIssue(item.key)}
                    >
                      <Play size={11} />
                      {busyAction === item.key ? '启动...' : '交给 Agent'}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
