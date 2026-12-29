import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface RunCommandOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  useShell?: boolean;
  signal?: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export interface RunCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function decodeProcessOutput(chunk: Buffer): string {
  const utf8Text = chunk.toString('utf8');
  if (!utf8Text.includes('\uFFFD')) return utf8Text;
  if (process.platform === 'win32') {
    try {
      return new TextDecoder('gb18030').decode(chunk);
    } catch {
      return utf8Text;
    }
  }
  return utf8Text;
}

export function sanitizeSecrets(text: string, secrets: Array<string | undefined>): string {
  let result = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      result = result.split(secret).join('******');
    }
  }
  return result;
}

export function normalizeToLf(content: string): string {
  return content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function formatTime(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function formatFileTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function normalizeRemotePath(input: string): string {
  const cleaned = input.trim().replace(/\\/g, '/');
  if (!cleaned) return '';
  if (cleaned === '/') return '/';
  return cleaned.replace(/\/+$/, '');
}

export function remoteDirname(remotePath: string): string {
  return path.posix.dirname(normalizeRemotePath(remotePath));
}

export function remoteBasename(remotePath: string): string {
  return path.posix.basename(normalizeRemotePath(remotePath));
}

export function assertValidContainerName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('请填写目标 Docker 容器名称或 ID');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(trimmed)) {
    throw new Error(`容器名称包含非法字符: ${trimmed}`);
  }
  return trimmed;
}

export function assertValidServiceName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('请填写目标服务名称');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(trimmed)) {
    throw new Error(`服务名称包含非法字符: ${trimmed}`);
  }
  return trimmed;
}

export function assertValidRemotePath(value: string, label: string): string {
  const normalized = normalizeRemotePath(value);
  if (!normalized || !normalized.startsWith('/')) {
    throw new Error(`${label} 必须是有效的 Linux 绝对路径（以 / 开头）`);
  }
  return normalized;
}

export function splitCommandArgs(input: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (const ch of input.trim()) {
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) args.push(current);
  return args;
}

function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

export function runLocalCommand(options: RunCommandOptions): Promise<RunCommandResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('操作已取消'));
      return;
    }

    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      shell: Boolean(options.useShell),
      windowsHide: true,
    });

    let stdoutAll = '';
    let stderrAll = '';
    let stdoutPending = '';
    let stderrPending = '';
    let aborted = false;

    const flushLines = (
      pending: string,
      chunk: string,
      handler?: (line: string) => void,
    ): string => {
      const merged = pending + chunk;
      const parts = merged.split(/\r?\n/);
      const tail = parts.pop() ?? '';
      if (handler) {
        for (const line of parts) {
          if (line.length > 0) handler(line);
        }
      }
      return tail;
    };

    const onAbort = () => {
      aborted = true;
      killProcessTree(child);
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (buf: Buffer) => {
      const text = decodeProcessOutput(buf);
      stdoutAll += text;
      stdoutPending = flushLines(stdoutPending, text, options.onStdoutLine);
    });

    child.stderr?.on('data', (buf: Buffer) => {
      const text = decodeProcessOutput(buf);
      stderrAll += text;
      stderrPending = flushLines(stderrPending, text, options.onStderrLine);
    });

    child.on('error', (err) => {
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
      if (stdoutPending.trim() && options.onStdoutLine) options.onStdoutLine(stdoutPending.trim());
      if (stderrPending.trim() && options.onStderrLine) options.onStderrLine(stderrPending.trim());
      if (aborted) {
        reject(new Error('操作已取消'));
        return;
      }
      resolve({ code: code ?? -1, stdout: stdoutAll, stderr: stderrAll });
    });
  });
}

export function computeLocalMd5(filePath: string): Promise<{ md5: string; sizeBytes: number }> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5');
    let sizeBytes = 0;
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => {
      sizeBytes += chunk.length;
      hash.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve({ md5: hash.digest('hex'), sizeBytes }));
  });
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('操作已取消'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('操作已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Pack a local directory into a .tar.gz archive using system `tar` (built into Windows 10/11, macOS, Linux).
 */
export async function archiveDirectoryToTarGz(params: {
  sourceDir: string;
  archivePrefix: string;
  excludes?: string[];
  signal?: AbortSignal;
}): Promise<{ archivePath: string; fileName: string; md5: string; sizeBytes: number }> {
  const absSource = path.resolve(params.sourceDir);
  if (!fs.existsSync(absSource) || !fs.statSync(absSource).isDirectory()) {
    throw new Error(`待打包产物目录不存在: ${absSource}`);
  }
  const safePrefix = params.archivePrefix.replace(/[^a-zA-Z0-9._-]/g, '-');
  const fileName = `${safePrefix}-${formatFileTimestamp()}.tar.gz`;
  const tempRoot = path.join(os.tmpdir(), 'agenti-artifacts');
  fs.mkdirSync(tempRoot, { recursive: true });
  const archivePath = path.join(tempRoot, fileName);

  const tarArgs: string[] = [];
  for (const ex of params.excludes || []) {
    tarArgs.push(`--exclude=${ex}`);
  }
  tarArgs.push('-czf', archivePath, '-C', absSource, '.');

  const res = await runLocalCommand({
    command: 'tar',
    args: tarArgs,
    signal: params.signal,
  });
  if (res.code !== 0 || !fs.existsSync(archivePath)) {
    throw new Error(`打包归档失败 (tar 退出码 ${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
  }
  const { md5, sizeBytes } = await computeLocalMd5(archivePath);
  return { archivePath, fileName, md5, sizeBytes };
}
