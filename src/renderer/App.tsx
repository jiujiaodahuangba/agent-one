import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookTemplate,
  Bot,
  Boxes,
  Bug,
  ChevronDown,
  ChevronRight,
  Inbox,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Rocket,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  Trash2,
} from 'lucide-react';
import { formatPhaseLabel } from '../shared/formatters';
import { isIssueOpen } from '../shared/issueFilters';
import type {
  AgentHealthStatus,
  AgentiSnapshot,
  AppConfig,
  ResolvedTheme,
} from '../shared/types';
import { AgentsView } from './components/AgentsView';
import { AssetsView } from './components/AssetsView';
import { InboxView } from './components/InboxView';
import { PolicyMcpView } from './components/PolicyMcpView';
import { ReleaseConsoleView } from './components/ReleaseConsoleView';
import { SettingsView } from './components/SettingsView';
import { SourcesView } from './components/SourcesView';
import { TemplatesTeamView } from './components/TemplatesTeamView';
import { ThreadView } from './components/ThreadView';
import { ConfirmDialog } from './components/UiPrimitives';

type NavTab =
  | 'inbox'
  | 'release'
  | 'sources'
  | 'assets'
  | 'agents'
  | 'templates'
  | 'policy'
  | 'settings'
  | 'thread';

const CONFIG_TABS: NavTab[] = ['sources', 'assets', 'agents', 'templates', 'policy'];

