import type {
  BackupEntry,
  BuildArtifact,
  DeployPlan,
  ServerConnectionConfig,
  ServiceAsset,
  ServiceRuntimeStatus,
} from '../../../shared/types';
import { SshSession } from '../sshService';
import { assertValidContainerName, assertValidRemotePath, shellQuote } from '../utils';
import type { DeployContext, IDeployTarget, TargetDeployOutcome } from './types';

function requireCustomSpec(service: ServiceAsset) {
  const deploy = service.deploy;
  if (!deploy || deploy.kind !== 'custom-script' || !deploy.customScript) {
    throw new Error(`服务 ${service.name} 缺少 custom-script 部署配置`);
  }
  return { deploy, spec: deploy.customScript };
}

export class CustomScriptDeployer implements IDeployTarget {
  readonly kind = 'custom-script' as const;

  async dryRun(
    service: ServiceAsset,
    server?: ServerConnectionConfig,
    artifact?: BuildArtifact,
  ): Promise<DeployPlan> {
    const warnings: string[] = [];
    const { deploy, spec } = requireCustomSpec(service);
    if (!server) warnings.push(`未找到服务器配置 (${deploy.serverId || '未指定'})`);
    if (!spec.scriptContent?.trim()) warnings.push('未配置自定义部署脚本内容');
    if (spec.target === 'container' && !spec.containerName?.trim()) {
      warnings.push('目标类型为 container 时必须指定 containerName');
    }

    return {
      serviceId: service.id,
      serviceName: service.name,
      stack: service.stack,
      targetKind: 'custom-script',
      serverLabel: server ? `${server.username}@${server.host}:${server.port}` : '(未绑定服务器)',
      steps: [
        `构建自定义产物 (${service.build.custom?.buildCommand || '自定义命令'})`,
        `SFTP 上传 ${artifact?.fileName || '产物'} 至 ${spec.remoteTempDir || '/tmp/agent-one-deploy'}`,
        `上传并执行自定义部署脚本（目标: ${spec.target === 'container' ? `容器 ${spec.containerName}` : '宿主机'}）`,
        spec.healthCheckCommand?.trim() ? `执行健康校验: ${spec.healthCheckCommand.trim()}` : '无额外健康校验',
      ],
      warnings,
      ready: warnings.length === 0,
    };
  }

