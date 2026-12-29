import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentConfig } from '../../shared/types';

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function findCommandInPath(cmd: string): string | null {
  if (!cmd) return null;
  if (path.isAbsolute(cmd)) {
    return fs.existsSync(cmd) ? cmd : null;
  }
  if (process.platform === 'win32') {
    const res = spawnSync('where.exe', [cmd], { windowsHide: true, encoding: 'utf8' });
    if (res.status === 0 && res.stdout) {
      const candidates = res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const winExec = candidates.find((p) => /\.(exe|cmd|bat|com)$/i.test(p));
      if (winExec) return winExec;
      if (candidates[0]) return candidates[0];
    }
    return null;
  }
  const res = spawnSync('which', [cmd], { encoding: 'utf8' });
  return res.status === 0 && res.stdout ? res.stdout.trim().split(/\r?\n/)[0] : null;
}

export function resolveAgentCliPath(agent: Pick<AgentConfig, 'kind' | 'cliPath' | 'customCommand'>): string {
  const custom = (agent.cliPath || '').trim();
  if (custom) return custom;

  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

  if (agent.kind === 't3') {
    const p = path.join(home, '.t3', 'bin', 't3.cmd');
    return process.platform === 'win32' && fs.existsSync(p) ? p : 't3';
  }
  if (agent.kind === 'codex') {
    const p = path.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
    return process.platform === 'win32' && fs.existsSync(p) ? p : 'codex';
  }
  if (agent.kind === 'antigravity') {
    const p = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    return process.platform === 'win32' && fs.existsSync(p) ? p : 'agy';
  }
  if (agent.kind === 'codebuddy') {
    const inPath = findCommandInPath('codebuddy');
    if (inPath) return inPath;
    if (process.platform === 'win32') {
      const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
      const candidates = [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'codebuddy.cmd'),
        path.join(appData, 'npm', 'codebuddy.cmd'),
      ];
      for (const p of candidates) {
        if (fs.existsSync(p)) return p;
      }
    }
    return 'codebuddy';
  }
  if (agent.kind === 'claude') {
    if (process.platform === 'win32') {
      const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
      const candidates = [
        path.join(home, '.local', 'bin', 'claude.exe'),
        path.join(appData, 'npm', 'claude.cmd'),
      ];
      for (const p of candidates) {
        if (fs.existsSync(p)) return p;
      }
    }
    return findCommandInPath('claude') || 'claude';
  }
  const raw = (agent.customCommand || '').trim();
  return raw ? findCommandInPath(raw) || raw : '';
}

export function parseExtraArgs(raw?: string): string[] {
  if (!raw || !raw.trim()) return [];
  const matches = raw.trim().match(/(?:[^\s"]+|"[^"]*")+/g);
  return matches ? matches.map((s) => s.replace(/^"|"$/g, '')) : [];
}

const CMD_META_RE = /([()%!^"<>&|])/g;

function escapeCmdMeta(value: string): string {
  return value.replace(CMD_META_RE, '^$1');
}

function escapeCmdCommand(cmd: string): string {
  return String(cmd).replace(/[\r\n]+/g, ' ').replace(/([()%!^"<>&| ])/g, '^$1');
}

function escapeCmdArg(arg: string, doubleEscapeMeta: boolean): string {
  let safe = String(arg).replace(/[\r\n]+/g, ' ');
  safe = safe.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  safe = `"${safe}"`;
  safe = escapeCmdMeta(safe);
  if (doubleEscapeMeta) safe = escapeCmdMeta(safe);
  return safe;
}

export function killProcessTree(child: ReturnType<typeof spawn>): void {
  if (!child.pid) {
    try {
      child.kill();
    } catch {
      // ignore
    }
    return;
  }
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      // ignore
    }
  }
  try {
    child.kill();
  } catch {
    // ignore
  }
}

export function spawnCommand(
  bin: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdinText?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    preserveWhitespace?: boolean;
    onChunk?: (text: string) => void;
  } = {},
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 600_000;
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('TASK_ABORTED'));
      return;
    }

    const isWin = process.platform === 'win32';
    const resolvedBin =
      isWin && !path.isAbsolute(bin) && !/\.(exe|com)$/i.test(bin)
        ? findCommandInPath(bin) || bin
        : bin;
    const isCmdBatch = isWin && /\.(cmd|bat)$/i.test(resolvedBin);
    const needsCmd =
      isCmdBatch || (isWin && !path.isAbsolute(resolvedBin) && !/\.(exe|com)$/i.test(resolvedBin));

    const mergedEnv = options.env ? { ...process.env, ...options.env } : process.env;
    const cmdCommandPart = isCmdBatch
      ? escapeCmdCommand(resolvedBin)
      : `"${String(resolvedBin).replace(/[\r\n"]+/g, '')}"`;

    const child = needsCmd
      ? spawn(
          'cmd.exe',
          [
            '/d',
            '/v:off',
            '/s',
            '/c',
            `"${[cmdCommandPart, ...args.map((a) => escapeCmdArg(a, isCmdBatch))].join(' ')}"`,
          ],
          {
            cwd: options.cwd,
            env: mergedEnv,
            windowsHide: true,
            windowsVerbatimArguments: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        )
      : spawn(resolvedBin, args, {
          cwd: options.cwd,
          env: mergedEnv,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (!settled) {
        settled = true;
        cleanup();
        killProcessTree(child);
        reject(new Error('TASK_ABORTED'));
      }
    };

    if (options.signal) options.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        killProcessTree(child);
        reject(new Error(`命令执行超时（${Math.round(timeoutMs / 1000)}s）`));
      }
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      options.onChunk?.(chunk);
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
      options.onChunk?.(chunk);
    });

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    });

    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve({
          code: code ?? -1,
          stdout: options.preserveWhitespace ? stdout : stdout.trim(),
          stderr: stderr.trim(),
        });
      }
    });

    if (options.stdinText !== undefined) {
      child.stdin.write(options.stdinText, 'utf8');
    }
    child.stdin.end();
  });
}