export function App() {
  const [snapshot, setSnapshot] = useState<AgentiSnapshot | null>(null);
  const [theme, setTheme] = useState<ResolvedTheme>('light');
  const [activeTab, setActiveTab] = useState<NavTab>('inbox');
  const [selectedIssueKey, setSelectedIssueKey] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [threadSearch, setThreadSearch] = useState('');
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('agenti-sidebar-w') || 264);
    return Number.isFinite(saved) && saved >= 216 && saved <= 440 ? saved : 264;
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    () => localStorage.getItem('agenti-sidebar-collapsed') === '1',
  );
  const [configGroupOpen, setConfigGroupOpen] = useState<boolean>(
    () => localStorage.getItem('agenti-config-open') !== '0',
  );
  const [dragging, setDragging] = useState(false);
  const [confirmClearTasks, setConfirmClearTasks] = useState(false);

  const [agentHealthMap, setAgentHealthMap] = useState<Record<string, AgentHealthStatus>>({});
  const [checkingHealth, setCheckingHealth] = useState(false);
  const draggingRef = useRef(false);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    if (CONFIG_TABS.includes(activeTab) && !configGroupOpen) {
      setConfigGroupOpen(true);
    }
  }, [activeTab]);

  const toggleSidebarCollapsed = () => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem('agenti-sidebar-collapsed', next ? '1' : '0');
      return next;
    });
  };

  const toggleConfigGroup = () => {
    setConfigGroupOpen((prev) => {
      const next = !prev;
      localStorage.setItem('agenti-config-open', next ? '1' : '0');
      return next;
    });
  };

  const refreshAgentsHealth = async (force = false) => {
    setCheckingHealth(true);
    try {
      const list = await window.agenti.checkAgentsHealth(undefined, { force });
      const next: Record<string, AgentHealthStatus> = {};
      for (const item of list) next[item.agentId] = item;
      setAgentHealthMap(next);
    } finally {
      setCheckingHealth(false);
    }
  };

  useEffect(() => {
    void window.agenti.getResolvedTheme().then(setTheme);
    void window.agenti.getSnapshot().then((snap) => {
      setSnapshot(snap);
      void refreshAgentsHealth(false);
    });

    const offState = window.agenti.onStateUpdated(setSnapshot);
    const offTheme = window.agenti.onThemeChanged(setTheme);
    const offHealth = window.agenti.onAgentHealthUpdated((items) => {
      const next: Record<string, AgentHealthStatus> = {};
      for (const it of items) next[it.agentId] = it;
      setAgentHealthMap(next);
    });
    const offFocusIssue = window.agenti.onFocusIssue((key) => {
      setSelectedIssueKey(key);
      setActiveTab('inbox');
    });
    const offFocusTask = window.agenti.onFocusTask((tid) => {
      setSelectedTaskId(tid);
      setActiveTab('thread');
    });

    return () => {
      offState();
      offTheme();
      offHealth();
      offFocusIssue();
      offFocusTask();
    };
  }, []);

  // Draggable sidebar splitter
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!draggingRef.current) return;
      const clamped = Math.max(216, Math.min(440, e.clientX - 10));
      setSidebarWidth(clamped);
      localStorage.setItem('agenti-sidebar-w', String(clamped));
    };
    const onUp = () => {
      if (draggingRef.current) {
        draggingRef.current = false;
        setDragging(false);
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  const handleSaveConfig = async (next: AppConfig): Promise<boolean> => {
    const res = await window.agenti.saveConfig(next);
    return res.ok;
  };

  const handleQuickToggleTheme = async () => {
    if (!snapshot) return;
    const nextTheme = theme === 'dark' ? 'light' : 'dark';
    await window.agenti.saveConfig({
      ...snapshot.config,
      app: { ...snapshot.config.app, theme: nextTheme },
    });
  };

  const openIssuesCount = useMemo(() => {
    if (!snapshot) return 0;
    return snapshot.issues.filter((i) => isIssueOpen(i) && !snapshot.parkedIssues[i.key]).length;
  }, [snapshot]);

  const filteredTasks = useMemo(() => {
    if (!snapshot) return [];
    const q = threadSearch.trim().toLowerCase();
    if (!q) return snapshot.tasks;
    return snapshot.tasks.filter(
      (t) =>
        t.externalId.toLowerCase().includes(q) ||
        t.issueTitle.toLowerCase().includes(q) ||
        t.agentName.toLowerCase().includes(q),
    );
  }, [snapshot, threadSearch]);

  const activeTask = useMemo(() => {
    if (!snapshot || !selectedTaskId) return null;
    return snapshot.tasks.find((t) => t.id === selectedTaskId) || null;
  }, [snapshot, selectedTaskId]);

  if (!snapshot) {
    return (
      <div
        className="app-shell"
        style={{ alignItems: 'center', justifyContent: 'center', color: 'var(--text-secondary)' }}
      >
        正在加载 Agenti 软玻璃工作台...
      </div>
    );
  }

  const pendingApprovalsCount = snapshot.status.pendingApprovalCount;
  const enabledAgentsCount = snapshot.config.agents.filter((a) => a.enabled).length;

  return (
    <div className="app-shell">
      {/* Floating Soft Glass Sidebar */}
      <aside
        className={`sidebar ${sidebarCollapsed ? 'collapsed' : ''} ${dragging ? 'dragging-now' : ''}`}
        style={{ width: sidebarCollapsed ? 66 : sidebarWidth }}
      >
        <div className="brand-bar">
          {sidebarCollapsed ? (
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              style={{ width: 38, height: 38 }}
              title="展开侧边栏"
              onClick={toggleSidebarCollapsed}
            >
              <PanelLeftOpen size={16} />
            </button>
          ) : (
            <>
              <div className="brand-title">
                <span className="brand-logo" aria-hidden="true">
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                    <path
                      d="M8 1.75L13.5 13.75H10.9L9.65 10.9H6.35L5.1 13.75H2.5L8 1.75ZM7.1 8.85H8.9L8 6.55L7.1 8.85Z"
                      fill="currentColor"
                    />
                  </svg>
                </span>
                <span>Agenti</span>
                <span className="brand-version">v0.1</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon"
                  title="立即同步全部缺陷来源"
                  onClick={() => void window.agenti.checkNow()}
                >
                  <RefreshCw size={14} />
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon"
                  title="折叠侧边栏"
                  onClick={toggleSidebarCollapsed}
                >
                  <PanelLeftClose size={14} />
                </button>
              </div>
            </>
          )}
        </div>

        {/* Workspace Navigation */}
        <div className="nav-section">
          {!sidebarCollapsed && <div className="nav-section-label">工作区</div>}
          <button
            type="button"
            className={`nav-item ${activeTab === 'inbox' ? 'active' : ''}`}
            title={sidebarCollapsed ? `缺陷收件箱 (${openIssuesCount})` : undefined}
            onClick={() => setActiveTab('inbox')}
          >
            <Inbox size={16} />
            {!sidebarCollapsed && (
              <>
                <span>缺陷收件箱</span>
                <span className="nav-badge accent">{openIssuesCount}</span>
              </>
            )}
            {sidebarCollapsed && openIssuesCount > 0 && <span className="rail-dot" />}
          </button>
          <button
            type="button"
            className={`nav-item ${activeTab === 'release' ? 'active' : ''}`}
            title={sidebarCollapsed ? `发布控制台 (${snapshot.config.services.length})` : undefined}
            onClick={() => setActiveTab('release')}
          >
            <Rocket size={16} />
            {!sidebarCollapsed && (
              <>
                <span>发布控制台</span>
                <span className="nav-badge">{snapshot.config.services.length}</span>
              </>
            )}
          </button>
        </div>

        {/* Collapsible Configuration Hub */}
        <div className="nav-section">
          {!sidebarCollapsed && (
            <button
              type="button"
              className="nav-section-toggle"
              onClick={toggleConfigGroup}
              title={configGroupOpen ? '收起配置中心，为交付线程留出更多空间' : '展开配置中心'}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                {configGroupOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                配置中心
              </span>
              {!configGroupOpen && pendingApprovalsCount > 0 && (
                <span className="nav-badge warn">{pendingApprovalsCount} 待审</span>
              )}
            </button>
          )}
          {(sidebarCollapsed || configGroupOpen) && (
            <>
              <button
                type="button"
                className={`nav-item ${activeTab === 'sources' ? 'active' : ''}`}
                title={sidebarCollapsed ? '缺陷来源' : undefined}
                onClick={() => setActiveTab('sources')}
              >
                <Bug size={16} />
                {!sidebarCollapsed && (
                  <>
                    <span>缺陷来源</span>
                    <span className="nav-badge">{snapshot.config.sources.length}</span>
                  </>
                )}
              </button>
              <button
                type="button"
                className={`nav-item ${activeTab === 'assets' ? 'active' : ''}`}
                title={sidebarCollapsed ? '项目与服务' : undefined}
                onClick={() => setActiveTab('assets')}
              >
                <Boxes size={16} />
                {!sidebarCollapsed && (
                  <>
                    <span>项目与服务</span>
                    <span className="nav-badge">{snapshot.config.services.length}</span>
                  </>
                )}
              </button>
              <button
                type="button"
                className={`nav-item ${activeTab === 'agents' ? 'active' : ''}`}
                title={sidebarCollapsed ? 'AI 执行器' : undefined}
                onClick={() => setActiveTab('agents')}
              >
                <Bot size={16} />
                {!sidebarCollapsed && (
                  <>
                    <span>AI 执行器</span>
                    <span className="nav-badge">
                      {enabledAgentsCount}/{snapshot.config.agents.length}
                    </span>
                  </>
                )}
              </button>
              <button
                type="button"
                className={`nav-item ${activeTab === 'templates' ? 'active' : ''}`}
                title={sidebarCollapsed ? '模板与人员' : undefined}
                onClick={() => setActiveTab('templates')}
              >
                <BookTemplate size={16} />
                {!sidebarCollapsed && <span>模板与人员</span>}
              </button>
              <button
                type="button"
                className={`nav-item ${activeTab === 'policy' ? 'active' : ''}`}
                title={
                  sidebarCollapsed
                    ? `策略与 MCP${pendingApprovalsCount > 0 ? ` (${pendingApprovalsCount} 待审)` : ''}`
                    : undefined
                }
                onClick={() => setActiveTab('policy')}
              >
                <ShieldCheck size={16} />
                {!sidebarCollapsed && (
                  <>
                    <span>策略与 MCP</span>
                    {pendingApprovalsCount > 0 ? (
                      <span className="nav-badge warn">{pendingApprovalsCount} 待审</span>
                    ) : (
                      <span className="nav-badge">{snapshot.status.mcpListening ? 'MCP' : 'OFF'}</span>
                    )}
                  </>
                )}
                {sidebarCollapsed && pendingApprovalsCount > 0 && <span className="rail-dot warn" />}
              </button>
            </>
          )}
        </div>

        {/* Live Delivery Threads */}
        {!sidebarCollapsed ? (
          <div className="threads-section">
            <div className="nav-section-label">
              <span>交付线程 ({snapshot.tasks.length})</span>
              {snapshot.tasks.length > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                  title="清空已结束的历史交付线程（保留运行中与待审批线程）"
                  onClick={() => setConfirmClearTasks(true)}
                >
                  <Trash2 size={11} /> 清空
                </button>
              )}
            </div>
            <div style={{ position: 'relative' }}>
              <Search
                size={12}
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
                style={{ paddingLeft: 27, height: 28, fontSize: 12 }}
                placeholder="筛选交付线程..."
                value={threadSearch}
                onChange={(e) => setThreadSearch(e.target.value)}
              />
            </div>
            <div className="thread-list">
              {filteredTasks.map((t) => {
                const isSelected = activeTab === 'thread' && selectedTaskId === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    className={`thread-row ${isSelected ? 'active' : ''}`}
                    onClick={() => {
                      setSelectedTaskId(t.id);
                      setActiveTab('thread');
                    }}
                  >
                    <span className={`thread-dot ${t.status}`} />
                    <div className="thread-row-body">
                      <div className="thread-row-title">
                        #{t.externalId} {t.issueTitle}
                      </div>
                      <div className="thread-row-meta">
                        <span>{t.agentName}</span>
                        <span>· {formatPhaseLabel(t.phase)}</span>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div style={{ flex: 1 }} />
        )}

        {/* Footer Status & Controls */}
        <div className="sidebar-footer">
          {!sidebarCollapsed && (
            <div className="status-mini-row">
              <span
                style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center' }}
                onClick={() => void window.agenti.toggleMonitor(!snapshot.status.running)}
                title="点击切换后台定时监控"
              >
                <span className={`status-dot-inline ${snapshot.status.running ? 'ok' : 'off'}`} />
                {snapshot.status.running ? '监控中' : '已暂停'}
              </span>
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  fontWeight: 600,
                  color: snapshot.status.mcpListening ? 'var(--success)' : 'var(--text-muted)',
                }}
                title={snapshot.status.mcpUrl || 'MCP 未启动'}
              >
                <span
                  className={`status-dot-inline ${snapshot.status.mcpListening ? 'ok' : 'off'}`}
                  style={{ marginRight: 0 }}
                />
                {snapshot.status.mcpListening ? 'MCP 就绪' : 'MCP 离线'}
              </span>
            </div>
          )}

          {sidebarCollapsed ? (
            <>
              <button
                type="button"
                className="nav-item"
                title={theme === 'dark' ? '切换浅色软玻璃' : '切换深色软玻璃'}
                onClick={() => void handleQuickToggleTheme()}
              >
                {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
              </button>
              <button
                type="button"
                className={`nav-item ${activeTab === 'settings' ? 'active' : ''}`}
                title="系统设置"
                onClick={() => setActiveTab('settings')}
              >
                <Settings size={16} />
              </button>
            </>
          ) : (
            <div className="sidebar-footer-actions">
              <button
                type="button"
                className={`nav-item ${activeTab === 'settings' ? 'active' : ''}`}
                style={{ flex: 1 }}
                onClick={() => setActiveTab('settings')}
              >
                <Settings size={15} />
                <span>系统设置</span>
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                title={theme === 'dark' ? '切换浅色软玻璃主题' : '切换深色软玻璃主题'}
                onClick={() => void handleQuickToggleTheme()}
              >
                {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
              </button>
            </div>
          )}
        </div>
      </aside>

      {/* Floating Splitter Gap */}
      {!sidebarCollapsed ? (
        <div
          className={`sidebar-resizer ${dragging ? 'dragging' : ''}`}
          title="拖拽调整侧边栏宽度（双击恢复默认）"
          onMouseDown={() => {
            draggingRef.current = true;
            setDragging(true);
          }}
          onDoubleClick={() => {
            setSidebarWidth(264);
            localStorage.setItem('agenti-sidebar-w', '264');
          }}
        />
      ) : (
        <div style={{ width: 10, flexShrink: 0 }} />
      )}

      {/* Floating Soft Glass Main Workspace */}
      <main className="main-pane">
        {activeTab === 'inbox' && (
          <InboxView
            snapshot={snapshot}
            selectedIssueKey={selectedIssueKey}
            onSelectIssueKey={setSelectedIssueKey}
            onOpenTask={(tid) => {
              setSelectedTaskId(tid);
              setActiveTab('thread');
            }}
            onNavigate={(tab) => setActiveTab(tab as NavTab)}
          />
        )}
        {activeTab === 'release' && (
          <ReleaseConsoleView snapshot={snapshot} onNavigate={(tab) => setActiveTab(tab as NavTab)} />
        )}
        {activeTab === 'sources' && (
          <SourcesView snapshot={snapshot} onSaveConfig={handleSaveConfig} />
        )}
        {activeTab === 'assets' && (
          <AssetsView snapshot={snapshot} onSaveConfig={handleSaveConfig} />
        )}
        {activeTab === 'agents' && (
          <AgentsView
            snapshot={snapshot}
            healthMap={agentHealthMap}
            checkingHealth={checkingHealth}
            onRefreshHealth={refreshAgentsHealth}
            onSaveConfig={handleSaveConfig}
          />
        )}
        {activeTab === 'templates' && (
          <TemplatesTeamView snapshot={snapshot} onSaveConfig={handleSaveConfig} />
        )}
        {activeTab === 'policy' && (
          <PolicyMcpView
            snapshot={snapshot}
            onSaveConfig={handleSaveConfig}
            onOpenTask={(tid) => {
              setSelectedTaskId(tid);
              setActiveTab('thread');
            }}
          />
        )}
        {activeTab === 'settings' && (
          <SettingsView snapshot={snapshot} onSaveConfig={handleSaveConfig} />
        )}
        {activeTab === 'thread' && activeTask && (
          <ThreadView
            snapshot={snapshot}
            task={activeTask}
            agentHealthMap={agentHealthMap}
            onDeleted={() => {
              setSelectedTaskId(null);
              setActiveTab('inbox');
            }}
          />
        )}
      </main>

      {confirmClearTasks && (
        <ConfirmDialog
          title="清空已结束线程"
          description="确认清空已结束（已完成 / 已失败 / 已停止）的历史交付线程记录？正在运行或等待人工审批的线程将被保留。"
          confirmLabel="确认清空"
          danger
          onCancel={() => setConfirmClearTasks(false)}
          onConfirm={() => {
            setConfirmClearTasks(false);
            void window.agenti.clearTasks();
            if (
              activeTask &&
              activeTask.status !== 'running' &&
              activeTask.status !== 'queued' &&
              activeTask.status !== 'waiting_approval'
            ) {
              setSelectedTaskId(null);
              if (activeTab === 'thread') setActiveTab('inbox');
            }
          }}
        />
      )}
    </div>
  );
}
