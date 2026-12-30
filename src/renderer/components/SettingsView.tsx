import React, { useEffect, useState } from 'react';
import { Bell, Download, FolderOpen, Save, Settings, Trash2, Webhook } from 'lucide-react';
import type { AgentiSnapshot, AppConfig, ThemeMode } from '../../shared/types';
import { NoticeBanner, SettingsList, SettingsRow, StatusPill, ToggleSwitch } from './UiPrimitives';

export function SettingsView({
  snapshot,
  onSaveConfig,
}: {
  snapshot: AgentiSnapshot;
  onSaveConfig: (next: AppConfig) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<AppConfig>(snapshot.config);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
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
        setNotice({ tone: 'success', text: '系统设置已保存并立即生效。' });
      }
    } finally {
      setSaving(false);
    }
  };

  const handleImportLegacy = async () => {
    setImporting(true);
    setNotice(null);
    try {
      const res = await window.agenti.importLegacyConfigs();
      if (!res.ok || !res.summary) {
        setNotice({ tone: 'warn', text: res.error || '未发现可迁移配置' });
        return;
      }
      const s = res.summary;
      setNotice({
        tone: s.warnings.length > 0 ? 'warn' : 'success',
        text: `迁移完成：来源 ${s.importedSources}、服务器 ${s.importedServers}、服务 ${s.importedServices}、路由 ${s.importedRules}、分工 ${s.importedRoleEntries}、环境 ${s.importedEnvironments}${
          s.warnings.length > 0 ? `（提醒：${s.warnings.join('；')}）` : ''
        }`,
      });
      setDirty(false);
    } finally {
      setImporting(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <div className="view-header">
        <div className="view-header-title">
          <Settings size={18} />
          <h1>系统设置与运行日志</h1>
        </div>
        <div className="view-header-actions">
          {dirty && <StatusPill tone="warn">有未保存修改</StatusPill>}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!dirty || saving}
            onClick={() => void handleSave()}
          >
            <Save size={13} /> {saving ? '保存中...' : '保存设置'}
          </button>
        </div>
      </div>

      <div className="view-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {notice && <NoticeBanner tone={notice.tone} text={notice.text} onDismiss={() => setNotice(null)} />}

        {/* Card 1: Appearance, Workspace & Runtime Defaults */}
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <h3 className="card-title">外观与工作区</h3>

          <SettingsList>
            <SettingsRow
              title="主题模式"
              description="切换浅色 / 深色软玻璃界面，或随操作系统自动切换"
              control={
                <div className="tabs">
                  {(
                    [
                      ['system', '跟随系统'],
                      ['light', '浅色'],
                      ['dark', '深色'],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className={`tab-btn ${draft.app.theme === value ? 'active' : ''}`}
                      onClick={() =>
                        mutate((c) => ({ ...c, app: { ...c.app, theme: value as ThemeMode } }))
                      }
                    >
                      {label}
                    </button>
                  ))}
                </div>
              }
            />
          </SettingsList>

          <div className="grid-2">
            <div className="field">
              <label className="field-label">默认本地代码仓库（可选）</label>
              <div style={{ display: 'flex', gap: 5 }}>
                <input
                  className="input input-sm"
                  placeholder="未命中路由时的兜底仓库目录"
                  value={draft.dispatch.defaultRepoPath}
                  onChange={(e) =>
                    mutate((c) => ({
                      ...c,
                      dispatch: { ...c.dispatch, defaultRepoPath: e.target.value },
                    }))
                  }
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  title="选择文件夹"
                  onClick={async () => {
                    const dir = await window.agenti.selectFolder();
                    if (dir) {
                      mutate((c) => ({ ...c, dispatch: { ...c.dispatch, defaultRepoPath: dir } }));
                    }
                  }}
                >
                  <FolderOpen size={13} />
                </button>
              </div>
            </div>

            <div className="field">
              <label className="field-label">默认 Worktree 基线分支</label>
              <input
                className="input input-sm"
                placeholder="HEAD / main / develop"
                value={draft.dispatch.defaultWorktreeBase}
                onChange={(e) =>
                  mutate((c) => ({
                    ...c,
                    dispatch: { ...c.dispatch, defaultWorktreeBase: e.target.value },
                  }))
                }
              />
            </div>
          </div>

          <div className="settings-inline-bar">
            <label className="settings-inline-item">
              <span>定时监控间隔</span>
              <input
                className="input input-sm"
                type="number"
                min={1}
                max={120}
                value={draft.monitor.pollIntervalMinutes}
                onChange={(e) =>
                  mutate((c) => ({
                    ...c,
                    monitor: { ...c.monitor, pollIntervalMinutes: Math.max(1, Number(e.target.value) || 5) },
                  }))
                }
              />
              <span className="settings-inline-unit">分钟</span>
            </label>
            <span className="settings-inline-sep" />
            <label className="settings-inline-item">
              <span>AI 任务最大并发</span>
              <input
                className="input input-sm"
                type="number"
                min={1}
                max={6}
                value={draft.dispatch.maxConcurrent}
                onChange={(e) =>
                  mutate((c) => ({
                    ...c,
                    dispatch: { ...c.dispatch, maxConcurrent: Math.max(1, Number(e.target.value) || 2) },
                  }))
                }
              />
              <span className="settings-inline-unit">个</span>
            </label>
          </div>
        </div>

        {/* Card 2: Window & System Behavior */}
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <h3 className="card-title">窗口与系统行为</h3>
          <SettingsList>
            <SettingsRow
              title="关闭窗口时最小化到系统托盘"
              description="保持本地 MCP Server 与后台定时监控持续在线"
              control={
                <ToggleSwitch
                  checked={draft.app.minimizeToTray}
                  onChange={(v) => mutate((c) => ({ ...c, app: { ...c.app, minimizeToTray: v } }))}
                />
              }
            />
            <SettingsRow
              title="开机自启动"
              description="登录系统时自动启动 Agenti"
              control={
                <ToggleSwitch
                  checked={draft.app.openAtLogin}
                  onChange={(v) => mutate((c) => ({ ...c, app: { ...c.app, openAtLogin: v } }))}
                />
              }
            />
          </SettingsList>
        </div>

        {/* Card 3: Desktop Notification Toasts */}
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="card-header" style={{ marginBottom: 0 }}>
            <div>
              <h3 className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Bell size={14} style={{ color: 'var(--accent-text)' }} />
                桌面通知浮窗
              </h3>
              <p className="card-desc">控制新增缺陷、状态流转、人工审批与任务结束的桌面弹窗行为</p>
            </div>
            <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
              <button type="button" className="btn btn-sm" onClick={() => void window.agenti.testToast('approval')}>
                测试审批浮窗
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void window.agenti.testToast('task')}>
                测试完成浮窗
              </button>
            </div>
          </div>

          <div className="settings-inline-bar">
            <label className="settings-inline-item">
              <span>停留时长</span>
              <input
                className="input input-sm"
                type="number"
                min={0}
                max={600}
                value={draft.toast.durationSeconds}
                onChange={(e) =>
                  mutate((c) => ({
                    ...c,
                    toast: { ...c.toast, durationSeconds: Math.max(0, Number(e.target.value) || 0) },
                  }))
                }
              />
              <span className="settings-inline-unit">秒（0 为常驻）</span>
            </label>
            <span className="settings-inline-sep" />
            <div className="settings-inline-item">
              <span>提示音</span>
              <ToggleSwitch
                checked={draft.toast.playSound}
                onChange={(v) => mutate((c) => ({ ...c, toast: { ...c.toast, playSound: v } }))}
              />
            </div>
          </div>

          <SettingsList grid>
            <SettingsRow
              title="新增缺陷提醒"
              description="检测到新缺陷时弹出浮窗"
              control={
                <ToggleSwitch
                  checked={draft.monitor.notifyOnAdded}
                  onChange={(v) => mutate((c) => ({ ...c, monitor: { ...c.monitor, notifyOnAdded: v } }))}
                />
              }
            />
            <SettingsRow
              title="缺陷状态变化提醒"
              description="缺陷状态变更时弹出浮窗"
              control={
                <ToggleSwitch
                  checked={draft.monitor.notifyOnStatusChange}
                  onChange={(v) => mutate((c) => ({ ...c, monitor: { ...c.monitor, notifyOnStatusChange: v } }))}
                />
              }
            />
            <SettingsRow
              title="人工审批置顶提醒"
              description="触发门禁等待确认时弹出"
              control={
                <ToggleSwitch
                  checked={draft.toast.notifyOnApprovalRequired}
                  onChange={(v) => mutate((c) => ({ ...c, toast: { ...c.toast, notifyOnApprovalRequired: v } }))}
                />
              }
            />
            <SettingsRow
              title="任务完成 / 失败提醒"
              description="AI 任务结束时弹出桌面通知"
              control={
                <ToggleSwitch
                  checked={draft.toast.notifyOnTaskFinished}
                  onChange={(v) => mutate((c) => ({ ...c, toast: { ...c.toast, notifyOnTaskFinished: v } }))}
                />
              }
            />
          </SettingsList>
        </div>

        {/* Local Webhook Receiver */}
        <div className="card">
          <div className="card-header" style={{ marginBottom: 0, alignItems: 'center' }}>
            <div>
              <h3 className="card-title">
                <Webhook size={15} style={{ marginRight: 6, verticalAlign: -2 }} />
                本地 Webhook 推送接收器
              </h3>
              <p className="card-desc">
                仅监听本机 127.0.0.1:{draft.webhook.port}，当前状态：
                {snapshot.status.webhookListening ? ` 监听中 (${snapshot.status.webhookUrl})` : ' 未开启'}
              </p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
              <label className="settings-inline-item">
                <span className="settings-inline-unit">端口</span>
                <input
                  className="input input-sm"
                  type="number"
                  style={{ width: 82 }}
                  min={1024}
                  max={65535}
                  value={draft.webhook.port}
                  onChange={(e) =>
                    mutate((c) => ({
                      ...c,
                      webhook: { ...c.webhook, port: Math.max(1024, Number(e.target.value) || 19886) },
                    }))
                  }
                />
              </label>
              <ToggleSwitch
                checked={draft.webhook.enabled}
                onChange={(v) => mutate((c) => ({ ...c, webhook: { ...c.webhook, enabled: v } }))}
              />
            </div>
          </div>
        </div>

        {/* Single Unified Legacy Migrator Entrypoint */}
        <div className="card">
          <div className="card-header" style={{ marginBottom: 0 }}>
            <div>
              <h3 className="card-title">一键导入旧配置（BugPilot + Deploy）</h3>
              <p className="card-desc">
                自动读取本机已有 BugPilot 与 Deploy 配置，无损合并缺陷来源、团队分工表、SSH 服务器与服务资产，并按仓库路径自动绑定路由规则（不修改旧软件数据）。
              </p>
            </div>
            <button
              type="button"
              className="btn"
              disabled={importing}
              onClick={() => void handleImportLegacy()}
            >
              <Download size={14} /> {importing ? '正在迁移...' : '一键导入旧配置'}
            </button>
          </div>
        </div>

        {/* Runtime Logs */}
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">系统运行日志 ({snapshot.logs.length})</h3>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => void window.agenti.clearLogs()}
            >
              <Trash2 size={13} /> 清空日志
            </button>
          </div>
          <div className="log-terminal mono" style={{ maxHeight: 280 }}>
            {snapshot.logs.length === 0
              ? '暂无运行日志'
              : snapshot.logs.map((l) => (
                  <div
                    key={l.id}
                    style={{
                      color:
                        l.level === 'error'
                          ? 'var(--danger)'
                          : l.level === 'warn'
                            ? 'var(--warn)'
                            : l.level === 'success'
                              ? 'var(--success)'
                              : undefined,
                    }}
                  >
                    [{l.time}] [{l.source}] {l.message}
                  </div>
                ))}
          </div>
        </div>
      </div>
    </div>
  );
}
