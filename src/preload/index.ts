import { contextBridge, ipcRenderer } from 'electron';
import type {
  AgentHealthStatus,
  AgentiApi,
  AgentiSnapshot,
  DeployStreamLogPayload,
  ResolvedTheme,
  ToastPayload,
} from '../shared/types';

const api: AgentiApi = {
  platform: process.platform,
  getSnapshot: () => ipcRenderer.invoke('agenti:getSnapshot'),
  getResolvedTheme: () => ipcRenderer.invoke('agenti:getResolvedTheme'),
  onThemeChanged: (cb: (theme: ResolvedTheme) => void) => {
    const h = (_e: Electron.IpcRendererEvent, theme: ResolvedTheme) => cb(theme);
    ipcRenderer.on('agenti:themeUpdated', h);
    return () => ipcRenderer.removeListener('agenti:themeUpdated', h);
  },
  saveConfig: (config) => ipcRenderer.invoke('agenti:saveConfig', config),
  exportConfig: (options) => ipcRenderer.invoke('agenti:exportConfig', options),
  importConfig: () => ipcRenderer.invoke('agenti:importConfig'),
  testSource: (source) => ipcRenderer.invoke('agenti:testSource', source),
  getSourceUsers: (params) => ipcRenderer.invoke('agenti:getSourceUsers', params),
  checkNow: () => ipcRenderer.invoke('agenti:checkNow'),
  toggleMonitor: (enabled) => ipcRenderer.invoke('agenti:toggleMonitor', enabled),
  getIssueDetail: (issueKey) => ipcRenderer.invoke('agenti:getIssueDetail', issueKey),
  parkIssue: (params) => ipcRenderer.invoke('agenti:parkIssue', params),
  unparkIssue: (issueKey) => ipcRenderer.invoke('agenti:unparkIssue', issueKey),
  getIssueWorkflowMeta: (params) => ipcRenderer.invoke('agenti:getIssueWorkflowMeta', params),
  handoffIssue: (params) => ipcRenderer.invoke('agenti:handoffIssue', params),
  handoffIssueViaAgent: (params) => ipcRenderer.invoke('agenti:handoffIssueViaAgent', params),
  setDefaultWorkflowAssignee: (params) => ipcRenderer.invoke('agenti:setDefaultWorkflowAssignee', params),
  saveRoleAssignee: (params) => ipcRenderer.invoke('agenti:saveRoleAssignee', params),
  deleteRoleAssignee: (params) => ipcRenderer.invoke('agenti:deleteRoleAssignee', params),
  dispatchIssue: (params) => ipcRenderer.invoke('agenti:dispatchIssue', params),
  startChatTask: (params) => ipcRenderer.invoke('agenti:startChatTask', params),
  scanWorkspace: (rootDir) => ipcRenderer.invoke('agenti:scanWorkspace', rootDir),
  refreshTask: (taskId) => ipcRenderer.invoke('agenti:refreshTask', taskId),
  continueTaskWithAgent: (params) => ipcRenderer.invoke('agenti:continueTaskWithAgent', params),
  stopTask: (taskId) => ipcRenderer.invoke('agenti:stopTask', taskId),
  deleteTask: (taskId) => ipcRenderer.invoke('agenti:deleteTask', taskId),
  clearTasks: () => ipcRenderer.invoke('agenti:clearTasks'),
  openInAgent: (taskId) => ipcRenderer.invoke('agenti:openInAgent', taskId),
  approveRequest: (params) => ipcRenderer.invoke('agenti:approveRequest', params),
  rejectRequest: (params) => ipcRenderer.invoke('agenti:rejectRequest', params),
  dismissApproval: (params) => ipcRenderer.invoke('agenti:dismissApproval', params),
  detectImpact: (params) => ipcRenderer.invoke('agenti:detectImpact', params),
  getDependencyGraph: () => ipcRenderer.invoke('agenti:getDependencyGraph'),
  testServerConnection: (server) => ipcRenderer.invoke('agenti:testServerConnection', server),
  syncStartShServices: (params) => ipcRenderer.invoke('agenti:syncStartShServices', params),
  inspectService: (serviceId) => ipcRenderer.invoke('agenti:inspectService', serviceId),
  dryRunDeploy: (serviceId) => ipcRenderer.invoke('agenti:dryRunDeploy', serviceId),
  runDeploy: (params) => ipcRenderer.invoke('agenti:runDeploy', params),
  listServiceBackups: (serviceId) => ipcRenderer.invoke('agenti:listServiceBackups', serviceId),
  rollbackService: (params) => ipcRenderer.invoke('agenti:rollbackService', params),
  checkServiceStatus: (serviceId) => ipcRenderer.invoke('agenti:checkServiceStatus', serviceId),
  fetchServiceLogs: (params) => ipcRenderer.invoke('agenti:fetchServiceLogs', params),
  listGitBranches: (repoPath) => ipcRenderer.invoke('agenti:listGitBranches', repoPath),
  getRepoDiffSummary: (workDir, baseBranch, baselineDirtyFiles) =>
    ipcRenderer.invoke('agenti:getRepoDiffSummary', workDir, baseBranch, baselineDirtyFiles),
  getRepoFileDiff: (params) => ipcRenderer.invoke('agenti:getRepoFileDiff', params),
  checkAgentsHealth: (agents, options) =>
    ipcRenderer.invoke('agenti:checkAgentsHealth', agents, options),
  testLlmConnection: (llm) => ipcRenderer.invoke('agenti:testLlmConnection', llm),
  resetLlmUsage: () => ipcRenderer.invoke('agenti:resetLlmUsage'),
  polishHandoffNote: (params) => ipcRenderer.invoke('agenti:polishHandoffNote', params),
  onAgentHealthUpdated: (cb: (items: AgentHealthStatus[]) => void) => {
    const h = (_e: Electron.IpcRendererEvent, items: AgentHealthStatus[]) => cb(items);
    ipcRenderer.on('agenti:agentHealthUpdated', h);
    return () => ipcRenderer.removeListener('agenti:agentHealthUpdated', h);
  },
  getMcpRegistrationStatus: () => ipcRenderer.invoke('agenti:getMcpRegistrationStatus'),
  registerMcpClient: (client) => ipcRenderer.invoke('agenti:registerMcpClient', client),
  verifyAgentMcp: (agentId, options) => ipcRenderer.invoke('agenti:verifyAgentMcp', agentId, options),
  runServiceWatchNow: () => ipcRenderer.invoke('agenti:runServiceWatchNow'),
  investigateServiceAlert: (alertId) => ipcRenderer.invoke('agenti:investigateServiceAlert', alertId),
  dismissServiceAlert: (alertId) => ipcRenderer.invoke('agenti:dismissServiceAlert', alertId),
  acceptMemorySuggestion: (suggestionId) => ipcRenderer.invoke('agenti:acceptMemorySuggestion', suggestionId),
  dismissMemorySuggestion: (suggestionId) => ipcRenderer.invoke('agenti:dismissMemorySuggestion', suggestionId),
  integrateTaskBranch: (params) => ipcRenderer.invoke('agenti:integrateTaskBranch', params),
  cleanupTaskWorktree: (params) => ipcRenderer.invoke('agenti:cleanupTaskWorktree', params),
  escalateTaskToFix: (params) => ipcRenderer.invoke('agenti:escalateTaskToFix', params),
  runDeployPlan: (params) => ipcRenderer.invoke('agenti:runDeployPlan', params),
  openPath: (targetPath) => ipcRenderer.invoke('agenti:openPath', targetPath),
  openExternal: (url) => ipcRenderer.invoke('agenti:openExternal', url),
  selectFolder: () => ipcRenderer.invoke('agenti:selectFolder'),
  selectFile: () => ipcRenderer.invoke('agenti:selectFile'),
  clearLogs: () => ipcRenderer.invoke('agenti:clearLogs'),
  onStateUpdated: (cb: (snapshot: AgentiSnapshot) => void) => {
    const h = (_e: Electron.IpcRendererEvent, snapshot: AgentiSnapshot) => cb(snapshot);
    ipcRenderer.on('agenti:stateUpdated', h);
    return () => ipcRenderer.removeListener('agenti:stateUpdated', h);
  },
  onDeployLog: (cb: (payload: DeployStreamLogPayload) => void) => {
    const h = (_e: Electron.IpcRendererEvent, payload: DeployStreamLogPayload) => cb(payload);
    ipcRenderer.on('agenti:deployLog', h);
    return () => ipcRenderer.removeListener('agenti:deployLog', h);
  },
  onFocusIssue: (cb: (issueKey: string) => void) => {
    const h = (_e: Electron.IpcRendererEvent, issueKey: string) => cb(issueKey);
    ipcRenderer.on('agenti:focusIssue', h);
    return () => ipcRenderer.removeListener('agenti:focusIssue', h);
  },
  onFocusTask: (cb: (taskId: string) => void) => {
    const h = (_e: Electron.IpcRendererEvent, taskId: string) => cb(taskId);
    ipcRenderer.on('agenti:focusTask', h);
    return () => ipcRenderer.removeListener('agenti:focusTask', h);
  },
  // Toast Window
  onToastPayload: (cb: (payload: ToastPayload) => void) => {
    const h = (_e: Electron.IpcRendererEvent, payload: ToastPayload) => cb(payload);
    ipcRenderer.on('agenti:toastPayload', h);
    return () => ipcRenderer.removeListener('agenti:toastPayload', h);
  },
  toastReady: () => ipcRenderer.send('agenti:toastReady'),
  toastClose: () => ipcRenderer.send('agenti:toastClose'),
  toastSetPaused: (paused) => ipcRenderer.send('agenti:toastSetPaused', paused),
  toastOpenIssue: (issueKey) => ipcRenderer.send('agenti:toastOpenIssue', issueKey),
  toastOpenTask: (taskId) => ipcRenderer.send('agenti:toastOpenTask', taskId),
  toastDispatchIssue: (issueKey) => ipcRenderer.invoke('agenti:toastDispatchIssue', issueKey),
  toastParkIssue: (issueKey) => ipcRenderer.invoke('agenti:toastParkIssue', issueKey),
  toastApproveRequest: (approvalId, userNote) =>
    ipcRenderer.invoke('agenti:toastApproveRequest', approvalId, userNote),
  toastRejectRequest: (approvalId, userNote) =>
    ipcRenderer.invoke('agenti:toastRejectRequest', approvalId, userNote),
  toastDismissApproval: (approvalId, userNote) =>
    ipcRenderer.invoke('agenti:toastDismissApproval', approvalId, userNote),
  toastInvestigateServiceAlert: (alertId) =>
    ipcRenderer.invoke('agenti:toastInvestigateServiceAlert', alertId),
  toastRollbackServiceAlert: (serviceId, alertId) =>
    ipcRenderer.invoke('agenti:toastRollbackServiceAlert', serviceId, alertId),
};

contextBridge.exposeInMainWorld('agenti', api);
