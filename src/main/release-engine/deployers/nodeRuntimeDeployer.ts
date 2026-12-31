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
  assertValidRemotePath,
  formatFileTimestamp,
  remoteBasename,
  shellQuote,
} from '../utils';
import type { DeployContext, IDeployTarget, TargetDeployOutcome } from './types';

function requireNodeRuntimeSpec(service: ServiceAsset) {
  const deploy = service.deploy;
  if (!deploy || deploy.kind !== 'node-runtime' || !deploy.nodeRuntime) {
    throw new Error(`服务 ${service.name} 缺少 node-runtime 部署配置`);
  }
  return { deploy, spec: deploy.nodeRuntime };
}

export class NodeRuntimeDeployer implements IDeployTarget {
  readonly kind = 'node-runtime' as const;

  async dryRun(
    service: ServiceAsset,
    server?: ServerConnectionConfig,
    artifact?: BuildArtifact,
  ): Promise<DeployPlan> {
    const warnings: string[] = [];
    const { deploy, spec } = requireNodeRuntimeSpec(service);
    if (!server) warnings.push(`未找到服务器配置 (${deploy.serverId || '未指定'})`);
    if (!spec.remoteAppDir?.trim()) warnings.push('未配置远端应用目录 remoteAppDir');
    if (!spec.restartCommand?.trim()) warnings.push('未配置 Node 服务重启命令 restartCommand');

    const steps = [
      `构建 Node.js 产物并归档 .tar.gz`,
      `SFTP 上传 ${artifact?.fileName || `${service.name}.tar.gz`}${deploy.verifyMd5 ? ' 并校验 MD5' : ''}`,
      deploy.enableBackup
        ? `备份 ${spec.remoteAppDir} 到 ${spec.backupBaseDir || `${spec.remoteAppDir}.backups`}`
        : '跳过远端目录备份',
      `解压新产物到 ${spec.remoteAppDir}${spec.installProdDeps ? ' 并执行生产依赖安装' : ''}`,
      `按 ${spec.runtime} 模式执行重启: ${spec.restartCommand || '(未配置)'}`,
      spec.healthCheckUrl?.trim()
        ? `HTTP 探活: ${spec.healthCheckUrl.trim()}`
        : spec.port
          ? `探测端口 :${spec.port} 监听状态`
          : '检查运行状态',
    ];

    return {
      serviceId: service.id,
      serviceName: service.name,
      stack: service.stack,
      targetKind: 'node-runtime',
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
    const { deploy, spec } = requireNodeRuntimeSpec(service);
    const appDir = assertValidRemotePath(spec.remoteAppDir, '远端应用目录');
    const backupBase = assertValidRemotePath(
      spec.backupBaseDir || `${appDir}.backups`,
      '远端备份目录',
    );
    const remoteTempDir = assertValidRemotePath(
      ctx.server.remoteTempDir || '/tmp/agent-one-deploy',
      '宿主机临时上传目录',
    );
    const keep = Math.max(1, Number(deploy.keepBackups) || 5);
    const remoteArchive = `${remoteTempDir}/${artifact.fileName}`;
    const remoteTmp = `${remoteArchive}.tmp.${Date.now()}`;

    const session = new SshSession(ctx.server);
    try {
      ctx.setActiveStep('upload');
      ctx.setStep('upload', 'running', `正在上传 ${artifact.fileName}...`);
      await session.connect(ctx.signal);
      await session.exec({ command: `mkdir -p ${shellQuote(remoteTempDir)} ${shellQuote(backupBase)} ${shellQuote(appDir)}`, signal: ctx.signal });
      await session.uploadFile(artifact.localPath, remoteTmp, {
        signal: ctx.signal,
        onProgress: ctx.onUploadProgress,
      });
      if (deploy.verifyMd5) {
        const verified = await session.verifyRemoteMd5OrSize(remoteTmp, artifact.md5, artifact.sizeBytes, ctx.signal);
        ctx.onLog('success', `归档校验通过 (${verified.method}: ${verified.value})`, 'upload');
      }
      await session.exec({ command: `mv -f ${shellQuote(remoteTmp)} ${shellQuote(remoteArchive)}`, signal: ctx.signal });
      ctx.setStep('upload', 'success', `上传完成（${(artifact.sizeBytes / 1024 / 1024).toFixed(2)} MB）`);

      // Backup & extract
      ctx.setActiveStep('backup_switch');
      ctx.setStep('backup_switch', 'running', '正在备份旧版本并解压新包...');
      const tsRes = await session.exec({ command: 'date +%Y%m%d_%H%M%S', signal: ctx.signal });
      const ts = /^\d{8}_\d{6}$/.test(tsRes.stdout.trim()) ? tsRes.stdout.trim() : formatFileTimestamp();
      const backupName = `${service.name}-${ts}.tar.gz`;
      const backupFile = `${backupBase}/${backupName}`;

      const scriptLines = ['set -e'];
      if (deploy.enableBackup) {
        scriptLines.push(
          `if [ -d ${shellQuote(appDir)} ] && [ -n "$(ls -A ${shellQuote(appDir)} 2>/dev/null)" ]; then`,
          `  tar --exclude=node_modules --exclude=.git -czf ${shellQuote(backupFile)} -C ${shellQuote(appDir)} .`,
          `  ls -1t ${shellQuote(backupBase)}/*.tar.gz 2>/dev/null | tail -n +${keep + 1} | while IFS= read -r old; do rm -f "$old"; done`,
          `fi`,
        );
      }
      scriptLines.push(
        `tar -xzf ${shellQuote(remoteArchive)} -C ${shellQuote(appDir)}`,
        `rm -f ${shellQuote(remoteArchive)}`,
      );
      if (spec.installProdDeps) {
        scriptLines.push(`cd ${shellQuote(appDir)} && npm ci --omit=dev || npm install --omit=dev`);
      }

      const unpackRes = await session.exec({
        command: `bash -c ${shellQuote(scriptLines.join('\n'))}`,
        signal: ctx.signal,
        onStdoutLine: (l) => ctx.onLog('info', l, 'backup_switch'),
        onStderrLine: (l) => ctx.onLog('warn', l, 'backup_switch'),
      });
      if (unpackRes.code !== 0) {
        throw new Error(`Node 服务备份与解压失败: ${unpackRes.stderr.trim() || unpackRes.stdout.trim()}`);
      }
      ctx.setStep('backup_switch', 'success', deploy.enableBackup ? `已备份 ${backupName} 并解压` : '已解压新版本');

      // Restart
      ctx.setActiveStep('restart');
      ctx.setStep('restart', 'running', `正在重启 Node 服务 (${spec.runtime})...`);
      ctx.onLog('cmd', spec.restartCommand, 'restart');
      const restartRes = await session.exec({
        command: spec.restartCommand,
        signal: ctx.signal,
        onStdoutLine: (l) => ctx.onLog('info', l, 'restart'),
        onStderrLine: (l) => ctx.onLog('warn', l, 'restart'),
      });
      if (restartRes.code !== 0) {
        throw new Error(`Node 服务重启失败（退出码 ${restartRes.code}）: ${restartRes.stderr.trim()}`);
      }
      ctx.setStep('restart', 'success', '服务重启命令执行成功');

      // Health Check
      const warning = await this.verifyHealth(session, spec, ctx);
      return {
        backupName: deploy.enableBackup ? backupName : undefined,
        port: spec.port,
        warning,
        summary: warning
          ? `Node 服务发布完成（提示：${warning}）`
          : `Node 服务发布成功：${service.name} (${spec.runtime})`,
      };
    } finally {
      session.close();
    }
  }

  async listBackups(service: ServiceAsset, server: ServerConnectionConfig): Promise<BackupEntry[]> {
    const { spec } = requireNodeRuntimeSpec(service);
    const appDir = assertValidRemotePath(spec.remoteAppDir, '远端应用目录');
    const backupBase = assertValidRemotePath(spec.backupBaseDir || `${appDir}.backups`, '远端备份目录');
    const session = new SshSession(server);
    try {
      await session.connect();
      const cmd = `if [ -d ${shellQuote(backupBase)} ]; then find ${shellQuote(backupBase)} -maxdepth 1 -type f -name '*.tar.gz' -exec stat -c '%n|%s|%Y' {} + 2>/dev/null || true; fi`;
      const res = await session.exec({ command: cmd });
      const entries: BackupEntry[] = [];
      for (const raw of res.stdout.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        const [fullPath, sizeStr, epochStr] = line.split('|');
        if (!fullPath) continue;
        const epochMs = Number(epochStr) * 1000;
        entries.push({
          name: remoteBasename(fullPath),
          fullPath,
          sizeBytes: Number(sizeStr) || 0,
          modifiedAt:
            Number.isFinite(epochMs) && epochMs > 0
              ? new Date(epochMs).toLocaleString('zh-CN', { hour12: false })
              : '未知时间',
          source: 'node_backup',
        });
      }
      return entries.sort((a, b) => b.name.localeCompare(a.name));
    } finally {
      session.close();
    }
  }

  async rollback(
    service: ServiceAsset,
    backup: BackupEntry,
    ctx: DeployContext,
  ): Promise<TargetDeployOutcome> {
    const { spec } = requireNodeRuntimeSpec(service);
    const appDir = assertValidRemotePath(spec.remoteAppDir, '远端应用目录');
    const backupFile = assertValidRemotePath(backup.fullPath, '备份归档文件');

    const session = new SshSession(ctx.server);
    try {
      ctx.setActiveStep('backup_switch');
      ctx.setStep('backup_switch', 'running', `正在恢复 Node 备份 ${backup.name}...`);
      await session.connect(ctx.signal);

      const res = await session.exec({
        command: `tar -xzf ${shellQuote(backupFile)} -C ${shellQuote(appDir)}`,
        signal: ctx.signal,
      });
      if (res.code !== 0) {
        throw new Error(`恢复备份失败: ${res.stderr.trim()}`);
      }
      ctx.setStep('backup_switch', 'success', backup.name);

      ctx.setActiveStep('restart');
      ctx.setStep('restart', 'running', '正在重启 Node 服务...');
      const restartRes = await session.exec({ command: spec.restartCommand, signal: ctx.signal });
      if (restartRes.code !== 0) {
        throw new Error(`回滚后重启失败: ${restartRes.stderr.trim()}`);
      }
      ctx.setStep('restart', 'success', '服务已重启');

      const warning = await this.verifyHealth(session, spec, ctx);
      return {
        backupName: backup.name,
        port: spec.port,
        warning,
        summary: `Node 服务回滚成功：${service.name} 已恢复至 ${backup.name}`,
      };
    } finally {
      session.close();
    }
  }

  async checkStatus(service: ServiceAsset, server: ServerConnectionConfig): Promise<ServiceRuntimeStatus> {
    const { spec } = requireNodeRuntimeSpec(service);
    const session = new SshSession(server);
    try {
      await session.connect();
      let cmd = '';
      if (spec.runtime === 'pm2') {
        cmd = `pm2 describe ${shellQuote(spec.serviceOrContainerName)} 2>&1 | grep -E 'status|pid|uptime' | head -n 6`;
      } else if (spec.runtime === 'systemd') {
        cmd = `systemctl is-active ${shellQuote(spec.serviceOrContainerName)} 2>&1`;
      } else {
        cmd = `docker inspect --format '{{.State.Status}}|{{.State.Running}}|{{.State.Pid}}' ${shellQuote(spec.serviceOrContainerName)} 2>&1`;
      }
      const res = await session.exec({ command: cmd });
      const out = `${res.stdout}\n${res.stderr}`.trim();
      const running = /online|active|running\|true/i.test(out);
      return {
        serviceId: service.id,
        serviceName: service.name,
        stack: service.stack,
        status: running ? 'running' : 'stopped',
        port: spec.port,
        summary: out.split(/\r?\n/)[0] || (running ? '运行中' : '未运行'),
        rawOutput: out,
        checkedAt: new Date().toISOString(),
      };
    } finally {
      session.close();
    }
  }

  async fetchLogs(service: ServiceAsset, server: ServerConnectionConfig, lines = 120): Promise<string> {
    const { spec } = requireNodeRuntimeSpec(service);
    const count = Math.max(10, Math.min(2000, Number(lines) || 120));
    const session = new SshSession(server);
    try {
      await session.connect();
      let cmd = spec.logCommand?.trim();
      if (!cmd) {
        if (spec.runtime === 'pm2') {
          cmd = `pm2 logs ${shellQuote(spec.serviceOrContainerName)} --lines ${count} --nostream`;
        } else if (spec.runtime === 'systemd') {
          cmd = `journalctl -u ${shellQuote(spec.serviceOrContainerName)} -n ${count} --no-pager`;
        } else {
          cmd = `docker logs --tail ${count} ${shellQuote(spec.serviceOrContainerName)}`;
        }
      }
      const res = await session.exec({ command: cmd });
      return `${res.stdout}${res.stderr ? `\n${res.stderr}` : ''}`.trim();
    } finally {
      session.close();
    }
  }

  private async verifyHealth(
    session: SshSession,
    spec: NonNullable<NonNullable<ServiceAsset['deploy']>['nodeRuntime']>,
    ctx: DeployContext,
  ): Promise<string | undefined> {
    ctx.setActiveStep('health_check');
    if (ctx.skipHealthCheck) {
      ctx.setStep('health_check', 'skipped', '已跳过校验');
      return undefined;
    }
    ctx.setStep('health_check', 'running', '正在执行服务探活...');
    if (spec.healthCheckUrl?.trim()) {
      const res = await session.exec({
        command: `curl -sS -o /dev/null -w '%{http_code}' --max-time 10 ${shellQuote(spec.healthCheckUrl.trim())}`,
        signal: ctx.signal,
      });
      const code = res.stdout.trim();
      if (!/^2\d\d|30[124]$/.test(code)) {
        throw new Error(`Node 服务 HTTP 探活失败 (${spec.healthCheckUrl} 返回 ${code})`);
      }
      ctx.setStep('health_check', 'success', `HTTP ${code} 就绪`);
      return undefined;
    }
    if (spec.port && spec.port > 0) {
      const res = await session.exec({
        command: `ss -tln 2>/dev/null | awk '{print $4}' | grep -qE ':${spec.port}$' && echo OK || echo FAIL`,
        signal: ctx.signal,
      });
      if (res.stdout.trim() !== 'OK') {
        const warn = `端口 ${spec.port} 暂未检测到监听，请核验运行日志`;
        ctx.setStep('health_check', 'success', '请人工核验日志');
        return warn;
      }
      ctx.setStep('health_check', 'success', `端口 ${spec.port} 已监听`);
      return undefined;
    }
    ctx.setStep('health_check', 'success', '重启完成');
    return undefined;
  }
}
