import React, { useEffect, useMemo, useRef, useState } from 'react';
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
import { ConfirmDialog, EmptyState, NoticeBanner, StatusPill } from './UiPrimitives';

export function ReleaseConsoleView({
  snapshot,
  onNavigate,
}: {
  snapshot: AgentiSnapshot;
  onNavigate: (tab: string) => void;
}) {
  const { config, recentDeployments } = snapshot;
  const [stackFilter, setStackFilter] = useState<'all' | ServiceStack>('all');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string>(config.services[0]?.id || '');

  const [statusMap, setStatusMap] = useState<Record<string, ServiceRuntimeStatus>>({});
  const [checkingAll, setCheckingAll] = useState(false);

  const [inspectRes, setInspectRes] = useState<ServiceInspectResult | null>(null);
  const [planRes, setPlanRes] = useState<DeployPlan | null>(null);
  const [backups, setBackups] = useState<BackupEntry[]>([]);
  const [remoteLogs, setRemoteLogs] = useState<string>('');
  const [liveLogs, setLiveLogs] = useState<DeployLogEntry[]>([]);
  const [impactRes, setImpactRes] = useState<ImpactAnalysisResult | null>(null);

  const [skipBuild, setSkipBuild] = useState(false);
  const [skipHealthCheck, setSkipHealthCheck] = useState(false);
  const [busyAction, setBusyAction] = useState<string>('');
  const [pendingRollbackBackup, setPendingRollbackBackup] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'info' | 'success' | 'warn' | 'error'; text: string } | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);

  const filteredServices = useMemo(() => {
    const q = query.trim().toLowerCase();
    return config.services.filter((s) => {
      if (stackFilter !== 'all' && s.stack !== stackFilter) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        (s.displayName || '').toLowerCase().includes(q) ||
        (s.build.repoPath || '').toLowerCase().includes(q)
      );
    });
  }, [config.services, stackFilter, query]);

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

  const handleCheckAllStatus = async () => {
    setCheckingAll(true);
    setNotice(null);
    try {
      const deployables = config.services.filter((s) => s.enabled && s.deploy);
      await Promise.all(
        deployables.map(async (svc) => {
          const res = await window.agenti.checkServiceStatus(svc.id);
          if (res.ok && res.status) {
            setStatusMap((prev) => ({ ...prev, [svc.id]: res.status! }));
          }
        }),
      );
    } finally {
      setCheckingAll(false);
    }
  };

  const handleInspect = async () => {
    if (!selectedService) return;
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
    } finally {
      setBusyAction('');
    }
  };

  const handleCheckStatus = async () => {
    if (!selectedService) return;
    setBusyAction('status');
    try {
      const res = await window.agenti.checkServiceStatus(selectedService.id);
      if (res.ok && res.status) {
        setStatusMap((prev) => ({ ...prev, [selectedService.id]: res.status! }));
        setNotice({ tone: 'info', text: `${selectedService.name}: ${res.status.summary}` });
      } else {
        setNotice({ tone: 'error', text: res.error || '查询状态失败' });
      }
    } finally {
      setBusyAction('');
    }
  };

  const handleFetchLogs = async () => {
    if (!selectedService) return;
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
          <StatusPill tone="accent">{config.services.length} 个服务</StatusPill>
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
            className="btn btn-sm"
            disabled={checkingAll || config.services.length === 0}
            onClick={() => void handleCheckAllStatus()}
          >
            <Activity size={13} /> {checkingAll ? '体检中...' : '全部服务状态'}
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
        <div className="split-container">
          {/* Left: Services List */}
          <div className="split-list-pane" style={{ width: 340 }}>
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
                  placeholder="搜索服务名或仓库路径..."
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
              <div className="filter-row">
                {(['all', 'maven', 'frontend', 'node', 'custom'] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    className={`btn btn-sm ${stackFilter === st ? 'btn-primary' : ''}`}
                    onClick={() => setStackFilter(st)}
                  >
                    {st === 'all' ? '全部' : st === 'maven' ? 'Java' : st === 'frontend' ? '前端' : st === 'node' ? 'Node' : '自定义'}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ flex: 1, overflowY: 'auto' }}>
              {filteredServices.map((svc) => {
                const active = selectedService?.id === svc.id;
                const runtime = statusMap[svc.id];
                const dotCls =
                  runtime?.status === 'running'
                    ? 'ok'
                    : runtime?.status === 'degraded'
                      ? 'warn'
                      : 'off';
                return (
                  <div
                    key={svc.id}
                    className={`issue-card ${active ? 'active' : ''}`}
                    onClick={() => {
                      setSelectedId(svc.id);
                      setInspectRes(null);
                      setPlanRes(null);
                      setBackups([]);
                      setRemoteLogs('');
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', fontWeight: 600, fontSize: 13 }}>
                        <span className={`status-dot-inline ${dotCls}`} />
                        {svc.displayName || svc.name}
                      </div>
                      <StatusPill tone={svc.stack === 'frontend' ? 'purple' : svc.stack === 'node' ? 'success' : 'accent'}>
                        {svc.stack}
                      </StatusPill>
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 4 }} className="mono">
                      {svc.deploy?.kind || 'library-only'} {svc.build.subModule ? `· ${svc.build.subModule}` : ''}
                    </div>
                    {runtime && (
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 3 }}>
                        {runtime.summary}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Right: Release Operations */}
          <div className="split-detail-pane">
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
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div className="card">
                  <div className="card-header">
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <h2 style={{ margin: 0, fontSize: 16 }}>{selectedService.displayName || selectedService.name}</h2>
                        <StatusPill tone="accent">{formatStackLabel(selectedService.stack)}</StatusPill>
                        <StatusPill>{selectedService.deploy?.kind || '仅本地构建'}</StatusPill>
                      </div>
                      <div className="mono" style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                        {selectedService.build.repoPath || '（未绑定本地仓库路径）'}
                        {selectedService.build.subModule ? ` / ${selectedService.build.subModule}` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busyAction !== ''}
                      onClick={() => void handleDeploy()}
                    >
                      <Play size={13} />
                      {busyAction === 'deploy' ? '发布中...' : selectedService.libraryOnly ? '本地构建安装' : '一键构建并发布'}
                    </button>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                    <button type="button" className="btn btn-sm" disabled={busyAction !== ''} onClick={() => void handleInspect()}>
                      <RefreshCw size={13} /> 本地仓库体检
                    </button>
                    <button type="button" className="btn btn-sm" disabled={busyAction !== ''} onClick={() => void handleDryRun()}>
                      <FileText size={13} /> 预演发布计划
                    </button>
                    {selectedService.deploy && (
                      <>
                        <button type="button" className="btn btn-sm" disabled={busyAction !== ''} onClick={() => void handleCheckStatus()}>
                          <Activity size={13} /> 远端状态
                        </button>
                        <button type="button" className="btn btn-sm" disabled={busyAction !== ''} onClick={() => void handleFetchLogs()}>
                          <Terminal size={13} /> 远端日志
                        </button>
                        <button type="button" className="btn btn-sm" disabled={busyAction !== ''} onClick={() => void handleListBackups()}>
                          <History size={13} /> 备份与回滚
                        </button>
                      </>
                    )}
                    <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, marginLeft: 'auto' }}>
                      <input type="checkbox" checked={skipBuild} onChange={(e) => setSkipBuild(e.target.checked)} />
                      跳过构建
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={skipHealthCheck}
                        onChange={(e) => setSkipHealthCheck(e.target.checked)}
                      />
                      跳过健康校验
                    </label>
                  </div>

                  {latestDeployment && latestDeployment.steps.length > 0 && (
                    <div style={{ marginTop: 12 }}>
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)', fontWeight: 600 }}>
                        最近发版进度（{latestDeployment.status}）
                      </div>
                      <div className="step-track">
                        {latestDeployment.steps.map((st) => (
                          <div key={st.id} className={`step-chip ${st.status}`}>
                            <div style={{ fontWeight: 600 }}>{st.label}</div>
                            {st.message && (
                              <div style={{ fontSize: 11, opacity: 0.85, marginTop: 2 }}>{st.message}</div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {inspectRes && (
                  <div className="card">
                    <h3 className="card-title" style={{ marginBottom: 8 }}>本地体检结果</h3>
                    <div className="grid-2" style={{ fontSize: 12.5 }}>
                      <div>分支：<strong>{inspectRes.currentBranch || '-'}</strong></div>
                      <div>工作区：{inspectRes.isDirty ? `脏 (${inspectRes.dirtyFiles.length} 个改动)` : '干净'}</div>
                      <div>最新提交：<span className="mono">{inspectRes.lastCommit || '-'}</span></div>
                      <div>
                        产物：{inspectRes.latestArtifact ? inspectRes.latestArtifact.name : '暂无本地产物'}
                      </div>
                    </div>
                    {inspectRes.warnings.length > 0 && (
                      <div style={{ marginTop: 8 }}>
                        {inspectRes.warnings.map((w, i) => (
                          <NoticeBanner key={i} tone="warn" text={w} />
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {planRes && (
                  <div className="card">
                    <div className="card-header">
                      <h3 className="card-title">发布预演计划（{planRes.serverLabel}）</h3>
                      <StatusPill tone={planRes.ready ? 'success' : 'danger'}>
                        {planRes.ready ? '就绪' : '缺少必要配置'}
                      </StatusPill>
                    </div>
                    <ol style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, lineHeight: 1.7 }}>
                      {planRes.steps.map((s, idx) => (
                        <li key={idx}>{s}</li>
                      ))}
                    </ol>
                    {planRes.warnings.map((w, i) => (
                      <NoticeBanner key={i} tone="warn" text={w} />
                    ))}
                  </div>
                )}

                {liveLogs.length > 0 && (
                  <div className="card">
                    <div className="card-header">
                      <h3 className="card-title">实时构建与发布日志</h3>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setLiveLogs([])}>
                        清空
                      </button>
                    </div>
                    <div className="log-terminal mono">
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
                  </div>
                )}

                {remoteLogs && (
                  <div className="card">
                    <div className="card-header">
                      <h3 className="card-title">远端服务日志</h3>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setRemoteLogs('')}>
                        收起
                      </button>
                    </div>
                    <pre className="log-terminal mono" style={{ margin: 0 }}>
                      {remoteLogs}
                    </pre>
                  </div>
                )}

                {backups.length > 0 && (
                  <div className="card">
                    <h3 className="card-title" style={{ marginBottom: 10 }}>
                      历史备份 ({backups.length})
                    </h3>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {backups.map((b) => (
                        <div
                          key={b.fullPath}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            padding: '8px 10px',
                            borderRadius: 7,
                            background: 'var(--bg-surface-2)',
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
                  </div>
                )}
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
