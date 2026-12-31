import path from 'node:path';
import type {
  BackupEntry,
  BuildArtifact,
  DeployPlan,
  ServerConnectionConfig,
  ServiceAsset,
  ServiceRuntimeStatus,
} from '../../../shared/types';
import { SshSession } from '../sshService';
import {
  assertValidContainerName,
  assertValidRemotePath,
  assertValidServiceName,
  formatFileTimestamp,
  shellQuote,
  sleepAbortable,
} from '../utils';
import type { DeployContext, IDeployTarget, TargetDeployOutcome } from './types';

function requireStartShSpec(service: ServiceAsset) {
  const deploy = service.deploy;
  if (!deploy || deploy.kind !== 'docker-start-sh' || !deploy.dockerStartSh) {
    throw new Error(`服务 ${service.name} 缺少 docker-start-sh 部署配置`);
  }
  return { deploy, spec: deploy.dockerStartSh };
}

export class DockerStartShDeployer implements IDeployTarget {
  readonly kind = 'docker-start-sh' as const;

  async dryRun(
    service: ServiceAsset,
    server?: ServerConnectionConfig,
    artifact?: BuildArtifact,
  ): Promise<DeployPlan> {
    const warnings: string[] = [];
    const { deploy, spec } = requireStartShSpec(service);
    if (!server) warnings.push(`未找到服务器配置 (${deploy.serverId || '未指定'})`);
    if (!spec.containerName?.trim()) warnings.push('未配置目标 Docker 容器名');
    if (!spec.serviceName?.trim()) warnings.push('未配置 start.sh 服务名');
    if (!spec.jarName?.trim()) warnings.push('未配置容器内目标 JAR 文件名');

    const jarDir = (spec.jarDir || `${spec.baseDir || '/data/webapps'}/jars`).replace(/\/+$/, '');
    const targetJarPath = `${jarDir}/${spec.jarName || '<jar>'}`;
    const tempDir = (server?.remoteTempDir || '/tmp/agent-one-deploy').replace(/\/+$/, '');
    const steps: string[] = [
      `构建 Java/Maven 产物（模块: ${service.build.subModule || '根项目'}）`,
      `SFTP 上传 ${artifact?.fileName || spec.jarName || 'JAR'} 至 ${tempDir}/${artifact?.fileName || spec.jarName || 'JAR'}${deploy.verifyMd5 ? ' 并校验 MD5' : ''}`,
      deploy.enableBackup
        ? `按 start.sh 规范备份旧包到 ${spec.baseDir}/archive-YYYYMMDD/${spec.jarName}.bak-*（保留 ${deploy.keepBackups} 份）`
        : '跳过旧包备份',
      `docker cp 覆盖 ${spec.containerName}:${targetJarPath}`,
      `${spec.preCheck ? `执行 start.sh check ${spec.serviceName} && ` : ''}执行 start.sh restart ${spec.serviceName}`,
      `三重启动校验：PID 存活 + 端口 ${spec.port || '未指定'} 监听 + ${spec.logDir}/${spec.serviceName}.out 关键字 "${spec.startupKeyword || 'Started '}"（超时 ${spec.startupTimeoutSec || 120}s）`,
    ];

    return {
      serviceId: service.id,
      serviceName: service.name,
      stack: service.stack,
      targetKind: 'docker-start-sh',
      serverLabel: server ? `${server.username}@${server.host}:${server.port}` : '(未绑定服务器)',
      steps,
      warnings,
      ready: warnings.length === 0,
    };
  }

