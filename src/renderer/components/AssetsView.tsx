import { useEffect, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Boxes,
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  FolderOpen,
  GitFork,
  Globe,
  KeyRound,
  Plus,
  RefreshCw,
  Save,
  Search,
  Server,
  SlidersHorizontal,
  Trash2,
  Wifi,
  X,
} from 'lucide-react';
import { formatAutonomyLabel, formatStackLabel } from '../../shared/formatters';
import type {
  AgentiSnapshot,
  AppConfig,
  AutonomyLevel,
  DatabaseConnectionConfig,
  DatabaseKind,
  DependencyEdge,
  DeployTargetKind,
  DeployTargetSpec,
  DispatchMode,
  EnvVarEntry,
  ProjectEnvProfile,
  RoutePolicyRule,
  ServerConnectionConfig,
  ServiceAsset,
  ServiceEndpointConfig,
  ServiceStack,
} from '../../shared/types';
import { ConfirmDialog, NoticeBanner, StatusPill, ToggleSwitch } from './UiPrimitives';

type AssetsTab = 'services' | 'servers' | 'graph' | 'routes' | 'envs';

const DB_KINDS: Array<{ value: DatabaseKind; label: string }> = [
  { value: 'mysql', label: 'MySQL' },
  { value: 'postgresql', label: 'PostgreSQL' },
  { value: 'redis', label: 'Redis' },
  { value: 'mongodb', label: 'MongoDB' },
  { value: 'sqlite', label: 'SQLite' },
  { value: 'mssql', label: 'SQL Server' },
  { value: 'oracle', label: 'Oracle' },
  { value: 'other', label: '其他' },
];

function ensureDeploySpecForKind(
  current: DeployTargetSpec | undefined,
  kind: DeployTargetKind,
  defaultServerId: string,
): DeployTargetSpec {
  const base: DeployTargetSpec = {
    kind,
    serverId: current?.serverId || defaultServerId,
    enableBackup: current?.enableBackup ?? true,
    keepBackups: current?.keepBackups ?? 5,
    verifyMd5: current?.verifyMd5 ?? true,
    dockerStartSh: current?.dockerStartSh,
    sshStaticWeb: current?.sshStaticWeb,
    nodeRuntime: current?.nodeRuntime,
    customScript: current?.customScript,
  };

  if (kind === 'docker-start-sh' && !base.dockerStartSh) {
    base.dockerStartSh = {
      containerName: '',
      startShPath: '/data/webapps/start.sh',
      baseDir: '/data/webapps',
      jarDir: '/data/webapps/jars',
      logDir: '/data/webapps/logs',
      serviceName: '',
      jarName: '',
      port: 8080,
      preCheck: true,
      startupKeyword: 'Started ',
      startupTimeoutSec: 120,
    };
  } else if (kind === 'ssh-static-web' && !base.sshStaticWeb) {
    base.sshStaticWeb = {
      remoteDeployDir: '/data/nginx/html/app',
      backupBaseDir: '/data/nginx/releases/app',
      useSymlinkSwitch: true,
      reloadCommand: 'nginx -t && nginx -s reload',
      healthCheckUrl: '',
    };
  } else if (kind === 'node-runtime' && !base.nodeRuntime) {
    base.nodeRuntime = {
      runtime: 'pm2',
      remoteAppDir: '/data/apps/node-service',
      serviceOrContainerName: 'node-service',
      installProdDeps: false,
      restartCommand: 'pm2 reload node-service',
      port: 3000,
    };
  } else if (kind === 'custom-script' && !base.customScript) {
    base.customScript = {
      remoteTempDir: '/tmp/agent-one-deploy',
      target: 'host',
      scriptContent: '#!/usr/bin/env bash\nset -e\necho "Deploying {{ARTIFACT_PATH}}"',
    };
  }

  return base;
}

