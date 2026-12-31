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

function requireStaticWebSpec(service: ServiceAsset) {
  const deploy = service.deploy;
  if (!deploy || deploy.kind !== 'ssh-static-web' || !deploy.sshStaticWeb) {
    throw new Error(`服务 ${service.name} 缺少 ssh-static-web 部署配置`);
  }
  return { deploy, spec: deploy.sshStaticWeb };
}

export class SshStaticWebDeployer implements IDeployTarget {
  readonly kind = 'ssh-static-web' as const;

  async dryRun(
    service: ServiceAsset,
    server?: ServerConnectionConfig,
    artifact?: BuildArtifact,
  ): Promise<DeployPlan> {
    const warnings: string[] = [];
    const { deploy, spec } = requireStaticWebSpec(service);
    if (!server) warnings.push(`未找到服务器配置 (${deploy.serverId || '未指定'})`);
    if (!spec.remoteDeployDir?.trim()) warnings.push('未配置远端静态部署目录 remoteDeployDir');
    const useSymlink = spec.useSymlinkSwitch !== false;
    const backupDir = (spec.backupBaseDir || `${spec.remoteDeployDir || '/data/nginx/html'}.releases`).replace(/\/+$/, '');
    const steps: string[] = [
      `构建前端静态产物并打包 .tar.gz（目录: ${service.build.node?.outputDir || 'dist'}）`,
      `SFTP 上传 ${artifact?.fileName || `${service.name}.tar.gz`}${deploy.verifyMd5 ? ' 并校验 MD5' : ''}`,
      useSymlink
        ? `解压至 ${backupDir}/<timestamp>，原子切链 ln -sfn 至 ${spec.remoteDeployDir}（保留 ${deploy.keepBackups} 个历史版本）`
        : `备份 ${spec.remoteDeployDir} 至 ${backupDir}/<timestamp> 并替换为新静态文件`,
      spec.reloadCommand?.trim()
        ? `执行重载命令: ${spec.reloadCommand.trim()}`
        : '无需重载 Web 服务器（静态文件即时生效）',
      spec.healthCheckUrl?.trim()
        ? `HTTP 探活校验: ${spec.healthCheckUrl.trim()}（预期 HTTP 200 且返回非空正文）`
        : '未配置 HTTP 探活 URL，仅校验目录文件完整性',
    ];

    return {
      serviceId: service.id,
      serviceName: service.name,
      stack: service.stack,
      targetKind: 'ssh-static-web',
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
    const { deploy, spec } = requireStaticWebSpec(service);
    const deployDir = assertValidRemotePath(spec.remoteDeployDir, '远端静态部署目录');
    const releasesBase = assertValidRemotePath(
      spec.backupBaseDir || `${deployDir}.releases`,
      '远端历史版本目录',
    );
    const remoteTempDir = assertValidRemotePath(
      ctx.server.remoteTempDir || '/tmp/agent-one-deploy',
      '宿主机临时上传目录',
    );
    const useSymlink = spec.useSymlinkSwitch !== false;
    const keep = Math.max(1, Number(deploy.keepBackups) || 5);
    const remoteArchive = `${remoteTempDir}/${artifact.fileName}`;
    const remoteTmp = `${remoteArchive}.tmp.${Date.now()}`;

    const session = new SshSession(ctx.server);
    try {
      // Upload
      ctx.setActiveStep('upload');
      ctx.setStep('upload', 'running', `正在上传前端归档 ${artifact.fileName}...`);
      await session.connect(ctx.signal);
      await session.exec({ command: `mkdir -p ${shellQuote(remoteTempDir)} ${shellQuote(releasesBase)}`, signal: ctx.signal });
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

      // Extract & atomic switch
      ctx.setActiveStep('backup_switch');
      ctx.setStep('backup_switch', 'running', useSymlink ? '正在解压并原子切换版本软链...' : '正在备份并更新静态目录...');
      const tsRes = await session.exec({ command: 'date +%Y%m%d_%H%M%S', signal: ctx.signal });
      const ts = /^\d{8}_\d{6}$/.test(tsRes.stdout.trim()) ? tsRes.stdout.trim() : formatFileTimestamp();
      const releaseName = `rel-${ts}`;
      const releaseDir = `${releasesBase}/${releaseName}`;

      let switchCmd: string;
      if (useSymlink) {
        switchCmd = [
          `set -e`,
          `mkdir -p ${shellQuote(releaseDir)}`,
          `tar -xzf ${shellQuote(remoteArchive)} -C ${shellQuote(releaseDir)}`,
          // If deployDir exists as a real non-symlink directory on first deploy, archive it first
          `if [ -d ${shellQuote(deployDir)} ] && [ ! -L ${shellQuote(deployDir)} ]; then`,
          `  mv ${shellQuote(deployDir)} ${shellQuote(`${releasesBase}/legacy-${ts}`)}`,
          `fi`,
          `mkdir -p "$(dirname ${shellQuote(deployDir)})"`,
          `ln -sfn ${shellQuote(releaseDir)} ${shellQuote(deployDir)}`,
          `rm -f ${shellQuote(remoteArchive)}`,
          `ls -1dt ${shellQuote(releasesBase)}/rel-* 2>/dev/null | tail -n +${keep + 1} | while IFS= read -r old; do rm -rf "$old"; done`,
        ].join('\n');
      } else {
        const backupTarget = `${releasesBase}/bak-${ts}`;
        switchCmd = [
          `set -e`,
          `mkdir -p ${shellQuote(releaseDir)}`,
          `tar -xzf ${shellQuote(remoteArchive)} -C ${shellQuote(releaseDir)}`,
          deploy.enableBackup
            ? `if [ -d ${shellQuote(deployDir)} ]; then mv ${shellQuote(deployDir)} ${shellQuote(backupTarget)}; fi`
            : `rm -rf ${shellQuote(deployDir)}`,
          `mkdir -p "$(dirname ${shellQuote(deployDir)})"`,
          `mv ${shellQuote(releaseDir)} ${shellQuote(deployDir)}`,
          `rm -f ${shellQuote(remoteArchive)}`,
          `ls -1dt ${shellQuote(releasesBase)}/bak-* 2>/dev/null | tail -n +${keep + 1} | while IFS= read -r old; do rm -rf "$old"; done`,
        ].join('\n');
      }

      const swRes = await session.exec({
        command: `bash -c ${shellQuote(switchCmd)}`,
        signal: ctx.signal,
        onStdoutLine: (l) => ctx.onLog('info', l, 'backup_switch'),
        onStderrLine: (l) => ctx.onLog('warn', l, 'backup_switch'),
      });
      if (swRes.code !== 0) {
        throw new Error(`静态站点部署切换失败: ${swRes.stderr.trim() || swRes.stdout.trim()}`);
      }
      ctx.setStep('backup_switch', 'success', useSymlink ? `软链已切换至 ${releaseName}` : `目录已更新 (${ts})`);

      // Reload Nginx / web server
      ctx.setActiveStep('restart');
      const reloadCmd = (spec.reloadCommand || '').trim();
      if (reloadCmd) {
        ctx.setStep('restart', 'running', '正在重载 Web 服务器...');
        ctx.onLog('cmd', reloadCmd, 'restart');
        const relRes = await session.exec({
          command: reloadCmd,
          signal: ctx.signal,
          onStdoutLine: (l) => ctx.onLog('info', l, 'restart'),
          onStderrLine: (l) => ctx.onLog('warn', l, 'restart'),
        });
        if (relRes.code !== 0) {
          throw new Error(`Web 服务器重载失败（退出码 ${relRes.code}）: ${relRes.stderr.trim()}`);
        }
        ctx.setStep('restart', 'success', 'Web 服务器重载成功');
      } else {
        ctx.setStep('restart', 'skipped', '静态文件无需重启服务');
      }

      // Health Check
      const warning = await this.probeStaticHealth(session, deployDir, spec.healthCheckUrl, ctx);
      return {
        backupName: useSymlink ? releaseName : `bak-${ts}`,
        warning,
        summary: warning
          ? `前端静态发布完成（提示：${warning}）`
          : `前端静态发布成功：${service.name} → ${deployDir} (${releaseName})`,
      };
    } finally {
      session.close();
    }
  }

  async listBackups(service: ServiceAsset, server: ServerConnectionConfig): Promise<BackupEntry[]> {
    const { spec } = requireStaticWebSpec(service);
    const deployDir = assertValidRemotePath(spec.remoteDeployDir, '远端静态部署目录');
    const releasesBase = assertValidRemotePath(
      spec.backupBaseDir || `${deployDir}.releases`,
      '远端历史版本目录',
    );
    const session = new SshSession(server);
    try {
      await session.connect();
      const cmd = `if [ -d ${shellQuote(releasesBase)} ]; then find ${shellQuote(releasesBase)} -mindepth 1 -maxdepth 1 -type d -exec stat -c '%n|%Y' {} + 2>/dev/null || true; fi`;
      const res = await session.exec({ command: cmd });
      const entries: BackupEntry[] = [];
      for (const raw of res.stdout.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        const [fullPath, epochStr] = line.split('|');
        if (!fullPath) continue;
        const epochMs = Number(epochStr) * 1000;
        entries.push({
          name: remoteBasename(fullPath),
          fullPath,
          sizeBytes: 0,
          modifiedAt:
            Number.isFinite(epochMs) && epochMs > 0
              ? new Date(epochMs).toLocaleString('zh-CN', { hour12: false })
              : '未知时间',
          source: 'static_release',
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
    const { spec } = requireStaticWebSpec(service);
    const deployDir = assertValidRemotePath(spec.remoteDeployDir, '远端静态部署目录');
    const backupDir = assertValidRemotePath(backup.fullPath, '静态版本目录');
    const useSymlink = spec.useSymlinkSwitch !== false;

    const session = new SshSession(ctx.server);
    try {
      ctx.setActiveStep('backup_switch');
      ctx.setStep('backup_switch', 'running', `正在回滚静态站点至 ${backup.name}...`);
      await session.connect(ctx.signal);

      const cmd = useSymlink
        ? `if [ ! -d ${shellQuote(backupDir)} ]; then echo "missing"; exit 1; fi && ln -sfn ${shellQuote(backupDir)} ${shellQuote(deployDir)}`
        : `if [ ! -d ${shellQuote(backupDir)} ]; then echo "missing"; exit 1; fi && rm -rf ${shellQuote(deployDir)} && cp -a ${shellQuote(backupDir)} ${shellQuote(deployDir)}`;
      const res = await session.exec({ command: `bash -c ${shellQuote(cmd)}`, signal: ctx.signal });
      if (res.code !== 0) {
        throw new Error(`静态站点回滚失败: ${res.stderr.trim() || res.stdout.trim()}`);
      }
      ctx.setStep('backup_switch', 'success', `已回滚至 ${backup.name}`);

      ctx.setActiveStep('restart');
      if (spec.reloadCommand?.trim()) {
        const relRes = await session.exec({ command: spec.reloadCommand.trim(), signal: ctx.signal });
        if (relRes.code !== 0) {
          throw new Error(`回滚后重载失败: ${relRes.stderr.trim()}`);
        }
        ctx.setStep('restart', 'success', '重载完成');
      } else {
        ctx.setStep('restart', 'skipped', '无需重启');
      }

      const warning = await this.probeStaticHealth(session, deployDir, spec.healthCheckUrl, ctx);
      return {
        backupName: backup.name,
        warning,
        summary: `前端静态回滚成功：${service.name} 已恢复至 ${backup.name}`,
      };
    } finally {
      session.close();
    }
  }

  async checkStatus(service: ServiceAsset, server: ServerConnectionConfig): Promise<ServiceRuntimeStatus> {
    const { spec } = requireStaticWebSpec(service);
    const deployDir = assertValidRemotePath(spec.remoteDeployDir, '远端静态部署目录');
    const session = new SshSession(server);
    try {
      await session.connect();
      const targetRes = await session.exec({
        command: `readlink -f ${shellQuote(deployDir)} 2>/dev/null || echo "__MISSING__"`,
      });
      const resolved = targetRes.stdout.trim();
      const exists = resolved !== '__MISSING__' && Boolean(resolved);

      let httpCode = '';
      if (spec.healthCheckUrl?.trim()) {
        const probe = await session.exec({
          command: `curl -sS -o /dev/null -w '%{http_code}' --max-time 8 ${shellQuote(spec.healthCheckUrl.trim())} 2>/dev/null || echo "000"`,
        });
        httpCode = probe.stdout.trim();
      }

      const healthy = exists && (!httpCode || /^2\d\d|30[124]$/.test(httpCode));
      return {
        serviceId: service.id,
        serviceName: service.name,
        stack: service.stack,
        status: healthy ? 'running' : exists ? 'degraded' : 'stopped',
        summary: exists
          ? `当前版本: ${remoteBasename(resolved)}${httpCode ? ` · HTTP ${httpCode}` : ''}`
          : `部署目录不存在: ${deployDir}`,
        rawOutput: `target=${resolved}${httpCode ? ` http=${httpCode}` : ''}`,
        checkedAt: new Date().toISOString(),
      };
    } finally {
      session.close();
    }
  }

  async fetchLogs(service: ServiceAsset, server: ServerConnectionConfig, lines = 80): Promise<string> {
    const { spec } = requireStaticWebSpec(service);
    const deployDir = assertValidRemotePath(spec.remoteDeployDir, '远端静态部署目录');
    const session = new SshSession(server);
    try {
      await session.connect();
      const count = Math.max(10, Math.min(500, Number(lines) || 80));
      const res = await session.exec({
        command: `ls -la ${shellQuote(deployDir)}/ 2>&1 | head -n ${count}`,
      });
      return res.stdout.trim() || res.stderr.trim();
    } finally {
      session.close();
    }
  }

  private async probeStaticHealth(
    session: SshSession,
    deployDir: string,
    healthCheckUrl: string | undefined,
    ctx: DeployContext,
  ): Promise<string | undefined> {
    ctx.setActiveStep('health_check');
    if (ctx.skipHealthCheck) {
      ctx.setStep('health_check', 'skipped', '已跳过校验');
      return undefined;
    }
    ctx.setStep('health_check', 'running', '正在核验静态文件与 HTTP 可达性...');
    const fileCheck = await session.exec({
      command: `ls -A ${shellQuote(deployDir)}/ | head -n 5`,
      signal: ctx.signal,
    });
    if (fileCheck.code !== 0 || !fileCheck.stdout.trim()) {
      throw new Error(`部署目录 ${deployDir} 为空或不可读`);
    }

    const url = (healthCheckUrl || '').trim();
    if (!url) {
      ctx.setStep('health_check', 'success', '静态产物目录校验通过');
      return undefined;
    }

    const probe = await session.exec({
      command: `curl -sS -o /dev/null -w '%{http_code}|%{size_download}' --max-time 10 ${shellQuote(url)}`,
      signal: ctx.signal,
    });
    const [code = '000', sizeStr = '0'] = probe.stdout.trim().split('|');
    if (!/^2\d\d|30[124]$/.test(code) || Number(sizeStr) === 0) {
      throw new Error(`前端 HTTP 探活失败 (${url} 返回 HTTP ${code}, body ${sizeStr} bytes)`);
    }
    ctx.setStep('health_check', 'success', `HTTP ${code} (${sizeStr} bytes)`);
    return undefined;
  }
}
