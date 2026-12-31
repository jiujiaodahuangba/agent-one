import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  Check,
  CheckCircle2,
  Play,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react';
import { formatOptionShortBadge } from '../../shared/approvalOptions';
import type { ResolvedTheme, ToastPayload } from '../../shared/types';
import { StatusPill } from '../components/UiPrimitives';

function getToastTone(payload: ToastPayload): 'warn' | 'danger' | 'success' | 'accent' {
  if (payload.kind === 'approval') return 'warn';
  if (payload.kind === 'service_alert') return 'danger';
  if (payload.kind === 'task') {
    if (payload.taskEvent?.status === 'failed') return 'danger';
    if (payload.taskEvent?.status === 'completed') return 'success';
  }
  return 'accent';
}

export function ToastApp() {
  const [payload, setPayload] = useState<ToastPayload | null>(null);
  const [theme, setTheme] = useState<ResolvedTheme>('light');

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    const offPayload = window.agenti.onToastPayload((p) => {
      setPayload(p);
      setTheme(p.theme);
    });
    const offTheme = window.agenti.onThemeChanged(setTheme);
    window.agenti.toastReady();
    return () => {
      offPayload();
      offTheme();
    };
  }, []);

  if (!payload) return null;

  const approvalOptions =
    payload.kind === 'approval' ? payload.approvalEvent?.options || [] : [];
  const recommendedOption =
    approvalOptions.find((o) => o.recommended) || approvalOptions[0] || null;
  const isDecisionApproval = payload.kind === 'approval' && approvalOptions.length > 0;

  const tone = getToastTone(payload);

  const renderIcon = () => {
    if (payload.kind === 'approval') return <ShieldAlert size={16} />;
    if (payload.kind === 'service_alert' || (payload.kind === 'task' && tone === 'danger')) {
      return <AlertTriangle size={16} />;
    }
    if (payload.kind === 'task' && tone === 'success') return <CheckCircle2 size={16} />;
    return <Bell size={16} />;
  };

  return (
    <div
      className="toast-root"
      onMouseEnter={() => window.agenti.toastSetPaused(true)}
      onMouseLeave={() => window.agenti.toastSetPaused(false)}
    >
      <div className={`toast-card is-${tone}`}>
        <div className={`toast-accent-bar is-${tone}`} aria-hidden="true" />

        <div className="toast-header">
          <div className="toast-header-left">
            <span className={`toast-icon-badge is-${tone}`}>{renderIcon()}</span>
            <div className="toast-header-copy">
              <div className="toast-title">{payload.title}</div>
              <div className="toast-subtitle" title={payload.subtitle}>
                {payload.subtitle}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="toast-close-btn"
            aria-label="关闭通知"
            onClick={() => window.agenti.toastClose()}
          >
            <X size={13} />
          </button>
        </div>

        <div className="toast-body">
          {payload.kind === 'approval' && payload.approvalEvent && (
            <div className="toast-stack">
              <div className="toast-item-title" title={payload.approvalEvent.title}>
                {payload.approvalEvent.title}
              </div>
              <div
                className="toast-item-desc is-compact-clamp"
                title={payload.approvalEvent.reason}
              >
                {payload.approvalEvent.reason}
              </div>
              {isDecisionApproval && (
                <div
                  className="toast-decision-summary"
                  title={approvalOptions.map((o) => o.label).join('\n')}
                >
                  <StatusPill tone="warn">共 {approvalOptions.length} 个方案</StatusPill>
                  {recommendedOption && (
                    <StatusPill tone="accent">
                      推荐 {formatOptionShortBadge(recommendedOption)}
                    </StatusPill>
                  )}
                </div>
              )}
              {!isDecisionApproval &&
                payload.approvalEvent.services &&
                payload.approvalEvent.services.length > 0 && (
                  <div className="toast-tags">
                    {payload.approvalEvent.services.slice(0, 4).map((s) => (
                      <StatusPill key={s} tone="accent">
                        {s}
                      </StatusPill>
                    ))}
                    {payload.approvalEvent.services.length > 4 && (
                      <StatusPill>+{payload.approvalEvent.services.length - 4}</StatusPill>
                    )}
                  </div>
                )}
            </div>
          )}

          {payload.kind === 'task' && payload.taskEvent && (
            <div className="toast-stack">
              <div className="toast-item-title">
                {payload.taskEvent.issueKey.startsWith('chat:')
                  ? payload.taskEvent.issueTitle
                  : `#${payload.taskEvent.externalId} ${payload.taskEvent.issueTitle}`}
              </div>
              <div className="toast-item-desc">
                {(payload.taskEvent.error || payload.taskEvent.summary || '任务已结束，点击查看详情。').replace(
                  /`+/g,
                  '',
                )}
              </div>
            </div>
          )}

          {payload.kind === 'service_alert' && payload.serviceAlertEvent && (
            <div className="toast-stack">
              <div className="toast-item-title">
                {payload.serviceAlertEvent.serviceName}（
                {payload.serviceAlertEvent.status === 'stopped' ? '已停止' : '状态异常'}）
                {payload.serviceAlertEvent.suspectIssueExternalId
                  ? ` · 疑似 #${payload.serviceAlertEvent.suspectIssueExternalId} 发版引起`
                  : ''}
              </div>
              <div className="toast-item-desc">{payload.serviceAlertEvent.summary}</div>
              {payload.serviceAlertEvent.errorHighlight && (
                <pre className="mono toast-error-snippet">
                  {payload.serviceAlertEvent.errorHighlight}
                </pre>
              )}
            </div>
          )}

          {payload.kind === 'issue' && (
            <div className="toast-issue-list">
              {payload.events.slice(0, 3).map((ev) => (
                <div key={ev.issue.key} className="toast-issue-row">
                  <div className="toast-issue-row-title" title={`#${ev.issue.externalId} ${ev.issue.title}`}>
                    <span className="mono toast-issue-id">#{ev.issue.externalId}</span>
                    <span>{ev.issue.title}</span>
                  </div>
                  <div className="toast-issue-row-actions">
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                      onClick={() => void window.agenti.toastDispatchIssue(ev.issue.key)}
                    >
                      <Play size={10} /> 派发
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                      onClick={() => window.agenti.toastOpenIssue(ev.issue.key)}
                    >
                      查看
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                      onClick={() => void window.agenti.toastParkIssue(ev.issue.key)}
                    >
                      挂起
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="toast-footer">
          {payload.kind === 'approval' && payload.approvalEvent && (
            isDecisionApproval ? (
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  title="静默关闭此审批单，不唤醒 AI"
                  onClick={() => void window.agenti.toastDismissApproval(payload.approvalEvent!.approvalId)}
                >
                  忽略
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  style={{ marginLeft: 'auto' }}
                  onClick={() => window.agenti.toastOpenTask(payload.approvalEvent!.taskId)}
                >
                  去线程选择
                </button>
              </>
            ) : (
              <>
                {payload.approvalEvent.taskId && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => window.agenti.toastOpenTask(payload.approvalEvent!.taskId)}
                  >
                    详情
                  </button>
                )}
                <div style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    title="静默关闭此审批单，不唤醒 AI"
                    onClick={() => void window.agenti.toastDismissApproval(payload.approvalEvent!.approvalId)}
                  >
                    忽略
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={() => void window.agenti.toastRejectRequest(payload.approvalEvent!.approvalId)}
                  >
                    <XCircle size={12} /> 拒绝
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-success"
                    onClick={() =>
                      void window.agenti.toastApproveRequest(payload.approvalEvent!.approvalId)
                    }
                  >
                    <Check size={12} /> 批准
                  </button>
                </div>
              </>
            )
          )}

          {payload.kind === 'task' && payload.taskEvent && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              style={{ marginLeft: 'auto' }}
              onClick={() => window.agenti.toastOpenTask(payload.taskEvent!.taskId)}
            >
              打开对话线程
            </button>
          )}

          {payload.kind === 'service_alert' && payload.serviceAlertEvent && (
            <div style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
              {payload.serviceAlertEvent.suspectTaskId && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => window.agenti.toastOpenTask(payload.serviceAlertEvent!.suspectTaskId!)}
                >
                  原发版线程
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  void window.agenti.toastRollbackServiceAlert(
                    payload.serviceAlertEvent!.serviceId,
                    payload.serviceAlertEvent!.alertId,
                  )
                }
              >
                <RotateCcw size={12} /> 一键回滚
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() =>
                  void window.agenti.toastInvestigateServiceAlert(payload.serviceAlertEvent!.alertId)
                }
              >
                <Sparkles size={12} /> AI 排查日志
              </button>
            </div>
          )}

          {payload.kind === 'issue' && payload.events[0] && (
            <>
              <span className="toast-footer-hint">共 {payload.events.length} 条变更</span>
              <button
                type="button"
                className="btn btn-sm"
                style={{ marginLeft: 'auto' }}
                onClick={() => window.agenti.toastOpenIssue(payload.events[0].issue.key)}
              >
                打开收件箱
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
