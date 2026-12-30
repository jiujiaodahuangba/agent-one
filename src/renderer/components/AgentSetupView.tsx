import React, { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Bot,
  Boxes,
  Bug,
  Check,
  ChevronDown,
  ChevronUp,
  Download,
  FolderSearch,
  KeyRound,
  Link2,
  Rocket,
  Save,
  Server,
  Settings,
  ShieldCheck,
  Sparkles,
  Wrench,
  Zap,
} from 'lucide-react';
import { formatStackLabel } from '../../shared/formatters';
import { parseSourceFromUrl } from '../../shared/sourceParser';
import type {
  AgentConfig,
  AgentHealthStatus,
  AgentiSnapshot,
  AppConfig,
  AutonomyLevel,
} from '../../shared/types';
import { AgentsView } from './AgentsView';
import { AssetsView } from './AssetsView';
import { PolicyMcpView } from './PolicyMcpView';
import { ReleaseConsoleView } from './ReleaseConsoleView';
import { SettingsView } from './SettingsView';
import { SourcesView } from './SourcesView';
import { TemplatesTeamView } from './TemplatesTeamView';
import { NoticeBanner, StatusPill } from './UiPrimitives';

type AdvancedSection =
  | 'release'
  | 'assets'
  | 'sources'
  | 'agents'
  | 'templates'
  | 'policy'
  | 'settings';