  async deploy(
    service: ServiceAsset,
    artifact: BuildArtifact,
    ctx: DeployContext,
  ): Promise<TargetDeployOutcome> {
    const { deploy, spec } = requireCustomSpec(service);
    const remoteTempDir = assertValidRemotePath(
      spec.remoteTempDir || ctx.server.remoteTempDir || '/tmp/agent-one-deploy',
      '远端临时目录',
    );
    const remoteArtifact = `${remoteTempDir}/${artifact.fileName}`;
    const remoteScript = `${remoteTempDir}/.agent-one-custom-${service.name}.sh`;

    const renderedScript = spec.scriptContent
      .replace(/\{\{ARTIFACT_PATH\}\}/g, remoteArtifact)
      .replace(/\{\{ARTIFACT_NAME\}\}/g, artifact.fileName)
      .replace(/\{\{REMOTE_TEMP_DIR\}\}/g, remoteTempDir)
      .replace(/\{\{SERVICE_NAME\}\}/g, service.name);

    const session = new SshSession(ctx.server);
    try {
      ctx.setActiveStep('upload');
      ctx.setStep('upload', 'running', `正在上传 ${artifact.fileName}...`);
      await session.connect(ctx.signal);
      await session.exec({ command: `mkdir -p ${shellQuote(remoteTempDir)}`, signal: ctx.signal });
      await session.uploadFile(artifact.localPath, remoteArtifact, {
        signal: ctx.signal,
        onProgress: ctx.onUploadProgress,
      });
      if (deploy.verifyMd5) {
        await session.verifyRemoteMd5OrSize(remoteArtifact, artifact.md5, artifact.sizeBytes, ctx.signal);
      }
      ctx.setStep('upload', 'success', '产物上传完成');

      ctx.setActiveStep('backup_switch');
      ctx.setStep('backup_switch', 'skipped', '由自定义脚本自行处理');

      ctx.setActiveStep('restart');
      ctx.setStep('restart', 'running', '正在执行自定义部署脚本...');
      await session.uploadTextAsLf(renderedScript, remoteScript, ctx.signal);

      let execCmd: string;
      if (spec.target === 'container') {
        const container = assertValidContainerName(spec.containerName || '');
        const innerScript = `/tmp/.agent-one-custom-${service.name}.sh`;
        await session.exec({
          command: `docker cp ${shellQuote(remoteScript)} ${shellQuote(`${container}:${innerScript}`)}`,
          signal: ctx.signal,
        });
        execCmd = `docker exec ${shellQuote(container)} bash ${shellQuote(innerScript)}`;
      } else {
        execCmd = `chmod +x ${shellQuote(remoteScript)} && bash ${shellQuote(remoteScript)}`;
      }

      const res = await session.exec({
        command: execCmd,
        signal: ctx.signal,
        onStdoutLine: (l) => ctx.onLog('info', l, 'restart'),
        onStderrLine: (l) => ctx.onLog('warn', l, 'restart'),
      });
      if (res.code !== 0) {
        throw new Error(`自定义脚本执行失败（退出码 ${res.code}）`);
      }
      ctx.setStep('restart', 'success', '自定义部署脚本执行完成');

      ctx.setActiveStep('health_check');
      if (!ctx.skipHealthCheck && spec.healthCheckCommand?.trim()) {
        ctx.setStep('health_check', 'running', '正在执行自定义健康校验...');
        const hc = await session.exec({ command: spec.healthCheckCommand.trim(), signal: ctx.signal });
        if (hc.code !== 0) {
          throw new Error(`自定义健康校验失败（退出码 ${hc.code}）: ${hc.stderr.trim() || hc.stdout.trim()}`);
        }
        ctx.setStep('health_check', 'success', '健康校验通过');
      } else {
        ctx.setStep('health_check', 'skipped', '未配置校验命令');
      }

      return { summary: `自定义脚本发布成功: ${service.name}` };
    } finally {
      session.close();
    }
  }

  async listBackups(): Promise<BackupEntry[]> {
    return [];
  }

  async rollback(): Promise<TargetDeployOutcome> {
    throw new Error('自定义脚本部署不支持通用自动回滚，请按脚本约定手动恢复');
  }

  async checkStatus(service: ServiceAsset, server: ServerConnectionConfig): Promise<ServiceRuntimeStatus> {
    const { spec } = requireCustomSpec(service);
    if (!spec.healthCheckCommand?.trim()) {
      return {
        serviceId: service.id,
        serviceName: service.name,
        stack: service.stack,
        status: 'unknown',
        summary: '未配置健康检查命令',
        checkedAt: new Date().toISOString(),
      };
    }
    const session = new SshSession(server);
    try {
      await session.connect();
      const res = await session.exec({ command: spec.healthCheckCommand.trim() });
      return {
        serviceId: service.id,
        serviceName: service.name,
        stack: service.stack,
        status: res.code === 0 ? 'running' : 'stopped',
        summary: (res.stdout || res.stderr || (res.code === 0 ? '正常' : '异常')).trim().slice(0, 120),
        rawOutput: `${res.stdout}\n${res.stderr}`.trim(),
        checkedAt: new Date().toISOString(),
      };
    } finally {
      session.close();
    }
  }

  async fetchLogs(service: ServiceAsset, server: ServerConnectionConfig): Promise<string> {
    const { spec } = requireCustomSpec(service);
    if (!spec.logCommand?.trim()) return '（未配置自定义日志查看命令）';
    const session = new SshSession(server);
    try {
      await session.connect();
      const res = await session.exec({ command: spec.logCommand.trim() });
      return `${res.stdout}${res.stderr ? `\n${res.stderr}` : ''}`.trim();
    } finally {
      session.close();
    }
  }
}