  async deploy(
    service: ServiceAsset,
    artifact: BuildArtifact,
    ctx: DeployContext,
  ): Promise<TargetDeployOutcome> {
    const { deploy, spec } = requireStartShSpec(service);
    const containerName = assertValidContainerName(spec.containerName);
    const serviceName = assertValidServiceName(spec.serviceName);
    const baseDir = assertValidRemotePath(spec.baseDir, '容器内工作目录 BASE_DIR');
    const jarDir = assertValidRemotePath(spec.jarDir, '容器内 JAR 目录');
    const logDir = assertValidRemotePath(spec.logDir, '容器内日志目录 LOG_DIR');
    const startShPath = assertValidRemotePath(spec.startShPath, '容器内 start.sh 路径');
    const remoteTempDir = assertValidRemotePath(
      ctx.server.remoteTempDir || '/tmp/agent-one-deploy',
      '宿主机临时上传目录',
    );
    const rawJarName = (spec.jarName || '').trim();
    const targetJarName = path.posix.basename(rawJarName);
    if (!targetJarName || targetJarName !== rawJarName || !targetJarName.toLowerCase().endsWith('.jar')) {
      throw new Error(`目标 JAR 文件名无效（需为纯 .jar 文件名）: ${rawJarName || '(未配置)'}`);
    }
    const containerJarPath = `${jarDir}/${targetJarName}`;
    const remoteJarPath = `${remoteTempDir}/${artifact.fileName}`;
    const remoteTmpFile = `${remoteJarPath}.tmp.${Date.now()}`;

    const session = new SshSession(ctx.server);
    try {
      ctx.setActiveStep('upload');
      ctx.setStep('upload', 'running', `正在连接 ${ctx.server.host} 并上传 ${artifact.fileName}...`);
      await session.connect(ctx.signal);

      const inspect = await session.inspectContainer(containerName);
      if (!inspect.exists) {
        throw new Error(`服务器上未找到 Docker 容器: ${containerName}`);
      }

      const mkdirRes = await session.exec({
        command: `mkdir -p ${shellQuote(remoteTempDir)}`,
        signal: ctx.signal,
      });
      if (mkdirRes.code !== 0) {
        throw new Error(`创建远端临时目录失败: ${mkdirRes.stderr.trim()}`);
      }

      await session.uploadFile(artifact.localPath, remoteTmpFile, {
        signal: ctx.signal,
        onProgress: ctx.onUploadProgress,
      });

      if (deploy.verifyMd5) {
        const verified = await session.verifyRemoteMd5OrSize(
          remoteTmpFile,
          artifact.md5,
          artifact.sizeBytes,
          ctx.signal,
        );
        ctx.onLog('success', `远端校验通过 (${verified.method}: ${verified.value})`, 'upload');
      }

      const mvRes = await session.exec({
        command: `mv -f ${shellQuote(remoteTmpFile)} ${shellQuote(remoteJarPath)}`,
        signal: ctx.signal,
      });
      if (mvRes.code !== 0) {
        throw new Error(`替换远端临时文件失败: ${mvRes.stderr.trim()}`);
      }
      ctx.setStep('upload', 'success', `上传完成（${(artifact.sizeBytes / 1024 / 1024).toFixed(2)} MB）`);

      // Backup & docker cp
      ctx.setActiveStep('backup_switch');
      ctx.setStep('backup_switch', 'running', '正在备份旧包并拷入容器...');
      let backupName: string | undefined;

      if (deploy.enableBackup) {
        const keep = Math.max(1, Number(deploy.keepBackups) || 5);
        const tsRes = await session.exec({ command: 'date +%Y%m%d_%H%M%S', signal: ctx.signal });
        const ts = /^\d{8}_\d{6}$/.test(tsRes.stdout.trim())
          ? tsRes.stdout.trim()
          : formatFileTimestamp();
        const archiveDir = `${baseDir}/archive-${ts.slice(0, 8)}`;
        backupName = `${targetJarName}.bak-${ts}`;
        const backupPath = `${archiveDir}/${backupName}`;

        const backupInner = [
          `if [ -f ${shellQuote(containerJarPath)} ]; then`,
          `  mkdir -p ${shellQuote(archiveDir)} && cp -a ${shellQuote(containerJarPath)} ${shellQuote(backupPath)}`,
          `  echo "__BACKUP_OK__:${backupPath}"`,
          `  ls -1 ${shellQuote(baseDir)}/archive-*/${shellQuote(targetJarName)}.bak-* 2>/dev/null | sort -r | tail -n +${keep + 1} | while IFS= read -r old; do rm -f "$old"; done`,
          `  rmdir ${shellQuote(baseDir)}/archive-* 2>/dev/null || true`,
          `else`,
          `  echo "__BACKUP_SKIP__"`,
          `fi`,
        ].join('\n');

        const backupRes = await session.exec({
          command: `docker exec ${shellQuote(containerName)} bash -c ${shellQuote(backupInner)}`,
          signal: ctx.signal,
        });
        if (backupRes.stdout.includes('__BACKUP_OK__:')) {
          ctx.onLog('success', `已备份旧 JAR: ${backupPath}`, 'backup_switch');
        } else {
          backupName = undefined;
          ctx.onLog('warn', '容器内未发现旧 JAR，跳过备份（首次部署）', 'backup_switch');
        }
      }

      const cpCmd = `docker cp ${shellQuote(remoteJarPath)} ${shellQuote(`${containerName}:${containerJarPath}`)}`;
      ctx.onLog('cmd', cpCmd, 'backup_switch');
      const cpRes = await session.exec({ command: cpCmd, signal: ctx.signal });
      if (cpRes.code !== 0) {
        throw new Error(`docker cp 失败（退出码 ${cpRes.code}）: ${cpRes.stderr.trim()}`);
      }
      ctx.setStep('backup_switch', 'success', backupName ? `已备份 ${backupName} 并替换` : '已替换 JAR');

      // Restart
      ctx.setActiveStep('restart');
      ctx.setStep('restart', 'running', `正在重启 ${serviceName}...`);
      if (spec.preCheck) {
        const checkCmd = `docker exec ${shellQuote(containerName)} bash ${shellQuote(startShPath)} check ${shellQuote(serviceName)}`;
        ctx.onLog('cmd', checkCmd, 'restart');
        const checkRes = await session.exec({
          command: checkCmd,
          signal: ctx.signal,
          onStdoutLine: (l) => ctx.onLog('info', l, 'restart'),
          onStderrLine: (l) => ctx.onLog('warn', l, 'restart'),
        });
        if (checkRes.code !== 0 && `${checkRes.stdout}\n${checkRes.stderr}`.includes('❌')) {
          throw new Error('start.sh check 体检未通过，已中止 restart');
        }
      }

      const restartCmd = `docker exec ${shellQuote(containerName)} bash ${shellQuote(startShPath)} restart ${shellQuote(serviceName)}`;
      ctx.onLog('cmd', restartCmd, 'restart');
      const restartRes = await session.exec({
        command: restartCmd,
        signal: ctx.signal,
        onStdoutLine: (l) => ctx.onLog('info', l, 'restart'),
        onStderrLine: (l) => ctx.onLog('warn', l, 'restart'),
      });
      if (restartRes.code !== 0) {
        throw new Error(`start.sh restart ${serviceName} 失败（退出码 ${restartRes.code}）`);
      }
      ctx.setStep('restart', 'success', `start.sh restart ${serviceName} 已执行`);

      // Health Check
      const health = await this.verifyStartSh(session, {
        containerName,
        serviceName,
        logDir,
        startShPath,
        port: Number(spec.port) || 0,
        keyword: (spec.startupKeyword || 'Started ').trim(),
        timeoutSec: Math.max(10, Number(spec.startupTimeoutSec) || 120),
        ctx,
      });

      const summary = health.warning
        ? `部署完成（提示：${health.warning}）`
        : `部署成功：${serviceName} → ${containerName}:${containerJarPath}${health.pid ? ` (pid ${health.pid})` : ''}`;

      return {
        backupName,
        pid: health.pid,
        port: health.port,
        warning: health.warning,
        summary,
      };
    } finally {
      session.close();
    }
  }

