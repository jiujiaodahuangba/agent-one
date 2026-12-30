import React, { useEffect } from 'react';
import {
  BookOpen,
  Bot,
  Boxes,
  Bug,
  KeyRound,
  Rocket,
  Settings,
  ShieldCheck,
  type LucideIcon,
} from 'lucide-react';
import type {
  AgentConfig,
  AgentHealthStatus,
  AgentiSnapshot,
  AppConfig,
} from '../../shared/types';
import { AgentsView } from './AgentsView';
import { AssetsView } from './AssetsView';
import { PolicyMcpView } from './PolicyMcpView';
import { ReleaseConsoleView } from './ReleaseConsoleView';
import { SettingsView } from './SettingsView';
import { SourcesView } from './SourcesView';
import { TemplatesTeamView } from './TemplatesTeamView';
import { StatusPill } from './UiPrimitives';

export type SettingsSection =
  | 'settings'
  | 'release'
  | 'assets'
  | 'sources'
  | 'agents'
  | 'templates'
  | 'policy';

export const SETTINGS_SECTIONS: ReadonlyArray<{
  id: SettingsSection;
  label: string;
  icon: LucideIcon;
}> = [
  { id: 'settings', label: '系统与日志', icon: Settings },
  { id: 'release', label: '发布控制台', icon: Rocket },
  { id: 'assets', label: '项目与服务', icon: Boxes },
  { id: 'sources', label: '缺陷来源', icon: Bug },
  { id: 'agents', label: 'AI 执行器', icon: Bot },
  { id: 'templates', label: '模板与分工', icon: BookOpen },
  { id: 'policy', label: '门禁与 MCP', icon: ShieldCheck },
];

export function isSettingsSection(value: string | null): value is SettingsSection {
  return SETTINGS_SECTIONS.some((item) => item.id === value);
}

export function AppSettingsView({
  snapshot,
  section,
  onSectionChange,
  agentHealthMap,
  checkingHealth,
  onRefreshHealth,
  onSaveConfig,
  onOpenTask,
  onOpenSetup,
}: {
  snapshot: AgentiSnapshot;
  section: SettingsSection;
  onSectionChange: (next: SettingsSection) => void;
  agentHealthMap: Record<string, AgentHealthStatus>;
  checkingHealth: boolean;
  onRefreshHealth: (force?: boolean, targetAgents?: AgentConfig[]) => Promise<void>;
  onSaveConfig: (next: AppConfig) => Promise<boolean>;
  onOpenTask: (taskId: string) => void;
  onOpenSetup: () => void;
}) {
  const { config, status } = snapshot;
  const pendingApprovalsCount = status.pendingApprovalCount;
  const availableEngines = config.agents.filter((a) => agentHealthMap[a.id]?.available);

  useEffect(() => {
    localStorage.setItem('agenti-settings-tab', section);
  }, [section]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <div className="view-header">
        <div className="view-header-title">
          <Settings size={18} />
          <h1>设置</h1>
          <span className="settings-header-subtitle">高级运维与详细配置</span>
          <StatusPill tone={status.mcpListening ? 'success' : 'neutral'}>
            MCP {status.mcpListening ? '就绪' : '离线'}
          </StatusPill>
          <StatusPill tone="accent">
            引擎 {availableEngines.length}/{config.agents.length}
          </StatusPill>
        </div>
        <div className="view-header-actions">
          <button type="button" className="btn btn-sm btn-ghost" onClick={onOpenSetup}>
            <KeyRound size={13} /> 连接与记忆
          </button>
        </div>
      </div>

      <div className="subbar-tabs">
        <div className="tabs" style={{ flexWrap: 'wrap' }}>
          {SETTINGS_SECTIONS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              className={`tab-btn ${section === id ? 'active' : ''}`}
              onClick={() => onSectionChange(id)}
            >
              <Icon size={12} />
              <span>{label}</span>
              {id === 'policy' && pendingApprovalsCount > 0 && (
                <span className="tab-dot-warn" title={`${pendingApprovalsCount} 项待审批`} />
              )}
            </button>
          ))}
        </div>
      </div>

      <div className="settings-section-body">
        {section === 'settings' && (
          <SettingsView snapshot={snapshot} onSaveConfig={onSaveConfig} />
        )}
        {section === 'release' && (
          <ReleaseConsoleView
            snapshot={snapshot}
            onNavigate={(t) => {
              if (t === 'assets' || t === 'sources') onSectionChange(t);
            }}
          />
        )}
        {section === 'assets' && (
          <AssetsView snapshot={snapshot} onSaveConfig={onSaveConfig} />
        )}
        {section === 'sources' && (
          <SourcesView snapshot={snapshot} onSaveConfig={onSaveConfig} />
        )}
        {section === 'agents' && (
          <AgentsView
            snapshot={snapshot}
            healthMap={agentHealthMap}
            checkingHealth={checkingHealth}
            onRefreshHealth={onRefreshHealth}
            onSaveConfig={onSaveConfig}
          />
        )}
        {section === 'templates' && (
          <TemplatesTeamView snapshot={snapshot} onSaveConfig={onSaveConfig} />
        )}
        {section === 'policy' && (
          <PolicyMcpView
            snapshot={snapshot}
            onSaveConfig={onSaveConfig}
            onOpenTask={onOpenTask}
          />
        )}
      </div>
    </div>
  );
}
