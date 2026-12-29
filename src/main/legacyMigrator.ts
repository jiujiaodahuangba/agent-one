import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentConfig,
  AppConfig,
  IssueSourceConfig,
  LegacyMigrationSummary,
  ProjectEnvProfile,
  PromptTemplateItem,
  RoutePolicyRule,
  ServerConnectionConfig,
  ServiceAsset,
  WorkflowPreferences,
} from '../shared/types';

export type DecryptLegacySecretFn = (encryptedOrPlain: string, format: 'bugpilot' | 'deploy') => string;

function normalizePathKey(p?: string): string {
  const clean = (p || '').trim();
  if (!clean) return '';
  const resolved = path.resolve(clean).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function defaultDecrypt(value: string, format: 'bugpilot' | 'deploy'): string {
  if (!value) return '';
  if (format === 'bugpilot' && value.startsWith('enc:v1:')) return '';
  if (format === 'deploy') return '';
  return value;
}

export function discoverLegacyConfigFiles(): {
  bugpilotPath: string | null;
  deployPath: string | null;
} {
  const appData =
    process.env.APPDATA ||
    (process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support')
      : path.join(os.homedir(), '.config'));

  const bpCandidates = [
    path.join(appData, 'BugPilot', 'bugpilot-data.json'),
    path.join(appData, 'bugpilot', 'bugpilot-data.json'),
  ];
  const dpCandidates = [
    path.join(appData, 'jar-docker-deployer', 'deploy-config.json'),
    path.join(appData, 'Deploy', 'deploy-config.json'),
  ];

  const bugpilotPath = bpCandidates.find((p) => fs.existsSync(p)) || null;
  const deployPath = dpCandidates.find((p) => fs.existsSync(p)) || null;
  return { bugpilotPath, deployPath };
}

/**
 * Pure deterministic migrator merging existing BugPilot + Deploy configs into Agenti's unified model.
 * - Imports issue sources, agents, env profiles, templates, team division assignees, preferWebResolve flags
 * - Imports SSH server & start.sh service registry as unified ServiceAssets
 * - Links BugPilot route rules to imported ServiceAssets automatically by matching normalized repoPath
 */
export function migrateLegacyConfigs(params: {
  currentConfig: AppConfig;
  currentWorkflowPrefs: WorkflowPreferences;
  bugpilotRaw?: any;
  deployRaw?: any;
  decryptSecret?: DecryptLegacySecretFn;
}): {
  config: AppConfig;
  workflowPrefs: WorkflowPreferences;
  summary: LegacyMigrationSummary;
} {
  const decrypt = params.decryptSecret || defaultDecrypt;
  const warnings: string[] = [];

  const nextConfig: AppConfig = {
    ...params.currentConfig,
    sources: [...params.currentConfig.sources],
    agents: [...params.currentConfig.agents],
    servers: [...params.currentConfig.servers],
    services: [...params.currentConfig.services],
    rules: [...params.currentConfig.rules],
    environments: [...params.currentConfig.environments],
    dispatch: {
      ...params.currentConfig.dispatch,
      extraRepoPaths: [...params.currentConfig.dispatch.extraRepoPaths],
      promptTemplates: [...params.currentConfig.dispatch.promptTemplates],
    },
  };

  const nextPrefs: WorkflowPreferences = {
    savedContacts: [...(params.currentWorkflowPrefs.savedContacts || [])],
    recentBySource: { ...(params.currentWorkflowPrefs.recentBySource || {}) },
    lastBuildBySource: { ...(params.currentWorkflowPrefs.lastBuildBySource || {}) },
    defaultResolveAssigneeBySource: {
      ...(params.currentWorkflowPrefs.defaultResolveAssigneeBySource || {}),
    },
    defaultAssignAssigneeBySource: {
      ...(params.currentWorkflowPrefs.defaultAssignAssigneeBySource || {}),
    },
    roleAssigneesBySource: { ...(params.currentWorkflowPrefs.roleAssigneesBySource || {}) },
    lastConsumed: params.currentWorkflowPrefs.lastConsumed || '',
    preferWebResolveBySource: { ...(params.currentWorkflowPrefs.preferWebResolveBySource || {}) },
  };

  const summary: LegacyMigrationSummary = {
    importedSources: 0,
    importedAgents: 0,
    importedEnvironments: 0,
    importedTemplates: 0,
    importedRoleEntries: 0,
    importedServers: 0,
    importedServices: 0,
    importedRules: 0,
    warnings,
  };

  // 1. Import Deploy server & start.sh services FIRST so BugPilot rules can bind to them by repoPath
  const deployRoot = params.deployRaw?.config || params.deployRaw;
  let importedServerId = '';
  if (deployRoot && typeof deployRoot === 'object' && typeof deployRoot.sshHost === 'string' && deployRoot.sshHost.trim()) {
    const existingServer = nextConfig.servers.find(
      (s) =>
        s.host.trim() === deployRoot.sshHost.trim() &&
        Number(s.port) === (Number(deployRoot.sshPort) || 22) &&
        s.username.trim() === String(deployRoot.sshUsername || '').trim(),
    );

    if (existingServer) {
      importedServerId = existingServer.id;
    } else {
      const decPassword = params.deployRaw?.encryptedPassword
        ? decrypt(String(params.deployRaw.encryptedPassword), 'deploy')
        : String(deployRoot.sshPassword || '');
      const decPassphrase = params.deployRaw?.encryptedPassphrase
        ? decrypt(String(params.deployRaw.encryptedPassphrase), 'deploy')
        : String(deployRoot.privateKeyPassphrase || '');

      if (params.deployRaw?.encryptedPassword && !decPassword) {
        warnings.push(`Deploy SSH 密码无法在当前上下文解密，请在服务器「${deployRoot.sshHost}」中重新填写`);
      }
      if (params.deployRaw?.encryptedPassphrase && !decPassphrase) {
        warnings.push(`Deploy 私钥口令无法在当前上下文解密，请在服务器「${deployRoot.sshHost}」中重新填写`);
      }

      importedServerId = `srv-migrated-${Date.now().toString(36)}`;
      const serverCfg: ServerConnectionConfig = {
        id: importedServerId,
        name: `迁移服务器 (${deployRoot.sshHost.trim()})`,
        host: deployRoot.sshHost.trim(),
        port: Number(deployRoot.sshPort) || 22,
        username: String(deployRoot.sshUsername || 'root').trim(),
        authType: deployRoot.authType === 'password' ? 'password' : 'privateKey',
        password: decPassword || undefined,
        privateKeyPath: String(deployRoot.privateKeyPath || '').trim() || undefined,
        privateKeyPassphrase: decPassphrase || undefined,
        timeoutSec: Number(deployRoot.sshTimeoutSec) || 20,
        remoteTempDir: String(deployRoot.remoteTempDir || '/tmp/agenti-deploy').trim(),
      };
      nextConfig.servers.push(serverCfg);
      summary.importedServers += 1;
    }

    const startShServices = Array.isArray(deployRoot.startShServices) ? deployRoot.startShServices : [];
    const existingServiceNames = new Set(nextConfig.services.map((s) => s.name.toLowerCase()));

    for (const svc of startShServices) {
      if (!svc || typeof svc !== 'object' || !svc.name) continue;
      const name = String(svc.name).trim();
      if (!name || existingServiceNames.has(name.toLowerCase())) continue;

      const repoPath = String(svc.localProjectDir || deployRoot.projectDir || '').trim();
      const subModule = String(svc.localModule || '').trim() || undefined;
      const serviceAsset: ServiceAsset = {
        id: `svc-mig-${name.replace(/[^a-zA-Z0-9_-]/g, '-')}`,
        name,
        displayName: name,
        enabled: true,
        stack: 'maven',
        build: {
          stack: 'maven',
          repoPath,
          subModule,
          maven: {
            mvnPath: String(deployRoot.mvnPath || '').trim() || undefined,
            javaHome: String(deployRoot.javaHome || '').trim() || undefined,
            settingsXml: String(deployRoot.settingsXml || '').trim() || undefined,
            profiles: String(deployRoot.mavenProfiles || '').trim() || undefined,
            args: String(deployRoot.mavenArgs || 'clean package -DskipTests').trim(),
          },
        },
        deploy: {
          kind: 'docker-start-sh',
          serverId: importedServerId,
          enableBackup: deployRoot.enableBackup !== false,
          keepBackups: Number(deployRoot.keepBackups) || 5,
          verifyMd5: deployRoot.verifyMd5 !== false,
          dockerStartSh: {
            containerName: String(deployRoot.containerName || '').trim(),
            startShPath: String(deployRoot.startShPath || '/data/webapps/start.sh').trim(),
            baseDir: String(deployRoot.startShBaseDir || '/data/webapps').trim(),
            jarDir: String(deployRoot.startShJarDir || '/data/webapps/jars').trim(),
            logDir: String(deployRoot.startShLogDir || '/data/webapps/logs').trim(),
            serviceName: name,
            jarName: String(svc.jar || '').trim(),
            port: Number(svc.port) || 0,
            preCheck: deployRoot.startShPreCheck !== false,
            startupKeyword: String(deployRoot.startupKeyword || 'Started ').trim(),
            startupTimeoutSec: Number(deployRoot.startupTimeoutSec) || 120,
          },
        },
      };
      nextConfig.services.push(serviceAsset);
      existingServiceNames.add(name.toLowerCase());
      summary.importedServices += 1;
    }
  }

  // 2. Import BugPilot sources, agents, environments, templates, workflowPrefs, and route rules
  const bpCfg = params.bugpilotRaw?.config;
  if (bpCfg && typeof bpCfg === 'object') {
    const existingSourceIds = new Set(nextConfig.sources.map((s) => s.id));
    if (Array.isArray(bpCfg.sources)) {
      for (const rawSrc of bpCfg.sources) {
        if (!rawSrc || typeof rawSrc !== 'object' || !rawSrc.id) continue;
        if (existingSourceIds.has(String(rawSrc.id))) continue;
        const src: IssueSourceConfig = {
          ...rawSrc,
          shareCredentialsWithAgent: false, // In Agenti, MCP Server executes actions without exposing secrets
        };
        for (const field of ['password', 'githubToken', 'gitlabToken', 'webhookSecret', 'restHeadersJson'] as const) {
          const val = src[field];
          if (typeof val === 'string' && val.startsWith('enc:v1:')) {
            const plain = decrypt(val, 'bugpilot');
            if (!plain) {
              warnings.push(`缺陷来源「${src.name || src.id}」的 ${field} 无法解密，导入后请手动补填`);
            }
            src[field] = plain;
          }
        }
        nextConfig.sources.push(src);
        existingSourceIds.add(src.id);
        summary.importedSources += 1;
      }
    }

    if (Array.isArray(bpCfg.agents)) {
      const byKind = new Map(nextConfig.agents.map((a) => [a.kind, a]));
      for (const rawAgent of bpCfg.agents as AgentConfig[]) {
        if (!rawAgent || !rawAgent.kind) continue;
        const existing = byKind.get(rawAgent.kind);
        if (existing) {
          // Preserve user's chosen model/effort/cliPath/t3Provider
          existing.enabled = rawAgent.enabled;
          if (rawAgent.cliPath) existing.cliPath = rawAgent.cliPath;
          if (rawAgent.model) existing.model = rawAgent.model;
          if (rawAgent.reasoningEffort) existing.reasoningEffort = rawAgent.reasoningEffort;
          if (rawAgent.t3Provider) existing.t3Provider = rawAgent.t3Provider;
          summary.importedAgents += 1;
        } else {
          nextConfig.agents.push({ ...rawAgent });
          summary.importedAgents += 1;
        }
      }
    }

    if (Array.isArray(bpCfg.environments)) {
      const existingEnvIds = new Set(nextConfig.environments.map((e) => e.id));
      for (const rawEnv of bpCfg.environments as ProjectEnvProfile[]) {
        if (!rawEnv || !rawEnv.id || existingEnvIds.has(rawEnv.id)) continue;
        const envCopy: ProjectEnvProfile = {
          ...rawEnv,
          databases: (rawEnv.databases || []).map((db) => {
            let pwd = db.password || '';
            let conn = db.connectionUrl || '';
            if (pwd.startsWith('enc:v1:')) {
              pwd = decrypt(pwd, 'bugpilot');
              if (!pwd) warnings.push(`项目环境「${rawEnv.name}」数据库「${db.name}」密码无法解密，请重新填写`);
            }
            if (conn.startsWith('enc:v1:')) {
              conn = decrypt(conn, 'bugpilot');
            }
            return { ...db, password: pwd, connectionUrl: conn };
          }),
          envVars: (rawEnv.envVars || []).map((v) => {
            let val = v.value || '';
            if (val.startsWith('enc:v1:')) val = decrypt(val, 'bugpilot');
            return { ...v, value: val };
          }),
        };
        nextConfig.environments.push(envCopy);
        existingEnvIds.add(envCopy.id);
        summary.importedEnvironments += 1;
      }
    }

    if (Array.isArray(bpCfg.dispatch?.promptTemplates)) {
      const existingTplIds = new Set(nextConfig.dispatch.promptTemplates.map((t) => t.id));
      for (const tpl of bpCfg.dispatch.promptTemplates as PromptTemplateItem[]) {
        if (!tpl || !tpl.id || tpl.builtin || existingTplIds.has(tpl.id)) continue;
        nextConfig.dispatch.promptTemplates.push({ ...tpl, builtin: false });
        existingTplIds.add(tpl.id);
        summary.importedTemplates += 1;
      }
    }

    // Build repoPath -> serviceIds index to merge BugPilot rules with Deploy services
    const repoToServiceIds = new Map<string, string[]>();
    for (const svc of nextConfig.services) {
      const key = normalizePathKey(svc.build.repoPath);
      if (!key) continue;
      const list = repoToServiceIds.get(key) || [];
      list.push(svc.id);
      repoToServiceIds.set(key, list);
    }

    if (Array.isArray(bpCfg.rules)) {
      const existingRuleIds = new Set(nextConfig.rules.map((r) => r.id));
      for (const rawRule of bpCfg.rules) {
        if (!rawRule || !rawRule.id || existingRuleIds.has(String(rawRule.id))) continue;
        const primaryKey = normalizePathKey(rawRule.repoPath);
        const matchedPrimary = (primaryKey && repoToServiceIds.get(primaryKey)?.[0]) || '';
        const relatedIds: string[] = [];
        for (const extraRepo of rawRule.extraRepoPaths || []) {
          const k = normalizePathKey(extraRepo);
          for (const sid of (k && repoToServiceIds.get(k)) || []) {
            if (sid !== matchedPrimary && !relatedIds.includes(sid)) relatedIds.push(sid);
          }
        }
        const workMode = rawRule.mode || 'worktree-fix';
        const routeRule: RoutePolicyRule = {
          id: String(rawRule.id),
          name: String(rawRule.name || '迁移规则'),
          enabled: rawRule.enabled !== false,
          sourceId: String(rawRule.sourceId || ''),
          keywords: String(rawRule.keywords || ''),
          primaryServiceId: matchedPrimary,
          relatedServiceIds: relatedIds,
          repoPath: String(rawRule.repoPath || '').trim() || undefined,
          extraRepoPaths: Array.isArray(rawRule.extraRepoPaths) ? rawRule.extraRepoPaths : [],
          agentId: String(rawRule.agentId || ''),
          promptTemplateId: rawRule.promptTemplateId || undefined,
          envProfileId: rawRule.envProfileId || undefined,
          workMode,
          baseBranch: String(rawRule.baseBranch || 'HEAD'),
          autoTriggerOnNewIssue: Boolean(rawRule.autoDispatch),
          autonomyLevel:
            workMode === 'analyze-only'
              ? 'analyze-only'
              : rawRule.autoDispatch
                ? 'approve-before-release'
                : 'approve-before-push',
          extraPrompt: String(rawRule.extraPrompt || ''),
        };
        nextConfig.rules.push(routeRule);
        existingRuleIds.add(routeRule.id);
        summary.importedRules += 1;
      }
    }

    // Also link imported environments to services sharing the same repoPath
    for (const svc of nextConfig.services) {
      const svcRepoKey = normalizePathKey(svc.build.repoPath);
      if (!svcRepoKey) continue;
      const matchedEnvIds = nextConfig.environments
        .filter((e) => normalizePathKey(e.repoPath) === svcRepoKey)
        .map((e) => e.id);
      if (matchedEnvIds.length > 0) {
        svc.envProfileIds = Array.from(new Set([...(svc.envProfileIds || []), ...matchedEnvIds]));
      }
    }

    if (bpCfg.dispatch?.defaultRepoPath && !nextConfig.dispatch.defaultRepoPath) {
      nextConfig.dispatch.defaultRepoPath = String(bpCfg.dispatch.defaultRepoPath);
    }
  }

  // 3. Import BugPilot workflowPrefs (team roles, default assignees, preferWebResolveBySource)
  const bpPrefs = params.bugpilotRaw?.workflowPrefs;
  if (bpPrefs && typeof bpPrefs === 'object') {
    if (bpPrefs.roleAssigneesBySource && typeof bpPrefs.roleAssigneesBySource === 'object') {
      for (const [srcId, list] of Object.entries<any>(bpPrefs.roleAssigneesBySource)) {
        if (!Array.isArray(list)) continue;
        const current = nextPrefs.roleAssigneesBySource[srcId] || [];
        const existingValues = new Set(current.map((e) => `${e.roleKey}:${e.value}`));
        for (const item of list) {
          if (!item?.value) continue;
          const k = `${item.roleKey || 'other'}:${item.value}`;
          if (existingValues.has(k)) continue;
          current.push({ ...item });
          existingValues.add(k);
          summary.importedRoleEntries += 1;
        }
        nextPrefs.roleAssigneesBySource[srcId] = current;
      }
    }
    if (bpPrefs.defaultResolveAssigneeBySource) {
      Object.assign(nextPrefs.defaultResolveAssigneeBySource, bpPrefs.defaultResolveAssigneeBySource);
    }
    if (bpPrefs.defaultAssignAssigneeBySource) {
      Object.assign(nextPrefs.defaultAssignAssigneeBySource, bpPrefs.defaultAssignAssigneeBySource);
    }
    if (bpPrefs.preferWebResolveBySource) {
      Object.assign(nextPrefs.preferWebResolveBySource, bpPrefs.preferWebResolveBySource);
    }
    if (bpPrefs.lastBuildBySource) {
      Object.assign(nextPrefs.lastBuildBySource, bpPrefs.lastBuildBySource);
    }
    if (bpPrefs.lastConsumed && !nextPrefs.lastConsumed) {
      nextPrefs.lastConsumed = String(bpPrefs.lastConsumed);
    }
  }

  return { config: nextConfig, workflowPrefs: nextPrefs, summary };
}