  async listBackups(service: ServiceAsset, server: ServerConnectionConfig): Promise<BackupEntry[]> {
    const { spec } = requireStartShSpec(service);
    const session = new SshSession(server);
    try {
      await session.connect();
      return await session.listStartShBackups(spec.containerName, spec.baseDir, spec.jarName);
    } finally {
      session.close();
    }
  }

  async rollback(
    service: ServiceAsset,
    backup: BackupEntry,
    ctx: DeployContext,
  ): Promise<TargetDeployOutcome> {
    const { spec } = requireStartShSpec(service);
    const containerName = assertValidContainerName(spec.containerName);
    const serviceName = assertValidServiceName(spec.serviceName);
    const logDir = assertValidRemotePath(spec.logDir, '容器内日志目录 LOG_DIR');
    const startShPath = assertValidRemotePath(spec.startShPath, '容器内 start.sh 路径');

    const session = new SshSession(ctx.server);
    try {
      ctx.setActiveStep('backup_switch');
      ctx.setStep('backup_switch', 'running', `正在回滚至 ${backup.name}...`);
      await session.connect(ctx.signal);

      const cmd = `docker exec ${shellQuote(containerName)} bash ${shellQuote(startShPath)} rollback ${shellQuote(serviceName)} ${shellQuote(backup.name)}`;
      ctx.onLog('cmd', cmd, 'backup_switch');
      const res = await session.exec({
        command: cmd,
        signal: ctx.signal,
        onStdoutLine: (l) => ctx.onLog('info', l, 'backup_switch'),
        onStderrLine: (l) => ctx.onLog('warn', l, 'backup_switch'),
      });
      if (res.code !== 0) {
        throw new Error(`start.sh rollback 失败（退出码 ${res.code}）`);
      }
      ctx.setStep('backup_switch', 'success', backup.name);
      ctx.setStep('restart', 'success', 'start.sh rollback 已完成重启');

      const health = await this.verifyStartSh(session, {
        containerName,
        serviceName,
        logDir,
        startShPath,
        port: Number(spec.port) || 0,
        keyword: (spec.startupKeyword || 'Started ').trim(),
        timeoutSec: Math.max(10, Number(spec.startupTimeoutSec) || 120),
        ctx,
      });

      return {
        backupName: backup.name,
        pid: health.pid,
        port: health.port,
        warning: health.warning,
        summary: `回滚成功：${serviceName} 已恢复至 ${backup.name}`,
      };
    } finally {
      session.close();
    }
  }

