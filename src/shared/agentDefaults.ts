import type { AgentConfig } from './types';

export function createDefaultAgents(): AgentConfig[] {
  return [
    {
      id: 'agent-t3',
      name: 'T3 Code',
      kind: 't3',
      enabled: true,
      cliPath: '',
      model: '',
      t3Provider: '',
    },
    {
      id: 'agent-codex',
      name: 'OpenAI Codex',
      kind: 'codex',
      enabled: true,
      cliPath: '',
      model: '',
      codexSandbox: 'workspace-write',
    },
    {
      id: 'agent-antigravity',
      name: 'Antigravity',
      kind: 'antigravity',
      enabled: true,
      cliPath: '',
      model: '',
      agyMode: 'accept-edits',
    },
    {
      id: 'agent-codebuddy',
      name: 'CodeBuddy CLI',
      kind: 'codebuddy',
      enabled: true,
      cliPath: '',
      model: '',
      codebuddyPermissionMode: 'acceptEdits',
    },
    {
      id: 'agent-claude',
      name: 'Claude Code',
      kind: 'claude',
      enabled: true,
      cliPath: '',
      model: '',
      claudePermissionMode: 'acceptEdits',
    },
  ];
}
