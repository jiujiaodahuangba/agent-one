import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  BookOpen,
  Boxes,
  Brain,
  Bug,
  Check,
  Download,
  FolderSearch,
  KeyRound,
  Link2,
  Plug,
  Rocket,
  Save,
  Server,
  Settings,
  ShieldCheck,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import { formatStackLabel } from '../../shared/formatters';
import { parseSourceFromUrl } from '../../shared/sourceParser';
import type {
  AgentAutonomySettings,
  AgentHealthStatus,
  AgentiSnapshot,
  AppConfig,
  AutonomyLevel,
} from '../../shared/types';
import type { SettingsSection } from './AppSettingsView';
import { NoticeBanner, SettingsList, SettingsRow, StatusPill, ToggleSwitch } from './UiPrimitives';

export function AgentSetupView({
  snapshot,
  agentHealthMap,
  onSaveConfig,
  onOpenSettings,
}: {
  snapshot: AgentiSnapshot;
  agentHealthMap: Record<string, AgentHealthStatus>;
  onSaveConfig: (next: AppConfig) => Promise<boolean>;
  onOpenSettings: (section?: SettingsSection) => void;
}) {
  const { config, status, memorySuggestions = [] } = snapshot;

  const autonomy: AgentAutonomySettings = config.autonomy || {
    autoTriageNewIssues: false,
    autoWatchServices: false,
    serviceWatchIntervalMinutes: 5,
    autoExtractMemory: true,
    autoVerifyMcpOnDispatch: true,
  };

  const updateAutonomy = async (patch: Partial<AgentAutonomySettings>, successMsg: string) => {
    const ok = await onSaveConfig({
      ...config,
      autonomy: { ...autonomy, ...patch },
    });
    if (ok) setNotice({ tone: 'success', text: successMsg });
  };

  const handleWatchServicesNow = async () => {
    setBusy('watch');
    try {
      const res = await window.agenti.runServiceWatchNow();
      if (!res.ok) {
        setNotice({ tone: 'error', text: res.error || '服务巡检失败' });
      } else {
        setNotice({
          tone: res.alertCount > 0 ? 'warn' : 'success',
          text:
            res.alertCount > 0
              ? `巡检完成（共 ${res.checked} 个服务）：发现 ${res.alertCount} 个服务异常，已拉取日志并推送告警`
              : `巡检完成（共 ${res.checked} 个服务）：全部服务运行正常`,
        });
      }
    } finally {
      setBusy('');
    }
  };

  const [memoryDraft, setMemoryDraft] = useState(config.agentMemory || '');
  const [memoryDirty, setMemoryDirty] = useState(false);
  const [quickUrl, setQuickUrl] = useState('');
  const [quickAccount, setQuickAccount] = useState('');
  const [quickPassword, setQuickPassword] = useState('');
  const [showQuickSourceForm, setShowQuickSourceForm] = useState(false);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState<{ tone: 'info' | 'success' | 'warn' | 'error'; text: string } | null>(null);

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
            onClick={() => onOpenSettings('release')}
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

          <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--border-subtle)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 650, color: 'var(--text-primary)' }}>
                  主动自治能力
                </span>
                <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  按需开启后台自动接单、巡检告警与记忆学习
                </span>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={busy === 'watch'}
                onClick={() => void handleWatchServicesNow()}
              >
                <Activity size={12} /> {busy === 'watch' ? '巡检中...' : '立即巡检服务'}
              </button>
            </div>
            <SettingsList grid>
              <SettingsRow
                icon={<Sparkles size={14} />}
                title="新缺陷自动分诊接单"
                description="同步到新缺陷时自动匹配服务与风险：清晰则自动修，模糊或高危自动降级为只读研判"
                control={
                  <ToggleSwitch
                    checked={autonomy.autoTriageNewIssues}
                    onChange={(v) =>
                      void updateAutonomy(
                        { autoTriageNewIssues: v },
                        v ? '已开启新缺陷自动分诊接单' : '已关闭新缺陷自动分诊',
                      )
                    }
                  />
                }
              />
              <SettingsRow
                icon={<Activity size={14} />}
                title={`服务健康主动巡检（每 ${autonomy.serviceWatchIntervalMinutes || 5} 分钟）`}
                description="后台定时检测远端服务状态，发现停止或异常时自动拉取日志并在首页推送处置建议"
                control={
                  <ToggleSwitch
                    checked={autonomy.autoWatchServices}
                    onChange={(v) =>
                      void updateAutonomy(
                        { autoWatchServices: v },
                        v ? '已开启后台服务健康主动巡检' : '已关闭后台服务健康巡检',
                      )
                    }
                  />
                }
              />
              <SettingsRow
                icon={<Brain size={14} />}
                title="对话与审批自动提炼记忆"
                description="你在对话纠偏或审批备注里提到的长期习惯，会自动生成记忆建议卡供一键采纳"
                control={
                  <ToggleSwitch
                    checked={autonomy.autoExtractMemory}
                    onChange={(v) =>
                      void updateAutonomy(
                        { autoExtractMemory: v },
                        v ? '已开启对话自动提炼记忆' : '已关闭自动提炼记忆',
                      )
                    }
                  />
                }
              />
              <SettingsRow
                icon={<Plug size={14} />}
                title="派发前自动校验并接通 MCP"
                description="启动任务前校验执行器 MCP 连通性，对支持自动写入的引擎自动补齐 27 个安全工具"
                control={
                  <ToggleSwitch
                    checked={autonomy.autoVerifyMcpOnDispatch}
                    onChange={(v) =>
                      void updateAutonomy(
                        { autoVerifyMcpOnDispatch: v },
                        v ? '已开启派发前自动校验 MCP' : '已关闭派发前 MCP 校验',
                      )
                    }
                  />
                }
              />
              <SettingsRow
                icon={<Zap size={14} />}
                title="复测打回自动续修"
                description="已解决缺陷被测试重新激活时，自动拉取打回备注与新截图并在原线程接着修"
                control={
                  <ToggleSwitch
                    checked={autonomy.autoResumeOnReopen !== false}
                    onChange={(v) =>
                      void updateAutonomy(
                        { autoResumeOnReopen: v },
                        v ? '已开启复测打回自动续修' : '已关闭复测打回自动续修（仅提醒）',
                      )
                    }
                  />
                }
              />
              <SettingsRow
                icon={<Rocket size={14} />}
                title="初诊明确后自动修复或转派"
                description="只读初诊定位明确后，自动切入目标服务隔离分支修复，或按分工自动转派"
                control={
                  <ToggleSwitch
                    checked={Boolean(autonomy.autoEscalateTriage)}
                    onChange={(v) =>
                      void updateAutonomy(
                        { autoEscalateTriage: v },
                        v ? '已开启初诊明确后自动修复/转派' : '已关闭初诊自动升档（需手动点击按钮）',
                      )
                    }
                  />
                }
              />
            </SettingsList>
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
                    onClick={() => onOpenSettings('assets')}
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
          {memorySuggestions.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
              <div style={{ fontSize: 11.75, fontWeight: 600, color: 'var(--accent-text)' }}>
                待确认的自动提炼记忆 ({memorySuggestions.length})
              </div>
              {memorySuggestions.map((sug) => (
                <div key={sug.id} className="memory-suggestion-row">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      {sug.scopeLabel && <StatusPill tone="accent">{sug.scopeLabel}</StatusPill>}
                      <span style={{ fontSize: 12.5, fontWeight: 550 }}>{sug.rule}</span>
                    </div>
                    <div style={{ fontSize: 11.25, color: 'var(--text-muted)' }}>{sug.reason}</div>
                  </div>
                  <div style={{ display: 'flex', gap: 5, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={async () => {
                        const res = await window.agenti.acceptMemorySuggestion(sug.id);
                        if (res.ok) {
                          setMemoryDirty(false);
                          setNotice({ tone: 'success', text: '已采纳并追加至长期记忆' });
                        }
                      }}
                    >
                      <Check size={12} /> 采纳
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => void window.agenti.dismissMemorySuggestion(sug.id)}
                    >
                      <X size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          {(config.memoryEntries || []).filter((e) => e.scope !== 'global').length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
              <div style={{ fontSize: 11.75, fontWeight: 600, color: 'var(--text-secondary)' }}>
                按服务 / 来源分层记忆（仅在命中对应项目时精准注入，不污染其他项目）
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {(config.memoryEntries || [])
                  .filter((e) => e.scope !== 'global')
                  .map((entry) => (
                    <div key={entry.id} className="memory-suggestion-row">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
                        <StatusPill tone={entry.scope === 'service' ? 'accent' : 'purple'}>
                          {entry.scopeLabel || entry.scope}
                        </StatusPill>
                        <span style={{ fontSize: 12.25 }}>{entry.rule}</span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        title="删除此分层记忆"
                        onClick={() =>
                          void onSaveConfig({
                            ...config,
                            memoryEntries: (config.memoryEntries || []).filter((x) => x.id !== entry.id),
                          })
                        }
                      >
                        <X size={13} />
                      </button>
                    </div>
                  ))}
              </div>
            </div>
          )}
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

        <div className="setup-settings-hint">
          <span>需要调整 SSH / 服务参数、AI 执行器、模板分工、MCP 门禁或运行日志？</span>
          <button type="button" className="btn btn-sm" onClick={() => onOpenSettings('settings')}>
            <Settings size={13} /> 前往设置
          </button>
        </div>
      </div>
    </div>
  );
}
