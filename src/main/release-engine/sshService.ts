import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, type ConnectConfig, type SFTPWrapper } from 'ssh2';
import type {
  BackupEntry,
  ServerConnectionConfig,
  StartShServiceItem,
  UploadProgress,
} from '../../shared/types';
import {
  assertValidContainerName,
  assertValidRemotePath,
  decodeProcessOutput,
  normalizeToLf,
  remoteBasename,
  shellQuote,
} from './utils';

export function parseStartShServices(scriptText: string): StartShServiceItem[] {
  const match = scriptText.match(/^\s*SERVICES=\(([\s\S]*?)^\s*\)/m);
  if (!match) return [];

  const items: StartShServiceItem[] = [];
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const quoted = line.match(/^"([^"]+)"/) ?? line.match(/^'([^']+)'/);
    if (!quoted) continue;
    const [name = '', jar = '', portStr = '0', env = '', mode = 'managed', args = ''] = quoted[1].split('|');
    if (!name.trim() || !jar.trim()) continue;
    items.push({
      name: name.trim(),
      jar: jar.trim(),
      port: Number(portStr) || 0,
      env: env.trim(),
      mode: mode.trim() || 'managed',
      args: args.trim(),
    });
  }
  return items;
}

export interface ExecRemoteOptions {
  command: string;
  signal?: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export interface ExecRemoteResult {
  code: number;
  stdout: string;
  stderr: string;
}

const SSH_IGNORED_FILES = new Set([
  'known_hosts',
  'known_hosts.old',
  'config',
  'authorized_keys',
  'authorized_keys2',
  'environment',
]);

export function scanLocalSshKeys(): Array<{ name: string; path: string }> {
  const sshDir = path.join(os.homedir(), '.ssh');
  if (!fs.existsSync(sshDir)) return [];
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(sshDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: Array<{ name: string; path: string }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (lower.endsWith('.pub') || lower.endsWith('.old') || lower.endsWith('.bak')) continue;
    if (SSH_IGNORED_FILES.has(lower)) continue;
    results.push({ name: entry.name, path: path.join(sshDir, entry.name) });
  }
  return results.sort((a, b) => a.name.localeCompare(b.name));
}

function formatSshConnectError(rawMsg: string): string {
  const msg = rawMsg || '未知错误';
  if (/Encrypted private OpenSSH key detected, but no passphrase/i.test(msg) || /no passphrase given/i.test(msg)) {
    return '检测到该 SSH 私钥已设置口令，请在服务器配置中填写私钥口令（passphrase）后重试。';
  }
  if (/bad decrypt|wrong passphrase|incorrect passphrase|Unsupported key format|error decrypting/i.test(msg)) {
    return `SSH 私钥解密失败，请核对私钥口令是否正确（原始信息: ${msg}）`;
  }
  if (/PuTTY/i.test(msg) || /\.ppk/i.test(msg)) {
    return '当前选择的是 PuTTY (.ppk) 格式私钥，请转换为 OpenSSH 格式后再连接。';
  }
  if (/All configured authentication methods failed/i.test(msg)) {
    return '服务器拒绝了当前 SSH 认证方式，请核对用户名、公钥授权或密码配置。';
  }
  return `SSH 连接失败: ${msg}`;
}

function buildConnectConfig(server: ServerConnectionConfig): ConnectConfig {
  const host = (server.host || '').trim();
  const username = (server.username || '').trim();
  const port = Number(server.port) || 22;

  if (!host) throw new Error('请填写服务器主机 IP 或域名');
  if (!username) throw new Error('请填写 SSH 登录用户名');

  const connConfig: ConnectConfig = {
    host,
    port,
    username,
    readyTimeout: Math.max(5, Number(server.timeoutSec) || 20) * 1000,
    keepaliveInterval: 10000,
    keepaliveCountMax: 3,
  };

  if (server.authType === 'password') {
    if (!server.password) throw new Error('请输入 SSH 登录密码');
    connConfig.password = server.password;
  } else {
    const keyPath = (server.privateKeyPath || '').trim();
    if (!keyPath || !fs.existsSync(keyPath)) {
      throw new Error(`SSH 私钥文件不存在: ${keyPath || '(未选择)'}`);
    }
    if (keyPath.toLowerCase().endsWith('.pub')) {
      throw new Error('选择的是 .pub 公钥文件，请选择对应的私钥文件');
    }
    const keyBuffer = fs.readFileSync(keyPath);
    if (keyBuffer.subarray(0, 64).toString('utf8').includes('PuTTY-User-Key-File')) {
      throw new Error('检测到 PuTTY (.ppk) 格式私钥，请先转换为 OpenSSH / PEM 格式');
    }
    connConfig.privateKey = keyBuffer;
    if (server.privateKeyPassphrase) {
      connConfig.passphrase = server.privateKeyPassphrase;
    }
  }

  return connConfig;
}

export class SshSession {
  private client: Client;
  private sftpCache: SFTPWrapper | null = null;
  private closed = false;

