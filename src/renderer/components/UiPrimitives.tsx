import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check, CheckCircle2, Info, Loader2, Minus, X, XCircle } from 'lucide-react';
import type { ApprovalOption, PipelineStepState } from '../../shared/types';

export type NoticeTone = 'info' | 'success' | 'warn' | 'error';

export interface FloatingNoticeItem {
  id: string;
  tone: NoticeTone;
  text: string;
  durationMs: number;
}

type NoticeListener = (items: FloatingNoticeItem[]) => void;

let floatingNotices: FloatingNoticeItem[] = [];
const noticeListeners = new Set<NoticeListener>();
const noticeTimers = new Map<string, ReturnType<typeof setTimeout>>();

function emitFloatingNotices() {
  const snapshot = [...floatingNotices];
  for (const listener of noticeListeners) listener(snapshot);
}

export function dismissFloatingNotice(id: string) {
  const timer = noticeTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    noticeTimers.delete(id);
  }
  const next = floatingNotices.filter((item) => item.id !== id);
  if (next.length !== floatingNotices.length) {
    floatingNotices = next;
    emitFloatingNotices();
  }
}

function scheduleDismiss(id: string, durationMs: number) {
  const existing = noticeTimers.get(id);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    noticeTimers.delete(id);
    dismissFloatingNotice(id);
  }, durationMs);
  noticeTimers.set(id, timer);
}

export function pauseFloatingNotice(id: string) {
  const timer = noticeTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    noticeTimers.delete(id);
  }
}

export function resumeFloatingNotice(id: string, durationMs = 2400) {
  if (floatingNotices.some((n) => n.id === id)) {
    scheduleDismiss(id, durationMs);
  }
}

export function pushFloatingNotice(tone: NoticeTone, text: string, durationMs?: number) {
  const cleanText = (text || '').trim();
  if (!cleanText) return;

  const ttl =
    durationMs ??
    (tone === 'error' ? 6500 : tone === 'warn' ? 5000 : tone === 'info' ? 3200 : 3400);

  // Deduplicate identical active message by refreshing its timer
  const existing = floatingNotices.find((n) => n.tone === tone && n.text === cleanText);
  if (existing) {
    scheduleDismiss(existing.id, ttl);
    return;
  }

  const id = `notice-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  floatingNotices = [...floatingNotices.slice(-2), { id, tone, text: cleanText, durationMs: ttl }];
  emitFloatingNotices();
  scheduleDismiss(id, ttl);
}

function NoticeIcon({ tone }: { tone: NoticeTone }) {
  return (
    <span className={`floating-notice-icon-wrap is-${tone}`}>
      {tone === 'success' ? (
        <CheckCircle2 size={14} />
      ) : tone === 'warn' ? (
        <AlertTriangle size={14} />
      ) : tone === 'error' ? (
        <XCircle size={14} />
      ) : (
        <Info size={14} />
      )}
    </span>
  );
}

/**
 * Global floating Soft Glass toast stack anchored below the window topbar.
 * Causes zero layout shift and never squeezes page content.
 */
export function FloatingNoticeHost() {
  const [items, setItems] = useState<FloatingNoticeItem[]>(floatingNotices);

  useEffect(() => {
    noticeListeners.add(setItems);
    return () => {
      noticeListeners.delete(setItems);
    };
  }, []);

  if (items.length === 0) return null;

  return (
    <div className="floating-notice-host" aria-live="polite" aria-atomic="false">
      {items.map((item) => (
        <div
          key={item.id}
          role="status"
          className={`floating-notice-item ${item.tone}`}
          onMouseEnter={() => pauseFloatingNotice(item.id)}
          onMouseLeave={() => resumeFloatingNotice(item.id, 2200)}
        >
          <NoticeIcon tone={item.tone} />
          <span className="floating-notice-text">{item.text}</span>
          <button
            type="button"
            className="floating-notice-close"
            onClick={() => dismissFloatingNotice(item.id)}
            title="关闭提示"
            aria-label="关闭提示"
          >
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function ToggleSwitch({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`switch-btn ${checked ? 'checked' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span className="switch-thumb" />
    </button>
  );
}

export function StatusPill({
  tone = 'neutral',
  title,
  children,
}: {
  tone?: 'neutral' | 'accent' | 'success' | 'warn' | 'danger' | 'purple';
  title?: string;
  children: React.ReactNode;
}) {
  const cls = tone === 'neutral' ? 'pill' : `pill pill-${tone}`;
  return (
    <span className={cls} title={title}>
      {children}
    </span>
  );
}

/**
 * Dismissible action feedback notices automatically render via FloatingNoticeHost
 * (zero layout shift). Persistent contextual warnings without onDismiss stay inline
 * in a compact slim bar.
 */
