import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractApprovalOptionsFromText,
  resolveApprovalOptions,
} from '../shared/approvalOptions';
import { searchSimilarHistoricalCases } from '../shared/caseSearch';
import {
  computeActiveMessagesDurationMs,
  computeLatestTurnDurationMs,
} from '../shared/formatters';
import { isIssueOpen } from '../shared/issueFilters';
import { resolveEffectiveGates } from '../shared/policy';
import { resolveEffectivePromptTemplate } from '../shared/promptDefaults';
import { matchRoleAssignee } from '../shared/workflowRoles';
import type {
  AgentConfig,
  AgentMcpCheckResult,
  AgentiSnapshot,
  ApprovalRecord,
  AutonomyLevel,
  BackupEntry,
  BranchIntegrateResult,
  CaseSearchHit,
  DeliveryTask,
  DependencyEdge,
  DeployPlan,
  DeployPlanRunResult,
  DeployPlanStepExecution,
  DeployResult,
  DeployStreamLogPayload,
  DispatchMode,
  ImpactAnalysisResult,
  IssueChangeEvent,
  IssueDetail,
  IssueHandoffRequest,
  IssueHandoffResult,
  IssueItem,
  IssueSourceConfig,
  IssueUserOption,
  IssueWorkflowMeta,
  MemorySuggestion,
  MonitorStatus,
  RoutePolicyRule,
  ServerConnectionConfig,
  ServiceAlertRecord,
  ServiceAsset,
  ServiceInspectResult,
  ServiceRuntimeStatus,
  StartShServiceItem,
  TaskDeploymentRecord,
  TriageVerdict,
  WorkspaceScanSummary,
} from '../shared/types';
import {
  getInstalledBridgeScriptPath,
  inspectMcpClientRegistrations,
  syncBridgeToStableUserDir,
  verifyOrAutoRegisterAgentMcp,
} from './agent-runtime/mcpRegistrar';
import {
  enhanceTriageWithLlm,
  extractMemoryWithLlm,
  isLlmConfigured,
  polishHandoffNoteWithLlm,
  summarizeErrorLogWithLlm,
  testLlmConnection,
  type LlmUsageEvent,
} from './llmHelper';
import {
  extractErrorHighlightFromLogs,
  extractMemoryCandidatesFromText,
} from './memoryExtractor';
import { triageIncomingIssue } from './triageEngine';
import {
  buildApprovalResumeMessage,
  buildDeliveryPrompt,
  buildFreeformAgentPrompt,
  buildHandoffViaAgentPrompt,
  buildReopenFollowUpPrompt,
  buildTriageEscalationPrompt,
  matchProjectEnvironments,
} from './agent-runtime/prompt';
import {
  candidateToServiceAsset,
  discoverWorkspaceServices,
  matchCandidateToServerService,
} from './workspaceScanner';
import {
  captureRepoDirtyBaseline,
  checkRepoGitPreflight,
  interruptT3Thread,
  isAbortError,
  mergeSyncedT3Messages,
  openAgentApp,
  prepareGitWorktree,
  refreshT3TaskState,
  resolveEffectiveAgentModel,
  runAgentFollowUp,
  runAgentStart,
  shouldIgnoreStaleT3Idle,
} from './agent-runtime/runner';
import { DispatchQueue } from './dispatchQueue';
import {
  cleanupExpiredMediaCache,
  configureMediaCacheDir,
  SourceManager,
} from './issue-sources/sourceManager';
import { AgentiMcpServer, type AgentiMcpBackend } from './mcp/mcpServer';
import { PolicyGateRuntime } from './mcp/policyGate';
import {
  integrateWorktreeToTargetBranch,
  resolveActualBranchName,
  safeRemoveGitWorktree,
} from './release-engine/gitService';
import {
  analyzeWorkspaceImpact,
  buildServiceDependencyGraph,
} from './release-engine/impactAnalyzer';
import { ReleaseEngine } from './release-engine/releaseEngine';
import { SshSession, testServerConnection } from './release-engine/sshService';
import { AppStore } from './store';
import { WebhookServer } from './webhookServer';

export interface OrchestratorCallbacks {
  onStateUpdated: (snapshot: AgentiSnapshot) => void;
  onIssueEvents?: (events: IssueChangeEvent[]) => void;
  onApprovalRequested?: (approval: ApprovalRecord) => void;
  onApprovalUpdated?: (approval: ApprovalRecord) => void;
  onTaskFinished?: (task: DeliveryTask) => void;
  onDeployLog?: (payload: DeployStreamLogPayload) => void;
  onServiceAlert?: (alert: ServiceAlertRecord) => void;
}

export class AgentiOrchestrator {
  readonly sourceManager = new SourceManager();
  readonly releaseEngine = new ReleaseEngine();
  readonly webhookServer = new WebhookServer();
  readonly policyGate: PolicyGateRuntime;
  readonly mcpServer: AgentiMcpServer;

  private timer: NodeJS.Timeout | null = null;
  private serviceWatchTimer: NodeJS.Timeout | null = null;
  private taskWatchdogTimer: NodeJS.Timeout | null = null;
  private worktreeGcTimer: NodeJS.Timeout | null = null;
  private watchingServices = false;
  private lastAlertNotifiedAt = new Map<string, number>();
  private lastActivityAtByTask = new Map<string, number>();
  private recentSelfHandoffAt = new Map<string, number>();
  private parkedTimer: NodeJS.Timeout | null = null;
  private t3Watchers = new Map<string, NodeJS.Timeout>();
  private t3WatcherFailures = new Map<string, number>();
  private t3RefreshInFlight = new Map<string, Promise<{ ok: boolean; task?: DeliveryTask; error?: string }>>();
  private t3SendGraceByTask = new Map<string, { untilMs: number; prevRunId?: string }>();
  private t3LastRunIdByTask = new Map<string, string>();
  private mcpStatusesCache: { fetchedAt: number; bridgePath: string; items: ReturnType<typeof inspectMcpClientRegistrations> } | null = null;
  private emitThrottleTimer: NodeJS.Timeout | null = null;
  private checking = false;
  private lastCheckAt: string | null = null;
  private lastError: string | null = null;
  private readonly dispatchQueue: DispatchQueue;
  private abortControllers = new Map<string, AbortController>();
  private pendingStopTaskIds = new Set<string>();
  private bridgeScriptPath = getInstalledBridgeScriptPath();

  constructor(
    private readonly store: AppStore,
    private readonly cb: OrchestratorCallbacks,
    private readonly devRepoRoot: string,
  ) {
    configureMediaCacheDir(this.store.getUserDataDir());
    this.dispatchQueue = new DispatchQueue({
      getMaxConcurrent: () => Math.max(1, Number(this.store.getConfig().dispatch.maxConcurrent) || 2),
      onJobError: (taskId, err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.store.addLog('error', 'agent', `任务 ${taskId} 执行异常: ${msg}`);
        const latest = this.store.getTask(taskId);
        if (latest && (latest.status === 'running' || latest.status === 'queued')) {
          latest.status = 'failed';
          latest.phase = 'failed';
          latest.error = msg;
          latest.streamingText = undefined;
          latest.streamingSteps = undefined;
          latest.updatedAt = new Date().toISOString();
          this.store.upsertTask(latest);
          this.recordTaskFinishedEvent(latest);
        }
      },
      onStateChange: () => this.emitState(),
    });
    this.policyGate = new PolicyGateRuntime({
      onApprovalChanged: (record) => {
        const nextRecord =
          record.status === 'pending'
            ? this.enrichPendingApprovalOptions(record, this.store.getTask(record.taskId))
            : record;
        this.store.upsertApproval(nextRecord);
        if (nextRecord.status === 'pending') {
          this.cb.onApprovalRequested?.(nextRecord);
        }
        this.emitState();
      },
    });
    this.policyGate.hydrateRecords(this.store.getApprovals());
    this.mcpServer = new AgentiMcpServer(this.createMcpBackend(), this.policyGate);
  }

  async init(): Promise<void> {
    cleanupExpiredMediaCache();
    const { recoveredCount, activeT3TaskIds } = this.store.reconcileInterruptedTasksOnStartup();
    if (recoveredCount > 0) {
      this.store.addLog('warn', 'agent', `已将 ${recoveredCount} 个上次异常中断的任务收敛为已停止状态`);
    }
    for (const tid of activeT3TaskIds) {
      this.startT3Watcher(tid);
    }
    this.checkExpiredParkedIssues(false);
    this.parkedTimer = setInterval(() => this.checkExpiredParkedIssues(true), 60_000);
    this.taskWatchdogTimer = setInterval(() => void this.checkTaskTimeouts(), 30_000);
    this.worktreeGcTimer = setInterval(() => void this.runWorktreeGcNow(), 60 * 60_000);

    await this.syncRuntimeServicesWithConfig();
    this.emitState();
  }

  async syncRuntimeServicesWithConfig(): Promise<void> {
    const cfg = this.store.getConfig();
    if (cfg.mcp.autoSyncBridge) {
      const synced = syncBridgeToStableUserDir(this.devRepoRoot);
      this.bridgeScriptPath = synced.bridgeScriptPath;
      this.invalidateMcpStatusesCache();
    }
    if (cfg.mcp.enabled) {
      if (!this.mcpServer.isListening()) {
        await this.mcpServer.start({
          userDataDir: this.store.getUserDataDir(),
          preferredPort: cfg.mcp.preferredPort,
          bridgeScriptPath: this.bridgeScriptPath,
        });
      }
    } else if (this.mcpServer.isListening()) {
      await this.mcpServer.stop();
    }

    if (cfg.webhook.enabled) {
      if (this.emitThrottleTimer) {
      clearTimeout(this.emitThrottleTimer);
      this.emitThrottleTimer = null;
    }
    this.webhookServer.stop();
      await this.startWebhook();
    } else {
      if (this.emitThrottleTimer) {
      clearTimeout(this.emitThrottleTimer);
      this.emitThrottleTimer = null;
    }
    this.webhookServer.stop();
    }

    if (cfg.monitor.enabled) {
      this.startMonitorTimer();
    } else {
      this.stopMonitorTimer();
    }

    if (cfg.autonomy?.autoWatchServices) {
      this.startServiceWatchTimer();
    } else {
      this.stopServiceWatchTimer();
    }

    // If user raised maxConcurrent in settings, immediately start waiting queued tasks
    this.dispatchQueue.drain();
  }

  private checkExpiredParkedIssues(notify = true): void {
    const expired = this.store.pruneExpiredParkedIssues();
    if (expired.length === 0) return;
    for (const item of expired) {
      this.store.addLog('info', 'monitor', `挂起缺陷到期已自动恢复到活跃收件箱：${item.issueKey}`);
    }
    if (notify) this.emitState();
  }

  startT3Watcher(taskId: string): void {
    const task = this.store.getTask(taskId);
    if (task && task.agentKind === 't3' && task.status === 'running') {
      this.dispatchQueue.markExternalActive(taskId);
    }
    if (this.t3Watchers.has(taskId)) return;
    this.t3WatcherFailures.delete(taskId);
    const timer = setInterval(async () => {
      const cur = this.store.getTask(taskId);
      if (
        !cur ||
        cur.agentKind !== 't3' ||
        !cur.sessionId ||
        (cur.status !== 'running' && cur.status !== 'waiting_approval')
      ) {
        this.stopT3Watcher(taskId);
        return;
      }
      if (cur.status === 'waiting_approval') {
        this.dispatchQueue.releaseExternal(taskId);
        return;
      }
      const res = await this.refreshTask(taskId);
      if (!res.ok) {
        const failCount = (this.t3WatcherFailures.get(taskId) || 0) + 1;
        this.t3WatcherFailures.set(taskId, failCount);
        if (failCount >= 3) {
          this.stopT3Watcher(taskId);
          this.store.addLog(
            'warn',
            'agent',
            `T3 Code 线程状态连续同步失败 ${failCount} 次，已停止轮询并释放并发槽位：${taskId}`,
          );
        }
        return;
      }
      this.t3WatcherFailures.delete(taskId);
      if (res.task && res.task.status !== 'running') {
        if (res.task.status === 'waiting_approval') {
          this.dispatchQueue.releaseExternal(taskId);
        } else {
          this.stopT3Watcher(taskId);
        }
      }
    }, 1500);
    this.t3Watchers.set(taskId, timer);
  }

  stopT3Watcher(taskId: string): void {
    const t = this.t3Watchers.get(taskId);
    if (t) {
      clearInterval(t);
      this.t3Watchers.delete(taskId);
    }
    this.t3WatcherFailures.delete(taskId);
    this.dispatchQueue.releaseExternal(taskId);
  }

  async shutdown(): Promise<void> {
    this.stopMonitorTimer();
    this.stopServiceWatchTimer();
    if (this.parkedTimer) {
      clearInterval(this.parkedTimer);
      this.parkedTimer = null;
    }
    if (this.taskWatchdogTimer) {
      clearInterval(this.taskWatchdogTimer);
      this.taskWatchdogTimer = null;
    }
    if (this.worktreeGcTimer) {
      clearInterval(this.worktreeGcTimer);
      this.worktreeGcTimer = null;
    }
    for (const tid of Array.from(this.t3Watchers.keys())) {
      this.stopT3Watcher(tid);
    }
    if (this.emitThrottleTimer) {
      clearTimeout(this.emitThrottleTimer);
      this.emitThrottleTimer = null;
    }
    this.webhookServer.stop();
    await this.mcpServer.stop();
    this.dispatchQueue.clearQueued();
    for (const ctrl of this.abortControllers.values()) {
      ctrl.abort();
    }
    this.abortControllers.clear();
  }

  getBridgeScriptPath(): string {
    return this.bridgeScriptPath;
  }

  getStatus(): MonitorStatus {
    return {
      running: this.timer !== null,
      checking: this.checking,
      lastCheckAt: this.lastCheckAt,
      lastError: this.lastError,
      issueCount: this.store.getIssuesList().length,
      activeDispatchCount: this.dispatchQueue.getActiveCount(),
      queuedDispatchCount: this.dispatchQueue.getQueuedCount(),
      pendingApprovalCount: this.policyGate.getPendingCount(),
      activeReleaseCount: this.releaseEngine.getActiveReleaseCount(),
      webhookListening: this.webhookServer.isListening(),
      webhookUrl: this.webhookServer.getUrl(),
      mcpListening: this.mcpServer.isListening(),
      mcpUrl: this.mcpServer.getUrl(),
    };
  }

  invalidateMcpStatusesCache(): void {
    this.mcpStatusesCache = null;
  }

  private getCachedMcpClientStatuses(): ReturnType<typeof inspectMcpClientRegistrations> {
    const now = Date.now();
    if (
      this.mcpStatusesCache &&
      this.mcpStatusesCache.bridgePath === this.bridgeScriptPath &&
      now - this.mcpStatusesCache.fetchedAt < 10_000
    ) {
      return this.mcpStatusesCache.items;
    }
    const items = inspectMcpClientRegistrations(this.bridgeScriptPath);
    this.mcpStatusesCache = {
      fetchedAt: now,
      bridgePath: this.bridgeScriptPath,
      items,
    };
    return items;
  }

  getSnapshot(): AgentiSnapshot {
    return {
      config: this.store.getConfig(),
      issues: this.store.getIssuesList(),
      parkedIssues: this.store.getParkedIssues(),
      workflowPrefs: this.store.getWorkflowPrefs(),
      tasks: this.store.getTasks(),
      approvals: this.policyGate.listApprovals(),
      recentDeployments: this.store.getRecentDeployments(),
      serviceAlerts: this.store.getServiceAlerts(),
      memorySuggestions: this.store.getMemorySuggestions(),
      issueEvents: this.store.getIssueEvents(),
      mcpClientStatuses: this.getCachedMcpClientStatuses(),
      llmUsage: this.store.getLlmUsage(),
      logs: this.store.getLogs(),
      status: this.getStatus(),
    };
  }

  emitState(): void {
    if (this.emitThrottleTimer) {
      clearTimeout(this.emitThrottleTimer);
      this.emitThrottleTimer = null;
    }
    this.cb.onStateUpdated(this.getSnapshot());
  }

  private emitStateThrottled(minIntervalMs = 150): void {
    if (this.emitThrottleTimer) return;
    this.emitThrottleTimer = setTimeout(() => {
      this.emitThrottleTimer = null;
      this.cb.onStateUpdated(this.getSnapshot());
    }, minIntervalMs);
  }

  private startWebhook(): Promise<void> {
    const cfg = this.store.getConfig();
    return this.webhookServer.start(cfg.webhook.port, {
      getSources: () => this.store.getConfig().sources,
      onIssueReceived: (issue) => {
        this.store.upsertIssue(issue);
        this.store.addLog('info', 'webhook', `收到 Webhook 缺陷 #${issue.externalId} ${issue.title}`);
        if (!this.store.isIssueParked(issue.key)) {
          if (this.store.getConfig().monitor.notifyOnAdded) {
            this.cb.onIssueEvents?.([{ type: 'added', issue }]);
          }
          void this.handleNewIssueAutoTrigger(issue);
        }
        this.emitState();
      },
      onLog: (level, msg) => {
        this.store.addLog(level, 'webhook', msg);
        this.emitState();
      },
    });
  }

  startMonitorTimer(): void {
    this.stopMonitorTimer();
    const cfg = this.store.getConfig();
    const intervalMs = Math.max(1, Number(cfg.monitor.pollIntervalMinutes) || 5) * 60_000;
    this.timer = setInterval(() => {
      void this.checkNow();
    }, intervalMs);
    this.emitState();
  }

  stopMonitorTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.emitState();
    }
  }

  toggleMonitor(enabled: boolean): MonitorStatus {
    const cfg = this.store.getConfig();
    cfg.monitor.enabled = enabled;
    this.store.saveConfig(cfg);
    if (enabled) {
      this.startMonitorTimer();
      void this.checkNow();
    } else {
      this.stopMonitorTimer();
    }
    return this.getStatus();
  }

  async checkNow(): Promise<{ ok: boolean; issueCount?: number; changes?: number; error?: string }> {
    this.checkExpiredParkedIssues(false);
    if (this.checking) {
      return { ok: true, issueCount: this.store.getIssuesList().length, changes: 0 };
    }
    this.checking = true;
    this.lastError = null;
    this.emitState();

    try {
      const cfg = this.store.getConfig();
      const pollSources = cfg.sources.filter((s) => s.enabled && s.kind !== 'webhook');
      const events: IssueChangeEvent[] = [];

      for (const source of pollSources) {
        try {
          const prevMap = new Map(
            this.store
              .getIssuesList()
              .filter((i) => i.sourceId === source.id)
              .map((i) => [i.key, i]),
          );
          const fresh = await this.sourceManager.fetchIssues(source);
          const isBaselined = this.store.isSourceBaselined(source.id);
          this.store.replaceIssuesForSource(source.id, fresh);

          if (!isBaselined) {
            this.store.markSourceBaselined(source.id);
          } else {
            for (const item of fresh) {
              if (this.store.isIssueParked(item.key)) continue;
              const prev = prevMap.get(item.key);
              if (!prev) {
                events.push({ type: 'added', issue: item });
                // Pass all newly discovered open issues to triage; DispatchQueue enforces maxConcurrent.
                void this.handleNewIssueAutoTrigger(item);
              } else if (prev.status !== item.status) {
                events.push({
                  type: 'status-changed',
                  issue: item,
                  fromStatus: prev.status,
                  toStatus: item.status,
                });
                if (!isIssueOpen(prev) && isIssueOpen(item)) {
                  void this.handleIssueReopened(prev, item);
                } else if (isIssueOpen(prev) && !isIssueOpen(item)) {
                  this.handleExternalIssueClosed(item);
                }
              }
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.lastError = `${source.name}: ${msg}`;
          this.store.addLog('error', 'source', `拉取来源「${source.name}」失败: ${msg}`);
        }
      }

      this.lastCheckAt = new Date().toISOString();
      const issueCount = this.store.getIssuesList().length;
      if (events.length > 0) {
        const filtered = events.filter((ev) =>
          ev.type === 'added' ? cfg.monitor.notifyOnAdded : cfg.monitor.notifyOnStatusChange,
        );
        if (filtered.length > 0) {
          this.cb.onIssueEvents?.(filtered);
        }
      }
      this.store.addLog('info', 'monitor', `同步完成：当前 ${issueCount} 条缺陷，变化 ${events.length} 条`);
      return { ok: true, issueCount, changes: events.length };
    } finally {
      this.checking = false;
      this.emitState();
    }
  }

  matchRuleForIssue(issue: IssueItem): RoutePolicyRule | undefined {
    const cfg = this.store.getConfig();
    const haystack = [
      issue.title,
      issue.projectName,
      issue.moduleTitle || '',
      ...(issue.labels || []),
    ]
      .join(' ')
      .toLowerCase();

    for (const rule of cfg.rules) {
      if (!rule.enabled) continue;
      if (rule.sourceId && rule.sourceId !== issue.sourceId) continue;
      const kws = (rule.keywords || '')
        .split(/[,，\n]/)
        .map((k) => k.trim().toLowerCase())
        .filter(Boolean);
      if (kws.length === 0 || kws.some((kw) => haystack.includes(kw))) {
        return rule;
      }
    }
    return undefined;
  }

  private async handleNewIssueAutoTrigger(issue: IssueItem): Promise<void> {
    if (!isIssueOpen(issue) || this.store.isIssueParked(issue.key)) return;
    const cfg = this.store.getConfig();
    const existingTask = this.store.getTasks().find((t) => t.issueKey === issue.key);
    if (existingTask && existingTask.status !== 'failed') return;

    let decision = triageIncomingIssue(issue, cfg);
    let detail: IssueDetail | undefined;
    const shouldEnrichForRules = decision.shouldDispatch && decision.confidence === 'low';
    const shouldTryLlm =
      isLlmConfigured(cfg.llm) &&
      cfg.llm.enableForTriage &&
      (Boolean(cfg.autonomy?.autoTriageNewIssues) || Boolean(decision.matchedRule?.autoTriggerOnNewIssue)) &&
      (!decision.shouldDispatch || decision.confidence !== 'high' || decision.workMode === 'analyze-only');
    // Stage 1 detail enrichment: fetch full detail before low-confidence rules or LLM triage
    if (shouldEnrichForRules || shouldTryLlm) {
      detail = await this.getIssueDetail(issue.key).catch(() => undefined);
      if (detail && shouldEnrichForRules) {
        decision = triageIncomingIssue(issue, cfg, detail);
      }
    }
    if (shouldTryLlm) {
      decision = await enhanceTriageWithLlm(issue, detail, cfg, decision, this.onLlmUsage);
    }
    if (!decision.shouldDispatch) return;

    this.store.appendIssueEvent(issue.key, {
      kind: 'triaged',
      status: decision.confidence === 'high' ? 'info' : 'warn',
      title: `自动分诊：${decision.confidence === 'high' ? '高置信度接单' : decision.confidence === 'medium' ? '中置信度接单' : '降级为只读研判'}`,
      summary: decision.reason,
      actor: 'Agent One 自动分诊',
      meta: {
        via: 'auto',
        mode: decision.workMode,
        autonomyLevel: decision.autonomyLevel,
      },
    });

    this.store.addLog(
      'info',
      'agent',
      `自动分诊接单 #${issue.externalId}（置信度 ${decision.confidence}）：${decision.reason}`,
    );

    const res = await this.dispatchIssue({
      issueKey: issue.key,
      ruleId: decision.matchedRule?.id,
      primaryServiceId: decision.matchedService?.id,
      repoPath: decision.repoPath,
      mode: decision.workMode,
      autonomyLevel: decision.autonomyLevel,
    });
    if (res.ok && res.task) {
      res.task.messages.unshift({
        role: 'system',
        text: `🤖 自动分诊接单（${decision.confidence === 'high' ? '高置信度' : decision.confidence === 'medium' ? '中置信度' : '初诊研判'}）：${decision.reason}`,
        createdAt: new Date().toISOString(),
      });
      this.store.upsertTask(res.task);
      this.emitState();
    }
  }

  /**
   * Reopen auto-resume: when QA reopens a previously handled issue (`resolved/closed -> active`),
   * pull latest delta comments & new screenshots and wake the original task thread.
   */
  async handleIssueReopened(prev: IssueItem, fresh: IssueItem): Promise<void> {
    if (this.store.isIssueParked(fresh.key)) return;
    const cfg = this.store.getConfig();
    const existingTask = this.store.getTasks().find((t) => t.issueKey === fresh.key);
    if (!existingTask) {
      await this.handleNewIssueAutoTrigger(fresh);
      return;
    }
    if (existingTask.status === 'running' || existingTask.status === 'queued') return;

    const detail = await this.getIssueDetail(fresh.key).catch(() => undefined);
    const prevTs = Date.parse(existingTask.updatedAt || existingTask.createdAt || '') || 0;
    const deltaActivities = (detail?.activities || []).filter((act) => {
      if (!act.date) return true;
      const ts = Date.parse(act.date);
      return Number.isNaN(ts) || ts >= prevTs - 60_000;
    });
    const newAttachments = detail?.attachments || [];
    const lastComment = [...deltaActivities].reverse().find((a) => a.comment?.trim())?.comment;

    this.store.appendIssueEvent(fresh.key, {
      kind: 'reopened',
      status: 'warn',
      title: `复测打回重新激活（${prev.status} → ${fresh.status}）`,
      summary: lastComment?.slice(0, 220) || '缺陷已重新激活，准备续修',
      taskId: existingTask.id,
      actor: 'Agent One 监控',
    });

    const shouldAutoResume =
      Boolean(cfg.policy.allowAutonomousExecution) &&
      cfg.autonomy?.autoResumeOnReopen !== false;

    if (!shouldAutoResume) {
      existingTask.messages.push({
        role: 'system',
        text: `⚠️ 缺陷 #${fresh.externalId} 已被重新激活（${prev.status} → ${fresh.status}）${lastComment ? `，打回备注：${lastComment}` : ''}。如需续修可点击底部「继续处理」。`,
        createdAt: new Date().toISOString(),
      });
      existingTask.updatedAt = new Date().toISOString();
      this.store.upsertTask(existingTask);
      this.emitState();
      return;
    }

    // Re-create worktree if it was cleaned up previously
    if (
      existingTask.mode === 'worktree-fix' &&
      existingTask.workDir &&
      !fs.existsSync(existingTask.workDir) &&
      existingTask.branchName
    ) {
      try {
        existingTask.workDir = await prepareGitWorktree(
          existingTask.repoPath,
          existingTask.branchName,
          existingTask.resolvedBaseBranch || existingTask.baseBranch || 'HEAD',
        );
        existingTask.worktreeCleanedAt = undefined;
      } catch (err) {
        this.store.addLog(
          'warn',
          'agent',
          `Reopen 重建 Worktree 失败（回退主仓）：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    existingTask.deployRetries = 0;
    existingTask.integratedIntoBranch = undefined;
    existingTask.integratedCommitHash = undefined;
    existingTask.verifiedAt = undefined;
    this.store.upsertTask(existingTask);

    const followUpPrompt = buildReopenFollowUpPrompt({
      taskId: existingTask.id,
      issue:
        detail || {
          ...fresh,
          descriptionText: fresh.description || fresh.title,
          attachments: [],
        },
      fromStatus: prev.status,
      toStatus: fresh.status,
      deltaActivities,
      newAttachments,
      previousSummary: existingTask.summary,
    });

    this.store.addLog(
      'info',
      'agent',
      `检测到缺陷 #${fresh.externalId} 复测打回，正在自动唤醒原线程 ${existingTask.id} 续修`,
    );
    await this.continueTaskWithAgent({
      taskId: existingTask.id,
      agentId: existingTask.agentId,
      mode: existingTask.mode,
      model: existingTask.model,
      reasoningEffort: existingTask.reasoningEffort,
      message: followUpPrompt,
    });
  }

  /**
   * External close circuit breaker: when an issue is closed/resolved externally (not by us),
   * cancel queued tasks and expire stale pending approvals automatically.
   */
  handleExternalIssueClosed(issue: IssueItem): void {
    const selfTs = this.recentSelfHandoffAt.get(issue.key) || 0;
    if (Date.now() - selfTs < 60_000) return;

    let changed = false;
    const nowIso = new Date().toISOString();
    for (const task of this.store.getTasks()) {
      if (task.issueKey !== issue.key) continue;
      if (task.status === 'queued') {
        this.dispatchQueue.cancel(task.id);
        task.status = 'stopped';
        task.phase = 'stopped';
        task.updatedAt = nowIso;
        task.messages.push({
          role: 'system',
          text: `ℹ️ 远端缺陷 #${issue.externalId} 已变更为「${issue.status}」，已自动取消排队执行。`,
          createdAt: nowIso,
        });
        this.store.upsertTask(task);
        changed = true;
      } else if (task.status === 'waiting_approval') {
        const expired = this.policyGate.expireApprovalsForTask(
          task.id,
          `远端缺陷已变更为 ${issue.status}，自动作废待审批项`,
        );
        if (expired.length > 0) {
          task.status = 'stopped';
          task.phase = 'stopped';
          task.updatedAt = nowIso;
          task.messages.push({
            role: 'system',
            text: `ℹ️ 远端缺陷 #${issue.externalId} 已变更为「${issue.status}」，已自动作废 ${expired.length} 条待审批项并停止等待。`,
            createdAt: nowIso,
          });
          this.store.upsertTask(task);
          changed = true;
        }
      }
    }
    if (changed) {
      this.store.addLog('info', 'monitor', `远端缺陷 #${issue.externalId} 已外部关闭，已自动清理排队与待审批任务`);
      this.emitState();
    }
  }

  /**
   * Unattended runtime watchdog: terminates hung CLI/T3 tasks exceeding wall-clock or idle timeout
   * so concurrency slots are never permanently blocked.
   */
  async checkTaskTimeouts(nowMs = Date.now()): Promise<string[]> {
    const cfg = this.store.getConfig();
    const maxWallMin = Number(cfg.dispatch.taskTimeoutMinutes ?? 30);
    const maxIdleMin = Number(cfg.dispatch.idleTimeoutMinutes ?? 12);
    if (maxWallMin <= 0 && maxIdleMin <= 0) return [];

    const timedOutIds: string[] = [];
    for (const task of this.store.getTasks()) {
      if (task.status !== 'running') continue;
      // Exempt tasks currently running a build/deploy inside ReleaseEngine
      if (task.phase === 'deploying') continue;

      const startedMs = Date.parse(task.runStartedAt || task.updatedAt || '') || nowMs;
      const lastActMs = this.lastActivityAtByTask.get(task.id) || startedMs;
      const wallElapsedMin = (nowMs - startedMs) / 60_000;
      const idleElapsedMin = (nowMs - lastActMs) / 60_000;

      let reason = '';
      if (maxWallMin > 0 && wallElapsedMin >= maxWallMin) {
        reason = `单轮执行时长已达上限（${maxWallMin} 分钟）`;
      } else if (maxIdleMin > 0 && idleElapsedMin >= maxIdleMin) {
        reason = `已连续 ${maxIdleMin} 分钟无流式输出或 MCP 工具调用`;
      }
      if (!reason) continue;

      timedOutIds.push(task.id);
      this.store.addLog('error', 'agent', `任务 ${task.id} 超时熔断：${reason}，已自动停止并释放并发槽位`);
      const stopRes = await this.stopTask(task.id, { silentInterruptWarning: true });
      const latest = this.store.getTask(task.id);
      if (latest) {
        latest.status = 'failed';
        latest.phase = 'failed';
        latest.error = `执行超时自动熔断：${reason}`;
        latest.updatedAt = new Date(nowMs).toISOString();
        const interruptHint = stopRes.warning
          ? '；未中断 T3 Code 后台线程，如需彻底停止请在 T3 界面操作'
          : '';
        latest.messages.push({
          role: 'system',
          text: `⏱️ ${latest.error}（已自动释放并发队列槽位${interruptHint}，可点击底部「继续处理」手动重试）。`,
          createdAt: latest.updatedAt,
        });
        this.store.upsertTask(latest);
        this.recordTaskFinishedEvent(latest);
        this.cb.onTaskFinished?.(latest);
      }
      this.lastActivityAtByTask.delete(task.id);
    }

    if (timedOutIds.length > 0) {
      this.dispatchQueue.drain();
      this.emitState();
    }
    return timedOutIds;
  }

  /**
   * Periodic worktree GC: removes clean, already-pushed/integrated worktrees of finished tasks
   * older than `worktreeRetentionHours`.
   */
  async runWorktreeGcNow(nowMs = Date.now()): Promise<number> {
    const retentionHours = Number(this.store.getConfig().dispatch.worktreeRetentionHours ?? 72);
    if (retentionHours <= 0) return 0;
    const cutoffMs = nowMs - retentionHours * 3600_000;
    let cleaned = 0;

    for (const task of this.store.getTasks()) {
      if (task.mode !== 'worktree-fix' || !task.workDir || task.worktreeCleanedAt) continue;
      if (task.status !== 'completed' && task.status !== 'stopped') continue;
      const updatedMs = Date.parse(task.updatedAt || task.createdAt || '') || nowMs;
      if (updatedMs > cutoffMs) continue;

      const res = await safeRemoveGitWorktree(task.repoPath, task.workDir, {
        integratedIntoBranch: task.integratedIntoBranch,
      });
      if (res.ok) {
        task.worktreeCleanedAt = new Date(nowMs).toISOString();
        this.store.upsertTask(task);
        cleaned += 1;
      }
    }
    if (cleaned > 0) {
      this.store.addLog('info', 'system', `Worktree 自动回收：已清理 ${cleaned} 个历史隔离工作区`);
      this.emitState();
    }
    return cleaned;
  }

  // ---- D. Pre-Dispatch MCP Connectivity Verifier ----
  verifyAgentMcp(
    agentId: string,
    options?: { autoFix?: boolean },
  ): AgentMcpCheckResult {
    const cfg = this.store.getConfig();
    const agent = cfg.agents.find((a) => a.id === agentId) || cfg.agents[0];
    if (!agent) {
      return {
        agentId,
        kind: 'custom',
        mcpServerListening: this.mcpServer.isListening(),
        registered: false,
        canAutoRegister: false,
        message: '未找到对应执行器配置',
      };
    }
    const res = verifyOrAutoRegisterAgentMcp({
      agent,
      bridgeScriptPath: this.bridgeScriptPath,
      mcpServerListening: this.mcpServer.isListening(),
      autoRegister: Boolean(options?.autoFix),
    });
    if (res.autoRegistered) {
      this.invalidateMcpStatusesCache();
      this.store.addLog('success', 'mcp', res.message);
      this.emitState();
    }
    return res;
  }

  private applyPreDispatchMcpCheck(task: DeliveryTask, agent: AgentConfig): void {
    const cfg = this.store.getConfig();
    if (cfg.autonomy?.autoVerifyMcpOnDispatch === false) return;
    const check = verifyOrAutoRegisterAgentMcp({
      agent,
      bridgeScriptPath: this.bridgeScriptPath,
      mcpServerListening: this.mcpServer.isListening(),
      autoRegister: Boolean(cfg.mcp.autoSyncBridge),
    });
    if (check.autoRegistered) {
      this.store.addLog('success', 'mcp', check.message);
      task.messages.push({
        role: 'system',
        text: `🔌 ${check.message}，本轮可直接调用 Agent One 27 个安全工具。`,
        createdAt: new Date().toISOString(),
      });
    } else if (!check.registered || !check.mcpServerListening) {
      task.messages.push({
        role: 'system',
        text: `⚠️ MCP 连通提醒：${check.message}`,
        createdAt: new Date().toISOString(),
      });
    }
  }

  // ---- B. Proactive Service Health Watchdog ----
  startServiceWatchTimer(): void {
    this.stopServiceWatchTimer();
    const cfg = this.store.getConfig();
    const mins = Math.max(1, Number(cfg.autonomy?.serviceWatchIntervalMinutes) || 5);
    this.serviceWatchTimer = setInterval(() => {
      void this.runServiceWatchNow();
    }, mins * 60_000);
  }

  stopServiceWatchTimer(): void {
    if (this.serviceWatchTimer) {
      clearInterval(this.serviceWatchTimer);
      this.serviceWatchTimer = null;
    }
  }

  async runServiceWatchNow(): Promise<{ ok: boolean; checked: number; alertCount: number; error?: string }> {
    if (this.watchingServices) {
      const openAlerts = this.store.getServiceAlerts().filter((a) => !a.acknowledged).length;
      return { ok: true, checked: 0, alertCount: openAlerts };
    }
    const cfg = this.store.getConfig();
    const targets = cfg.services.filter((s) => s.enabled !== false && Boolean(s.deploy));
    if (targets.length === 0) {
      return { ok: true, checked: 0, alertCount: 0 };
    }

    this.watchingServices = true;
    let checked = 0;
    try {
      let cursor = 0;
      const concurrency = Math.min(3, targets.length);
      const worker = async () => {
        while (cursor < targets.length) {
          const svc = targets[cursor++];
          if (this.releaseEngine.isTargetBusy(svc)) continue;
          try {
            const st = await this.checkServiceStatus(svc);
            checked += 1;
            if (st.status === 'running') {
              if (this.store.markServiceRecovered(svc.id)) {
                this.store.addLog('success', 'monitor', `服务「${svc.name}」已恢复运行（${st.summary}）`);
              }
            } else if (st.status === 'stopped' || st.status === 'degraded') {
              let tailLog = '';
              let errorHighlight = '';
              try {
                tailLog = await this.fetchServiceLogs(svc, 80);
                errorHighlight = extractErrorHighlightFromLogs(tailLog);
                if (isLlmConfigured(cfg.llm) && cfg.llm.enableForLogSummary) {
                  errorHighlight = await summarizeErrorLogWithLlm(
                    svc.name,
                    tailLog,
                    errorHighlight,
                    cfg.llm,
                    this.onLlmUsage,
                  );
                }
              } catch {
                // ignore log fetch error; still surface the outage alert
              }
              const nowIso = new Date().toISOString();
              const existingOpen = this.store
                .getServiceAlerts()
                .find((a) => a.serviceId === svc.id && !a.acknowledged);
              // Correlate anomaly with any deployment of the same service finished within the last 15 minutes
              const suspectDep = this.store.getRecentDeployments().find((d) => {
                if (d.serviceId !== svc.id || d.action !== 'deploy') return false;
                const ts = Date.parse(d.finishedAt || d.startedAt || '');
                return !Number.isNaN(ts) && Date.now() - ts <= 15 * 60_000;
              });
              const suspectTask = suspectDep?.taskId
                ? this.store.getTask(suspectDep.taskId)
                : undefined;
              const alert: ServiceAlertRecord = existingOpen
                ? {
                    ...existingOpen,
                    status: st.status,
                    summary: st.summary,
                    errorHighlight: errorHighlight || existingOpen.errorHighlight,
                    tailLog: tailLog || existingOpen.tailLog,
                    suspectDeploymentId: suspectDep?.id || existingOpen.suspectDeploymentId,
                    suspectTaskId: suspectDep?.taskId || existingOpen.suspectTaskId,
                    suspectIssueExternalId:
                      suspectTask?.externalId || existingOpen.suspectIssueExternalId,
                    suspectBackupName: suspectDep?.backupName || existingOpen.suspectBackupName,
                    updatedAt: nowIso,
                  }
                : {
                    id: `alert-${svc.id}-${Date.now().toString(36)}`,
                    serviceId: svc.id,
                    serviceName: svc.displayName || svc.name,
                    stack: svc.stack,
                    status: st.status,
                    summary: st.summary,
                    errorHighlight,
                    tailLog,
                    suspectDeploymentId: suspectDep?.id,
                    suspectTaskId: suspectDep?.taskId,
                    suspectIssueExternalId: suspectTask?.externalId,
                    suspectBackupName: suspectDep?.backupName,
                    detectedAt: nowIso,
                    updatedAt: nowIso,
                    acknowledged: false,
                  };
              this.store.upsertServiceAlert(alert);
              this.store.addLog(
                'warn',
                'monitor',
                `巡检发现服务异常「${alert.serviceName}」(${alert.status})：${alert.summary}`,
              );

              const lastNotified = this.lastAlertNotifiedAt.get(svc.id) || 0;
              if (Date.now() - lastNotified > 15 * 60_000) {
                this.lastAlertNotifiedAt.set(svc.id, Date.now());
                this.cb.onServiceAlert?.(alert);
              }
            }
          } catch (err) {
            this.store.addLog(
              'warn',
              'monitor',
              `巡检服务「${svc.name}」失败：${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      this.emitState();
      const openAlerts = this.store.getServiceAlerts().filter((a) => !a.acknowledged).length;
      return { ok: true, checked, alertCount: openAlerts };
    } catch (err) {
      return {
        ok: false,
        checked,
        alertCount: this.store.getServiceAlerts().filter((a) => !a.acknowledged).length,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.watchingServices = false;
    }
  }

  async investigateServiceAlert(
    alertId: string,
  ): Promise<{ ok: boolean; task?: DeliveryTask; error?: string }> {
    const alert = this.store.getServiceAlert(alertId);
    if (!alert) return { ok: false, error: `未找到异常告警: ${alertId}` };

    const promptLines = [
      `服务健康巡检发现线上/测试服务 **${alert.serviceName}** 异常（当前状态：\`${alert.status}\`）：`,
      `- 状态摘要：${alert.summary}`,
      alert.errorHighlight ? `- 关键报错摘录：\n\`\`\`\n${alert.errorHighlight}\n\`\`\`` : '',
      alert.tailLog
        ? `- 最近远端日志尾部：\n\`\`\`\n${alert.tailLog.slice(-2600)}\n\`\`\``
        : '',
      '',
      '请结合本地对应仓库代码与远端日志（必要时可调 `deploy_status` / `deploy_logs` / `deploy_backups`）：',
      '1. 快速定位导致服务异常或退出的根本原因（未获用户明确指令前严禁私自修改本地业务代码）；',
      '2. 明确给出建议处置方案（是否直接回滚最近稳定备份、修复代码重新发布，还是调整配置/释放端口）；',
      '3. 如判断需要立即回滚或重启发布，可直接调用 `deploy_rollback` / `deploy_run`（策略门禁会自动弹出人工审批卡片由用户确认，无需绕过）。',
    ].filter(Boolean);

    // Use current-branch-fix + approve-before-push instead of analyze-only so deploy_rollback can properly trigger an approval card rather than a hard deny!
    const res = await this.startChatTask({
      prompt: promptLines.join('\n'),
      serviceId: alert.serviceId,
      mode: 'current-branch-fix',
      autonomyLevel: 'approve-before-push',
    });
    if (res.ok && res.task) {
      alert.investigateTaskId = res.task.id;
      alert.updatedAt = new Date().toISOString();
      this.store.upsertServiceAlert(alert);
      this.emitState();
    }
    return res;
  }

  dismissServiceAlert(alertId: string): { ok: boolean } {
    const ok = this.store.dismissServiceAlert(alertId);
    if (ok) this.emitState();
    return { ok };
  }

  // ---- C. Auto-Extracted Memory Helpers ----
  private captureMemoryFromUserInput(
    text: string,
    source: 'user_message' | 'approval_note',
    taskId?: string,
  ): void {
    const cfg = this.store.getConfig();
    if (cfg.autonomy?.autoExtractMemory === false) return;

    const persistCandidates = (
      candidates: Array<{ rule: string; category: MemorySuggestion['category']; reason: string }>,
    ) => {
      if (candidates.length === 0) return;
      let added = 0;
      for (const cand of candidates) {
        const res = this.store.addMemorySuggestion({
          rule: cand.rule,
          category: cand.category,
          reason: cand.reason,
          sourceTaskId: taskId,
          applyImmediately: false,
        });
        if (res.suggestion) added += 1;
      }
      if (added > 0) {
        this.store.addLog('info', 'agent', `已从对话/审批中自动提炼 ${added} 条 Agent 记忆建议，待确认采纳`);
        this.emitState();
      }
    };

    const runRegexFallback = () => {
      const existingRules = this.store.getMemorySuggestions().map((s) => s.rule);
      const candidates = extractMemoryCandidatesFromText(text, {
        source,
        existingMemory: this.store.getConfig().agentMemory || '',
        existingSuggestionRules: existingRules,
      });
      persistCandidates(candidates);
    };

    if (isLlmConfigured(cfg.llm) && cfg.llm.enableForMemoryExtract) {
      const existingRules = this.store.getMemorySuggestions().map((s) => s.rule);
      void extractMemoryWithLlm(
        text,
        source,
        {
          existingMemory: cfg.agentMemory || '',
          existingSuggestionRules: existingRules,
        },
        cfg.llm,
        this.onLlmUsage,
      )
        .then((llmCandidates) => {
          if (llmCandidates === null) {
            runRegexFallback();
          } else {
            persistCandidates(llmCandidates);
          }
        })
        .catch(() => runRegexFallback());
      return;
    }

    runRegexFallback();
  }

  private readonly onLlmUsage = (event: LlmUsageEvent): void => {
    this.store.recordLlmUsage(event);
    this.emitStateThrottled(300);
  };

  async testLlmConnection(
    llm: Parameters<typeof testLlmConnection>[0],
  ): ReturnType<typeof testLlmConnection> {
    return testLlmConnection(llm, this.onLlmUsage);
  }

  resetLlmUsage(): { ok: boolean } {
    this.store.resetLlmUsage();
    this.emitState();
    return { ok: true };
  }

  async polishHandoffNote(params: {
    issueKey: string;
    taskId?: string;
    action: 'resolve' | 'assign';
    assignedToLabel?: string;
    resolution?: string;
    draftComment?: string;
  }): Promise<{ ok: boolean; note?: string; error?: string }> {
    const cfg = this.store.getConfig();
    const issue = this.store.getIssue(params.issueKey);
    if (!issue) return { ok: false, error: `未找到缺陷: ${params.issueKey}` };
    const linkedTask =
      (params.taskId ? this.store.getTask(params.taskId) : undefined) ||
      this.store.getTasks().find((t) => t.issueKey === params.issueKey);
    const lastAssistant = linkedTask?.messages
      .slice()
      .reverse()
      .find((m) => m.role === 'assistant')?.text;
    const taskSummary = [lastAssistant, linkedTask?.summary].filter(Boolean).join('\n').slice(0, 700);
    return polishHandoffNoteWithLlm(
      {
        action: params.action,
        issueExternalId: issue.externalId,
        issueTitle: issue.title,
        issueDescription: issue.description,
        taskSummary,
        assignedToLabel: params.assignedToLabel,
        resolution: params.resolution,
        draftComment: params.draftComment,
      },
      cfg.llm,
      this.onLlmUsage,
    );
  }

  acceptMemorySuggestion(suggestionId: string): { ok: boolean } {
    const ok = this.store.acceptMemorySuggestion(suggestionId);
    if (ok) {
      this.store.addLog('success', 'agent', '已将建议规则采纳至 Agent 长期记忆');
      this.emitState();
    }
    return { ok };
  }

  dismissMemorySuggestion(suggestionId: string): { ok: boolean } {
    const ok = this.store.dismissMemorySuggestion(suggestionId);
    if (ok) this.emitState();
    return { ok };
  }

  resolveIssueByRef(ref: string): { issue?: IssueItem; error?: string } {
    const raw = (ref || '').trim();
    if (!raw) return { error: '请提供缺陷 key 或编号' };
    const direct = this.store.getIssue(raw);
    if (direct) return { issue: direct };

    const shortId = raw.replace(/^#/, '').trim();
    const matches = this.store.getIssuesList().filter((i) => i.externalId === shortId);
    if (matches.length === 1) return { issue: matches[0] };
    if (matches.length > 1) {
      return {
        error: `编号 #${shortId} 在多个缺陷来源中存在重号，请使用完整 issueKey: ${matches.map((m) => m.key).join(', ')}`,
      };
    }
    return { error: `未找到缺陷: ${raw}` };
  }

  async getIssueDetail(issueKey: string): Promise<IssueDetail> {
    const issue = this.store.getIssue(issueKey);
    if (!issue) throw new Error(`未找到缺陷: ${issueKey}`);
    const source = this.store.getConfig().sources.find((s) => s.id === issue.sourceId);
    if (!source) throw new Error(`未找到来源配置: ${issue.sourceId}`);
    return this.sourceManager.fetchIssueDetail(source, issue);
  }

  async getIssueWorkflowMeta(issueKey: string, taskId?: string): Promise<IssueWorkflowMeta> {
    const issue = this.store.getIssue(issueKey);
    if (!issue) throw new Error(`未找到缺陷: ${issueKey}`);
    const source = this.store.getConfig().sources.find((s) => s.id === issue.sourceId);
    if (!source) throw new Error(`未找到来源配置: ${issue.sourceId}`);
    const meta = await this.sourceManager.fetchWorkflowMeta(source, issue);
    const prefs = this.store.getWorkflowPrefs();
    meta.defaultResolveAssignee = prefs.defaultResolveAssigneeBySource?.[source.id]?.value;
    meta.defaultResolveLabel = prefs.defaultResolveAssigneeBySource?.[source.id]?.label;
    meta.defaultAssignAssignee = prefs.defaultAssignAssigneeBySource?.[source.id]?.value;
    meta.defaultAssignLabel = prefs.defaultAssignAssigneeBySource?.[source.id]?.label;
    meta.roleAssignees = prefs.roleAssigneesBySource?.[source.id] || [];
    const task = taskId ? this.store.getTask(taskId) : undefined;
    const workDir = task?.workDir || task?.repoPath;
    if (workDir) {
      meta.gitPreflight = await checkRepoGitPreflight(workDir);
    }
    return meta;
  }

  async handoffIssue(req: IssueHandoffRequest): Promise<IssueHandoffResult> {
    const issue = this.store.getIssue(req.issueKey);
    if (!issue) return { ok: false, error: `未找到缺陷: ${req.issueKey}` };
    const source = this.store.getConfig().sources.find((s) => s.id === issue.sourceId);
    if (!source) return { ok: false, error: `未找到来源配置: ${issue.sourceId}` };

    const preferWebResolve = this.store.isPreferWebResolve(source.id);
    const result = await this.sourceManager.handoffIssue(source, issue, req, { preferWebResolve });
    if (result.ok) {
      this.recentSelfHandoffAt.set(issue.key, Date.now());
      if (result.usedWebFormFallback) {
        this.store.markPreferWebResolve(source.id);
      }
      if (req.assignedTo) {
        this.store.recordRecentHandoff(
          source.id,
          {
            value: req.assignedTo,
            label: req.assignedToLabel || req.assignedTo,
            account: req.assignedTo,
          },
          req.resolvedBuild,
          req.consumed,
        );
      }
      this.store.addLog('success', 'source', `缺陷 #${issue.externalId} ${req.action} 流转成功`);
      this.store.appendIssueEvent(issue.key, {
        kind: req.action === 'resolve' ? 'resolve' : 'assign',
        status: 'success',
        title:
          req.action === 'resolve'
            ? `已标记修复${req.assignedToLabel || req.assignedTo ? ` → ${req.assignedToLabel || req.assignedTo}` : ''}`
            : `已指派给 ${req.assignedToLabel || req.assignedTo || '-'}`,
        summary: req.comment?.trim() || result.message || '流转成功',
        taskId: req.taskId,
        actor: req.taskId ? 'Agent (MCP)' : '手动操作',
        meta: {
          assignedTo: req.assignedToLabel || req.assignedTo,
          resolution: req.resolution,
          resolvedBuild: req.resolvedBuild,
          consumed: req.consumed,
          via: result.usedWebFormFallback ? 'web-form' : req.taskId ? 'mcp' : 'manual',
        },
      });
      if (req.taskId) {
        const task = this.store.getTask(req.taskId);
        if (task) {
          task.messages.push({
            role: 'system',
            text: `✅ 已通过 Agent One MCP 完成 #${issue.externalId} 的「${req.action === 'resolve' ? '修复' : '指派'}」流转：${result.message || '成功'}`,
            createdAt: new Date().toISOString(),
          });
          task.updatedAt = new Date().toISOString();
          this.store.upsertTask(task);
        }
      }
      this.emitState();
    } else {
      this.store.appendIssueEvent(issue.key, {
        kind: req.action === 'resolve' ? 'resolve' : 'assign',
        status: 'error',
        title: `缺陷${req.action === 'resolve' ? '修复回写' : '指派'}失败`,
        summary: result.error || '流转失败',
        taskId: req.taskId,
        actor: req.taskId ? 'Agent (MCP)' : '手动操作',
        meta: {
          assignedTo: req.assignedToLabel || req.assignedTo,
          via: req.taskId ? 'mcp' : 'manual',
        },
      });
      this.emitState();
    }
    return result;
  }

  async dispatchIssue(params: {
    issueKey: string;
    ruleId?: string;
    agentId?: string;
    primaryServiceId?: string;
    repoPath?: string;
    extraRepoPaths?: string[];
    mode?: DispatchMode;
    autonomyLevel?: AutonomyLevel;
    baseBranch?: string;
    promptTemplateId?: string;
    extraPrompt?: string;
  }): Promise<{ ok: boolean; task?: DeliveryTask; error?: string }> {
    const issue = this.store.getIssue(params.issueKey);
    if (!issue) return { ok: false, error: `未找到缺陷: ${params.issueKey}` };
    this.store.unparkIssue(issue.key);

    const cfg = this.store.getConfig();
    const rule =
      (params.ruleId ? cfg.rules.find((r) => r.id === params.ruleId) : undefined) ||
      this.matchRuleForIssue(issue);

    const primaryServiceId = params.primaryServiceId || rule?.primaryServiceId || '';
    const primaryService = primaryServiceId
      ? cfg.services.find((s) => s.id === primaryServiceId)
      : undefined;
    const relatedServiceIds = rule?.relatedServiceIds || [];

    const repoPath =
      params.repoPath?.trim() ||
      primaryService?.build.repoPath?.trim() ||
      rule?.repoPath?.trim() ||
      cfg.dispatch.defaultRepoPath?.trim() ||
      '';
    if (!repoPath) {
      return { ok: false, error: '未指定代码仓库路径，也未命中绑定了服务资产的路由规则' };
    }

    const explicitAndRuleExtras = [
      ...(params.extraRepoPaths || []),
      ...(rule?.extraRepoPaths || []),
      ...relatedServiceIds
        .map((id) => cfg.services.find((s) => s.id === id)?.build.repoPath || '')
        .filter(Boolean),
    ]
      .map((p) => p.trim())
      .filter((p) => p && path.resolve(p).toLowerCase() !== path.resolve(repoPath).toLowerCase());

    const serviceRepos = cfg.services
      .filter((s) => s.enabled !== false && s.build.repoPath?.trim())
      .map((s) => s.build.repoPath.trim());

    const extraRepoPaths = Array.from(
      new Set(
        (explicitAndRuleExtras.length > 0
          ? explicitAndRuleExtras
          : [...serviceRepos, ...(cfg.dispatch.extraRepoPaths || [])]
        )
          .map((p) => p.trim())
          .filter((p) => p && path.resolve(p).toLowerCase() !== path.resolve(repoPath).toLowerCase()),
      ),
    );

    const agentId = params.agentId || rule?.agentId || cfg.defaultAgentId;
    const agent = cfg.agents.find((a) => a.id === agentId) || cfg.agents[0];
    if (!agent) return { ok: false, error: '未配置可用的 AI 执行器' };

    const mode: DispatchMode = params.mode || rule?.workMode || cfg.dispatch.defaultMode;
    const autonomyLevel: AutonomyLevel =
      params.autonomyLevel ||
      rule?.autonomyLevel ||
      (mode === 'analyze-only' ? 'analyze-only' : cfg.policy.defaultAutonomyLevel);
    const tpl = resolveEffectivePromptTemplate(cfg.dispatch, params.promptTemplateId || rule?.promptTemplateId);
    const baseBranch = params.baseBranch || rule?.baseBranch || cfg.dispatch.defaultWorktreeBase || 'HEAD';
    const branchName = mode === 'worktree-fix' ? `fix/issue-${issue.externalId}` : undefined;
    const nowIso = new Date().toISOString();

    const task: DeliveryTask = {
      id: `task-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      issueKey: issue.key,
      externalId: issue.externalId,
      sourceId: issue.sourceId,
      sourceName: issue.sourceName,
      sourceKind: issue.sourceKind,
      issueTitle: issue.title,
      issueUrl: issue.webUrl,
      agentId: agent.id,
      agentName: agent.name,
      agentKind: agent.kind,
      t3Provider: agent.t3Provider || undefined,
      model: resolveEffectiveAgentModel(agent) || undefined,
      reasoningEffort: agent.reasoningEffort,
      ruleId: rule?.id,
      ruleName: rule?.name,
      promptTemplateId: tpl.id,
      promptTemplateName: tpl.name,
      primaryServiceId: primaryService?.id,
      relatedServiceIds,
      repoPath,
      extraRepoPaths,
      mode,
      autonomyLevel,
      gatesOverride: rule?.gatesOverride,
      baseBranch,
      branchName,
      status: 'queued',
      phase: 'queued',
      createdAt: nowIso,
      updatedAt: nowIso,
      messages: [],
      deployments: [],
      deployRetries: 0,
    };

    this.applyPreDispatchMcpCheck(task, agent);
    this.store.upsertTask(task);
    this.store.appendIssueEvent(issue.key, {
      kind: 'dispatched',
      status: 'info',
      title: `派发给 ${agent.name}`,
      summary: primaryService
        ? `目标服务：${primaryService.displayName || primaryService.name}${rule ? ` · 规则「${rule.name}」` : ''}`
        : rule
          ? `命中规则「${rule.name}」`
          : `仓库：${repoPath}`,
      taskId: task.id,
      actor: agent.name,
      meta: {
        agentName: agent.name,
        mode: task.mode,
        autonomyLevel: task.autonomyLevel,
        branch: task.branchName,
        serviceName: primaryService?.displayName || primaryService?.name,
        via: params.ruleId ? 'auto' : 'manual',
      },
    });
    this.emitState();

    this.enqueueTask(task.id, async () => {
      await this.runTaskInitial(task, agent, tpl.content, params.extraPrompt || rule?.extraPrompt);
    });

    return { ok: true, task };
  }

  /**
   * Start a direct, freeform conversational Agent task (no pre-selected issue required).
   */
  async startChatTask(params: {
    prompt: string;
    agentId?: string;
    t3Provider?: string;
    model?: string;
    reasoningEffort?: AgentConfig['reasoningEffort'];
    mode?: DispatchMode;
    autonomyLevel?: AutonomyLevel;
    repoPath?: string;
    serviceId?: string;
    baseBranch?: string;
  }): Promise<{ ok: boolean; task?: DeliveryTask; error?: string }> {
    const cleanPrompt = (params.prompt || '').trim();
    if (!cleanPrompt) return { ok: false, error: '请输入要交给 Agent 的指令' };

    const cfg = this.store.getConfig();
    const baseAgent =
      cfg.agents.find((a) => a.id === params.agentId) ||
      cfg.agents.find((a) => a.id === cfg.defaultAgentId) ||
      cfg.agents[0];
    if (!baseAgent) return { ok: false, error: '未配置可用的 AI 执行器' };

    const effectiveAgent: AgentConfig = {
      ...baseAgent,
      ...(params.t3Provider !== undefined ? { t3Provider: params.t3Provider } : {}),
      ...(params.model?.trim() ? { model: params.model.trim() } : {}),
      ...(params.reasoningEffort !== undefined ? { reasoningEffort: params.reasoningEffort } : {}),
    };

    const primaryService = params.serviceId
      ? cfg.services.find((s) => s.id === params.serviceId)
      : undefined;
    const rawRepoPath =
      params.repoPath?.trim() ||
      primaryService?.build.repoPath?.trim() ||
      cfg.dispatch.defaultRepoPath?.trim() ||
      cfg.services.find((s) => s.enabled !== false && s.build.repoPath?.trim())?.build.repoPath?.trim() ||
      os.homedir();
    const repoPath = path.resolve(rawRepoPath);

    const activeServiceRepos = cfg.services
      .filter((s) => s.enabled !== false && s.build.repoPath?.trim())
      .map((s) => s.build.repoPath.trim());
    const extraRepoPaths = Array.from(
      new Set(
        (activeServiceRepos.length > 0
          ? activeServiceRepos
          : cfg.dispatch.extraRepoPaths || []
        )
          .map((p) => p.trim())
          .filter((p) => p && path.resolve(p).toLowerCase() !== repoPath.toLowerCase()),
      ),
    );

    const isGitDir = fs.existsSync(path.join(repoPath, '.git'));
    let mode: DispatchMode = params.mode || cfg.dispatch.defaultMode || 'worktree-fix';
    if (!isGitDir && mode === 'worktree-fix') {
      mode = 'current-branch-fix';
    }

    const autonomyLevel: AutonomyLevel =
      params.autonomyLevel ||
      (mode === 'analyze-only' ? 'analyze-only' : cfg.policy.defaultAutonomyLevel);
    const baseBranch = params.baseBranch?.trim() || cfg.dispatch.defaultWorktreeBase || 'HEAD';
    const shortId = crypto.randomBytes(2).toString('hex');
    const branchName = mode === 'worktree-fix' ? `agent-one/chat-${shortId}` : undefined;
    const headline = cleanPrompt.split(/\r?\n/)[0].trim().slice(0, 72) || 'Agent 对话';
    const nowIso = new Date().toISOString();

    const task: DeliveryTask = {
      id: `task-${Date.now().toString(36)}-${shortId}`,
      issueKey: `chat:${shortId}`,
      externalId: '对话',
      sourceId: 'agent-chat',
      sourceName: 'Agent 对话',
      sourceKind: 'custom-rest',
      issueTitle: headline,
      issueUrl: '',
      agentId: effectiveAgent.id,
      agentName: effectiveAgent.name,
      agentKind: effectiveAgent.kind,
      t3Provider: effectiveAgent.t3Provider || undefined,
      model: resolveEffectiveAgentModel(effectiveAgent) || undefined,
      reasoningEffort: effectiveAgent.reasoningEffort,
      primaryServiceId: primaryService?.id,
      repoPath,
      extraRepoPaths,
      mode,
      autonomyLevel,
      baseBranch,
      branchName,
      status: 'queued',
      phase: 'queued',
      createdAt: nowIso,
      updatedAt: nowIso,
      messages: [],
      deployments: [],
      deployRetries: 0,
    };

    this.applyPreDispatchMcpCheck(task, effectiveAgent);
    this.captureMemoryFromUserInput(cleanPrompt, 'user_message', task.id);
    this.store.upsertTask(task);
    this.emitState();

    this.enqueueTask(task.id, async () => {
      await this.runChatTaskInitial(task, effectiveAgent, cleanPrompt);
    });

    return { ok: true, task };
  }

  /**
   * Auto-discover Maven / Frontend / Node services inside a local folder and register them.
   */
  scanWorkspace(rootDir: string): WorkspaceScanSummary {
    const cleanRoot = (rootDir || '').trim();
    if (!cleanRoot) {
      return {
        ok: false,
        rootDir: '',
        discoveredCount: 0,
        addedCount: 0,
        skippedCount: 0,
        serviceNames: [],
        warnings: [],
        error: '请选择本地项目目录',
      };
    }

    try {
      const candidates = discoverWorkspaceServices(cleanRoot);
      const cfg = this.store.getConfig();
      const existing = [...cfg.services];
      const serverBoundServices = existing.filter((s) => Boolean(s.deploy?.serverId));
      const scopedToServer = serverBoundServices.length > 0;

      let addedCount = 0;
      let skippedCount = 0;
      let matchedCount = 0;
      let unmatchedCount = 0;
      const serviceNames: string[] = [];
      const matchedRepos = new Set<string>();
      const warnings: string[] = [];

      if (scopedToServer) {
        // Strict server-scoped mode: only match/bind existing server-registered services
        const matchedIds = new Set<string>();
        for (const cand of candidates) {
          const matched = matchCandidateToServerService(cand, serverBoundServices);
          if (!matched) {
            unmatchedCount += 1;
            continue;
          }
          if (matchedIds.has(matched.id)) {
            skippedCount += 1;
            continue;
          }
          matchedIds.add(matched.id);
          matchedCount += 1;
          matchedRepos.add(cand.repoPath);
          serviceNames.push(matched.name);

          const needsRepo = !matched.build.repoPath?.trim();
          const needsSub = Boolean(!matched.build.subModule?.trim() && cand.subModule);
          if (needsRepo || needsSub) {
            matched.build = {
              ...matched.build,
              repoPath: needsRepo ? cand.repoPath : matched.build.repoPath,
              subModule: needsSub ? cand.subModule : matched.build.subModule,
            };
            addedCount += 1;
          } else {
            skippedCount += 1;
          }
        }
        if (unmatchedCount > 0) {
          warnings.push(
            `已按服务器项目限定（${serverBoundServices.length} 个已绑定服务），忽略了 ${unmatchedCount} 个未在服务器登记的本地模块。`,
          );
        }
        if (candidates.length === 0) {
          warnings.push('该目录（深度 2 层内）未检测到 pom.xml 或 package.json。');
        }
      } else {
        // No server configured yet: discover non-library services only
        const existingKeys = new Set(
          existing.map(
            (s) =>
              `${path.resolve(s.build.repoPath || '').toLowerCase()}::${(s.build.subModule || '').toLowerCase()}::${s.stack}`,
          ),
        );
        const usedIds = new Set(existing.map((s) => s.id));

        for (const cand of candidates) {
          if (cand.libraryOnly) {
            unmatchedCount += 1;
            continue;
          }
          serviceNames.push(cand.name);
          matchedRepos.add(cand.repoPath);
          const key = `${path.resolve(cand.repoPath).toLowerCase()}::${(cand.subModule || '').toLowerCase()}::${cand.stack}`;
          if (existingKeys.has(key)) {
            skippedCount += 1;
            continue;
          }
          const asset = candidateToServiceAsset(cand);
          let uniqueId = asset.id;
          let suffix = 2;
          while (usedIds.has(uniqueId)) {
            uniqueId = `${asset.id}-${suffix++}`;
          }
          asset.id = uniqueId;
          usedIds.add(uniqueId);
          existingKeys.add(key);
          existing.push(asset);
          addedCount += 1;
        }
        if (unmatchedCount > 0) {
          warnings.push(`已自动跳过 ${unmatchedCount} 个纯公共库 / 非服务模块。`);
        }
        if (candidates.length === 0) {
          warnings.push('该目录（深度 2 层内）未检测到 pom.xml 或 package.json，已将其记为默认工作目录。');
        }
      }

      const nextDefaultRepo = cfg.dispatch.defaultRepoPath?.trim()
        ? cfg.dispatch.defaultRepoPath
        : Array.from(matchedRepos)[0] || path.resolve(cleanRoot);
      const retainedBasePaths = scopedToServer
        ? [
            ...existing
              .filter((s) => Boolean(s.deploy?.serverId))
              .map((s) => s.build.repoPath || ''),
            ...cfg.rules.flatMap((r) => [r.repoPath || '', ...(r.extraRepoPaths || [])]),
            ...Array.from(matchedRepos),
          ]
        : [...(cfg.dispatch.extraRepoPaths || []), ...Array.from(matchedRepos)];
      const nextExtraRepos = Array.from(
        new Set(
          retainedBasePaths
            .map((p) => p.trim())
            .filter(
              (p) =>
                p &&
                path.resolve(p).toLowerCase() !== path.resolve(nextDefaultRepo).toLowerCase(),
            ),
        ),
      );

      this.store.saveConfig({
        ...cfg,
        services: existing,
        dispatch: {
          ...cfg.dispatch,
          defaultRepoPath: nextDefaultRepo,
          extraRepoPaths: nextExtraRepos,
        },
      });
      this.store.addLog(
        'success',
        'system',
        scopedToServer
          ? `自动扫描目录 ${cleanRoot}（按服务器项目限定）：匹配 ${matchedCount} 个（新绑定 ${addedCount}，已绑定 ${skippedCount}，忽略 ${unmatchedCount} 个未登记模块）`
          : `自动扫描目录 ${cleanRoot}：发现 ${candidates.length} 个项目服务（新增 ${addedCount}，已存在 ${skippedCount}，跳过公共库 ${unmatchedCount}）`,
      );
      this.emitState();

      return {
        ok: true,
        rootDir: path.resolve(cleanRoot),
        discoveredCount: candidates.length,
        addedCount,
        skippedCount,
        scopedToServer,
        matchedCount,
        unmatchedCount,
        serviceNames,
        warnings,
      };
    } catch (err) {
      return {
        ok: false,
        rootDir: cleanRoot,
        discoveredCount: 0,
        addedCount: 0,
        skippedCount: 0,
        serviceNames: [],
        warnings: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private enqueueTask(taskId: string, job: () => Promise<void>): void {
    this.pendingStopTaskIds.delete(taskId);
    this.dispatchQueue.enqueue(taskId, job);
  }

  private buildAgentMcpEnv(task: DeliveryTask): Record<string, string> {
    const env: Record<string, string> = {
      AGENTI_TASK_ID: task.id,
      AGENTI_ISSUE_KEY: task.issueKey,
    };
    const runtimeFile = this.mcpServer.getRuntimeFilePath();
    if (runtimeFile) env.AGENTI_MCP_RUNTIME_FILE = runtimeFile;
    return env;
  }

  private async runTaskInitial(
    task: DeliveryTask,
    agent: NonNullable<ReturnType<AppStore['getConfig']>['agents'][number]>,
    templateContent: string,
    extraPrompt?: string,
  ): Promise<void> {
    if (this.pendingStopTaskIds.has(task.id)) return;
    const ctrl = new AbortController();
    this.abortControllers.set(task.id, ctrl);
    const startMs = Date.now();
    this.lastActivityAtByTask.set(task.id, startMs);
    task.status = 'running';
    task.phase = 'investigating';
    task.error = undefined;
    task.runStartedAt = new Date(startMs).toISOString();
    task.updatedAt = task.runStartedAt;
    this.store.upsertTask(task);
    this.emitState();

    try {
      if (!task.baselineDirtyFiles) {
        task.baselineDirtyFiles = await captureRepoDirtyBaseline(task.repoPath);
      }
      if (!task.resolvedBaseBranch) {
        const rawBase = (task.baseBranch || '').trim().replace(/^origin\//, '');
        task.resolvedBaseBranch =
          rawBase && rawBase !== 'HEAD'
            ? rawBase
            : await resolveActualBranchName(task.repoPath);
      }
      if (ctrl.signal.aborted || this.pendingStopTaskIds.has(task.id)) {
        throw new Error('TASK_ABORTED');
      }
      const detail = await this.getIssueDetail(task.issueKey);
      if (ctrl.signal.aborted || this.pendingStopTaskIds.has(task.id)) {
        throw new Error('TASK_ABORTED');
      }
      const cfg = this.store.getConfig();
      const prefs = this.store.getWorkflowPrefs();
      const gates = resolveEffectiveGates(cfg.policy.gates, task.gatesOverride);

      const relatedIds = new Set(
        [task.primaryServiceId, ...(task.relatedServiceIds || [])].filter(Boolean) as string[],
      );
      const services = cfg.services.filter((s) => s.enabled !== false && (relatedIds.size === 0 || relatedIds.has(s.id)));
      const explicitEnvIds = services.flatMap((s) => s.envProfileIds || []);
      const envProfiles = matchProjectEnvironments(
        cfg.environments,
        task.repoPath,
        task.extraRepoPaths,
        explicitEnvIds,
      );
      const similarCases = searchSimilarHistoricalCases({
        query: `${detail.title} ${detail.moduleTitle || ''} ${detail.descriptionText.slice(0, 400)}`,
        tasks: this.store.getTasks(),
        issueEvents: this.store.getIssueEvents(),
        services: cfg.services,
        excludeIssueKey: task.issueKey,
        limit: 2,
        minScore: 1.8,
      });

      const prompt = buildDeliveryPrompt({
        taskId: task.id,
        issue: detail,
        mode: task.mode,
        autonomyLevel: task.autonomyLevel,
        gates,
        templateContent,
        services,
        repoPath: task.repoPath,
        extraDirs: task.extraRepoPaths,
        envProfiles,
        exposeRawDbCredentials: Boolean(cfg.autonomy?.exposeRawDbCredentialsInPrompt),
        handoffDefaults: {
          resolve: prefs.defaultResolveAssigneeBySource?.[task.sourceId],
          assign: prefs.defaultAssignAssigneeBySource?.[task.sourceId],
          roleAssignees: prefs.roleAssigneesBySource?.[task.sourceId] || [],
        },
        agentMemory: cfg.agentMemory,
        memoryEntries: cfg.memoryEntries,
        similarCases,
        extraPrompt,
      });

      task.messages.push({
        role: 'user',
        text: prompt,
        createdAt: new Date().toISOString(),
      });
      this.store.upsertTask(task);
      this.emitState();

      const res = await runAgentStart({
        agent,
        repoPath: task.repoPath,
        extraDirs: task.extraRepoPaths,
        mode: task.mode,
        baseBranch: task.baseBranch,
        branchName: task.branchName,
        issue: detail,
        prompt,
        extraEnv: this.buildAgentMcpEnv(task),
        mcpBridgeScriptPath: this.bridgeScriptPath,
        signal: ctrl.signal,
        onProgress: (rawSnippet, streamingText, streamingSteps) => {
          if (ctrl.signal.aborted || this.pendingStopTaskIds.has(task.id)) return;
          this.lastActivityAtByTask.set(task.id, Date.now());
          task.rawLog = rawSnippet;
          if (streamingText !== undefined) task.streamingText = streamingText;
          if (streamingSteps !== undefined) task.streamingSteps = streamingSteps;
          this.emitStateThrottled();
        },
      });
      if (ctrl.signal.aborted || this.pendingStopTaskIds.has(task.id)) {
        throw new Error('TASK_ABORTED');
      }

      const durationMs = Date.now() - startMs;
      const isAsyncRunning = agent.kind === 't3' && res.status === 'running';
      task.sessionId = res.sessionId || task.sessionId;
      task.workDir = res.workDir;
      // If a brand-new isolated worktree was created, its dirty baseline is empty
      if (
        res.workDir &&
        path.resolve(res.workDir).toLowerCase() !== path.resolve(task.repoPath).toLowerCase()
      ) {
        task.baselineDirtyFiles = {};
      }
      if (!isAsyncRunning) {
        task.lastDurationMs = durationMs;
        task.totalDurationMs = (task.totalDurationMs || 0) + durationMs;
      }
      task.streamingText = undefined;
      task.streamingSteps = undefined;
      task.rawLog = res.rawLog;
      task.summary = res.summary;
      if (res.assistantText) {
        task.messages.push({
          role: 'assistant',
          text: res.assistantText,
          createdAt: new Date().toISOString(),
          steps: res.steps,
          meta: {
            agentName: agent.name,
            agentKind: agent.kind,
            model: task.model,
            reasoningEffort: task.reasoningEffort,
            mode: task.mode,
            durationMs: isAsyncRunning ? undefined : durationMs,
          },
        });
      }

      // Preserve waiting_approval phase if MCP PolicyGate parked this task during the turn
      this.syncPendingApprovalOptionsForTask(task);
      const hasPendingApproval = this.policyGate
        .listApprovals()
        .some((a) => a.taskId === task.id && a.status === 'pending');

      if (hasPendingApproval) {
        task.status = 'waiting_approval';
        task.phase = 'waiting_approval';
        this.dispatchQueue.releaseExternal(task.id);
      } else {
        task.status = res.status;
        task.phase = res.status === 'completed' ? 'completed' : 'investigating';
      }
      task.updatedAt = new Date().toISOString();
      this.store.upsertTask(task);
      if (agent.kind === 't3' && task.status === 'running' && task.sessionId) {
        this.startT3Watcher(task.id);
      }
      if (task.status === 'completed') {
        this.recordTaskFinishedEvent(task);
        this.cb.onTaskFinished?.(task);
      }
    } catch (err) {
      const stoppedByUser = this.pendingStopTaskIds.has(task.id);
      if (isAbortError(err) || stoppedByUser) {
        task.status = 'stopped';
        task.phase = 'stopped';
      } else {
        task.status = 'failed';
        task.phase = 'failed';
        task.error = err instanceof Error ? err.message : String(err);
      }
      task.streamingText = undefined;
      task.streamingSteps = undefined;
      task.updatedAt = new Date().toISOString();
      this.store.upsertTask(task);
      if (!stoppedByUser && (task.status === 'failed' || task.status === 'stopped')) {
        this.recordTaskFinishedEvent(task);
      }
      if (task.status === 'failed') {
        this.cb.onTaskFinished?.(task);
      }
    } finally {
      this.abortControllers.delete(task.id);
      this.pendingStopTaskIds.delete(task.id);
      this.emitState();
    }
  }

  private recordTaskFinishedEvent(task: DeliveryTask): void {
    if (!task.issueKey || task.issueKey.startsWith('chat:')) return;
    const isOk = task.status === 'completed';
    const isStopped = task.status === 'stopped';
    this.store.appendIssueEvent(task.issueKey, {
      kind: 'task_finished',
      status: isOk ? 'success' : isStopped ? 'warn' : 'error',
      title: isOk ? `${task.agentName} 执行完成` : isStopped ? `${task.agentName} 已停止` : `${task.agentName} 执行失败`,
      summary: (task.error || task.summary || '').slice(0, 240) || undefined,
      taskId: task.id,
      actor: task.agentName,
    });
  }

  private async runChatTaskInitial(
    task: DeliveryTask,
    agent: AgentConfig,
    userPrompt: string,
  ): Promise<void> {
    if (this.pendingStopTaskIds.has(task.id)) return;
    const ctrl = new AbortController();
    this.abortControllers.set(task.id, ctrl);
    const startMs = Date.now();
    task.status = 'running';
    task.phase = 'investigating';
    task.error = undefined;
    task.runStartedAt = new Date(startMs).toISOString();
    task.updatedAt = task.runStartedAt;
    this.lastActivityAtByTask.set(task.id, startMs);
    task.messages.push({
      role: 'user',
      text: userPrompt,
      createdAt: task.runStartedAt,
    });
    this.store.upsertTask(task);
    this.emitState();

    try {
      if (!task.baselineDirtyFiles) {
        task.baselineDirtyFiles = await captureRepoDirtyBaseline(task.repoPath);
      }
      if (ctrl.signal.aborted || this.pendingStopTaskIds.has(task.id)) {
        throw new Error('TASK_ABORTED');
      }
      const cfg = this.store.getConfig();
      const gates = resolveEffectiveGates(cfg.policy.gates, task.gatesOverride);
      const services = cfg.services.filter((s) => s.enabled !== false);
      const openIssues = this.store
        .getIssuesList()
        .filter((i) => isIssueOpen(i) && !this.store.isIssueParked(i.key));
      const explicitEnvIds = services.flatMap((s) => s.envProfileIds || []);
      const envProfiles = matchProjectEnvironments(
        cfg.environments,
        task.repoPath,
        task.extraRepoPaths,
        explicitEnvIds,
      );

      const fullPrompt = buildFreeformAgentPrompt({
        taskId: task.id,
        userPrompt,
        mode: task.mode,
        autonomyLevel: task.autonomyLevel,
        gates,
        services,
        openIssues,
        repoPath: task.repoPath,
        extraDirs: task.extraRepoPaths,
        envProfiles,
        exposeRawDbCredentials: Boolean(cfg.autonomy?.exposeRawDbCredentialsInPrompt),
        agentMemory: cfg.agentMemory,
        memoryEntries: cfg.memoryEntries,
      });

      const syntheticIssue: IssueDetail = {
        key: task.issueKey,
        externalId: task.externalId,
        sourceId: task.sourceId,
        sourceName: task.sourceName,
        sourceKind: task.sourceKind,
        projectName: path.basename(task.repoPath) || 'Workspace',
        title: task.issueTitle,
        status: 'active',
        priority: 'normal',
        assignee: '',
        openedDate: task.createdAt,
        webUrl: '',
        descriptionText: userPrompt,
        attachments: [],
      };

      const res = await runAgentStart({
        agent,
        repoPath: task.repoPath,
        extraDirs: task.extraRepoPaths,
        mode: task.mode,
        baseBranch: task.baseBranch,
        branchName: task.branchName,
        issue: syntheticIssue,
        prompt: fullPrompt,
        extraEnv: this.buildAgentMcpEnv(task),
        mcpBridgeScriptPath: this.bridgeScriptPath,
        signal: ctrl.signal,
        onProgress: (rawSnippet, streamingText, streamingSteps) => {
          if (ctrl.signal.aborted || this.pendingStopTaskIds.has(task.id)) return;
          this.lastActivityAtByTask.set(task.id, Date.now());
          task.rawLog = rawSnippet;
          if (streamingText !== undefined) task.streamingText = streamingText;
          if (streamingSteps !== undefined) task.streamingSteps = streamingSteps;
          this.emitStateThrottled();
        },
      });
      if (ctrl.signal.aborted || this.pendingStopTaskIds.has(task.id)) {
        throw new Error('TASK_ABORTED');
      }

      const durationMs = Date.now() - startMs;
      const isAsyncRunning = agent.kind === 't3' && res.status === 'running';
      task.sessionId = res.sessionId || task.sessionId;
      task.workDir = res.workDir;
      // If a brand-new isolated worktree was created, its dirty baseline is empty
      if (
        res.workDir &&
        path.resolve(res.workDir).toLowerCase() !== path.resolve(task.repoPath).toLowerCase()
      ) {
        task.baselineDirtyFiles = {};
      }
      if (!isAsyncRunning) {
        task.lastDurationMs = durationMs;
        task.totalDurationMs = (task.totalDurationMs || 0) + durationMs;
      }
      task.streamingText = undefined;
      task.streamingSteps = undefined;
      task.rawLog = res.rawLog;
      task.summary = res.summary;
      if (res.assistantText) {
        task.messages.push({
          role: 'assistant',
          text: res.assistantText,
          createdAt: new Date().toISOString(),
          steps: res.steps,
          meta: {
            agentName: agent.name,
            agentKind: agent.kind,
            model: task.model,
            reasoningEffort: task.reasoningEffort,
            mode: task.mode,
            durationMs: isAsyncRunning ? undefined : durationMs,
          },
        });
      }

      this.syncPendingApprovalOptionsForTask(task);
      const hasPendingApproval = this.policyGate
        .listApprovals()
        .some((a) => a.taskId === task.id && a.status === 'pending');

      if (hasPendingApproval) {
        task.status = 'waiting_approval';
        task.phase = 'waiting_approval';
        this.dispatchQueue.releaseExternal(task.id);
      } else {
        task.status = res.status;
        task.phase = res.status === 'completed' ? 'completed' : 'investigating';
      }
      task.updatedAt = new Date().toISOString();
      this.store.upsertTask(task);
      if (agent.kind === 't3' && task.status === 'running' && task.sessionId) {
        this.startT3Watcher(task.id);
      }
      if (task.status === 'completed') {
        this.cb.onTaskFinished?.(task);
      }
    } catch (err) {
      if (isAbortError(err) || this.pendingStopTaskIds.has(task.id)) {
        task.status = 'stopped';
        task.phase = 'stopped';
      } else {
        task.status = 'failed';
        task.phase = 'failed';
        task.error = err instanceof Error ? err.message : String(err);
      }
      task.streamingText = undefined;
      task.streamingSteps = undefined;
      task.updatedAt = new Date().toISOString();
      this.store.upsertTask(task);
      if (task.status === 'failed') {
        this.cb.onTaskFinished?.(task);
      }
    } finally {
      this.abortControllers.delete(task.id);
      this.pendingStopTaskIds.delete(task.id);
      this.emitState();
    }
  }

  // ---- Interactive Task Controls (Follow-up / Model Switch / Refresh / Stop / Open) ----
  async testSource(source: IssueSourceConfig): Promise<{ ok: boolean; message: string; count?: number }> {
    return this.sourceManager.testSource(source);
  }

  async getSourceUsers(
    sourceId: string,
    force = false,
  ): Promise<{ ok: boolean; users: IssueUserOption[]; warning?: string; error?: string }> {
    const source = this.store.getConfig().sources.find((s) => s.id === sourceId);
    if (!source) return { ok: false, users: [], error: `未找到缺陷来源: ${sourceId}` };
    try {
      const res = await this.sourceManager.fetchSourceUsers(source, { force });
      return { ok: true, users: res.users, warning: res.warning };
    } catch (err) {
      return { ok: false, users: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  private markT3SendPending(taskId: string): void {
    this.t3SendGraceByTask.set(taskId, {
      untilMs: Date.now() + 6_000,
      prevRunId: this.t3LastRunIdByTask.get(taskId),
    });
  }

  async refreshTask(taskId: string): Promise<{ ok: boolean; task?: DeliveryTask; error?: string }> {
    const inFlight = this.t3RefreshInFlight.get(taskId);
    if (inFlight) return inFlight;

    const promise = this.performRefreshTask(taskId).finally(() => {
      this.t3RefreshInFlight.delete(taskId);
    });
    this.t3RefreshInFlight.set(taskId, promise);
    return promise;
  }

  private async performRefreshTask(
    taskId: string,
  ): Promise<{ ok: boolean; task?: DeliveryTask; error?: string }> {
    const task = this.store.getTask(taskId);
    if (!task) return { ok: false, error: `未找到任务线程: ${taskId}` };
    const agent = this.store.getConfig().agents.find((a) => a.id === task.agentId);
    if (!agent || agent.kind !== 't3' || !task.sessionId) {
      return { ok: true, task };
    }
    try {
      const prevRunId = this.t3LastRunIdByTask.get(taskId);
      const state = await refreshT3TaskState(agent, task.sessionId);
      const grace = this.t3SendGraceByTask.get(taskId);
      const ignoringStaleIdle =
        grace &&
        shouldIgnoreStaleT3Idle({
          state,
          nowMs: Date.now(),
          graceUntilMs: grace.untilMs,
          prevRunId: grace.prevRunId,
        });
      const runIdChanged = Boolean(state.latestRunId && state.latestRunId !== prevRunId);
      if (state.latestRunId) {
        this.t3LastRunIdByTask.set(taskId, state.latestRunId);
      }
      if (!ignoringStaleIdle && grace && (state.activeRunId || state.latestRunId !== grace.prevRunId || Date.now() >= grace.untilMs)) {
        this.t3SendGraceByTask.delete(taskId);
      }

      let changed = false;
      let hadSummaryChange = false;
      const effectiveSummary =
        state.pendingRequestCount && state.pendingRequestCount > 0 && state.status === 'running'
          ? `等待 T3 Code 交互确认 (${state.pendingRequestCount}) · ${state.summary}`
          : state.summary;
      if (effectiveSummary && task.summary !== effectiveSummary) {
        task.summary = effectiveSummary;
        changed = true;
        hadSummaryChange = true;
      }
      if (state.providerInstanceId && state.providerInstanceId !== task.t3Provider) {
        task.t3Provider = state.providerInstanceId;
        changed = true;
      }
      if (state.model && state.model !== task.model) {
        task.model = state.model;
        changed = true;
      }
      if (state.workDir && state.workDir !== task.workDir) {
        task.workDir = state.workDir;
        if (path.resolve(state.workDir).toLowerCase() !== path.resolve(task.repoPath).toLowerCase()) {
          task.baselineDirtyFiles = {};
        }
        changed = true;
      }
      let hadMessageDelta = false;
      if (state.messages.length > 0) {
        const merged = mergeSyncedT3Messages(task.messages, state.messages);
        if (merged.changed) {
          task.messages = merged.messages;
          changed = true;
          hadMessageDelta = true;
        }
      }

      if (
        state.status === 'running' &&
        (hadMessageDelta || hadSummaryChange || runIdChanged || !this.lastActivityAtByTask.has(task.id))
      ) {
        this.lastActivityAtByTask.set(task.id, Date.now());
      }

      const prevStatus = task.status;
      this.syncPendingApprovalOptionsForTask(task);
      const hasPendingApproval = this.policyGate
        .listApprovals()
        .some((a) => a.taskId === task.id && a.status === 'pending');

      if (hasPendingApproval) {
        if (task.status !== 'waiting_approval' || task.phase !== 'waiting_approval') {
          task.status = 'waiting_approval';
          task.phase = 'waiting_approval';
          changed = true;
        }
        this.lastActivityAtByTask.delete(task.id);
        this.dispatchQueue.releaseExternal(task.id);
      } else if (ignoringStaleIdle) {
        if (task.status !== 'running') {
          task.status = 'running';
          task.phase = 'investigating';
          changed = true;
        }
        if (task.error) {
          task.error = undefined;
          changed = true;
        }
      } else if (task.status === 'stopped' && state.status === 'completed') {
        const lastApproval = this.policyGate
          .listApprovals()
          .filter((a) => a.taskId === task.id)
          .sort((a, b) => (b.decidedAt || b.createdAt).localeCompare(a.decidedAt || a.createdAt))[0];
        const stoppedOnlyByDismiss =
          lastApproval?.status === 'expired' &&
          Boolean(lastApproval.userNote?.includes('用户已忽略'));
        if (stoppedOnlyByDismiss) {
          task.status = 'completed';
          task.phase = 'completed';
          task.error = undefined;
          changed = true;
        }
        // Keep user-initiated 'stopped' label unless T3 actually starts running again
        this.lastActivityAtByTask.delete(task.id);
        this.stopT3Watcher(task.id);
      } else {
        const nextPhase =
          state.status === 'completed'
            ? 'completed'
            : state.status === 'stopped'
              ? 'stopped'
              : state.status === 'failed'
                ? 'failed'
                : 'investigating';
        if (task.status !== state.status || task.phase !== nextPhase) {
          task.status = state.status;
          task.phase = nextPhase;
          changed = true;
        }
        if ((state.status === 'completed' || state.status === 'running') && task.error) {
          task.error = undefined;
          changed = true;
        }
        if (state.status === 'running') {
          this.startT3Watcher(task.id);
        } else {
          this.lastActivityAtByTask.delete(task.id);
          this.stopT3Watcher(task.id);
        }
      }

      if (changed) {
        task.updatedAt = new Date().toISOString();
        this.store.upsertTask(task);
        this.emitState();
      }
      if (
        hadMessageDelta ||
        (prevStatus === 'running' &&
          (task.status === 'completed' || task.status === 'failed' || task.status === 'stopped'))
      ) {
        const activeMs = computeActiveMessagesDurationMs(task.messages);
        const lastTurnMs = computeLatestTurnDurationMs(task.messages);
        if (activeMs > 0 && task.totalDurationMs !== activeMs) {
          task.totalDurationMs = activeMs;
          changed = true;
        }
        if (lastTurnMs > 0 && task.lastDurationMs !== lastTurnMs) {
          task.lastDurationMs = lastTurnMs;
          changed = true;
        } else if (prevStatus === 'running' && activeMs <= 0 && task.runStartedAt) {
          const runStart = Date.parse(task.runStartedAt);
          if (Number.isFinite(runStart)) {
            const wallMs = Math.max(0, Date.now() - runStart);
            task.lastDurationMs = wallMs;
            task.totalDurationMs = (task.totalDurationMs || 0) + wallMs;
            changed = true;
          }
        }
      }
      if (
        prevStatus === 'running' &&
        (task.status === 'completed' || task.status === 'failed' || task.status === 'stopped')
      ) {
        this.recordTaskFinishedEvent(task);
        if (task.status !== 'stopped') this.cb.onTaskFinished?.(task);
      }
      return { ok: true, task };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async stopTask(
    taskId: string,
    opts?: { silentInterruptWarning?: boolean },
  ): Promise<{ ok: boolean; error?: string; warning?: string }> {
    this.pendingStopTaskIds.add(taskId);
    const hadAbortController = this.abortControllers.has(taskId);
    this.dispatchQueue.cancel(taskId);
    this.stopT3Watcher(taskId);
    const ctrl = this.abortControllers.get(taskId);
    if (ctrl) ctrl.abort();

    const task = this.store.getTask(taskId);
    let warning: string | undefined;
    if (task && task.agentKind === 't3' && task.sessionId && (task.status === 'running' || task.status === 'waiting_approval')) {
      const agent = this.store.getConfig().agents.find((a) => a.id === task.agentId);
      if (agent) {
        const intr = await interruptT3Thread(agent, task.sessionId, '用户在 Agent One 点击停止任务');
        if (intr.ok) {
          this.store.addLog('info', 'agent', `已向 T3 Code 发送中断信号，停止线程 ${task.sessionId}`);
        } else {
          warning = `本地已停止跟踪，但未能中断 T3 Code 后台线程：${intr.error || '未知原因'}`;
          this.store.addLog('warn', 'agent', `${warning} (task=${taskId}, thread=${task.sessionId})`);
          if (!opts?.silentInterruptWarning) {
            task.messages.push({
              role: 'system',
              text: `⚠️ ${warning}`,
              createdAt: new Date().toISOString(),
            });
          }
        }
      }
    }

    if (task && (task.status === 'running' || task.status === 'queued')) {
      task.status = 'stopped';
      task.phase = 'stopped';
      task.streamingText = undefined;
      task.streamingSteps = undefined;
      task.updatedAt = new Date().toISOString();
      this.store.upsertTask(task);
      this.recordTaskFinishedEvent(task);
      this.emitState();
    }
    if (!hadAbortController) {
      this.pendingStopTaskIds.delete(taskId);
    }
    this.dispatchQueue.drain();
    return { ok: true, warning };
  }

  deleteTask(taskId: string): void {
    this.pendingStopTaskIds.add(taskId);
    const task = this.store.getTask(taskId);
    this.dispatchQueue.cancel(taskId);
    this.stopT3Watcher(taskId);
    this.abortControllers.get(taskId)?.abort();
    if (task && task.agentKind === 't3' && task.sessionId && task.status === 'running') {
      const agent = this.store.getConfig().agents.find((a) => a.id === task.agentId);
      if (agent) {
        void interruptT3Thread(agent, task.sessionId, '用户在 Agent One 删除了该运行中任务');
      }
    }
    this.store.deleteTask(taskId);
    this.dispatchQueue.drain();
    this.emitState();
  }

  clearTasks(): void {
    this.store.clearTasks();
    this.emitState();
  }

  async openInAgent(taskId: string): Promise<{ ok: boolean; error?: string }> {
    const task = this.store.getTask(taskId);
    if (!task) return { ok: false, error: `未找到任务线程: ${taskId}` };
    const agent = this.store.getConfig().agents.find((a) => a.id === task.agentId);
    if (!agent) return { ok: false, error: '未找到执行器配置' };
    try {
      await openAgentApp(agent, task.workDir || task.repoPath);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async continueTaskWithAgent(params: {
    taskId: string;
    agentId: string;
    t3Provider?: string;
    mode?: DispatchMode;
    model?: string;
    reasoningEffort?: AgentConfig['reasoningEffort'];
    message?: string;
    startFresh?: boolean;
  }): Promise<{ ok: boolean; task?: DeliveryTask; error?: string }> {
    const task = this.store.getTask(params.taskId);
    if (!task) return { ok: false, error: `未找到任务线程: ${params.taskId}` };
    const cfg = this.store.getConfig();
    const baseAgent = cfg.agents.find((a) => a.id === params.agentId);
    if (!baseAgent) return { ok: false, error: `未找到执行器: ${params.agentId}` };

    const effectiveAgent: AgentConfig = {
      ...baseAgent,
      ...(params.t3Provider !== undefined ? { t3Provider: params.t3Provider } : task.t3Provider ? { t3Provider: task.t3Provider } : {}),
      ...(params.model !== undefined ? { model: params.model } : {}),
      ...(params.reasoningEffort !== undefined ? { reasoningEffort: params.reasoningEffort } : {}),
    };
    const nextMode = params.mode || task.mode;
    const switchedAgent = task.agentId !== baseAgent.id;
    const mustStartFresh = Boolean(params.startFresh || switchedAgent || !task.sessionId);
    const userText = (params.message || '').trim() || '请结合当前上下文继续推进修复、验证与闭环处理。';

    task.agentId = baseAgent.id;
    task.agentName = baseAgent.name;
    task.agentKind = baseAgent.kind;
    task.t3Provider = effectiveAgent.t3Provider || undefined;
    task.mode = nextMode;
    task.model = resolveEffectiveAgentModel(effectiveAgent) || undefined;
    task.reasoningEffort = effectiveAgent.reasoningEffort;
    task.error = undefined;
    task.messages.push({ role: 'user', text: userText, createdAt: new Date().toISOString() });
    if (params.message?.trim()) {
      this.captureMemoryFromUserInput(params.message, 'user_message', task.id);
    }
    task.status = 'queued';
    task.phase = 'queued';
    task.updatedAt = new Date().toISOString();
    if (mustStartFresh) {
      task.sessionId = undefined;
    }
    this.store.upsertTask(task);
    this.emitState();

    this.enqueueTask(task.id, async () => {
      if (this.pendingStopTaskIds.has(task.id)) return;
      const ctrl = new AbortController();
      this.abortControllers.set(task.id, ctrl);
      const startMs = Date.now();
      task.status = 'running';
      task.phase = 'investigating';
      task.error = undefined;
      task.runStartedAt = new Date(startMs).toISOString();
      task.updatedAt = task.runStartedAt;
      this.lastActivityAtByTask.set(task.id, startMs);
      this.store.upsertTask(task);
      this.emitState();
      try {
        let out: {
          sessionId?: string;
          workDir?: string;
          status: 'running' | 'completed';
          assistantText?: string;
          rawLog?: string;
          steps?: DeliveryTask['streamingSteps'];
        };

        if (mustStartFresh) {
          const fallbackIssue: IssueDetail = {
            ...(this.store.getIssue(task.issueKey) || {
              key: task.issueKey,
              externalId: task.externalId,
              sourceId: task.sourceId,
              sourceName: task.sourceName,
              sourceKind: task.sourceKind,
              projectName: path.basename(task.repoPath) || 'Workspace',
              title: task.issueTitle,
              status: 'active',
              priority: 'normal',
              assignee: '',
              openedDate: task.createdAt,
              webUrl: task.issueUrl || '',
            }),
            descriptionText: task.issueTitle,
            attachments: [],
          };
          const detail = task.issueKey.startsWith('chat:')
            ? fallbackIssue
            : await this.getIssueDetail(task.issueKey).catch(() => fallbackIssue);
          const historySnippet = task.messages
            .slice(-6, -1)
            .map((m) => `[${m.role}] ${m.text.slice(0, 600)}`)
            .join('\n\n');
          const prompt = historySnippet
            ? `此前线程排查上下文摘要：\n${historySnippet}\n\n当前追加指令：\n${userText}`
            : userText;
          out = await runAgentStart({
            agent: effectiveAgent,
            repoPath: task.workDir || task.repoPath,
            extraDirs: task.extraRepoPaths,
            mode: nextMode,
            baseBranch: task.baseBranch,
            branchName: task.branchName,
            issue: detail,
            prompt,
            extraEnv: this.buildAgentMcpEnv(task),
            mcpBridgeScriptPath: this.bridgeScriptPath,
            signal: ctrl.signal,
            onProgress: (rawSnippet, streamingText, streamingSteps) => {
              if (ctrl.signal.aborted || this.pendingStopTaskIds.has(task.id)) return;
              this.lastActivityAtByTask.set(task.id, Date.now());
              task.rawLog = rawSnippet;
              if (streamingText !== undefined) task.streamingText = streamingText;
              if (streamingSteps !== undefined) task.streamingSteps = streamingSteps;
              this.emitStateThrottled();
            },
          });
        } else {
          if (effectiveAgent.kind === 't3') this.markT3SendPending(task.id);
          out = await runAgentFollowUp({
            agent: effectiveAgent,
            sessionId: task.sessionId!,
            workDir: task.workDir || task.repoPath,
            extraDirs: task.extraRepoPaths,
            mode: nextMode,
            message: userText,
            extraEnv: this.buildAgentMcpEnv(task),
            mcpBridgeScriptPath: this.bridgeScriptPath,
            signal: ctrl.signal,
            onProgress: (rawSnippet, streamingText, streamingSteps) => {
              if (ctrl.signal.aborted || this.pendingStopTaskIds.has(task.id)) return;
              this.lastActivityAtByTask.set(task.id, Date.now());
              task.rawLog = rawSnippet;
              if (streamingText !== undefined) task.streamingText = streamingText;
              if (streamingSteps !== undefined) task.streamingSteps = streamingSteps;
              this.emitStateThrottled();
            },
          });
        }

        const durationMs = Date.now() - startMs;
        const isAsyncRunning = effectiveAgent.kind === 't3' && out.status === 'running';
        task.sessionId = out.sessionId || task.sessionId;
        if (out.workDir) task.workDir = out.workDir;
        if (!isAsyncRunning) {
          task.lastDurationMs = durationMs;
          task.totalDurationMs = (task.totalDurationMs || 0) + durationMs;
        }
        task.streamingText = undefined;
        task.streamingSteps = undefined;
        if (out.rawLog) task.rawLog = out.rawLog;
        if (out.assistantText) {
          task.summary = out.assistantText.slice(0, 800);
          task.messages.push({
            role: 'assistant',
            text: out.assistantText,
            createdAt: new Date().toISOString(),
            steps: out.steps,
            meta: {
              agentName: effectiveAgent.name,
              agentKind: effectiveAgent.kind,
              model: task.model,
              reasoningEffort: task.reasoningEffort,
              mode: nextMode,
              durationMs: isAsyncRunning ? undefined : durationMs,
            },
          });
        }
        this.syncPendingApprovalOptionsForTask(task);
        const stillWaiting = this.policyGate
          .listApprovals()
          .some((a) => a.taskId === task.id && a.status === 'pending');
        task.status = stillWaiting ? 'waiting_approval' : out.status;
        task.phase = stillWaiting
          ? 'waiting_approval'
          : out.status === 'completed'
            ? 'completed'
            : 'investigating';
        task.updatedAt = new Date().toISOString();
        this.store.upsertTask(task);
        if (effectiveAgent.kind === 't3' && task.status === 'running' && task.sessionId) {
          this.startT3Watcher(task.id);
        }
        if (task.status === 'completed') {
          task.error = undefined;
          this.lastActivityAtByTask.delete(task.id);
          this.recordTaskFinishedEvent(task);
          this.cb.onTaskFinished?.(task);
        }
      } catch (err) {
        const stoppedByUser = this.pendingStopTaskIds.has(task.id);
        task.status = isAbortError(err) || stoppedByUser ? 'stopped' : 'failed';
        task.phase = task.status;
        if (task.status === 'failed') task.error = err instanceof Error ? err.message : String(err);
        task.streamingText = undefined;
        task.streamingSteps = undefined;
        task.updatedAt = new Date().toISOString();
        this.store.upsertTask(task);
        if (!stoppedByUser && (task.status === 'failed' || task.status === 'stopped')) {
          this.recordTaskFinishedEvent(task);
        }
        if (task.status === 'failed') this.cb.onTaskFinished?.(task);
      } finally {
        this.abortControllers.delete(task.id);
        this.pendingStopTaskIds.delete(task.id);
        this.emitState();
      }
    });

    return { ok: true, task };
  }

  async handoffIssueViaAgent(req: IssueHandoffRequest): Promise<IssueHandoffResult> {
    const issue = this.store.getIssue(req.issueKey);
    if (!issue) return { ok: false, error: `未找到缺陷: ${req.issueKey}` };
    if (req.action === 'assign' && !req.assignedTo?.trim()) {
      return { ok: false, error: '请选择或输入目标指派人账号' };
    }
    this.store.unparkIssue(issue.key);
    if (req.assignedTo) {
      this.store.recordRecentHandoff(
        issue.sourceId,
        {
          value: req.assignedTo.trim(),
          label: (req.assignedToLabel || req.assignedTo).trim(),
          account: req.assignedTo.trim(),
        },
        req.resolvedBuild,
        req.consumed,
      );
    }

    const existingTask =
      (req.taskId ? this.store.getTask(req.taskId) : undefined) ||
      this.store.getTasks().find((t) => t.issueKey === issue.key);

    if (existingTask) {
      if (existingTask.status === 'running' || existingTask.status === 'queued') {
        return { ok: false, error: '当前任务正在运行中，请等待完成或先停止后再交由 AI 流转' };
      }
      const prompt = buildHandoffViaAgentPrompt({
        taskId: existingTask.id,
        issue,
        req,
        branchName: existingTask.branchName,
      });
      const execMode: DispatchMode =
        existingTask.mode === 'analyze-only' ? 'current-branch-fix' : existingTask.mode;
      const execLevel: AutonomyLevel =
        existingTask.autonomyLevel === 'analyze-only'
          ? this.store.getConfig().policy.defaultAutonomyLevel === 'analyze-only'
            ? 'approve-before-release'
            : this.store.getConfig().policy.defaultAutonomyLevel
          : existingTask.autonomyLevel;
      existingTask.autonomyLevel = execLevel;
      this.store.upsertTask(existingTask);

      const cont = await this.continueTaskWithAgent({
        taskId: existingTask.id,
        agentId: req.agentId || existingTask.agentId,
        mode: execMode,
        model: req.model,
        reasoningEffort: req.reasoningEffort,
        message: prompt,
      });
      if (!cont.ok) return { ok: false, error: cont.error || '交给 AI 执行流转失败' };
      return {
        ok: true,
        taskId: existingTask.id,
        message: `已交由 ${existingTask.agentName} 撰写流转备注并提交「${req.action === 'resolve' ? '修复' : '指派'}」`,
      };
    }

    const detail = await this.getIssueDetail(issue.key).catch(() => ({
      ...issue,
      descriptionText: issue.description || issue.title,
      attachments: [],
    }));
    const dispatched = await this.dispatchIssue({
      issueKey: issue.key,
      agentId: req.agentId,
      mode: 'current-branch-fix',
      autonomyLevel:
        this.store.getConfig().policy.defaultAutonomyLevel === 'analyze-only'
          ? 'approve-before-release'
          : this.store.getConfig().policy.defaultAutonomyLevel,
      extraPrompt: buildHandoffViaAgentPrompt({
        taskId: issue.key,
        issue: detail,
        req,
      }),
    });
    if (!dispatched.ok || !dispatched.task) {
      return { ok: false, error: dispatched.error || '创建 AI 流转线程失败' };
    }
    return {
      ok: true,
      taskId: dispatched.task.id,
      message: `已创建线程并交由 ${dispatched.task.agentName} 执行「${req.action === 'resolve' ? '修复' : '指派'}」`,
    };
  }

  /**
   * User approves a pending ApprovalRecord -> mints scoped one-time token & automatically resumes agent session.
   */
  private enrichPendingApprovalOptions(approval: ApprovalRecord, task?: DeliveryTask): ApprovalRecord {
    if (approval.status !== 'pending') return approval;
    if (approval.preview?.options && approval.preview.options.length > 0) return approval;
    let options = resolveApprovalOptions(approval, task?.messages);
    if (options.length === 0 && approval.kind === 'decision' && task?.streamingText) {
      options = extractApprovalOptionsFromText(task.streamingText);
    }
    if (options.length === 0) return approval;
    const updated = this.policyGate.setPreviewOptions(approval.id, options);
    if (updated) return updated;
    return {
      ...approval,
      preview: { ...approval.preview, options },
    };
  }

  private syncPendingApprovalOptionsForTask(task: DeliveryTask): void {
    const pending = this.policyGate
      .listApprovals()
      .filter(
        (a) =>
          a.taskId === task.id &&
          a.status === 'pending' &&
          (!a.preview?.options || a.preview.options.length === 0),
      );
    for (const apr of pending) {
      const enriched = this.enrichPendingApprovalOptions(apr, task);
      if (enriched.preview?.options && enriched.preview.options.length > 0) {
        this.store.upsertApproval(enriched);
        this.cb.onApprovalUpdated?.(enriched);
      }
    }
  }

  async approveRequest(approvalId: string, userNote?: string): Promise<{ ok: boolean; error?: string }> {
    const res = this.policyGate.approve(approvalId, userNote);
    if (!res.ok || !res.record) {
      return { ok: false, error: res.error || '批准失败' };
    }
    this.store.addLog('success', 'approval', `人工已批准审批 ${approvalId} (${res.record.title})`);
    const approveTask = this.store.getTask(res.record.taskId);
    if (approveTask?.issueKey && !approveTask.issueKey.startsWith('chat:')) {
      this.store.appendIssueEvent(approveTask.issueKey, {
        kind: 'approval_decision',
        status: 'success',
        title: `已批准：${res.record.title}`,
        summary: userNote?.trim() || '签发一次性授权令牌并自动继续执行',
        taskId: approveTask.id,
        actor: '人工审批',
      });
    }
    if (userNote?.trim()) {
      this.captureMemoryFromUserInput(userNote, 'approval_note', res.record.taskId);
    }
    await this.resumeTaskAfterApproval(res.record, true, res.token, userNote);
    return { ok: true };
  }

  /**
   * User rejects a pending ApprovalRecord -> automatically resumes agent session with redirect feedback.
   */
  async rejectRequest(approvalId: string, userNote?: string): Promise<{ ok: boolean; error?: string }> {
    const res = this.policyGate.reject(approvalId, userNote);
    if (!res.ok || !res.record) {
      return { ok: false, error: res.error || '拒绝失败' };
    }
    this.store.addLog('warn', 'approval', `人工已拒绝审批 ${approvalId} (${res.record.title})`);
    const rejectTask = this.store.getTask(res.record.taskId);
    if (rejectTask?.issueKey && !rejectTask.issueKey.startsWith('chat:')) {
      this.store.appendIssueEvent(rejectTask.issueKey, {
        kind: 'approval_decision',
        status: 'warn',
        title: `已拒绝：${res.record.title}`,
        summary: userNote?.trim() || '已拒绝该敏感操作并反馈给 AI',
        taskId: rejectTask.id,
        actor: '人工审批',
      });
    }
    if (userNote?.trim()) {
      this.captureMemoryFromUserInput(userNote, 'approval_note', res.record.taskId);
    }
    await this.resumeTaskAfterApproval(res.record, false, undefined, userNote);
    return { ok: true };
  }

  /**
   * User silently dismisses a pending ApprovalRecord -> marks it expired without waking the AI.
   */
  dismissApproval(approvalId: string, userNote?: string): { ok: boolean; error?: string } {
    const res = this.policyGate.dismiss(approvalId, userNote);
    if (!res.ok || !res.record) {
      return { ok: false, error: res.error || '忽略失败' };
    }
    this.store.addLog('info', 'approval', `人工已忽略审批 ${approvalId} (${res.record.title})，未唤醒 AI`);
    const task = this.store.getTask(res.record.taskId);
    if (task) {
      if (task.issueKey && !task.issueKey.startsWith('chat:')) {
        this.store.appendIssueEvent(task.issueKey, {
          kind: 'approval_decision',
          status: 'info',
          title: `已忽略：${res.record.title}`,
          summary: userNote?.trim() || '用户已忽略该待审项，未唤醒 AI',
          taskId: task.id,
          actor: '人工审批',
        });
      }
      task.messages.push({
        role: 'system',
        text: `已忽略审批「${res.record.title}」${userNote?.trim() ? `（备注：${userNote.trim()}）` : ''}，未唤醒 AI。如需继续，可在下方直接发送指令。`,
        createdAt: new Date().toISOString(),
      });
      const stillPending = this.policyGate
        .listApprovals()
        .some((a) => a.taskId === task.id && a.status === 'pending');
      if (!stillPending && task.status === 'waiting_approval') {
        task.status = 'completed';
        task.phase = 'completed';
        task.error = undefined;
        this.lastActivityAtByTask.delete(task.id);
        this.dispatchQueue.releaseExternal(task.id);
      }
      task.updatedAt = new Date().toISOString();
      this.store.upsertTask(task);
    }
    this.emitState();
    if (task && task.agentKind === 't3' && task.sessionId) {
      void this.refreshTask(task.id);
    }
    return { ok: true };
  }

  private async resumeTaskAfterApproval(
    approval: ApprovalRecord,
    approved: boolean,
    token: string | undefined,
    userNote?: string,
  ): Promise<void> {
    const task = this.store.getTask(approval.taskId);
    if (!task) return;
    const cfg = this.store.getConfig();
    const agent = cfg.agents.find((a) => a.id === task.agentId);
    if (!agent || !task.sessionId) {
      task.messages.push({
        role: 'system',
        text: approved
          ? `已批准 ${approval.id}（令牌已签发，但当前任务无有效 sessionId 无法自动续聊）`
          : `已拒绝 ${approval.id}${userNote ? `：${userNote}` : ''}`,
        createdAt: new Date().toISOString(),
      });
      this.store.upsertTask(task);
      this.emitState();
      return;
    }

    const resumeMessage = buildApprovalResumeMessage({
      approvalId: approval.id,
      approvalKind: approval.kind,
      approved,
      approvalToken: token,
      actionTitle: approval.title,
      userNote,
    });

    task.messages.push({
      role: 'system',
      text: approved
        ? `✅ 已批准「${approval.title}」${userNote ? `（补充意见：${userNote}）` : ''}，正在自动唤醒 ${agent.name} 继续执行...`
        : `🛑 已拒绝「${approval.title}」${userNote ? `（意见：${userNote}）` : ''}，正在通知 ${agent.name} 调整方案...`,
      createdAt: new Date().toISOString(),
    });
    task.status = 'queued';
    task.phase = 'queued';
    task.updatedAt = new Date().toISOString();
    this.store.upsertTask(task);
    this.emitState();

    this.enqueueTask(task.id, async () => {
      if (this.pendingStopTaskIds.has(task.id)) return;
      const ctrl = new AbortController();
      this.abortControllers.set(task.id, ctrl);
      const startMs = Date.now();
      task.status = 'running';
      task.phase = 'investigating';
      task.error = undefined;
      task.runStartedAt = new Date(startMs).toISOString();
      task.updatedAt = task.runStartedAt;
      this.lastActivityAtByTask.set(task.id, startMs);
      this.store.upsertTask(task);
      this.emitState();
      try {
        if (agent.kind === 't3') this.markT3SendPending(task.id);
        const out = await runAgentFollowUp({
          agent,
          sessionId: task.sessionId!,
          workDir: task.workDir || task.repoPath,
          extraDirs: task.extraRepoPaths,
          mode: task.mode,
          message: resumeMessage,
          extraEnv: this.buildAgentMcpEnv(task),
          mcpBridgeScriptPath: this.bridgeScriptPath,
          signal: ctrl.signal,
          onProgress: (rawSnippet, streamingText, streamingSteps) => {
            if (ctrl.signal.aborted || this.pendingStopTaskIds.has(task.id)) return;
            this.lastActivityAtByTask.set(task.id, Date.now());
            task.rawLog = rawSnippet;
            if (streamingText !== undefined) task.streamingText = streamingText;
            if (streamingSteps !== undefined) task.streamingSteps = streamingSteps;
            this.emitStateThrottled();
          },
        });
        const durationMs = Date.now() - startMs;
        const isAsyncRunning = agent.kind === 't3' && out.status === 'running';
        if (!isAsyncRunning) {
          task.lastDurationMs = durationMs;
          task.totalDurationMs = (task.totalDurationMs || 0) + durationMs;
        }
        task.streamingText = undefined;
        task.streamingSteps = undefined;
        if (out.assistantText) {
          task.messages.push({
            role: 'assistant',
            text: out.assistantText,
            createdAt: new Date().toISOString(),
            steps: out.steps,
            meta: {
              agentName: agent.name,
              agentKind: agent.kind,
              model: task.model,
              reasoningEffort: task.reasoningEffort,
              mode: task.mode,
              durationMs: isAsyncRunning ? undefined : durationMs,
            },
          });
        }
        this.syncPendingApprovalOptionsForTask(task);
        const stillWaiting = this.policyGate
          .listApprovals()
          .some((a) => a.taskId === task.id && a.status === 'pending');
        task.status = stillWaiting ? 'waiting_approval' : out.status;
        task.phase = stillWaiting
          ? 'waiting_approval'
          : out.status === 'completed'
            ? 'completed'
            : 'investigating';
      } catch (err) {
        const stoppedByUser = this.pendingStopTaskIds.has(task.id);
        task.status = isAbortError(err) || stoppedByUser ? 'stopped' : 'failed';
        task.phase = task.status;
        if (task.status === 'failed') task.error = err instanceof Error ? err.message : String(err);
        if (!stoppedByUser && task.status === 'stopped') {
          this.recordTaskFinishedEvent(task);
        }
      } finally {
        task.updatedAt = new Date().toISOString();
        this.store.upsertTask(task);
        if (agent.kind === 't3' && task.status === 'running' && task.sessionId) {
          this.startT3Watcher(task.id);
        }
        if (task.status === 'completed' || task.status === 'failed') {
          if (task.status === 'completed') {
            task.error = undefined;
          }
          this.lastActivityAtByTask.delete(task.id);
          this.recordTaskFinishedEvent(task);
          this.cb.onTaskFinished?.(task);
        }
        this.abortControllers.delete(task.id);
        this.pendingStopTaskIds.delete(task.id);
        this.emitState();
      }
    });
  }

  // ---- Release Operations ----
  private findServerForService(service: ServiceAsset): ServerConnectionConfig | undefined {
    if (!service.deploy?.serverId) return undefined;
    return this.store.getConfig().servers.find((s) => s.id === service.deploy?.serverId);
  }

  async inspectService(service: ServiceAsset): Promise<ServiceInspectResult> {
    return this.releaseEngine.inspectService(service);
  }

  async dryRunDeploy(service: ServiceAsset): Promise<DeployPlan> {
    return this.releaseEngine.dryRun(service, this.findServerForService(service));
  }

  async runDeploy(params: {
    service: ServiceAsset;
    taskId?: string;
    skipBuild?: boolean;
    skipHealthCheck?: boolean;
    installLocally?: boolean;
  }): Promise<DeployResult> {
    const { service, taskId } = params;
    const server = this.findServerForService(service);
    const recId = `dep-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    const record: TaskDeploymentRecord = {
      id: recId,
      taskId,
      serviceId: service.id,
      serviceName: service.name,
      stack: service.stack,
      action: 'deploy',
      status: 'running',
      steps: [],
      startedAt: new Date().toISOString(),
    };
    this.store.upsertDeployment(record);

    const task = taskId ? this.store.getTask(taskId) : undefined;
    const effectiveService: ServiceAsset =
      task?.workDir &&
      task.repoPath &&
      service.build.repoPath &&
      path.resolve(service.build.repoPath).toLowerCase() === path.resolve(task.repoPath).toLowerCase() &&
      path.resolve(task.workDir).toLowerCase() !== path.resolve(task.repoPath).toLowerCase()
        ? {
            ...service,
            build: { ...service.build, repoPath: task.workDir },
          }
        : service;

    if (task) {
      task.phase = 'deploying';
      task.deployments.unshift(record);
      this.store.upsertTask(task);
    }
    this.emitState();

    const result = await this.releaseEngine.deployService(effectiveService, server, {
      skipBuild: params.skipBuild,
      skipHealthCheck: params.skipHealthCheck,
      installLocally: params.installLocally,
      onQueued: () => {
        record.status = 'queued';
        this.store.upsertDeployment(record);
        this.emitState();
      },
      onLog: (entry) => {
        this.cb.onDeployLog?.({
          deploymentId: recId,
          serviceId: service.id,
          serviceName: service.name,
          taskId,
          entry,
        });
      },
      onSteps: (steps) => {
        record.status = 'running';
        record.steps = steps;
        this.store.upsertDeployment(record);
        if (task) {
          const tDep = task.deployments.find((d) => d.id === recId);
          if (tDep) tDep.steps = steps;
        }
        this.emitState();
      },
    });

    record.status = result.ok ? 'success' : 'failed';
    record.steps = result.steps;
    record.backupName = result.backupName;
    record.summary = result.summary;
    record.tailLog = result.tailLog;
    record.finishedAt = new Date().toISOString();
    this.store.upsertDeployment(record);
    this.store.addLog(
      result.ok ? 'success' : 'error',
      'release',
      `[${service.name}] ${result.summary}`,
    );

    if (task) {
      const tDep = task.deployments.find((d) => d.id === recId);
      if (tDep) Object.assign(tDep, record);
      task.updatedAt = new Date().toISOString();
      this.store.upsertTask(task);
      if (task.issueKey && !task.issueKey.startsWith('chat:')) {
        this.store.appendIssueEvent(task.issueKey, {
          kind: 'deploy',
          status: result.ok ? 'success' : 'error',
          title: `发布测试版本：${service.displayName || service.name}`,
          summary: result.summary,
          taskId: task.id,
          actor: task.agentName,
          meta: {
            serviceName: service.displayName || service.name,
            backupName: result.backupName,
            via: 'mcp',
          },
        });
      }
    }
    this.emitState();
    return result;
  }

  async checkServiceStatus(service: ServiceAsset): Promise<ServiceRuntimeStatus> {
    const server = this.findServerForService(service);
    if (!server) throw new Error(`未找到服务 ${service.name} 关联的服务器配置`);
    return this.releaseEngine.checkStatus(service, server);
  }

  async fetchServiceLogs(service: ServiceAsset, lines = 120): Promise<string> {
    const server = this.findServerForService(service);
    if (!server) throw new Error(`未找到服务 ${service.name} 关联的服务器配置`);
    return this.releaseEngine.fetchLogs(service, server, lines);
  }

  async listServiceBackups(service: ServiceAsset): Promise<BackupEntry[]> {
    const server = this.findServerForService(service);
    if (!server) throw new Error(`未找到服务 ${service.name} 关联的服务器配置`);
    return this.releaseEngine.listBackups(service, server);
  }

  async rollbackService(params: {
    service: ServiceAsset;
    backupName?: string;
    latest?: boolean;
    taskId?: string;
  }): Promise<DeployResult> {
    const server = this.findServerForService(params.service);
    if (!server) {
      return {
        ok: false,
        serviceId: params.service.id,
        serviceName: params.service.name,
        action: 'rollback',
        summary: `未找到服务 ${params.service.name} 关联的服务器配置`,
        steps: [],
      };
    }
    const backups = await this.releaseEngine.listBackups(params.service, server);
    if (backups.length === 0) {
      return {
        ok: false,
        serviceId: params.service.id,
        serviceName: params.service.name,
        action: 'rollback',
        summary: `服务 ${params.service.name} 在远端暂无可用历史备份`,
        steps: [],
      };
    }
    const target = params.latest
      ? backups[0]
      : backups.find((b) => b.name === params.backupName);
    if (!target) {
      return {
        ok: false,
        serviceId: params.service.id,
        serviceName: params.service.name,
        action: 'rollback',
        summary: `未找到指定备份: ${params.backupName}`,
        steps: [],
      };
    }
    const rollbackRes = await this.releaseEngine.rollbackService(params.service, server, target);
    const rbTask = params.taskId ? this.store.getTask(params.taskId) : undefined;
    if (rbTask?.issueKey && !rbTask.issueKey.startsWith('chat:')) {
      this.store.appendIssueEvent(rbTask.issueKey, {
        kind: 'rollback',
        status: rollbackRes.ok ? 'success' : 'error',
        title: `回滚服务：${params.service.displayName || params.service.name}`,
        summary: rollbackRes.summary,
        taskId: rbTask.id,
        meta: {
          serviceName: params.service.displayName || params.service.name,
          backupName: target.name,
          via: 'mcp',
        },
      });
      this.emitState();
    }
    return rollbackRes;
  }

  async integrateTaskBranch(params: {
    taskId: string;
    targetBranch?: string;
    strategy?: 'merge-to-base' | 'create-pr';
    push?: boolean;
    cleanupWorktree?: boolean;
  }): Promise<BranchIntegrateResult> {
    const task = this.store.getTask(params.taskId);
    if (!task) {
      return {
        ok: false,
        strategy: params.strategy || 'merge-to-base',
        sourceBranch: '',
        targetBranch: params.targetBranch || '',
        summary: `未找到任务线程: ${params.taskId}`,
        error: '任务不存在',
      };
    }
    let targetBranch = (params.targetBranch || task.resolvedBaseBranch || task.baseBranch || '')
      .trim()
      .replace(/^origin\//, '');
    if (!targetBranch || targetBranch === 'HEAD') {
      targetBranch = (await resolveActualBranchName(task.repoPath)) || '';
    }
    const res = await integrateWorktreeToTargetBranch({
      repoPath: task.repoPath,
      workDir: task.workDir || task.repoPath,
      targetBranch,
      strategy: params.strategy || 'merge-to-base',
      push: params.push !== false,
      cleanupWorktree: Boolean(params.cleanupWorktree),
      prTitle: `fix(#${task.externalId}): ${task.issueTitle}`,
    });
    this.recordBranchIntegrated(task, res);
    return res;
  }

  private recordBranchIntegrated(task: DeliveryTask | undefined, res: BranchIntegrateResult): void {
    if (!task) return;
    if (res.ok) {
      if (res.strategy === 'merge-to-base') {
        task.integratedIntoBranch = res.targetBranch;
        task.integratedCommitHash = res.mergedCommitHash;
      }
      if (res.pullRequestUrl) task.pullRequestUrl = res.pullRequestUrl;
      if (res.worktreeCleaned) task.worktreeCleanedAt = new Date().toISOString();
      task.messages.push({
        role: 'system',
        text: `🔀 ${res.summary}`,
        createdAt: new Date().toISOString(),
      });
      task.updatedAt = new Date().toISOString();
      this.store.upsertTask(task);
    }
    if (task.issueKey && !task.issueKey.startsWith('chat:')) {
      this.store.appendIssueEvent(task.issueKey, {
        kind: 'branch_integrated',
        status: res.ok ? 'success' : 'error',
        title: res.ok
          ? res.strategy === 'create-pr'
            ? `已创建 PR → ${res.targetBranch}`
            : `已合入测试基线分支 ${res.targetBranch}`
          : `合入分支 ${res.targetBranch} 失败`,
        summary: res.summary,
        taskId: task.id,
        actor: task.agentName,
        meta: {
          branch: res.targetBranch,
          commitHash: res.mergedCommitHash,
          pushed: res.pushed,
          via: 'mcp',
        },
      });
    }
    this.emitState();
  }

  async cleanupTaskWorktree(params: {
    taskId: string;
    force?: boolean;
  }): Promise<{ ok: boolean; message: string; error?: string }> {
    const task = this.store.getTask(params.taskId);
    if (!task) return { ok: false, message: `未找到任务线程: ${params.taskId}`, error: '任务不存在' };
    if (!task.workDir) return { ok: true, message: '该任务未创建独立 Worktree' };
    const res = await safeRemoveGitWorktree(task.repoPath, task.workDir, {
      force: Boolean(params.force),
      integratedIntoBranch: task.integratedIntoBranch,
    });
    if (res.ok) {
      task.worktreeCleanedAt = new Date().toISOString();
      task.messages.push({
        role: 'system',
        text: `🧹 ${res.message}`,
        createdAt: task.worktreeCleanedAt,
      });
      task.updatedAt = task.worktreeCleanedAt;
      this.store.upsertTask(task);
      this.emitState();
    }
    return res;
  }

  async runDeployPlan(params: {
    taskId?: string;
    serviceIds?: string[];
    skipHealthCheck?: boolean;
  }): Promise<DeployPlanRunResult> {
    const cfg = this.store.getConfig();
    const task = params.taskId ? this.store.getTask(params.taskId) : undefined;
    const scopeIds =
      params.serviceIds && params.serviceIds.length > 0
        ? params.serviceIds
            .map((ref) => cfg.services.find((s) => s.id === ref || s.name === ref)?.id)
            .filter((id): id is string => Boolean(id))
        : undefined;

    const repoPathOverrides =
      task?.workDir &&
      task.repoPath &&
      path.resolve(task.workDir).toLowerCase() !== path.resolve(task.repoPath).toLowerCase()
        ? { [task.repoPath]: task.workDir }
        : undefined;

    const impact = await analyzeWorkspaceImpact({
      services: cfg.services,
      scopeServiceIds: scopeIds,
      repoPathOverrides,
      fallbackBaseRef: task?.resolvedBaseBranch || task?.baseBranch,
      isUnmergedWorktree: task?.mode === 'worktree-fix' && !task?.integratedIntoBranch,
    });
    if (task) {
      task.impact = impact;
      this.store.upsertTask(task);
    }

    const planSteps =
      impact.releasePlan.length > 0
        ? impact.releasePlan
        : (scopeIds || []).map((sid, idx) => {
            const svc = cfg.services.find((s) => s.id === sid)!;
            return {
              order: idx + 1,
              serviceId: svc.id,
              serviceName: svc.name,
              stack: svc.stack,
              action: svc.libraryOnly || !svc.deploy ? ('local-install' as const) : ('build-and-deploy' as const),
              dependsOn: [],
              reason: '显式指定服务',
            };
          });

    const executions: DeployPlanStepExecution[] = [];
    let failedStepInfo: { serviceName: string; failedStep?: DeployResult['failedStep']; tailLog?: string } | null = null;

    for (const step of planSteps) {
      if (failedStepInfo) {
        executions.push({
          order: step.order,
          serviceId: step.serviceId,
          serviceName: step.serviceName,
          action: step.action,
          status: 'aborted',
          summary: `上游步骤（${failedStepInfo.serviceName}）失败，已熔断跳过`,
        });
        continue;
      }

      if (step.action === 'skip-docs-only') {
        executions.push({
          order: step.order,
          serviceId: step.serviceId,
          serviceName: step.serviceName,
          action: step.action,
          status: 'skipped',
          summary: step.reason,
        });
        continue;
      }

      const svc = cfg.services.find((s) => s.id === step.serviceId);
      if (!svc) {
        failedStepInfo = { serviceName: step.serviceName };
        executions.push({
          order: step.order,
          serviceId: step.serviceId,
          serviceName: step.serviceName,
          action: step.action,
          status: 'failed',
          summary: `未找到服务资产: ${step.serviceId}`,
        });
        continue;
      }

      const res = await this.runDeploy({
        service: svc,
        taskId: task?.id,
        skipHealthCheck: params.skipHealthCheck,
        installLocally: step.action === 'local-install',
      });
      executions.push({
        order: step.order,
        serviceId: svc.id,
        serviceName: svc.name,
        action: step.action,
        status: res.ok ? 'success' : 'failed',
        summary: res.summary,
        backupName: res.backupName,
        failedStep: res.failedStep,
        tailLog: res.tailLog,
      });
      if (!res.ok) {
        failedStepInfo = {
          serviceName: svc.name,
          failedStep: res.failedStep,
          tailLog: res.tailLog,
        };
      }
    }

    const ok = !failedStepInfo;
    const summary = ok
      ? `拓扑发布计划全部完成（共 ${executions.filter((e) => e.status === 'success').length} 步成功）`
      : `拓扑发布计划在「${failedStepInfo!.serviceName}」失败，已熔断后续步骤`;
    return {
      ok,
      summary,
      steps: executions,
      ...(failedStepInfo
        ? {
            failedServiceName: failedStepInfo.serviceName,
            failedStep: failedStepInfo.failedStep,
            tailLog: failedStepInfo.tailLog,
          }
        : {}),
    };
  }

  searchSimilarCases(params: {
    query: string;
    service?: string;
    excludeIssueKey?: string;
    limit?: number;
  }): CaseSearchHit[] {
    return searchSimilarHistoricalCases({
      query: params.query,
      tasks: this.store.getTasks(),
      issueEvents: this.store.getIssueEvents(),
      services: this.store.getConfig().services,
      serviceFilter: params.service,
      excludeIssueKey: params.excludeIssueKey,
      limit: params.limit,
    });
  }

  async escalateTaskToFix(params: {
    taskId: string;
    serviceId?: string;
  }): Promise<{ ok: boolean; task?: DeliveryTask; error?: string }> {
    const task = this.store.getTask(params.taskId);
    if (!task) return { ok: false, error: `未找到任务线程: ${params.taskId}` };
    const cfg = this.store.getConfig();
    const svcId = params.serviceId || task.triageVerdict?.targetServiceId || task.primaryServiceId;
    const svc = svcId ? cfg.services.find((s) => s.id === svcId || s.name === svcId) : undefined;
    const targetRepo = svc?.build.repoPath?.trim() || task.repoPath;
    if (!targetRepo) return { ok: false, error: '未绑定目标服务仓库目录，无法升档进入修复模式' };

    const nextBranch = task.branchName || `fix/issue-${task.externalId}`;
    const baseBranch = task.resolvedBaseBranch || task.baseBranch || cfg.dispatch.defaultWorktreeBase || 'HEAD';
    const nextAutonomy: AutonomyLevel =
      cfg.policy.defaultAutonomyLevel === 'analyze-only'
        ? 'approve-before-release'
        : cfg.policy.defaultAutonomyLevel;

    const repoChanged =
      path.resolve(targetRepo).toLowerCase() !== path.resolve(task.repoPath).toLowerCase();
    task.primaryServiceId = svc?.id || task.primaryServiceId;
    task.repoPath = targetRepo;
    task.mode = 'worktree-fix';
    task.autonomyLevel = nextAutonomy;
    task.branchName = nextBranch;
    task.baseBranch = baseBranch;
    task.resolvedBaseBranch =
      baseBranch !== 'HEAD' ? baseBranch.replace(/^origin\//, '') : await resolveActualBranchName(targetRepo);
    try {
      task.workDir = await prepareGitWorktree(targetRepo, nextBranch, baseBranch);
      task.baselineDirtyFiles = {};
      task.worktreeCleanedAt = undefined;
    } catch (err) {
      return {
        ok: false,
        error: `创建目标服务 Worktree 失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    task.messages.push({
      role: 'system',
      text: `🚀 已从「只读初诊」升档为隔离 Worktree 修复模式（目标服务：${svc?.displayName || svc?.name || path.basename(targetRepo)} · 分支：${nextBranch} · 策略：${nextAutonomy}）。`,
      createdAt: new Date().toISOString(),
    });
    this.store.upsertTask(task);
    this.emitState();

    const prompt = buildTriageEscalationPrompt({
      taskId: task.id,
      issueKey: task.issueKey,
      externalId: task.externalId,
      verdict: task.triageVerdict,
      targetServiceName: svc?.displayName || svc?.name,
    });
    return this.continueTaskWithAgent({
      taskId: task.id,
      agentId: task.agentId,
      mode: 'worktree-fix',
      model: task.model,
      reasoningEffort: task.reasoningEffort,
      message: prompt,
      startFresh: repoChanged,
    });
  }

  async submitTriageVerdict(params: {
    taskId: string;
    verdict: TriageVerdict;
  }): Promise<{ ok: boolean; escalated?: boolean; assigned?: boolean; message: string }> {
    const task = this.store.getTask(params.taskId);
    if (!task) return { ok: false, message: `未找到任务线程: ${params.taskId}` };

    task.triageVerdict = params.verdict;
    if (params.verdict.targetServiceId) {
      task.primaryServiceId = params.verdict.targetServiceId;
    }
    task.updatedAt = new Date().toISOString();
    this.store.upsertTask(task);

    if (task.issueKey && !task.issueKey.startsWith('chat:')) {
      this.store.appendIssueEvent(task.issueKey, {
        kind: 'triaged',
        status: params.verdict.confidence === 'high' ? 'success' : 'info',
        title: `AI 初诊结论：归属 ${params.verdict.ownerRole}${params.verdict.targetServiceName ? ` · ${params.verdict.targetServiceName}` : ''}`,
        summary: params.verdict.rootCause.slice(0, 240),
        taskId: task.id,
        actor: task.agentName,
      });
    }
    this.emitState();

    const cfg = this.store.getConfig();
    const canAutoEscalate =
      Boolean(cfg.policy.allowAutonomousExecution) &&
      Boolean(cfg.autonomy?.autoEscalateTriage) &&
      params.verdict.confidence === 'high';

    if (canAutoEscalate && params.verdict.recommendedNext === 'assign-role' && cfg.policy.gates.allowAutoAssignByRole) {
      const prefs = this.store.getWorkflowPrefs();
      const matchedRole = matchRoleAssignee(
        prefs.roleAssigneesBySource?.[task.sourceId],
        params.verdict.ownerRole,
      );
      if (matchedRole && !task.issueKey.startsWith('chat:')) {
        const res = await this.handoffIssue({
          issueKey: task.issueKey,
          taskId: task.id,
          action: 'assign',
          assignedTo: matchedRole.value,
          assignedToLabel: matchedRole.label,
          role: params.verdict.ownerRole,
          comment: params.verdict.proposedComment || `AI 初诊根因：${params.verdict.rootCause}`,
        });
        if (res.ok) {
          return {
            ok: true,
            assigned: true,
            message: `已记录初诊结论并按分工自动转派给 ${matchedRole.label}`,
          };
        }
      }
    }

    if (canAutoEscalate && params.verdict.recommendedNext === 'escalate-to-fix' && task.mode === 'analyze-only') {
      setTimeout(() => {
        void this.escalateTaskToFix({
          taskId: task.id,
          serviceId: params.verdict.targetServiceId,
        });
      }, 600);
      return {
        ok: true,
        escalated: true,
        message: '已记录高置信度初诊结论，将在本轮结束后自动升档切入目标服务 Worktree 修复。',
      };
    }

    return {
      ok: true,
      message: '已保存结构化初诊结论卡，用户可在线程顶部一键切入修复或按分工转派。',
    };
  }

  async detectImpact(params: {
    serviceIds?: string[];
    isWorktree?: boolean;
  }): Promise<ImpactAnalysisResult> {
    return analyzeWorkspaceImpact({
      services: this.store.getConfig().services,
      scopeServiceIds: params.serviceIds,
      isUnmergedWorktree: params.isWorktree,
    });
  }

  getDependencyGraph(): DependencyEdge[] {
    return buildServiceDependencyGraph(this.store.getConfig().services);
  }

  async testServer(server: ServerConnectionConfig): Promise<{
    ok: boolean;
    message: string;
    dockerVersion?: string;
  }> {
    return testServerConnection(server);
  }

  async syncStartShServices(params: {
    serverId: string;
    containerName: string;
    startShPath: string;
  }): Promise<{ ok: boolean; services?: StartShServiceItem[]; error?: string }> {
    const server = this.store.getConfig().servers.find((s) => s.id === params.serverId);
    if (!server) return { ok: false, error: `未找到服务器配置: ${params.serverId}` };
    const session = new SshSession(server);
    try {
      await session.connect();
      const services = await session.syncStartShServices(params.containerName, params.startShPath);
      return { ok: true, services };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      session.close();
    }
  }

  private createMcpBackend(): AgentiMcpBackend {
    return {
      getConfig: () => this.store.getConfig(),
      getWorkflowPrefs: () => this.store.getWorkflowPrefs(),
      getTask: (taskId) => this.store.getTask(taskId),
      findActiveTaskForContext: (hint) => {
        const candidates = this.store
          .getTasks()
          .filter((t) => t.status === 'running' || t.status === 'waiting_approval');
        if (candidates.length === 0) return undefined;
        if (hint.issueKey) {
          const shortRef = hint.issueKey.replace(/^#/, '').trim();
          const byIssue = candidates.find(
            (t) => t.issueKey === hint.issueKey || t.externalId === shortRef,
          );
          if (byIssue) return byIssue;
        }
        if (hint.repoPath) {
          const norm = path.resolve(hint.repoPath).toLowerCase();
          const byRepo = candidates.find(
            (t) =>
              (t.workDir && path.resolve(t.workDir).toLowerCase() === norm) ||
              (t.repoPath && path.resolve(t.repoPath).toLowerCase() === norm),
          );
          if (byRepo) return byRepo;
        }
        return candidates.length === 1 ? candidates[0] : undefined;
      },
      updateTaskImpact: (taskId, impact) => {
        const task = this.store.getTask(taskId);
        if (task) {
          task.impact = impact;
          task.updatedAt = new Date().toISOString();
          this.store.upsertTask(task);
          this.emitState();
        }
      },
      markTaskWaitingApproval: (taskId, approval) => {
        const task = this.store.getTask(taskId);
        if (task) {
          task.status = 'waiting_approval';
          task.phase = 'waiting_approval';
          task.updatedAt = new Date().toISOString();
          this.store.upsertTask(task);
          this.dispatchQueue.releaseExternal(taskId);
          if (task.issueKey && !task.issueKey.startsWith('chat:')) {
            this.store.appendIssueEvent(task.issueKey, {
              kind: 'approval_request',
              status: 'warn',
              title: `等待审批：${approval.title}`,
              summary: approval.reason,
              taskId: task.id,
              actor: 'PolicyGate',
            });
          }
          this.emitState();
        }
        this.store.addLog('warn', 'approval', `任务 ${taskId} 等待人工审批: ${approval.title}`);
      },
      incrementTaskDeployRetries: (taskId) => {
        const task = this.store.getTask(taskId);
        if (!task) return 0;
        task.deployRetries = (task.deployRetries || 0) + 1;
        this.store.upsertTask(task);
        return task.deployRetries;
      },
      listIssues: (filters) => {
        const parked = this.store.getParkedIssues();
        const q = (filters.query || '').trim().toLowerCase();
        return this.store.getIssuesList().filter((item) => {
          if (filters.sourceId && item.sourceId !== filters.sourceId) return false;
          if (filters.parkedOnly && !parked[item.key]) return false;
          if (filters.status) {
            if (item.status.toLowerCase() !== filters.status.toLowerCase()) return false;
          } else if (!filters.includeClosed && !isIssueOpen(item)) {
            return false;
          }
          if (filters.priority && item.priority.toLowerCase() !== filters.priority.toLowerCase()) {
            return false;
          }
          if (!q) return true;
          return (
            item.externalId.toLowerCase().includes(q) ||
            item.title.toLowerCase().includes(q) ||
            item.assignee.toLowerCase().includes(q) ||
            (item.moduleTitle || '').toLowerCase().includes(q)
          );
        });
      },
      resolveIssueByRef: (ref) => this.resolveIssueByRef(ref),
      getIssueDetail: (key) => this.getIssueDetail(key),
      getIssueWorkflowMeta: (key, taskId) => this.getIssueWorkflowMeta(key, taskId),
      parkIssue: async (key, park, note, resumeAt) => {
        if (park) {
          this.store.parkIssue(key, note, resumeAt);
          this.emitState();
          return { ok: true, message: `已挂起缺陷 ${key}` };
        }
        this.store.unparkIssue(key);
        this.emitState();
        return { ok: true, message: `已恢复缺陷 ${key}` };
      },
      handoffIssue: (req) => this.handoffIssue(req),
      gitPreflight: (workDir) => checkRepoGitPreflight(workDir),
      inspectService: (svc) => this.inspectService(svc),
      dryRunDeploy: (svc) => this.dryRunDeploy(svc),
      runDeploy: (p) => this.runDeploy(p),
      checkServiceStatus: (svc) => this.checkServiceStatus(svc),
      fetchServiceLogs: (svc, lines) => this.fetchServiceLogs(svc, lines),
      listServiceBackups: (svc) => this.listServiceBackups(svc),
      rollbackService: (p) => this.rollbackService(p),
      isServiceBusy: (svc) => this.releaseEngine.isTargetBusy(svc),
      onCommitPush: ({ taskId, issueKey, message, files, push, result, error }) => {
        if (taskId && !error && result?.ok) {
          const t = this.store.getTask(taskId);
          if (t) {
            t.hasCommittedCode = true;
            t.updatedAt = new Date().toISOString();
            this.store.upsertTask(t);
          }
        }
        const targetKey = issueKey || (taskId ? this.store.getTask(taskId)?.issueKey : undefined);
        if (!targetKey || targetKey.startsWith('chat:')) return;
        this.store.appendIssueEvent(targetKey, {
          kind: 'commit_push',
          status: error ? 'error' : 'success',
          title: error
            ? `代码提交失败（${files.length} 个文件）`
            : `已提交${result?.pushed ? '并推送' : ''}代码（${result?.committedFiles.length ?? files.length} 个文件）`,
          summary: error || result?.summary || message,
          detail: message,
          taskId,
          actor: taskId ? this.store.getTask(taskId)?.agentName || 'Agent' : 'Agent',
          meta: {
            branch: result?.branch,
            commitHash: result?.commitHash,
            pushed: result ? result.pushed : push,
            files: result?.committedFiles || files,
            via: 'mcp',
          },
        });
        this.emitState();
      },
      onBranchIntegrated: ({ taskId, result }) => {
        const task = taskId ? this.store.getTask(taskId) : undefined;
        this.recordBranchIntegrated(task, result);
      },
      runDeployPlan: (p) => this.runDeployPlan(p),
      onHttpVerified: ({ taskId, issueKey, result }) => {
        const task = taskId ? this.store.getTask(taskId) : undefined;
        if (task && result.ok) {
          task.verifiedAt = new Date().toISOString();
          task.updatedAt = task.verifiedAt;
          this.store.upsertTask(task);
        }
        const targetKey = issueKey || task?.issueKey;
        if (targetKey && !targetKey.startsWith('chat:')) {
          this.store.appendIssueEvent(targetKey, {
            kind: 'verified',
            status: result.ok ? 'success' : 'error',
            title: result.ok
              ? `业务接口自验通过 (${result.httpStatus ?? 200} · ${result.latencyMs}ms)`
              : `业务接口自验未通过 (${result.httpStatus ?? 'ERR'})`,
            summary: result.ok
              ? `${result.method} ${result.url}${result.logDeltaClean ? ' · 远端日志无新增异常' : ''}`
              : result.error || result.newErrorLines || '验证未通过',
            taskId,
            actor: task?.agentName || 'Agent',
            meta: { via: 'mcp' },
          });
        }
        this.emitState();
      },
      searchSimilarCases: (p) => this.searchSimilarCases(p),
      submitTriageVerdict: (p) => this.submitTriageVerdict(p),
      onTaskActivity: (taskId) => {
        this.lastActivityAtByTask.set(taskId, Date.now());
      },
      saveMemoryRule: (params) => {
        const res = this.store.addMemorySuggestion(params);
        if (res.duplicate) {
          return { ok: true, duplicate: true, message: '该记忆规则已存在，无需重复保存' };
        }
        if (res.applied) {
          this.store.addLog('success', 'mcp', `Agent 已直接写入长期记忆：${params.rule}`);
          this.emitState();
          return { ok: true, applied: true, message: `已写入 Agent 长期记忆：${params.rule}` };
        }
        this.store.addLog('info', 'mcp', `Agent 提炼了新记忆建议：${params.rule}`);
        this.emitState();
        return {
          ok: true,
          applied: false,
          suggestionId: res.suggestion?.id,
          message: `已生成待确认记忆建议卡片，用户可在首页或「连接与记忆」一键采纳。`,
        };
      },
      onLog: (level, message) => {
        this.store.addLog(level, 'mcp', message);
        this.emitState();
      },
    };
  }
}
