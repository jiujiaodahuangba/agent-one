import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from 'electron';
import path from 'node:path';
import type {
  AgentConfig,
  AppConfig,
  IssueSourceConfig,
  McpClientRegistrationStatus,
  ResolvedTheme,
  ServerConnectionConfig,
  ToastPayload,
} from '../shared/types';
import { checkAllAgentsHealth } from './agent-runtime/health';
import {
  inspectMcpClientRegistrations,
  registerMcpClientConfig,
} from './agent-runtime/mcpRegistrar';
import { configureAgentCacheDir } from './agent-runtime/model-discovery';
import {
  getRepoDiffSummary,
  getRepoFileDiff,
  listGitBranches,
} from './agent-runtime/runner';
import { AgentiOrchestrator } from './orchestrator';
import { AppStore } from './store';
import { ToastManager } from './toastWindow';

let mainWindow: BrowserWindow | null = null;
let store: AppStore | null = null;
let orchestrator: AgentiOrchestrator | null = null;
const toastManager = new ToastManager();

function resolveTheme(mode: AppConfig['app']['theme']): ResolvedTheme {
  if (mode === 'light' || mode === 'dark') return mode;
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

function broadcastTheme(): void {
  const resolved = resolveTheme(store?.getConfig().app.theme || 'system');
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('agenti:themeUpdated', resolved);
  }
  toastManager.updateTheme(resolved);
}

function showAndFocusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1020,
    minHeight: 660,
    title: 'Agenti',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#181a1f' : '#f5f6f8',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    void win.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    void win.loadFile(path.join(__dirname, '..', '..', 'dist', 'index.html'));
  }

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  return win;
}