export function AssetsView({
  snapshot,
  onSaveConfig,
}: {
  snapshot: AgentiSnapshot;
  onSaveConfig: (next: AppConfig) => Promise<boolean>;
}) {
  const [tab, setTab] = useState<AssetsTab>('services');
  const [draft, setDraft] = useState<AppConfig>(snapshot.config);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'info' | 'success' | 'warn' | 'error'; text: string } | null>(null);
  const [edges, setEdges] = useState<DependencyEdge[]>([]);
  const [syncContainer, setSyncContainer] = useState('');
  const [syncStartShPath, setSyncStartShPath] = useState('/data/webapps/start.sh');
  const [syncServerId, setSyncServerId] = useState(snapshot.config.servers[0]?.id || '');

  const [searchQuery, setSearchQuery] = useState('');
  const [serviceBindFilter, setServiceBindFilter] = useState<'all' | 'bound' | 'unbound'>('all');
  const [confirmCleanUnbound, setConfirmCleanUnbound] = useState(false);
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const [advancedOpen, setAdvancedOpen] = useState<Record<string, boolean>>({});
  const [repoBranchesMap, setRepoBranchesMap] = useState<Record<string, string[]>>({});

  useEffect(() => {
    if (!dirty) setDraft(snapshot.config);
  }, [snapshot.config, dirty]);

  useEffect(() => {
    if (tab === 'graph') {
      void window.agenti.getDependencyGraph().then((res) => {
        if (res.ok) setEdges(res.edges);
      });
    }
  }, [tab, snapshot.config.services]);

  const mutate = (updater: (cfg: AppConfig) => AppConfig) => {
    setDraft((prev) => updater(prev));
    setDirty(true);
  };

  const isCardExpanded = (id: string, totalCount: number) => {
    if (id in expandedOverrides) return expandedOverrides[id];
    return totalCount <= 3;
  };

  const toggleCardExpanded = (id: string, totalCount: number) => {
    const current = isCardExpanded(id, totalCount);
    setExpandedOverrides((prev) => ({ ...prev, [id]: !current }));
  };

  const setAllForTab = (open: boolean) => {
    const ids =
      tab === 'services'
        ? draft.services.map((s) => s.id)
        : tab === 'routes'
          ? draft.rules.map((r) => r.id)
          : tab === 'envs'
            ? draft.environments.map((e) => e.id)
            : [];
    if (ids.length === 0) return;
    setExpandedOverrides((prev) => {
      const next = { ...prev };
      for (const id of ids) next[id] = open;
      return next;
    });
  };

  const loadBranchesForRepo = async (repoPath: string) => {
    const trimmed = repoPath.trim();
    if (!trimmed || repoBranchesMap[trimmed]) return;
    const res = await window.agenti.listGitBranches(trimmed);
    if (res.ok && res.isGit) {
      setRepoBranchesMap((prev) => ({
        ...prev,
        [trimmed]: res.branches.map((b) => b.name),
      }));
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const ok = await onSaveConfig(draft);
      if (ok) {
        setDirty(false);
        setNotice({ tone: 'success', text: '项目与服务资产配置已保存。' });
      }
    } finally {
      setSaving(false);
    }
  };

  const addServer = () => {
    const srv: ServerConnectionConfig = {
      id: `srv-${Date.now().toString(36)}`,
      name: `测试服务器 ${draft.servers.length + 1}`,
      host: '',
      port: 22,
      username: 'root',
      authType: 'privateKey',
      privateKeyPath: '',
      privateKeyPassphrase: '',
      timeoutSec: 20,
      remoteTempDir: '/tmp/agent-one-deploy',
      notes: '',
    };
    mutate((c) => ({ ...c, servers: [...c.servers, srv] }));
  };

  const addService = (stack: ServiceStack) => {
    const defaultTargetKind: DeployTargetKind =
      stack === 'maven'
        ? 'docker-start-sh'
        : stack === 'frontend'
          ? 'ssh-static-web'
          : stack === 'node'
            ? 'node-runtime'
            : 'custom-script';
    const defaultServerId = draft.servers[0]?.id || '';
    const id = `svc-${Date.now().toString(36)}`;
    const svc: ServiceAsset = {
      id,
      name: `${stack}-service-${draft.services.length + 1}`,
      enabled: true,
      stack,
      build: {
        stack,
        repoPath: '',
        ...(stack === 'maven'
          ? { maven: { args: 'clean package -DskipTests', installLocallyWhenDep: true } }
          : {}),
        ...(stack === 'frontend'
          ? { node: { packageManager: 'auto', buildCommand: 'build', outputDir: 'dist' } }
          : {}),
        ...(stack === 'node'
          ? { node: { packageManager: 'auto', buildCommand: 'build', outputDir: 'dist' } }
          : {}),
        ...(stack === 'custom' ? { custom: { buildCommand: '', artifactPath: '' } } : {}),
      },
      deploy: ensureDeploySpecForKind(undefined, defaultTargetKind, defaultServerId),
    };
    setExpandedOverrides((prev) => ({ ...prev, [id]: true }));
    mutate((c) => ({ ...c, services: [svc, ...c.services] }));
  };

  const handleSyncStartSh = async () => {
    const sid = syncServerId || draft.servers[0]?.id;
    if (!sid || !syncContainer.trim()) {
      setNotice({ tone: 'warn', text: '请先选择服务器并填写容器名称' });
      return;
    }
    const res = await window.agenti.syncStartShServices({
      serverId: sid,
      containerName: syncContainer.trim(),
      startShPath: syncStartShPath.trim(),
    });
    if (!res.ok || !res.services) {
      setNotice({ tone: 'error', text: res.error || '同步 start.sh 失败' });
      return;
    }
    const existing = new Set(draft.services.map((s) => s.name.toLowerCase()));
    const added: ServiceAsset[] = [];
    const baseDir = syncStartShPath.trim().replace(/\/[^/]+$/, '') || '/data/webapps';
    for (const item of res.services) {
      if (existing.has(item.name.toLowerCase())) continue;
      added.push({
        id: `svc-sh-${item.name.replace(/[^a-zA-Z0-9_-]/g, '-')}`,
        name: item.name,
        enabled: true,
        stack: 'maven',
        build: { stack: 'maven', repoPath: '', maven: { args: 'clean package -DskipTests' } },
        deploy: {
          kind: 'docker-start-sh',
          serverId: sid,
          enableBackup: true,
          keepBackups: 5,
          verifyMd5: true,
          dockerStartSh: {
            containerName: syncContainer.trim(),
            startShPath: syncStartShPath.trim(),
            baseDir,
            jarDir: `${baseDir}/jars`,
            logDir: `${baseDir}/logs`,
            serviceName: item.name,
            jarName: item.jar,
            port: item.port,
            preCheck: true,
            startupKeyword: 'Started ',
            startupTimeoutSec: 120,
          },
        },
      });
    }
    mutate((c) => ({ ...c, services: [...c.services, ...added] }));
    setNotice({
      tone: 'success',
      text: `从 start.sh 解析 ${res.services.length} 个服务，新增 ${added.length} 项（请点击保存配置）`,
    });
  };

  const addRouteRule = () => {
    const id = `rule-${Date.now().toString(36)}`;
    const r: RoutePolicyRule = {
      id,
      name: `交付路由 ${draft.rules.length + 1}`,
      enabled: true,
      sourceId: '',
      keywords: '',
      primaryServiceId: draft.services[0]?.id || '',
      relatedServiceIds: [],
      agentId: '',
      promptTemplateId: '',
      envProfileId: '',
      workMode: 'worktree-fix',
      baseBranch: 'HEAD',
      autoTriggerOnNewIssue: false,
      autonomyLevel: draft.policy.defaultAutonomyLevel,
      extraPrompt: '',
    };
    setExpandedOverrides((prev) => ({ ...prev, [id]: true }));
    mutate((c) => ({ ...c, rules: [r, ...c.rules] }));
  };

  const moveRouteRule = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= draft.rules.length) return;
    mutate((c) => {
      const list = [...c.rules];
      const [moved] = list.splice(idx, 1);
      list.splice(target, 0, moved);
      return { ...c, rules: list };
    });
  };

  const addEnvProfile = () => {
    const id = `env-${Date.now().toString(36)}`;
    const p: ProjectEnvProfile = {
      id,
      name: `项目环境 ${draft.environments.length + 1}`,
      enabled: true,
      repoPath: '',
      databases: [],
      services: [],
      envVars: [],
      commands: '',
      notes: '',
    };
    setExpandedOverrides((prev) => ({ ...prev, [id]: true }));
    mutate((c) => ({ ...c, environments: [p, ...c.environments] }));
  };

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const boundServicesCount = useMemo(
    () => draft.services.filter((s) => Boolean(s.deploy?.serverId)).length,
    [draft.services],
  );
  const unboundServicesCount = draft.services.length - boundServicesCount;

  const filteredServiceIndices = useMemo(() => {
    return draft.services
      .map((svc, idx) => ({ svc, idx }))
      .filter(({ svc }) => {
        if (serviceBindFilter === 'bound' && !svc.deploy?.serverId) return false;
        if (serviceBindFilter === 'unbound' && svc.deploy?.serverId) return false;
        if (!normalizedQuery) return true;
        return (
          svc.name.toLowerCase().includes(normalizedQuery) ||
          (svc.displayName || '').toLowerCase().includes(normalizedQuery) ||
          svc.build.repoPath.toLowerCase().includes(normalizedQuery) ||
          (svc.build.subModule || '').toLowerCase().includes(normalizedQuery) ||
          svc.stack.toLowerCase().includes(normalizedQuery)
        );
      });
  }, [draft.services, serviceBindFilter, normalizedQuery]);

  const filteredRouteIndices = useMemo(() => {
    return draft.rules
      .map((rule, idx) => ({ rule, idx }))
      .filter(({ rule }) => {
        if (!normalizedQuery) return true;
        const primaryName =
          draft.services.find((s) => s.id === rule.primaryServiceId)?.name || '';
        return (
          rule.name.toLowerCase().includes(normalizedQuery) ||
          rule.keywords.toLowerCase().includes(normalizedQuery) ||
          primaryName.toLowerCase().includes(normalizedQuery)
        );
      });
  }, [draft.rules, draft.services, normalizedQuery]);

  const filteredEnvIndices = useMemo(() => {
    return draft.environments
      .map((env, idx) => ({ env, idx }))
      .filter(({ env }) => {
        if (!normalizedQuery) return true;
        return (
          env.name.toLowerCase().includes(normalizedQuery) ||
          env.repoPath.toLowerCase().includes(normalizedQuery) ||
          (env.notes || '').toLowerCase().includes(normalizedQuery)
        );
      });
  }, [draft.environments, normalizedQuery]);

  const showSearchAndCollapse = tab === 'services' || tab === 'routes' || tab === 'envs';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <div className="view-header">
        <div className="view-header-title">
          <Boxes size={18} />
          <h1>项目与服务资产</h1>
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            统一绑定本地代码仓、远程服务、依赖拓扑与分项目交付路由
          </span>
        </div>
        <div className="view-header-actions">
          {dirty && <StatusPill tone="warn">有未保存修改</StatusPill>}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!dirty || saving}
            onClick={() => void handleSave()}
          >
            <Save size={13} /> {saving ? '保存中...' : '保存配置'}
          </button>
        </div>
      </div>

      <div className="subbar-tabs">
        <div className="tabs">
          <button
            type="button"
            className={`tab-btn ${tab === 'servers' ? 'active' : ''}`}
            onClick={() => setTab('servers')}
          >
            SSH 服务器 ({draft.servers.length})
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'envs' ? 'active' : ''}`}
            onClick={() => setTab('envs')}
          >
            项目环境 ({draft.environments.length})
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'services' ? 'active' : ''}`}
            onClick={() => setTab('services')}
          >
            服务资产 ({draft.services.length})
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'graph' ? 'active' : ''}`}
            onClick={() => setTab('graph')}
          >
            依赖拓扑
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'routes' ? 'active' : ''}`}
            onClick={() => setTab('routes')}
          >
            路由与闭环 ({draft.rules.length})
          </button>
        </div>

        {showSearchAndCollapse && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
              <Search
                size={13}
                style={{ position: 'absolute', left: 8, color: 'var(--text-muted)', pointerEvents: 'none' }}
              />
              <input
                className="input input-sm"
                style={{ width: 190, paddingLeft: 26, paddingRight: searchQuery ? 24 : 8 }}
                placeholder="筛选名称 / 仓库 / 关键词..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="btn-icon"
                  style={{ position: 'absolute', right: 3, width: 18, height: 18 }}
                  onClick={() => setSearchQuery('')}
                  title="清空筛选"
                >
                  <X size={12} />
                </button>
              )}
            </div>
            <button type="button" className="btn btn-sm" onClick={() => setAllForTab(true)}>
              全部展开
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setAllForTab(false)}>
              全部折叠
            </button>
          </div>
        )}
      </div>

      <div className="view-scroll">
        {notice && (
          <NoticeBanner tone={notice.tone} text={notice.text} onDismiss={() => setNotice(null)} />
        )}

        {/* TAB 1: SERVICES */}
        {tab === 'services' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '12px 15px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginRight: 2 }}>
                  新增服务
                </span>
                <button type="button" className="btn btn-sm btn-primary" onClick={() => addService('maven')}>
                  <Plus size={13} /> Java / Maven
                </button>
                <button type="button" className="btn btn-sm" onClick={() => addService('frontend')}>
                  <Plus size={13} /> 前端 Vue / React
                </button>
                <button type="button" className="btn btn-sm" onClick={() => addService('node')}>
                  <Plus size={13} /> Node 服务
                </button>
                <button type="button" className="btn btn-sm" onClick={() => addService('custom')}>
                  <Plus size={13} /> 自定义服务
                </button>
                {boundServicesCount > 0 && unboundServicesCount > 0 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto', flexWrap: 'wrap' }}>
                    <div className="tabs">
                      {(
                        [
                          ['all', `全部 (${draft.services.length})`],
                          ['bound', `已绑定 (${boundServicesCount})`],
                          ['unbound', `未绑定 (${unboundServicesCount})`],
                        ] as const
                      ).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          className={`tab-btn ${serviceBindFilter === val ? 'active' : ''}`}
                          onClick={() => setServiceBindFilter(val)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      onClick={() => setConfirmCleanUnbound(true)}
                    >
                      <Trash2 size={12} /> 清理未绑定 ({unboundServicesCount})
                    </button>
                  </div>
                )}
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  paddingTop: 10,
                  borderTop: '1px solid var(--border-subtle)',
                  flexWrap: 'wrap',
                }}
              >
                <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                  同步 start.sh
                </span>
                <select
                  className="select select-sm"
                  style={{ flex: '1 1 160px', minWidth: 150 }}
                  value={syncServerId}
                  onChange={(e) => setSyncServerId(e.target.value)}
                >
                  <option value="">选择服务器...</option>
                  {draft.servers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
                <input
                  className="input input-sm"
                  style={{ flex: '1 1 140px', minWidth: 120 }}
                  placeholder="Docker 容器名"
                  value={syncContainer}
                  onChange={(e) => setSyncContainer(e.target.value)}
                />
                <input
                  className="input input-sm"
                  style={{ flex: '1.3 1 180px', minWidth: 160 }}
                  placeholder="/data/webapps/start.sh"
                  value={syncStartShPath}
                  onChange={(e) => setSyncStartShPath(e.target.value)}
                />
                <button type="button" className="btn btn-sm" style={{ flexShrink: 0 }} onClick={() => void handleSyncStartSh()}>
                  <Download size={13} /> 立即同步
                </button>
              </div>
            </div>

            {filteredServiceIndices.length === 0 && (
              <div className="card" style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 28 }}>
                {draft.services.length === 0
                  ? '暂未配置服务资产，可点击上方按钮新增或从远端 start.sh 一键同步。'
                  : '没有匹配当前筛选条件的服务资产。'}
              </div>
            )}

            {filteredServiceIndices.map(({ svc, idx }) => {
              const expanded = isCardExpanded(svc.id, draft.services.length);
              const showAdv = Boolean(advancedOpen[svc.id]);
              const boundServer = draft.servers.find((s) => s.id === svc.deploy?.serverId);
              const summaryPort =
                svc.deploy?.dockerStartSh?.port || svc.deploy?.nodeRuntime?.port;

              const updateSvc = (patch: Partial<ServiceAsset>) =>
                mutate((c) => {
                  const list = [...c.services];
                  list[idx] = { ...list[idx], ...patch };
                  return { ...c, services: list };
                });

              return (
                <div key={svc.id} className="card">
                  <div
                    className="card-header"
                    style={{ marginBottom: expanded ? 12 : 0, cursor: 'pointer' }}
                    onClick={() => toggleCardExpanded(svc.id, draft.services.length)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
                      {expanded ? <ChevronDown size={15} style={{ flexShrink: 0 }} /> : <ChevronRight size={15} style={{ flexShrink: 0 }} />}
                      <div onClick={(e) => e.stopPropagation()} style={{ flexShrink: 0 }}>
                        <ToggleSwitch
                          checked={svc.enabled}
                          onChange={(v) => updateSvc({ enabled: v })}
                        />
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: 1 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                          <StatusPill tone="accent">{formatStackLabel(svc.stack)}</StatusPill>
                          <strong style={{ fontSize: 13.5 }}>{svc.name}</strong>
                          {svc.displayName && svc.displayName !== svc.name && (
                            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                              ({svc.displayName})
                            </span>
                          )}
                          {svc.libraryOnly ? (
                            <StatusPill tone="purple">纯构建依赖库</StatusPill>
                          ) : (
                            <>
                              {boundServer && <StatusPill>{boundServer.name}</StatusPill>}
                              {summaryPort ? <StatusPill>:{summaryPort}</StatusPill> : null}
                            </>
                          )}
                          {!svc.build.repoPath && <StatusPill tone="warn">未绑本地仓库</StatusPill>}
                        </div>
                        {svc.build.repoPath && (
                          <div
                            className="mono"
                            style={{
                              fontSize: 11.5,
                              color: 'var(--text-muted)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                            title={svc.build.repoPath}
                          >
                            {svc.build.repoPath}
                            {svc.build.subModule ? ` (${svc.build.subModule})` : ''}
                          </div>
                        )}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }} onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        title="删除此服务"
                        onClick={() =>
                          mutate((c) => ({ ...c, services: c.services.filter((s) => s.id !== svc.id) }))
                        }
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>

                  {expanded && (
                    <>
                      <div className="grid-3">
                        <div className="field">
                          <label className="field-label">服务唯一短名 / 显示别名</label>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <input
                              className="input input-sm"
                              placeholder="唯一短名"
                              value={svc.name}
                              onChange={(e) => updateSvc({ name: e.target.value })}
                            />
                            <input
                              className="input input-sm"
                              placeholder="别名（可选）"
                              value={svc.displayName || ''}
                              onChange={(e) => updateSvc({ displayName: e.target.value })}
                            />
                          </div>
                        </div>
                        <div className="field">
                          <label className="field-label">本地代码仓库根目录</label>
                          <div style={{ display: 'flex', gap: 5 }}>
                            <input
                              className="input input-sm"
                              value={svc.build.repoPath}
                              onChange={(e) =>
                                updateSvc({ build: { ...svc.build, repoPath: e.target.value } })
                              }
                            />
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={async () => {
                                const dir = await window.agenti.selectFolder();
                                if (dir) updateSvc({ build: { ...svc.build, repoPath: dir } });
                              }}
                            >
                              <FolderOpen size={13} />
                            </button>
                          </div>
                        </div>
                        <div className="field">
                          <label className="field-label">子模块路径（Maven -pl / monorepo）</label>
                          <input
                            className="input input-sm"
                            placeholder="留空表示根项目"
                            value={svc.build.subModule || ''}
                            onChange={(e) =>
                              updateSvc({ build: { ...svc.build, subModule: e.target.value } })
                            }
                          />
                        </div>
                      </div>

                      <div className="grid-3" style={{ marginTop: 10 }}>
                        <div className="field">
                          <label className="field-label">目标服务器 / 部署方式</label>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <select
                              className="select select-sm"
                              value={svc.deploy?.serverId || ''}
                              disabled={Boolean(svc.libraryOnly)}
                              onChange={(e) =>
                                updateSvc({
                                  deploy: ensureDeploySpecForKind(
                                    svc.deploy,
                                    svc.deploy?.kind || 'docker-start-sh',
                                    e.target.value,
                                  ),
                                })
                              }
                            >
                              <option value="">请选择服务器...</option>
                              {draft.servers.map((srv) => (
                                <option key={srv.id} value={srv.id}>
                                  {srv.name} ({srv.host})
                                </option>
                              ))}
                            </select>
                            <select
                              className="select select-sm"
                              style={{ width: 155 }}
                              disabled={Boolean(svc.libraryOnly)}
                              value={svc.deploy?.kind || 'docker-start-sh'}
                              onChange={(e) =>
                                updateSvc({
                                  deploy: ensureDeploySpecForKind(
                                    svc.deploy,
                                    e.target.value as DeployTargetKind,
                                    draft.servers[0]?.id || '',
                                  ),
                                })
                              }
                            >
                              <option value="docker-start-sh">Docker start.sh</option>
                              <option value="ssh-static-web">SSH 静态站点</option>
                              <option value="node-runtime">Node (PM2/Docker)</option>
                              <option value="custom-script">自定义远端脚本</option>
                            </select>
                          </div>
                        </div>
                        <div className="field">
                          <label className="field-label">手动补充上游依赖（逗号分隔服务名）</label>
                          <input
                            className="input input-sm"
                            placeholder="例如：common-base（将先构建上游再发本服务）"
                            value={(svc.manualDependsOn || []).join(', ')}
                            onChange={(e) =>
                              updateSvc({
                                manualDependsOn: e.target.value
                                  .split(/[,，]/)
                                  .map((x) => x.trim())
                                  .filter(Boolean),
                              })
                            }
                          />
                        </div>
                        <div className="field" style={{ justifyContent: 'flex-end' }}>
                          <label
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 7,
                              fontSize: 12.5,
                              paddingBottom: 4,
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={Boolean(svc.libraryOnly)}
                              onChange={(e) => updateSvc({ libraryOnly: e.target.checked })}
                            />
                            仅本地构建/安装公共库（不部署远端）
                          </label>
                        </div>
                      </div>

                      {/* Stack Build Parameters: Frontend / Node */}
                      {(svc.stack === 'frontend' || svc.stack === 'node') && (
                        <div
                          className="grid-3"
                          style={{
                            marginTop: 10,
                            paddingTop: 10,
                            borderTop: '1px solid var(--border-subtle)',
                          }}
                        >
                          <div className="field">
                            <label className="field-label">包管理器</label>
                            <select
                              className="select select-sm"
                              value={svc.build.node?.packageManager || 'auto'}
                              onChange={(e) =>
                                updateSvc({
                                  build: {
                                    ...svc.build,
                                    node: {
                                      ...svc.build.node,
                                      packageManager: e.target.value as 'auto' | 'pnpm' | 'npm' | 'yarn',
                                    },
                                  },
                                })
                              }
                            >
                              <option value="auto">自动识别 (lockfile)</option>
                              <option value="pnpm">pnpm</option>
                              <option value="npm">npm</option>
                              <option value="yarn">yarn</option>
                            </select>
                          </div>
                          <div className="field">
                            <label className="field-label">构建脚本命令（package.json script 或完整命令）</label>
                            <input
                              className="input input-sm"
                              placeholder="build"
                              value={svc.build.node?.buildCommand || ''}
                              onChange={(e) =>
                                updateSvc({
                                  build: {
                                    ...svc.build,
                                    node: { ...svc.build.node, buildCommand: e.target.value },
                                  },
                                })
                              }
                            />
                          </div>
                          <div className="field">
                            <label className="field-label">构建产物目录</label>
                            <input
                              className="input input-sm"
                              placeholder="dist"
                              value={svc.build.node?.outputDir || ''}
                              onChange={(e) =>
                                updateSvc({
                                  build: {
                                    ...svc.build,
                                    node: { ...svc.build.node, outputDir: e.target.value },
                                  },
                                })
                              }
                            />
                          </div>
                        </div>
                      )}

                      {/* Stack Build Parameters: Custom */}
                      {svc.stack === 'custom' && (
                        <div
                          className="grid-2"
                          style={{
                            marginTop: 10,
                            paddingTop: 10,
                            borderTop: '1px solid var(--border-subtle)',
                          }}
                        >
                          <div className="field">
                            <label className="field-label">本地构建命令</label>
                            <input
                              className="input input-sm mono"
                              placeholder="例如：go build -o bin/app ./cmd/server"
                              value={svc.build.custom?.buildCommand || ''}
                              onChange={(e) =>
                                updateSvc({
                                  build: {
                                    ...svc.build,
                                    custom: {
                                      artifactPath: svc.build.custom?.artifactPath || '',
                                      buildCommand: e.target.value,
                                    },
                                  },
                                })
                              }
                            />
                          </div>
                          <div className="field">
                            <label className="field-label">构建产物路径（相对仓库根目录或绝对路径）</label>
                            <input
                              className="input input-sm mono"
                              placeholder="例如：bin/app 或 build/release.tar.gz"
                              value={svc.build.custom?.artifactPath || ''}
                              onChange={(e) =>
                                updateSvc({
                                  build: {
                                    ...svc.build,
                                    custom: {
                                      buildCommand: svc.build.custom?.buildCommand || '',
                                      artifactPath: e.target.value,
                                    },
                                  },
                                })
                              }
                            />
                          </div>
                        </div>
                      )}

                      {/* Deploy Target: docker-start-sh */}
                      {!svc.libraryOnly &&
                        svc.deploy?.kind === 'docker-start-sh' &&
                        svc.deploy.dockerStartSh && (
                          <div
                            className="grid-3"
                            style={{
                              marginTop: 10,
                              paddingTop: 10,
                              borderTop: '1px solid var(--border-subtle)',
                            }}
                          >
                            <div className="field">
                              <label className="field-label">Docker 容器名</label>
                              <input
                                className="input input-sm"
                                value={svc.deploy.dockerStartSh.containerName}
                                onChange={(e) =>
                                  updateSvc({
                                    deploy: {
                                      ...svc.deploy!,
                                      dockerStartSh: {
                                        ...svc.deploy!.dockerStartSh!,
                                        containerName: e.target.value,
                                      },
                                    },
                                  })
                                }
                              />
                            </div>
                            <div className="field">
                              <label className="field-label">start.sh 服务名 / JAR 文件名</label>
                              <div style={{ display: 'flex', gap: 6 }}>
                                <input
                                  className="input input-sm"
                                  placeholder="服务名"
                                  value={svc.deploy.dockerStartSh.serviceName}
                                  onChange={(e) =>
                                    updateSvc({
                                      deploy: {
                                        ...svc.deploy!,
                                        dockerStartSh: {
                                          ...svc.deploy!.dockerStartSh!,
                                          serviceName: e.target.value,
                                        },
                                      },
                                    })
                                  }
                                />
                                <input
                                  className="input input-sm"
                                  placeholder="app.jar"
                                  value={svc.deploy.dockerStartSh.jarName}
                                  onChange={(e) =>
                                    updateSvc({
                                      deploy: {
                                        ...svc.deploy!,
                                        dockerStartSh: {
                                          ...svc.deploy!.dockerStartSh!,
                                          jarName: e.target.value,
                                        },
                                      },
                                    })
                                  }
                                />
                              </div>
                            </div>
                            <div className="field">
                              <label className="field-label">端口 / 启动成功关键字</label>
                              <div style={{ display: 'flex', gap: 6 }}>
                                <input
                                  className="input input-sm"
                                  type="number"
                                  style={{ width: 90 }}
                                  value={svc.deploy.dockerStartSh.port}
                                  onChange={(e) =>
                                    updateSvc({
                                      deploy: {
                                        ...svc.deploy!,
                                        dockerStartSh: {
                                          ...svc.deploy!.dockerStartSh!,
                                          port: Number(e.target.value) || 0,
                                        },
                                      },
                                    })
                                  }
                                />
                                <input
                                  className="input input-sm"
                                  value={svc.deploy.dockerStartSh.startupKeyword}
                                  onChange={(e) =>
                                    updateSvc({
                                      deploy: {
                                        ...svc.deploy!,
                                        dockerStartSh: {
                                          ...svc.deploy!.dockerStartSh!,
                                          startupKeyword: e.target.value,
                                        },
                                      },
                                    })
                                  }
                                />
                              </div>
                            </div>
                          </div>
                        )}

                      {/* Deploy Target: ssh-static-web */}
                      {!svc.libraryOnly &&
                        svc.deploy?.kind === 'ssh-static-web' &&
                        svc.deploy.sshStaticWeb && (
                          <div
                            className="grid-3"
                            style={{
                              marginTop: 10,
                              paddingTop: 10,
                              borderTop: '1px solid var(--border-subtle)',
                            }}
                          >
                            <div className="field">
                              <label className="field-label">远端静态目录 / 版本归档目录</label>
                              <div style={{ display: 'flex', gap: 6 }}>
                                <input
                                  className="input input-sm"
                                  placeholder="/data/nginx/html/app"
                                  value={svc.deploy.sshStaticWeb.remoteDeployDir}
                                  onChange={(e) =>
                                    updateSvc({
                                      deploy: {
                                        ...svc.deploy!,
                                        sshStaticWeb: {
                                          ...svc.deploy!.sshStaticWeb!,
                                          remoteDeployDir: e.target.value,
                                        },
                                      },
                                    })
                                  }
                                />
                                <input
                                  className="input input-sm"
                                  placeholder="/data/nginx/releases/app"
                                  value={svc.deploy.sshStaticWeb.backupBaseDir}
                                  onChange={(e) =>
                                    updateSvc({
                                      deploy: {
                                        ...svc.deploy!,
                                        sshStaticWeb: {
                                          ...svc.deploy!.sshStaticWeb!,
                                          backupBaseDir: e.target.value,
                                        },
                                      },
                                    })
                                  }
                                />
                              </div>
                            </div>
                            <div className="field">
                              <label className="field-label">重载命令（可选）</label>
                              <input
                                className="input input-sm"
                                placeholder="nginx -t && nginx -s reload"
                                value={svc.deploy.sshStaticWeb.reloadCommand || ''}
                                onChange={(e) =>
                                  updateSvc({
                                    deploy: {
                                      ...svc.deploy!,
                                      sshStaticWeb: {
                                        ...svc.deploy!.sshStaticWeb!,
                                        reloadCommand: e.target.value,
                                      },
                                    },
                                  })
                                }
                              />
                            </div>
                            <div className="field">
                              <label className="field-label">HTTP 探活地址（可选）</label>
                              <input
                                className="input input-sm"
                                placeholder="http://127.0.0.1:8080/"
                                value={svc.deploy.sshStaticWeb.healthCheckUrl || ''}
                                onChange={(e) =>
                                  updateSvc({
                                    deploy: {
                                      ...svc.deploy!,
                                      sshStaticWeb: {
                                        ...svc.deploy!.sshStaticWeb!,
                                        healthCheckUrl: e.target.value,
                                      },
                                    },
                                  })
                                }
                              />
                            </div>
                          </div>
                        )}

                      {/* Deploy Target: node-runtime */}
                      {!svc.libraryOnly &&
                        svc.deploy?.kind === 'node-runtime' &&
                        svc.deploy.nodeRuntime && (
                          <div
                            className="grid-3"
                            style={{
                              marginTop: 10,
                              paddingTop: 10,
                              borderTop: '1px solid var(--border-subtle)',
                            }}
                          >
                            <div className="field">
                              <label className="field-label">运行方式 / 服务名 / 端口</label>
                              <div style={{ display: 'flex', gap: 6 }}>
                                <select
                                  className="select select-sm"
                                  style={{ width: 92 }}
                                  value={svc.deploy.nodeRuntime.runtime}
                                  onChange={(e) =>
                                    updateSvc({
                                      deploy: {
                                        ...svc.deploy!,
                                        nodeRuntime: {
                                          ...svc.deploy!.nodeRuntime!,
                                          runtime: e.target.value as 'docker' | 'pm2' | 'systemd',
                                        },
                                      },
                                    })
                                  }
                                >
                                  <option value="pm2">PM2</option>
                                  <option value="docker">Docker</option>
                                  <option value="systemd">systemd</option>
                                </select>
                                <input
                                  className="input input-sm"
                                  placeholder="服务/容器名"
                                  value={svc.deploy.nodeRuntime.serviceOrContainerName}
                                  onChange={(e) =>
                                    updateSvc({
                                      deploy: {
                                        ...svc.deploy!,
                                        nodeRuntime: {
                                          ...svc.deploy!.nodeRuntime!,
                                          serviceOrContainerName: e.target.value,
                                        },
                                      },
                                    })
                                  }
                                />
                                <input
                                  className="input input-sm"
                                  type="number"
                                  style={{ width: 78 }}
                                  placeholder="端口"
                                  value={svc.deploy.nodeRuntime.port || ''}
                                  onChange={(e) =>
                                    updateSvc({
                                      deploy: {
                                        ...svc.deploy!,
                                        nodeRuntime: {
                                          ...svc.deploy!.nodeRuntime!,
                                          port: Number(e.target.value) || undefined,
                                        },
                                      },
                                    })
                                  }
                                />
                              </div>
                            </div>
                            <div className="field">
                              <label className="field-label">远端应用目录</label>
                              <input
                                className="input input-sm"
                                value={svc.deploy.nodeRuntime.remoteAppDir}
                                onChange={(e) =>
                                  updateSvc({
                                    deploy: {
                                      ...svc.deploy!,
                                      nodeRuntime: {
                                        ...svc.deploy!.nodeRuntime!,
                                        remoteAppDir: e.target.value,
                                      },
                                    },
                                  })
                                }
                              />
                            </div>
                            <div className="field">
                              <label className="field-label">重启命令</label>
                              <input
                                className="input input-sm"
                                value={svc.deploy.nodeRuntime.restartCommand}
                                onChange={(e) =>
                                  updateSvc({
                                    deploy: {
                                      ...svc.deploy!,
                                      nodeRuntime: {
                                        ...svc.deploy!.nodeRuntime!,
                                        restartCommand: e.target.value,
                                      },
                                    },
                                  })
                                }
                              />
                            </div>
                          </div>
                        )}

                      {/* Deploy Target: custom-script */}
                      {!svc.libraryOnly &&
                        svc.deploy?.kind === 'custom-script' &&
                        svc.deploy.customScript && (
                          <div
                            style={{
                              marginTop: 10,
                              paddingTop: 10,
                              borderTop: '1px solid var(--border-subtle)',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 8,
                            }}
                          >
                            <div className="grid-3">
                              <div className="field">
                                <label className="field-label">脚本执行位置 / 容器名</label>
                                <div style={{ display: 'flex', gap: 6 }}>
                                  <select
                                    className="select select-sm"
                                    style={{ width: 120 }}
                                    value={svc.deploy.customScript.target}
                                    onChange={(e) =>
                                      updateSvc({
                                        deploy: {
                                          ...svc.deploy!,
                                          customScript: {
                                            ...svc.deploy!.customScript!,
                                            target: e.target.value as 'host' | 'container',
                                          },
                                        },
                                      })
                                    }
                                  >
                                    <option value="host">宿主机直接执行</option>
                                    <option value="container">Docker 容器内</option>
                                  </select>
                                  {svc.deploy.customScript.target === 'container' && (
                                    <input
                                      className="input input-sm"
                                      placeholder="容器名称"
                                      value={svc.deploy.customScript.containerName || ''}
                                      onChange={(e) =>
                                        updateSvc({
                                          deploy: {
                                            ...svc.deploy!,
                                            customScript: {
                                              ...svc.deploy!.customScript!,
                                              containerName: e.target.value,
                                            },
                                          },
                                        })
                                      }
                                    />
                                  )}
                                </div>
                              </div>
                              <div className="field">
                                <label className="field-label">远端临时目录</label>
                                <input
                                  className="input input-sm mono"
                                  value={svc.deploy.customScript.remoteTempDir}
                                  onChange={(e) =>
                                    updateSvc({
                                      deploy: {
                                        ...svc.deploy!,
                                        customScript: {
                                          ...svc.deploy!.customScript!,
                                          remoteTempDir: e.target.value,
                                        },
                                      },
                                    })
                                  }
                                />
                              </div>
                              <div className="field">
                                <label className="field-label">健康检查命令 / 日志命令（可选）</label>
                                <div style={{ display: 'flex', gap: 6 }}>
                                  <input
                                    className="input input-sm mono"
                                    placeholder="探活命令"
                                    value={svc.deploy.customScript.healthCheckCommand || ''}
                                    onChange={(e) =>
                                      updateSvc({
                                        deploy: {
                                          ...svc.deploy!,
                                          customScript: {
                                            ...svc.deploy!.customScript!,
                                            healthCheckCommand: e.target.value,
                                          },
                                        },
                                      })
                                    }
                                  />
                                  <input
                                    className="input input-sm mono"
                                    placeholder="日志命令"
                                    value={svc.deploy.customScript.logCommand || ''}
                                    onChange={(e) =>
                                      updateSvc({
                                        deploy: {
                                          ...svc.deploy!,
                                          customScript: {
                                            ...svc.deploy!.customScript!,
                                            logCommand: e.target.value,
                                          },
                                        },
                                      })
                                    }
                                  />
                                </div>
                              </div>
                            </div>
                            <div className="field">
                              <label className="field-label">
                                远端发布脚本（支持占位变量 {'{{ARTIFACT_PATH}}'}、{'{{SERVICE_NAME}}'}）
                              </label>
                              <textarea
                                className="textarea mono"
                                rows={3}
                                value={svc.deploy.customScript.scriptContent}
                                onChange={(e) =>
                                  updateSvc({
                                    deploy: {
                                      ...svc.deploy!,
                                      customScript: {
                                        ...svc.deploy!.customScript!,
                                        scriptContent: e.target.value,
                                      },
                                    },
                                  })
                                }
                              />
                            </div>
                          </div>
                        )}

                      {/* Collapsible Advanced Build & Deploy Options */}
                      <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border-subtle)' }}>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          style={{
                            width: '100%',
                            justifyContent: 'space-between',
                            height: 30,
                            padding: '0 8px',
                            color: showAdv ? 'var(--text-primary)' : 'var(--text-secondary)',
                          }}
                          onClick={() =>
                            setAdvancedOpen((prev) => ({ ...prev, [svc.id]: !showAdv }))
                          }
                        >
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.25, fontWeight: 550 }}>
                            <SlidersHorizontal size={12} />
                            高级构建与部署参数
                          </span>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, color: 'var(--text-muted)' }}>
                            {showAdv ? '收起' : '展开'}
                            {showAdv ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          </span>
                        </button>
                      </div>

                      {showAdv && (
                        <div
                          style={{
                            marginTop: 8,
                            padding: 10,
                            borderRadius: 8,
                            background: 'var(--bg-surface-2)',
                            border: '1px solid var(--border-subtle)',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 10,
                          }}
                        >
                          {svc.stack === 'maven' && (
                            <div className="grid-3">
                              <div className="field">
                                <label className="field-label">Maven 构建参数 / Profile (-P)</label>
                                <div style={{ display: 'flex', gap: 6 }}>
                                  <input
                                    className="input input-sm mono"
                                    placeholder="clean package -DskipTests"
                                    value={svc.build.maven?.args || ''}
                                    onChange={(e) =>
                                      updateSvc({
                                        build: {
                                          ...svc.build,
                                          maven: { ...svc.build.maven, args: e.target.value },
                                        },
                                      })
                                    }
                                  />
                                  <input
                                    className="input input-sm mono"
                                    style={{ width: 95 }}
                                    placeholder="profile"
                                    value={svc.build.maven?.profiles || ''}
                                    onChange={(e) =>
                                      updateSvc({
                                        build: {
                                          ...svc.build,
                                          maven: { ...svc.build.maven, profiles: e.target.value },
                                        },
                                      })
                                    }
                                  />
                                </div>
                              </div>
                              <div className="field">
                                <label className="field-label">自定义 settings.xml / JAVA_HOME（可选）</label>
                                <div style={{ display: 'flex', gap: 6 }}>
                                  <input
                                    className="input input-sm mono"
                                    placeholder="settings.xml 路径"
                                    value={svc.build.maven?.settingsXml || ''}
                                    onChange={(e) =>
                                      updateSvc({
                                        build: {
                                          ...svc.build,
                                          maven: { ...svc.build.maven, settingsXml: e.target.value },
                                        },
                                      })
                                    }
                                  />
                                  <input
                                    className="input input-sm mono"
                                    placeholder="JAVA_HOME"
                                    value={svc.build.maven?.javaHome || ''}
                                    onChange={(e) =>
                                      updateSvc({
                                        build: {
                                          ...svc.build,
                                          maven: { ...svc.build.maven, javaHome: e.target.value },
                                        },
                                      })
                                    }
                                  />
                                </div>
                              </div>
                              <div className="field" style={{ justifyContent: 'flex-end' }}>
                                <label
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 7,
                                    fontSize: 12.5,
                                    paddingBottom: 4,
                                  }}
                                >
                                  <input
                                    type="checkbox"
                                    checked={svc.build.maven?.installLocallyWhenDep ?? true}
                                    onChange={(e) =>
                                      updateSvc({
                                        build: {
                                          ...svc.build,
                                          maven: {
                                            ...svc.build.maven,
                                            installLocallyWhenDep: e.target.checked,
                                          },
                                        },
                                      })
                                    }
                                  />
                                  被下游服务依赖时自动执行 mvn install
                                </label>
                              </div>
                            </div>
                          )}

                          {!svc.libraryOnly &&
                            svc.deploy?.kind === 'docker-start-sh' &&
                            svc.deploy.dockerStartSh && (
                              <div className="grid-3">
                                <div className="field">
                                  <label className="field-label">容器内 start.sh 路径 / 基础目录</label>
                                  <div style={{ display: 'flex', gap: 6 }}>
                                    <input
                                      className="input input-sm mono"
                                      value={svc.deploy.dockerStartSh.startShPath}
                                      onChange={(e) =>
                                        updateSvc({
                                          deploy: {
                                            ...svc.deploy!,
                                            dockerStartSh: {
                                              ...svc.deploy!.dockerStartSh!,
                                              startShPath: e.target.value,
                                            },
                                          },
                                        })
                                      }
                                    />
                                    <input
                                      className="input input-sm mono"
                                      value={svc.deploy.dockerStartSh.baseDir}
                                      onChange={(e) =>
                                        updateSvc({
                                          deploy: {
                                            ...svc.deploy!,
                                            dockerStartSh: {
                                              ...svc.deploy!.dockerStartSh!,
                                              baseDir: e.target.value,
                                            },
                                          },
                                        })
                                      }
                                    />
                                  </div>
                                </div>
                                <div className="field">
                                  <label className="field-label">JAR 目录 / 日志目录</label>
                                  <div style={{ display: 'flex', gap: 6 }}>
                                    <input
                                      className="input input-sm mono"
                                      value={svc.deploy.dockerStartSh.jarDir}
                                      onChange={(e) =>
                                        updateSvc({
                                          deploy: {
                                            ...svc.deploy!,
                                            dockerStartSh: {
                                              ...svc.deploy!.dockerStartSh!,
                                              jarDir: e.target.value,
                                            },
                                          },
                                        })
                                      }
                                    />
                                    <input
                                      className="input input-sm mono"
                                      value={svc.deploy.dockerStartSh.logDir}
                                      onChange={(e) =>
                                        updateSvc({
                                          deploy: {
                                            ...svc.deploy!,
                                            dockerStartSh: {
                                              ...svc.deploy!.dockerStartSh!,
                                              logDir: e.target.value,
                                            },
                                          },
                                        })
                                      }
                                    />
                                  </div>
                                </div>
                                <div className="field">
                                  <label className="field-label">启动超时(秒) / 预检</label>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                                    <input
                                      className="input input-sm"
                                      type="number"
                                      style={{ width: 90 }}
                                      value={svc.deploy.dockerStartSh.startupTimeoutSec}
                                      onChange={(e) =>
                                        updateSvc({
                                          deploy: {
                                            ...svc.deploy!,
                                            dockerStartSh: {
                                              ...svc.deploy!.dockerStartSh!,
                                              startupTimeoutSec: Number(e.target.value) || 120,
                                            },
                                          },
                                        })
                                      }
                                    />
                                    <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                                      <input
                                        type="checkbox"
                                        checked={svc.deploy.dockerStartSh.preCheck}
                                        onChange={(e) =>
                                          updateSvc({
                                            deploy: {
                                              ...svc.deploy!,
                                              dockerStartSh: {
                                                ...svc.deploy!.dockerStartSh!,
                                                preCheck: e.target.checked,
                                              },
                                            },
                                          })
                                        }
                                      />
                                      环境预检
                                    </label>
                                  </div>
                                </div>
                              </div>
                            )}

                          {!svc.libraryOnly && svc.deploy && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
                              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                                <input
                                  type="checkbox"
                                  checked={svc.deploy.enableBackup}
                                  onChange={(e) =>
                                    updateSvc({
                                      deploy: { ...svc.deploy!, enableBackup: e.target.checked },
                                    })
                                  }
                                />
                                发布前自动备份旧版本
                              </label>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                                <span>保留备份份数</span>
                                <input
                                  className="input input-sm"
                                  type="number"
                                  style={{ width: 68 }}
                                  min={1}
                                  max={30}
                                  value={svc.deploy.keepBackups}
                                  onChange={(e) =>
                                    updateSvc({
                                      deploy: {
                                        ...svc.deploy!,
                                        keepBackups: Math.max(1, Number(e.target.value) || 5),
                                      },
                                    })
                                  }
                                />
                              </div>
                              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                                <input
                                  type="checkbox"
                                  checked={svc.deploy.verifyMd5}
                                  onChange={(e) =>
                                    updateSvc({
                                      deploy: { ...svc.deploy!, verifyMd5: e.target.checked },
                                    })
                                  }
                                />
                                SFTP 上传后强制校验 MD5
                              </label>
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* TAB 2: SSH SERVERS */}
        {tab === 'servers' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div>
              <button type="button" className="btn btn-primary btn-sm" onClick={addServer}>
                <Plus size={13} /> 添加 SSH 服务器
              </button>
            </div>
            {draft.servers.length === 0 && (
              <div className="card" style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 28 }}>
                暂未添加 SSH 测试服务器。
              </div>
            )}
            {draft.servers.map((srv, idx) => {
              const updateSrv = (patch: Partial<ServerConnectionConfig>) =>
                mutate((c) => {
                  const list = [...c.servers];
                  list[idx] = { ...list[idx], ...patch };
                  return { ...c, servers: list };
                });
              return (
                <div key={srv.id} className="card">
                  <div className="card-header">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Server size={15} />
                      <strong>{srv.name || '未命名服务器'}</strong>
                      {srv.host && (
                        <span className="mono" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                          {srv.username}@{srv.host}:{srv.port}
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={async () => {
                          setNotice({ tone: 'info', text: `正在测试 ${srv.host || srv.name}...` });
                          const r = await window.agenti.testServerConnection(srv);
                          setNotice({ tone: r.ok ? 'success' : 'error', text: r.message });
                        }}
                      >
                        <Wifi size={13} /> 测试连接
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() =>
                          mutate((c) => ({ ...c, servers: c.servers.filter((x) => x.id !== srv.id) }))
                        }
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                  <div className="grid-3">
                    <div className="field">
                      <label className="field-label">服务器名称</label>
                      <input
                        className="input input-sm"
                        value={srv.name}
                        onChange={(e) => updateSrv({ name: e.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label className="field-label">主机 IP / 域名</label>
                      <input
                        className="input input-sm"
                        value={srv.host}
                        onChange={(e) => updateSrv({ host: e.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label className="field-label">端口 / 用户名 / 超时(秒)</label>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <input
                          className="input input-sm"
                          style={{ width: 72 }}
                          type="number"
                          value={srv.port}
                          onChange={(e) => updateSrv({ port: Number(e.target.value) || 22 })}
                        />
                        <input
                          className="input input-sm"
                          value={srv.username}
                          onChange={(e) => updateSrv({ username: e.target.value })}
                        />
                        <input
                          className="input input-sm"
                          style={{ width: 68 }}
                          type="number"
                          title="SSH 连接超时秒数"
                          value={srv.timeoutSec || 20}
                          onChange={(e) => updateSrv({ timeoutSec: Number(e.target.value) || 20 })}
                        />
                      </div>
                    </div>
                  </div>
                  <div className="grid-3" style={{ marginTop: 10 }}>
                    <div className="field">
                      <label className="field-label">认证方式</label>
                      <select
                        className="select select-sm"
                        value={srv.authType}
                        onChange={(e) => updateSrv({ authType: e.target.value as 'privateKey' | 'password' })}
                      >
                        <option value="privateKey">RSA / OpenSSH 私钥（推荐）</option>
                        <option value="password">密码认证</option>
                      </select>
                    </div>
                    {srv.authType === 'privateKey' ? (
                      <div className="field">
                        <label className="field-label">私钥路径 / 私钥口令（无口令留空）</label>
                        <div style={{ display: 'flex', gap: 5 }}>
                          <input
                            className="input input-sm"
                            placeholder="私钥文件路径"
                            value={srv.privateKeyPath || ''}
                            onChange={(e) => updateSrv({ privateKeyPath: e.target.value })}
                          />
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={async () => {
                              const fp = await window.agenti.selectFile();
                              if (fp) updateSrv({ privateKeyPath: fp });
                            }}
                          >
                            <FolderOpen size={13} />
                          </button>
                          <input
                            className="input input-sm"
                            type="password"
                            style={{ width: 120 }}
                            placeholder="口令（可选）"
                            value={srv.privateKeyPassphrase || ''}
                            onChange={(e) => updateSrv({ privateKeyPassphrase: e.target.value })}
                          />
                        </div>
                      </div>
                    ) : (
                      <div className="field">
                        <label className="field-label">SSH 密码（safeStorage 加密存储）</label>
                        <input
                          className="input input-sm"
                          type="password"
                          value={srv.password || ''}
                          onChange={(e) => updateSrv({ password: e.target.value })}
                        />
                      </div>
                    )}
                    <div className="field">
                      <label className="field-label">远端临时上传目录</label>
                      <input
                        className="input input-sm mono"
                        value={srv.remoteTempDir}
                        onChange={(e) => updateSrv({ remoteTempDir: e.target.value })}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* TAB 3: DEPENDENCY GRAPH */}
        {tab === 'graph' && (
          <div className="card">
            <div className="card-header">
              <div>
                <h3 className="card-title">
                  <GitFork size={15} style={{ marginRight: 6, verticalAlign: -2 }} />
                  自动识别的跨仓服务依赖拓扑
                </h3>
                <p className="card-desc">
                  自动解析所有服务的 pom.xml、package.json 及手动声明依赖；有向边 A → B 表示需先构建/发布 A 再发布 B。
                </p>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={async () => {
                  const res = await window.agenti.getDependencyGraph();
                  if (res.ok) setEdges(res.edges);
                }}
              >
                <RefreshCw size={13} /> 重新扫描
              </button>
            </div>
            {edges.length === 0 ? (
              <div style={{ padding: 24, color: 'var(--text-muted)', textAlign: 'center', fontSize: 13 }}>
                暂未检测到服务间依赖边（请先为服务资产绑定本地代码仓库路径，或填写手动依赖）。
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {edges.map((e, i) => {
                  const fromName =
                    draft.services.find((s) => s.id === e.fromServiceId)?.name || e.fromServiceId;
                  const toName =
                    draft.services.find((s) => s.id === e.toServiceId)?.name || e.toServiceId;
                  return (
                    <div
                      key={i}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '9px 12px',
                        borderRadius: 8,
                        background: 'var(--bg-surface-2)',
                      }}
                    >
                      <div>
                        <strong>{fromName}</strong>{' '}
                        <span style={{ color: 'var(--accent-text)' }}>→</span>{' '}
                        <strong>{toName}</strong>
                        {e.detail && (
                          <span
                            className="mono"
                            style={{ marginLeft: 8, fontSize: 11.5, color: 'var(--text-muted)' }}
                          >
                            ({e.detail})
                          </span>
                        )}
                      </div>
                      <StatusPill tone={e.reason === 'manual' ? 'purple' : 'accent'}>
                        {e.reason}
                      </StatusPill>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* TAB 4: ROUTE RULES */}
        {tab === 'routes' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <button type="button" className="btn btn-primary btn-sm" onClick={addRouteRule}>
                <Plus size={13} /> 新增分项目交付路由
              </button>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                按从上到下顺序匹配第一条命中的已启用规则
              </span>
            </div>

            {filteredRouteIndices.length === 0 && (
              <div className="card" style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 28 }}>
                {draft.rules.length === 0
                  ? '暂未配置分项目路由规则。'
                  : '没有匹配当前筛选条件的路由规则。'}
              </div>
            )}

            {filteredRouteIndices.map(({ rule, idx }) => {
              const expanded = isCardExpanded(rule.id, draft.rules.length);
              const primarySvc = draft.services.find((s) => s.id === rule.primaryServiceId);
              const effectiveRepo = primarySvc?.build.repoPath || rule.repoPath || '';
              const knownBranches = effectiveRepo ? repoBranchesMap[effectiveRepo] || [] : [];
              const globalAutoPaused =
                rule.autoTriggerOnNewIssue && !draft.policy.allowAutonomousExecution;

              const updateRule = (patch: Partial<RoutePolicyRule>) =>
                mutate((c) => {
                  const list = [...c.rules];
                  list[idx] = { ...list[idx], ...patch };
                  return { ...c, rules: list };
                });

              return (
                <div key={rule.id} className="card">
                  <div
                    className="card-header"
                    style={{ marginBottom: expanded ? 12 : 0, cursor: 'pointer' }}
                    onClick={() => toggleCardExpanded(rule.id, draft.rules.length)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                      <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        #{idx + 1}
                      </span>
                      <div onClick={(e) => e.stopPropagation()}>
                        <ToggleSwitch
                          checked={rule.enabled}
                          onChange={(v) => updateRule({ enabled: v })}
                        />
                      </div>
                      <strong>{rule.name}</strong>
                      <StatusPill tone={rule.autonomyLevel === 'full-auto' ? 'success' : 'accent'}>
                        {formatAutonomyLabel(rule.autonomyLevel)}
                      </StatusPill>
                      {primarySvc && <StatusPill>{primarySvc.name}</StatusPill>}
                      {rule.autoTriggerOnNewIssue && (
                        <StatusPill
                          tone={globalAutoPaused ? 'warn' : 'success'}
                          title={
                            globalAutoPaused
                              ? '全局自动执行总开关当前已关闭，需在「策略与 MCP」开启后才会自动触发'
                              : '命中新缺陷时自动派发'
                          }
                        >
                          {globalAutoPaused ? '自动触发（全局已暂停）' : '自动触发'}
                        </StatusPill>
                      )}
                      {rule.keywords && (
                        <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          关键词: {rule.keywords}
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 4 }} onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={idx === 0}
                        onClick={() => moveRouteRule(idx, -1)}
                        title="上移优先级"
                      >
                        <ArrowUp size={12} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={idx === draft.rules.length - 1}
                        onClick={() => moveRouteRule(idx, 1)}
                        title="下移优先级"
                      >
                        <ArrowDown size={12} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() =>
                          mutate((c) => ({ ...c, rules: c.rules.filter((x) => x.id !== rule.id) }))
                        }
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>

                  {expanded && (
                    <>
                      <div className="grid-3">
                        <div className="field">
                          <label className="field-label">规则名称</label>
                          <input
                            className="input input-sm"
                            value={rule.name}
                            onChange={(e) => updateRule({ name: e.target.value })}
                          />
                        </div>
                        <div className="field">
                          <label className="field-label">匹配来源 / 关键词（逗号分隔）</label>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <select
                              className="select select-sm"
                              style={{ width: 130 }}
                              value={rule.sourceId}
                              onChange={(e) => updateRule({ sourceId: e.target.value })}
                            >
                              <option value="">全部来源</option>
                              {draft.sources.map((s) => (
                                <option key={s.id} value={s.id}>
                                  {s.name}
                                </option>
                              ))}
                            </select>
                            <input
                              className="input input-sm"
                              placeholder="留空匹配全部"
                              value={rule.keywords}
                              onChange={(e) => updateRule({ keywords: e.target.value })}
                            />
                          </div>
                        </div>
                        <div className="field">
                          <label className="field-label">绑定主服务资产</label>
                          <select
                            className="select select-sm"
                            value={rule.primaryServiceId}
                            onChange={(e) => updateRule({ primaryServiceId: e.target.value })}
                          >
                            <option value="">不绑定服务（使用下方仓库路径）</option>
                            {draft.services.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.name} ({s.stack})
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>

                      {!rule.primaryServiceId && (
                        <div className="field" style={{ marginTop: 10 }}>
                          <label className="field-label">备用本地代码仓库路径</label>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <input
                              className="input input-sm"
                              placeholder="未绑定服务资产时使用的本地 Git 仓库目录"
                              value={rule.repoPath || ''}
                              onChange={(e) => updateRule({ repoPath: e.target.value })}
                            />
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={async () => {
                                const dir = await window.agenti.selectFolder();
                                if (dir) updateRule({ repoPath: dir });
                              }}
                            >
                              <FolderOpen size={13} />
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="grid-3" style={{ marginTop: 10 }}>
                        <div className="field">
                          <label className="field-label">指定 AI 执行器</label>
                          <select
                            className="select select-sm"
                            value={rule.agentId}
                            onChange={(e) => updateRule({ agentId: e.target.value })}
                          >
                            <option value="">跟随全局默认执行器</option>
                            {draft.agents
                              .filter((a) => a.enabled)
                              .map((a) => (
                                <option key={a.id} value={a.id}>
                                  {a.name} ({a.model || a.kind})
                                </option>
                              ))}
                          </select>
                        </div>
                        <div className="field">
                          <label className="field-label">闭环策略级别</label>
                          <select
                            className="select select-sm"
                            value={rule.autonomyLevel}
                            onChange={(e) =>
                              updateRule({ autonomyLevel: e.target.value as AutonomyLevel })
                            }
                          >
                            <option value="analyze-only">只读研判 (analyze-only)</option>
                            <option value="approve-before-push">修完待审 (approve-before-push)</option>
                            <option value="approve-before-release">
                              发版前确认 (approve-before-release)
                            </option>
                            <option value="full-auto">全自动闭环 (full-auto)</option>
                          </select>
                        </div>
                        <div className="field">
                          <label className="field-label">工作模式 / Worktree 基线分支</label>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <select
                              className="select select-sm"
                              value={rule.workMode}
                              onChange={(e) =>
                                updateRule({ workMode: e.target.value as DispatchMode })
                              }
                            >
                              <option value="worktree-fix">独立 Worktree</option>
                              <option value="current-branch-fix">当前分支</option>
                              <option value="analyze-only">仅分析</option>
                            </select>
                            <input
                              className="input input-sm mono"
                              style={{ width: 120 }}
                              list={`branches-${rule.id}`}
                              placeholder="HEAD"
                              value={rule.baseBranch}
                              onFocus={() => {
                                if (effectiveRepo) void loadBranchesForRepo(effectiveRepo);
                              }}
                              onChange={(e) => updateRule({ baseBranch: e.target.value })}
                            />
                            <datalist id={`branches-${rule.id}`}>
                              <option value="HEAD" />
                              {knownBranches.map((b) => (
                                <option key={b} value={b} />
                              ))}
                            </datalist>
                          </div>
                        </div>
                      </div>

                      <div className="grid-3" style={{ marginTop: 10 }}>
                        <div className="field">
                          <label className="field-label">提示词模板</label>
                          <select
                            className="select select-sm"
                            value={rule.promptTemplateId || ''}
                            onChange={(e) => updateRule({ promptTemplateId: e.target.value })}
                          >
                            <option value="">跟随系统默认提示词模板</option>
                            {draft.dispatch.promptTemplates.map((tpl) => (
                              <option key={tpl.id} value={tpl.id}>
                                {tpl.name}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="field">
                          <label className="field-label">关联项目环境档案</label>
                          <select
                            className="select select-sm"
                            value={rule.envProfileId || ''}
                            onChange={(e) => updateRule({ envProfileId: e.target.value })}
                          >
                            <option value="">自动按仓库匹配环境档案</option>
                            {draft.environments.map((env) => (
                              <option key={env.id} value={env.id}>
                                {env.name}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="field" style={{ justifyContent: 'flex-end' }}>
                          <label
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 7,
                              fontSize: 12.5,
                              paddingBottom: 4,
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={rule.autoTriggerOnNewIssue}
                              onChange={(e) =>
                                updateRule({ autoTriggerOnNewIssue: e.target.checked })
                              }
                            />
                            命中新缺陷自动触发（需全局总开关开启）
                          </label>
                        </div>
                      </div>

                      {draft.services.length > 1 && (
                        <div className="field" style={{ marginTop: 10 }}>
                          <label className="field-label">关联协同服务（同时挂载仓库与依赖影响范围，可多选）</label>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                            {draft.services
                              .filter((s) => s.id !== rule.primaryServiceId)
                              .map((s) => {
                                const checked = rule.relatedServiceIds.includes(s.id);
                                return (
                                  <label
                                    key={s.id}
                                    style={{
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: 5,
                                      padding: '3px 8px',
                                      borderRadius: 6,
                                      fontSize: 12,
                                      border: '1px solid var(--border-subtle)',
                                      background: checked
                                        ? 'var(--accent-soft)'
                                        : 'var(--bg-surface-2)',
                                      cursor: 'pointer',
                                    }}
                                  >
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      onChange={(e) => {
                                        const next = e.target.checked
                                          ? [...rule.relatedServiceIds, s.id]
                                          : rule.relatedServiceIds.filter((id) => id !== s.id);
                                        updateRule({ relatedServiceIds: next });
                                      }}
                                    />
                                    {s.name}
                                  </label>
                                );
                              })}
                          </div>
                        </div>
                      )}

                      <div className="field" style={{ marginTop: 10 }}>
                        <label className="field-label">规则专属补充指令（可选，追加到派发 Prompt 末尾）</label>
                        <textarea
                          className="textarea"
                          rows={2}
                          placeholder="例如：本项目数据库字段统一驼峰映射，修复后请优先跑 user-service 单元测试..."
                          value={rule.extraPrompt || ''}
                          onChange={(e) => updateRule({ extraPrompt: e.target.value })}
                        />
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* TAB 5: PROJECT ENVIRONMENTS */}
        {tab === 'envs' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <button type="button" className="btn btn-primary btn-sm" onClick={addEnvProfile}>
                <Plus size={13} /> 新增项目环境档案
              </button>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                所有数据库密码与勾选「加密」的环境变量均通过系统 safeStorage 加密落盘
              </span>
            </div>

            {filteredEnvIndices.length === 0 && (
              <div className="card" style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 28 }}>
                {draft.environments.length === 0
                  ? '暂未配置项目环境档案（可为 AI 注入只读排查数据库、测试服务地址与环境变量）。'
                  : '没有匹配当前筛选条件的环境档案。'}
              </div>
            )}

            {filteredEnvIndices.map(({ env, idx }) => {
              const expanded = isCardExpanded(env.id, draft.environments.length);

              const updateEnv = (patch: Partial<ProjectEnvProfile>) =>
                mutate((c) => {
                  const list = [...c.environments];
                  list[idx] = { ...list[idx], ...patch };
                  return { ...c, environments: list };
                });

              const addDb = () => {
                const db: DatabaseConnectionConfig = {
                  id: `db-${Date.now().toString(36)}`,
                  name: `测试库 ${env.databases.length + 1}`,
                  kind: 'mysql',
                  host: '',
                  port: '3306',
                  database: '',
                  username: '',
                  password: '',
                  readOnly: true,
                };
                updateEnv({ databases: [...env.databases, db] });
              };

              const addEndpoint = () => {
                const ep: ServiceEndpointConfig = {
                  id: `ep-${Date.now().toString(36)}`,
                  name: '',
                  url: '',
                  notes: '',
                };
                updateEnv({ services: [...env.services, ep] });
              };

              const addEnvVar = () => {
                const ev: EnvVarEntry = {
                  id: `ev-${Date.now().toString(36)}`,
                  key: '',
                  value: '',
                  secret: false,
                };
                updateEnv({ envVars: [...env.envVars, ev] });
              };

              return (
                <div key={env.id} className="card">
                  <div
                    className="card-header"
                    style={{ marginBottom: expanded ? 12 : 0, cursor: 'pointer' }}
                    onClick={() => toggleCardExpanded(env.id, draft.environments.length)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                      <Database size={15} />
                      <div onClick={(e) => e.stopPropagation()}>
                        <ToggleSwitch
                          checked={env.enabled}
                          onChange={(v) => updateEnv({ enabled: v })}
                        />
                      </div>
                      <strong>{env.name}</strong>
                      <StatusPill>{env.databases.length} 数据库</StatusPill>
                      <StatusPill>{env.services.length} 端点</StatusPill>
                      <StatusPill>{env.envVars.length} 变量</StatusPill>
                      {env.repoPath && (
                        <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {env.repoPath}
                        </span>
                      )}
                    </div>
                    <div onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() =>
                          mutate((c) => ({
                            ...c,
                            environments: c.environments.filter((x) => x.id !== env.id),
                          }))
                        }
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>

                  {expanded && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                      <div className="grid-2">
                        <div className="field">
                          <label className="field-label">环境档案名称</label>
                          <input
                            className="input input-sm"
                            value={env.name}
                            onChange={(e) => updateEnv({ name: e.target.value })}
                          />
                        </div>
                        <div className="field">
                          <label className="field-label">关联仓库路径（留空为全局通用）</label>
                          <div style={{ display: 'flex', gap: 5 }}>
                            <input
                              className="input input-sm"
                              value={env.repoPath}
                              onChange={(e) => updateEnv({ repoPath: e.target.value })}
                            />
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={async () => {
                                const dir = await window.agenti.selectFolder();
                                if (dir) updateEnv({ repoPath: dir });
                              }}
                            >
                              <FolderOpen size={13} />
                            </button>
                          </div>
                        </div>
                      </div>

                      {/* Databases Sub-section */}
                      <div
                        style={{
                          padding: 10,
                          borderRadius: 8,
                          background: 'var(--bg-surface-2)',
                          border: '1px solid var(--border-subtle)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                          <strong style={{ fontSize: 12.5 }}>
                            <Database size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
                            排查数据库连接 ({env.databases.length})
                          </strong>
                          <button type="button" className="btn btn-sm" onClick={addDb}>
                            <Plus size={12} /> 添加数据库
                          </button>
                        </div>

                        {env.databases.map((db, dbIdx) => {
                          const updateDb = (patch: Partial<DatabaseConnectionConfig>) => {
                            const next = [...env.databases];
                            next[dbIdx] = { ...next[dbIdx], ...patch };
                            updateEnv({ databases: next });
                          };
                          return (
                            <div
                              key={db.id}
                              style={{
                                padding: 8,
                                borderRadius: 7,
                                background: 'var(--bg-surface)',
                                border: '1px solid var(--border-subtle)',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 6,
                              }}
                            >
                              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                                <input
                                  className="input input-sm"
                                  style={{ width: 130 }}
                                  placeholder="连接别名"
                                  value={db.name}
                                  onChange={(e) => updateDb({ name: e.target.value })}
                                />
                                <select
                                  className="select select-sm"
                                  style={{ width: 115 }}
                                  value={db.kind}
                                  onChange={(e) => updateDb({ kind: e.target.value as DatabaseKind })}
                                >
                                  {DB_KINDS.map((k) => (
                                    <option key={k.value} value={k.value}>
                                      {k.label}
                                    </option>
                                  ))}
                                </select>
                                <input
                                  className="input input-sm"
                                  style={{ width: 140 }}
                                  placeholder="主机 IP / 域名"
                                  value={db.host || ''}
                                  onChange={(e) => updateDb({ host: e.target.value })}
                                />
                                <input
                                  className="input input-sm"
                                  style={{ width: 70 }}
                                  placeholder="端口"
                                  value={db.port || ''}
                                  onChange={(e) => updateDb({ port: e.target.value })}
                                />
                                <input
                                  className="input input-sm"
                                  style={{ width: 120 }}
                                  placeholder="数据库名"
                                  value={db.database || ''}
                                  onChange={(e) => updateDb({ database: e.target.value })}
                                />
                                <label
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 4,
                                    fontSize: 12,
                                    marginLeft: 'auto',
                                  }}
                                >
                                  <input
                                    type="checkbox"
                                    checked={db.readOnly ?? true}
                                    onChange={(e) => updateDb({ readOnly: e.target.checked })}
                                  />
                                  只读约束
                                </label>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-danger"
                                  onClick={() =>
                                    updateEnv({
                                      databases: env.databases.filter((x) => x.id !== db.id),
                                    })
                                  }
                                >
                                  <Trash2 size={12} />
                                </button>
                              </div>
                              <div className="grid-3">
                                <input
                                  className="input input-sm"
                                  placeholder="用户名"
                                  value={db.username || ''}
                                  onChange={(e) => updateDb({ username: e.target.value })}
                                />
                                <input
                                  className="input input-sm"
                                  type="password"
                                  placeholder="密码（加密存储，不会暴露给模型）"
                                  value={db.password || ''}
                                  onChange={(e) => updateDb({ password: e.target.value })}
                                />
                                <select
                                  className="select select-sm"
                                  value={db.sshServerId || ''}
                                  title="可选：通过已配置的测试机 SSH 隧道直连内网数据库"
                                  onChange={(e) =>
                                    updateDb({ sshServerId: e.target.value || undefined })
                                  }
                                >
                                  <option value="">直连（无需 SSH 隧道）</option>
                                  {draft.servers.map((srv) => (
                                    <option key={srv.id} value={srv.id}>
                                      SSH 隧道：{srv.name} ({srv.host})
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <input
                                className="input input-sm mono"
                                placeholder="可选：完整连接 URL（加密存储，不会暴露给模型）"
                                value={db.connectionUrl || ''}
                                onChange={(e) => updateDb({ connectionUrl: e.target.value })}
                              />
                            </div>
                          );
                        })}
                      </div>

                      {/* Service Endpoints Sub-section */}
                      <div
                        style={{
                          padding: 10,
                          borderRadius: 8,
                          background: 'var(--bg-surface-2)',
                          border: '1px solid var(--border-subtle)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                          <strong style={{ fontSize: 12.5 }}>
                            <Globe size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
                            测试环境接口与服务端点 ({env.services.length})
                          </strong>
                          <button type="button" className="btn btn-sm" onClick={addEndpoint}>
                            <Plus size={12} /> 添加端点
                          </button>
                        </div>
                        {env.services.map((ep, epIdx) => {
                          const updateEp = (patch: Partial<ServiceEndpointConfig>) => {
                            const next = [...env.services];
                            next[epIdx] = { ...next[epIdx], ...patch };
                            updateEnv({ services: next });
                          };
                          return (
                            <div key={ep.id} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                              <input
                                className="input input-sm"
                                style={{ width: 160 }}
                                placeholder="端点名称（如 网关 / Swagger）"
                                value={ep.name}
                                onChange={(e) => updateEp({ name: e.target.value })}
                              />
                              <input
                                className="input input-sm mono"
                                style={{ flex: 1 }}
                                placeholder="http://..."
                                value={ep.url}
                                onChange={(e) => updateEp({ url: e.target.value })}
                              />
                              <input
                                className="input input-sm"
                                style={{ width: 180 }}
                                placeholder="备注（可选）"
                                value={ep.notes || ''}
                                onChange={(e) => updateEp({ notes: e.target.value })}
                              />
                              <button
                                type="button"
                                className="btn btn-sm btn-danger"
                                onClick={() =>
                                  updateEnv({
                                    services: env.services.filter((x) => x.id !== ep.id),
                                  })
                                }
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>
                          );
                        })}
                      </div>

                      {/* Environment Variables Sub-section */}
                      <div
                        style={{
                          padding: 10,
                          borderRadius: 8,
                          background: 'var(--bg-surface-2)',
                          border: '1px solid var(--border-subtle)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                          <strong style={{ fontSize: 12.5 }}>
                            <KeyRound size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
                            注入环境变量 ({env.envVars.length})
                          </strong>
                          <button type="button" className="btn btn-sm" onClick={addEnvVar}>
                            <Plus size={12} /> 添加变量
                          </button>
                        </div>
                        {env.envVars.map((ev, evIdx) => {
                          const updateEv = (patch: Partial<EnvVarEntry>) => {
                            const next = [...env.envVars];
                            next[evIdx] = { ...next[evIdx], ...patch };
                            updateEnv({ envVars: next });
                          };
                          return (
                            <div key={ev.id} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                              <input
                                className="input input-sm mono"
                                style={{ width: 200 }}
                                placeholder="KEY_NAME"
                                value={ev.key}
                                onChange={(e) => updateEv({ key: e.target.value })}
                              />
                              <input
                                className="input input-sm mono"
                                type={ev.secret ? 'password' : 'text'}
                                style={{ flex: 1 }}
                                placeholder="变量值"
                                value={ev.value}
                                onChange={(e) => updateEv({ value: e.target.value })}
                              />
                              <label
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 4,
                                  fontSize: 12,
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={Boolean(ev.secret)}
                                  onChange={(e) => updateEv({ secret: e.target.checked })}
                                />
                                加密
                              </label>
                              <button
                                type="button"
                                className="btn btn-sm btn-danger"
                                onClick={() =>
                                  updateEnv({
                                    envVars: env.envVars.filter((x) => x.id !== ev.id),
                                  })
                                }
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>
                          );
                        })}
                      </div>

                      <div className="grid-2">
                        <div className="field">
                          <label className="field-label">常用构建 / 单元测试命令提示</label>
                          <textarea
                            className="textarea mono"
                            rows={2}
                            placeholder="例如：mvn test -Dtest=OrderServiceTest"
                            value={env.commands || ''}
                            onChange={(e) => updateEnv({ commands: e.target.value })}
                          />
                        </div>
                        <div className="field">
                          <label className="field-label">环境架构与注意事项说明</label>
                          <textarea
                            className="textarea"
                            rows={2}
                            placeholder="补充测试账号、租户隔离规则或特殊约定..."
                            value={env.notes || ''}
                            onChange={(e) => updateEnv({ notes: e.target.value })}
                          />
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {confirmCleanUnbound && (
        <ConfirmDialog
          title="清理未绑定服务器的服务？"
          description={`将移除 ${unboundServicesCount} 个未绑定任何服务器部署目标的服务记录，保留已绑定服务器的 ${boundServicesCount} 个可发布服务（不会修改本地代码目录）。`}
          confirmLabel={`确认清理 (${unboundServicesCount})`}
          danger
          onCancel={() => setConfirmCleanUnbound(false)}
          onConfirm={async () => {
            setConfirmCleanUnbound(false);
            const remainingServices = draft.services.filter((s) => Boolean(s.deploy?.serverId));
            const allowedRepos = new Set(
              [
                ...remainingServices.map((s) => s.build.repoPath || ''),
                ...draft.rules.flatMap((r) => [r.repoPath || '', ...(r.extraRepoPaths || [])]),
              ]
                .map((p) => p.trim().toLowerCase())
                .filter(Boolean),
            );
            const prunedExtraRepos = (draft.dispatch.extraRepoPaths || []).filter((p) =>
              allowedRepos.has(p.trim().toLowerCase()),
            );
            const nextConfig: AppConfig = {
              ...draft,
              services: remainingServices,
              dispatch: {
                ...draft.dispatch,
                extraRepoPaths: prunedExtraRepos,
              },
            };
            setDraft(nextConfig);
            setServiceBindFilter('all');
            const ok = await onSaveConfig(nextConfig);
            if (ok) {
              setDirty(false);
              setNotice({
                tone: 'success',
                text: `已清理 ${unboundServicesCount} 个未绑定服务，当前保留 ${boundServicesCount} 个服务器绑定服务，并同步收紧参考目录至 ${prunedExtraRepos.length} 个。`,
              });
            }
          }}
        />
      )}
    </div>
  );
}
