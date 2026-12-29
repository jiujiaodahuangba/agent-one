import { app, BrowserWindow, ipcMain, nativeTheme } from 'electron';
import path from 'node:path';
import type { AppConfig, ResolvedTheme } from '../shared/types';
import { inspectMcpClientRegistrations } from './agent-runtime/mcpRegistrar';
import { configureAgentCacheDir } from './agent-runtime/model-discovery';
import { AgentiOrchestrator } from './orchestrator';
import { AppStore } from './store';

let mainWindow: BrowserWindow | null = null;
let store: AppStore | null = null;
let orchestrator: AgentiOrchestrator | null = null;

function resolveTheme(mode: AppConfig['app']['theme']): ResolvedTheme {
  if (mode === 'light' || mode === 'dark') return mode;
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    title: 'Agenti',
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
    orchestrator?.emitState();
    return { ok: true, config: saved };
  });
  ipcMain.handle('agenti:importLegacyConfigs', () => {
    if (!store) return { ok: false, error: 'Store unavailable' };
    const res = store.importFromLegacyApps();
    orchestrator?.emitState();
    return res;
  });
  ipcMain.handle('agenti:checkNow', () => orchestrator?.checkNow());
  ipcMain.handle('agenti:toggleMonitor', (_e, enabled: boolean) => orchestrator?.toggleMonitor(enabled));
  ipcMain.handle('agenti:getIssueDetail', async (_e, issueKey: string) => {
    try {
      const detail = await orchestrator!.getIssueDetail(issueKey);
      return { ok: true, detail };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle('agenti:getIssueWorkflowMeta', async (_e, params: { issueKey: string; taskId?: string }) => {
    try {
      const meta = await orchestrator!.getIssueWorkflowMeta(params.issueKey, params.taskId);
      return { ok: true, meta };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle('agenti:handoffIssue', (_e, req) => orchestrator!.handoffIssue(req));
  ipcMain.handle('agenti:dispatchIssue', (_e, params) => orchestrator!.dispatchIssue(params));
  ipcMain.handle('agenti:approveRequest', (_e, params: { approvalId: string; userNote?: string }) =>
    orchestrator!.approveRequest(params.approvalId, params.userNote),
  );
  ipcMain.handle('agenti:rejectRequest', (_e, params: { approvalId: string; userNote?: string }) =>
    orchestrator!.rejectRequest(params.approvalId, params.userNote),
  );
  ipcMain.handle('agenti:detectImpact', async (_e, params) => {
    try {
      const impact = await orchestrator!.detectImpact(params || {});
      return { ok: true, impact };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });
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
    const svc = store!.getConfig().services.find((s) => s.id === params.serviceId || s.name === params.serviceId);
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
    const svc = store!.getConfig().services.find((s) => s.id === params.serviceId || s.name === params.serviceId);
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
      const svc = store!.getConfig().services.find((s) => s.id === params.serviceId || s.name === params.serviceId);
      if (!svc) return { ok: false, error: `未找到服务: ${params.serviceId}` };
      const logs = await orchestrator!.fetchServiceLogs(svc, params.lines);
      return { ok: true, logs };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });
  ipcMain.handle('agenti:getMcpRegistrationStatus', () =>
    inspectMcpClientRegistrations(orchestrator!.getBridgeScriptPath()),
  );
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.setName('Agenti');
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  void app.whenReady().then(async () => {
    store = new AppStore();
    configureAgentCacheDir(store.getUserDataDir());
    const devRepoRoot = path.resolve(__dirname, '..', '..');

    orchestrator = new AgentiOrchestrator(
      store,
      {
        onStateUpdated: (snapshot) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('agenti:stateUpdated', snapshot);
          }
        },
      },
      devRepoRoot,
    );

    registerIpcHandlers();
    await orchestrator.init();
    mainWindow = createMainWindow();
  });

  app.on('before-quit', () => {
    void orchestrator?.shutdown();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
