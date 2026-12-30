import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';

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
  if (tone === 'success') return <CheckCircle2 size={15} className="floating-notice-icon" />;
  if (tone === 'warn') return <AlertTriangle size={15} className="floating-notice-icon" />;
  if (tone === 'error') return <XCircle size={15} className="floating-notice-icon" />;
  return <Info size={15} className="floating-notice-icon" />;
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
