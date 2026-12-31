import { useEffect, useMemo, useState } from 'react';
import { Bot, CheckCircle2, ExternalLink, Loader2, Send, Sparkles, UserPlus } from 'lucide-react';
import type {
  IssueHandoffAction,
  IssueItem,
  IssueWorkflowMeta,
  WorkflowPreferences,
} from '../../shared/types';
import { buildQuickAssigneeChips } from '../../shared/workflowRoles';
import { ModalShell, NoticeBanner, StatusPill } from './UiPrimitives';

export function IssueHandoffModal({
  issue,
  initialAction,
  taskId,
  workflowPrefs,
  llmNotePolishReady = false,
  onClose,
  onCompleted,
  onDispatchedToTask,
}: {
  issue: IssueItem;
  initialAction: IssueHandoffAction;
  taskId?: string;
  workflowPrefs: WorkflowPreferences;
  llmNotePolishReady?: boolean;
  onClose: () => void;
  onCompleted: (msg: string) => void;
  onDispatchedToTask?: (taskId: string) => void;
}) {
  const [action, setAction] = useState<IssueHandoffAction>(initialAction);
  const [meta, setMeta] = useState<IssueWorkflowMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const [assignedTo, setAssignedTo] = useState('');
  const [resolution, setResolution] = useState('fixed');
  const [resolvedBuild, setResolvedBuild] = useState('trunk');
  const [consumed, setConsumed] = useState(workflowPrefs.lastConsumed || '0.5');
  const [comment, setComment] = useState('');
  const [polishing, setPolishing] = useState(false);
  const [closeIssue, setCloseIssue] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    void window.agenti
      .getIssueWorkflowMeta({ issueKey: issue.key, taskId })
      .then((res) => {
        if (!alive) return;
        if (!res.ok || !res.meta) {
          setError(res.error || '拉取流转元信息失败');
          return;
        }
        setMeta(res.meta);
        const defBuild =
          workflowPrefs.lastBuildBySource?.[issue.sourceId] ||
          res.meta.builds?.[0]?.value ||
          'trunk';
        setResolvedBuild(defBuild);
        if (initialAction === 'resolve') {
          setAssignedTo(res.meta.defaultResolveAssignee || res.meta.defaultQaAssignee || '');
        } else {
          setAssignedTo(res.meta.defaultAssignAssignee || '');
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [issue.key, issue.sourceId, taskId, initialAction, workflowPrefs.lastBuildBySource]);

  const chips = useMemo(() => {
    const srcId = issue.sourceId;
    return buildQuickAssigneeChips({
      action,
      defaultContact:
        action === 'resolve'
          ? workflowPrefs.defaultResolveAssigneeBySource?.[srcId]
          : workflowPrefs.defaultAssignAssigneeBySource?.[srcId],
      qaReporter: meta?.defaultQaAssignee
        ? { value: meta.defaultQaAssignee, label: meta.defaultQaLabel }
        : null,
      roleAssignees: meta?.roleAssignees || workflowPrefs.roleAssigneesBySource?.[srcId] || [],
      recentContacts: workflowPrefs.recentBySource?.[srcId] || [],
    });
  }, [action, issue.sourceId, meta, workflowPrefs]);

  const selectedUserLabel = useMemo(() => {
    const u = meta?.users.find((x) => x.value === assignedTo);
    if (u) return u.label;
    const c = chips.find((x) => x.value === assignedTo);
    return c?.fullLabel || assignedTo;
  }, [assignedTo, meta, chips]);

  const buildPayload = () => ({
    issueKey: issue.key,
    taskId,
    action,
    assignedTo: assignedTo.trim() || undefined,
    assignedToLabel: selectedUserLabel || undefined,
    resolution: action === 'resolve' ? resolution : undefined,
    resolvedBuild: action === 'resolve' ? resolvedBuild : undefined,
    consumed: action === 'resolve' && consumed ? Number(consumed) : undefined,
    closeIssue: action === 'resolve' ? closeIssue : undefined,
    comment: comment.trim() || undefined,
  });

  const handleAgentSubmit = async () => {
    setError('');
    if (action === 'assign' && !assignedTo.trim()) {
      setError('请选择或填写目标指派人');
      return;
    }
    setSubmitting(true);
    try {
      const res = await window.agenti.handoffIssueViaAgent(buildPayload());
      if (!res.ok) {
        setError(res.error || '交给 AI 执行流转失败');
        return;
      }
      onCompleted(res.message || `已交给 AI 执行缺陷 #${issue.externalId} 流转`);
      if (res.taskId && onDispatchedToTask) {
        onDispatchedToTask(res.taskId);
      }
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  const handleDirectSubmit = async () => {
    setError('');
    if (!comment.trim()) {
      setError('直接提交时请填写流转备注；若希望自动整理排查与发版结论，请点击「交给 AI 修复/指派」');
      return;
    }
    if (action === 'assign' && !assignedTo.trim()) {
      setError('请选择或填写目标指派人');
      return;
    }
    setSubmitting(true);
    try {
      const res = await window.agenti.handoffIssue(buildPayload());
      if (!res.ok) {
        setError(res.error || '提交失败');
        return;
      }
      onCompleted(res.message || `缺陷 #${issue.externalId} 流转成功`);
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  const fallbackUrl =
    action === 'resolve' ? meta?.fallbackResolveUrl || issue.webUrl : meta?.fallbackAssignUrl || issue.webUrl;

  return (
    <ModalShell
      title={`${issue.sourceName} #${issue.externalId} 缺陷流转`}
      subtitle={issue.title}
      onClose={onClose}
      footer={
        <>
          {fallbackUrl && (
            <button
              type="button"
              className="btn btn-ghost"
              style={{ marginRight: 'auto' }}
              onClick={() => void window.agenti.openExternal(fallbackUrl)}
            >
              <ExternalLink size={14} /> 网页打开
            </button>
          )}
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn"
            disabled={submitting || loading}
            onClick={() => void handleDirectSubmit()}
          >
            <Send size={13} /> 直接提交
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={submitting || loading}
            onClick={() => void handleAgentSubmit()}
          >
            {submitting ? <Loader2 size={14} /> : <Bot size={14} />}
            {action === 'resolve' ? '交给 AI 修复' : '交给 AI 指派'}
          </button>
        </>
      }
    >
      <div className="tabs">
        <button
          type="button"
          className={`tab-btn ${action === 'resolve' ? 'active' : ''}`}
          onClick={() => {
            setAction('resolve');
            if (meta) {
              setAssignedTo(meta.defaultResolveAssignee || meta.defaultQaAssignee || '');
            }
          }}
        >
          <CheckCircle2 size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
          修复
        </button>
        <button
          type="button"
          className={`tab-btn ${action === 'assign' ? 'active' : ''}`}
          onClick={() => {
            setAction('assign');
            if (meta) {
              setAssignedTo(meta.defaultAssignAssignee || '');
            }
          }}
        >
          <UserPlus size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
          指派
        </button>
      </div>

      {error && <NoticeBanner tone="error" text={error} onDismiss={() => setError('')} />}
      {meta?.warning && <NoticeBanner tone="warn" text={meta.warning} />}

      {meta?.gitPreflight && (
        <div className="notice-banner info" style={{ marginBottom: 0 }}>
          <span>Git 预检：{meta.gitPreflight.summary}</span>
        </div>
      )}

      {loading ? (
        <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)' }}>
          正在拉取成员、版本与团队分工信息...
        </div>
      ) : (
        <>
          <div className="field">
            <label className="field-label">
              {action === 'resolve' ? '指派给（复测人）' : '指派给（同事）'}
            </label>
            {chips.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 4 }}>
                {chips.map((c) => {
                  const selected = assignedTo === c.value;
                  return (
                    <button
                      key={c.value}
                      type="button"
                      title={c.tooltip}
                      className={`btn btn-sm ${selected ? 'btn-primary' : ''}`}
                      onClick={() => setAssignedTo(c.value)}
                    >
                      <StatusPill tone={selected ? 'neutral' : 'accent'}>{c.badge}</StatusPill>
                      {c.shortName}
                    </button>
                  );
                })}
              </div>
            )}
            <div style={{ display: 'flex', gap: 8 }}>
              <select
                className="select"
                value={meta?.users.some((u) => u.value === assignedTo) ? assignedTo : ''}
                onChange={(e) => {
                  if (e.target.value) setAssignedTo(e.target.value);
                }}
              >
                <option value="">从来源成员列表选择...</option>
                {(meta?.users || []).map((u) => (
                  <option key={u.value} value={u.value}>
                    {u.label}
                  </option>
                ))}
              </select>
              <input
                className="input"
                placeholder="或直接输入账号标识..."
                value={assignedTo}
                onChange={(e) => setAssignedTo(e.target.value)}
              />
            </div>
          </div>

          {action === 'resolve' && meta?.supportsResolution && (
            <div className="grid-2">
              <div className="field">
                <label className="field-label">修复方案</label>
                <select
                  className="select"
                  value={resolution}
                  onChange={(e) => setResolution(e.target.value)}
                >
                  {(meta.resolutions || []).map((r) => (
                    <option key={r.value} value={r.value}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </div>
              {meta.supportsBuild && (
                <div className="field">
                  <label className="field-label">修复版本</label>
                  <select
                    className="select"
                    value={resolvedBuild}
                    onChange={(e) => setResolvedBuild(e.target.value)}
                  >
                    {(meta.builds || [{ value: 'trunk', label: '主干 (trunk)' }]).map((b) => (
                      <option key={b.value} value={b.value}>
                        {b.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          )}

          {action === 'resolve' && meta?.supportsConsumed && (
            <div className="field">
              <label className="field-label">修复耗时（小时，支持自动兼容禅道 fixDuration 表单）</label>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input
                  className="input"
                  style={{ maxWidth: 140 }}
                  type="number"
                  step="0.5"
                  min="0.1"
                  value={consumed}
                  onChange={(e) => setConsumed(e.target.value)}
                />
                {['0.5', '1', '2'].map((v) => (
                  <button
                    key={v}
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setConsumed(v)}
                  >
                    {v}h
                  </button>
                ))}
              </div>
            </div>
          )}

          {action === 'resolve' && meta?.supportsCloseOnResolve && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={closeIssue}
                onChange={(e) => setCloseIssue(e.target.checked)}
              />
              提交备注后同时关闭该 Issue
            </label>
          )}

          <div className="field">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <label className="field-label" style={{ marginBottom: 0 }}>
                流转备注 / 补充要点（交给 AI 时可留空由 AI 自动撰写明确备注；直接提交时必填）
              </label>
              <button
                type="button"
                className="btn btn-sm"
                style={{ height: 24, padding: '0 8px', fontSize: 11.5, flexShrink: 0 }}
                disabled={!llmNotePolishReady || polishing}
                title={
                  llmNotePolishReady
                    ? '使用轻量辅助大模型根据当前缺陷与处理摘要生成/润色备注'
                    : '请先在「设置 → 执行引擎」启用轻量辅助大模型 API Key'
                }
                onClick={async () => {
                  setPolishing(true);
                  setError('');
                  try {
                    const res = await window.agenti.polishHandoffNote({
                      issueKey: issue.key,
                      taskId,
                      action,
                      assignedToLabel: selectedUserLabel || undefined,
                      resolution: action === 'resolve' ? resolution : undefined,
                      draftComment: comment.trim() || undefined,
                    });
                    if (!res.ok || !res.note) {
                      setError(res.error || 'AI 润色失败');
                      return;
                    }
                    setComment(res.note);
                  } finally {
                    setPolishing(false);
                  }
                }}
              >
                {polishing ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
                {polishing ? '润色中...' : 'AI 润色'}
              </button>
            </div>
            <textarea
              className="textarea"
              rows={5}
              placeholder={
                action === 'resolve'
                  ? '可留空由 AI 自动汇总根因、修复改动、已发环境与复测步骤；或补充需提醒测试的要点...'
                  : '可留空由 AI 自动汇总排查结论与接口线索；或补充需接手同事确认的具体事项...'
              }
              value={comment}
              onChange={(e) => setComment(e.target.value)}
            />
          </div>
        </>
      )}
    </ModalShell>
  );
}
