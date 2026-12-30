import React, { useEffect, useMemo, useState } from 'react';
import { Bot, CheckCircle2, FolderOpen, Plus, RefreshCw, RotateCcw, Save, Trash2, XCircle } from 'lucide-react';
import { createDefaultAgents } from '../../shared/agentDefaults';
import type {
  AgentConfig,
  AgentHealthStatus,
  AgentOptionItem,
  AgentiSnapshot,
  AppConfig,
} from '../../shared/types';
import { NoticeBanner, StatusPill, ToggleSwitch } from './UiPrimitives';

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
  const [notice, setNotice] = useState<{ tone: 'info' | 'success' | 'error'; text: string } | null>(null);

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
                      <option value="bypassPermissions">跳过交互确认 (bypassPermissions)</option>
                      <option value="plan">只读规划 (plan)</option>
                    </select>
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
