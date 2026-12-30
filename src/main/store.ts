import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { createDefaultAgents } from '../shared/agentDefaults';
import { DEFAULT_SAFETY_GATES } from '../shared/policy';
import {
  createDefaultPromptTemplates,
  DEFAULT_PROMPT_TEMPLATE_ID,
  FULL_AUTO_MCP_TEMPLATE,
} from '../shared/promptDefaults';
import type {
  AgentConfig,
  AppConfig,
  ApprovalRecord,
  ConfigTransferSummary,
  DeliveryTask,
  IssueItem,
  IssueSourceConfig,
  IssueTimelineEvent,
  IssueUserOption,
  LegacyMigrationSummary,
  LogEntry,
  MemoryEntry,
  MemoryScope,
  MemorySuggestion,
  ParkedIssueInfo,
  ProjectEnvProfile,
  RoleAssigneeEntry,
  ServerConnectionConfig,
  ServiceAlertRecord,
  TaskDeploymentRecord,
  WorkflowPreferences,
} from '../shared/types';
import { discoverLegacyConfigFiles, migrateLegacyConfigs } from './legacyMigrator';
import { appendRuleToAgentMemory, isDuplicateMemoryRule } from './memoryExtractor';

const ENC_PREFIX = 'enc:v1:';

type SecretSourceField = keyof Pick<
  IssueSourceConfig,
  'password' | 'githubToken' | 'gitlabToken' | 'webhookSecret' | 'restHeadersJson'
>;

const SECRET_SOURCE_FIELDS: SecretSourceField[] = [
  'password',
  'githubToken',
  'gitlabToken',
  'webhookSecret',
  'restHeadersJson',
];