  constructor(private readonly server: ServerConnectionConfig) {
    this.client = new Client();
  }

  connect(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('操作已取消'));
        return;
      }

      let connConfig: ConnectConfig;
      try {
        connConfig = buildConnectConfig(this.server);
      } catch (err) {
        reject(err);
        return;
      }

      let settled = false;
      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        this.close();
        if (!settled) {
          settled = true;
          reject(new Error('操作已取消'));
        }
      };

      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      this.client.once('ready', () => {
        cleanup();
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      this.client.once('error', (err) => {
        cleanup();
        if (!settled) {
          settled = true;
          reject(new Error(formatSshConnectError(err.message)));
        }
      });

      this.client.once('close', () => {
        this.closed = true;
      });

      this.client.connect(connConfig);
    });
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      try {
        this.sftpCache?.end();
      } catch {
        // ignore
      }
      try {
        this.client.end();
      } catch {
        // ignore
      }
    }
  }

  /**
   * Open a TCP forward channel through the SSH server to an intranet host:port
   * (e.g. remote test MySQL / PostgreSQL bound to loopback or Docker network).
   */
  forwardOut(dstHost: string, dstPort: number): Promise<NodeJS.ReadWriteStream> {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error('SSH 会话已关闭，无法建立端口转发隧道'));
        return;
      }
      this.client.forwardOut('127.0.0.1', 0, dstHost, dstPort, (err, stream) => {
        if (err) {
          reject(new Error(`SSH 隧道转发至 ${dstHost}:${dstPort} 失败: ${err.message}`));
          return;
        }
        resolve(stream as unknown as NodeJS.ReadWriteStream);
      });
    });
  }

  private getSftp(): Promise<SFTPWrapper> {
    if (this.sftpCache) return Promise.resolve(this.sftpCache);
    return new Promise((resolve, reject) => {
      this.client.sftp((err, sftp) => {
        if (err) {
          reject(new Error(`初始化 SFTP 会话失败: ${err.message}`));
          return;
        }
        this.sftpCache = sftp;
        resolve(sftp);
      });
    });
  }

  exec(options: ExecRemoteOptions): Promise<ExecRemoteResult> {
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new Error('操作已取消'));
        return;
      }

      this.client.exec(options.command, (err, stream) => {
        if (err) {
          reject(new Error(`远程命令执行失败: ${err.message}`));
          return;
        }

        let stdout = '';
        let stderr = '';
        let stdoutPending = '';
        let stderrPending = '';
        let aborted = false;

        const flushLines = (
          pending: string,
          chunk: string,
          handler?: (line: string) => void,
        ) => {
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
          try {
            stream.close();
          } catch {
            // ignore
          }
          this.close();
        };

        if (options.signal) options.signal.addEventListener('abort', onAbort, { once: true });

        stream.on('data', (buf: Buffer) => {
          const text = decodeProcessOutput(buf);
          stdout += text;
          stdoutPending = flushLines(stdoutPending, text, options.onStdoutLine);
        });

        stream.stderr.on('data', (buf: Buffer) => {
          const text = decodeProcessOutput(buf);
          stderr += text;
          stderrPending = flushLines(stderrPending, text, options.onStderrLine);
        });

        stream.on('close', (code: number | null) => {
          if (options.signal) options.signal.removeEventListener('abort', onAbort);
          if (stdoutPending.trim() && options.onStdoutLine) options.onStdoutLine(stdoutPending.trim());
          if (stderrPending.trim() && options.onStderrLine) options.onStderrLine(stderrPending.trim());
          if (aborted) {
            reject(new Error('操作已取消'));
            return;
          }
          resolve({ code: code ?? -1, stdout, stderr });
        });
      });
    });
  }

  async uploadFile(
    localPath: string,
    remotePath: string,
    options?: {
      signal?: AbortSignal;
      onProgress?: (progress: UploadProgress) => void;
    },
  ): Promise<void> {
    if (!fs.existsSync(localPath)) {
      throw new Error(`本地文件不存在: ${localPath}`);
    }
    const stat = fs.statSync(localPath);
    const fileName = path.basename(localPath);
    const sftp = await this.getSftp();

    const startTime = Date.now();
    let lastEmit = 0;

    return new Promise((resolve, reject) => {
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        this.close();
        reject(new Error('操作已取消'));
      };
      if (options?.signal) options.signal.addEventListener('abort', onAbort, { once: true });

      sftp.fastPut(
        localPath,
        remotePath,
        {
          step: (totalTransferred, _chunk, total) => {
            if (!options?.onProgress || aborted) return;
            const now = Date.now();
            if (totalTransferred < total && now - lastEmit < 120) return;
            lastEmit = now;
            const elapsedSec = Math.max(0.05, (now - startTime) / 1000);
            options.onProgress({
              transferredBytes: totalTransferred,
              totalBytes: total,
              percent: total > 0 ? Math.min(100, Math.round((totalTransferred / total) * 100)) : 100,
              speedBytesPerSec: totalTransferred / elapsedSec,
              fileName,
            });
          },
        },
        (err) => {
          if (options?.signal) options.signal.removeEventListener('abort', onAbort);
          if (aborted) return;
          if (err) {
            reject(new Error(`SFTP 上传失败: ${err.message}`));
            return;
          }
          options?.onProgress?.({
            transferredBytes: stat.size,
            totalBytes: stat.size,
            percent: 100,
            speedBytesPerSec: stat.size / Math.max(0.05, (Date.now() - startTime) / 1000),
            fileName,
          });
          resolve();
        },
      );
    });
  }

  async uploadTextAsLf(content: string, remotePath: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error('操作已取消');
    const sftp = await this.getSftp();
    const buffer = Buffer.from(normalizeToLf(content), 'utf8');

    return new Promise((resolve, reject) => {
      const writeStream = sftp.createWriteStream(remotePath, { mode: 0o755 });
      writeStream.once('error', (err: Error) => reject(new Error(`上传脚本失败: ${err.message}`)));
      writeStream.once('close', () => resolve());
      writeStream.end(buffer);
    });
  }

  async verifyRemoteMd5OrSize(
    remoteFilePath: string,
    expectedMd5: string | undefined,
    expectedSize: number,
    signal?: AbortSignal,
  ): Promise<{ method: 'md5' | 'size'; value: string }> {
    const res = await this.exec({
      command: `if command -v md5sum >/dev/null 2>&1; then md5sum ${shellQuote(remoteFilePath)} | awk '{print $1}'; else echo "__NO_MD5__"; fi`,
      signal,
    });
    const remoteMd5 = res.stdout.trim();
    if (remoteMd5 === '__NO_MD5__' || !expectedMd5) {
      const sizeRes = await this.exec({
        command: `stat -c%s ${shellQuote(remoteFilePath)}`,
        signal,
      });
      const remoteSize = Number(sizeRes.stdout.trim());
      if (remoteSize !== expectedSize) {
        await this.exec({ command: `rm -f ${shellQuote(remoteFilePath)}` });
        throw new Error(`远端文件大小校验失败（本地 ${expectedSize}，远端 ${remoteSize}）`);
      }
      return { method: 'size', value: String(remoteSize) };
    }
    if (remoteMd5 !== expectedMd5) {
      await this.exec({ command: `rm -f ${shellQuote(remoteFilePath)}` });
      throw new Error(`MD5 校验不一致（本地 ${expectedMd5}，远端 ${remoteMd5}），已删除损坏临时文件`);
    }
    return { method: 'md5', value: remoteMd5 };
  }

  async inspectContainer(containerName: string): Promise<{ exists: boolean; running: boolean; status: string }> {
    const safeName = assertValidContainerName(containerName);
    const res = await this.exec({
      command: `docker inspect --format '{{.State.Status}}|{{.State.Running}}' ${shellQuote(safeName)}`,
    });
    if (res.code !== 0) {
      return { exists: false, running: false, status: 'not_found' };
    }
    const [status = 'unknown', runningStr = 'false'] = res.stdout.trim().split('|');
    return { exists: true, running: runningStr === 'true', status };
  }

  async listStartShBackups(
    containerName: string,
    baseDir: string,
    jarFileName: string,
  ): Promise<BackupEntry[]> {
    const safeContainer = assertValidContainerName(containerName);
    const safeBaseDir = assertValidRemotePath(baseDir, '容器内工作目录 BASE_DIR');
    const safeJar = path.posix.basename(jarFileName.trim());
    if (!safeJar) throw new Error('缺少目标 JAR 文件名');

    const innerScript = `find ${shellQuote(safeBaseDir)} -maxdepth 2 -path ${shellQuote(`${safeBaseDir}/archive-*/*`)} -type f -name ${shellQuote(`${safeJar}.bak-*`)} -exec stat -c '%n|%s|%Y' {} + 2>/dev/null || true`;
    const res = await this.exec({
      command: `docker exec ${shellQuote(safeContainer)} bash -c ${shellQuote(innerScript)}`,
    });
    if (res.code !== 0) {
      throw new Error(`读取容器内 archive 备份失败: ${res.stderr.trim() || res.stdout.trim()}`);
    }

    const entries: BackupEntry[] = [];
    for (const raw of res.stdout.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const [fullPath, sizeStr, epochStr] = line.split('|');
      if (!fullPath) continue;
      const epochMs = Number(epochStr) * 1000;
      const modifiedAt =
        Number.isFinite(epochMs) && epochMs > 0
          ? new Date(epochMs).toLocaleString('zh-CN', { hour12: false })
          : '未知时间';
      entries.push({
        name: remoteBasename(fullPath),
        fullPath,
        archiveDir: path.posix.basename(path.posix.dirname(fullPath)),
        sizeBytes: Number(sizeStr) || 0,
        modifiedAt,
        source: 'start_sh',
      });
    }
    return entries.sort((a, b) => b.fullPath.localeCompare(a.fullPath));
  }

  async syncStartShServices(containerName: string, startShPath: string): Promise<StartShServiceItem[]> {
    const safeContainer = assertValidContainerName(containerName);
    const safeScript = assertValidRemotePath(startShPath, '容器内 start.sh 路径');
    const res = await this.exec({
      command: `docker exec ${shellQuote(safeContainer)} cat ${shellQuote(safeScript)}`,
    });
    if (res.code !== 0) {
      throw new Error(`读取容器内 ${safeScript} 失败: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    const items = parseStartShServices(res.stdout);
    if (items.length === 0) {
      throw new Error(`在 ${safeScript} 中未解析到 SERVICES=(...) 注册表`);
    }
    return items;
  }
}

export async function testServerConnection(server: ServerConnectionConfig): Promise<{
  ok: boolean;
  message: string;
  dockerVersion?: string;
}> {
  const session = new SshSession(server);
  try {
    await session.connect();
    const dockerRes = await session.exec({
      command: `docker version --format '{{.Server.Version}}' 2>/dev/null || echo ""`,
    });
    const dockerVer = dockerRes.stdout.trim();
    return {
      ok: true,
      message: dockerVer ? `SSH 连接正常，Docker ${dockerVer}` : 'SSH 连接正常（宿主机未检测 Docker 或非 Docker 目标）',
      dockerVersion: dockerVer || undefined,
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    session.close();
  }
}
