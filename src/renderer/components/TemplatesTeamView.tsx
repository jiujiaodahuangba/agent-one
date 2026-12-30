import React, { useEffect, useState } from 'react';
import { BookTemplate, Plus, RefreshCw, Save, Trash2, Users } from 'lucide-react';
import type {
  AgentiSnapshot,
  AppConfig,
  IssueUserOption,
  PromptTemplateItem,
} from '../../shared/types';
import { WORKFLOW_ROLE_PRESETS } from '../../shared/workflowRoles';
import { NoticeBanner, StatusPill } from './UiPrimitives';

export function TemplatesTeamView({
  snapshot,
  onSaveConfig,
}: {
  snapshot: AgentiSnapshot;
  onSaveConfig: (next: AppConfig) => Promise<boolean>;
}) {
  const [tab, setTab] = useState<'templates' | 'team'>('templates');
  const [draft, setDraft] = useState<AppConfig>(snapshot.config);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'info' | 'success' | 'error'; text: string } | null>(null);

  // Team roles state
  const [selectedSourceId, setSelectedSourceId] = useState(snapshot.config.sources[0]?.id || '');
  const [sourceUsers, setSourceUsers] = useState<IssueUserOption[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [newRoleKey, setNewRoleKey] = useState('frontend');
  const [newAccount, setNewAccount] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [newResp, setNewResp] = useState('');

  useEffect(() => {
    if (!dirty) setDraft(snapshot.config);
  }, [snapshot.config, dirty]);

  useEffect(() => {
    if (!selectedSourceId && snapshot.config.sources[0]?.id) {
      setSelectedSourceId(snapshot.config.sources[0].id);
    }
  }, [snapshot.config.sources, selectedSourceId]);

  const loadSourceUsers = async (force = false) => {
    if (!selectedSourceId) return;
    setLoadingUsers(true);
    try {
      const res = await window.agenti.getSourceUsers({ sourceId: selectedSourceId, force });
      if (res.ok) setSourceUsers(res.users);
    } finally {
      setLoadingUsers(false);
    }
  };

  useEffect(() => {
    if (tab === 'team' && selectedSourceId) {
      void loadSourceUsers(false);
    }
  }, [tab, selectedSourceId]);

  const mutate = (fn: (c: AppConfig) => AppConfig) => {
    setDraft((prev) => fn(prev));
    setDirty(true);
  };

  const handleSaveTemplates = async () => {
    setSaving(true);
    try {
      const active =
        draft.dispatch.promptTemplates.find((t) => t.id === draft.dispatch.defaultPromptTemplateId) ||
        draft.dispatch.promptTemplates[0];
      const next: AppConfig = {
        ...draft,
        dispatch: {
          ...draft.dispatch,
          defaultPromptTemplate: active?.content || draft.dispatch.defaultPromptTemplate,
        },
      };
      const ok = await onSaveConfig(next);
      if (ok) {
        setDirty(false);
        setNotice({ tone: 'success', text: '提示词模板库已保存。' });
      }
    } finally {
      setSaving(false);
    }
  };

  const addTemplate = () => {
    const item: PromptTemplateItem = {
      id: `tpl-custom-${Date.now().toString(36)}`,
      name: `自定义交付模板 ${draft.dispatch.promptTemplates.length + 1}`,
      description: '适用于特定业务线或团队工作流',
      content: '请结合 Agent One MCP 工具链完成排查与交付...',
      builtin: false,
    };
    mutate((c) => ({
      ...c,
      dispatch: { ...c.dispatch, promptTemplates: [...c.dispatch.promptTemplates, item] },
    }));
  };

  const handleAddRoleAssignee = async () => {
    if (!selectedSourceId || !newAccount.trim()) return;
    const preset = WORKFLOW_ROLE_PRESETS.find((r) => r.key === newRoleKey);
    const matchedUser = sourceUsers.find((u) => u.value === newAccount.trim());
    await window.agenti.saveRoleAssignee({
      sourceId: selectedSourceId,
      entry: {
        roleKey: newRoleKey,
        roleLabel: preset?.label || newRoleKey,
        responsibility: newResp.trim() || undefined,
        value: newAccount.trim(),
        account: matchedUser?.account || newAccount.trim(),
        label: newLabel.trim() || matchedUser?.label || newAccount.trim(),
      },
    });
    setNewAccount('');
    setNewLabel('');
    setNewResp('');
    setNotice({ tone: 'success', text: '已保存分工指派人（MCP issue_assign --role 自动生效）。' });
  };

  const currentRoles = snapshot.workflowPrefs.roleAssigneesBySource?.[selectedSourceId] || [];
  const defaultResolve = snapshot.workflowPrefs.defaultResolveAssigneeBySource?.[selectedSourceId];
  const defaultAssign = snapshot.workflowPrefs.defaultAssignAssigneeBySource?.[selectedSourceId];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <div className="view-header">
        <div className="view-header-title">
          <BookTemplate size={18} />
          <h1>模板与人员</h1>
          <div className="tabs" style={{ marginLeft: 8 }}>
            <button type="button" className={`tab-btn ${tab === 'templates' ? 'active' : ''}`} onClick={() => setTab('templates')}>
              提示词模板 ({draft.dispatch.promptTemplates.length})
            </button>
            <button type="button" className={`tab-btn ${tab === 'team' ? 'active' : ''}`} onClick={() => setTab('team')}>
              <Users size={12} style={{ marginRight: 4, verticalAlign: -1 }} />
              团队分工与默认接收人
            </button>
          </div>
        </div>
        <div className="view-header-actions">
          {tab === 'templates' && (
            <>
              <button type="button" className="btn btn-sm" onClick={addTemplate}>
                <Plus size={13} /> 新增模板
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!dirty || saving}
                onClick={() => void handleSaveTemplates()}
              >
                <Save size={13} /> {saving ? '保存中...' : '保存模板'}
              </button>
            </>
          )}
        </div>
      </div>

      <div className="view-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {notice && <NoticeBanner tone={notice.tone} text={notice.text} onDismiss={() => setNotice(null)} />}

        {tab === 'templates' &&
          draft.dispatch.promptTemplates.map((tpl, idx) => {
            const isDef = draft.dispatch.defaultPromptTemplateId === tpl.id;
            const updateTpl = (patch: Partial<PromptTemplateItem>) =>
              mutate((c) => {
                const list = [...c.dispatch.promptTemplates];
                list[idx] = { ...list[idx], ...patch };
                return { ...c, dispatch: { ...c.dispatch, promptTemplates: list } };
              });
            return (
              <div key={tpl.id} className="card">
                <div className="card-header">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <strong>{tpl.name}</strong>
                    {tpl.builtin && <StatusPill tone="accent">内置 MCP 模板</StatusPill>}
                    {isDef && <StatusPill tone="success">默认启用</StatusPill>}
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {!isDef && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() =>
                          mutate((c) => ({
                            ...c,
                            dispatch: { ...c.dispatch, defaultPromptTemplateId: tpl.id },
                          }))
                        }
                      >
                        设为默认
                      </button>
                    )}
                    {!tpl.builtin && (
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() =>
                          mutate((c) => ({
                            ...c,
                            dispatch: {
                              ...c.dispatch,
                              promptTemplates: c.dispatch.promptTemplates.filter((x) => x.id !== tpl.id),
                            },
                          }))
                        }
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </div>
                <div className="grid-2" style={{ marginBottom: 8 }}>
                  <div className="field">
                    <label className="field-label">模板名称</label>
                    <input
                      className="input input-sm"
                      value={tpl.name}
                      onChange={(e) => updateTpl({ name: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label className="field-label">用途说明</label>
                    <input
                      className="input input-sm"
                      value={tpl.description || ''}
                      onChange={(e) => updateTpl({ description: e.target.value })}
                    />
                  </div>
                </div>
                <textarea
                  className="textarea"
                  rows={6}
                  value={tpl.content}
                  onChange={(e) => updateTpl({ content: e.target.value })}
                />
              </div>
            );
          })}

        {tab === 'team' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="card">
              <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                <span style={{ fontWeight: 600, fontSize: 13 }}>当前配置来源：</span>
                <select
                  className="select select-sm"
                  style={{ width: 240 }}
                  value={selectedSourceId}
                  onChange={(e) => setSelectedSourceId(e.target.value)}
                >
                  {snapshot.config.sources.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.kind})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={loadingUsers || !selectedSourceId}
                  onClick={() => void loadSourceUsers(true)}
                >
                  <RefreshCw size={13} /> {loadingUsers ? '拉取中...' : `同步来源成员 (${sourceUsers.length})`}
                </button>
              </div>
            </div>

            {selectedSourceId && (
              <>
                <div className="card">
                  <h3 className="card-title" style={{ marginBottom: 10 }}>
                    默认修复 / 指派接收人
                  </h3>
                  <div className="grid-2">
                    <div className="field">
                      <label className="field-label">默认「修复」复测人（留空回退提单人）</label>
                      <select
                        className="select select-sm"
                        value={defaultResolve?.value || ''}
                        onChange={async (e) => {
                          const val = e.target.value;
                          const u = sourceUsers.find((x) => x.value === val) || null;
                          await window.agenti.setDefaultWorkflowAssignee({
                            sourceId: selectedSourceId,
                            action: 'resolve',
                            contact: u,
                          });
                        }}
                      >
                        <option value="">回退原提单人</option>
                        {sourceUsers.map((u) => (
                          <option key={u.value} value={u.value}>
                            {u.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="field">
                      <label className="field-label">默认「指派」兜底接收人</label>
                      <select
                        className="select select-sm"
                        value={defaultAssign?.value || ''}
                        onChange={async (e) => {
                          const val = e.target.value;
                          const u = sourceUsers.find((x) => x.value === val) || null;
                          await window.agenti.setDefaultWorkflowAssignee({
                            sourceId: selectedSourceId,
                            action: 'assign',
                            contact: u,
                          });
                        }}
                      >
                        <option value="">不设置兜底</option>
                        {sourceUsers.map((u) => (
                          <option key={u.value} value={u.value}>
                            {u.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>

                <div className="card">
                  <div className="card-header">
                    <div>
                      <h3 className="card-title">按分工配置指派人（产品 / 前端 / 后端 / 测试 / 运维）</h3>
                      <p className="card-desc">AI 调用 MCP issue_assign(role="frontend") 时自动解析到此处对应人员</p>
                    </div>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 }}>
                    {currentRoles.map((r) => (
                      <div
                        key={r.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          padding: '8px 11px',
                          borderRadius: 7,
                          background: 'var(--bg-surface-2)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <StatusPill tone="accent">{r.roleLabel}</StatusPill>
                          <strong>{r.label}</strong>
                          <span className="mono" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            {r.value}
                          </span>
                          {r.responsibility && (
                            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                              · {r.responsibility}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          onClick={() =>
                            void window.agenti.deleteRoleAssignee({
                              sourceId: selectedSourceId,
                              entryId: r.id,
                            })
                          }
                        >
                          <Trash2 size={12} /> 移除
                        </button>
                      </div>
                    ))}
                  </div>

                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <select
                      className="select select-sm"
                      style={{ width: 120 }}
                      value={newRoleKey}
                      onChange={(e) => setNewRoleKey(e.target.value)}
                    >
                      {WORKFLOW_ROLE_PRESETS.map((p) => (
                        <option key={p.key} value={p.key}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                    <select
                      className="select select-sm"
                      style={{ width: 200 }}
                      value={sourceUsers.some((u) => u.value === newAccount) ? newAccount : ''}
                      onChange={(e) => {
                        const u = sourceUsers.find((x) => x.value === e.target.value);
                        if (u) {
                          setNewAccount(u.value);
                          setNewLabel(u.label);
                        }
                      }}
                    >
                      <option value="">从来源成员选择...</option>
                      {sourceUsers.map((u) => (
                        <option key={u.value} value={u.value}>
                          {u.label}
                        </option>
                      ))}
                    </select>
                    <input
                      className="input input-sm"
                      style={{ width: 140 }}
                      placeholder="或输入账号..."
                      value={newAccount}
                      onChange={(e) => setNewAccount(e.target.value)}
                    />
                    <input
                      className="input input-sm"
                      style={{ flex: 1, minWidth: 160 }}
                      placeholder="职责范围说明（可选）"
                      value={newResp}
                      onChange={(e) => setNewResp(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={!newAccount.trim()}
                      onClick={() => void handleAddRoleAssignee()}
                    >
                      <Plus size={13} /> 添加分工
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