function canUseSafeStorage(): boolean {
  try {
    return typeof safeStorage?.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

function encryptSecret(value?: string): string | undefined {
  if (!value || value.startsWith(ENC_PREFIX) || !canUseSafeStorage()) return value;
  try {
    return `${ENC_PREFIX}${safeStorage.encryptString(value).toString('base64')}`;
  } catch {
    return value;
  }
}

function decryptSecret(value?: string): string {
  if (!value) return '';
  if (!value.startsWith(ENC_PREFIX)) return value;
  if (!canUseSafeStorage()) return '';
  try {
    return safeStorage.decryptString(Buffer.from(value.slice(ENC_PREFIX.length), 'base64'));
  } catch {
    return '';
  }
}

export { createDefaultAgents };

export function createDefaultWorkflowPrefs(): WorkflowPreferences {
  return {
    savedContacts: [],
    recentBySource: {},
    lastBuildBySource: {},
    defaultResolveAssigneeBySource: {},
    defaultAssignAssigneeBySource: {},
    roleAssigneesBySource: {},
    lastConsumed: '',
    preferWebResolveBySource: {},
  };
}

export function createDefaultConfig(): AppConfig {
  return {
    sources: [],
    agents: createDefaultAgents(),
    defaultAgentId: 'agent-codex',
    servers: [],
    services: [],
    rules: [],
    environments: [],
    agentMemory: '',
    memoryEntries: [],
    autonomy: {
      autoTriageNewIssues: false,
      autoWatchServices: false,
      serviceWatchIntervalMinutes: 5,
      autoExtractMemory: true,
      autoVerifyMcpOnDispatch: true,
      autoResumeOnReopen: true,
      autoEscalateTriage: false,
      exposeRawDbCredentialsInPrompt: false,
    },
    policy: {
      allowAutonomousExecution: false,
      defaultAutonomyLevel: 'approve-before-release',
      gates: { ...DEFAULT_SAFETY_GATES },
    },
    monitor: {
      enabled: false,
      pollIntervalMinutes: 5,
      notifyOnAdded: true,
      notifyOnStatusChange: true,
    },
    webhook: {
      enabled: false,
      port: 19886,
    },
    mcp: {
      enabled: true,
      preferredPort: 0,
      autoSyncBridge: true,
    },
    toast: {
      durationSeconds: 60,
      playSound: true,
      notifyOnTaskFinished: true,
      notifyOnApprovalRequired: true,
    },
    dispatch: {
      defaultRepoPath: '',
      extraRepoPaths: [],
      defaultMode: 'worktree-fix',
      maxConcurrent: 2,
      defaultWorktreeBase: 'HEAD',
      worktreeRetentionHours: 72,
      taskTimeoutMinutes: 30,
      idleTimeoutMinutes: 12,
      defaultPromptTemplate: FULL_AUTO_MCP_TEMPLATE,
      promptTemplates: createDefaultPromptTemplates(),
      defaultPromptTemplateId: DEFAULT_PROMPT_TEMPLATE_ID,
    },
    app: {
      theme: 'system',
      openAtLogin: false,
      minimizeToTray: true,
    },
  };
}

function decryptSource(s: IssueSourceConfig): IssueSourceConfig {
  const next = { ...s };
  for (const k of SECRET_SOURCE_FIELDS) {
    if (typeof next[k] === 'string' && next[k]) {
      next[k] = decryptSecret(next[k]);
    }
  }
  return next;
}

function encryptSource(s: IssueSourceConfig): IssueSourceConfig {
  const next = { ...s };
  for (const k of SECRET_SOURCE_FIELDS) {
    if (typeof next[k] === 'string' && next[k]) {
      next[k] = encryptSecret(next[k]);
    }
  }
  return next;
}

function decryptServer(s: ServerConnectionConfig): ServerConnectionConfig {
  return {
    ...s,
    password: s.password ? decryptSecret(s.password) : undefined,
    privateKeyPassphrase: s.privateKeyPassphrase ? decryptSecret(s.privateKeyPassphrase) : undefined,
  };
}

function encryptServer(s: ServerConnectionConfig): ServerConnectionConfig {
  return {
    ...s,
    password: s.password ? encryptSecret(s.password) : undefined,
    privateKeyPassphrase: s.privateKeyPassphrase ? encryptSecret(s.privateKeyPassphrase) : undefined,
  };
}

function decryptEnvProfile(p: ProjectEnvProfile): ProjectEnvProfile {
  return {
    ...p,
    databases: (p.databases || []).map((db) => ({
      ...db,
      password: db.password ? decryptSecret(db.password) : '',
      connectionUrl: db.connectionUrl ? decryptSecret(db.connectionUrl) : '',
    })),
    envVars: (p.envVars || []).map((v) => ({
      ...v,
      value: v.value ? decryptSecret(v.value) : '',
    })),
  };
}

function encryptEnvProfile(p: ProjectEnvProfile): ProjectEnvProfile {
  return {
    ...p,
    databases: (p.databases || []).map((db) => ({
      ...db,
      password: db.password ? encryptSecret(db.password) : '',
      connectionUrl: db.connectionUrl ? encryptSecret(db.connectionUrl) : '',
    })),
    envVars: (p.envVars || []).map((v) => ({
      ...v,
      value: v.value && v.secret ? encryptSecret(v.value) || '' : v.value,
    })),
  };
}

interface PersistedData {
  version: number;
  config: AppConfig;
  issues: Record<string, IssueItem>;
  parkedIssues: Record<string, ParkedIssueInfo>;
  workflowPrefs: WorkflowPreferences;
  baselinedSources: string[];
  tasks: DeliveryTask[];
  approvals: ApprovalRecord[];
  recentDeployments: TaskDeploymentRecord[];
  serviceAlerts: ServiceAlertRecord[];
  memorySuggestions: MemorySuggestion[];
  issueEvents: Record<string, IssueTimelineEvent[]>;
  logs: LogEntry[];
}

export class AppStore {
  private readonly userDir: string;
  private readonly dataFile: string;
  private data: PersistedData;

  constructor(customUserDir?: string) {
    this.userDir = customUserDir || app.getPath('userData');
    fs.mkdirSync(this.userDir, { recursive: true });
    this.dataFile = path.join(this.userDir, 'agent-one-data.json');
    const legacySameDirFile = path.join(this.userDir, 'agenti-data.json');
    if (!fs.existsSync(this.dataFile) && fs.existsSync(legacySameDirFile)) {
      try {
        fs.copyFileSync(legacySameDirFile, this.dataFile);
      } catch {
        // ignore
      }
    }
    this.data = this.load();
  }

  getUserDataDir(): string {
    return this.userDir;
  }

  private mergeConfig(raw: any): AppConfig {
    const def = createDefaultConfig();
    if (!raw || typeof raw !== 'object') return def;
    return {
      sources: Array.isArray(raw.sources) ? raw.sources.map(decryptSource) : def.sources,
      agents: Array.isArray(raw.agents) && raw.agents.length > 0 ? raw.agents : def.agents,
      defaultAgentId: typeof raw.defaultAgentId === 'string' && raw.defaultAgentId ? raw.defaultAgentId : def.defaultAgentId,
      servers: Array.isArray(raw.servers) ? raw.servers.map(decryptServer) : def.servers,
      services: Array.isArray(raw.services) ? raw.services : def.services,
      rules: Array.isArray(raw.rules) ? raw.rules : def.rules,
      environments: Array.isArray(raw.environments) ? raw.environments.map(decryptEnvProfile) : def.environments,
      agentMemory: typeof raw.agentMemory === 'string' ? raw.agentMemory : def.agentMemory,
      memoryEntries: (() => {
        if (Array.isArray(raw.memoryEntries) && raw.memoryEntries.length > 0) {
          return raw.memoryEntries as MemoryEntry[];
        }
        // Seamless one-time hydration from legacy flat agentMemory into global scoped MemoryEntry[]
        const legacy = typeof raw.agentMemory === 'string' ? raw.agentMemory.trim() : '';
        if (!legacy) return [];
        const nowIso = new Date().toISOString();
        return legacy
          .split(/\r?\n/)
          .map((l: string) => l.trim().replace(/^[-*•]\s*/, ''))
          .filter(Boolean)
          .map((rule: string, idx: number) => ({
            id: `mem-legacy-${idx + 1}`,
            rule,
            category: 'general' as const,
            scope: 'global' as const,
            enabled: true,
            createdAt: nowIso,
            updatedAt: nowIso,
          }));
      })(),
      autonomy: { ...def.autonomy, ...(raw.autonomy || {}) },
      policy: {
        ...def.policy,
        ...(raw.policy || {}),
        gates: { ...def.policy.gates, ...(raw.policy?.gates || {}) },
      },
      monitor: { ...def.monitor, ...(raw.monitor || {}) },
      webhook: { ...def.webhook, ...(raw.webhook || {}) },
      mcp: { ...def.mcp, ...(raw.mcp || {}) },
      toast: { ...def.toast, ...(raw.toast || {}) },
      dispatch: {
        ...def.dispatch,
        ...(raw.dispatch || {}),
        promptTemplates:
          Array.isArray(raw.dispatch?.promptTemplates) && raw.dispatch.promptTemplates.length > 0
            ? raw.dispatch.promptTemplates
            : def.dispatch.promptTemplates,
      },
      app: { ...def.app, ...(raw.app || {}) },
    };
  }

  private load(): PersistedData {
    try {
      if (fs.existsSync(this.dataFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.dataFile, 'utf8'));
        return {
          version: 1,
          config: this.mergeConfig(parsed.config),
          issues: parsed.issues && typeof parsed.issues === 'object' ? parsed.issues : {},
          parkedIssues: parsed.parkedIssues && typeof parsed.parkedIssues === 'object' ? parsed.parkedIssues : {},
          workflowPrefs: {
            ...createDefaultWorkflowPrefs(),
            ...(parsed.workflowPrefs || {}),
          },
          baselinedSources: Array.isArray(parsed.baselinedSources) ? parsed.baselinedSources : [],
          tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
          approvals: Array.isArray(parsed.approvals) ? parsed.approvals : [],
          recentDeployments: Array.isArray(parsed.recentDeployments) ? parsed.recentDeployments.slice(0, 100) : [],
          serviceAlerts: Array.isArray(parsed.serviceAlerts) ? parsed.serviceAlerts.slice(0, 50) : [],
          memorySuggestions: Array.isArray(parsed.memorySuggestions) ? parsed.memorySuggestions.slice(0, 20) : [],
          issueEvents: parsed.issueEvents && typeof parsed.issueEvents === 'object' ? parsed.issueEvents : {},
          logs: Array.isArray(parsed.logs) ? parsed.logs.slice(0, 300) : [],
        };
      }
    } catch {
      // Fallback to clean defaults on corrupt file
    }
    return {
      version: 1,
      config: createDefaultConfig(),
      issues: {},
      parkedIssues: {},
      workflowPrefs: createDefaultWorkflowPrefs(),
      baselinedSources: [],
      tasks: [],
      approvals: [],
      recentDeployments: [],
      serviceAlerts: [],
      memorySuggestions: [],
      issueEvents: {},
      logs: [],
    };
  }

  private persist(): void {
    const diskData: PersistedData = {
      ...this.data,
      config: {
        ...this.data.config,
        sources: this.data.config.sources.map(encryptSource),
        servers: this.data.config.servers.map(encryptServer),
        environments: this.data.config.environments.map(encryptEnvProfile),
      },
    };
    const tmp = `${this.dataFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(diskData, null, 2), 'utf8');
    fs.renameSync(tmp, this.dataFile);
  }

  getConfig(): AppConfig {
    return this.data.config;
  }

  saveConfig(next: AppConfig): AppConfig {
    const prevEndpoints = new Map(
      this.data.config.sources.map((s) => [
        s.id,
        `${s.kind}|${(s.baseUrl || '').trim()}|${(s.webBaseUrl || '').trim()}|${s.productId ?? ''}|${(s.githubRepo || '').trim()}|${(s.gitlabProjectId || '').trim()}`,
      ]),
    );
    const merged = this.mergeConfig(next);
    const nextSourceIds = new Set(merged.sources.map((s) => s.id));

    for (const s of merged.sources) {
      const oldSig = prevEndpoints.get(s.id);
      const newSig = `${s.kind}|${(s.baseUrl || '').trim()}|${(s.webBaseUrl || '').trim()}|${s.productId ?? ''}|${(s.githubRepo || '').trim()}|${(s.gitlabProjectId || '').trim()}`;
      if (oldSig && oldSig !== newSig) {
        this.data.baselinedSources = this.data.baselinedSources.filter((id) => id !== s.id);
        for (const k of Object.keys(this.data.issues)) {
          if (this.data.issues[k].sourceId === s.id) delete this.data.issues[k];
        }
        if (this.data.workflowPrefs.preferWebResolveBySource?.[s.id]) {
          delete this.data.workflowPrefs.preferWebResolveBySource[s.id];
        }
      }
    }

    // Prune orphaned issues, parked entries, baselines, and prefs of deleted sources
    for (const k of Object.keys(this.data.issues)) {
      if (!nextSourceIds.has(this.data.issues[k].sourceId)) delete this.data.issues[k];
    }
    for (const k of Object.keys(this.data.parkedIssues)) {
      const sep = k.indexOf(':');
      if (sep > 0 && !nextSourceIds.has(k.slice(0, sep))) delete this.data.parkedIssues[k];
    }
    if (this.data.workflowPrefs.preferWebResolveBySource) {
      for (const sid of Object.keys(this.data.workflowPrefs.preferWebResolveBySource)) {
        if (!nextSourceIds.has(sid)) delete this.data.workflowPrefs.preferWebResolveBySource[sid];
      }
    }
    this.data.baselinedSources = this.data.baselinedSources.filter((id) => nextSourceIds.has(id));

    this.data.config = merged;
    this.persist();
    return this.data.config;
  }

  exportConfigBundle(includeSecrets = true): {
    bundle: {
      app: 'Agent One';
      version: 1;
      exportedAt: string;
      includeSecrets: boolean;
      config: AppConfig;
    };
    summary: ConfigTransferSummary;
  } {
    const cfg: AppConfig = JSON.parse(JSON.stringify(this.data.config));
    if (!includeSecrets) {
      cfg.sources = cfg.sources.map((s) => {
        const next = { ...s };
        for (const k of SECRET_SOURCE_FIELDS) {
          if (k in next) delete next[k];
        }
        return next;
      });
      cfg.servers = cfg.servers.map((s) => ({
        ...s,
        password: undefined,
        privateKeyPassphrase: undefined,
      }));
      cfg.environments = cfg.environments.map((p) => ({
        ...p,
        databases: (p.databases || []).map((db) => ({
          ...db,
          password: '',
          connectionUrl: '',
        })),
        envVars: (p.envVars || []).map((v) => ({
          ...v,
          value: v.secret ? '' : v.value,
        })),
      }));
    }
    const summary: ConfigTransferSummary = {
      sources: cfg.sources.length,
      agents: cfg.agents.length,
      servers: cfg.servers.length,
      services: cfg.services.length,
      rules: cfg.rules.length,
      environments: cfg.environments.length,
      templates: cfg.dispatch.promptTemplates.length,
      includeSecrets,
    };
    return {
      bundle: {
        app: 'Agent One',
        version: 1,
        exportedAt: new Date().toISOString(),
        includeSecrets,
        config: cfg,
      },
      summary,
    };
  }

  importConfigBundle(rawInput: unknown): {
    ok: boolean;
    config?: AppConfig;
    summary?: ConfigTransferSummary;
    error?: string;
  } {
    if (!rawInput || typeof rawInput !== 'object') {
      return { ok: false, error: '配置文件格式无效（不是合法 JSON 对象）' };
    }
    const obj = rawInput as Record<string, unknown>;
    const hasBundleWrapper =
      obj.config && typeof obj.config === 'object' && !Array.isArray(obj.config);
    const rawConfig = (hasBundleWrapper ? obj.config : obj) as Record<string, unknown>;
    const validKeys = [
      'sources',
      'agents',
      'servers',
      'services',
      'rules',
      'environments',
      'policy',
      'app',
      'dispatch',
      'toast',
      'monitor',
      'webhook',
      'mcp',
      'agentMemory',
    ];
    if (!validKeys.some((k) => k in rawConfig)) {
      return { ok: false, error: '未识别到有效的 Agent One 配置字段' };
    }

    const includeSecrets = hasBundleWrapper ? obj.includeSecrets !== false : true;
    const candidate: AppConfig = this.mergeConfig(rawConfig);

    // If exported without secrets, keep existing credentials for matching IDs so users don't lose logins
    if (!includeSecrets) {
      const prevSources = new Map(this.data.config.sources.map((s) => [s.id, s]));
      candidate.sources = candidate.sources.map((s) => {
        const old = prevSources.get(s.id);
        if (!old) return s;
        const merged = { ...s };
        for (const k of SECRET_SOURCE_FIELDS) {
          if (!merged[k] && old[k]) merged[k] = old[k];
        }
        return merged;
      });
      const prevServers = new Map(this.data.config.servers.map((s) => [s.id, s]));
      candidate.servers = candidate.servers.map((s) => {
        const old = prevServers.get(s.id);
        if (!old) return s;
        return {
          ...s,
          password: s.password || old.password,
          privateKeyPassphrase: s.privateKeyPassphrase || old.privateKeyPassphrase,
        };
      });
      const prevEnvs = new Map(this.data.config.environments.map((p) => [p.id, p]));
      candidate.environments = candidate.environments.map((p) => {
        const old = prevEnvs.get(p.id);
        if (!old) return p;
        const oldDbs = new Map((old.databases || []).map((d) => [d.id, d]));
        const oldVars = new Map((old.envVars || []).map((v) => [v.key, v]));
        return {
          ...p,
          databases: (p.databases || []).map((db) => {
            const oldDb = oldDbs.get(db.id);
            if (!oldDb) return db;
            return {
              ...db,
              password: db.password || oldDb.password,
              connectionUrl: db.connectionUrl || oldDb.connectionUrl,
            };
          }),
          envVars: (p.envVars || []).map((v) => {
            const oldVar = oldVars.get(v.key);
            if (!oldVar || !v.secret || v.value) return v;
            return { ...v, value: oldVar.value };
          }),
        };
      });
    }

    const saved = this.saveConfig(candidate);
    const summary: ConfigTransferSummary = {
      sources: saved.sources.length,
      agents: saved.agents.length,
      servers: saved.servers.length,
      services: saved.services.length,
      rules: saved.rules.length,
      environments: saved.environments.length,
      templates: saved.dispatch.promptTemplates.length,
      includeSecrets,
    };
    this.addLog(
      'info',
      'system',
      `已导入配置：来源 ${summary.sources} · 服务 ${summary.services} · 服务器 ${summary.servers} · 路由 ${summary.rules} · 执行器 ${summary.agents}`,
    );
    return { ok: true, config: saved, summary };
  }

  importFromLegacyApps(): { ok: boolean; summary?: LegacyMigrationSummary; error?: string } {
    const files = discoverLegacyConfigFiles();
    if (!files.bugpilotPath && !files.deployPath) {
      return { ok: false, error: '未在当前用户目录发现已有的 BugPilot 或 Deploy 配置文件' };
    }
    let bpRaw: any;
    let dpRaw: any;
    if (files.bugpilotPath) {
      bpRaw = JSON.parse(fs.readFileSync(files.bugpilotPath, 'utf8'));
    }
    if (files.deployPath) {
      dpRaw = JSON.parse(fs.readFileSync(files.deployPath, 'utf8'));
    }

    const migrated = migrateLegacyConfigs({
      currentConfig: this.data.config,
      currentWorkflowPrefs: this.data.workflowPrefs,
      bugpilotRaw: bpRaw,
      deployRaw: dpRaw,
      decryptSecret: (val, fmt) => {
        if (!val || !canUseSafeStorage()) return '';
        try {
          if (fmt === 'bugpilot' && val.startsWith(ENC_PREFIX)) {
            return safeStorage.decryptString(Buffer.from(val.slice(ENC_PREFIX.length), 'base64'));
          }
          if (fmt === 'deploy') {
            return safeStorage.decryptString(Buffer.from(val, 'base64'));
          }
          return val;
        } catch {
          return '';
        }
      },
    });

    this.data.config = migrated.config;
    this.data.workflowPrefs = migrated.workflowPrefs;
    this.persist();
    this.addLog(
      'success',
      'system',
      `已完成旧配置迁移：来源 ${migrated.summary.importedSources}、服务器 ${migrated.summary.importedServers}、服务 ${migrated.summary.importedServices}、路由 ${migrated.summary.importedRules}、分工 ${migrated.summary.importedRoleEntries}`,
    );
    return { ok: true, summary: migrated.summary };
  }

  // ---- Issues & Parking ----
  getIssuesMap(): Record<string, IssueItem> {
    return this.data.issues;
  }

  getIssuesList(): IssueItem[] {
    return Object.values(this.data.issues).sort((a, b) => (b.openedDate || '').localeCompare(a.openedDate || ''));
  }

  getIssue(key: string): IssueItem | undefined {
    return this.data.issues[key];
  }

  replaceIssuesForSource(sourceId: string, items: IssueItem[]): void {
    for (const k of Object.keys(this.data.issues)) {
      if (this.data.issues[k].sourceId === sourceId) delete this.data.issues[k];
    }
    for (const item of items) {
      this.data.issues[item.key] = item;
    }
    this.persist();
  }

  upsertIssue(item: IssueItem): void {
    this.data.issues[item.key] = item;
    this.persist();
  }

  isSourceBaselined(sourceId: string): boolean {
    return this.data.baselinedSources.includes(sourceId);
  }

  markSourceBaselined(sourceId: string): void {
    if (!this.data.baselinedSources.includes(sourceId)) {
      this.data.baselinedSources.push(sourceId);
      this.persist();
    }
  }

  getParkedIssues(): Record<string, ParkedIssueInfo> {
    return this.data.parkedIssues;
  }

  isIssueParked(issueKey: string, nowMs = Date.now()): boolean {
    const info = this.data.parkedIssues[issueKey];
    if (!info) return false;
    if (info.resumeAt) {
      const ts = Date.parse(info.resumeAt);
      if (!Number.isNaN(ts) && ts <= nowMs) return false;
    }
    return true;
  }

  pruneExpiredParkedIssues(nowMs = Date.now()): ParkedIssueInfo[] {
    const expired: ParkedIssueInfo[] = [];
    for (const [key, info] of Object.entries(this.data.parkedIssues)) {
      if (!info.resumeAt) continue;
      const ts = Date.parse(info.resumeAt);
      if (!Number.isNaN(ts) && ts <= nowMs) {
        expired.push(info);
        delete this.data.parkedIssues[key];
      }
    }
    if (expired.length > 0) this.persist();
    return expired;
  }

  parkIssue(issueKey: string, note?: string, resumeAt?: string | null): ParkedIssueInfo {
    const info: ParkedIssueInfo = {
      issueKey,
      parkedAt: new Date().toISOString(),
      ...(note?.trim() ? { note: note.trim() } : {}),
      ...(resumeAt ? { resumeAt } : {}),
    };
    this.data.parkedIssues[issueKey] = info;
    this.appendIssueEventInternal(issueKey, {
      kind: 'park',
      status: 'warn',
      title: '已挂起缺陷',
      summary: note?.trim() || (resumeAt ? '已设置定时恢复' : '暂停提醒与自动派发'),
      meta: { resumeAt: resumeAt || null },
    });
    this.persist();
    return info;
  }

  unparkIssue(issueKey: string): boolean {
    if (!this.data.parkedIssues[issueKey]) return false;
    delete this.data.parkedIssues[issueKey];
    this.appendIssueEventInternal(issueKey, {
      kind: 'park',
      status: 'info',
      title: '已恢复活跃',
      summary: '重新回到待办队列',
    });
    this.persist();
    return true;
  }

  // ---- Per-Issue Timeline Events ----
  getIssueEvents(): Record<string, IssueTimelineEvent[]> {
    return this.data.issueEvents;
  }

  private appendIssueEventInternal(
    issueKey: string,
    event: Omit<IssueTimelineEvent, 'id' | 'issueKey' | 'createdAt'> & { createdAt?: string },
  ): IssueTimelineEvent | null {
    if (!issueKey || issueKey.startsWith('chat:')) return null;
    const item: IssueTimelineEvent = {
      id: `iev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      issueKey,
      createdAt: event.createdAt || new Date().toISOString(),
      kind: event.kind,
      status: event.status,
      title: event.title,
      ...(event.summary ? { summary: event.summary } : {}),
      ...(event.detail ? { detail: event.detail } : {}),
      ...(event.taskId ? { taskId: event.taskId } : {}),
      ...(event.actor ? { actor: event.actor } : {}),
      ...(event.meta ? { meta: event.meta } : {}),
    };
    const prev = Array.isArray(this.data.issueEvents[issueKey]) ? this.data.issueEvents[issueKey] : [];
    const next = [...prev, item].slice(-60);
    this.data.issueEvents[issueKey] = next;
    return item;
  }

  appendIssueEvent(
    issueKey: string,
    event: Omit<IssueTimelineEvent, 'id' | 'issueKey' | 'createdAt'> & { createdAt?: string },
  ): IssueTimelineEvent | null {
    const item = this.appendIssueEventInternal(issueKey, event);
    if (item) this.persist();
    return item;
  }

  // ---- Workflow Prefs ----
  getWorkflowPrefs(): WorkflowPreferences {
    return this.data.workflowPrefs;
  }

  isPreferWebResolve(sourceId: string): boolean {
    return Boolean(this.data.workflowPrefs.preferWebResolveBySource?.[sourceId]);
  }

  markPreferWebResolve(sourceId: string): void {
    if (!sourceId) return;
    if (!this.data.workflowPrefs.preferWebResolveBySource) {
      this.data.workflowPrefs.preferWebResolveBySource = {};
    }
    if (!this.data.workflowPrefs.preferWebResolveBySource[sourceId]) {
      this.data.workflowPrefs.preferWebResolveBySource[sourceId] = true;
      this.persist();
    }
  }

  recordRecentHandoff(sourceId: string, contact?: IssueUserOption, build?: string, consumed?: number): void {
    if (contact?.value) {
      const list = (this.data.workflowPrefs.recentBySource[sourceId] || []).filter(
        (u) => u.value !== contact.value,
      );
      list.unshift(contact);
      this.data.workflowPrefs.recentBySource[sourceId] = list.slice(0, 8);
    }
    if (build?.trim()) {
      this.data.workflowPrefs.lastBuildBySource[sourceId] = build.trim();
    }
    if (typeof consumed === 'number' && Number.isFinite(consumed)) {
      this.data.workflowPrefs.lastConsumed = String(consumed);
    }
    this.persist();
  }

  getRoleAssignees(sourceId: string): RoleAssigneeEntry[] {
    return this.data.workflowPrefs.roleAssigneesBySource?.[sourceId] || [];
  }

  setDefaultWorkflowAssignee(
    sourceId: string,
    action: 'resolve' | 'assign',
    contact: IssueUserOption | null,
  ): void {
    if (!sourceId) return;
    const map =
      action === 'resolve'
        ? this.data.workflowPrefs.defaultResolveAssigneeBySource
        : this.data.workflowPrefs.defaultAssignAssigneeBySource;
    if (!contact || !contact.value?.trim()) {
      delete map[sourceId];
    } else {
      map[sourceId] = {
        value: contact.value.trim(),
        label: (contact.label || contact.value).trim(),
        account: (contact.account || contact.value).trim(),
        ...(typeof contact.numericId === 'number' ? { numericId: contact.numericId } : {}),
        ...(contact.role ? { role: contact.role } : {}),
      };
    }
    this.persist();
  }

  saveRoleAssignee(
    sourceId: string,
    entry: Omit<RoleAssigneeEntry, 'id'> & { id?: string },
  ): RoleAssigneeEntry {
    const list = this.data.workflowPrefs.roleAssigneesBySource[sourceId] || [];
    const saved: RoleAssigneeEntry = {
      id: entry.id || `role-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      roleKey: (entry.roleKey || 'other').trim(),
      roleLabel: (entry.roleLabel || entry.roleKey || '其他').trim(),
      responsibility: entry.responsibility?.trim() || undefined,
      value: entry.value.trim(),
      label: (entry.label || entry.value).trim(),
      account: (entry.account || entry.value).trim(),
    };
    const idx = list.findIndex((r) => r.id === saved.id);
    if (idx >= 0) list[idx] = saved;
    else list.push(saved);
    this.data.workflowPrefs.roleAssigneesBySource[sourceId] = list;
    this.persist();
    return saved;
  }

  deleteRoleAssignee(sourceId: string, entryId: string): void {
    const list = this.data.workflowPrefs.roleAssigneesBySource[sourceId] || [];
    this.data.workflowPrefs.roleAssigneesBySource[sourceId] = list.filter((r) => r.id !== entryId);
    this.persist();
  }

  // ---- Tasks ----
  getTasks(): DeliveryTask[] {
    return this.data.tasks;
  }

  getTask(taskId: string): DeliveryTask | undefined {
    return this.data.tasks.find((t) => t.id === taskId);
  }

  upsertTask(task: DeliveryTask): void {
    const idx = this.data.tasks.findIndex((t) => t.id === task.id);
    if (idx >= 0) {
      this.data.tasks[idx] = task;
    } else {
      this.data.tasks.unshift(task);
    }
    if (this.data.tasks.length > 200) {
      this.data.tasks = this.data.tasks.slice(0, 200);
    }
    this.persist();
  }

  deleteTask(taskId: string): void {
    this.data.tasks = this.data.tasks.filter((t) => t.id !== taskId);
    this.persist();
  }

  clearTasks(): void {
    this.data.tasks = this.data.tasks.filter(
      (t) => t.status === 'running' || t.status === 'queued' || t.status === 'waiting_approval',
    );
    this.persist();
  }

  /**
   * Reconcile orphaned running/queued tasks left over from previous app crash/quit,
   * while preserving active background T3 Code threads that have a valid sessionId.
   */
  reconcileInterruptedTasksOnStartup(): { recoveredCount: number; activeT3TaskIds: string[] } {
    const activeT3TaskIds: string[] = [];
    let recoveredCount = 0;
    const nowIso = new Date().toISOString();

    for (const task of this.data.tasks) {
      if (task.status !== 'running' && task.status !== 'queued') continue;
      if (task.agentKind === 't3' && task.status === 'running' && task.sessionId) {
        activeT3TaskIds.push(task.id);
        continue;
      }
      if (task.streamingText?.trim()) {
        task.messages.push({
          role: 'assistant',
          text: `${task.streamingText.trim()}\n\n> ⚠️ 应用上次退出时输出未结束`,
          createdAt: nowIso,
          steps: task.streamingSteps,
        });
      }
      task.streamingText = undefined;
      task.streamingSteps = undefined;
      task.runStartedAt = undefined;
      task.status = 'stopped';
      task.phase = 'stopped';
      task.updatedAt = nowIso;
      task.messages.push({
        role: 'system',
        text: '上次应用退出时该任务尚未结束，已自动置为已停止状态（可点击底部「继续处理」恢复）。',
        createdAt: nowIso,
      });
      recoveredCount += 1;
    }

    if (recoveredCount > 0) this.persist();
    return { recoveredCount, activeT3TaskIds };
  }

  // ---- Approvals ----
  getApprovals(): ApprovalRecord[] {
    return this.data.approvals;
  }

  getApproval(approvalId: string): ApprovalRecord | undefined {
    return this.data.approvals.find((a) => a.id === approvalId);
  }

  upsertApproval(record: ApprovalRecord): void {
    const idx = this.data.approvals.findIndex((a) => a.id === record.id);
    if (idx >= 0) {
      this.data.approvals[idx] = record;
    } else {
      this.data.approvals.unshift(record);
    }
    if (this.data.approvals.length > 200) {
      this.data.approvals = this.data.approvals.slice(0, 200);
    }
    this.persist();
  }

  // ---- Deployments ----
  getRecentDeployments(): TaskDeploymentRecord[] {
    return this.data.recentDeployments;
  }

  upsertDeployment(record: TaskDeploymentRecord): void {
    const idx = this.data.recentDeployments.findIndex((d) => d.id === record.id);
    if (idx >= 0) {
      this.data.recentDeployments[idx] = record;
    } else {
      this.data.recentDeployments.unshift(record);
    }
    if (this.data.recentDeployments.length > 100) {
      this.data.recentDeployments = this.data.recentDeployments.slice(0, 100);
    }
    this.persist();
  }

  // ---- Service Health Alerts (B) ----
  getServiceAlerts(): ServiceAlertRecord[] {
    return this.data.serviceAlerts;
  }

  getServiceAlert(alertId: string): ServiceAlertRecord | undefined {
    return this.data.serviceAlerts.find((a) => a.id === alertId);
  }

  upsertServiceAlert(record: ServiceAlertRecord): void {
    const idx = this.data.serviceAlerts.findIndex((a) => a.id === record.id);
    if (idx >= 0) {
      this.data.serviceAlerts[idx] = record;
    } else {
      this.data.serviceAlerts.unshift(record);
    }
    if (this.data.serviceAlerts.length > 50) {
      this.data.serviceAlerts = this.data.serviceAlerts.slice(0, 50);
    }
    this.persist();
  }

  dismissServiceAlert(alertId: string): boolean {
    const item = this.data.serviceAlerts.find((a) => a.id === alertId);
    if (!item) return false;
    item.acknowledged = true;
    item.updatedAt = new Date().toISOString();
    this.persist();
    return true;
  }

  markServiceRecovered(serviceId: string): boolean {
    let changed = false;
    const nowIso = new Date().toISOString();
    for (const item of this.data.serviceAlerts) {
      if (item.serviceId === serviceId && !item.acknowledged && !item.recoveredAt) {
        item.acknowledged = true;
        item.recoveredAt = nowIso;
        item.updatedAt = nowIso;
        changed = true;
      }
    }
    if (changed) this.persist();
    return changed;
  }

  // ---- Auto-Extracted Memory Suggestions (C) ----
  getMemorySuggestions(): MemorySuggestion[] {
    return this.data.memorySuggestions;
  }

  addMemorySuggestion(params: {
    rule: string;
    category: MemorySuggestion['category'];
    scope?: MemoryScope;
    scopeTargetId?: string;
    scopeLabel?: string;
    reason: string;
    sourceTaskId?: string;
    applyImmediately?: boolean;
  }): { applied: boolean; suggestion?: MemorySuggestion; duplicate?: boolean } {
    const cleanRule = (params.rule || '').trim().replace(/^[-*•]\s*/, '');
    const existingRules = [
      ...this.data.memorySuggestions.map((s) => s.rule),
      ...(this.data.config.memoryEntries || []).map((e) => e.rule),
    ];
    if (isDuplicateMemoryRule(cleanRule, this.data.config.agentMemory || '', existingRules)) {
      return { applied: false, duplicate: true };
    }

    const scope: MemoryScope = params.scope || 'global';
    if (params.applyImmediately) {
      const nowIso = new Date().toISOString();
      const entry: MemoryEntry = {
        id: `mem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        rule: cleanRule,
        category: params.category || 'general',
        scope,
        ...(params.scopeTargetId ? { scopeTargetId: params.scopeTargetId } : {}),
        ...(params.scopeLabel ? { scopeLabel: params.scopeLabel } : {}),
        enabled: true,
        ...(params.sourceTaskId ? { sourceTaskId: params.sourceTaskId } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const nextEntries = [entry, ...(this.data.config.memoryEntries || [])].slice(0, 120);
      this.data.config = {
        ...this.data.config,
        memoryEntries: nextEntries,
        agentMemory:
          scope === 'global'
            ? appendRuleToAgentMemory(this.data.config.agentMemory, cleanRule)
            : this.data.config.agentMemory,
      };
      this.persist();
      return { applied: true };
    }

    const suggestion: MemorySuggestion = {
      id: `mem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      rule: cleanRule,
      category: params.category || 'general',
      ...(scope !== 'global' ? { scope } : {}),
      ...(params.scopeTargetId ? { scopeTargetId: params.scopeTargetId } : {}),
      ...(params.scopeLabel ? { scopeLabel: params.scopeLabel } : {}),
      reason: params.reason || '从对话上下文自动提炼',
      sourceTaskId: params.sourceTaskId,
      createdAt: new Date().toISOString(),
    };
    this.data.memorySuggestions.unshift(suggestion);
    if (this.data.memorySuggestions.length > 12) {
      this.data.memorySuggestions = this.data.memorySuggestions.slice(0, 12);
    }
    this.persist();
    return { applied: false, suggestion };
  }

  acceptMemorySuggestion(suggestionId: string): boolean {
    const idx = this.data.memorySuggestions.findIndex((s) => s.id === suggestionId);
    if (idx < 0) return false;
    const [picked] = this.data.memorySuggestions.splice(idx, 1);
    const scope: MemoryScope = picked.scope || 'global';
    const nowIso = new Date().toISOString();
    const entry: MemoryEntry = {
      id: picked.id,
      rule: picked.rule,
      category: picked.category,
      scope,
      ...(picked.scopeTargetId ? { scopeTargetId: picked.scopeTargetId } : {}),
      ...(picked.scopeLabel ? { scopeLabel: picked.scopeLabel } : {}),
      enabled: true,
      ...(picked.sourceTaskId ? { sourceTaskId: picked.sourceTaskId } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const nextEntries = [entry, ...(this.data.config.memoryEntries || [])].slice(0, 120);
    this.data.config = {
      ...this.data.config,
      memoryEntries: nextEntries,
      agentMemory:
        scope === 'global'
          ? appendRuleToAgentMemory(this.data.config.agentMemory, picked.rule)
          : this.data.config.agentMemory,
    };
    this.persist();
    return true;
  }

  dismissMemorySuggestion(suggestionId: string): boolean {
    const before = this.data.memorySuggestions.length;
    this.data.memorySuggestions = this.data.memorySuggestions.filter((s) => s.id !== suggestionId);
    if (this.data.memorySuggestions.length === before) return false;
    this.persist();
    return true;
  }

  // ---- Logs ----
  getLogs(): LogEntry[] {
    return this.data.logs;
  }

  addLog(level: LogEntry['level'], source: LogEntry['source'], message: string): LogEntry {
    const entry: LogEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      time: new Date().toLocaleString('zh-CN', { hour12: false }),
      level,
      source,
      message,
    };
    this.data.logs.unshift(entry);
    if (this.data.logs.length > 300) {
      this.data.logs = this.data.logs.slice(0, 300);
    }
    this.persist();
    return entry;
  }

  clearLogs(): void {
    this.data.logs = [];
    this.persist();
  }
}
