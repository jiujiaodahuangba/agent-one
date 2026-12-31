import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  FileText,
  GitFork,
  History,
  Play,
  RefreshCw,
  Rocket,
  RotateCcw,
  Search,
  Terminal,
} from 'lucide-react';
import { formatStackLabel } from '../../shared/formatters';
import type {
  AgentiSnapshot,
  BackupEntry,
  DeployLogEntry,
  DeployPlan,
  ImpactAnalysisResult,
  ServiceInspectResult,
  ServiceRuntimeStatus,
  ServiceStack,
} from '../../shared/types';
import { ConfirmDialog, DeployStepper, EmptyState, NoticeBanner, StatusPill } from './UiPrimitives';

const STATUS_CACHE_TTL_MS = 5 * 60_000;
const STATUS_CHECK_CONCURRENCY = 3;

// Module-level status cache so leaving & re-entering the console within TTL reuses results cleanly
let cachedStatusMap: Record<string, ServiceRuntimeStatus> = {};
let cachedStatusErrorMap: Record<string, string> = {};
let cachedCheckedTs = 0;
let cachedLastCheckedAt = '';

function cleanRuntimeSummary(raw: string): string {
  return raw.replace(/^[\s\u{1F7E2}\u{1F534}\u{1F7E1}\u{26AA}\u{25CF}\u{25CB}\u{2022}]+/gu, '').trim();
}