  async checkStatus(service: ServiceAsset, server: ServerConnectionConfig): Promise<ServiceRuntimeStatus> {
    const { spec } = requireStartShSpec(service);
    const containerName = assertValidContainerName(spec.containerName);
    const serviceName = assertValidServiceName(spec.serviceName);
    const startShPath = assertValidRemotePath(spec.startShPath, '容器内 start.sh 路径');

    const session = new SshSession(server);
    try {
      await session.connect();
      const res = await session.exec({
        command: `docker exec ${shellQuote(containerName)} bash ${shellQuote(startShPath)} status ${shellQuote(serviceName)}`,
      });
      const out = `${res.stdout}\n${res.stderr}`.trim();
      const pidMatch = out.match(/pid\s*[:=]?\s*(\d+)/i);
      const running = /运行中|running|🟢/i.test(out) && !/未运行|stopped|🔴/i.test(out);
      const stopped = /未运行|stopped|🔴/i.test(out);
      return {
        serviceId: service.id,
        serviceName: service.name,
        stack: service.stack,
        status: running ? 'running' : stopped ? 'stopped' : 'unknown',
        pid: pidMatch?.[1],
        port: spec.port || undefined,
        summary: out.split(/\r?\n/)[0] || (running ? '运行中' : '状态未知'),
        rawOutput: out,
        checkedAt: new Date().toISOString(),
      };
    } finally {
      session.close();
    }
  }

  async fetchLogs(service: ServiceAsset, server: ServerConnectionConfig, lines = 120): Promise<string> {
    const { spec } = requireStartShSpec(service);
    const containerName = assertValidContainerName(spec.containerName);
    const serviceName = assertValidServiceName(spec.serviceName);
    const startShPath = assertValidRemotePath(spec.startShPath, '容器内 start.sh 路径');
    const count = Math.max(10, Math.min(2000, Number(lines) || 120));

    const session = new SshSession(server);
    try {
      await session.connect();
      const res = await session.exec({
        command: `docker exec ${shellQuote(containerName)} bash ${shellQuote(startShPath)} logs ${shellQuote(serviceName)} ${count}`,
      });
      return `${res.stdout}${res.stderr ? `\n${res.stderr}` : ''}`.trim();
    } finally {
      session.close();
    }
  }

