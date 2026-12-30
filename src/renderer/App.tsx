import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Inbox,
  KeyRound,
  MessageSquarePlus,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  Trash2,
  Zap,
} from 'lucide-react';
import { formatPhaseLabel } from '../shared/formatters';
import { isIssueOpen } from '../shared/issueFilters';
import type {
  AgentConfig,
  AgentHealthStatus,
  AgentiSnapshot,
  AppConfig,
  AutonomyLevel,
  ResolvedTheme,
} from '../shared/types';
import { AgentHomeView } from './components/AgentHomeView';
import { AgentSetupView } from './components/AgentSetupView';
import {
  AppSettingsView,
  isSettingsSection,
  type SettingsSection,
} from './components/AppSettingsView';
import { InboxView } from './components/InboxView';
import { ThreadView } from './components/ThreadView';
import { ConfirmDialog, FloatingNoticeHost, pushFloatingNotice } from './components/UiPrimitives';

type NavTab = 'home' | 'inbox' | 'setup' | 'settings' | 'thread';

export function App() {
  const [snapshot, setSnapshot] = useState<AgentiSnapshot | null>(null);
  const [theme, setTheme] = useState<ResolvedTheme>('light');
  const [activeTab, setActiveTab] = useState<NavTab>('home');
  const [settingsSection, setSettingsSection] = useState<SettingsSection>(() => {
    const saved = localStorage.getItem('agenti-settings-tab');
    return isSettingsSection(saved) ? saved : 'settings';
  });
  const [selectedIssueKey, setSelectedIssueKey] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [threadSearch, setThreadSearch] = useState('');
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('agenti-sidebar-w') || 262);
    return Number.isFinite(saved) && saved >= 216 && saved <= 440 ? saved : 262;
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    () => localStorage.getItem('agenti-sidebar-collapsed') === '1',
  );
  const [dragging, setDragging] = useState(false);
  const [confirmClearTasks, setConfirmClearTasks] = useState(false);

  const [agentHealthMap, setAgentHealthMap] = useState<Record<string, AgentHealthStatus>>({});
  const [checkingHealth, setCheckingHealth] = useState(false);
  const draggingRef = useRef(false);
  const lastFocusSyncRef = useRef(0);
  const snapshotRef = useRef<AgentiSnapshot | null>(null);
  snapshotRef.current = snapshot;

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const openSettings = (section?: SettingsSection) => {
    if (section) {
      setSettingsSection(section);
      localStorage.setItem('agenti-settings-tab', section);
    }
    setActiveTab('settings');
  };

  const toggleSidebarCollapsed = () => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem('agenti-sidebar-collapsed', next ? '1' : '0');
      return next;
    });
  };

  const refreshAgentsHealth = async (force = false, targetAgents?: AgentConfig[]) => {
    setCheckingHealth(true);
    try {
      const list = await window.agenti.checkAgentsHealth(targetAgents, { force });
      setAgentHealthMap((prev) => {
        const next = { ...prev };
        for (const item of list) next[item.agentId] = item;
        return next;
      });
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
      setAgentHealthMap((prev) => {
        const next = { ...prev };
        for (const it of items) next[it.agentId] = it;
        return next;
      });
    });
    const offFocusIssue = window.agenti.onFocusIssue((key) => {
      setSelectedIssueKey(key);
      setActiveTab('inbox');
    });
    const offFocusTask = window.agenti.onFocusTask((tid) => {
      setSelectedTaskId(tid);
      setActiveTab('thread');
    });

    const onWindowFocus = () => {
      const now = Date.now();
      if (now - lastFocusSyncRef.current < 15_000) return;
      lastFocusSyncRef.current = now;
      void refreshAgentsHealth(false);
      // Immediately sync active T3 Code threads when returning to Agenti
      const liveT3Tasks = (snapshotRef.current?.tasks || []).filter(
        (t) => t.agentKind === 't3' && Boolean(t.sessionId) && (t.status === 'running' || t.status === 'waiting_approval'),
      );
      for (const t of liveT3Tasks.slice(0, 6)) {
        void window.agenti.refreshTask(t.id);
      }
    };
    window.addEventListener('focus', onWindowFocus);

    return () => {
      offState();
      offTheme();
      offHealth();
      offFocusIssue();
      offFocusTask();
      window.removeEventListener('focus', onWindowFocus);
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
    const prevAgents = snapshot?.config.agents || [];
    const res = await window.agenti.saveConfig(next);
    if (res.ok) {
      const changedAgents = (res.config?.agents || next.agents).filter((a) => {
        const old = prevAgents.find((x) => x.id === a.id);
        return (
          !old ||
          old.enabled !== a.enabled ||
          (old.t3Provider || '') !== (a.t3Provider || '') ||
          (old.cliPath || '') !== (a.cliPath || '') ||
          (old.customCommand || '') !== (a.customCommand || '')
        );
      });
      if (changedAgents.length > 0) {
        void refreshAgentsHealth(true, changedAgents);
      }
    }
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

  const handleSwitchTier = async (tier: 'readonly' | 'balanced' | 'auto') => {
    if (!snapshot) return;
    const nextAutonomy: AutonomyLevel =
      tier === 'readonly'
        ? 'analyze-only'
        : tier === 'auto'
          ? 'full-auto'
          : 'approve-before-release';
    const ok = await handleSaveConfig({
      ...snapshot.config,
      policy: {
        ...snapshot.config.policy,
        allowAutonomousExecution: tier !== 'readonly',
        defaultAutonomyLevel: nextAutonomy,
      },
    });
    if (ok) {
      pushFloatingNotice(
        'success',
        tier === 'readonly'
          ? '已切换为「只读研判」模式'
          : tier === 'auto'
            ? '已切换为「全自动闭环」模式'
            : '已切换为「发版前问我」模式',
      );
    }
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

  const currentTier: 'readonly' | 'balanced' | 'auto' = useMemo(() => {
    if (!snapshot) return 'balanced';
    if (snapshot.config.policy.defaultAutonomyLevel === 'analyze-only') return 'readonly';
    if (
      snapshot.config.policy.defaultAutonomyLevel === 'full-auto' &&
      snapshot.config.policy.allowAutonomousExecution
    ) {
      return 'auto';
    }
    return 'balanced';
  }, [snapshot]);

  if (!snapshot) {
    return (
      <div
        className="app-frame"
        style={{ alignItems: 'center', justifyContent: 'center', color: 'var(--text-secondary)' }}
      >
        正在唤醒 Agent One...
      </div>
    );
  }

  const pendingApprovalsCount = snapshot.status.pendingApprovalCount;
  const isMac = window.agenti.platform === 'darwin';

  return (
    <div className="app-frame">
      {/* Unified Seamless Soft Glass Window Topbar (replaces native OS titlebar) */}
      <header className={`window-topbar ${isMac ? 'is-mac' : 'is-win'}`}>
        <div className="topbar-left">
          <button
            type="button"
            className="topbar-brand no-drag"
            onClick={() => setActiveTab('home')}
            title="回到 Agent 对话首页"
          >
            <span className="brand-logo" aria-hidden="true">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <path
                  d="M8 1.75L13.5 13.75H10.9L9.65 10.9H6.35L5.1 13.75H2.5L8 1.75ZM7.1 8.85H8.9L8 6.55L7.1 8.85Z"
                  fill="currentColor"
                />
              </svg>
            </span>
            <span className="topbar-brand-name">Agent One</span>
          </button>

          <button
            type="button"
            className="topbar-icon-btn no-drag"
            title={sidebarCollapsed ? '展开侧边栏' : '折叠侧边栏'}
            onClick={toggleSidebarCollapsed}
          >
            {sidebarCollapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
          </button>

          <button
            type="button"
            className="topbar-icon-btn no-drag"
            title="立即同步全部缺陷来源"
            onClick={async () => {
              const res = await window.agenti.checkNow();
              if (res?.ok) {
                pushFloatingNotice('success', `同步完成：当前 ${res.issueCount ?? 0} 条缺陷，变化 ${res.changes ?? 0} 条`);
              } else if (res?.error) {
                pushFloatingNotice('error', res.error);
              }
            }}
          >
            <RefreshCw size={14} className={snapshot.status.checking ? 'spin' : ''} />
          </button>
        </div>

        {/* Center: Live Telemetry & 3-Tier Autonomy Switch */}
        <div className="topbar-center">
          <div className="topbar-tabs no-drag" title="全局 Agent 放权边界">
            <button
              type="button"
              className={`topbar-tab-btn ${currentTier === 'readonly' ? 'active' : ''}`}
              onClick={() => void handleSwitchTier('readonly')}
            >
              只研判
            </button>
            <button
              type="button"
              className={`topbar-tab-btn ${currentTier === 'balanced' ? 'active' : ''}`}
              onClick={() => void handleSwitchTier('balanced')}
            >
              <ShieldCheck size={12} /> 发版前问我
            </button>
            <button
              type="button"
              className={`topbar-tab-btn ${currentTier === 'auto' ? 'active' : ''}`}
              onClick={() => void handleSwitchTier('auto')}
            >
              <Zap size={12} /> 全自动
            </button>
          </div>
        </div>

        {/* Right: Ambient Status Capsule & Theme Switch (leaves clean clearance for Win11 _ □ ×) */}
        <div className="topbar-right">
          <button
            type="button"
            className="topbar-pill no-drag"
            onClick={() => void window.agenti.toggleMonitor(!snapshot.status.running)}
            title="点击切换后台定时监控"
          >
            <span className={`status-dot-inline ${snapshot.status.running ? 'ok' : 'off'}`} style={{ marginRight: 0 }} />
            <span>{snapshot.status.running ? '监控中' : '监控暂停'}</span>
          </button>

          <button
            type="button"
            className="topbar-pill no-drag"
            onClick={() => openSettings('policy')}
            title={snapshot.status.mcpUrl || '点击管理 MCP 与门禁策略'}
          >
            <span
              className={`status-dot-inline ${snapshot.status.mcpListening ? 'ok' : 'off'}`}
              style={{ marginRight: 0 }}
            />
            <span>
              {snapshot.status.mcpListening ? 'MCP' : 'MCP 离线'}
              {snapshot.config.services.length > 0 ? ` · ${snapshot.config.services.length} 服务` : ''}
            </span>
          </button>

          <button
            type="button"
            className="topbar-icon-btn no-drag"
            title={theme === 'dark' ? '切换浅色软玻璃' : '切换深色软玻璃'}
            onClick={() => void handleQuickToggleTheme()}
          >
            {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
          </button>
        </div>
      </header>

      {/* Floating Soft Glass Workspace Below Topbar */}
      <div className="app-shell">
        {/* Minimalist Conversational Soft Glass Sidebar */}
        <aside
          className={`sidebar ${sidebarCollapsed ? 'collapsed' : ''} ${dragging ? 'dragging-now' : ''}`}
          style={{ width: sidebarCollapsed ? 64 : sidebarWidth }}
        >
          {/* Primary Action: New Agent Conversation */}
          <div className="nav-section" style={{ paddingTop: 10, paddingBottom: 6 }}>
            {sidebarCollapsed ? (
              <button
                type="button"
                className="btn btn-primary btn-icon"
                style={{ width: 42, height: 38, borderRadius: 'var(--radius-sm)' }}
                title="新建对话"
                onClick={() => setActiveTab('home')}
              >
                <MessageSquarePlus size={16} />
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                style={{ width: '100%', height: 36, borderRadius: 'var(--radius-md)' }}
                onClick={() => setActiveTab('home')}
              >
                <MessageSquarePlus size={15} />
                <span>新建 Agent 对话</span>
              </button>
            )}
          </div>

          {/* Only 2 Lightweight Awareness Entries */}
          <div className="nav-section" style={{ paddingTop: 2 }}>
            <button
              type="button"
              className={`nav-item ${activeTab === 'inbox' ? 'active' : ''}`}
              title={sidebarCollapsed ? `待办缺陷 (${openIssuesCount})` : undefined}
              onClick={() => setActiveTab('inbox')}
            >
              <Inbox size={16} />
              {!sidebarCollapsed && (
                <>
                  <span>待办缺陷</span>
                  <span className={`nav-badge ${openIssuesCount > 0 ? 'accent' : ''}`}>
                    {openIssuesCount}
                  </span>
                </>
              )}
              {sidebarCollapsed && openIssuesCount > 0 && <span className="rail-dot" />}
            </button>

            <button
              type="button"
              className={`nav-item ${activeTab === 'setup' ? 'active' : ''}`}
              title={sidebarCollapsed ? '连接与记忆' : undefined}
              onClick={() => setActiveTab('setup')}
            >
              <KeyRound size={16} />
              {!sidebarCollapsed && (
                <>
                  <span>连接与记忆</span>
                  <span className="nav-badge">
                    {snapshot.config.services.length > 0 ? `${snapshot.config.services.length} 服务` : '引导'}
                  </span>
                </>
              )}
            </button>
          </div>

          {/* Unified Conversations & Delivery Threads */}
          {!sidebarCollapsed ? (
            <div className="threads-section">
              <div className="nav-section-label">
                <span>对话与任务 ({snapshot.tasks.length})</span>
                {snapshot.tasks.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                    title="清空已结束的历史会话（保留运行中与待审批）"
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
                  placeholder="搜索历史对话..."
                  value={threadSearch}
                  onChange={(e) => setThreadSearch(e.target.value)}
                />
              </div>
              <div className="thread-list">
                {filteredTasks.length === 0 ? (
                  <div style={{ padding: '18px 8px', textAlign: 'center', fontSize: 11.5, color: 'var(--text-muted)' }}>
                    暂无对话记录，点击上方「新建 Agent 对话」开始
                  </div>
                ) : (
                  filteredTasks.map((t) => {
                    const isSelected = activeTab === 'thread' && selectedTaskId === t.id;
                    const isChat = t.issueKey.startsWith('chat:');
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
                            {isChat ? t.issueTitle : `#${t.externalId} ${t.issueTitle}`}
                          </div>
                          <div className="thread-row-meta">
                            <span>{t.agentName}</span>
                            <span>· {formatPhaseLabel(t.phase)}</span>
                          </div>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          ) : (
            <div style={{ flex: 1 }} />
          )}

          {/* Sidebar Footer: Dedicated Settings Entry */}
          <div className="sidebar-footer">
            <button
              type="button"
              className={`nav-item ${activeTab === 'settings' ? 'active' : ''}`}
              title={sidebarCollapsed ? '设置（高级运维与详细配置）' : '打开高级运维与详细配置'}
              onClick={() => openSettings(pendingApprovalsCount > 0 ? 'policy' : undefined)}
            >
              <Settings size={16} />
              {!sidebarCollapsed && (
                <>
                  <span>设置</span>
                  {pendingApprovalsCount > 0 ? (
                    <span className="nav-badge warn">{pendingApprovalsCount} 待审</span>
                  ) : null}
                </>
              )}
              {sidebarCollapsed && pendingApprovalsCount > 0 && <span className="rail-dot warn" />}
            </button>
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
              setSidebarWidth(262);
              localStorage.setItem('agenti-sidebar-w', '262');
            }}
          />
        ) : (
          <div style={{ width: 10, flexShrink: 0 }} />
        )}

        {/* Floating Soft Glass Main Canvas */}
        <main className="main-pane">
          {activeTab === 'home' && (
            <AgentHomeView
              snapshot={snapshot}
              agentHealthMap={agentHealthMap}
              onRefreshHealth={refreshAgentsHealth}
              onOpenTask={(tid) => {
                setSelectedTaskId(tid);
                setActiveTab('thread');
              }}
              onOpenInbox={(issueKey) => {
                if (issueKey) setSelectedIssueKey(issueKey);
                setActiveTab('inbox');
              }}
              onOpenSetup={() => setActiveTab('setup')}
              onOpenSettings={openSettings}
            />
          )}
          {activeTab === 'inbox' && (
            <InboxView
              snapshot={snapshot}
              selectedIssueKey={selectedIssueKey}
              onSelectIssueKey={setSelectedIssueKey}
              onOpenTask={(tid) => {
                setSelectedTaskId(tid);
                setActiveTab('thread');
              }}
              onNavigate={() => setActiveTab('setup')}
            />
          )}
          {activeTab === 'setup' && (
            <AgentSetupView
              snapshot={snapshot}
              agentHealthMap={agentHealthMap}
              onSaveConfig={handleSaveConfig}
              onOpenSettings={openSettings}
            />
          )}
          {activeTab === 'settings' && (
            <AppSettingsView
              snapshot={snapshot}
              section={settingsSection}
              onSectionChange={(next) => {
                setSettingsSection(next);
                localStorage.setItem('agenti-settings-tab', next);
              }}
              agentHealthMap={agentHealthMap}
              checkingHealth={checkingHealth}
              onRefreshHealth={refreshAgentsHealth}
              onSaveConfig={handleSaveConfig}
              onOpenTask={(tid) => {
                setSelectedTaskId(tid);
                setActiveTab('thread');
              }}
              onOpenSetup={() => setActiveTab('setup')}
            />
          )}
          {activeTab === 'thread' && activeTask && (
            <ThreadView
              snapshot={snapshot}
              task={activeTask}
              agentHealthMap={agentHealthMap}
              onRefreshHealth={refreshAgentsHealth}
              onDeleted={() => {
                setSelectedTaskId(null);
                setActiveTab('home');
              }}
            />
          )}
          {activeTab === 'thread' && !activeTask && (
            <AgentHomeView
              snapshot={snapshot}
              agentHealthMap={agentHealthMap}
              onRefreshHealth={refreshAgentsHealth}
              onOpenTask={(tid) => {
                setSelectedTaskId(tid);
                setActiveTab('thread');
              }}
              onOpenInbox={(issueKey) => {
                if (issueKey) setSelectedIssueKey(issueKey);
                setActiveTab('inbox');
              }}
              onOpenSetup={() => setActiveTab('setup')}
              onOpenSettings={openSettings}
            />
          )}
        </main>
      </div>

      <FloatingNoticeHost />

      {confirmClearTasks && (
        <ConfirmDialog
          title="清空已结束会话"
          description="确认清空已结束（已完成 / 已失败 / 已停止）的历史会话记录？正在运行或等待审批的会话将被保留。"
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
              if (activeTab === 'thread') setActiveTab('home');
            }
          }}
        />
      )}
    </div>
  );
}
