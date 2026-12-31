import { useEffect } from 'react';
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

export type SettingsSection =
  | 'settings'
  | 'release'
  | 'assets'
  | 'sources'
  | 'agents'
  | 'templates'
  | 'policy';

type SettingsNavTone =
  | 'rose'
  | 'indigo'
  | 'sky'
  | 'amber'
  | 'emerald'
  | 'violet'
  | 'slate'
  | 'teal';

interface SettingsNavItem {
  id: SettingsSection;
  label: string;
  icon: LucideIcon;
  tone: SettingsNavTone;
}

export const SETTINGS_GROUPS: ReadonlyArray<{
  label: string;
  items: ReadonlyArray<SettingsNavItem>;
}> = [
  {
    label: '接入准备',
    items: [
      { id: 'sources', label: '缺陷来源', icon: Bug, tone: 'rose' },
      { id: 'agents', label: 'AI 执行器', icon: Bot, tone: 'indigo' },
      { id: 'assets', label: '项目与服务', icon: Boxes, tone: 'sky' },
      { id: 'templates', label: '模板与分工', icon: BookOpen, tone: 'amber' },
    ],
  },
  {
    label: '交付与运维',
    items: [
      { id: 'policy', label: '门禁与 MCP', icon: ShieldCheck, tone: 'emerald' },
      { id: 'release', label: '发布控制台', icon: Rocket, tone: 'violet' },
    ],
  },
  {
    label: '系统',
    items: [
      { id: 'settings', label: '系统与日志', icon: Settings, tone: 'slate' },
    ],
  },
];

export const SETTINGS_SECTIONS: ReadonlyArray<SettingsNavItem> = SETTINGS_GROUPS.flatMap(
  (group) => group.items,
);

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
    <div className="settings-shell">
      <aside className="settings-nav" aria-label="设置分组导航">
        <div className="settings-nav-head">
          <span className="settings-nav-title">
            <Settings size={15} />
            设置
          </span>
          <span className="settings-nav-count" title="本机可用 AI 引擎数">
            {availableEngines.length}/{config.agents.length}
          </span>
        </div>

        <div className="settings-nav-body">
          {SETTINGS_GROUPS.map((group) => (
            <div key={group.label} className="settings-nav-group">
              <div className="settings-nav-group-label">{group.label}</div>
              {group.items.map(({ id, label, icon: Icon, tone }) => (
                <button
                  key={id}
                  type="button"
                  className={`settings-nav-item ${section === id ? 'active' : ''}`}
                  onClick={() => onSectionChange(id)}
                >
                  <span className={`settings-nav-icon is-${tone}`}>
                    <Icon size={13} />
                  </span>
                  <span className="settings-nav-label">{label}</span>
                  {id === 'policy' && pendingApprovalsCount > 0 && (
                    <span className="tab-dot-warn" title={`${pendingApprovalsCount} 项待审批`} />
                  )}
                </button>
              ))}
            </div>
          ))}
        </div>

        <div className="settings-nav-footer">
          <button
            type="button"
            className="settings-nav-item"
            onClick={onOpenSetup}
            title="返回连接与记忆简化引导页"
          >
            <span className="settings-nav-icon is-teal">
              <KeyRound size={13} />
            </span>
            <span className="settings-nav-label">连接与记忆</span>
          </button>
        </div>
      </aside>

      <div className="settings-content">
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