export function AgentSetupView({
  snapshot,
  agentHealthMap,
  checkingHealth,
  onRefreshHealth,
  onSaveConfig,
  onOpenTask,
}: {
  snapshot: AgentiSnapshot;
  agentHealthMap: Record<string, AgentHealthStatus>;
  checkingHealth: boolean;
  onRefreshHealth: (force?: boolean, targetAgents?: AgentConfig[]) => Promise<void>;
  onSaveConfig: (next: AppConfig) => Promise<boolean>;
  onOpenTask: (taskId: string) => void;
}) {
  const { config, status } = snapshot;

  const [memoryDraft, setMemoryDraft] = useState(config.agentMemory || '');
  const [memoryDirty, setMemoryDirty] = useState(false);
  const [quickUrl, setQuickUrl] = useState('');
  const [quickAccount, setQuickAccount] = useState('');
  const [quickPassword, setQuickPassword] = useState('');
  const [showQuickSourceForm, setShowQuickSourceForm] = useState(false);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState<{ tone: 'info' | 'success' | 'warn' | 'error'; text: string } | null>(null);

  // Advanced full views are collapsed by default so everyday UX stays super clean
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [advancedTab, setAdvancedTab] = useState<AdvancedSection>('release');

  useEffect(() => {
    if (!memoryDirty) setMemoryDraft(config.agentMemory || '');
  }, [config.agentMemory, memoryDirty]);

  const currentTier: 'readonly' | 'balanced' | 'auto' = useMemo(() => {
    if (config.policy.defaultAutonomyLevel === 'analyze-only') return 'readonly';
    if (config.policy.defaultAutonomyLevel === 'full-auto' && config.policy.allowAutonomousExecution) {
      return 'auto';
    }
    return 'balanced';
  }, [config.policy]);

  const handleSelectTier = async (tier: 'readonly' | 'balanced' | 'auto') => {
    const nextAutonomy: AutonomyLevel =
      tier === 'readonly'
        ? 'analyze-only'
        : tier === 'auto'
          ? 'full-auto'
          : 'approve-before-release';
    const ok = await onSaveConfig({
      ...config,
      policy: {
        ...config.policy,
        allowAutonomousExecution: tier !== 'readonly',
        defaultAutonomyLevel: nextAutonomy,
      },
    });
    if (ok) {
      setNotice({
        tone: 'success',
        text:
          tier === 'readonly'
            ? '已切换为「只读研判」：Agent 仅做代码与日志分析，不执行修改和发版。'
            : tier === 'auto'
              ? '已切换为「全自动闭环」：允许 Agent 自主修复、发版验证并完成缺陷流转。'
              : '已切换为「发版前问我（推荐）」：Agent 自动定位与修复，推送或发版前弹出审批卡。',
      });
    }
  };

  const handleScanFolder = async () => {
    const dir = await window.agenti.selectFolder();
    if (!dir) return;
    setBusy('scan');
    setNotice(null);
    try {
      const res = await window.agenti.scanWorkspace(dir);
      if (!res.ok) {
        setNotice({ tone: 'error', text: res.error || '目录扫描失败' });
      } else {
        setNotice({
          tone: res.warnings.length > 0 ? 'warn' : 'success',
          text:
            res.discoveredCount > 0
              ? `自动发现 ${res.discoveredCount} 个项目服务（新增 ${res.addedCount}，已存在 ${res.skippedCount}）：${res.serviceNames.slice(0, 8).join('、')}`
              : res.warnings[0] || `已将 ${res.rootDir} 记为工作区目录`,
        });
      }
    } finally {
      setBusy('');
    }
  };

  const handleImportLegacy = async () => {
    setBusy('import');
    setNotice(null);
    try {
      const res = await window.agenti.importLegacyConfigs();
      if (!res.ok || !res.summary) {
        setNotice({ tone: 'warn', text: res.error || '未发现可迁移的旧版 BugPilot / Deploy 配置' });
        return;
      }
      const s = res.summary;
      setNotice({
        tone: s.warnings.length > 0 ? 'warn' : 'success',
        text: `一键迁移完成：来源 ${s.importedSources} · 服务器 ${s.importedServers} · 服务 ${s.importedServices} · 路由 ${s.importedRules} · 分工 ${s.importedRoleEntries} · 环境 ${s.importedEnvironments}`,
      });
    } finally {
      setBusy('');
    }
  };

  const handleQuickAddSource = async () => {
    const parsed = parseSourceFromUrl(quickUrl.trim());
    if (!parsed) {
      setNotice({
        tone: 'warn',
        text: '暂未识别出禅道 / GitHub / GitLab 链接，请粘贴完整项目或缺陷列表网址，或在下方「高级配置」手动添加。',
      });
      return;
    }
    if (parsed.kind === 'zentao') {
      parsed.account = quickAccount.trim();
      parsed.password = quickPassword;
    } else if (parsed.kind === 'github') {
      parsed.githubToken = quickPassword.trim();
    } else if (parsed.kind === 'gitlab') {
      parsed.gitlabToken = quickPassword.trim();
    }
    parsed.shareCredentialsWithAgent = false;

    setBusy('source');
    setNotice(null);
    try {
      const ok = await onSaveConfig({
        ...config,
        sources: [parsed, ...config.sources],
      });
      if (ok) {
        setQuickUrl('');
        setQuickAccount('');
        setQuickPassword('');
        setShowQuickSourceForm(false);
        void window.agenti.checkNow();
        setNotice({ tone: 'success', text: `已接入「${parsed.name}」，正在后台同步缺陷列表...` });
      }
    } finally {
      setBusy('');
    }
  };

  const handleSaveMemory = async () => {
    setBusy('memory');
    try {
      const ok = await onSaveConfig({
        ...config,
        agentMemory: memoryDraft,
      });
      if (ok) {
        setMemoryDirty(false);
        setNotice({ tone: 'success', text: 'Agent 记忆已更新，将在后续每次对话和自动闭环中生效。' });
      }
    } finally {
      setBusy('');
    }
  };

  const availableEngines = config.agents.filter((a) => agentHealthMap[a.id]?.available);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <div className="view-header">
        <div className="view-header-title">
          <KeyRound size={18} />
          <h1>连接与记忆</h1>
          <StatusPill tone={status.mcpListening ? 'success' : 'neutral'}>
            MCP {status.mcpListening ? '就绪' : '离线'}
          </StatusPill>
          <StatusPill tone="accent">
            已探测 {availableEngines.length}/{config.agents.length} 个本机 AI 引擎
          </StatusPill>
        </div>
        <div className="view-header-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setAdvancedTab('release');
              setAdvancedOpen(true);
            }}
          >
            <Rocket size={13} /> 手动发布控制台
          </button>
        </div>
      </div>

      <div className="view-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {notice && <NoticeBanner tone={notice.tone} text={notice.text} onDismiss={() => setNotice(null)} />}

        {/* Card 1: 3-Way Autonomy Selector */}
        <div className="card">
          <div className="card-header" style={{ marginBottom: 12 }}>
            <div>
              <h3 className="card-title">1. Agent 放权边界</h3>
              <p className="card-desc">无需配置繁琐规则表，选一个你放心的自动执行程度即可</p>
            </div>
          </div>

          <div className="grid-3">
            <button
              type="button"
              className={`tier-card ${currentTier === 'readonly' ? 'active' : ''}`}
              onClick={() => void handleSelectTier('readonly')}
            >
              <div className="tier-card-top">
                <BookOpen size={17} />
                <strong>只读研判</strong>
                {currentTier === 'readonly' && <Check size={14} className="tier-check" />}
              </div>
              <p>只查缺陷、读日志、定位代码根因并给出修复方案，绝不改代码也不触发发版。</p>
            </button>

            <button
              type="button"
              className={`tier-card ${currentTier === 'balanced' ? 'active' : ''}`}
              onClick={() => void handleSelectTier('balanced')}
            >
              <div className="tier-card-top">
                <ShieldCheck size={17} />
                <strong>发版前问我（推荐）</strong>
                {currentTier === 'balanced' && <Check size={14} className="tier-check" />}
              </div>
              <p>自动定位与修改代码并跑本地测试，在 Git 推送、远端发版或高危 SQL 变更前弹审批卡。</p>
            </button>

            <button
              type="button"
              className={`tier-card ${currentTier === 'auto' ? 'active' : ''}`}
              onClick={() => void handleSelectTier('auto')}
            >
              <div className="tier-card-top">
                <Zap size={17} />
                <strong>全自动闭环</strong>
                {currentTier === 'auto' && <Check size={14} className="tier-check" />}
              </div>
              <p>自动修复、构建发版到测试环境、验证日志并回写缺陷流转（高危门禁仍默认保护）。</p>
            </button>
          </div>
        </div>

        {/* Card 2: Keys & Auto-Discovered Projects */}
        <div className="card">
          <div className="card-header" style={{ marginBottom: 12 }}>
            <div>
              <h3 className="card-title">2. 给 Agent 钥匙 & 自动发现项目</h3>
              <p className="card-desc">
                只需提供代码文件夹和平台凭据（或一键导入旧配置），技术栈与依赖拓扑由 Agent 自动识别
              </p>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy === 'scan'}
                onClick={() => void handleScanFolder()}
              >
                <FolderSearch size={13} />
                {busy === 'scan' ? '扫描中...' : '选目录自动发现'}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy === 'import'}
                onClick={() => void handleImportLegacy()}
              >
                <Download size={13} />
                {busy === 'import' ? '迁移中...' : '一键导入旧配置'}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setShowQuickSourceForm((v) => !v)}
              >
                <Link2 size={13} /> 快速接入缺陷平台
              </button>
            </div>
          </div>

          {showQuickSourceForm && (
            <div
              style={{
                padding: 12,
                marginBottom: 12,
                borderRadius: 'var(--radius-md)',
                background: 'var(--bg-surface-2)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div className="grid-3">
                <input
                  className="input input-sm"
                  placeholder="粘贴禅道 / GitHub / GitLab 网址..."
                  value={quickUrl}
                  onChange={(e) => setQuickUrl(e.target.value)}
                />
                <input
                  className="input input-sm"
                  placeholder="账号（禅道填用户名，GitHub/Lab 可留空）"
                  value={quickAccount}
                  onChange={(e) => setQuickAccount(e.target.value)}
                />
                <input
                  className="input input-sm"
                  type="password"
                  placeholder="密码或 Access Token（本地系统加密）"
                  value={quickPassword}
                  onChange={(e) => setQuickPassword(e.target.value)}
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowQuickSourceForm(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={busy === 'source' || !quickUrl.trim()}
                  onClick={() => void handleQuickAddSource()}
                >
                  识别并接入
                </button>
              </div>
            </div>
          )}

          {/* Compact Connected Summary Chips */}
          <div className="grid-3">
            <div className="cockpit-kpi">
              <div className="cockpit-kpi-label" style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <Boxes size={12} /> 已认知项目服务 ({config.services.length})
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 6 }}>
                {config.services.length === 0 ? (
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>点右上角「选目录自动发现」</span>
                ) : (
                  config.services.slice(0, 8).map((s) => (
                    <StatusPill key={s.id} tone={s.deploy ? 'accent' : 'neutral'}>
                      {s.displayName || s.name} · {formatStackLabel(s.stack).split('/')[0]}
                    </StatusPill>
                  ))
                )}
                {config.services.length > 8 && (
                  <StatusPill>+{config.services.length - 8} 个</StatusPill>
                )}
              </div>
            </div>

            <div className="cockpit-kpi">
              <div className="cockpit-kpi-label" style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <Bug size={12} /> 已连缺陷平台 ({config.sources.length})
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 6 }}>
                {config.sources.length === 0 ? (
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>尚未连接禅道 / GitHub / GitLab</span>
                ) : (
                  config.sources.map((src) => (
                    <StatusPill key={src.id} tone={src.enabled ? 'success' : 'neutral'}>
                      {src.name} ({src.kind})
                    </StatusPill>
                  ))
                )}
              </div>
            </div>

            <div className="cockpit-kpi">
              <div className="cockpit-kpi-label" style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <Server size={12} /> 已连测试服务器 ({config.servers.length})
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 6 }}>
                {config.servers.length === 0 ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    style={{ height: 22, padding: '0 6px', fontSize: 11.5 }}
                    onClick={() => {
                      setAdvancedTab('assets');
                      setAdvancedOpen(true);
                    }}
                  >
                    + 添加测试机 SSH
                  </button>
                ) : (
                  config.servers.map((srv) => (
                    <StatusPill key={srv.id} tone="purple">
                      {srv.name || srv.host}
                    </StatusPill>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Card 3: Natural-Language Agent Memory */}
        <div className="card">
          <div className="card-header" style={{ marginBottom: 10 }}>
            <div>
              <h3 className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Sparkles size={14} style={{ color: 'var(--accent-text)' }} />
                3. Agent 记忆与团队习惯（自然语言）
              </h3>
              <p className="card-desc">
                像写备忘录一样告诉 Agent 你的分工习惯、发版要求或红线，每次对话与缺陷闭环都会自动遵守
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!memoryDirty || busy === 'memory'}
              onClick={() => void handleSaveMemory()}
            >
              <Save size={12} /> {busy === 'memory' ? '保存中...' : '保存记忆'}
            </button>
          </div>
          <textarea
            className="textarea"
            style={{ minHeight: 110 }}
            placeholder={
              '示例：\n- 前端页面和样式问题默认指派给前端负责人，并附接口联调说明；\n- 涉及数据库表结构变更或生产配置修改，必须先停下来向我申请审批；\n- Java 后端修复完成后优先跑对应单测，再构建发布到测试环境确认端口正常。'
            }
            value={memoryDraft}
            onChange={(e) => {
              setMemoryDraft(e.target.value);
              setMemoryDirty(true);
            }}
          />
        </div>

        {/* Collapsible Advanced Power-User Drawer */}
        <div className="card" style={{ padding: advancedOpen ? '14px 16px' : '11px 16px' }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              cursor: 'pointer',
              gap: 10,
            }}
            onClick={() => setAdvancedOpen((v) => !v)}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Wrench size={15} style={{ color: 'var(--text-muted)' }} />
              <strong style={{ fontSize: 13 }}>高级运维与详细配置</strong>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                手动发布台、SSH/服务细项、AI 执行器、分工表、MCP 注册与运行日志（平时无需打开）
              </span>
            </div>
            <button type="button" className="btn btn-sm btn-ghost">
              {advancedOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              {advancedOpen ? '收起' : '展开'}
            </button>
          </div>

          {advancedOpen && (
            <div style={{ marginTop: 14, borderTop: '1px solid var(--border-subtle)', paddingTop: 14 }}>
              <div className="tabs" style={{ marginBottom: 14, flexWrap: 'wrap' }}>
                {(
                  [
                    ['release', '发布控制台', Rocket],
                    ['assets', '项目与服务', Boxes],
                    ['sources', '缺陷来源', Bug],
                    ['agents', 'AI 执行器', Bot],
                    ['templates', '模板与分工', BookOpen],
                    ['policy', '门禁与 MCP', ShieldCheck],
                    ['settings', '系统与日志', Settings],
                  ] as const
                ).map(([id, label, Icon]) => (
                  <button
                    key={id}
                    type="button"
                    className={`tab-btn ${advancedTab === id ? 'active' : ''}`}
                    onClick={() => setAdvancedTab(id)}
                  >
                    <Icon size={12} /> {label}
                  </button>
                ))}
              </div>

              <div className={`advanced-embed-frame ${advancedTab === 'release' ? 'is-split' : 'is-flow'}`}>
                {advancedTab === 'release' && (
                  <ReleaseConsoleView
                    snapshot={snapshot}
                    onNavigate={(t) => {
                      if (t === 'assets' || t === 'sources') setAdvancedTab(t);
                    }}
                  />
                )}
                {advancedTab === 'assets' && (
                  <AssetsView snapshot={snapshot} onSaveConfig={onSaveConfig} />
                )}
                {advancedTab === 'sources' && (
                  <SourcesView snapshot={snapshot} onSaveConfig={onSaveConfig} />
                )}
                {advancedTab === 'agents' && (
                  <AgentsView
                    snapshot={snapshot}
                    healthMap={agentHealthMap}
                    checkingHealth={checkingHealth}
                    onRefreshHealth={onRefreshHealth}
                    onSaveConfig={onSaveConfig}
                  />
                )}
                {advancedTab === 'templates' && (
                  <TemplatesTeamView snapshot={snapshot} onSaveConfig={onSaveConfig} />
                )}
                {advancedTab === 'policy' && (
                  <PolicyMcpView
                    snapshot={snapshot}
                    onSaveConfig={onSaveConfig}
                    onOpenTask={onOpenTask}
                  />
                )}
                {advancedTab === 'settings' && (
                  <SettingsView snapshot={snapshot} onSaveConfig={onSaveConfig} />
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