export function NoticeBanner({
  tone = 'info',
  text,
  onDismiss,
  inline = false,
}: {
  tone?: NoticeTone;
  text: string;
  onDismiss?: () => void;
  inline?: boolean;
}) {
  const useFloating = Boolean(onDismiss) && !inline;

  useEffect(() => {
    if (!useFloating || !text) return;
    pushFloatingNotice(tone, text);
    onDismiss?.();
  }, [useFloating, tone, text]);

  if (!text || useFloating) return null;

  return (
    <div className={`notice-banner ${tone}`}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
        <NoticeIcon tone={tone} />
        <span style={{ minWidth: 0, wordBreak: 'break-word' }}>{text}</span>
      </div>
      {onDismiss && (
        <button type="button" className="btn btn-ghost btn-icon" onClick={onDismiss} title="关闭">
          <X size={13} />
        </button>
      )}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="empty-state">
      {icon}
      <h3>{title}</h3>
      {description && <p>{description}</p>}
      {action}
    </div>
  );
}

export function ModalShell({
  title,
  subtitle,
  onClose,
  footer,
  maxWidth = 620,
  children,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  footer?: React.ReactNode;
  maxWidth?: number;
  children: React.ReactNode;
}) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        className="modal-panel"
        style={{ maxWidth }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 650, fontSize: 14.5 }}>{title}</div>
            {subtitle && (
              <div
                style={{
                  fontSize: 12,
                  color: 'var(--text-muted)',
                  marginTop: 2,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
                title={subtitle}
              >
                {subtitle}
              </div>
            )}
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="关闭弹窗"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  );
}

export function ConfirmDialog({
  title,
  description,
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = false,
  onConfirm,
  onCancel,
}: {
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <ModalShell
      title={title}
      maxWidth={440}
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn btn-sm" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`btn btn-sm ${danger ? 'btn-danger' : 'btn-primary'}`}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 13, lineHeight: 1.6 }}>
        <AlertTriangle
          size={18}
          style={{ color: danger ? 'var(--danger)' : 'var(--warn)', flexShrink: 0, marginTop: 2 }}
        />
        <span style={{ color: 'var(--text-secondary)' }}>{description}</span>
      </div>
    </ModalShell>
  );
}

export function SettingsList({
  grid = false,
  className = '',
  children,
}: {
  grid?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`settings-list ${grid ? 'is-grid' : ''} ${className}`.trim()}>
      {children}
    </div>
  );
}

export function SettingsRow({
  title,
  description,
  icon,
  control,
  className = '',
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  control: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={`settings-row ${className}`.trim()}>
      <div className="settings-row-text">
        {icon && <span className="settings-row-icon">{icon}</span>}
        <div className="settings-row-copy">
          <div className="settings-row-title">{title}</div>
          {description && <div className="settings-row-desc">{description}</div>}
        </div>
      </div>
      <div className="settings-row-control">{control}</div>
    </div>
  );
}

