import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ExternalLink,
  FolderOpen,
  GitBranch,
  Image as ImageIcon,
  Inbox,
  Maximize2,
  Minimize2,
  PauseCircle,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  UserPlus,
  X,
} from 'lucide-react';
import { formatAutonomyLabel, formatModeShortLabel } from '../../shared/formatters';
import { buildMergedIssueTimeline, summarizeIssueTimeline } from '../../shared/issueTimeline';
import {
  collectIssueStatusOptions,
  collectPriorityOptions,
  filterIssues,
  formatIssueStatusLabel,
  isIssueOpen,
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
import { IssueTimelineCard } from './IssueTimelineCard';
import { EmptyState, ModalShell, NoticeBanner, StatusPill } from './UiPrimitives';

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
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [dispatchExpanded, setDispatchExpanded] = useState(false);
  const [listWidth, setListWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('agenti-inbox-list-w') || 352);
    return Number.isFinite(saved) && saved >= 260 && saved <= 520 ? saved : 352;
  });
  const [draggingSplit, setDraggingSplit] = useState(false);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const draggingSplitRef = useRef(false);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!draggingSplitRef.current || !splitContainerRef.current) return;
      const rect = splitContainerRef.current.getBoundingClientRect();
      const clamped = Math.max(260, Math.min(520, e.clientX - rect.left));
      setListWidth(clamped);
      localStorage.setItem('agenti-inbox-list-w', String(clamped));
    };
    const onUp = () => {
      if (draggingSplitRef.current) {
        draggingSplitRef.current = false;
        setDraggingSplit(false);
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  const [detail, setDetail] = useState<IssueDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [lightboxOriginalSize, setLightboxOriginalSize] = useState(false);
  const [parkModalOpen, setParkModalOpen] = useState(false);
  const [parkNote, setParkNote] = useState('');
  const [parkPreset, setParkPreset] = useState<'manual' | '1h' | 'tomorrow9' | 'monday9'>('manual');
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

  const selectedIssueTimeline = useMemo(
    () => (selectedIssue ? buildMergedIssueTimeline(selectedIssue.key, snapshot) : []),
    [selectedIssue?.key, snapshot.issueEvents, snapshot.tasks, snapshot.approvals, snapshot.recentDeployments],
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
  const parkedInfo = selectedIssue ? parkedIssues[selectedIssue.key] : undefined;
  const isParked = Boolean(parkedInfo);

  const previewableImages = useMemo(
    () => (detail?.attachments || []).filter((a) => Boolean(a.previewDataUrl)),
    [detail?.attachments],
  );

  useEffect(() => {
    if (lightboxIdx === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightboxIdx(null);
      } else if (e.key === 'ArrowLeft' && previewableImages.length > 1) {
        setLightboxIdx((prev) =>
          prev === null ? null : (prev - 1 + previewableImages.length) % previewableImages.length,
        );
      } else if (e.key === 'ArrowRight' && previewableImages.length > 1) {
        setLightboxIdx((prev) =>
          prev === null ? null : (prev + 1) % previewableImages.length,
        );
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxIdx, previewableImages.length]);

  const computeResumeAtIso = (preset: typeof parkPreset): string | null => {
    const now = new Date();
    if (preset === '1h') {
      return new Date(now.getTime() + 60 * 60 * 1000).toISOString();
    }
    if (preset === 'tomorrow9') {
      const d = new Date(now);
      d.setDate(d.getDate() + 1);
      d.setHours(9, 0, 0, 0);
      return d.toISOString();
    }
    if (preset === 'monday9') {
      const d = new Date(now);
      const day = d.getDay();
      const addDays = day === 0 ? 1 : 8 - day;
      d.setDate(d.getDate() + addDays);
      d.setHours(9, 0, 0, 0);
      return d.toISOString();
    }
    return null;
  };

  const hasActiveFilter =
    Boolean(query.trim()) ||
    sourceFilter !== 'all' ||
    issueStatus !== 'all' ||
    priorityFilter !== 'all' ||
    taskFilter !== 'all' ||
    !hideClosed;

  const secondaryFilterCount =
    (issueStatus !== 'all' ? 1 : 0) +
    (priorityFilter !== 'all' ? 1 : 0) +
    (taskFilter !== 'all' ? 1 : 0);

  const resetFilters = () => {
    setQuery('');
    setSourceFilter('all');
    setIssueStatus('all');
    setPriorityFilter('all');
    setTaskFilter('all');
    setHideClosed(true);
  };

  const renderFilterBar = (wide = false) => (
    <div className={wide ? 'inbox-empty-toolbar' : 'filter-bar'}>
      <div className={wide ? 'inbox-empty-toolbar-row' : undefined} style={wide ? undefined : { display: 'flex', gap: 6, alignItems: 'center' }}>
        <div style={{ position: 'relative', flex: 1, minWidth: wide ? 220 : undefined, maxWidth: wide ? 360 : undefined }}>
          <Search
            size={13}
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
            style={{ paddingLeft: 28 }}
            placeholder="搜索编号、标题、指派人..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {wide && (
          <>
            <select
              className="select select-sm"
              style={{ width: 170 }}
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
            <button
              type="button"
              className={`btn btn-sm ${hideClosed ? 'btn-primary' : ''}`}
              onClick={() => setHideClosed((v) => !v)}
              title="切换是否隐藏已解决/已关闭缺陷"
            >
              {hideClosed ? '仅未解决' : '含已关闭'}
            </button>
          </>
        )}
        <button
          type="button"
          className={`btn btn-sm ${filtersOpen || secondaryFilterCount > 0 ? 'btn-primary' : ''}`}
          title="展开高级筛选"
          onClick={() => setFiltersOpen((v) => !v)}
        >
          <SlidersHorizontal size={12} />
          {secondaryFilterCount > 0 ? `筛选 (${secondaryFilterCount})` : '筛选'}
        </button>
        {hasActiveFilter && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ padding: '0 6px' }}
            title="重置筛选条件"
            onClick={resetFilters}
          >
            <RotateCcw size={12} />
          </button>
        )}
      </div>

      {!wide && (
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
          <button
            type="button"
            className={`btn btn-sm ${hideClosed ? 'btn-primary' : ''}`}
            onClick={() => setHideClosed((v) => !v)}
            title="切换是否隐藏已解决/已关闭缺陷"
          >
            {hideClosed ? '仅未解决' : '含已关闭'}
          </button>
        </div>
      )}

      {filtersOpen && (
        <div className={wide ? 'filter-drawer is-wide' : 'filter-drawer'}>
          <select
            className="select select-sm"
            value={issueStatus}
            onChange={(e) => setIssueStatus(e.target.value)}
          >
            <option value="all">全部状态</option>
            {statusOptions.map((st) => (
              <option key={st} value={st}>
                {formatIssueStatusLabel(st)}
              </option>
            ))}
          </select>
          <select
            className="select select-sm"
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
            value={taskFilter}
            onChange={(e) => setTaskFilter(e.target.value as typeof taskFilter)}
          >
            <option value="all">处理状态</option>
            <option value="pending">待处理</option>
            <option value="running">AI 处理中</option>
            <option value="completed">已完成</option>
          </select>
        </div>
      )}
    </div>
  );

  const selectedServiceObj = useMemo(
    () => config.services.find((s) => s.id === serviceId) || null,
    [config.services, serviceId],
  );
  const selectedAgentObj = useMemo(
    () => config.agents.find((a) => a.id === agentId) || config.agents[0] || null,
    [config.agents, agentId],
  );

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
          description="前往「连接与记忆」或「设置 → 缺陷来源」添加禅道、GitHub、GitLab、自定义 REST 或 Webhook 后即可自动同步缺陷。"
          action={
            <button type="button" className="btn btn-primary" onClick={() => onNavigate('sources')}>
              配置缺陷来源
            </button>
          }
        />
      ) : visibleIssues.length === 0 && !selectedIssue ? (
        <div className="inbox-empty-layout">
          {renderFilterBar(true)}
          {notice && (
            <div style={{ padding: '12px 20px 0' }}>
              <NoticeBanner tone={notice.tone} text={notice.text} onDismiss={() => setNotice(null)} />
            </div>
          )}
          <EmptyState
            icon={<Inbox size={34} />}
            title={
              showParkedOnly
                ? '暂无已挂起缺陷'
                : hideClosed && issues.length > 0
                  ? '当前没有未解决缺陷'
                  : hasActiveFilter
                    ? '当前筛选条件下暂无缺陷'
                    : '暂无同步到的缺陷'
            }
            description={
              showParkedOnly
                ? '挂起后的缺陷会暂存在这里，避免打扰当前待办列表。'
                : hideClosed && issues.length > 0
                  ? `已同步 ${issues.length} 条缺陷，目前没有符合条件的未解决缺陷。`
                  : hasActiveFilter
                    ? '可以调整搜索关键词、来源或高级筛选条件后重试。'
                    : `已连接 ${config.sources.length} 个缺陷来源，可点击「立即同步」拉取最新数据。`
            }
            action={
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center', marginTop: 4 }}>
                {showParkedOnly && (
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowParkedOnly(false)}>
                    返回待办列表
                  </button>
                )}
                {!showParkedOnly && hideClosed && issues.length > 0 && (
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => setHideClosed(false)}>
                    显示全部（含已关闭）
                  </button>
                )}
                {!showParkedOnly && hasActiveFilter && (
                  <button type="button" className="btn btn-sm" onClick={resetFilters}>
                    <RotateCcw size={12} /> 重置筛选
                  </button>
                )}
                {!showParkedOnly && (
                  <button
                    type="button"
                    className={`btn btn-sm ${issues.length === 0 && !hasActiveFilter ? 'btn-primary' : ''}`}
                    disabled={syncing}
                    onClick={() => void handleSyncNow()}
                  >
                    <RefreshCw size={12} className={syncing ? 'spin' : ''} />
                    {syncing ? '同步中...' : '立即同步'}
                  </button>
                )}
              </div>
            }
          />
        </div>
      ) : (
        <div className="split-container" ref={splitContainerRef}>
          {/* Left: Issue List */}
          <div className="split-list-pane" style={{ width: listWidth }}>
            {renderFilterBar(false)}

            <div className="list-scroll">
              {visibleIssues.length === 0 ? (
                <div style={{ padding: 28, textAlign: 'center', color: 'var(--text-muted)', fontSize: 12.5 }}>
                  <div>当前筛选条件下暂无缺陷</div>
                  {hideClosed && issues.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ marginTop: 10 }}
                      onClick={() => setHideClosed(false)}
                    >
                      显示全部（含已解决 / 已关闭）
                    </button>
                  )}
                </div>
              ) : (
                visibleIssues.map((item) => {
                  const t = taskByIssueKey.get(item.key);
                  const active = selectedIssue?.key === item.key;
                  const openState = isIssueOpen(item);
                  const tlSummary = summarizeIssueTimeline(buildMergedIssueTimeline(item.key, snapshot));
                  return (
                    <div
                      key={item.key}
                      className={`issue-card ${active ? 'active' : ''} ${!openState ? 'closed-issue' : ''}`}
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
                      {(tlSummary.commits > 0 || tlSummary.deploys > 0 || tlSummary.resolved || tlSummary.assigned) && (
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 6 }}>
                          {tlSummary.commits > 0 && <StatusPill tone="purple">提交 {tlSummary.commits}</StatusPill>}
                          {tlSummary.deploys > 0 && <StatusPill tone="accent">发版 {tlSummary.deploys}</StatusPill>}
                          {tlSummary.resolved && <StatusPill tone="success">已修复</StatusPill>}
                          {!tlSummary.resolved && tlSummary.assigned && <StatusPill tone="purple">已指派</StatusPill>}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Draggable Split Resizer */}
          <div
            className={`pane-resizer ${draggingSplit ? 'dragging' : ''}`}
            title="拖拽调整列表宽度（双击恢复默认）"
            onMouseDown={() => {
              draggingSplitRef.current = true;
              setDraggingSplit(true);
            }}
            onDoubleClick={() => {
              setListWidth(352);
              localStorage.setItem('agenti-inbox-list-w', '352');
            }}
          />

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
                          if (isParked) {
                            await window.agenti.unparkIssue(selectedIssue.key);
                          } else {
                            setParkNote('');
                            setParkPreset('manual');
                            setParkModalOpen(true);
                          }
                        }}
                      >
                        <PauseCircle size={13} /> {isParked ? '恢复活跃' : '挂起'}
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
                  {parkedInfo && (
                    <div className="notice-banner warn" style={{ marginTop: 10, marginBottom: 0 }}>
                      <span>
                        已挂起{parkedInfo.note ? `：${parkedInfo.note}` : ''}
                        {parkedInfo.resumeAt
                          ? `（将于 ${new Date(parkedInfo.resumeAt).toLocaleString('zh-CN', { hour12: false })} 自动恢复）`
                          : '（手动恢复前暂停提醒与自动派发）'}
                      </span>
                    </div>
                  )}
                </div>

                {/* Compact Collapsible Soft Glass Dispatch Dock */}
                <div className="dispatch-dock">
                  <div className="dispatch-dock-bar">
                    <div className="dispatch-dock-summary">
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                          fontWeight: 650,
                          fontSize: 12.75,
                          color: 'var(--text-primary)',
                          marginRight: 2,
                        }}
                      >
                        <Sparkles size={14} style={{ color: 'var(--accent-text)' }} />
                        AI 交付闭环
                      </span>
                      <StatusPill tone="accent">
                        {selectedAgentObj ? selectedAgentObj.name : '默认执行器'}
                      </StatusPill>
                      <StatusPill tone={autonomyLevel === 'full-auto' ? 'success' : 'purple'}>
                        {formatAutonomyLabel(autonomyLevel)}
                      </StatusPill>
                      <StatusPill>{formatModeShortLabel(mode)}</StatusPill>
                      <StatusPill>
                        {selectedServiceObj
                          ? selectedServiceObj.displayName || selectedServiceObj.name
                          : repoPath
                            ? repoPath.split(/[\\/]/).filter(Boolean).pop() || '自动路由'
                            : '自动路由'}
                      </StatusPill>
                      {mode === 'worktree-fix' && baseBranch && (
                        <StatusPill>
                          <GitBranch size={10} /> {baseBranch}
                        </StatusPill>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setDispatchExpanded((v) => !v)}
                      >
                        {dispatchExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                        {dispatchExpanded ? '收起参数' : '调整参数'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        style={{ height: 31, padding: '0 14px' }}
                        disabled={dispatching}
                        onClick={() => void handleDispatch()}
                      >
                        <Play size={13} />
                        {dispatching ? '启动中...' : '立即派发 AI'}
                      </button>
                    </div>
                  </div>

                  {dispatchExpanded && (
                    <div className="dispatch-dock-form">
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
                  )}
                </div>

                {/* Per-Bug Lifecycle Timeline (dispatch -> commit/push -> deploy -> approval -> resolve/assign) */}
                <IssueTimelineCard
                  events={selectedIssueTimeline}
                  onOpenTask={onOpenTask}
                />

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
                              if (att.previewDataUrl) {
                                const pIdx = previewableImages.findIndex(
                                  (p) => p.previewDataUrl === att.previewDataUrl,
                                );
                                setLightboxOriginalSize(false);
                                setLightboxIdx(pIdx >= 0 ? pIdx : 0);
                              } else if (att.localPath) {
                                void window.agenti.openPath(att.localPath);
                              } else if (att.url) {
                                void window.agenti.openExternal(att.url);
                              }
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
          llmNotePolishReady={Boolean(
            config.llm?.enabled && config.llm?.enableForNotePolish && config.llm?.apiKey?.trim(),
          )}
          onClose={() => setHandoffAction(null)}
          onCompleted={(msg) => setNotice({ tone: 'success', text: msg })}
          onDispatchedToTask={(tid) => onOpenTask(tid)}
        />
      )}

      {parkModalOpen && selectedIssue && (
        <ModalShell
          title={`挂起缺陷 #${selectedIssue.externalId}`}
          subtitle="挂起期间将从活跃收件箱隐藏，并暂停状态变更提醒与自动派发"
          maxWidth={460}
          onClose={() => setParkModalOpen(false)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setParkModalOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={async () => {
                  await window.agenti.parkIssue({
                    issueKey: selectedIssue.key,
                    note: parkNote.trim() || undefined,
                    resumeAt: computeResumeAtIso(parkPreset),
                  });
                  setParkModalOpen(false);
                }}
              >
                确认挂起
              </button>
            </>
          }
        >
          <div className="field">
            <label className="field-label">自动恢复时间</label>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {(
                [
                  ['manual', '手动恢复'],
                  ['1h', '1 小时后'],
                  ['tomorrow9', '明天 09:00'],
                  ['monday9', '下周一 09:00'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`btn btn-sm ${parkPreset === key ? 'btn-primary' : ''}`}
                  onClick={() => setParkPreset(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <label className="field-label">挂起原因备注（可选）</label>
            <input
              className="input input-sm"
              placeholder="例如：等待前端联调 / 下个迭代处理"
              value={parkNote}
              onChange={(e) => setParkNote(e.target.value)}
            />
          </div>
        </ModalShell>
      )}

      {lightboxIdx !== null && previewableImages[lightboxIdx] && (
        <div
          className="modal-backdrop"
          style={{ zIndex: 1200, flexDirection: 'column', gap: 10 }}
          onClick={() => setLightboxIdx(null)}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '6px 12px',
              borderRadius: 99,
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--shadow-md)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <span style={{ fontSize: 12.5, fontWeight: 600, maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {previewableImages[lightboxIdx].title} ({lightboxIdx + 1}/{previewableImages.length})
            </span>
            {previewableImages.length > 1 && (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    setLightboxIdx(
                      (lightboxIdx - 1 + previewableImages.length) % previewableImages.length,
                    )
                  }
                >
                  <ChevronLeft size={13} />
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setLightboxIdx((lightboxIdx + 1) % previewableImages.length)}
                >
                  <ChevronRight size={13} />
                </button>
              </>
            )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setLightboxOriginalSize((v) => !v)}
            >
              {lightboxOriginalSize ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              {lightboxOriginalSize ? '适应窗口' : '1:1 原尺寸'}
            </button>
            {previewableImages[lightboxIdx].localPath && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void window.agenti.openPath(previewableImages[lightboxIdx].localPath!)}
              >
                <FolderOpen size={12} /> 系统打开
              </button>
            )}
            {previewableImages[lightboxIdx].url && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void window.agenti.openExternal(previewableImages[lightboxIdx].url!)}
              >
                <ExternalLink size={12} /> 原链接
              </button>
            )}
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setLightboxIdx(null)}>
              <X size={14} />
            </button>
          </div>

          <div
            style={{
              maxWidth: '94vw',
              maxHeight: '84vh',
              overflow: 'auto',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <img
              src={previewableImages[lightboxIdx].previewDataUrl}
              alt={previewableImages[lightboxIdx].title}
              style={
                lightboxOriginalSize
                  ? { borderRadius: 8, boxShadow: 'var(--shadow-lg)' }
                  : { maxWidth: '92vw', maxHeight: '82vh', borderRadius: 10, boxShadow: 'var(--shadow-lg)' }
              }
            />
          </div>
        </div>
      )}
    </div>
  );
}
