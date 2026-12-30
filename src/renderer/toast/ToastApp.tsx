import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check, CheckCircle2, Play, RotateCcw, ShieldAlert, Sparkles, X, XCircle } from 'lucide-react';
import type { ResolvedTheme, ToastPayload } from '../../shared/types';
import { StatusPill } from '../components/UiPrimitives';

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

  return (
    <div
      className="toast-root"
      onMouseEnter={() => window.agenti.toastSetPaused(true)}
      onMouseLeave={() => window.agenti.toastSetPaused(false)}
    >
      <div
        className="toast-card"
        style={{
          borderLeft:
            payload.kind === 'approval'
              ? '3px solid var(--warn)'
              : payload.kind === 'service_alert' ||
                  (payload.kind === 'task' && payload.taskEvent?.status === 'failed')
                ? '3px solid var(--danger-solid)'
                : undefined,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '11px 14px',
            borderBottom: '1px solid var(--border-subtle)',
            background:
              payload.kind === 'approval'
                ? 'var(--warn-soft)'
                : payload.kind === 'service_alert' ||
                    (payload.kind === 'task' && payload.taskEvent?.status === 'failed')
                  ? 'var(--danger-soft)'
                  : 'var(--glass-sidebar)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            {payload.kind === 'approval' ? (
              <ShieldAlert size={16} style={{ color: 'var(--warn)', flexShrink: 0 }} />
            ) : payload.kind === 'service_alert' ? (
              <AlertTriangle size={16} style={{ color: 'var(--danger-solid)', flexShrink: 0 }} />
            ) : (
              <CheckCircle2 size={16} style={{ color: 'var(--accent-text)', flexShrink: 0 }} />
            )}
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: 13.5 }}>{payload.title}</div>
              <div
                style={{
                  fontSize: 11.5,
                  color: 'var(--text-secondary)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {payload.subtitle}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={() => window.agenti.toastClose()}
          >
            <X size={14} />
          </button>
        </div>

        <div style={{ flex: 1, padding: '12px 14px', overflowY: 'auto', fontSize: 12.5 }}>
          {payload.kind === 'approval' && payload.approvalEvent && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontWeight: 650 }}>{payload.approvalEvent.title}</div>
              <div style={{ color: 'var(--text-secondary)' }}>{payload.approvalEvent.reason}</div>
              {payload.approvalEvent.services && payload.approvalEvent.services.length > 0 && (
                <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                  {payload.approvalEvent.services.map((s) => (
                    <StatusPill key={s} tone="accent">
                      {s}
                    </StatusPill>
                  ))}
                </div>
              )}
              <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                {payload.approvalEvent.taskId && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => window.agenti.toastOpenTask(payload.approvalEvent!.taskId)}
                  >
                    查看详情
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  style={{ marginLeft: 'auto' }}
                  onClick={() => void window.agenti.toastRejectRequest(payload.approvalEvent!.approvalId)}
                >
                  <XCircle size={12} /> 拒绝
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-success"
                  onClick={() => void window.agenti.toastApproveRequest(payload.approvalEvent!.approvalId)}
                >
                  <Check size={12} /> 批准继续
                </button>
              </div>
            </div>
          )}

          {payload.kind === 'task' && payload.taskEvent && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontWeight: 650 }}>
                {payload.taskEvent.issueKey.startsWith('chat:')
                  ? payload.taskEvent.issueTitle
                  : `#${payload.taskEvent.externalId} ${payload.taskEvent.issueTitle}`}
              </div>
              <div style={{ color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                {(payload.taskEvent.error || payload.taskEvent.summary || '任务已结束，点击查看详情。').replace(
                  /`+/g,
                  '',
                )}
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 4 }}>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => window.agenti.toastOpenTask(payload.taskEvent!.taskId)}
                >
                  打开对话线程
                </button>
              </div>
            </div>
          )}

          {payload.kind === 'service_alert' && payload.serviceAlertEvent && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontWeight: 650 }}>
                {payload.serviceAlertEvent.serviceName}（
                {payload.serviceAlertEvent.status === 'stopped' ? '已停止' : '状态异常'}）
              </div>
              <div style={{ color: 'var(--text-secondary)' }}>{payload.serviceAlertEvent.summary}</div>
              {payload.serviceAlertEvent.errorHighlight && (
                <pre
                  className="mono"
                  style={{
                    margin: 0,
                    padding: '6px 8px',
                    borderRadius: 8,
                    background: 'var(--bg-terminal)',
                    border: '1px solid var(--danger-border)',
                    color: 'var(--danger)',
                    fontSize: 11,
                    lineHeight: 1.45,
                    maxHeight: 84,
                    overflow: 'auto',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-all',
                  }}
                >
                  {payload.serviceAlertEvent.errorHighlight}
                </pre>
              )}
              <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', marginTop: 4 }}>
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
            </div>
          )}

          {payload.kind === 'issue' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {payload.events.slice(0, 3).map((ev) => (
                <div
                  key={ev.issue.key}
                  style={{
                    padding: '8px 10px',
                    borderRadius: 8,
                    background: 'var(--bg-surface-2)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div style={{ fontWeight: 600 }}>
                    #{ev.issue.externalId} {ev.issue.title}
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => void window.agenti.toastDispatchIssue(ev.issue.key)}
                    >
                      <Play size={11} /> 派发 AI
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => window.agenti.toastOpenIssue(ev.issue.key)}
                    >
                      查看
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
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
      </div>
    </div>
  );
}
