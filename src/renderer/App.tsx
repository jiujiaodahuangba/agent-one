import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookTemplate,
  Bot,
  Boxes,
  Bug,
  Inbox,
  RefreshCw,
  Rocket,
  Search,
  Settings,
  ShieldCheck,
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

export function App() {
  const [snapshot, setSnapshot] = useState<AgentiSnapshot | null>(null);
  const [theme, setTheme] = useState<ResolvedTheme>('light');
  const [activeTab, setActiveTab] = useState<NavTab>('inbox');
  const [selectedIssueKey, setSelectedIssueKey] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [threadSearch, setThreadSearch] = useState('');
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('agenti-sidebar-w') || 268);
    return Number.isFinite(saved) && saved >= 210 && saved <= 460 ? saved : 268;
  });
  const [dragging, setDragging] = useState(false);
  const [confirmClearTasks, setConfirmClearTasks] = useState(false);

  const [agentHealthMap, setAgentHealthMap] = useState<Record<string, AgentHealthStatus>>({});
  const [checkingHealth, setCheckingHealth] = useState(false);
  const draggingRef = useRef(false);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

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
      const clamped = Math.max(210, Math.min(460, e.clientX));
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
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
        正在加载 Agenti 工作台...
      </div>
    );
  }

  const pendingApprovalsCount = snapshot.status.pendingApprovalCount;

  return (
    <div className="app-shell">
      {/* Left Navigation Sidebar */}
      <aside className="sidebar" style={{ width: sidebarWidth }}>
        <div className="brand-bar">
          <div className="brand-title">
            <span className="brand-logo" aria-hidden="true">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <path
                  d="M8 1.75L13.5 13.75H10.9L9.65 10.9H6.35L5.1 13.75H2.5L8 1.75ZM7.1 8.85H8.9L8 6.55L7.1 8.85Z"
                  fill="currentColor"
                />
              </svg>
            </span>
            <span>Agenti</span>
            <span className="brand-version">v0.1</span>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            title="立即同步全部缺陷来源"
            onClick={() => void window.agenti.checkNow()}
          >
            <RefreshCw size={14} />
          </button>
        </div>

        {/* Workspace Navigation */}
        <div className="nav-section">
          <div className="nav-section-label">工作区</div>
          <button
            type="button"
            className={`nav-item ${activeTab === 'inbox' ? 'active' : ''}`}
            onClick={() => setActiveTab('inbox')}
          >
            <Inbox size={15} />
            <span>缺陷收件箱</span>
            <span className="nav-badge accent">{openIssuesCount}</span>
          </button>
          <button
            type="button"
            className={`nav-item ${activeTab === 'release' ? 'active' : ''}`}
            onClick={() => setActiveTab('release')}
          >
            <Rocket size={15} />
            <span>发布控制台</span>
            <span className="nav-badge">{snapshot.config.services.length}</span>
          </button>
        </div>

        {/* Configuration Hub */}
        <div className="nav-section">
          <div className="nav-section-label">配置中心</div>
          <button
            type="button"
            className={`nav-item ${activeTab === 'sources' ? 'active' : ''}`}
            onClick={() => setActiveTab('sources')}
          >
            <Bug size={15} />
            <span>缺陷来源</span>
            <span className="nav-badge">{snapshot.config.sources.length}</span>
          </button>
          <button
            type="button"
            className={`nav-item ${activeTab === 'assets' ? 'active' : ''}`}
            onClick={() => setActiveTab('assets')}
          >
            <Boxes size={15} />
            <span>项目与服务</span>
            <span className="nav-badge">{snapshot.config.services.length}</span>
          </button>
          <button
            type="button"
            className={`nav-item ${activeTab === 'agents' ? 'active' : ''}`}
            onClick={() => setActiveTab('agents')}
          >
            <Bot size={15} />
            <span>AI 执行器</span>
            <span className="nav-badge">
              {snapshot.config.agents.filter((a) => a.enabled).length}/{snapshot.config.agents.length}
            </span>
          </button>
          <button
            type="button"
            className={`nav-item ${activeTab === 'templates' ? 'active' : ''}`}
            onClick={() => setActiveTab('templates')}
          >
            <BookTemplate size={15} />
            <span>模板与人员</span>
          </button>
          <button
            type="button"
            className={`nav-item ${activeTab === 'policy' ? 'active' : ''}`}
            onClick={() => setActiveTab('policy')}
          >
            <ShieldCheck size={15} />
            <span>策略与 MCP</span>
            {pendingApprovalsCount > 0 ? (
              <span className="nav-badge warn">{pendingApprovalsCount} 待审</span>
            ) : (
              <span className="nav-badge">{snapshot.status.mcpListening ? 'MCP' : 'OFF'}</span>
            )}
          </button>
        </div>

        {/* Live Delivery Threads */}
        <div className="threads-section">
          <div className="nav-section-label">
            <span>交付线程 ({snapshot.tasks.length})</span>
            {snapshot.tasks.length > 0 && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ height: 20, padding: '0 4px', fontSize: 11 }}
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
                left: 8,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--text-muted)',
              }}
            />
            <input
              className="input input-sm"
              style={{ paddingLeft: 25, height: 26, fontSize: 12 }}
              placeholder="筛选线程..."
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

        {/* Footer */}
        <div className="sidebar-footer">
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
                gap: 4,
                fontWeight: 550,
                color: snapshot.status.mcpListening ? 'var(--success)' : 'var(--text-muted)',
              }}
              title={snapshot.status.mcpUrl || 'MCP 未启动'}
            >
              <span className={`status-dot-inline ${snapshot.status.mcpListening ? 'ok' : 'off'}`} style={{ marginRight: 0 }} />
              {snapshot.status.mcpListening ? 'MCP 就绪' : 'MCP 离线'}
            </span>
          </div>
          <button
            type="button"
            className={`nav-item ${activeTab === 'settings' ? 'active' : ''}`}
            onClick={() => setActiveTab('settings')}
          >
            <Settings size={15} />
            <span>系统设置</span>
          </button>
        </div>
      </aside>

      {/* Draggable Splitter (double-click resets default 268px width) */}
      <div
        className={`sidebar-resizer ${dragging ? 'dragging' : ''}`}
        title="拖拽调整侧边栏宽度（双击恢复默认）"
        onMouseDown={() => {
          draggingRef.current = true;
          setDragging(true);
        }}
        onDoubleClick={() => {
          setSidebarWidth(268);
          localStorage.setItem('agenti-sidebar-w', '268');
        }}
      />

      {/* Main Canvas */}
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
            if (activeTask && activeTask.status !== 'running' && activeTask.status !== 'queued' && activeTask.status !== 'waiting_approval') {
              setSelectedTaskId(null);
              if (activeTab === 'thread') setActiveTab('inbox');
            }
          }}
        />
      )}
    </div>
  );
}
