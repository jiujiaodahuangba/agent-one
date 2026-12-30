import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  Menu,
  nativeImage,
  nativeTheme,
  shell,
  Tray,
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
import {
  getLegacyTmpMediaCacheRoot,
  getMediaCacheRoot,
} from './issue-sources/sourceManager';
import { AgentiOrchestrator } from './orchestrator';
import { AppStore } from './store';
import { ToastManager } from './toastWindow';

// Support explicit --user-data-dir=<dir> for isolated testing/profiles
const customUserDataArg = process.argv.find((a) => a.startsWith('--user-data-dir='));
if (customUserDataArg) {
  const customDir = customUserDataArg.slice('--user-data-dir='.length).trim();
  if (customDir) app.setPath('userData', path.resolve(customDir));
}
const smokeExitMs = Number(process.env.AGENTI_SMOKE_EXIT_MS || 0);

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let store: AppStore | null = null;
let orchestrator: AgentiOrchestrator | null = null;
const toastManager = new ToastManager();

const BLOCKED_OPEN_EXTS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.ps1',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.mjs',
  '.cjs',
  '.msi',
  '.msp',
  '.scr',
  '.com',
  '.pif',
  '.sh',
  '.app',
  '.lnk',
  '.url',
]);

function getAssetIconPath(ext: 'png' | 'ico'): string | null {
  const candidates = [
    path.join(__dirname, '..', '..', 'assets', `icon.${ext}`),
    ...(typeof process.resourcesPath === 'string' && process.resourcesPath
      ? [path.join(process.resourcesPath, 'assets', `icon.${ext}`)]
      : []),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function isTrustedSender(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  const frameUrl = event.senderFrame?.url || '';
  if (!frameUrl) return false;
  if (!app.isPackaged && process.env.VITE_DEV_SERVER_URL) {
    try {
      return new URL(frameUrl).origin === new URL(process.env.VITE_DEV_SERVER_URL).origin;
    } catch {
      return false;
    }
  }
  try {
    const framePath = path.resolve(fileURLToPath(frameUrl));
    const distDir = path.resolve(path.join(__dirname, '..', '..', 'dist'));
    const rel = path.relative(
      process.platform === 'win32' ? distDir.toLowerCase() : distDir,
      process.platform === 'win32' ? framePath.toLowerCase() : framePath,
    );
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

function assertTrustedSender(event: IpcMainInvokeEvent | IpcMainEvent): void {
  if (!isTrustedSender(event)) {
    throw new Error('未受信任的 IPC 调用来源');
  }
}

function isPathInsideRoot(target: string, root: string): boolean {
  let resolvedRoot = path.resolve(root);
  let resolvedTarget = path.resolve(target);
  try {
    if (fs.existsSync(resolvedRoot)) resolvedRoot = fs.realpathSync(resolvedRoot);
  } catch {
    return false;
  }
  try {
    if (fs.existsSync(resolvedTarget)) resolvedTarget = fs.realpathSync(resolvedTarget);
  } catch {
    return false;
  }
  const rel = path.relative(
    process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot,
    process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget,
  );
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isAllowedOpenPath(targetPath: string): boolean {
  if (typeof targetPath !== 'string' || !store) return false;
  const trimmed = targetPath.trim();
  if (!trimmed || trimmed.includes('\0')) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]{1,}:/.test(trimmed)) return false;

  const resolved = path.resolve(trimmed);
  if (!path.isAbsolute(resolved) || !fs.existsSync(resolved)) return false;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    return false;
  }
  const ext = path.extname(resolved).toLowerCase();
  if (!stat.isDirectory() && BLOCKED_OPEN_EXTS.has(ext)) return false;

  const cfg = store.getConfig();
  const allowedRoots = new Set<string>([
    store.getUserDataDir(),
    getMediaCacheRoot(),
    getLegacyTmpMediaCacheRoot(),
    cfg.dispatch.defaultRepoPath || '',
    ...(cfg.dispatch.extraRepoPaths || []),
    ...cfg.services.map((s) => s.build.repoPath || ''),
    ...cfg.rules.flatMap((r) => [r.repoPath || '', ...(r.extraRepoPaths || [])]),
    ...cfg.environments.map((e) => e.repoPath || ''),
    ...store.getTasks().flatMap((t) => [t.workDir || '', t.repoPath || '', ...(t.extraRepoPaths || [])]),
  ]);

  for (const rawRoot of allowedRoots) {
    const clean = (rawRoot || '').trim();
    if (!clean) continue;
    if (isPathInsideRoot(resolved, clean)) return true;
    const wtRoot = path.join(path.dirname(path.resolve(clean)), '.agenti-worktrees');
    if (isPathInsideRoot(resolved, wtRoot)) return true;
  }
  return false;
}

function resolveTheme(mode: AppConfig['app']['theme']): ResolvedTheme {
  if (mode === 'light' || mode === 'dark') return mode;
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

const TITLEBAR_HEIGHT = 44;

function getTitleBarOverlay(isDark: boolean): Electron.TitleBarOverlayOptions {
  return {
    color: '#00000000',
    symbolColor: isDark ? '#e2e8f0' : '#0f172a',
    height: TITLEBAR_HEIGHT,
  };
}

function broadcastTheme(applyThemeSource = false): void {
  const mode = store?.getConfig().app.theme || 'system';
  if (applyThemeSource && (mode === 'light' || mode === 'dark' || mode === 'system')) {
    nativeTheme.themeSource = mode;
  }
  const resolved = resolveTheme(mode);
  const isDark = resolved === 'dark';
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setBackgroundColor(isDark ? '#090d16' : '#edf2fa');
    if (process.platform !== 'darwin' && typeof mainWindow.setTitleBarOverlay === 'function') {
      try {
        mainWindow.setTitleBarOverlay(getTitleBarOverlay(isDark));
      } catch {
        // ignore if unsupported
      }
    }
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
  const iconFile = getAssetIconPath(process.platform === 'win32' ? 'ico' : 'png') || getAssetIconPath('png');
  const mode = store?.getConfig().app.theme || 'system';
  if (mode === 'light' || mode === 'dark' || mode === 'system') {
    nativeTheme.themeSource = mode;
  }
  const isDark = resolveTheme(mode) === 'dark';
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1020,
    minHeight: 660,
    title: 'Agent One',
    titleBarStyle: 'hidden',
    ...(process.platform !== 'darwin' ? { titleBarOverlay: getTitleBarOverlay(isDark) } : {}),
    autoHideMenuBar: process.platform !== 'darwin',
    ...(iconFile ? { icon: iconFile } : {}),
    backgroundColor: isDark ? '#090d16' : '#edf2fa',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (process.platform !== 'darwin') {
    win.setMenuBarVisibility(false);
    win.setMenu(null);
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (!app.isPackaged && process.env.VITE_DEV_SERVER_URL) {
      if (url.startsWith(process.env.VITE_DEV_SERVER_URL)) return;
    }
    if (url.startsWith('file://')) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    void win.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    void win.loadFile(path.join(__dirname, '..', '..', 'dist', 'index.html'));
  }

  win.on('close', (event) => {
    if (!isQuitting && store?.getConfig().app.minimizeToTray && tray) {
      event.preventDefault();
      win.hide();
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  return win;
}

function updateTrayMenu(): void {
  if (!tray || !orchestrator || !store) return;
  const st = orchestrator.getStatus();
  const menu = Menu.buildFromTemplate([
    {
      label: `Agent One（${st.issueCount} 缺陷 · MCP ${st.mcpListening ? '就绪' : '离线'}）`,
      enabled: false,
    },
    { type: 'separator' },
    { label: '打开工作台', click: () => showAndFocusMainWindow() },
    {
      label: st.checking ? '正在同步缺陷...' : '立即同步全部来源',
      enabled: !st.checking,
      click: () => void orchestrator?.checkNow(),
    },
    {
      label: st.running ? '暂停定时监控' : '开启定时监控',
      click: () => {
        orchestrator?.toggleMonitor(!st.running);
        updateTrayMenu();
      },
    },
    { type: 'separator' },
    {
      label: '退出 Agent One',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(
    `Agent One — ${st.running ? '监控运行中' : '监控已暂停'} · MCP ${st.mcpListening ? '就绪' : '离线'}`,
  );
}

function createTray(): void {
  if (tray || smokeExitMs > 0) return;
  const iconPath = getAssetIconPath('png') || getAssetIconPath('ico');
  if (!iconPath) return;
  try {
    const img = nativeImage.createFromPath(iconPath);
    if (img.isEmpty()) return;
    tray = new Tray(img.resize({ width: 16, height: 16 }));
    tray.on('double-click', () => showAndFocusMainWindow());
    updateTrayMenu();
  } catch {
    // ignore tray failure on headless environments
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle('agenti:getSnapshot', () => orchestrator?.getSnapshot());
  ipcMain.handle('agenti:getResolvedTheme', () =>
    resolveTheme(store?.getConfig().app.theme || 'system'),
  );
  ipcMain.handle('agenti:saveConfig', async (e, nextConfig: AppConfig) => {
    assertTrustedSender(e);
    if (!store) return { ok: false, error: 'Store unavailable' };
    const saved = store.saveConfig(nextConfig);
    if (process.platform === 'win32' || process.platform === 'darwin') {
      try {
        app.setLoginItemSettings({ openAtLogin: Boolean(saved.app.openAtLogin) });
      } catch {
        // ignore in unsigned dev builds
      }
    }
    await orchestrator?.syncRuntimeServicesWithConfig();
    broadcastTheme(true);
    updateTrayMenu();
    orchestrator?.emitState();
    return { ok: true, config: saved };
  });
  ipcMain.handle('agenti:exportConfig', async (e, options?: { includeSecrets?: boolean }) => {
    assertTrustedSender(e);
    if (!store) return { ok: false, error: 'Store unavailable' };
    try {
      const dateStr = new Date().toISOString().slice(0, 10);
      const res = await dialog.showSaveDialog(mainWindow || BrowserWindow.getFocusedWindow()!, {
        title: '导出 Agent One 配置',
        defaultPath: `agenti-config-${dateStr}.json`,
        filters: [{ name: 'Agent One 配置 (JSON)', extensions: ['json'] }],
      });
      if (res.canceled || !res.filePath) {
        return { ok: true, canceled: true };
      }
      const includeSecrets = options?.includeSecrets !== false;
      const { bundle, summary } = store.exportConfigBundle(includeSecrets);
      fs.writeFileSync(res.filePath, JSON.stringify(bundle, null, 2), 'utf8');
      store.addLog('info', 'system', `已导出配置到 ${res.filePath}`);
      return { ok: true, filePath: res.filePath, summary };
    } catch (err) {
      return { ok: false, error: (err as Error).message || '导出配置失败' };
    }
  });
  ipcMain.handle('agenti:importConfig', async (e) => {
    assertTrustedSender(e);
    if (!store) return { ok: false, error: 'Store unavailable' };
    try {
      const res = await dialog.showOpenDialog(mainWindow || BrowserWindow.getFocusedWindow()!, {
        title: '导入 Agent One 配置',
        properties: ['openFile'],
        filters: [{ name: 'Agent One 配置 (JSON)', extensions: ['json'] }],
      });
      if (res.canceled || !res.filePaths[0]) {
        return { ok: true, canceled: true };
      }
      const rawText = fs.readFileSync(res.filePaths[0], 'utf8');
      const parsed = JSON.parse(rawText) as unknown;
      const imported = store.importConfigBundle(parsed);
      if (!imported.ok || !imported.config) {
        return imported;
      }
      if (process.platform === 'win32' || process.platform === 'darwin') {
        try {
          app.setLoginItemSettings({ openAtLogin: Boolean(imported.config.app.openAtLogin) });
        } catch {
          // ignore in unsigned dev builds
        }
      }
      await orchestrator?.syncRuntimeServicesWithConfig();
      broadcastTheme(true);
      updateTrayMenu();
      orchestrator?.emitState();
      return { ok: true, filePath: res.filePaths[0], summary: imported.summary, config: imported.config };
    } catch (err) {
      return { ok: false, error: (err as Error).message || '导入配置失败（请确认 JSON 文件有效）' };
    }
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
  ipcMain.handle('agenti:handoffIssue', (e, req) => {
    assertTrustedSender(e);
    return orchestrator!.handoffIssue(req);
  });
  ipcMain.handle('agenti:handoffIssueViaAgent', (e, req) => {
    assertTrustedSender(e);
    return orchestrator!.handoffIssueViaAgent(req);
  });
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
  ipcMain.handle('agenti:startChatTask', (_e, params) => orchestrator!.startChatTask(params));
  ipcMain.handle('agenti:scanWorkspace', (_e, rootDir: string) => orchestrator!.scanWorkspace(rootDir));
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
  ipcMain.handle(
    'agenti:getRepoDiffSummary',
    (_e, workDir: string, baseBranch?: string, baselineDirtyFiles?: Record<string, string>) =>
      getRepoDiffSummary(workDir, baseBranch, baselineDirtyFiles),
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

  // MCP Registration & Autonomous Agent Controls (A/B/C/D)
  ipcMain.handle('agenti:getMcpRegistrationStatus', () =>
    inspectMcpClientRegistrations(orchestrator!.getBridgeScriptPath()),
  );
  ipcMain.handle(
    'agenti:registerMcpClient',
    (_e, client: McpClientRegistrationStatus['client']) => {
      const res = registerMcpClientConfig(client, orchestrator!.getBridgeScriptPath());
      orchestrator?.invalidateMcpStatusesCache();
      orchestrator?.emitState();
      return res;
    },
  );
  ipcMain.handle(
    'agenti:verifyAgentMcp',
    (_e, agentId: string, options?: { autoFix?: boolean }) =>
      orchestrator!.verifyAgentMcp(agentId, options),
  );
  ipcMain.handle('agenti:runServiceWatchNow', () => orchestrator!.runServiceWatchNow());
  ipcMain.handle('agenti:investigateServiceAlert', (_e, alertId: string) =>
    orchestrator!.investigateServiceAlert(alertId),
  );
  ipcMain.handle('agenti:dismissServiceAlert', (_e, alertId: string) =>
    orchestrator!.dismissServiceAlert(alertId),
  );
  ipcMain.handle('agenti:acceptMemorySuggestion', (_e, suggestionId: string) =>
    orchestrator!.acceptMemorySuggestion(suggestionId),
  );
  ipcMain.handle('agenti:dismissMemorySuggestion', (_e, suggestionId: string) =>
    orchestrator!.dismissMemorySuggestion(suggestionId),
  );
  ipcMain.handle('agenti:integrateTaskBranch', (e, params) => {
    assertTrustedSender(e);
    return orchestrator!.integrateTaskBranch(params);
  });
  ipcMain.handle('agenti:cleanupTaskWorktree', (e, params) => {
    assertTrustedSender(e);
    return orchestrator!.cleanupTaskWorktree(params);
  });
  ipcMain.handle('agenti:escalateTaskToFix', (e, params) => {
    assertTrustedSender(e);
    return orchestrator!.escalateTaskToFix(params);
  });
  ipcMain.handle('agenti:runDeployPlan', (e, params) => {
    assertTrustedSender(e);
    return orchestrator!.runDeployPlan(params || {});
  });
  ipcMain.handle('agenti:searchSimilarCases', (_e, params) => ({
    ok: true,
    hits: orchestrator!.searchSimilarCases(params),
  }));

  // OS Helpers & Logs
  ipcMain.handle('agenti:openPath', async (e, targetPath: string) => {
    assertTrustedSender(e);
    if (isAllowedOpenPath(targetPath)) {
      await shell.openPath(path.resolve(targetPath.trim()));
    }
  });
  ipcMain.handle('agenti:openExternal', async (e, url: string) => {
    assertTrustedSender(e);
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
  ipcMain.handle('agenti:toastApproveRequest', async (_e, approvalId: string, userNote?: string) => {
    toastManager.hide();
    return orchestrator!.approveRequest(approvalId, userNote);
  });
  ipcMain.handle('agenti:toastRejectRequest', async (_e, approvalId: string, userNote?: string) => {
    toastManager.hide();
    return orchestrator!.rejectRequest(approvalId, userNote);
  });
  ipcMain.handle('agenti:toastInvestigateServiceAlert', async (_e, alertId: string) => {
    toastManager.hide();
    const res = await orchestrator!.investigateServiceAlert(alertId);
    if (res.ok && res.task) {
      showAndFocusMainWindow();
      mainWindow?.webContents.send('agenti:focusTask', res.task.id);
    }
    return { ok: res.ok, error: res.error };
  });
  ipcMain.handle(
    'agenti:toastRollbackServiceAlert',
    async (_e, serviceId: string, alertId: string) => {
      toastManager.hide();
      const svc = store!.getConfig().services.find((s) => s.id === serviceId);
      if (!svc) return { ok: false, error: `未找到服务: ${serviceId}` };
      const res = await orchestrator!.rollbackService({ service: svc, latest: true });
      if (res.ok) {
        orchestrator!.dismissServiceAlert(alertId);
      }
      return { ok: res.ok, summary: res.summary, error: res.ok ? undefined : res.summary };
    },
  );
}

// Set name & userData BEFORE requestSingleInstanceLock() so Electron creates its lockfile
// inside %APPDATA%\Agent One instead of creating/locking the legacy %APPDATA%\Agenti folder.
app.setName('Agent One');
const useCustomUserDataFlag = smokeExitMs > 0 || app.commandLine.hasSwitch('user-data-dir');
const appDataDir = app.getPath('appData');
const nextUserDir = path.join(appDataDir, 'Agent One');
const legacyUserDir = path.join(appDataDir, 'Agenti');
if (!useCustomUserDataFlag) {
  app.setPath('userData', nextUserDir);
}

const gotLock = smokeExitMs > 0 ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  if (!useCustomUserDataFlag) {
    try {
      const targetData = path.join(nextUserDir, 'agent-one-data.json');
      const legacyData = path.join(legacyUserDir, 'agenti-data.json');
      if (fs.existsSync(legacyUserDir) && !fs.existsSync(targetData) && fs.existsSync(legacyData)) {
        fs.mkdirSync(nextUserDir, { recursive: true });
        // Copy Chromium Local State FIRST so safeStorage (os_crypt AES key) decrypts all migrated secrets cleanly
        const legacyLocalState = path.join(legacyUserDir, 'Local State');
        const targetLocalState = path.join(nextUserDir, 'Local State');
        if (fs.existsSync(legacyLocalState) && !fs.existsSync(targetLocalState)) {
          fs.copyFileSync(legacyLocalState, targetLocalState);
        }
        fs.copyFileSync(legacyData, targetData);
        const legacyCache = path.join(legacyUserDir, 'agent-models-cache.json');
        const targetCache = path.join(nextUserDir, 'agent-models-cache.json');
        if (fs.existsSync(legacyCache) && !fs.existsSync(targetCache)) {
          fs.copyFileSync(legacyCache, targetCache);
        }
        const legacyMedia = path.join(legacyUserDir, 'media-cache');
        const targetMedia = path.join(nextUserDir, 'media-cache');
        if (fs.existsSync(legacyMedia) && !fs.existsSync(targetMedia)) {
          fs.cpSync(legacyMedia, targetMedia, { recursive: true });
        }
      }
    } catch {
      // Non-fatal: keep legacy %APPDATA%/Agenti untouched as backup
    }
  }
  if (smokeExitMs <= 0) {
    app.on('second-instance', () => showAndFocusMainWindow());
  }

  void app.whenReady().then(async () => {
    store = new AppStore();
    configureAgentCacheDir(store.getUserDataDir());
    const devRepoRoot = path.resolve(__dirname, '..', '..');

    nativeTheme.on('updated', () => broadcastTheme());

    orchestrator = new AgentiOrchestrator(
      store,
      {
        onStateUpdated: (snapshot) => {
          updateTrayMenu();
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
        onServiceAlert: (alert) => {
          const cfg = store!.getConfig();
          const suspectHint = alert.suspectIssueExternalId
            ? ` · 疑似与 #${alert.suspectIssueExternalId} 刚发版有关`
            : '';
          toastManager.show({
            id: `svc-alert-${alert.id}-${Date.now()}`,
            kind: 'service_alert',
            title: `服务异常告警：${alert.serviceName}`,
            subtitle: `${alert.status === 'stopped' ? '已停止' : '状态异常'}${suspectHint} · ${alert.summary}`,
            durationSeconds: 0,
            playSound: cfg.toast.playSound,
            theme: resolveTheme(cfg.app.theme),
            events: [],
            serviceAlertEvent: {
              alertId: alert.id,
              serviceId: alert.serviceId,
              serviceName: alert.serviceName,
              status: alert.status,
              summary: alert.summary,
              errorHighlight: alert.errorHighlight,
              suspectTaskId: alert.suspectTaskId,
              suspectIssueExternalId: alert.suspectIssueExternalId,
              suspectBackupName: alert.suspectBackupName,
            },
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
              options: approval.preview.options,
            },
          });
        },
        onApprovalUpdated: (approval) => {
          toastManager.updateIfCurrent(`apr-${approval.id}`, {
            approvalEvent: {
              approvalId: approval.id,
              taskId: approval.taskId,
              kind: approval.kind,
              title: approval.title,
              reason: approval.reason,
              services: approval.preview.services,
              files: approval.preview.files,
              options: approval.preview.options,
            },
          });
        },
        onTaskFinished: (task) => {
          const cfg = store!.getConfig();
          if (!cfg.toast.notifyOnTaskFinished) return;
          // 主窗口正在前台聚焦时不再弹桌面浮窗遮挡当前对话，仅在后台/最小化时提醒
          if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused()) {
            return;
          }
          const isChat = task.issueKey.startsWith('chat:');
          toastManager.show({
            id: `task-${task.id}-${Date.now()}`,
            kind: 'task',
            title: isChat
              ? task.status === 'completed'
                ? 'Agent 已回复'
                : 'Agent 执行失败'
              : task.status === 'completed'
                ? 'AI 交付任务已完成'
                : 'AI 交付任务失败',
            subtitle: isChat ? `${task.agentName} · Agent 对话` : `${task.agentName} · #${task.externalId}`,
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
    createTray();
    mainWindow = createMainWindow();

    if (smokeExitMs > 0) {
      setTimeout(() => {
        isQuitting = true;
        app.quit();
      }, smokeExitMs);
    }
  });

  app.on('before-quit', () => {
    isQuitting = true;
    tray?.destroy();
    tray = null;
    toastManager.destroy();
    void orchestrator?.shutdown();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && (isQuitting || !store?.getConfig().app.minimizeToTray || !tray)) {
      app.quit();
    }
  });
}