function formatStepDuration(ms?: number): string {
  if (!Number.isFinite(ms) || (ms as number) < 0) return '';
  const totalSec = (ms as number) / 1000;
  if (totalSec < 60) {
    return totalSec < 10 ? `${totalSec.toFixed(1)}s` : `${Math.round(totalSec)}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function stripStepIndex(label: string): string {
  return label.replace(/^\s*\d+[.、]\s*/, '').trim() || label;
}

export function DeployStepper({
  steps,
  status,
  action = 'deploy',
  startedAt,
  finishedAt,
  compact = false,
  embedded = false,
}: {
  steps: PipelineStepState[];
  status: 'queued' | 'running' | 'success' | 'failed' | 'cancelled';
  action?: 'deploy' | 'rollback';
  startedAt?: string;
  finishedAt?: string;
  compact?: boolean;
  /** Render seamlessly inside an outer card without duplicating title/status header or outer border */
  embedded?: boolean;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (status !== 'running') return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [status]);

  if (steps.length === 0) return null;

  const doneCount = steps.filter((s) => s.status === 'success' || s.status === 'skipped').length;
  const activeStep = steps.find((s) => s.status === 'running');
  const failedStep = steps.find((s) => s.status === 'failed');
  const inspectedStep =
    (selectedId ? steps.find((s) => s.id === selectedId) : undefined) ||
    failedStep ||
    activeStep ||
    null;

  const totalMs = (() => {
    if (!startedAt) return undefined;
    const startTs = Date.parse(startedAt);
    if (!Number.isFinite(startTs)) return undefined;
    const endTs = finishedAt ? Date.parse(finishedAt) : nowMs;
    if (!Number.isFinite(endTs) || endTs < startTs) return undefined;
    return endTs - startTs;
  })();

  const statusTone: 'accent' | 'success' | 'danger' | 'warn' | 'neutral' =
    status === 'running' || status === 'queued'
      ? 'accent'
      : status === 'success'
        ? 'success'
        : status === 'failed'
          ? 'danger'
          : 'neutral';

  const statusLabel =
    status === 'running'
      ? '执行中'
      : status === 'queued'
        ? '排队中'
        : status === 'success'
          ? '已完成'
          : status === 'failed'
            ? '执行失败'
            : '已取消';

  return (
    <div className={`deploy-stepper-box ${compact ? 'is-compact' : ''} ${embedded ? 'is-embedded' : ''} is-${status}`}>
      {!embedded && (
        <div className="deploy-stepper-head">
          <div className="deploy-stepper-title-group">
            <span className="deploy-stepper-title">
              {status === 'running' || status === 'queued'
                ? action === 'rollback'
                  ? '正在回滚'
                  : '正在发布'
                : action === 'rollback'
                  ? '最近回滚进度'
                  : '最近发版进度'}
            </span>
            <StatusPill tone={statusTone}>{statusLabel}</StatusPill>
          </div>
          <div className="deploy-stepper-meta">
            <span>{doneCount}/{steps.length} 步</span>
            {totalMs !== undefined && <span>· {formatStepDuration(totalMs)}</span>}
          </div>
        </div>
      )}

      <div className="deploy-stepper-progress" aria-hidden="true">
        <div
          className={`deploy-stepper-progress-fill is-${status}`}
          style={{
            width: `${Math.min(
              100,
              Math.round(((doneCount + (activeStep ? 0.45 : 0)) / Math.max(1, steps.length)) * 100),
            )}%`,
          }}
        />
      </div>

      <div
        className="deploy-stepper-track"
        style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}
      >
        {steps.map((st, idx) => {
          const isLast = idx === steps.length - 1;
          const isSelected = inspectedStep?.id === st.id;
          const prevDone = idx > 0 && (steps[idx - 1].status === 'success' || steps[idx - 1].status === 'skipped');
          const curDone = st.status === 'success' || st.status === 'skipped';
          const stepDur =
            st.durationMs ??
            (st.status === 'running' && st.startedAt ? Math.max(0, nowMs - st.startedAt) : undefined);

          return (
            <button
              key={st.id}
              type="button"
              className={`deploy-step-node is-${st.status} ${isSelected ? 'is-selected' : ''}`}
              title={`${st.label}${st.message ? `\n${st.message}` : ''}`}
              onClick={() => setSelectedId((prev) => (prev === st.id ? null : st.id))}
            >
              <div className="deploy-step-rail-row">
                <span className={`deploy-step-line is-left ${idx === 0 ? 'is-hidden' : ''} ${prevDone ? 'is-done' : ''}`} />
                <span className={`deploy-step-badge is-${st.status}`}>
                  {st.status === 'success' ? (
                    <Check size={12} strokeWidth={2.75} />
                  ) : st.status === 'failed' ? (
                    <X size={12} strokeWidth={2.75} />
                  ) : st.status === 'running' ? (
                    <Loader2 size={12} className="spin" />
                  ) : st.status === 'skipped' ? (
                    <Minus size={12} />
                  ) : (
                    <span>{idx + 1}</span>
                  )}
                </span>
                <span className={`deploy-step-line is-right ${isLast ? 'is-hidden' : ''} ${curDone ? 'is-done' : ''}`} />
              </div>
              <div className="deploy-step-label">{stripStepIndex(st.label)}</div>
              <div className="deploy-step-time">
                {stepDur !== undefined
                  ? formatStepDuration(stepDur)
                  : st.status === 'skipped'
                    ? '跳过'
                    : st.status === 'running'
                      ? '进行中'
                      : '\u00a0'}
              </div>
            </button>
          );
        })}
      </div>

      {inspectedStep && inspectedStep.message && (
        <div className={`deploy-step-detail is-${inspectedStep.status}`}>
          <strong>{stripStepIndex(inspectedStep.label)}：</strong>
          <span>{inspectedStep.message}</span>
        </div>
      )}
    </div>
  );
}

/**
 * Reusable single-select option picker for decision approval cards and desktop toasts.
 */
export function ApprovalOptionsSelector({
  options,
  selectedId,
  onSelect,
  compact = false,
}: {
  options: ApprovalOption[];
  selectedId: string;
  onSelect: (optionId: string) => void;
  compact?: boolean;
}) {
  if (!options || options.length === 0) return null;

  return (
    <div
      role="radiogroup"
      aria-label="请选择处理方案"
      className={`approval-options-list ${compact ? 'is-compact' : ''}`}
    >
      {options.map((opt) => {
        const isSelected = opt.id === selectedId;
        const fullTitle = opt.description ? `${opt.label}：${opt.description}` : opt.label;
        return (
          <button
            key={opt.id}
            type="button"
            role="radio"
            aria-checked={isSelected}
            title={fullTitle}
            className={`approval-option-row ${isSelected ? 'is-selected' : ''} ${compact ? 'is-compact' : ''}`}
            onClick={() => onSelect(opt.id)}
          >
            <span className="approval-option-radio" aria-hidden="true">
              {isSelected && <span className="approval-option-radio-dot" />}
            </span>
            <span className="approval-option-body">
              <span className="approval-option-head">
                <span className="approval-option-label">{opt.label}</span>
                {opt.recommended && <span className="approval-option-rec">推荐</span>}
                {compact && opt.description && (
                  <span className="approval-option-desc-inline">— {opt.description}</span>
                )}
              </span>
              {!compact && opt.description && (
                <span className="approval-option-desc">{opt.description}</span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}
