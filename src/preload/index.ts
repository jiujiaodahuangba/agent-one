import { contextBridge, ipcRenderer } from 'electron';
import type { AgentiApi, AgentiSnapshot } from '../shared/types';

const api: AgentiApi = {
  platform: process.platform,
  getSnapshot: () => ipcRenderer.invoke('agenti:getSnapshot'),
  getResolvedTheme: () => ipcRenderer.invoke('agenti:getResolvedTheme'),
  saveConfig: (config) => ipcRenderer.invoke('agenti:saveConfig', config),
  importLegacyConfigs: () => ipcRenderer.invoke('agenti:importLegacyConfigs'),
  checkNow: () => ipcRenderer.invoke('agenti:checkNow'),
  toggleMonitor: (enabled) => ipcRenderer.invoke('agenti:toggleMonitor', enabled),
  getIssueDetail: (issueKey) => ipcRenderer.invoke('agenti:getIssueDetail', issueKey),
  getIssueWorkflowMeta: (params) => ipcRenderer.invoke('agenti:getIssueWorkflowMeta', params),
  handoffIssue: (params) => ipcRenderer.invoke('agenti:handoffIssue', params),
  dispatchIssue: (params) => ipcRenderer.invoke('agenti:dispatchIssue', params),
  approveRequest: (params) => ipcRenderer.invoke('agenti:approveRequest', params),
  rejectRequest: (params) => ipcRenderer.invoke('agenti:rejectRequest', params),
  detectImpact: (params) => ipcRenderer.invoke('agenti:detectImpact', params),
  inspectService: (serviceId) => ipcRenderer.invoke('agenti:inspectService', serviceId),
  dryRunDeploy: (serviceId) => ipcRenderer.invoke('agenti:dryRunDeploy', serviceId),
  runDeploy: (params) => ipcRenderer.invoke('agenti:runDeploy', params),
  listServiceBackups: (serviceId) => ipcRenderer.invoke('agenti:listServiceBackups', serviceId),
  rollbackService: (params) => ipcRenderer.invoke('agenti:rollbackService', params),
  checkServiceStatus: (serviceId) => ipcRenderer.invoke('agenti:checkServiceStatus', serviceId),
  fetchServiceLogs: (params) => ipcRenderer.invoke('agenti:fetchServiceLogs', params),
  getMcpRegistrationStatus: () => ipcRenderer.invoke('agenti:getMcpRegistrationStatus'),
  onStateUpdated: (cb: (snapshot: AgentiSnapshot) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, snapshot: AgentiSnapshot) => cb(snapshot);
    ipcRenderer.on('agenti:stateUpdated', handler);
    return () => ipcRenderer.removeListener('agenti:stateUpdated', handler);
  },
};

contextBridge.exposeInMainWorld('agenti', api);
