import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  Plug,
  Save,
  ShieldCheck,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import {
  formatOptionShortBadge,
  formatSelectedOptionNote,
  resolveApprovalOptions,
} from '../../shared/approvalOptions';
import type {
  AgentiSnapshot,
  AppConfig,
  AutonomyLevel,
  McpClientRegistrationStatus,
  SafetyGates,
} from '../../shared/types';
import {
  ApprovalOptionsSelector,
  NoticeBanner,
  SettingsList,
  SettingsRow,
  StatusPill,
  ToggleSwitch,
} from './UiPrimitives';

export function PolicyMcpView({
  snapshot,
  onSaveConfig,
  onOpenTask,
}: {
  snapshot: AgentiSnapshot;
  onSaveConfig: (next: AppConfig) => Promise<boolean>;
  onOpenTask: (taskId: string) => void;
}) {
  const [draft, setDraft] = useState<AppConfig>(snapshot.config);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [clients, setClients] = useState<McpClientRegistrationStatus[]>([]);
  const [copiedClient, setCopiedClient] = useState('');
  const [expandedSnippets, setExpandedSnippets] = useState<Record<string, boolean>>({});
  const [selectedApprovalOptions, setSelectedApprovalOptions] = useState<Record<string, string>>({});
  const [showAllClients, setShowAllClients] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'info' | 'success' | 'warn' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (!dirty) setDraft(snapshot.config);
  }, [snapshot.config, dirty]);

  useEffect(() => {
    void window.agenti.getMcpRegistrationStatus().then(setClients);
  }, []);

  const mutatePolicy = (patch: Partial<AppConfig['policy']>) => {
    setDraft((prev) => ({ ...prev, policy: { ...prev.policy, ...patch } }));
    setDirty(true);
  };

  const mutateGates = (patch: Partial<SafetyGates>) => {
    setDraft((prev) => ({
      ...prev,
      policy: { ...prev.policy, gates: { ...prev.policy.gates, ...patch } },
    }));
    setDirty(true);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const ok = await onSaveConfig(draft);
      if (ok) {
        setDirty(false);
        setNotice({ tone: 'success', text: '交付安全门禁与 MCP 策略已生效。' });
      }
    } finally {
      setSaving(false);
    }
  };

  const pendingApprovals = snapshot.approvals.filter((a) => a.status === 'pending');

  const retainedAgentKinds = useMemo(
    () => new Set(snapshot.config.agents.map((a) => a.kind)),
    [snapshot.config.agents],
  );

  const defaultVisibleClients = useMemo(
    () =>
      clients.filter(
        (c) =>
          retainedAgentKinds.has(c.client as AppConfig['agents'][number]['kind']) ||
          c.registered ||
          (c.client === 'cursor' && Boolean(c.installed)),
      ),
    [clients, retainedAgentKinds],
  );

  const hiddenCount = Math.max(0, clients.length - defaultVisibleClients.length);
  const visibleClients = showAllClients ? clients : defaultVisibleClients;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <div className="view-header">
        <div className="view-header-title">
          <ShieldCheck size={18} />
          <h1>交付策略与 MCP 接入中心</h1>
          <StatusPill tone={snapshot.status.mcpListening ? 'success' : 'danger'}>
            MCP {snapshot.status.mcpListening ? '运行中 (27 tools)' : '未启动'}
          </StatusPill>
        </div>
        <div className="view-header-actions">
          {dirty && <StatusPill tone="warn">有未保存修改</StatusPill>}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!dirty || saving}
            onClick={() => void handleSave()}
          >
            <Save size={13} /> {saving ? '保存中...' : '保存策略'}
          </button>
        </div>
      </div>

      <div className="view-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {notice && <NoticeBanner tone={notice.tone} text={notice.text} onDismiss={() => setNotice(null)} />}

        {/* Pending Approvals Queue */}
        {pendingApprovals.length > 0 && (
          <div className="card approval-card">
            <div className="card-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <ShieldAlert size={16} style={{ color: 'var(--warn)' }} />
                <h3 className="card-title">待处理人工审批队列 ({pendingApprovals.length})</h3>
              </div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {pendingApprovals.map((apr) => {
                const linkedTask = snapshot.tasks.find((t) => t.id === apr.taskId);
                const options = resolveApprovalOptions(apr, linkedTask?.messages);
                const selectedOption =
                  options.find((o) => o.id === selectedApprovalOptions[apr.id]) ||
                  options.find((o) => o.recommended) ||
                  options[0];
                return (
                  <div
                    key={apr.id}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      padding: '9px 12px',
                      borderRadius: 8,
                      background: 'var(--bg-surface-2)',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontWeight: 650 }}>{apr.title}</div>
                        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{apr.reason}</div>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                        {apr.taskId && (
                          <button type="button" className="btn btn-sm" onClick={() => onOpenTask(apr.taskId)}>
                            查看线程
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          title="静默关闭此审批单，不唤醒 AI"
                          onClick={() => void window.agenti.dismissApproval({ approvalId: apr.id })}
                        >
                          忽略
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          onClick={() => void window.agenti.rejectRequest({ approvalId: apr.id })}
                        >
                          <XCircle size={12} /> 拒绝
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-success"
                          onClick={() =>
                            void window.agenti.approveRequest({
                              approvalId: apr.id,
                              userNote: selectedOption ? formatSelectedOptionNote(selectedOption) : undefined,
                            })
                          }
                        >
                          <Check size={12} />{' '}
                          {selectedOption
                            ? `批准 ${formatOptionShortBadge(selectedOption)}`
                            : '批准'}
                        </button>
                      </div>
                    </div>
                    {options.length > 0 && (
                      <ApprovalOptionsSelector
                        options={options}
                        selectedId={selectedOption?.id || ''}
                        onSelect={(optionId) =>
                          setSelectedApprovalOptions((prev) => ({ ...prev, [apr.id]: optionId }))
                        }
                        compact
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Global Master Kill Switch & Safety Gates */}
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div>
            <h3 className="card-title">全局自主交付与硬门禁</h3>
            <p className="card-desc">
              所有 MCP 写操作（Git 推送、发版、回滚、缺陷流转）均受此策略网关硬校验保护
            </p>
          </div>

          <div className={`settings-master-bar ${draft.policy.allowAutonomousExecution ? '' : 'is-locked'}`}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 650, fontSize: 13.5, color: 'var(--text-primary)' }}>
                {draft.policy.allowAutonomousExecution ? '允许自主闭环执行' : '已锁定 · 全人工审批模式'}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                {draft.policy.allowAutonomousExecution
                  ? 'Agent 将按下方策略与安全门禁执行自动化交付'
                  : '总开关已关闭，所有写操作均会暂停并弹出人工审批卡片'}
              </div>
            </div>
            <ToggleSwitch
              checked={draft.policy.allowAutonomousExecution}
              onChange={(v) => mutatePolicy({ allowAutonomousExecution: v })}
            />
          </div>

          <div className={`settings-master-dim ${draft.policy.allowAutonomousExecution ? '' : 'is-locked'}`}>
            <div className="settings-section-label">执行策略</div>
            <div className="grid-2" style={{ gap: 12 }}>
              <div className="field">
                <label className="field-label">默认闭环策略级别</label>
                <select
                  className="select select-sm"
                  value={draft.policy.defaultAutonomyLevel}
                  onChange={(e) => mutatePolicy({ defaultAutonomyLevel: e.target.value as AutonomyLevel })}
                >
                  <option value="analyze-only">只读研判 (analyze-only)</option>
                  <option value="approve-before-push">修完待审 (approve-before-push)</option>
                  <option value="approve-before-release">发版前确认 (approve-before-release)</option>
                  <option value="full-auto">全自动闭环 (full-auto)</option>
                </select>
              </div>
              <div className="field">
                <label className="field-label">多服务 / 公共库联动策略</label>
                <select
                  className="select select-sm"
                  value={draft.policy.gates.multiServiceMode}
                  onChange={(e) =>
                    mutateGates({
                      multiServiceMode: e.target.value as SafetyGates['multiServiceMode'],
                    })
                  }
                >
                  <option value="require-approval">影响 ≥2 服务或基座库时需人工审批</option>
                  <option value="auto-topo-order">按 Kahn 拓扑顺序自动依次构建发布</option>
                </select>
              </div>
              <div className="field">
                <label className="field-label">发版健康检查失败策略</label>
                <select
                  className="select select-sm"
                  value={draft.policy.gates.onDeployFailure}
                  onChange={(e) =>
                    mutateGates({
                      onDeployFailure: e.target.value as SafetyGates['onDeployFailure'],
                    })
                  }
                >
                  <option value="return-logs-to-agent">返回失败步骤与日志交 AI 自愈</option>
                  <option value="auto-rollback">自动回滚并汇报原因</option>
                  <option value="pause-for-human">暂停等待人工介入</option>
                </select>
              </div>
              <div className="field">
                <label className="field-label">单任务最大发版失败重试次数</label>
                <div className="settings-field-inline">
                  <input
                    className="input input-sm"
                    type="number"
                    min={0}
                    max={10}
                    value={draft.policy.gates.maxDeployRetriesPerTask}
                    onChange={(e) =>
                      mutateGates({
                        maxDeployRetriesPerTask: Math.max(0, Number(e.target.value) || 0),
                      })
                    }
                  />
                  <span className="settings-inline-unit">次（0 为不自动重试）</span>
                </div>
              </div>
            </div>

            <div className="settings-divider" />

            <div className="grid-2" style={{ gap: 12 }}>
              <div>
                <div className="settings-section-label">安全硬门禁</div>
                <SettingsList>
                  <SettingsRow
                    title="SQL / DDL / 敏感配置强制审批"
                    description="改动涉及数据库脚本或敏感配置时暂停确认"
                    control={
                      <ToggleSwitch
                        checked={draft.policy.gates.requireApprovalOnSqlOrConfig}
                        onChange={(v) => mutateGates({ requireApprovalOnSqlOrConfig: v })}
                      />
                    }
                  />
                  <SettingsRow
                    title="禁止未合并 Worktree 直接发版"
                    description="拦截尚未合入基线的临时工作树发布（可用 workspace_integrate_branch 合入）"
                    control={
                      <ToggleSwitch
                        checked={draft.policy.gates.blockUnmergedWorktreeDeploy}
                        onChange={(v) => mutateGates({ blockUnmergedWorktreeDeploy: v })}
                      />
                    }
                  />
                  <SettingsRow
                    title="自动解决前校验发版成功"
                    description="改动了可部署服务代码但未成功发版或最近发版失败时，阻止全自动关单"
                    control={
                      <ToggleSwitch
                        checked={draft.policy.gates.requireDeployBeforeAutoResolve !== false}
                        onChange={(v) => mutateGates({ requireDeployBeforeAutoResolve: v })}
                      />
                    }
                  />
                </SettingsList>
              </div>

              <div>
                <div className="settings-section-label">自动流转权限</div>
                <SettingsList>
                  <SettingsRow
                    title="自动标记缺陷解决"
                    description="验证发版通过后调用 issue_resolve"
                    control={
                      <ToggleSwitch
                        checked={draft.policy.gates.allowAutoResolve}
                        onChange={(v) => mutateGates({ allowAutoResolve: v })}
                      />
                    }
                  />
                  <SettingsRow
                    title="按团队分工自动转派"
                    description="命中分工规则时调用 issue_assign"
                    control={
                      <ToggleSwitch
                        checked={draft.policy.gates.allowAutoAssignByRole}
                        onChange={(v) => mutateGates({ allowAutoAssignByRole: v })}
                      />
                    }
                  />
                </SettingsList>
              </div>
            </div>
          </div>
        </div>

        {/* Built-in Local MCP Client Registration Center */}
        <div className="card">
          <div className="card-header" style={{ alignItems: 'center' }}>
            <div style={{ minWidth: 0 }}>
              <h3 className="card-title">
                <Plug size={15} style={{ marginRight: 6, verticalAlign: -2 }} />
                内置本地 MCP Server 与 AI 客户端接入中心
              </h3>
              <p className="card-desc">
                仅监听本机回环 <span className="mono">{snapshot.status.mcpUrl || '未启动'}</span>（随机 Bearer Token + 拒浏览器 Origin），开放 27 个安全工具（含只读查库、业务接口自验、多服务拓扑发布与历史案例检索）。
              </p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
              <label className="settings-inline-item" title="0 为随机安全端口">
                <span className="settings-inline-unit">端口</span>
                <input
                  className="input input-sm"
                  type="number"
                  min={0}
                  max={65535}
                  value={draft.mcp.preferredPort}
                  onChange={(e) => {
                    const val = Math.max(0, Number(e.target.value) || 0);
                    setDraft((prev) => ({ ...prev, mcp: { ...prev.mcp, preferredPort: val } }));
                    setDirty(true);
                  }}
                />
              </label>
              <ToggleSwitch
                checked={draft.mcp.enabled}
                onChange={(v) => {
                  setDraft((prev) => ({ ...prev, mcp: { ...prev.mcp, enabled: v } }));
                  setDirty(true);
                }}
              />
            </div>
          </div>

          <div className="mcp-client-list">
            {visibleClients.map((c) => {
              const snippetOpen = Boolean(expandedSnippets[c.client]);
              return (
                <div key={c.client} className={`mcp-client-item ${snippetOpen ? 'is-open' : ''}`}>
                  <div className="mcp-client-row">
                    <div className="mcp-client-info">
                      <div className="mcp-client-title-row">
                        <strong className="mcp-client-name">{c.label}</strong>
                        <StatusPill tone={c.registered ? 'success' : 'neutral'}>
                          {c.registered ? (
                            <>
                              <CheckCircle2 size={11} /> 已注册
                            </>
                          ) : (
                            '未写入配置'
                          )}
                        </StatusPill>
                      </div>
                      {c.note && <div className="mcp-client-note">{c.note}</div>}
                    </div>
                    <div className="mcp-client-actions">
                      {c.client !== 't3' && (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={async () => {
                            const res = await window.agenti.registerMcpClient(c.client);
                            if (res.statuses) setClients(res.statuses);
                            setNotice({ tone: res.ok ? 'success' : 'error', text: res.message });
                          }}
                        >
                          一键写入配置
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          void navigator.clipboard.writeText(c.snippet);
                          setCopiedClient(c.client);
                          setTimeout(() => setCopiedClient(''), 1600);
                        }}
                      >
                        {copiedClient === c.client ? <Check size={12} /> : <Copy size={12} />}
                        {copiedClient === c.client ? '已复制' : '复制片段'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() =>
                          setExpandedSnippets((prev) => ({ ...prev, [c.client]: !snippetOpen }))
                        }
                      >
                        <Code2 size={12} />
                        <span>{snippetOpen ? '收起配置' : '查看配置'}</span>
                        {snippetOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                      </button>
                    </div>
                  </div>
                  {snippetOpen && (
                    <div className="mcp-client-snippet">
                      {c.configPath && <div className="mono mcp-client-path">{c.configPath}</div>}
                      <pre className="mono mcp-client-code">{c.snippet}</pre>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {hiddenCount > 0 && (
            <div style={{ marginTop: 10, display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setShowAllClients((v) => !v)}
              >
                {showAllClients ? '仅显示已保留 / 已安装' : `显示全部客户端（已隐藏 ${hiddenCount} 个）`}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
