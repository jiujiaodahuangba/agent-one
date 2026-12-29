import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ExternalLink,
  FolderOpen,
  GitBranch,
  Image as ImageIcon,
  Inbox,
  PauseCircle,
  Play,
  RefreshCw,
  Search,
  UserPlus,
  X,
} from 'lucide-react';
import {
  collectIssueStatusOptions,
  collectPriorityOptions,
  filterIssues,
  formatIssueStatusLabel,
} from '../../shared/issueFilters';
import type {
  AgentiSnapshot,
  AutonomyLevel,
  DispatchMode,
  GitBranchOption,
  IssueDetail,
  IssueHandoffAction,
} from '../../shared/types';
import { IssueHandoffModal } from './IssueHandoffModal';
import { EmptyState, NoticeBanner, StatusPill } from './UiPrimitives';

export function InboxView({
  snapshot,
  selectedIssueKey,
  onSelectIssueKey,
  onOpenTask,
  onNavigate,
}: {
  snapshot: AgentiSnapshot;
  selectedIssueKey: string | null;
  onSelectIssueKey: (key: string | null) => void;
  onOpenTask: (taskId: string) => void;
  onNavigate: (tab: string) => void;
}) {
  const { config, issues, parkedIssues, tasks, workflowPrefs } = snapshot;

  const [query, setQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState('all');
  const [issueStatus, setIssueStatus] = useState('all');
  const [priorityFilter, setPriorityFilter] = useState('all');
  const [taskFilter, setTaskFilter] = useState<'all' | 'pending' | 'running' | 'completed'>('all');
  const [hideClosed, setHideClosed] = useState(true);
  const [showParkedOnly, setShowParkedOnly] = useState(false);

  const [detail, setDetail] = useState<IssueDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'info' | 'success' | 'error'; text: string } | null>(null);
  const [handoffAction, setHandoffAction] = useState<IssueHandoffAction | null>(null);

  // Dispatch drawer fields
  const [serviceId, setServiceId] = useState('');
  const [repoPath, setRepoPath] = useState(config.dispatch.defaultRepoPath || '');
  const [agentId, setAgentId] = useState(config.defaultAgentId || config.agents[0]?.id || '');
  const [mode, setMode] = useState<DispatchMode>(config.dispatch.defaultMode || 'worktree-fix');
  const [autonomyLevel, setAutonomyLevel] = useState<AutonomyLevel>(
    config.policy.defaultAutonomyLevel || 'approve-before-release',
  );
  const [baseBranch, setBaseBranch] = useState(config.dispatch.defaultWorktreeBase || 'HEAD');
  const [branches, setBranches] = useState<GitBranchOption[]>([]);
  const [templateId, setTemplateId] = useState(config.dispatch.defaultPromptTemplateId || '');
  const [extraPrompt, setExtraPrompt] = useState('');
  const [dispatching, setDispatching] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const taskByIssueKey = useMemo(() => {
    const map = new Map<string, (typeof tasks)[number]>();
    for (const t of tasks) {
      if (!map.has(t.issueKey)) map.set(t.issueKey, t);
    }
    return map;
  }, [tasks]);

  const statusOptions = useMemo(() => collectIssueStatusOptions(issues), [issues]);
  const priorityOptions = useMemo(() => collectPriorityOptions(issues), [issues]);

  const visibleIssues = useMemo(() => {
    const base = filterIssues(issues, taskByIssueKey, {
      sourceFilter,
      hideClosed,
      issueStatus,
      priorityFilter,
      taskFilter,
      query,
    });
    if (showParkedOnly) return base.filter((i) => Boolean(parkedIssues[i.key]));
    return base.filter((i) => !parkedIssues[i.key]);
  }, [
    issues,
    taskByIssueKey,
    sourceFilter,
    hideClosed,
    issueStatus,
    priorityFilter,
    taskFilter,
    query,
    showParkedOnly,
    parkedIssues,
  ]);

  const selectedIssue = useMemo(
    () => issues.find((i) => i.key === selectedIssueKey) || visibleIssues[0] || null,
    [issues, selectedIssueKey, visibleIssues],
  );

  useEffect(() => {
    if (!selectedIssue) {
      setDetail(null);
      return;
    }

    // Auto-prefill dispatch drawer from matched RoutePolicyRule for the selected issue
    const haystack = [
      selectedIssue.title,
      selectedIssue.projectName,
      selectedIssue.moduleTitle || '',
      ...(selectedIssue.labels || []),
    ]
      .join(' ')
      .toLowerCase();
    const matchedRule = config.rules.find((r) => {
      if (!r.enabled) return false;
      if (r.sourceId && r.sourceId !== selectedIssue.sourceId) return false;
      const kws = (r.keywords || '')
        .split(/[,，\n]/)
        .map((k) => k.trim().toLowerCase())
        .filter(Boolean);
      return kws.length === 0 || kws.some((kw) => haystack.includes(kw));
    });

    if (matchedRule) {
      const matchedSvc = config.services.find((s) => s.id === matchedRule.primaryServiceId);
      setServiceId(matchedRule.primaryServiceId || '');
      setRepoPath(
        matchedSvc?.build.repoPath ||
          matchedRule.repoPath ||
          config.dispatch.defaultRepoPath ||
          '',
      );
      setAgentId(matchedRule.agentId || config.defaultAgentId || config.agents[0]?.id || '');
      setMode(matchedRule.workMode || config.dispatch.defaultMode || 'worktree-fix');
      setAutonomyLevel(matchedRule.autonomyLevel || config.policy.defaultAutonomyLevel);
      setBaseBranch(matchedRule.baseBranch || config.dispatch.defaultWorktreeBase || 'HEAD');
      setTemplateId(matchedRule.promptTemplateId || config.dispatch.defaultPromptTemplateId || '');
      setExtraPrompt(matchedRule.extraPrompt || '');
    } else {
      setServiceId('');
      setRepoPath(config.dispatch.defaultRepoPath || '');
      setAgentId(config.defaultAgentId || config.agents[0]?.id || '');
      setMode(config.dispatch.defaultMode || 'worktree-fix');
      setAutonomyLevel(config.policy.defaultAutonomyLevel || 'approve-before-release');
      setBaseBranch(config.dispatch.defaultWorktreeBase || 'HEAD');
      setTemplateId(config.dispatch.defaultPromptTemplateId || '');
      setExtraPrompt('');
    }

    let alive = true;
    setLoadingDetail(true);
    void window.agenti
      .getIssueDetail(selectedIssue.key)
      .then((res) => {
        if (!alive) return;
        if (res.ok && res.detail) setDetail(res.detail);
        else setDetail(null);
      })
      .finally(() => {
        if (alive) setLoadingDetail(false);
      });
    return () => {
      alive = false;
    };
  }, [selectedIssue?.key]);

  useEffect(() => {
    const svc = config.services.find((s) => s.id === serviceId);
    if (svc?.build.repoPath) {
      setRepoPath(svc.build.repoPath);
    }
  }, [serviceId, config.services]);

  useEffect(() => {
    if (!repoPath.trim()) {
      setBranches([]);
      return;
    }
    let alive = true;
    void window.agenti.listGitBranches(repoPath.trim()).then((res) => {
      if (!alive) return;
      if (res.ok && res.isGit) {
        setBranches(res.branches);
      } else {
        setBranches([]);
      }
    });
    return () => {
      alive = false;
    };
  }, [repoPath]);

  const handleSyncNow = async () => {
    setSyncing(true);
    setNotice(null);
    try {
      const res = await window.agenti.checkNow();
      if (res.ok) {
        setNotice({
          tone: 'success',
          text: `同步完成：当前 ${res.issueCount ?? 0} 条缺陷，检测到 ${res.changes ?? 0} 条变化。`,
        });
      } else {
        setNotice({ tone: 'error', text: res.error || '同步失败' });
      }
    } finally {
      setSyncing(false);
    }
  };

  const handleDispatch = async () => {
    if (!selectedIssue) return;
    setDispatching(true);
    setNotice(null);
    try {
      const res = await window.agenti.dispatchIssue({
        issueKey: selectedIssue.key,
        primaryServiceId: serviceId || undefined,
        repoPath: repoPath.trim() || undefined,
        agentId: agentId || undefined,
        mode,
        autonomyLevel,
        baseBranch: baseBranch.trim() || 'HEAD',
        promptTemplateId: templateId || undefined,
        extraPrompt: extraPrompt.trim() || undefined,
      });
      if (!res.ok || !res.task) {
        setNotice({ tone: 'error', text: res.error || '派发失败' });
        return;
      }
      onOpenTask(res.task.id);
    } finally {
      setDispatching(false);
    }
  };

  const parkedCount = Object.keys(parkedIssues).length;
  const activeTask = selectedIssue ? taskByIssueKey.get(selectedIssue.key) : undefined;
  const isParked = selectedIssue ? Boolean(parkedIssues[selectedIssue.key]) : false;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <div className="view-header">
        <div className="view-header-title">
          <Inbox size={18} />
          <h1>缺陷收件箱</h1>
          <StatusPill tone="accent">{visibleIssues.length} 条</StatusPill>
        </div>
        <div className="view-header-actions">
          <button
            type="button"
            className={`btn btn-sm ${showParkedOnly ? 'btn-primary' : ''}`}
            onClick={() => setShowParkedOnly((v) => !v)}
          >
            <PauseCircle size={13} /> 已挂起 ({parkedCount})
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={syncing}
            onClick={() => void handleSyncNow()}
          >
            <RefreshCw size={13} className={syncing ? 'spin' : ''} />
            {syncing ? '同步中...' : '立即同步'}
          </button>
        </div>
      </div>

      {config.sources.length === 0 ? (
        <EmptyState
          icon={<Inbox size={36} />}
          title="尚未配置缺陷来源"
          description="前往「缺陷来源」添加禅道、GitHub、GitLab 或 Webhook，或在「系统设置」中一键导入已有 BugPilot / Deploy 配置。"
          action={
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="btn btn-primary" onClick={() => onNavigate('sources')}>
                配置缺陷来源
              </button>
              <button type="button" className="btn" onClick={() => onNavigate('settings')}>
                一键导入旧配置
              </button>
            </div>
          }
        />
      ) : (
        <div className="split-container">
          {/* Left: Issue List */}
          <div className="split-list-pane">
            <div className="filter-bar">
              <div style={{ position: 'relative' }}>
                <Search
                  size={14}
                  style={{
                    position: 'absolute',
                    left: 9,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: 'var(--text-muted)',
                  }}
                />
                <input
                  className="input input-sm"
                  style={{ paddingLeft: 29 }}
                  placeholder="搜索编号、标题、指派人、模块..."
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
              <div className="filter-row">
                <select
                  className="select select-sm"
                  style={{ flex: 1 }}
                  value={sourceFilter}
                  onChange={(e) => setSourceFilter(e.target.value)}
                >
                  <option value="all">全部来源</option>
                  {config.sources.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
                <select
                  className="select select-sm"
                  style={{ flex: 1 }}
                  value={issueStatus}
                  onChange={(e) => setIssueStatus(e.target.value)}
                >
                  <option value="all">缺陷状态</option>
                  {statusOptions.map((st) => (
                    <option key={st} value={st}>
                      {formatIssueStatusLabel(st)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="filter-row">
                <select
                  className="select select-sm"
                  style={{ flex: 1 }}
                  value={priorityFilter}
                  onChange={(e) => setPriorityFilter(e.target.value)}
                >
                  <option value="all">全部优先级</option>
                  {priorityOptions.map((p) => (
                    <option key={p} value={p}>
                      P:{p}
                    </option>
                  ))}
                </select>
                <select
                  className="select select-sm"
                  style={{ flex: 1 }}
                  value={taskFilter}
                  onChange={(e) => setTaskFilter(e.target.value as typeof taskFilter)}
                >
                  <option value="all">全部处理态</option>
                  <option value="pending">待处理</option>
                  <option value="running">AI 处理中</option>
                  <option value="completed">已完成</option>
                </select>
                <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={hideClosed}
                    onChange={(e) => setHideClosed(e.target.checked)}
                  />
                  仅未解决
                </label>
              </div>
            </div>

            <div style={{ flex: 1, overflowY: 'auto' }}>
              {visibleIssues.length === 0 ? (
                <div style={{ padding: 28, textAlign: 'center', color: 'var(--text-muted)', fontSize: 12.5 }}>
                  当前筛选条件下暂无缺陷
                </div>
              ) : (
                visibleIssues.map((item) => {
                  const t = taskByIssueKey.get(item.key);
                  const active = selectedIssue?.key === item.key;
                  return (
                    <div
                      key={item.key}
                      className={`issue-card ${active ? 'active' : ''}`}
                      onClick={() => onSelectIssueKey(item.key)}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                        <span className="mono" style={{ fontSize: 11.5, color: 'var(--accent-text)', fontWeight: 650 }}>
                          #{item.externalId}
                        </span>
                        <div style={{ display: 'flex', gap: 4 }}>
                          <StatusPill tone="neutral">{item.priority || 'P'}</StatusPill>
                          {t && (
                            <StatusPill
                              tone={
                                t.status === 'waiting_approval'
                                  ? 'warn'
                                  : t.status === 'completed'
                                    ? 'success'
                                    : t.status === 'failed'
                                      ? 'danger'
                                      : 'accent'
                              }
                            >
                              {t.status === 'waiting_approval' ? '待审批' : t.status}
                            </StatusPill>
                          )}
                        </div>
                      </div>
                      <div style={{ fontWeight: 600, fontSize: 13, marginTop: 4, lineHeight: 1.4 }}>
                        {item.title}
                      </div>
                      <div style={{ display: 'flex', gap: 8, marginTop: 5, fontSize: 11.5, color: 'var(--text-muted)' }}>
                        <span>{item.sourceName}</span>
                        <span>· {item.assignee || '-'}</span>
                        <span>· {item.status}</span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Right: Issue Detail & Dispatch */}
          <div className="split-detail-pane">
            {notice && (
              <NoticeBanner tone={notice.tone} text={notice.text} onDismiss={() => setNotice(null)} />
            )}

            {!selectedIssue ? (
              <EmptyState title="选择一条缺陷查看详情" description="在左侧收件箱点击缺陷即可查看复现步骤、鉴权截图并派发给 AI 交付闭环。" />
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div className="card">
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
                        <StatusPill tone="accent">#{selectedIssue.externalId}</StatusPill>
                        <StatusPill>{selectedIssue.sourceName}</StatusPill>
                        <StatusPill>{selectedIssue.status}</StatusPill>
                        {selectedIssue.moduleTitle && <StatusPill>{selectedIssue.moduleTitle}</StatusPill>}
                      </div>
                      <h2 style={{ margin: 0, fontSize: 16, lineHeight: 1.4 }}>{selectedIssue.title}</h2>
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 5 }}>
                        指派给：{selectedIssue.assignee || '-'} · 提单人：{selectedIssue.openedBy || '-'} · 时间：{selectedIssue.openedDate || '-'}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0, flexWrap: 'wrap' }}>
                      {activeTask && (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={() => onOpenTask(activeTask.id)}
                        >
                          查看线程
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setHandoffAction('resolve')}
                      >
                        <CheckCircle2 size={13} /> 修复
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setHandoffAction('assign')}
                      >
                        <UserPlus size={13} /> 指派
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={async () => {
                          if (isParked) await window.agenti.unparkIssue(selectedIssue.key);
                          else await window.agenti.parkIssue({ issueKey: selectedIssue.key });
                        }}
                      >
                        <PauseCircle size={13} /> {isParked ? '恢复' : '挂起'}
                      </button>
                      {selectedIssue.webUrl && (
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={() => void window.agenti.openExternal(selectedIssue.webUrl)}
                          title="在浏览器打开原单"
                        >
                          <ExternalLink size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Quick Dispatch Card */}
                <div className="card">
                  <div className="card-header">
                    <div>
                      <h3 className="card-title">派发给 AI 交付闭环</h3>
                      <p className="card-desc">选择目标服务资产、AI 执行器与闭环策略，由 Agenti MCP 网关护航执行</p>
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={dispatching}
                      onClick={() => void handleDispatch()}
                    >
                      <Play size={13} />
                      {dispatching ? '启动中...' : '立即派发 AI'}
                    </button>
                  </div>

                  <div className="grid-3">
                    <div className="field">
                      <label className="field-label">绑定服务资产（可选）</label>
                      <select
                        className="select select-sm"
                        value={serviceId}
                        onChange={(e) => setServiceId(e.target.value)}
                      >
                        <option value="">按仓库路径或路由规则自动匹配</option>
                        {config.services.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name} ({s.stack})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="field">
                      <label className="field-label">AI 执行器</label>
                      <select
                        className="select select-sm"
                        value={agentId}
                        onChange={(e) => setAgentId(e.target.value)}
                      >
                        {config.agents.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name} ({a.kind})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="field">
                      <label className="field-label">闭环策略级别</label>
                      <select
                        className="select select-sm"
                        value={autonomyLevel}
                        onChange={(e) => setAutonomyLevel(e.target.value as AutonomyLevel)}
                      >
                        <option value="analyze-only">只读研判 (analyze-only)</option>
                        <option value="approve-before-push">修完待审 (approve-before-push)</option>
                        <option value="approve-before-release">发版前确认 (approve-before-release)</option>
                        <option value="full-auto">全自动闭环 (full-auto)</option>
                      </select>
                    </div>
                  </div>

                  <div className="grid-3" style={{ marginTop: 10 }}>
                    <div className="field">
                      <label className="field-label">代码仓库目录</label>
                      <div style={{ display: 'flex', gap: 5 }}>
                        <input
                          className="input input-sm"
                          placeholder="选择本地代码仓目录..."
                          value={repoPath}
                          onChange={(e) => setRepoPath(e.target.value)}
                        />
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={async () => {
                            const dir = await window.agenti.selectFolder();
                            if (dir) setRepoPath(dir);
                          }}
                        >
                          <FolderOpen size={13} />
                        </button>
                      </div>
                    </div>
                    <div className="field">
                      <label className="field-label">工作模式</label>
                      <select
                        className="select select-sm"
                        value={mode}
                        onChange={(e) => setMode(e.target.value as DispatchMode)}
                      >
                        <option value="worktree-fix">独立 Worktree 分支修复</option>
                        <option value="current-branch-fix">当前分支直接修复</option>
                        <option value="analyze-only">仅分析定位</option>
                      </select>
                    </div>
                    <div className="field">
                      <label className="field-label">
                        <GitBranch size={11} style={{ marginRight: 3 }} /> Worktree 基线分支
                      </label>
                      <input
                        className="input input-sm"
                        list="inbox-git-branches"
                        value={baseBranch}
                        onChange={(e) => setBaseBranch(e.target.value)}
                        placeholder="HEAD"
                      />
                      <datalist id="inbox-git-branches">
                        <option value="HEAD" />
                        {branches.map((b) => (
                          <option key={b.name} value={b.name} />
                        ))}
                      </datalist>
                    </div>
                  </div>

                  <div className="grid-2" style={{ marginTop: 10 }}>
                    <div className="field">
                      <label className="field-label">派发提示词模板</label>
                      <select
                        className="select select-sm"
                        value={templateId}
                        onChange={(e) => setTemplateId(e.target.value)}
                      >
                        {config.dispatch.promptTemplates.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="field">
                      <label className="field-label">补充指示（可选）</label>
                      <input
                        className="input input-sm"
                        placeholder="例如：优先排查导出接口并核对前端表格列"
                        value={extraPrompt}
                        onChange={(e) => setExtraPrompt(e.target.value)}
                      />
                    </div>
                  </div>
                </div>

                {/* Issue Description & Authenticated Screenshots */}
                <div className="card">
                  <div className="card-header">
                    <h3 className="card-title">缺陷详情与鉴权截图</h3>
                    {loadingDetail && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>加载中...</span>}
                  </div>
                  <pre
                    style={{
                      margin: 0,
                      whiteSpace: 'pre-wrap',
                      fontFamily: 'inherit',
                      fontSize: 13,
                      lineHeight: 1.65,
                      color: 'var(--text-primary)',
                    }}
                  >
                    {detail?.descriptionText || selectedIssue.description || '（无详细描述）'}
                  </pre>

                  {detail?.attachments && detail.attachments.length > 0 && (
                    <div style={{ marginTop: 14 }}>
                      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 8 }}>
                        <ImageIcon size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
                        附件与截图 ({detail.attachments.length})
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                        {detail.attachments.map((att, idx) => (
                          <div
                            key={idx}
                            style={{
                              width: 168,
                              borderRadius: 8,
                              border: '1px solid var(--border-subtle)',
                              overflow: 'hidden',
                              background: 'var(--bg-surface-2)',
                              cursor: 'pointer',
                            }}
                            onClick={() => {
                              if (att.previewDataUrl) setLightboxSrc(att.previewDataUrl);
                              else if (att.localPath) void window.agenti.openPath(att.localPath);
                              else if (att.url) void window.agenti.openExternal(att.url);
                            }}
                          >
                            {att.previewDataUrl ? (
                              <img
                                src={att.previewDataUrl}
                                alt={att.title}
                                style={{ width: '100%', height: 104, objectFit: 'cover', display: 'block' }}
                              />
                            ) : (
                              <div
                                style={{
                                  height: 104,
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  color: 'var(--text-muted)',
                                  fontSize: 12,
                                }}
                              >
                                点击打开附件
                              </div>
                            )}
                            <div
                              style={{
                                padding: '5px 8px',
                                fontSize: 11.5,
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                              title={att.localPath || att.title}
                            >
                              {att.title}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {detail?.activities && detail.activities.length > 0 && (
                    <div style={{ marginTop: 16, borderTop: '1px solid var(--border-subtle)', paddingTop: 12 }}>
                      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 8 }}>
                        历史流转记录 ({detail.activities.length})
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {detail.activities.slice(-8).map((act) => (
                          <div
                            key={act.id}
                            style={{
                              padding: '7px 10px',
                              borderRadius: 7,
                              background: 'var(--bg-surface-2)',
                              fontSize: 12,
                            }}
                          >
                            <div style={{ fontWeight: 600 }}>
                              {act.date} · {act.summary}
                            </div>
                            {act.comment && (
                              <div style={{ marginTop: 4, color: 'var(--text-secondary)', whiteSpace: 'pre-wrap' }}>
                                {act.comment}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {handoffAction && selectedIssue && (
        <IssueHandoffModal
          issue={selectedIssue}
          initialAction={handoffAction}
          taskId={activeTask?.id}
          workflowPrefs={workflowPrefs}
          onClose={() => setHandoffAction(null)}
          onCompleted={(msg) => setNotice({ tone: 'success', text: msg })}
          onDispatchedToTask={(tid) => onOpenTask(tid)}
        />
      )}

      {lightboxSrc && (
        <div
          className="modal-backdrop"
          style={{ zIndex: 1200 }}
          onClick={() => setLightboxSrc(null)}
        >
          <button
            type="button"
            className="btn btn-icon"
            style={{ position: 'fixed', top: 18, right: 22 }}
            onClick={() => setLightboxSrc(null)}
          >
            <X size={18} />
          </button>
          <img
            src={lightboxSrc}
            alt="预览大图"
            style={{ maxWidth: '92vw', maxHeight: '90vh', borderRadius: 10, boxShadow: 'var(--shadow-lg)' }}
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );
}
