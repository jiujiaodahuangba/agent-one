import React, { useEffect, useState } from 'react';
import {
  Bug,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Link2,
  Plus,
  Save,
  Trash2,
  Wifi,
} from 'lucide-react';
import { parseSourceFromUrl } from '../../shared/sourceParser';
import type { AgentiSnapshot, AppConfig, IssueSourceConfig, SourceKind } from '../../shared/types';
import { NoticeBanner, StatusPill, ToggleSwitch } from './UiPrimitives';

function summarizeSource(src: IssueSourceConfig, webhookPort: number): string {
  if (src.kind === 'zentao') {
    const prod = src.productId ? `产品 #${src.productId}` : '全产品';
    return `${prod} · ${src.account || '待填账号'} · ${src.baseUrl || '待填地址'}`;
  }
  if (src.kind === 'github') return src.githubRepo || '待填 owner/repo';
  if (src.kind === 'gitlab') return src.gitlabProjectId || '待填 group/project';
  if (src.kind === 'custom-rest') return src.restUrl || '待填 REST JSON URL';
  return `POST http://127.0.0.1:${webhookPort}/webhook/${src.id}`;
}

export function SourcesView({
  snapshot,
  onSaveConfig,
}: {
  snapshot: AgentiSnapshot;
  onSaveConfig: (next: AppConfig) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<AppConfig>(snapshot.config);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pasteUrl, setPasteUrl] = useState('');
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState('');
  const [notice, setNotice] = useState<{ tone: 'info' | 'success' | 'warn' | 'error'; text: string } | null>(null);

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
        setNotice({ tone: 'success', text: '缺陷来源配置已保存（凭据已通过系统安全存储加密）。' });
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSmartParse = () => {
    const parsed = parseSourceFromUrl(pasteUrl);
    if (!parsed) {
      setNotice({ tone: 'warn', text: '未能从该链接识别出禅道 / GitHub / GitLab 来源，请手动选择类型添加。' });
      return;
    }
    parsed.shareCredentialsWithAgent = false;
    setExpandedIds((prev) => ({ ...prev, [parsed.id]: true }));
    mutate((c) => ({ ...c, sources: [parsed, ...c.sources] }));
    setPasteUrl('');
    setNotice({ tone: 'success', text: `已识别来源「${parsed.name}」，补充凭据后点击保存即可。` });
  };

  const addSource = (kind: SourceKind) => {
    const id = `src-${Date.now().toString(36)}`;
    const src: IssueSourceConfig = {
      id,
      name:
        kind === 'zentao'
          ? '禅道项目'
          : kind === 'github'
            ? 'GitHub Issues'
            : kind === 'gitlab'
              ? 'GitLab Issues'
              : kind === 'webhook'
                ? '本地 Webhook'
                : '自定义 REST 来源',
      kind,
      enabled: true,
      onlyAssignedToMe: kind === 'zentao',
      onlyActive: kind === 'zentao',
      shareCredentialsWithAgent: false,
      ...(kind === 'custom-rest'
        ? {
            restHeadersJson: '{}',
            restItemsPath: 'data',
            restFieldId: 'id',
            restFieldTitle: 'title',
            restFieldStatus: 'status',
            restFieldDescription: 'description',
            restFieldUrl: 'url',
            restFieldAssignee: 'assignee',
            restFieldPriority: 'priority',
          }
        : {}),
    };
    setExpandedIds((prev) => ({ ...prev, [id]: true }));
    mutate((c) => ({ ...c, sources: [src, ...c.sources] }));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <div className="view-header">
        <div className="view-header-title">
          <Bug size={18} />
          <h1>缺陷来源</h1>
          <StatusPill tone="accent">{draft.sources.length} 个来源</StatusPill>
        </div>
        <div className="view-header-actions">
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

        <div className="card">
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <div style={{ flex: 1, minWidth: 260, display: 'flex', gap: 6 }}>
              <input
                className="input input-sm"
                placeholder="粘贴禅道列表页 / GitHub / GitLab 链接自动识别创建..."
                value={pasteUrl}
                onChange={(e) => setPasteUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSmartParse();
                }}
              />
              <button type="button" className="btn btn-sm" onClick={handleSmartParse}>
                <Link2 size={13} /> 智能识别
              </button>
            </div>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => addSource('zentao')}>
              <Plus size={13} /> 禅道
            </button>
            <button type="button" className="btn btn-sm" onClick={() => addSource('github')}>
              <Plus size={13} /> GitHub
            </button>
            <button type="button" className="btn btn-sm" onClick={() => addSource('gitlab')}>
              <Plus size={13} /> GitLab
            </button>
            <button type="button" className="btn btn-sm" onClick={() => addSource('custom-rest')}>
              <Plus size={13} /> 自定义 REST
            </button>
            <button type="button" className="btn btn-sm" onClick={() => addSource('webhook')}>
              <Plus size={13} /> Webhook
            </button>
          </div>
        </div>

        {draft.sources.map((src, idx) => {
          const isOpen = expandedIds[src.id] ?? draft.sources.length <= 3;
          const updateSrc = (patch: Partial<IssueSourceConfig>) =>
            mutate((c) => {
              const list = [...c.sources];
              list[idx] = { ...list[idx], ...patch };
              return { ...c, sources: list };
            });

          const webhookEndpoint = `http://127.0.0.1:${draft.webhook.port || 19886}/webhook/${src.id}`;

          return (
            <div key={src.id} className="card" style={{ padding: '13px 16px' }}>
              <div className="card-header" style={{ marginBottom: isOpen ? 12 : 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
                  <ToggleSwitch checked={src.enabled} onChange={(v) => updateSrc({ enabled: v })} />
                  <strong>{src.name}</strong>
                  <StatusPill tone="accent">{src.kind}</StatusPill>
                  {snapshot.workflowPrefs.preferWebResolveBySource?.[src.id] && (
                    <StatusPill tone="success">解决走 Web 表单</StatusPill>
                  )}
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    {summarizeSource(src, draft.webhook.port || 19886)}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                  {src.kind !== 'webhook' && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={async () => {
                        setNotice({ tone: 'info', text: `正在测试来源「${src.name}」...` });
                        const res = await window.agenti.testSource(src);
                        setNotice({ tone: res.ok ? 'success' : 'error', text: res.message });
                      }}
                    >
                      <Wifi size={13} /> 测试连接
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setExpandedIds((prev) => ({ ...prev, [src.id]: !isOpen }))}
                  >
                    {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    {isOpen ? '收起' : '编辑'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={() => mutate((c) => ({ ...c, sources: c.sources.filter((x) => x.id !== src.id) }))}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>

              {isOpen && (
                <>
                  <div className="grid-3">
                    <div className="field">
                      <label className="field-label">来源名称</label>
                      <input
                        className="input input-sm"
                        value={src.name}
                        onChange={(e) => updateSrc({ name: e.target.value })}
                      />
                    </div>
                    {src.kind === 'zentao' && (
                      <>
                        <div className="field">
                          <label className="field-label">禅道 REST API 地址 (api.php/v1)</label>
                          <input
                            className="input input-sm"
                            placeholder="http://host:port/api.php/v1"
                            value={src.baseUrl || ''}
                            onChange={(e) => updateSrc({ baseUrl: e.target.value })}
                          />
                        </div>
                        <div className="field">
                          <label className="field-label">禅道 Web 根地址</label>
                          <input
                            className="input input-sm"
                            placeholder="http://host:port"
                            value={src.webBaseUrl || ''}
                            onChange={(e) => updateSrc({ webBaseUrl: e.target.value })}
                          />
                        </div>
                      </>
                    )}
                    {src.kind === 'github' && (
                      <>
                        <div className="field">
                          <label className="field-label">GitHub 仓库 (owner/repo)</label>
                          <input
                            className="input input-sm"
                            value={src.githubRepo || ''}
                            onChange={(e) => updateSrc({ githubRepo: e.target.value })}
                          />
                        </div>
                        <div className="field">
                          <label className="field-label">Access Token（加密存储）</label>
                          <input
                            className="input input-sm"
                            type="password"
                            value={src.githubToken || ''}
                            onChange={(e) => updateSrc({ githubToken: e.target.value })}
                          />
                        </div>
                      </>
                    )}
                    {src.kind === 'gitlab' && (
                      <>
                        <div className="field">
                          <label className="field-label">GitLab 地址 / 项目路径</label>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <input
                              className="input input-sm"
                              placeholder="https://gitlab.example.com"
                              value={src.gitlabUrl || ''}
                              onChange={(e) => updateSrc({ gitlabUrl: e.target.value })}
                            />
                            <input
                              className="input input-sm"
                              placeholder="group/project"
                              value={src.gitlabProjectId || ''}
                              onChange={(e) => updateSrc({ gitlabProjectId: e.target.value })}
                            />
                          </div>
                        </div>
                        <div className="field">
                          <label className="field-label">Private Token（加密存储）</label>
                          <input
                            className="input input-sm"
                            type="password"
                            value={src.gitlabToken || ''}
                            onChange={(e) => updateSrc({ gitlabToken: e.target.value })}
                          />
                        </div>
                      </>
                    )}
                    {src.kind === 'webhook' && (
                      <>
                        <div className="field">
                          <label className="field-label">本机推送地址（需在系统设置开启 Webhook 监听）</label>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <input className="input input-sm mono" readOnly value={webhookEndpoint} />
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => {
                                void navigator.clipboard.writeText(webhookEndpoint);
                                setCopiedId(src.id);
                                setTimeout(() => setCopiedId(''), 1500);
                              }}
                            >
                              {copiedId === src.id ? <Check size={12} /> : <Copy size={12} />}
                            </button>
                          </div>
                        </div>
                        <div className="field">
                          <label className="field-label">Webhook Secret (X-Webhook-Secret)</label>
                          <input
                            className="input input-sm"
                            type="password"
                            value={src.webhookSecret || ''}
                            onChange={(e) => updateSrc({ webhookSecret: e.target.value })}
                          />
                        </div>
                      </>
                    )}
                    {src.kind === 'custom-rest' && (
                      <>
                        <div className="field">
                          <label className="field-label">REST JSON 接口 URL</label>
                          <input
                            className="input input-sm"
                            placeholder="https://api.example.com/issues"
                            value={src.restUrl || ''}
                            onChange={(e) => updateSrc({ restUrl: e.target.value })}
                          />
                        </div>
                        <div className="field">
                          <label className="field-label">列表数据路径 (如 data.items)</label>
                          <input
                            className="input input-sm"
                            value={src.restItemsPath || ''}
                            onChange={(e) => updateSrc({ restItemsPath: e.target.value })}
                          />
                        </div>
                      </>
                    )}
                  </div>

                  {src.kind === 'github' && (
                    <div className="grid-2" style={{ marginTop: 10 }}>
                      <div className="field">
                        <label className="field-label">指派人筛选（可选）</label>
                        <input
                          className="input input-sm"
                          placeholder="GitHub 用户名"
                          value={src.githubAssignee || ''}
                          onChange={(e) => updateSrc({ githubAssignee: e.target.value })}
                        />
                      </div>
                      <div className="field">
                        <label className="field-label">标签筛选（逗号分隔，可选）</label>
                        <input
                          className="input input-sm"
                          placeholder="bug, p1"
                          value={src.githubLabels || ''}
                          onChange={(e) => updateSrc({ githubLabels: e.target.value })}
                        />
                      </div>
                    </div>
                  )}

                  {src.kind === 'gitlab' && (
                    <div className="grid-2" style={{ marginTop: 10 }}>
                      <div className="field">
                        <label className="field-label">指派人筛选（可选）</label>
                        <input
                          className="input input-sm"
                          placeholder="GitLab 用户名"
                          value={src.gitlabAssignee || ''}
                          onChange={(e) => updateSrc({ gitlabAssignee: e.target.value })}
                        />
                      </div>
                      <div className="field">
                        <label className="field-label">标签筛选（逗号分隔，可选）</label>
                        <input
                          className="input input-sm"
                          placeholder="bug, backend"
                          value={src.gitlabLabels || ''}
                          onChange={(e) => updateSrc({ gitlabLabels: e.target.value })}
                        />
                      </div>
                    </div>
                  )}

                  {src.kind === 'custom-rest' && (
                    <div className="grid-3" style={{ marginTop: 10 }}>
                      <div className="field">
                        <label className="field-label">请求头 JSON（加密存储）</label>
                        <input
                          className="input input-sm mono"
                          placeholder='{"Authorization":"Bearer ..."}'
                          value={src.restHeadersJson || ''}
                          onChange={(e) => updateSrc({ restHeadersJson: e.target.value })}
                        />
                      </div>
                      <div className="field">
                        <label className="field-label">ID / 标题 / 状态字段名</label>
                        <div style={{ display: 'flex', gap: 5 }}>
                          <input
                            className="input input-sm"
                            placeholder="id"
                            value={src.restFieldId || ''}
                            onChange={(e) => updateSrc({ restFieldId: e.target.value })}
                          />
                          <input
                            className="input input-sm"
                            placeholder="title"
                            value={src.restFieldTitle || ''}
                            onChange={(e) => updateSrc({ restFieldTitle: e.target.value })}
                          />
                          <input
                            className="input input-sm"
                            placeholder="status"
                            value={src.restFieldStatus || ''}
                            onChange={(e) => updateSrc({ restFieldStatus: e.target.value })}
                          />
                        </div>
                      </div>
                      <div className="field">
                        <label className="field-label">指派人 / 优先级 / 链接字段名</label>
                        <div style={{ display: 'flex', gap: 5 }}>
                          <input
                            className="input input-sm"
                            placeholder="assignee"
                            value={src.restFieldAssignee || ''}
                            onChange={(e) => updateSrc({ restFieldAssignee: e.target.value })}
                          />
                          <input
                            className="input input-sm"
                            placeholder="priority"
                            value={src.restFieldPriority || ''}
                            onChange={(e) => updateSrc({ restFieldPriority: e.target.value })}
                          />
                          <input
                            className="input input-sm"
                            placeholder="url"
                            value={src.restFieldUrl || ''}
                            onChange={(e) => updateSrc({ restFieldUrl: e.target.value })}
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {src.kind === 'zentao' && (
                    <div className="grid-3" style={{ marginTop: 10 }}>
                      <div className="field">
                        <label className="field-label">禅道账号</label>
                        <input
                          className="input input-sm"
                          value={src.account || ''}
                          onChange={(e) => updateSrc({ account: e.target.value })}
                        />
                      </div>
                      <div className="field">
                        <label className="field-label">禅道密码（加密存储，不透传给 AI）</label>
                        <input
                          className="input input-sm"
                          type="password"
                          value={src.password || ''}
                          onChange={(e) => updateSrc({ password: e.target.value })}
                        />
                      </div>
                      <div className="field">
                        <label className="field-label">产品 ID（留空拉取全部）</label>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                          <input
                            className="input input-sm"
                            style={{ width: 90 }}
                            type="number"
                            value={src.productId ?? ''}
                            onChange={(e) =>
                              updateSrc({ productId: e.target.value ? Number(e.target.value) : null })
                            }
                          />
                          <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                            <input
                              type="checkbox"
                              checked={Boolean(src.onlyAssignedToMe)}
                              onChange={(e) => updateSrc({ onlyAssignedToMe: e.target.checked })}
                            />
                            仅指派给我
                          </label>
                          <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                            <input
                              type="checkbox"
                              checked={Boolean(src.onlyActive)}
                              onChange={(e) => updateSrc({ onlyActive: e.target.checked })}
                            />
                            仅激活
                          </label>
                        </div>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
