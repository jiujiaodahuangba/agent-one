import React, { useEffect, useState } from 'react';
import {
  Boxes,
  Database,
  Download,
  FolderOpen,
  GitFork,
  Plus,
  RefreshCw,
  Save,
  Server,
  Trash2,
  Wifi,
} from 'lucide-react';
import { formatAutonomyLabel, formatStackLabel } from '../../shared/formatters';
import type {
  AgentiSnapshot,
  AppConfig,
  AutonomyLevel,
  DependencyEdge,
  DeployTargetKind,
  DispatchMode,
  ProjectEnvProfile,
  RoutePolicyRule,
  ServerConnectionConfig,
  ServiceAsset,
  ServiceStack,
} from '../../shared/types';
import { NoticeBanner, StatusPill, ToggleSwitch } from './UiPrimitives';

type AssetsTab = 'services' | 'servers' | 'graph' | 'routes' | 'envs';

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
      timeoutSec: 20,
      remoteTempDir: '/tmp/agenti-deploy',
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
        ...(stack === 'maven' ? { maven: { args: 'clean package -DskipTests' } } : {}),
        ...(stack === 'frontend' ? { node: { packageManager: 'auto', outputDir: 'dist' } } : {}),
        ...(stack === 'node' ? { node: { packageManager: 'auto' } } : {}),
        ...(stack === 'custom' ? { custom: { buildCommand: '', artifactPath: '' } } : {}),
      },
      deploy: {
        kind: defaultTargetKind,
        serverId: defaultServerId,
        enableBackup: true,
        keepBackups: 5,
        verifyMd5: true,
        ...(defaultTargetKind === 'docker-start-sh'
          ? {
              dockerStartSh: {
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
              },
            }
          : {}),
        ...(defaultTargetKind === 'ssh-static-web'
          ? {
              sshStaticWeb: {
                remoteDeployDir: '/data/nginx/html/app',
                backupBaseDir: '/data/nginx/releases/app',
                useSymlinkSwitch: true,
                reloadCommand: 'nginx -t && nginx -s reload',
                healthCheckUrl: '',
              },
            }
          : {}),
        ...(defaultTargetKind === 'node-runtime'
          ? {
              nodeRuntime: {
                runtime: 'pm2',
                remoteAppDir: '/data/apps/node-service',
                serviceOrContainerName: 'node-service',
                restartCommand: 'pm2 reload node-service',
                port: 3000,
              },
            }
          : {}),
        ...(defaultTargetKind === 'custom-script'
          ? {
              customScript: {
                remoteTempDir: '/tmp/agenti-deploy',
                target: 'host',
                scriptContent: '#!/usr/bin/env bash\nset -e\necho "Deploying {{ARTIFACT_PATH}}"',
              },
            }
          : {}),
      },
    };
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
            baseDir: syncStartShPath.trim().replace(/\/[^/]+$/, '') || '/data/webapps',
            jarDir: `${syncStartShPath.trim().replace(/\/[^/]+$/, '') || '/data/webapps'}/jars`,
            logDir: `${syncStartShPath.trim().replace(/\/[^/]+$/, '') || '/data/webapps'}/logs`,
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
    setNotice({ tone: 'success', text: `从 start.sh 解析 ${res.services.length} 个服务，新增 ${added.length} 项（请点击保存）` });
  };

  const addRouteRule = () => {
    const r: RoutePolicyRule = {
      id: `rule-${Date.now().toString(36)}`,
      name: `交付路由 ${draft.rules.length + 1}`,
      enabled: true,
      sourceId: '',
      keywords: '',
      primaryServiceId: draft.services[0]?.id || '',
      relatedServiceIds: [],
      agentId: '',
      workMode: 'worktree-fix',
      baseBranch: 'HEAD',
      autoTriggerOnNewIssue: false,
      autonomyLevel: draft.policy.defaultAutonomyLevel,
      extraPrompt: '',
    };
    mutate((c) => ({ ...c, rules: [r, ...c.rules] }));
  };

  const addEnvProfile = () => {
    const p: ProjectEnvProfile = {
      id: `env-${Date.now().toString(36)}`,
      name: `项目环境 ${draft.environments.length + 1}`,
      enabled: true,
      repoPath: '',
      databases: [],
      services: [],
      envVars: [],
      commands: '',
      notes: '',
    };
    mutate((c) => ({ ...c, environments: [p, ...c.environments] }));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <div className="view-header">
        <div className="view-header-title">
          <Boxes size={18} />
          <h1>项目与服务资产</h1>
          <div className="tabs" style={{ marginLeft: 8 }}>
            <button type="button" className={`tab-btn ${tab === 'services' ? 'active' : ''}`} onClick={() => setTab('services')}>
              服务资产 ({draft.services.length})
            </button>
            <button type="button" className={`tab-btn ${tab === 'servers' ? 'active' : ''}`} onClick={() => setTab('servers')}>
              SSH 服务器 ({draft.servers.length})
            </button>
            <button type="button" className={`tab-btn ${tab === 'graph' ? 'active' : ''}`} onClick={() => setTab('graph')}>
              依赖拓扑
            </button>
            <button type="button" className={`tab-btn ${tab === 'routes' ? 'active' : ''}`} onClick={() => setTab('routes')}>
              路由与闭环 ({draft.rules.length})
            </button>
            <button type="button" className={`tab-btn ${tab === 'envs' ? 'active' : ''}`} onClick={() => setTab('envs')}>
              项目环境 ({draft.environments.length})
            </button>
          </div>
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

      <div className="view-scroll">
        {notice && (
          <NoticeBanner tone={notice.tone} text={notice.text} onDismiss={() => setNotice(null)} />
        )}

        {/* TAB 1: SERVICES */}
        {tab === 'services' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="card" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              <button type="button" className="btn btn-sm btn-primary" onClick={() => addService('maven')}>
                <Plus size={13} /> 新增 Java/Maven
              </button>
              <button type="button" className="btn btn-sm btn-primary" onClick={() => addService('frontend')}>
                <Plus size={13} /> 新增前端 Vue/React
              </button>
              <button type="button" className="btn btn-sm" onClick={() => addService('node')}>
                <Plus size={13} /> 新增 Node 服务
              </button>
              <button type="button" className="btn btn-sm" onClick={() => addService('custom')}>
                <Plus size={13} /> 新增自定义服务
              </button>

              <div style={{ marginLeft: 'auto', display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                <select
                  className="select select-sm"
                  style={{ width: 150 }}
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
                  style={{ width: 130 }}
                  placeholder="容器名"
                  value={syncContainer}
                  onChange={(e) => setSyncContainer(e.target.value)}
                />
                <input
                  className="input input-sm"
                  style={{ width: 170 }}
                  placeholder="/data/webapps/start.sh"
                  value={syncStartShPath}
                  onChange={(e) => setSyncStartShPath(e.target.value)}
                />
                <button type="button" className="btn btn-sm" onClick={() => void handleSyncStartSh()}>
                  <Download size={13} /> 同步 start.sh
                </button>
              </div>
            </div>

            {draft.services.map((svc, idx) => {
              const updateSvc = (patch: Partial<ServiceAsset>) =>
                mutate((c) => {
                  const list = [...c.services];
                  list[idx] = { ...list[idx], ...patch };
                  return { ...c, services: list };
                });

              return (
                <div key={svc.id} className="card">
                  <div className="card-header">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <ToggleSwitch
                        checked={svc.enabled}
                        onChange={(v) => updateSvc({ enabled: v })}
                      />
                      <StatusPill tone="accent">{formatStackLabel(svc.stack)}</StatusPill>
                      <strong>{svc.name}</strong>
                      {svc.libraryOnly && <StatusPill tone="purple">纯构建依赖库</StatusPill>}
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      onClick={() =>
                        mutate((c) => ({ ...c, services: c.services.filter((s) => s.id !== svc.id) }))
                      }
                    >
                      <Trash2 size={13} /> 删除
                    </button>
                  </div>

                  <div className="grid-3">
                    <div className="field">
                      <label className="field-label">服务唯一短名</label>
                      <input
                        className="input input-sm"
                        value={svc.name}
                        onChange={(e) => updateSvc({ name: e.target.value })}
                      />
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
                      <label className="field-label">目标 SSH 服务器</label>
                      <select
                        className="select select-sm"
                        value={svc.deploy?.serverId || ''}
                        disabled={Boolean(svc.libraryOnly)}
                        onChange={(e) =>
                          svc.deploy &&
                          updateSvc({ deploy: { ...svc.deploy, serverId: e.target.value } })
                        }
                      >
                        <option value="">请选择服务器...</option>
                        {draft.servers.map((srv) => (
                          <option key={srv.id} value={srv.id}>
                            {srv.name} ({srv.host})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="field">
                      <label className="field-label">手动补充上游依赖（逗号分隔服务名）</label>
                      <input
                        className="input input-sm"
                        placeholder="例如：biz-service（将先发上游再发本服务）"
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
                      <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, paddingBottom: 4 }}>
                        <input
                          type="checkbox"
                          checked={Boolean(svc.libraryOnly)}
                          onChange={(e) => updateSvc({ libraryOnly: e.target.checked })}
                        />
                        仅本地构建/安装公共库（不部署远端）
                      </label>
                    </div>
                  </div>

                  {/* Stack-specific deploy fields */}
                  {!svc.libraryOnly && svc.deploy?.kind === 'docker-start-sh' && svc.deploy.dockerStartSh && (
                    <div className="grid-3" style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border-subtle)' }}>
                      <div className="field">
                        <label className="field-label">Docker 容器名</label>
                        <input
                          className="input input-sm"
                          value={svc.deploy.dockerStartSh.containerName}
                          onChange={(e) =>
                            updateSvc({
                              deploy: {
                                ...svc.deploy!,
                                dockerStartSh: { ...svc.deploy!.dockerStartSh!, containerName: e.target.value },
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
                                  dockerStartSh: { ...svc.deploy!.dockerStartSh!, serviceName: e.target.value },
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
                                  dockerStartSh: { ...svc.deploy!.dockerStartSh!, jarName: e.target.value },
                                },
                              })
                            }
                          />
                        </div>
                      </div>
                      <div className="field">
                        <label className="field-label">端口 / 启动关键字</label>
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
                                  dockerStartSh: { ...svc.deploy!.dockerStartSh!, port: Number(e.target.value) || 0 },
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
                                  dockerStartSh: { ...svc.deploy!.dockerStartSh!, startupKeyword: e.target.value },
                                },
                              })
                            }
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {!svc.libraryOnly && svc.deploy?.kind === 'ssh-static-web' && svc.deploy.sshStaticWeb && (
                    <div className="grid-3" style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border-subtle)' }}>
                      <div className="field">
                        <label className="field-label">远端静态目录 (Nginx root / 软链)</label>
                        <input
                          className="input input-sm"
                          value={svc.deploy.sshStaticWeb.remoteDeployDir}
                          onChange={(e) =>
                            updateSvc({
                              deploy: {
                                ...svc.deploy!,
                                sshStaticWeb: { ...svc.deploy!.sshStaticWeb!, remoteDeployDir: e.target.value },
                              },
                            })
                          }
                        />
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
                                sshStaticWeb: { ...svc.deploy!.sshStaticWeb!, reloadCommand: e.target.value },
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
                                sshStaticWeb: { ...svc.deploy!.sshStaticWeb!, healthCheckUrl: e.target.value },
                              },
                            })
                          }
                        />
                      </div>
                    </div>
                  )}

                  {!svc.libraryOnly && svc.deploy?.kind === 'node-runtime' && svc.deploy.nodeRuntime && (
                    <div className="grid-3" style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border-subtle)' }}>
                      <div className="field">
                        <label className="field-label">运行方式 / 服务名</label>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <select
                            className="select select-sm"
                            style={{ width: 100 }}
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
                            value={svc.deploy.nodeRuntime.serviceOrContainerName}
                            onChange={(e) =>
                              updateSvc({
                                deploy: {
                                  ...svc.deploy!,
                                  nodeRuntime: { ...svc.deploy!.nodeRuntime!, serviceOrContainerName: e.target.value },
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
                                nodeRuntime: { ...svc.deploy!.nodeRuntime!, remoteAppDir: e.target.value },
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
                                nodeRuntime: { ...svc.deploy!.nodeRuntime!, restartCommand: e.target.value },
                              },
                            })
                          }
                        />
                      </div>
                    </div>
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
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={async () => {
                          setNotice({ tone: 'info', text: `正在测试 ${srv.host}...` });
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
                      <label className="field-label">端口 / 用户名</label>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <input
                          className="input input-sm"
                          style={{ width: 80 }}
                          type="number"
                          value={srv.port}
                          onChange={(e) => updateSrv({ port: Number(e.target.value) || 22 })}
                        />
                        <input
                          className="input input-sm"
                          value={srv.username}
                          onChange={(e) => updateSrv({ username: e.target.value })}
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
                        <label className="field-label">私钥文件路径</label>
                        <div style={{ display: 'flex', gap: 5 }}>
                          <input
                            className="input input-sm"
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
                        className="input input-sm"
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
                  const fromName = draft.services.find((s) => s.id === e.fromServiceId)?.name || e.fromServiceId;
                  const toName = draft.services.find((s) => s.id === e.toServiceId)?.name || e.toServiceId;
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
                        <strong>{fromName}</strong> <span style={{ color: 'var(--accent-text)' }}>→</span>{' '}
                        <strong>{toName}</strong>
                        {e.detail && (
                          <span className="mono" style={{ marginLeft: 8, fontSize: 11.5, color: 'var(--text-muted)' }}>
                            ({e.detail})
                          </span>
                        )}
                      </div>
                      <StatusPill tone={e.reason === 'manual' ? 'purple' : 'accent'}>{e.reason}</StatusPill>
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
            <div>
              <button type="button" className="btn btn-primary btn-sm" onClick={addRouteRule}>
                <Plus size={13} /> 新增分项目交付路由
              </button>
            </div>
            {draft.rules.map((rule, idx) => {
              const updateRule = (patch: Partial<RoutePolicyRule>) =>
                mutate((c) => {
                  const list = [...c.rules];
                  list[idx] = { ...list[idx], ...patch };
                  return { ...c, rules: list };
                });
              return (
                <div key={rule.id} className="card">
                  <div className="card-header">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <ToggleSwitch checked={rule.enabled} onChange={(v) => updateRule({ enabled: v })} />
                      <strong>{rule.name}</strong>
                      <StatusPill tone={rule.autonomyLevel === 'full-auto' ? 'success' : 'accent'}>
                        {formatAutonomyLabel(rule.autonomyLevel)}
                      </StatusPill>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      onClick={() => mutate((c) => ({ ...c, rules: c.rules.filter((x) => x.id !== rule.id) }))}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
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
                        <option value="">请选择主服务...</option>
                        {draft.services.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name} ({s.stack})
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div className="grid-3" style={{ marginTop: 10 }}>
                    <div className="field">
                      <label className="field-label">闭环策略级别</label>
                      <select
                        className="select select-sm"
                        value={rule.autonomyLevel}
                        onChange={(e) => updateRule({ autonomyLevel: e.target.value as AutonomyLevel })}
                      >
                        <option value="analyze-only">只读研判 (analyze-only)</option>
                        <option value="approve-before-push">修完待审 (approve-before-push)</option>
                        <option value="approve-before-release">发版前确认 (approve-before-release)</option>
                        <option value="full-auto">全自动闭环 (full-auto)</option>
                      </select>
                    </div>
                    <div className="field">
                      <label className="field-label">工作模式</label>
                      <select
                        className="select select-sm"
                        value={rule.workMode}
                        onChange={(e) => updateRule({ workMode: e.target.value as DispatchMode })}
                      >
                        <option value="worktree-fix">独立 Worktree 分支修复</option>
                        <option value="current-branch-fix">当前分支直接修复</option>
                        <option value="analyze-only">仅分析定位</option>
                      </select>
                    </div>
                    <div className="field" style={{ justifyContent: 'flex-end' }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, paddingBottom: 4 }}>
                        <input
                          type="checkbox"
                          checked={rule.autoTriggerOnNewIssue}
                          onChange={(e) => updateRule({ autoTriggerOnNewIssue: e.target.checked })}
                        />
                        命中新缺陷自动触发（需全局总开关同时开启）
                      </label>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* TAB 5: PROJECT ENVIRONMENTS */}
        {tab === 'envs' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div>
              <button type="button" className="btn btn-primary btn-sm" onClick={addEnvProfile}>
                <Plus size={13} /> 新增项目环境档案
              </button>
            </div>
            {draft.environments.map((env, idx) => {
              const updateEnv = (patch: Partial<ProjectEnvProfile>) =>
                mutate((c) => {
                  const list = [...c.environments];
                  list[idx] = { ...list[idx], ...patch };
                  return { ...c, environments: list };
                });
              return (
                <div key={env.id} className="card">
                  <div className="card-header">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Database size={15} />
                      <ToggleSwitch checked={env.enabled} onChange={(v) => updateEnv({ enabled: v })} />
                      <strong>{env.name}</strong>
                      <StatusPill>{env.databases.length} 数据库</StatusPill>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      onClick={() =>
                        mutate((c) => ({ ...c, environments: c.environments.filter((x) => x.id !== env.id) }))
                      }
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                  <div className="grid-2">
                    <div className="field">
                      <label className="field-label">环境名称</label>
                      <input
                        className="input input-sm"
                        value={env.name}
                        onChange={(e) => updateEnv({ name: e.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label className="field-label">关联仓库路径（留空为全局通用）</label>
                      <input
                        className="input input-sm"
                        value={env.repoPath}
                        onChange={(e) => updateEnv({ repoPath: e.target.value })}
                      />
                    </div>
                  </div>
                  <div className="field" style={{ marginTop: 10 }}>
                    <label className="field-label">常用命令与环境说明</label>
                    <textarea
                      className="textarea"
                      rows={2}
                      value={env.notes || ''}
                      onChange={(e) => updateEnv({ notes: e.target.value })}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
