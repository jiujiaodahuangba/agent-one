import React from 'react';
import { X } from 'lucide-react';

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
  children,
}: {
  tone?: 'neutral' | 'accent' | 'success' | 'warn' | 'danger' | 'purple';
  children: React.ReactNode;
}) {
  const cls = tone === 'neutral' ? 'pill' : `pill pill-${tone}`;
  return <span className={cls}>{children}</span>;
}

export function NoticeBanner({
  tone = 'info',
  text,
  onDismiss,
}: {
  tone?: 'info' | 'success' | 'warn' | 'error';
  text: string;
  onDismiss?: () => void;
}) {
  if (!text) return null;
  return (
    <div className={`notice-banner ${tone}`}>
      <span>{text}</span>
      {onDismiss && (
        <button type="button" className="btn btn-ghost btn-icon" onClick={onDismiss} title="关闭">
          <X size={14} />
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
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-panel"
        style={{ maxWidth }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 650, fontSize: 14.5 }}>{title}</div>
            {subtitle && (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>{subtitle}</div>
            )}
          </div>
          <button type="button" className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  );
}
