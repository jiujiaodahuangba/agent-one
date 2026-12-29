import React, { useEffect, useState } from 'react';
import { Bot, CheckCircle2, FolderOpen, RefreshCw, Save, XCircle } from 'lucide-react';
import type {
  AgentConfig,
  AgentHealthStatus,
  AgentiSnapshot,
  AppConfig,
} from '../../shared/types';
import { NoticeBanner, StatusPill, ToggleSwitch } from './UiPrimitives';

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
  onRefreshHealth: (force?: boolean) => Promise<void>;
  onSaveConfig: (next: AppConfig) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<AppConfig>(snapshot.config);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (!dirty) setDraft(snapshot.config);
  }, [snapshot.config, dirty]);

  const mutate = (fn: (c: AppConfig) => AppConfig) => {
    setDraft((prev) => fn(prev));
    setDirty(true);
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

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <div className="view-header">
        <div className="view-header-title">
          <Bot size={18} />
          <h1>AI 执行器</h1>
          <StatusPill tone="accent">{draft.agents.length} 个引擎</StatusPill>
        </div>
        <div className="view-header-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={checkingHealth}
            onClick={() => void onRefreshHealth(true)}
          >
            <RefreshCw size={13} /> {checkingHealth ? '探测中...' : '重新探测环境与模型'}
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
          const updateAgent = (patch: Partial<AgentConfig>) =>
            mutate((c) => {
              const list = [...c.agents];
              list[idx] = { ...list[idx], ...patch };
              return { ...c, agents: list };
            });

          return (
            <div key={agent.id} className="card">
              <div className="card-header">
                <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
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
                <button
                  type="button"
                  className={`btn btn-sm ${isDefault ? 'btn-primary' : ''}`}
                  onClick={() => mutate((c) => ({ ...c, defaultAgentId: agent.id }))}
                >
                  {isDefault ? '当前默认执行器' : '设为默认'}
                </button>
              </div>

              {h?.error && (
                <div style={{ fontSize: 12, color: 'var(--danger)', marginBottom: 8 }}>{h.error}</div>
              )}

              <div className="grid-3">
                <div className="field">
                  <label className="field-label">CLI 路径（留空自动发现）</label>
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
                      onChange={(e) => updateAgent({ t3Provider: e.target.value })}
                    >
                      <option value="">沿用 T3 默认实例</option>
                      {(h?.detectedProviders || []).map((p) => (
                        <option key={p.value} value={p.value}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="field">
                  <label className="field-label">
                    默认模型 {h?.loadingModels ? '(后台拉取中...)' : ''}
                  </label>
                  <select
                    className="select select-sm"
                    value={agent.model || ''}
                    onChange={(e) => updateAgent({ model: e.target.value })}
                  >
                    <option value="">
                      沿用本机默认{h?.defaultModelHint ? ` (${h.defaultModelHint})` : ''}
                    </option>
                    {(h?.detectedModels || []).map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </div>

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
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
