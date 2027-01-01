import { useEffect, useMemo, useState } from 'react';
import {
  Bot,
  CheckCircle2,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import { createDefaultAgents } from '../../shared/agentDefaults';
import type {
  AgentConfig,
  AgentHealthStatus,
  AgentOptionItem,
  AgentiSnapshot,
  AppConfig,
  LlmHelperConfig,
  LlmProtocol,
} from '../../shared/types';
import { NoticeBanner, SettingsList, SettingsRow, StatusPill, ToggleSwitch } from './UiPrimitives';

const DEFAULT_LLM_CONFIG: LlmHelperConfig = {
  enabled: false,
  protocol: 'openai-compatible',
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat',
  enableForTriage: true,
  enableForLogSummary: true,
  enableForMemoryExtract: true,
  enableForNotePolish: true,
  timeoutMs: 25_000,
};

const LLM_PRESETS: ReadonlyArray<{
  label: string;
  protocol: LlmProtocol;
  baseUrl: string;
  model: string;
}> = [
  {
    label: 'DeepSeek',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  },
  {
    label: 'OpenAI',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  },
  {
    label: '通义千问',
    protocol: 'openai-compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
  },
  {
    label: '智谱 GLM',
    protocol: 'openai-compatible',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash',
  },
  {
    label: 'Anthropic',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-3-5-haiku-latest',
  },
  {
    label: 'Google Gemini',
    protocol: 'google',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-flash',
  },
];

function renderGroupedModelOptions(models: AgentOptionItem[]) {
  const ungrouped: AgentOptionItem[] = [];
  const groups: Array<{ name: string; items: AgentOptionItem[] }> = [];
  for (const m of models) {
    if (!m.group) {
      ungrouped.push(m);
      continue;
    }
    let bucket = groups.find((g) => g.name === m.group);
    if (!bucket) {
      bucket = { name: m.group, items: [] };
      groups.push(bucket);
    }
    bucket.items.push(m);
  }
  return (
    <>
      {ungrouped.map((m) => (
        <option key={m.value} value={m.value}>
          {m.label}
        </option>
      ))}
      {groups.map((g) => (
        <optgroup key={g.name} label={g.name}>
          {g.items.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </optgroup>
      ))}
    </>
  );
}

export function AgentsView({
  snapshot,
  healthMap,
  checkingHealth,
  onRefreshHealth,
  onSaveConfig,
}: {
  snapshot: AgentiSnapshot;
  healthMap: Record<string, AgentHealthStatus>;
  checkingHealth: boolean;
  onRefreshHealth: (force?: boolean, targetAgents?: AgentConfig[]) => Promise<void>;
  onSaveConfig: (next: AppConfig) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<AppConfig>(snapshot.config);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showLlmKey, setShowLlmKey] = useState(false);
  const [testingLlm, setTestingLlm] = useState(false);
  const [llmTestResult, setLlmTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [notice, setNotice] = useState<{ tone: 'info' | 'success' | 'error'; text: string } | null>(null);

  const llmDraft: LlmHelperConfig = {
    ...DEFAULT_LLM_CONFIG,
    ...(draft.llm || {}),
  };

  const updateLlm = (patch: Partial<LlmHelperConfig>) => {
    setLlmTestResult(null);
    mutate((c) => ({
      ...c,
      llm: { ...DEFAULT_LLM_CONFIG, ...(c.llm || {}), ...patch },
    }));
  };

  const llmUsage = snapshot.llmUsage;

  const handleResetLlmUsage = async () => {
    try {
      await window.agenti.resetLlmUsage();
      setNotice({ tone: 'info', text: '已清零轻量辅助模型的 Token 统计。' });
    } catch (err) {
      setNotice({ tone: 'error', text: (err as Error).message || '清零统计失败' });
    }
  };

  const handleTestLlm = async () => {
    setTestingLlm(true);
    setLlmTestResult(null);
    try {
      const res = await window.agenti.testLlmConnection(llmDraft);
      setLlmTestResult({ ok: res.ok, text: res.message || res.error || (res.ok ? '连接成功' : '连接失败') });
    } catch (err) {
      setLlmTestResult({ ok: false, text: (err as Error).message || '探测异常' });
    } finally {
      setTestingLlm(false);
    }
  };

  useEffect(() => {
    if (!dirty) setDraft(snapshot.config);
  }, [snapshot.config, dirty]);

  const mutate = (fn: (c: AppConfig) => AppConfig) => {
    setDraft((prev) => fn(prev));
    setDirty(true);
  };

  const missingBuiltins = useMemo(() => {
    const existingIds = new Set(draft.agents.map((a) => a.id));
    return createDefaultAgents().filter((a) => !existingIds.has(a.id));
  }, [draft.agents]);

  const handleDeleteAgent = (agent: AgentConfig) => {
    if (draft.agents.length <= 1) return;
    mutate((c) => {
      const remaining = c.agents.filter((a) => a.id !== agent.id);
      const nextDefaultId =
        c.defaultAgentId === agent.id
          ? (remaining.find((a) => a.enabled) || remaining[0])?.id || ''
          : c.defaultAgentId;
      return {
        ...c,
        agents: remaining,
        defaultAgentId: nextDefaultId,
      };
    });
    setNotice({ tone: 'info', text: `已移除「${agent.name}」，点击「保存配置」后生效。` });
  };

  const handleRestoreBuiltins = () => {
    if (missingBuiltins.length === 0) return;
    mutate((c) => {
      const existingIds = new Set(c.agents.map((a) => a.id));
      const toAdd = createDefaultAgents().filter((a) => !existingIds.has(a.id));
      return { ...c, agents: [...c.agents, ...toAdd] };
    });
    void onRefreshHealth(false, missingBuiltins);
    setNotice({ tone: 'info', text: `已恢复 ${missingBuiltins.length} 个内置执行器，点击「保存配置」后生效。` });
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const ok = await onSaveConfig(draft);
      if (ok) {
        setDirty(false);
        setNotice({ tone: 'success', text: 'AI 执行器配置已保存。' });
      }
    } finally {
      setSaving(false);
    }
  };

  const addCustomAgent = () => {
    const custom: AgentConfig = {
      id: `agent-custom-${Date.now().toString(36)}`,
      name: '自定义 CLI Agent',
      kind: 'custom',
      enabled: true,
      cliPath: '',
      customArgsTemplate: '--repo {{workDir}} --prompt-file {{promptFile}}',
    };
    mutate((c) => ({ ...c, agents: [...c.agents, custom] }));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <div className="view-header">
        <div className="view-header-title">
          <Bot size={18} />
          <h1>AI 执行器</h1>
          <StatusPill tone="accent">{draft.agents.length} 个引擎</StatusPill>
        </div>
        <div className="view-header-actions">
          {missingBuiltins.length > 0 && (
            <button
              type="button"
              className="btn btn-sm"
              title={`恢复已移除的内置执行器：${missingBuiltins.map((a) => a.name).join('、')}`}
              onClick={handleRestoreBuiltins}
            >
              <RotateCcw size={13} /> 恢复内置 ({missingBuiltins.length})
            </button>
          )}
          <button type="button" className="btn btn-sm" onClick={addCustomAgent}>
            <Plus size={13} /> 自定义 CLI
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={checkingHealth}
            onClick={() => void onRefreshHealth(true, draft.agents)}
          >
            <RefreshCw size={13} className={checkingHealth ? 'spin' : ''} />
            {checkingHealth ? '探测中...' : '重新探测环境与模型'}
          </button>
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

      <div className="view-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {notice && <NoticeBanner tone={notice.tone} text={notice.text} onDismiss={() => setNotice(null)} />}

        {/* Lightweight Decision-Layer LLM API Key Card */}
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="card-header" style={{ marginBottom: 0, alignItems: 'center' }}>
            <div style={{ minWidth: 0 }}>
              <h3 className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                <Sparkles size={15} style={{ color: 'var(--accent-text)' }} />
                轻量辅助大模型（API Key · 只读决策层）
                <StatusPill tone="neutral">Vercel AI SDK · Zod</StatusPill>
                {llmDraft.enabled && llmDraft.apiKey?.trim() ? (
                  <StatusPill tone="success">已启用 · {llmDraft.model || '未填模型'}</StatusPill>
                ) : llmDraft.enabled ? (
                  <StatusPill tone="warn">待填写 API Key</StatusPill>
                ) : (
                  <StatusPill tone="neutral">未启用</StatusPill>
                )}
              </h3>
              <p className="card-desc">
                基于 Vercel AI SDK + Zod 结构化校验，仅用于缺陷自动分诊、异常日志摘要、记忆规则提炼与流转备注润色（与下方 CLI 执行器完全并行、互不替代；失败或未配置自动回退规则引擎）。API Key 经系统钥匙串加密保存。
              </p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
              <button
                type="button"
                className="btn btn-sm"
                disabled={testingLlm || !llmDraft.apiKey?.trim() || !llmDraft.baseUrl?.trim()}
                onClick={() => void handleTestLlm()}
              >
                <KeyRound size={12} />
                {testingLlm ? '测试中...' : '测试连通性'}
              </button>
              <ToggleSwitch
                checked={llmDraft.enabled}
                onChange={(v) => updateLlm({ enabled: v })}
              />
            </div>
          </div>

          {llmTestResult && (
            <NoticeBanner
              inline
              tone={llmTestResult.ok ? 'success' : 'error'}
              text={llmTestResult.text}
              onDismiss={() => setLlmTestResult(null)}
            />
          )}

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, color: 'var(--text-muted)', marginRight: 2 }}>快捷预设</span>
            {LLM_PRESETS.map((preset) => {
              const matched =
                llmDraft.protocol === preset.protocol &&
                llmDraft.baseUrl.replace(/\/+$/, '') === preset.baseUrl;
              return (
                <button
                  key={preset.label}
                  type="button"
                  className={`btn btn-sm ${matched ? 'btn-primary' : ''}`}
                  style={{ height: 24, padding: '0 9px', fontSize: 11.5 }}
                  onClick={() =>
                    updateLlm({
                      protocol: preset.protocol,
                      baseUrl: preset.baseUrl,
                      model: preset.model,
                    })
                  }
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <div className="grid-2" style={{ gap: 10 }}>
            <div className="field">
              <label className="field-label">接口协议</label>
              <select
                className="select select-sm"
                value={llmDraft.protocol}
                onChange={(e) => updateLlm({ protocol: e.target.value as LlmProtocol })}
              >
                <option value="openai-compatible">OpenAI 兼容 (/chat/completions)</option>
                <option value="anthropic">Anthropic (/v1/messages)</option>
                <option value="google">Google Gemini (原生 v1beta)</option>
              </select>
            </div>
            <div className="field">
              <label className="field-label">模型名称 (Model)</label>
              <input
                className="input input-sm mono"
                placeholder="例如：deepseek-chat / gpt-4o-mini / qwen-plus"
                value={llmDraft.model}
                onChange={(e) => updateLlm({ model: e.target.value })}
              />
            </div>
            <div className="field">
              <label className="field-label">Base URL</label>
              <input
                className="input input-sm mono"
                placeholder="https://api.deepseek.com/v1"
                value={llmDraft.baseUrl}
                onChange={(e) => updateLlm({ baseUrl: e.target.value })}
              />
            </div>
            <div className="field">
              <label className="field-label">API Key（本地加密存储，不导出明文）</label>
              <div style={{ display: 'flex', gap: 5 }}>
                <input
                  className="input input-sm mono"
                  type={showLlmKey ? 'text' : 'password'}
                  placeholder="sk-..."
                  value={llmDraft.apiKey || ''}
                  onChange={(e) => updateLlm({ apiKey: e.target.value })}
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  title={showLlmKey ? '隐藏 Key' : '显示 Key'}
                  onClick={() => setShowLlmKey((v) => !v)}
                >
                  {showLlmKey ? <EyeOff size={13} /> : <Eye size={13} />}
                </button>
              </div>
            </div>
          </div>

          <SettingsList grid>
            <SettingsRow
              title="缺陷自动分诊"
              description="低置信度或模糊缺陷自动调用模型判断归属与风险"
              control={
                <ToggleSwitch
                  checked={llmDraft.enableForTriage}
                  onChange={(v) => updateLlm({ enableForTriage: v })}
                />
              }
            />
            <SettingsRow
              title="异常日志摘要"
              description="服务巡检告警时总结最可能根因并附原始关键报错行"
              control={
                <ToggleSwitch
                  checked={llmDraft.enableForLogSummary}
                  onChange={(v) => updateLlm({ enableForLogSummary: v })}
                />
              }
            />
            <SettingsRow
              title="记忆规则提炼"
              description="从对话纠正与审批反馈中提取可长期复用的团队习惯"
              control={
                <ToggleSwitch
                  checked={llmDraft.enableForMemoryExtract}
                  onChange={(v) => updateLlm({ enableForMemoryExtract: v })}
                />
              }
            />
            <SettingsRow
              title="流转备注润色"
              description="在修复 / 指派弹窗内一键生成简洁准确的流转说明"
              control={
                <ToggleSwitch
                  checked={llmDraft.enableForNotePolish}
                  onChange={(v) => updateLlm({ enableForNotePolish: v })}
                />
              }
            />
          </SettingsList>

          {llmUsage && llmUsage.totalCalls > 0 && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                flexWrap: 'wrap',
                padding: '8px 11px',
                borderRadius: 10,
                background: 'var(--bg-subtle)',
                border: '1px solid var(--border-subtle)',
                fontSize: 12,
                color: 'var(--text-secondary)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <span>
                  累计调用 <strong>{llmUsage.totalCalls}</strong> 次
                </span>
                <span className="mono" style={{ fontSize: 11.5 }}>
                  输入 {llmUsage.promptTokens.toLocaleString()} · 输出 {llmUsage.completionTokens.toLocaleString()} · 共{' '}
                  <strong>{llmUsage.totalTokens.toLocaleString()}</strong> tokens
                </span>
                {llmUsage.lastModel && (
                  <span style={{ color: 'var(--text-muted)' }}>最近：{llmUsage.lastModel}</span>
                )}
              </div>
              <button
                type="button"
                className="btn btn-sm"
                style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
                onClick={() => void handleResetLlmUsage()}
              >
                <RotateCcw size={11} /> 清零统计
              </button>
            </div>
          )}
        </div>

        {draft.agents.map((agent, idx) => {
          const h = healthMap[agent.id];
          const isDefault = draft.defaultAgentId === agent.id;
          const detectedModels = h?.detectedModels || [];
          const hasSavedCustomModel =
            Boolean(agent.model) && !detectedModels.some((m) => m.value === agent.model);

          const updateAgent = (patch: Partial<AgentConfig>) =>
            mutate((c) => {
              const list = [...c.agents];
              list[idx] = { ...list[idx], ...patch };
              return { ...c, agents: list };
            });

          return (
            <div key={agent.id} className="card">
              <div className="card-header">
                <div style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}>
                  <ToggleSwitch checked={agent.enabled} onChange={(v) => updateAgent({ enabled: v })} />
                  <strong>{agent.name}</strong>
                  <StatusPill>{agent.kind}</StatusPill>
                  {h?.available ? (
                    <StatusPill tone="success">
                      <CheckCircle2 size={11} /> {h.version || '就绪'}
                    </StatusPill>
                  ) : h ? (
                    <StatusPill tone="danger">
                      <XCircle size={11} /> 不可用
                    </StatusPill>
                  ) : (
                    <StatusPill>待探测</StatusPill>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className={`btn btn-sm ${isDefault ? 'btn-primary' : ''}`}
                    onClick={() => mutate((c) => ({ ...c, defaultAgentId: agent.id }))}
                  >
                    {isDefault ? '当前默认执行器' : '设为默认'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={draft.agents.length <= 1}
                    title={draft.agents.length <= 1 ? '至少保留一个执行器' : `移除 ${agent.name}`}
                    onClick={() => handleDeleteAgent(agent)}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>

              {h?.error && (
                <div style={{ fontSize: 12, color: 'var(--danger)', marginBottom: 8 }}>{h.error}</div>
              )}

              <div className="grid-3">
                <div className="field">
                  <label className="field-label">CLI 可执行路径（留空自动发现）</label>
                  <div style={{ display: 'flex', gap: 5 }}>
                    <input
                      className="input input-sm"
                      placeholder={h?.cliPath || '自动发现'}
                      value={agent.cliPath}
                      onChange={(e) => updateAgent({ cliPath: e.target.value })}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={async () => {
                        const fp = await window.agenti.selectFile();
                        if (fp) updateAgent({ cliPath: fp });
                      }}
                    >
                      <FolderOpen size={13} />
                    </button>
                  </div>
                </div>

                {agent.kind === 't3' && (
                  <div className="field">
                    <label className="field-label">T3 Provider 实例</label>
                    <select
                      className="select select-sm"
                      value={agent.t3Provider || ''}
                      onChange={(e) => {
                        const nextProvider = e.target.value;
                        const updatedAgent: AgentConfig = {
                          ...agent,
                          t3Provider: nextProvider,
                          model: '',
                        };
                        updateAgent({ t3Provider: nextProvider, model: '' });
                        void onRefreshHealth(false, [updatedAgent]);
                      }}
                    >
                      <option value="">沿用 T3 默认实例</option>
                      {(h?.detectedProviders || []).map((p) => (
                        <option
                          key={p.value}
                          value={p.value}
                          disabled={p.label.includes('[T3中已禁用]')}
                        >
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {agent.kind !== 'custom' && (
                  <div className="field">
                    <label className="field-label">
                      默认模型 {h?.loadingModels ? '(拉取最新模型中...)' : ''}
                    </label>
                    <select
                      className="select select-sm"
                      value={agent.model || ''}
                      onChange={(e) => updateAgent({ model: e.target.value })}
                    >
                      <option value="">
                        沿用本机默认{h?.defaultModelHint ? ` (${h.defaultModelHint})` : ''}
                      </option>
                      {hasSavedCustomModel && (
                        <option value={agent.model}>{agent.model} (已保存)</option>
                      )}
                      {renderGroupedModelOptions(detectedModels)}
                    </select>
                  </div>
                )}

                {agent.kind !== 'custom' && (
                  <div className="field">
                    <label className="field-label">默认推理强度</label>
                    <select
                      className="select select-sm"
                      value={agent.reasoningEffort || ''}
                      onChange={(e) =>
                        updateAgent({ reasoningEffort: e.target.value as AgentConfig['reasoningEffort'] })
                      }
                    >
                      <option value="">默认</option>
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                      <option value="xhigh">XHigh</option>
                    </select>
                  </div>
                )}

                {agent.kind === 'codex' && (
                  <div className="field">
                    <label className="field-label">Codex 写文件沙箱</label>
                    <select
                      className="select select-sm"
                      value={agent.codexSandbox || 'workspace-write'}
                      onChange={(e) =>
                        updateAgent({ codexSandbox: e.target.value as AgentConfig['codexSandbox'] })
                      }
                    >
                      <option value="workspace-write">工作区读写 (workspace-write)</option>
                      <option value="danger-full-access">完全访问 (danger-full-access)</option>
                      <option value="read-only">强制只读 (read-only)</option>
                    </select>
                  </div>
                )}

                {agent.kind === 'antigravity' && (
                  <div className="field">
                    <label className="field-label">Antigravity 交互权限模式</label>
                    <select
                      className="select select-sm"
                      value={agent.agyMode || 'accept-edits'}
                      onChange={(e) =>
                        updateAgent({ agyMode: e.target.value as AgentConfig['agyMode'] })
                      }
                    >
                      <option value="accept-edits">自动接受修改 (accept-edits)</option>
                      <option value="auto">全自动执行 (auto)</option>
                      <option value="plan">仅规划只读 (plan)</option>
                    </select>
                  </div>
                )}

                {agent.kind === 'codebuddy' && (
                  <div className="field">
                    <label className="field-label">CodeBuddy 权限模式</label>
                    <select
                      className="select select-sm"
                      value={agent.codebuddyPermissionMode || 'acceptEdits'}
                      onChange={(e) =>
                        updateAgent({
                          codebuddyPermissionMode: e.target.value as AgentConfig['codebuddyPermissionMode'],
                        })
                      }
                    >
                      <option value="acceptEdits">自动接受修改 (acceptEdits)</option>
                      <option value="auto">智能放行 (auto)</option>
                      <option value="bypassPermissions">跳过交互确认 (bypassPermissions)</option>
                      <option value="plan">只读规划 (plan)</option>
                    </select>
                    <span className="field-hint">
                      Agent One 内置 MCP 已自动预放行；无交互下如需执行命令或外部 MCP，请切为 auto 或 bypassPermissions
                    </span>
                  </div>
                )}

                {agent.kind === 'claude' && (
                  <div className="field">
                    <label className="field-label">Claude Code 权限模式</label>
                    <select
                      className="select select-sm"
                      value={agent.claudePermissionMode || 'acceptEdits'}
                      onChange={(e) =>
                        updateAgent({
                          claudePermissionMode: e.target.value as AgentConfig['claudePermissionMode'],
                        })
                      }
                    >
                      <option value="acceptEdits">自动接受修改 (acceptEdits)</option>
                      <option value="bypassPermissions">无交互直通 (bypassPermissions)</option>
                      <option value="plan">只读规划 (plan)</option>
                      <option value="default">默认确认 (default)</option>
                    </select>
                  </div>
                )}

                {agent.kind === 'custom' && (
                  <>
                    <div className="field">
                      <label className="field-label">显示名称</label>
                      <input
                        className="input input-sm"
                        value={agent.name}
                        onChange={(e) => updateAgent({ name: e.target.value })}
                      />
                    </div>
                    <div className="field">
                      <label className="field-label">
                        参数模板（支持 {'{{workDir}} {{promptFile}} {{issueId}}'}）
                      </label>
                      <input
                        className="input input-sm mono"
                        value={agent.customArgsTemplate || ''}
                        onChange={(e) => updateAgent({ customArgsTemplate: e.target.value })}
                      />
                    </div>
                  </>
                )}

                <div className="field">
                  <label className="field-label">附加 CLI 参数（可选）</label>
                  <input
                    className="input input-sm mono"
                    placeholder="例如：--verbose"
                    value={agent.extraArgs || ''}
                    onChange={(e) => updateAgent({ extraArgs: e.target.value })}
                  />
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