function registerIpcHandlers(): void {
  ipcMain.handle('agenti:getSnapshot', () => orchestrator?.getSnapshot());
  ipcMain.handle('agenti:getResolvedTheme', () =>
    resolveTheme(store?.getConfig().app.theme || 'system'),
  );
  ipcMain.handle('agenti:saveConfig', (_e, nextConfig: AppConfig) => {
    if (!store) return { ok: false, error: 'Store unavailable' };
    const saved = store.saveConfig(nextConfig);
    if (process.platform === 'win32' || process.platform === 'darwin') {
      try {
        app.setLoginItemSettings({ openAtLogin: Boolean(saved.app.openAtLogin) });
      } catch {
        // ignore in unsigned dev builds
      }
    }
    broadcastTheme();
    orchestrator?.emitState();
    return { ok: true, config: saved };
  });
  ipcMain.handle('agenti:importLegacyConfigs', () => {
    if (!store) return { ok: false, error: 'Store unavailable' };
    const res = store.importFromLegacyApps();
    orchestrator?.emitState();
    return res;
  });

  // Sources & Issues
  ipcMain.handle('agenti:testSource', (_e, source: IssueSourceConfig) =>
    orchestrator!.testSource(source),
  );
  ipcMain.handle('agenti:getSourceUsers', (_e, params: { sourceId: string; force?: boolean }) =>
    orchestrator!.getSourceUsers(params.sourceId, params.force),
  );
  ipcMain.handle('agenti:checkNow', () => orchestrator?.checkNow());
  ipcMain.handle('agenti:toggleMonitor', (_e, enabled: boolean) =>
    orchestrator?.toggleMonitor(enabled),
  );
  ipcMain.handle('agenti:getIssueDetail', async (_e, issueKey: string) => {
    try {
      const detail = await orchestrator!.getIssueDetail(issueKey);
      return { ok: true, detail };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle(
    'agenti:parkIssue',
    (_e, params: { issueKey: string; note?: string; resumeAt?: string | null }) => {
      const parked = store!.parkIssue(params.issueKey, params.note, params.resumeAt);
      orchestrator?.emitState();
      return { ok: true, parked };
    },
  );
  ipcMain.handle('agenti:unparkIssue', (_e, issueKey: string) => {
    store!.unparkIssue(issueKey);
    orchestrator?.emitState();
    return { ok: true };
  });
  ipcMain.handle(
    'agenti:getIssueWorkflowMeta',
    async (_e, params: { issueKey: string; taskId?: string }) => {
      try {
        const meta = await orchestrator!.getIssueWorkflowMeta(params.issueKey, params.taskId);
        return { ok: true, meta };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    },
  );
  ipcMain.handle('agenti:handoffIssue', (_e, req) => orchestrator!.handoffIssue(req));
  ipcMain.handle('agenti:setDefaultWorkflowAssignee', (_e, params) => {
    store!.setDefaultWorkflowAssignee(params.sourceId, params.action, params.contact);
    orchestrator?.emitState();
    return { ok: true };
  });
  ipcMain.handle('agenti:saveRoleAssignee', (_e, params) => {
    const entry = store!.saveRoleAssignee(params.sourceId, params.entry);
    orchestrator?.emitState();
    return { ok: true, entry };
  });
  ipcMain.handle('agenti:deleteRoleAssignee', (_e, params) => {
    store!.deleteRoleAssignee(params.sourceId, params.entryId);
    orchestrator?.emitState();
    return { ok: true };
  });

  // Delivery Tasks & Approvals
  ipcMain.handle('agenti:dispatchIssue', (_e, params) => orchestrator!.dispatchIssue(params));
  ipcMain.handle('agenti:refreshTask', (_e, taskId: string) => orchestrator!.refreshTask(taskId));
  ipcMain.handle('agenti:sendTaskMessage', (_e, taskId: string, message: string) =>
    orchestrator!.sendTaskMessage(taskId, message),
  );
  ipcMain.handle('agenti:continueTaskWithAgent', (_e, params) =>
    orchestrator!.continueTaskWithAgent(params),
  );
  ipcMain.handle('agenti:stopTask', (_e, taskId: string) => orchestrator!.stopTask(taskId));
  ipcMain.handle('agenti:deleteTask', (_e, taskId: string) => orchestrator!.deleteTask(taskId));
  ipcMain.handle('agenti:clearTasks', () => orchestrator!.clearTasks());
  ipcMain.handle('agenti:openInAgent', (_e, taskId: string) => orchestrator!.openInAgent(taskId));
  ipcMain.handle('agenti:approveRequest', (_e, params: { approvalId: string; userNote?: string }) =>
    orchestrator!.approveRequest(params.approvalId, params.userNote),
  );
  ipcMain.handle('agenti:rejectRequest', (_e, params: { approvalId: string; userNote?: string }) =>
    orchestrator!.rejectRequest(params.approvalId, params.userNote),
  );

  // Release Engine & Dependency Graph
  ipcMain.handle('agenti:detectImpact', async (_e, params) => {
    try {
      const impact = await orchestrator!.detectImpact(params || {});
      return { ok: true, impact };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle('agenti:getDependencyGraph', () => ({
    ok: true,
    edges: orchestrator!.getDependencyGraph(),
  }));
  ipcMain.handle('agenti:testServerConnection', (_e, server: ServerConnectionConfig) =>
    orchestrator!.testServer(server),
  );
  ipcMain.handle('agenti:syncStartShServices', (_e, params) =>
    orchestrator!.syncStartShServices(params),
  );
  ipcMain.handle('agenti:inspectService', async (_e, serviceId: string) => {
    try {
      const svc = store!.getConfig().services.find((s) => s.id === serviceId || s.name === serviceId);
      if (!svc) return { ok: false, error: `未找到服务: ${serviceId}` };
      const inspect = await orchestrator!.inspectService(svc);
      return { ok: true, inspect };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle('agenti:dryRunDeploy', async (_e, serviceId: string) => {
    try {
      const svc = store!.getConfig().services.find((s) => s.id === serviceId || s.name === serviceId);
      if (!svc) return { ok: false, error: `未找到服务: ${serviceId}` };
      const plan = await orchestrator!.dryRunDeploy(svc);
      return { ok: true, plan };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle('agenti:runDeploy', async (_e, params) => {
    const svc = store!
      .getConfig()
      .services.find((s) => s.id === params.serviceId || s.name === params.serviceId);
    if (!svc) {
      return {
        ok: false,
        serviceId: params.serviceId,
        serviceName: params.serviceId,
        action: 'deploy',
        summary: `未找到服务: ${params.serviceId}`,
        steps: [],
      };
    }
    return orchestrator!.runDeploy({
      service: svc,
      taskId: params.taskId,
      skipBuild: params.skipBuild,
      skipHealthCheck: params.skipHealthCheck,
      installLocally: params.installLocally,
    });
  });
  ipcMain.handle('agenti:listServiceBackups', async (_e, serviceId: string) => {
    try {
      const svc = store!.getConfig().services.find((s) => s.id === serviceId || s.name === serviceId);
      if (!svc) return { ok: false, error: `未找到服务: ${serviceId}` };
      const backups = await orchestrator!.listServiceBackups(svc);
      return { ok: true, backups };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle('agenti:rollbackService', async (_e, params) => {
    const svc = store!
      .getConfig()
      .services.find((s) => s.id === params.serviceId || s.name === params.serviceId);
    if (!svc) {
      return {
        ok: false,
        serviceId: params.serviceId,
        serviceName: params.serviceId,
        action: 'rollback',
        summary: `未找到服务: ${params.serviceId}`,
        steps: [],
      };
    }
    return orchestrator!.rollbackService({
      service: svc,
      backupName: params.backupName,
      latest: params.latest,
      taskId: params.taskId,
    });
  });
  ipcMain.handle('agenti:checkServiceStatus', async (_e, serviceId: string) => {
    try {
      const svc = store!.getConfig().services.find((s) => s.id === serviceId || s.name === serviceId);
      if (!svc) return { ok: false, error: `未找到服务: ${serviceId}` };
      const status = await orchestrator!.checkServiceStatus(svc);
      return { ok: true, status };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle('agenti:fetchServiceLogs', async (_e, params: { serviceId: string; lines?: number }) => {
    try {
      const svc = store!
        .getConfig()
        .services.find((s) => s.id === params.serviceId || s.name === params.serviceId);
      if (!svc) return { ok: false, error: `未找到服务: ${params.serviceId}` };
      const logs = await orchestrator!.fetchServiceLogs(svc, params.lines);
      return { ok: true, logs };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // Git & Agents Health
  ipcMain.handle('agenti:listGitBranches', (_e, repoPath: string) => listGitBranches(repoPath));
  ipcMain.handle('agenti:getRepoDiffSummary', (_e, workDir: string, baseBranch?: string) =>
    getRepoDiffSummary(workDir, baseBranch),
  );
  ipcMain.handle('agenti:getRepoFileDiff', (_e, params) => getRepoFileDiff(params));
  ipcMain.handle(
    'agenti:checkAgentsHealth',
    (_e, agents?: AgentConfig[], options?: { force?: boolean }) => {
      const cfg = store!.getConfig();
      const targetAgents = agents && agents.length > 0 ? agents : cfg.agents;
      const projectPaths = [
        cfg.dispatch.defaultRepoPath,
        ...cfg.services.map((s) => s.build.repoPath),
        ...cfg.rules.map((r) => r.repoPath || ''),
      ].filter(Boolean);
      return checkAllAgentsHealth(targetAgents, {
        projectPaths,
        force: options?.force,
        onPartialUpdate: (items) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('agenti:agentHealthUpdated', items);
          }
        },
      });
    },
  );

  // MCP Registration
  ipcMain.handle('agenti:getMcpRegistrationStatus', () =>
    inspectMcpClientRegistrations(orchestrator!.getBridgeScriptPath()),
  );
  ipcMain.handle(
    'agenti:registerMcpClient',
    (_e, client: McpClientRegistrationStatus['client']) =>
      registerMcpClientConfig(client, orchestrator!.getBridgeScriptPath()),
  );

  // OS Helpers & Logs
  ipcMain.handle('agenti:openPath', async (_e, targetPath: string) => {
    if (targetPath?.trim()) await shell.openPath(targetPath.trim());
  });
  ipcMain.handle('agenti:openExternal', async (_e, url: string) => {
    if (/^https?:\/\//i.test(url || '')) await shell.openExternal(url);
  });
  ipcMain.handle('agenti:selectFolder', async () => {
    const res = await dialog.showOpenDialog(mainWindow || BrowserWindow.getFocusedWindow()!, {
      properties: ['openDirectory'],
    });
    return res.canceled ? null : res.filePaths[0] || null;
  });
  ipcMain.handle('agenti:selectFile', async () => {
    const res = await dialog.showOpenDialog(mainWindow || BrowserWindow.getFocusedWindow()!, {
      properties: ['openFile'],
    });
    return res.canceled ? null : res.filePaths[0] || null;
  });
  ipcMain.handle('agenti:clearLogs', () => {
    store!.clearLogs();
    orchestrator?.emitState();
  });
  ipcMain.handle('agenti:testToast', (_e, kind: ToastPayload['kind'] = 'approval') => {
    const cfg = store!.getConfig();
    const theme = resolveTheme(cfg.app.theme);
    if (kind === 'approval') {
      toastManager.show({
        id: `test-${Date.now()}`,
        kind: 'approval',
        title: '人工审批提醒（示例）',
        subtitle: '检测到多服务发布计划，等待确认后继续',
        durationSeconds: cfg.toast.durationSeconds,
        playSound: cfg.toast.playSound,
        theme,
        events: [],
        approvalEvent: {
          approvalId: 'apr-demo',
          taskId: '',
          kind: 'multi-service-deploy',
          title: '确认按拓扑顺序发布 2 个服务',
          reason: '改动涉及公共基座与下游业务服务，触发多服务审批门禁。',
          services: ['biz-service', 'admin-web'],
        },
      });
    } else {
      toastManager.show({
        id: `test-${Date.now()}`,
        kind: 'task',
        title: 'AI 交付任务已完成（示例）',
        subtitle: 'Codex · 已完成修复、发版校验与流转',
        durationSeconds: cfg.toast.durationSeconds,
        playSound: cfg.toast.playSound,
        theme,
        events: [],
        taskEvent: {
          taskId: '',
          issueKey: 'demo:1001',
          externalId: '1001',
          sourceName: 'Agenti Demo',
          issueTitle: '示例缺陷闭环提醒',
          agentName: 'Codex',
          status: 'completed',
          summary: '已通过全部验证并完成测试环境发布。',
        },
      });
    }
  });

  // Toast Window Bridge
  ipcMain.on('agenti:toastReady', () => toastManager.markReady());
  ipcMain.on('agenti:toastClose', () => toastManager.hide());
  ipcMain.on('agenti:toastSetPaused', (_e, paused: boolean) => toastManager.setPaused(paused));
  ipcMain.on('agenti:toastOpenIssue', (_e, issueKey?: string) => {
    toastManager.hide();
    showAndFocusMainWindow();
    if (issueKey && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('agenti:focusIssue', issueKey);
    }
  });
  ipcMain.on('agenti:toastOpenTask', (_e, taskId: string) => {
    toastManager.hide();
    showAndFocusMainWindow();
    if (taskId && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('agenti:focusTask', taskId);
    }
  });
  ipcMain.handle('agenti:toastDispatchIssue', async (_e, issueKey: string) => {
    toastManager.hide();
    const res = await orchestrator!.dispatchIssue({ issueKey });
    if (res.ok && res.task) {
      showAndFocusMainWindow();
      mainWindow?.webContents.send('agenti:focusTask', res.task.id);
    }
    return { ok: res.ok, error: res.error };
  });
  ipcMain.handle('agenti:toastParkIssue', (_e, issueKey: string) => {
    store!.parkIssue(issueKey, '通过提醒浮窗快速挂起');
    orchestrator?.emitState();
    toastManager.hide();
    return { ok: true };
  });
  ipcMain.handle('agenti:toastApproveRequest', async (_e, approvalId: string) => {
    toastManager.hide();
    return orchestrator!.approveRequest(approvalId);
  });
  ipcMain.handle('agenti:toastRejectRequest', async (_e, approvalId: string) => {
    toastManager.hide();
    return orchestrator!.rejectRequest(approvalId);
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.setName('Agenti');
  app.on('second-instance', () => showAndFocusMainWindow());

  void app.whenReady().then(async () => {
    store = new AppStore();
    configureAgentCacheDir(store.getUserDataDir());
    const devRepoRoot = path.resolve(__dirname, '..', '..');

    nativeTheme.on('updated', () => broadcastTheme());

    orchestrator = new AgentiOrchestrator(
      store,
      {
        onStateUpdated: (snapshot) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('agenti:stateUpdated', snapshot);
          }
        },
        onDeployLog: (payload) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('agenti:deployLog', payload);
          }
        },
        onIssueEvents: (events) => {
          const cfg = store!.getConfig();
          toastManager.show({
            id: `issue-${Date.now()}`,
            kind: 'issue',
            title: `检测到 ${events.length} 条缺陷更新`,
            subtitle: events[0]?.issue.sourceName || '缺陷监控',
            durationSeconds: cfg.toast.durationSeconds,
            playSound: cfg.toast.playSound,
            theme: resolveTheme(cfg.app.theme),
            events,
          });
        },
        onApprovalRequested: (approval) => {
          const cfg = store!.getConfig();
          if (!cfg.toast.notifyOnApprovalRequired) return;
          toastManager.show({
            id: `apr-${approval.id}`,
            kind: 'approval',
            title: '需要人工审批',
            subtitle: approval.title,
            durationSeconds: 0,
            playSound: cfg.toast.playSound,
            theme: resolveTheme(cfg.app.theme),
            events: [],
            approvalEvent: {
              approvalId: approval.id,
              taskId: approval.taskId,
              kind: approval.kind,
              title: approval.title,
              reason: approval.reason,
              services: approval.preview.services,
              files: approval.preview.files,
            },
          });
        },
        onTaskFinished: (task) => {
          const cfg = store!.getConfig();
          if (!cfg.toast.notifyOnTaskFinished) return;
          toastManager.show({
            id: `task-${task.id}-${Date.now()}`,
            kind: 'task',
            title: task.status === 'completed' ? 'AI 交付任务已完成' : 'AI 交付任务失败',
            subtitle: `${task.agentName} · #${task.externalId}`,
            durationSeconds: cfg.toast.durationSeconds,
            playSound: cfg.toast.playSound,
            theme: resolveTheme(cfg.app.theme),
            events: [],
            taskEvent: {
              taskId: task.id,
              issueKey: task.issueKey,
              externalId: task.externalId,
              sourceName: task.sourceName,
              issueTitle: task.issueTitle,
              agentName: task.agentName,
              status: task.status === 'completed' ? 'completed' : 'failed',
              branchName: task.branchName,
              summary: task.summary,
              error: task.error,
            },
          });
        },
      },
      devRepoRoot,
    );

    registerIpcHandlers();
    await orchestrator.init();
    mainWindow = createMainWindow();
  });

  app.on('before-quit', () => {
    toastManager.destroy();
    void orchestrator?.shutdown();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