  private async verifyStartSh(
    session: SshSession,
    params: {
      containerName: string;
      serviceName: string;
      logDir: string;
      startShPath: string;
      port: number;
      keyword: string;
      timeoutSec: number;
      ctx: DeployContext;
    },
  ): Promise<{ pid?: string; port?: number; warning?: string }> {
    const { containerName, serviceName, logDir, port, keyword, timeoutSec, ctx } = params;
    ctx.setActiveStep('health_check');
    if (ctx.skipHealthCheck) {
      ctx.setStep('health_check', 'skipped', '已跳过启动校验');
      return {};
    }

    ctx.setStep('health_check', 'running', '正在校验 PID、端口监听与启动日志...');
    const pidFile = `${logDir}/${serviceName}.pid`;
    const outFile = `${logDir}/${serviceName}.out`;
    const deadline = Date.now() + timeoutSec * 1000;
    const startupGraceUntil = Date.now() + 4_000;
    const marker = '__AGENTI_LOG_CHUNK__';

    let offset = 0;
    let pendingText = '';
    let lastPid = '';

    while (Date.now() < deadline) {
      const probeScript = [
        `PID=""`,
        `ALIVE=0`,
        `if [ -f ${shellQuote(pidFile)} ]; then`,
        `  PID="$(cat ${shellQuote(pidFile)} 2>/dev/null || true)"`,
        `  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null && tr '\\0' ' ' <"/proc/$PID/cmdline" 2>/dev/null | grep -q java; then ALIVE=1; fi`,
        `fi`,
        `PORT_OK=0`,
        port > 0
          ? `if ss -tln 2>/dev/null | awk '{print $4}' | grep -qE ':${port}$'; then PORT_OK=1; fi`
          : `PORT_OK=0`,
        `SZ=0`,
        `if [ -f ${shellQuote(outFile)} ]; then SZ="$(wc -c < ${shellQuote(outFile)} 2>/dev/null || echo 0)"; fi`,
        `echo "META|$PID|$ALIVE|$PORT_OK|$SZ"`,
        `echo "${marker}"`,
        `if [ -f ${shellQuote(outFile)} ] && [ "$SZ" -gt ${offset} ]; then tail -c +${offset + 1} ${shellQuote(outFile)} 2>/dev/null || true; fi`,
      ].join('\n');

      const res = await session.exec({
        command: `docker exec ${shellQuote(containerName)} bash -c ${shellQuote(probeScript)}`,
        signal: ctx.signal,
      });

      const idx = res.stdout.indexOf(`${marker}\n`);
      const metaRaw = idx >= 0 ? res.stdout.slice(0, idx) : res.stdout;
      const chunkRaw = idx >= 0 ? res.stdout.slice(idx + marker.length + 1) : '';
      const metaLine = metaRaw.split(/\r?\n/).find((l) => l.startsWith('META|')) ?? '';
      if (!metaLine) {
        throw new Error(`探测服务 ${serviceName} 状态失败: ${res.stderr.trim() || res.stdout.trim()}`);
      }
      const [, pid = '', aliveStr = '0', portStr = '0', sizeStr = '0'] = metaLine.split('|');
      if (pid) lastPid = pid;
      const alive = aliveStr === '1';
      const portReady = portStr === '1';
      const nextSize = Number(sizeStr) || offset;
      if (nextSize < offset) {
        offset = 0;
        pendingText = '';
      } else {
        offset = nextSize;
      }

      let keywordHit = false;
      if (chunkRaw) {
        const merged = pendingText + chunkRaw;
        const lines = merged.split(/\r?\n/);
        pendingText = lines.pop() ?? '';
        for (const line of lines) {
          if (!line) continue;
          ctx.onLog('info', line, 'health_check');
          if (keyword && line.includes(keyword)) keywordHit = true;
        }
        if (pendingText && keyword && pendingText.includes(keyword)) {
          ctx.onLog('info', pendingText, 'health_check');
          pendingText = '';
          keywordHit = true;
        }
      }

      if (!alive) {
        if (Date.now() < startupGraceUntil) {
          await sleepAbortable(1000, ctx.signal);
          continue;
        }
        if (pendingText.trim()) ctx.onLog('info', pendingText.trim(), 'health_check');
        throw new Error(`服务 ${serviceName}${lastPid ? ` (pid ${lastPid})` : ''} 在启动阶段已退出！请查看 .out 日志`);
      }

      if (keywordHit || (port > 0 && portReady)) {
        if (pendingText.trim()) ctx.onLog('info', pendingText.trim(), 'health_check');
        ctx.setStep(
          'health_check',
          'success',
          portReady ? `pid ${lastPid} · 端口 ${port} 就绪` : `pid ${lastPid} 启动成功`,
        );
        return { pid: lastPid || undefined, port: port || undefined };
      }

      await sleepAbortable(1500, ctx.signal);
    }

    if (port > 0 || keyword) {
      throw new Error(
        `启动校验超时（${timeoutSec}s）：服务 ${serviceName} 未监听端口${port > 0 ? ` ${port}` : ''}且未输出关键字 "${keyword || 'Started '}"，请查看 .out 日志`,
      );
    }

    const warn = `在 ${timeoutSec}s 内未配置端口或关键字，已完成基础进程存活检查`;
    ctx.setStep('health_check', 'success', '进程存活');
    ctx.onLog('warn', warn, 'health_check');
    return { pid: lastPid || undefined, port: port || undefined, warning: warn };
  }
}