export function ReleaseConsoleView({
  snapshot,
  onNavigate,
}: {
  snapshot: AgentiSnapshot;
  onNavigate: (tab: string) => void;
}) {
  const { config, recentDeployments } = snapshot;
  const [stackFilter, setStackFilter] = useState<'all' | ServiceStack>('all');
  const [showAllServices, setShowAllServices] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string>(config.services[0]?.id || '');

  const [statusMap, setStatusMap] = useState<Record<string, ServiceRuntimeStatus>>(() => ({ ...cachedStatusMap }));
  const [statusErrorMap, setStatusErrorMap] = useState<Record<string, string>>(() => ({ ...cachedStatusErrorMap }));
  const [checkingIds, setCheckingIds] = useState<Set<string>>(() => new Set());
  const [checkingAll, setCheckingAll] = useState(false);
  const [lastCheckedAt, setLastCheckedAt] = useState<string>(() => cachedLastCheckedAt);
  const [autoRefresh, setAutoRefresh] = useState<boolean>(
    () => localStorage.getItem('agenti-release-auto-refresh') !== '0',
  );
  const [inspectingLocal, setInspectingLocal] = useState(false);
  const mountedRef = useRef(true);
  const checkingAllRef = useRef(false);
  const servicesRef = useRef(config.services);
  servicesRef.current = config.services;

  const [inspectRes, setInspectRes] = useState<ServiceInspectResult | null>(null);
  const [planRes, setPlanRes] = useState<DeployPlan | null>(null);
  const [backups, setBackups] = useState<BackupEntry[]>([]);
  const [remoteLogs, setRemoteLogs] = useState<string>('');
  const [liveLogs, setLiveLogs] = useState<DeployLogEntry[]>([]);
  const [impactRes, setImpactRes] = useState<ImpactAnalysisResult | null>(null);

  const [skipBuild, setSkipBuild] = useState(false);
  const [skipHealthCheck, setSkipHealthCheck] = useState(false);
  const [busyAction, setBusyAction] = useState<string>('');
  const [activePanel, setActivePanel] = useState<'live' | 'inspect' | 'remote' | 'backups'>('live');
  const [listWidth, setListWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('agenti-release-list-w-v2') || 228);
    return Number.isFinite(saved) && saved >= 192 && saved <= 360 ? saved : 228;
  });
  const [draggingSplit, setDraggingSplit] = useState(false);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const draggingSplitRef = useRef(false);
  const [pendingRollbackBackup, setPendingRollbackBackup] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'info' | 'success' | 'warn' | 'error'; text: string } | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!draggingSplitRef.current || !splitContainerRef.current) return;
      const rect = splitContainerRef.current.getBoundingClientRect();
      const clamped = Math.max(192, Math.min(360, e.clientX - rect.left));
      setListWidth(clamped);
      localStorage.setItem('agenti-release-list-w-v2', String(clamped));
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

  const boundServicesCount = useMemo(
    () => config.services.filter((s) => Boolean(s.deploy?.serverId)).length,
    [config.services],
  );
  const hasUnboundServices = boundServicesCount > 0 && boundServicesCount < config.services.length;

  const filteredServices = useMemo(() => {
    const q = query.trim().toLowerCase();
    return config.services.filter((s) => {
      if (boundServicesCount > 0 && !showAllServices && !s.deploy?.serverId) return false;
      if (stackFilter !== 'all' && s.stack !== stackFilter) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        (s.displayName || '').toLowerCase().includes(q) ||
        (s.build.repoPath || '').toLowerCase().includes(q)
      );
    });
  }, [config.services, boundServicesCount, showAllServices, stackFilter, query]);

  const selectedService = useMemo(
    () => config.services.find((s) => s.id === selectedId) || filteredServices[0] || null,
    [config.services, selectedId, filteredServices],
  );

  useEffect(() => {
    return window.agenti.onDeployLog((payload) => {
      if (selectedService && payload.serviceId === selectedService.id) {
        setLiveLogs((prev) => [...prev.slice(-250), payload.entry]);
      }
    });
  }, [selectedService?.id]);

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [liveLogs.length]);

  const latestDeployment = useMemo(() => {
    if (!selectedService) return null;
    return recentDeployments.find((d) => d.serviceId === selectedService.id) || null;
  }, [recentDeployments, selectedService]);

  const checkSingleStatus = useCallback(async (serviceId: string, showNotice = false) => {
    if (!mountedRef.current) return;
    setCheckingIds((prev) => {
      const next = new Set(prev);
      next.add(serviceId);
      return next;
    });
    try {
      const res = await window.agenti.checkServiceStatus(serviceId);
      if (res.ok && res.status) {
        const cleanedStatus: ServiceRuntimeStatus = {
          ...res.status,
          summary: cleanRuntimeSummary(res.status.summary),
        };
        cachedStatusMap = { ...cachedStatusMap, [serviceId]: cleanedStatus };
        if (serviceId in cachedStatusErrorMap) {
          const nextErr = { ...cachedStatusErrorMap };
          delete nextErr[serviceId];
          cachedStatusErrorMap = nextErr;
        }
        if (!mountedRef.current) return;
        setStatusMap((prev) => ({ ...prev, [serviceId]: cleanedStatus }));
        setStatusErrorMap((prev) => {
          if (!(serviceId in prev)) return prev;
          const next = { ...prev };
          delete next[serviceId];
          return next;
        });
        if (showNotice) {
          setNotice({ tone: 'info', text: `${cleanedStatus.serviceName}: ${cleanedStatus.summary}` });
        }
      } else {
        const errMsg = res.error || '查询状态失败';
        cachedStatusErrorMap = { ...cachedStatusErrorMap, [serviceId]: errMsg };
        if (!mountedRef.current) return;
        setStatusErrorMap((prev) => ({ ...prev, [serviceId]: errMsg }));
        if (showNotice) setNotice({ tone: 'error', text: errMsg });
      }
    } catch (err) {
      const errMsg = (err as Error).message || '查询状态失败';
      cachedStatusErrorMap = { ...cachedStatusErrorMap, [serviceId]: errMsg };
      if (!mountedRef.current) return;
      setStatusErrorMap((prev) => ({ ...prev, [serviceId]: errMsg }));
      if (showNotice) setNotice({ tone: 'error', text: errMsg });
    } finally {
      if (mountedRef.current) {
        setCheckingIds((prev) => {
          const next = new Set(prev);
          next.delete(serviceId);
          return next;
        });
      }
    }
  }, []);

  const handleCheckAllStatus = useCallback(
    async (silent = false, targetIds?: string[]) => {
      if (checkingAllRef.current) return;
      const allDeployables = servicesRef.current.filter((s) => s.enabled && s.deploy);
      const deployables = targetIds
        ? allDeployables.filter((s) => targetIds.includes(s.id))
        : allDeployables;
      if (deployables.length === 0) return;

      checkingAllRef.current = true;
      if (mountedRef.current) {
        setCheckingAll(true);
        if (!silent) setNotice(null);
      }

      try {
        let cursor = 0;
        const workerCount = Math.min(STATUS_CHECK_CONCURRENCY, deployables.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (mountedRef.current) {
              const idx = cursor++;
              if (idx >= deployables.length) break;
              await checkSingleStatus(deployables[idx].id, false);
            }
          }),
        );
        const nowTs = Date.now();
        const formatted = new Date(nowTs).toLocaleTimeString('zh-CN', {
          hour12: false,
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        });
        if (!targetIds || targetIds.length === allDeployables.length) {
          cachedCheckedTs = nowTs;
        }
        cachedLastCheckedAt = formatted;
        if (mountedRef.current) {
          setLastCheckedAt(formatted);
        }
      } finally {
        checkingAllRef.current = false;
        if (mountedRef.current) setCheckingAll(false);
      }
    },
    [checkSingleStatus],
  );

  // Track mount lifetime
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Only probe on mount when cache is expired (5m TTL) or new uncached services appear
  const deployableKey = useMemo(
    () =>
      config.services
        .filter((s) => s.enabled && s.deploy)
        .map((s) => s.id)
        .join(','),
    [config.services],
  );

  useEffect(() => {
    if (!deployableKey) return;
    const isStale = Date.now() - cachedCheckedTs >= STATUS_CACHE_TTL_MS;
    if (isStale) {
      void handleCheckAllStatus(true);
      return;
    }
    const missingIds = deployableKey
      .split(',')
      .filter((id) => id && !cachedStatusMap[id] && !cachedStatusErrorMap[id]);
    if (missingIds.length > 0) {
      void handleCheckAllStatus(true, missingIds);
    }
  }, [deployableKey, handleCheckAllStatus]);

  // Background auto-refresh aligned to the 5-minute TTL cache
  useEffect(() => {
    if (!autoRefresh || !deployableKey) return;
    const timer = window.setInterval(() => {
      if (document.hidden || busyAction !== '') return;
      if (Date.now() - cachedCheckedTs >= STATUS_CACHE_TTL_MS) {
        void handleCheckAllStatus(true);
      }
    }, 30_000);

    const onVisible = () => {
      if (
        !document.hidden &&
        busyAction === '' &&
        Date.now() - cachedCheckedTs >= STATUS_CACHE_TTL_MS
      ) {
        void handleCheckAllStatus(true);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [autoRefresh, deployableKey, busyAction, handleCheckAllStatus]);

  // Auto-inspect local Git branch & dirty state when selecting a service (pure local, fast)
  useEffect(() => {
    if (!selectedService?.id) {
      setInspectRes(null);
      return;
    }
    let alive = true;
    setInspectingLocal(true);
    void window.agenti
      .inspectService(selectedService.id)
      .then((res) => {
        if (!alive) return;
        if (res.ok && res.inspect) setInspectRes(res.inspect);
        else setInspectRes(null);
      })
      .catch(() => {
        if (alive) setInspectRes(null);
      })
      .finally(() => {
        if (alive) setInspectingLocal(false);
      });
    return () => {
      alive = false;
    };
  }, [selectedService?.id]);

  const toggleAutoRefresh = () => {
    setAutoRefresh((prev) => {
      const next = !prev;
      localStorage.setItem('agenti-release-auto-refresh', next ? '1' : '0');
      if (next && Date.now() - cachedCheckedTs >= STATUS_CACHE_TTL_MS) {
        void handleCheckAllStatus(true);
      }
      return next;
    });
  };

  const handleInspect = async () => {
    if (!selectedService) return;
    setActivePanel('inspect');
    setBusyAction('inspect');
    setNotice(null);
    try {
      const res = await window.agenti.inspectService(selectedService.id);
      if (res.ok && res.inspect) setInspectRes(res.inspect);
      else setNotice({ tone: 'error', text: res.error || '体检失败' });
    } finally {
      setBusyAction('');
    }
  };

  const handleDryRun = async () => {
    if (!selectedService) return;
    setActivePanel('inspect');
    setBusyAction('dryrun');
    setNotice(null);
    try {
      const res = await window.agenti.dryRunDeploy(selectedService.id);
      if (res.ok && res.plan) setPlanRes(res.plan);
      else setNotice({ tone: 'error', text: res.error || '预演失败' });
    } finally {
      setBusyAction('');
    }
  };

  const handleDeploy = async () => {
    if (!selectedService) return;
    setActivePanel('live');
    setBusyAction('deploy');
    setLiveLogs([]);
    setNotice({ tone: 'info', text: `正在构建并发布 ${selectedService.name}...` });
    try {
      const res = await window.agenti.runDeploy({
        serviceId: selectedService.id,
        skipBuild,
        skipHealthCheck,
      });
      setNotice({
        tone: res.ok ? (res.warning ? 'warn' : 'success') : 'error',
        text: res.summary,
      });
      if (selectedService.deploy) {
        void checkSingleStatus(selectedService.id, false);
      }
    } finally {
      setBusyAction('');
    }
  };

  const handleCheckStatus = async () => {
    if (!selectedService) return;
    setBusyAction('status');
    try {
      await checkSingleStatus(selectedService.id, true);
    } finally {
      setBusyAction('');
    }
  };

  const handleFetchLogs = async () => {
    if (!selectedService) return;
    setActivePanel('remote');
    setBusyAction('logs');
    try {
      const res = await window.agenti.fetchServiceLogs({ serviceId: selectedService.id, lines: 150 });
      if (res.ok) setRemoteLogs(res.logs || '（日志为空）');
      else setNotice({ tone: 'error', text: res.error || '读取远端日志失败' });
    } finally {
      setBusyAction('');
    }
  };

  const handleListBackups = async () => {
    if (!selectedService) return;
    setActivePanel('backups');
    setBusyAction('backups');
    try {
      const res = await window.agenti.listServiceBackups(selectedService.id);
      if (res.ok && res.backups) setBackups(res.backups);
      else setNotice({ tone: 'error', text: res.error || '获取备份列表失败' });
    } finally {
      setBusyAction('');
    }
  };

  const executeRollback = async (backupName: string) => {
    if (!selectedService) return;
    setPendingRollbackBackup(null);
    setBusyAction('rollback');
    setNotice({ tone: 'info', text: `正在回滚 ${selectedService.name} → ${backupName}...` });
    try {
      const res = await window.agenti.rollbackService({
        serviceId: selectedService.id,
        backupName,
      });
      setNotice({ tone: res.ok ? 'success' : 'error', text: res.summary });
      if (selectedService.deploy) {
        void checkSingleStatus(selectedService.id, false);
      }
    } finally {
      setBusyAction('');
    }
  };

  const handleDetectImpact = async () => {
    setBusyAction('impact');
    try {
      const res = await window.agenti.detectImpact({});
      if (res.ok && res.impact) setImpactRes(res.impact);
      else setNotice({ tone: 'error', text: res.error || '影响扫描失败' });
    } finally {
      setBusyAction('');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <div className="view-header">
        <div className="view-header-title">
          <Rocket size={18} />
          <h1>发布控制台</h1>
          <StatusPill tone="accent">
            {boundServicesCount > 0 && !showAllServices
              ? `${boundServicesCount} 个已绑定服务`
              : `${config.services.length} 个服务`}
          </StatusPill>
        </div>
        <div className="view-header-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={busyAction === 'impact'}
            onClick={() => void handleDetectImpact()}
          >
            <GitFork size={13} /> {busyAction === 'impact' ? '扫描中...' : '扫描工作区影响'}
          </button>
          <button
            type="button"
            className={`btn btn-sm ${autoRefresh ? 'is-auto-on' : ''}`}
            title={
              autoRefresh
                ? `状态缓存 5 分钟，每 5 分钟自动刷新${lastCheckedAt ? `（上次检测：${lastCheckedAt}）` : ''}；点击暂停`
                : '点击开启每 5 分钟自动刷新（进入页面时优先命中缓存）'
            }
            onClick={toggleAutoRefresh}
          >
            <span className={`status-dot-inline ${autoRefresh ? 'ok' : 'off'}`} style={{ marginRight: 0 }} />
            <span>{autoRefresh ? (lastCheckedAt ? `缓存 5m · ${lastCheckedAt.slice(0, 5)}` : '自动刷新 (5m)') : '已暂停刷新'}</span>
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={checkingAll || config.services.length === 0}
            title="立即并发检测全部可发布服务状态"
            onClick={() => void handleCheckAllStatus(false)}
          >
            <RefreshCw size={13} className={checkingAll ? 'spin' : ''} />
            {checkingAll ? '检测中...' : '全部服务状态'}
          </button>
        </div>
      </div>

      {config.services.length === 0 ? (
        <EmptyState
          icon={<Rocket size={36} />}
          title="尚未配置可发布服务"
          description="前往「项目与服务」配置 Java/Maven、前端 Vue/React、Node 或自定义服务资产后即可在此一键构建发布与回滚。"
          action={
            <button type="button" className="btn btn-primary" onClick={() => onNavigate('assets')}>
              配置项目与服务
            </button>
          }
        />
      ) : (
        <div className="split-container" ref={splitContainerRef}>
          {/* Left: Services List */}
          <div className="split-list-pane release-list-pane" style={{ width: listWidth }}>
            <div className="filter-bar">
              <div style={{ position: 'relative' }}>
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
                  placeholder="搜索服务名或路径..."
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
              <div className="tabs release-stack-tabs">
                {(['all', 'maven', 'frontend', 'node', 'custom'] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    className={`tab-btn ${stackFilter === st ? 'active' : ''}`}
                    onClick={() => setStackFilter(st)}
                  >
                    {st === 'all' ? '全部' : st === 'maven' ? 'Java' : st === 'frontend' ? '前端' : st === 'node' ? 'Node' : '其他'}
                  </button>
                ))}
              </div>
              {hasUnboundServices && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11.5, color: 'var(--text-muted)' }}>
                  <span>
                    {showAllServices
                      ? `显示全部 ${config.services.length} 个（含未绑定）`
                      : `已限定服务器绑定 ${boundServicesCount} 个`}
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                    onClick={() => setShowAllServices((v) => !v)}
                  >
                    {showAllServices ? '仅看已绑定' : `显示全部 (${config.services.length})`}
                  </button>
                </div>
              )}
            </div>

            <div className="list-scroll release-service-list">
              {filteredServices.map((svc) => {
                const active = selectedService?.id === svc.id;
                const runtime = statusMap[svc.id];
                const errText = statusErrorMap[svc.id];
                const isChecking = checkingIds.has(svc.id);
                const dotCls = isChecking
                  ? 'pulse'
                  : runtime?.status === 'running'
                    ? 'ok'
                    : runtime?.status === 'degraded'
                      ? 'warn'
                      : runtime?.status === 'stopped' || errText
                        ? 'err'
                        : 'off';
                const subtitle = isChecking
                  ? '探测中...'
                  : runtime
                    ? runtime.summary
                    : errText
                      ? `探测失败：${errText}`
                      : svc.build.subModule || svc.deploy?.kind || 'library-only';
                return (
                  <button
                    key={svc.id}
                    type="button"
                    className={`release-service-row ${active ? 'active' : ''}`}
                    title={`${svc.displayName || svc.name}\n${svc.build.repoPath || ''}${svc.build.subModule ? ` / ${svc.build.subModule}` : ''}${runtime ? `\n${runtime.summary}` : errText ? `\n探测失败：${errText}` : ''}`}
                    onClick={() => {
                      setSelectedId(svc.id);
                      setInspectRes(null);
                      setPlanRes(null);
                      setBackups([]);
                      setRemoteLogs('');
                    }}
                  >
                    <div className="release-service-row-top">
                      <span className={`status-dot-inline ${dotCls}`} style={{ marginRight: 0, flexShrink: 0 }} />
                      <span className="release-service-name">{svc.displayName || svc.name}</span>
                      <span className={`release-stack-tag is-${svc.stack}`}>
                        {svc.stack === 'maven' ? 'java' : svc.stack}
                      </span>
                    </div>
                    <div className={`release-service-sub mono ${errText && !runtime ? 'is-err' : ''}`}>
                      {subtitle}
                    </div>
                  </button>
                );
              })}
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
              setListWidth(228);
              localStorage.setItem('agenti-release-list-w-v2', '228');
            }}
          />

          {/* Right: Release Operations */}
          <div className="split-detail-pane release-detail-pane">
            {notice && (
              <NoticeBanner tone={notice.tone} text={notice.text} onDismiss={() => setNotice(null)} />
            )}

            {impactRes && (
              <div className="card" style={{ marginBottom: 14 }}>
                <div className="card-header">
                  <div>
                    <h3 className="card-title">自动依赖与变更影响扫描</h3>
                    <p className="card-desc">{impactRes.summary}</p>
                  </div>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setImpactRes(null)}>
                    关闭
                  </button>
                </div>
                {impactRes.riskSignals.length > 0 && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                    {impactRes.riskSignals.map((sig) => (
                      <StatusPill key={sig} tone="warn">
                        风险：{sig}
                      </StatusPill>
                    ))}
                  </div>
                )}
                {impactRes.releasePlan.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {impactRes.releasePlan.map((step) => (
                      <div
                        key={step.serviceId}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          padding: '7px 10px',
                          borderRadius: 7,
                          background: 'var(--bg-surface-2)',
                          fontSize: 12.5,
                        }}
                      >
                        <span>
                          <strong>
                            {step.order}. {step.serviceName}
                          </strong>{' '}
                          <span style={{ color: 'var(--text-muted)' }}>({step.reason})</span>
                        </span>
                        <StatusPill tone={step.action === 'build-and-deploy' ? 'accent' : 'neutral'}>
                          {step.action}
                        </StatusPill>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {selectedService && (
              <div className="release-detail-stack">
                {/* Service Hero Cockpit Card */}
                <div className="card" style={{ flexShrink: 0 }}>
                  <div className="card-header" style={{ marginBottom: 10, alignItems: 'center', gap: 12 }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                        <h2 style={{ margin: 0, fontSize: 16 }}>
                          {selectedService.displayName || selectedService.name}
                        </h2>
                        <StatusPill tone="accent">{formatStackLabel(selectedService.stack)}</StatusPill>
                        <StatusPill>{selectedService.deploy?.kind || '仅本地构建'}</StatusPill>
                        {statusMap[selectedService.id] && (
                          <StatusPill
                            tone={
                              statusMap[selectedService.id].status === 'running'
                                ? 'success'
                                : statusMap[selectedService.id].status === 'degraded'
                                  ? 'warn'
                                  : statusMap[selectedService.id].status === 'stopped'
                                    ? 'danger'
                                    : 'neutral'
                            }
                          >
                            {statusMap[selectedService.id].status}
                          </StatusPill>
                        )}
                      </div>
                      <div
                        className="mono release-service-path"
                        title={`${selectedService.build.repoPath || ''}${selectedService.build.subModule ? ` / ${selectedService.build.subModule}` : ''}`}
                      >
                        {selectedService.build.repoPath || '（未绑定本地仓库路径）'}
                        {selectedService.build.subModule ? ` / ${selectedService.build.subModule}` : ''}
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, whiteSpace: 'nowrap' }}>
                      {selectedService.deploy && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busyAction !== ''}
                          onClick={() => void handleCheckStatus()}
                        >
                          <Activity size={13} /> 检查状态
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={busyAction !== ''}
                        onClick={() => void handleDeploy()}
                      >
                        <Play size={13} />
                        {busyAction === 'deploy'
                          ? '发布中...'
                          : selectedService.libraryOnly
                            ? '本地构建安装'
                            : '一键构建并发布'}
                      </button>
                    </div>
                  </div>

                  {/* Cockpit KPI Summary Strip (3 pure telemetry metrics) */}
                  <div className="cockpit-kpi-strip is-3col">
                    <div className="cockpit-kpi">
                      <div className="cockpit-kpi-label">运行态遥测</div>
                      <div
                        className="cockpit-kpi-value"
                        title={statusMap[selectedService.id]?.summary || statusErrorMap[selectedService.id]}
                      >
                        {checkingIds.has(selectedService.id)
                          ? '正在探测...'
                          : statusMap[selectedService.id]?.summary ||
                            (statusErrorMap[selectedService.id]
                              ? `探测失败：${statusErrorMap[selectedService.id]}`
                              : selectedService.deploy
                                ? '等待自动探测'
                                : '仅本地构建库')}
                      </div>
                    </div>
                    <div className="cockpit-kpi">
                      <div className="cockpit-kpi-label">本地分支与体检</div>
                      <div className="cockpit-kpi-value">
                        {inspectingLocal && !inspectRes
                          ? '检测中...'
                          : inspectRes
                            ? `${inspectRes.currentBranch || '-'} · ${inspectRes.isDirty ? `${inspectRes.dirtyFiles.length} 改动` : '干净'}`
                            : '未检测到本地仓库'}
                      </div>
                    </div>
                    <div className="cockpit-kpi">
                      <div className="cockpit-kpi-label">最近发版记录</div>
                      <div className="cockpit-kpi-value">
                        {latestDeployment
                          ? `${latestDeployment.status} · ${latestDeployment.action}`
                          : '暂无发版记录'}
                      </div>
                    </div>
                  </div>

                  {/* Compact Publish Options Row */}
                  <div className="release-options-row">
                    <span className="release-options-label">发布选项</span>
                    <label className="release-option-check">
                      <input type="checkbox" checked={skipBuild} onChange={(e) => setSkipBuild(e.target.checked)} />
                      跳过本地构建
                    </label>
                    <label className="release-option-check">
                      <input
                        type="checkbox"
                        checked={skipHealthCheck}
                        onChange={(e) => setSkipHealthCheck(e.target.checked)}
                      />
                      跳过启动健康校验
                    </label>
                  </div>

                  {latestDeployment && latestDeployment.steps.length > 0 && (
                    <DeployStepper
                      steps={latestDeployment.steps}
                      status={latestDeployment.status}
                      action={latestDeployment.action}
                      startedAt={latestDeployment.startedAt}
                      finishedAt={latestDeployment.finishedAt}
                    />
                  )}
                </div>

                {/* Tabbed Soft Glass Inspector Panel (fills remaining vertical space) */}
                <div className="card release-inspector-card">
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap',
                      marginBottom: 12,
                      flexShrink: 0,
                    }}
                  >
                    <div className="tabs">
                      <button
                        type="button"
                        className={`tab-btn ${activePanel === 'live' ? 'active' : ''}`}
                        onClick={() => setActivePanel('live')}
                      >
                        <Terminal size={12} /> 实时日志 {liveLogs.length > 0 ? `(${liveLogs.length})` : ''}
                      </button>
                      <button
                        type="button"
                        className={`tab-btn ${activePanel === 'inspect' ? 'active' : ''}`}
                        onClick={() => setActivePanel('inspect')}
                      >
                        <FileText size={12} /> 体检与预演
                      </button>
                      {selectedService.deploy && (
                        <>
                          <button
                            type="button"
                            className={`tab-btn ${activePanel === 'remote' ? 'active' : ''}`}
                            onClick={() => setActivePanel('remote')}
                          >
                            <Activity size={12} /> 远端日志
                          </button>
                          <button
                            type="button"
                            className={`tab-btn ${activePanel === 'backups' ? 'active' : ''}`}
                            onClick={() => setActivePanel('backups')}
                          >
                            <History size={12} /> 备份与回滚 {backups.length > 0 ? `(${backups.length})` : ''}
                          </button>
                        </>
                      )}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      {activePanel === 'live' && liveLogs.length > 0 && (
                        <button type="button" className="btn btn-sm btn-ghost" onClick={() => setLiveLogs([])}>
                          清空日志
                        </button>
                      )}
                      {activePanel === 'inspect' && (
                        <>
                          <button type="button" className="btn btn-sm" disabled={busyAction !== ''} onClick={() => void handleInspect()}>
                            <RefreshCw size={12} /> 本地体检
                          </button>
                          <button type="button" className="btn btn-sm" disabled={busyAction !== ''} onClick={() => void handleDryRun()}>
                            <FileText size={12} /> 预演计划
                          </button>
                        </>
                      )}
                      {activePanel === 'remote' && selectedService.deploy && (
                        <button type="button" className="btn btn-sm" disabled={busyAction !== ''} onClick={() => void handleFetchLogs()}>
                          <RefreshCw size={12} /> 拉取远端日志
                        </button>
                      )}
                      {activePanel === 'backups' && selectedService.deploy && (
                        <button type="button" className="btn btn-sm" disabled={busyAction !== ''} onClick={() => void handleListBackups()}>
                          <RefreshCw size={12} /> 刷新备份列表
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="release-inspector-body">
                  {activePanel === 'live' && (
                    liveLogs.length > 0 ? (
                      <div className="log-terminal mono release-log-fill">
                        {liveLogs.map((l) => (
                          <div
                            key={l.id}
                            style={{
                              color:
                                l.level === 'error'
                                  ? 'var(--danger)'
                                  : l.level === 'warn'
                                    ? 'var(--warn)'
                                    : l.level === 'success'
                                      ? 'var(--success)'
                                      : l.level === 'cmd'
                                        ? 'var(--accent-text)'
                                        : undefined,
                            }}
                          >
                            [{l.timestamp}] {l.text}
                          </div>
                        ))}
                        <div ref={logEndRef} />
                      </div>
                    ) : (
                      <div className="release-empty-fill">
                        <Terminal size={22} style={{ opacity: 0.4, color: 'var(--accent-text)' }} />
                        <span>暂无实时构建日志。点击右上角「一键构建并发布」后将在此实时流式输出 6 步构建与发版过程。</span>
                      </div>
                    )
                  )}

                  {activePanel === 'inspect' && (
                    <div className="grid-2">
                      <div
                        style={{
                          padding: 13,
                          borderRadius: 'var(--radius-md)',
                          background: 'var(--bg-surface-2)',
                          border: '1px solid var(--border-subtle)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                          <strong style={{ fontSize: 13 }}>本地仓库体检</strong>
                          {!inspectRes && (
                            <button type="button" className="btn btn-sm" disabled={busyAction !== ''} onClick={() => void handleInspect()}>
                              运行体检
                            </button>
                          )}
                        </div>
                        {inspectRes ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12.5 }}>
                            <div>分支：<strong>{inspectRes.currentBranch || '-'}</strong></div>
                            <div>工作区：{inspectRes.isDirty ? `脏 (${inspectRes.dirtyFiles.length} 个改动)` : '干净'}</div>
                            <div>最新提交：<span className="mono">{inspectRes.lastCommit || '-'}</span></div>
                            <div>产物：{inspectRes.latestArtifact ? inspectRes.latestArtifact.name : '暂无本地产物'}</div>
                            {inspectRes.warnings.map((w, i) => (
                              <NoticeBanner key={i} tone="warn" text={w} />
                            ))}
                          </div>
                        ) : (
                          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            检查本地 Git 分支、工作区改动及现有构建产物。
                          </div>
                        )}
                      </div>

                      <div
                        style={{
                          padding: 13,
                          borderRadius: 'var(--radius-md)',
                          background: 'var(--bg-surface-2)',
                          border: '1px solid var(--border-subtle)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                          <strong style={{ fontSize: 13 }}>
                            发布预演计划 {planRes ? `(${planRes.serverLabel})` : ''}
                          </strong>
                          {planRes ? (
                            <StatusPill tone={planRes.ready ? 'success' : 'danger'}>
                              {planRes.ready ? '就绪' : '缺配置'}
                            </StatusPill>
                          ) : (
                            <button type="button" className="btn btn-sm" disabled={busyAction !== ''} onClick={() => void handleDryRun()}>
                              生成预演
                            </button>
                          )}
                        </div>
                        {planRes ? (
                          <>
                            <ol style={{ margin: 0, paddingLeft: 18, fontSize: 12.25, lineHeight: 1.65 }}>
                              {planRes.steps.map((s, idx) => (
                                <li key={idx}>{s}</li>
                              ))}
                            </ol>
                            {planRes.warnings.map((w, i) => (
                              <div key={i} style={{ marginTop: 8 }}>
                                <NoticeBanner tone="warn" text={w} />
                              </div>
                            ))}
                          </>
                        ) : (
                          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            干跑预演构建命令、远端目录、备份与重启步骤（不会修改远端）。
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {activePanel === 'remote' && (
                    remoteLogs ? (
                      <pre className="log-terminal mono release-log-fill" style={{ margin: 0 }}>
                        {remoteLogs}
                      </pre>
                    ) : (
                      <div className="release-empty-fill">
                        <Activity size={22} style={{ opacity: 0.4, color: 'var(--accent-text)' }} />
                        <span>点击右上角「拉取远端日志」读取最近 150 行线上服务输出。</span>
                      </div>
                    )
                  )}

                  {activePanel === 'backups' && (
                    backups.length > 0 ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {backups.map((b) => (
                          <div
                            key={b.fullPath}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              padding: '9px 12px',
                              borderRadius: 'var(--radius-sm)',
                              background: 'var(--bg-surface-2)',
                              border: '1px solid var(--border-subtle)',
                              gap: 10,
                            }}
                          >
                            <div style={{ minWidth: 0 }}>
                              <div className="mono" style={{ fontSize: 12.5, fontWeight: 600 }}>
                                {b.name}
                              </div>
                              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                                {b.modifiedAt} {b.sizeBytes > 0 ? `· ${(b.sizeBytes / 1024 / 1024).toFixed(2)} MB` : ''}
                              </div>
                            </div>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busyAction !== ''}
                              onClick={() => setPendingRollbackBackup(b.name)}
                            >
                              <RotateCcw size={12} /> 回滚到此版
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="release-empty-fill">
                        <History size={22} style={{ opacity: 0.4, color: 'var(--accent-text)' }} />
                        <span>点击右上角「刷新备份列表」拉取远端可回滚的历史归档版本。</span>
                      </div>
                    )
                  )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {pendingRollbackBackup && selectedService && (
        <ConfirmDialog
          title={`回滚服务 ${selectedService.name}`}
          description={`确认将远端服务「${selectedService.name}」回滚至历史备份版本「${pendingRollbackBackup}」并自动执行重启与健康校验？`}
          confirmLabel="确认回滚"
          danger
          onCancel={() => setPendingRollbackBackup(null)}
          onConfirm={() => void executeRollback(pendingRollbackBackup)}
        />
      )}
    </div>
  );
}
