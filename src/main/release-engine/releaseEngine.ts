import fs from 'node:fs';
import type {
  BackupEntry,
  BuildArtifact,
  DeployLogEntry,
  DeployPlan,
  DeployResult,
  DeployStepId,
  DeployTargetKind,
  PipelineStepState,
  ServerConnectionConfig,
  ServiceAsset,
  ServiceInspectResult,
  ServiceRuntimeStatus,
  ServiceStack,
  UploadProgress,
} from '../../shared/types';
import { CustomBuilder } from './builders/customBuilder';
import { FrontendBuilder } from './builders/frontendBuilder';
import { MavenBuilder } from './builders/mavenBuilder';
import { NodeServiceBuilder } from './builders/nodeBuilder';
import type { IArtifactBuilder } from './builders/types';
import { CustomScriptDeployer } from './deployers/customScriptDeployer';
import { DockerStartShDeployer } from './deployers/dockerStartShDeployer';
import { NodeRuntimeDeployer } from './deployers/nodeRuntimeDeployer';
import { SshStaticWebDeployer } from './deployers/sshStaticWebDeployer';
import type { IDeployTarget } from './deployers/types';
import { computeReleaseTargetLockKey, ReleaseQueue } from './releaseQueue';
import { formatTime, sanitizeSecrets } from './utils';

export interface ReleaseRunOptions {
  skipBuild?: boolean;
  skipHealthCheck?: boolean;
  installLocally?: boolean;
  signal?: AbortSignal;
  onQueued?: (position: number) => void;
  onLog?: (entry: DeployLogEntry) => void;
  onSteps?: (steps: PipelineStepState[]) => void;
  onUploadProgress?: (progress: UploadProgress) => void;
}

const DEFAULT_STEPS: Array<{ id: DeployStepId; label: string }> = [
  { id: 'prepare', label: '1. 预检与排队' },
  { id: 'build', label: '2. 构建产物' },
  { id: 'upload', label: '3. 上传校验' },
  { id: 'backup_switch', label: '4. 备份与切换' },
  { id: 'restart', label: '5. 重启重载' },
  { id: 'health_check', label: '6. 健康校验' },
];

export class ReleaseEngine {
  private builders = new Map<ServiceStack, IArtifactBuilder>();
  private deployers = new Map<DeployTargetKind, IDeployTarget>();
  private queue = new ReleaseQueue();
  private logSeq = 1;

  constructor() {
    this.registerBuilder(new MavenBuilder());
    this.registerBuilder(new FrontendBuilder());
    this.registerBuilder(new NodeServiceBuilder());
    this.registerBuilder(new CustomBuilder());

    this.registerDeployer(new DockerStartShDeployer());
    this.registerDeployer(new SshStaticWebDeployer());
    this.registerDeployer(new NodeRuntimeDeployer());
    this.registerDeployer(new CustomScriptDeployer());
  }

  registerBuilder(builder: IArtifactBuilder): void {
    this.builders.set(builder.stack, builder);
  }

  registerDeployer(deployer: IDeployTarget): void {
    this.deployers.set(deployer.kind, deployer);
  }

  getBuilder(stack: ServiceStack): IArtifactBuilder {
    const b = this.builders.get(stack);
    if (!b) throw new Error(`未注册技术栈构建器: ${stack}`);
    return b;
  }

  getDeployer(kind: DeployTargetKind): IDeployTarget {
    const d = this.deployers.get(kind);
    if (!d) throw new Error(`未注册部署器类型: ${kind}`);
    return d;
  }

  isTargetBusy(service: ServiceAsset): boolean {
    return this.queue.isBusy(computeReleaseTargetLockKey(service));
  }

  getActiveReleaseCount(): number {
    return this.queue.getTotalActive();
  }

  async inspectService(service: ServiceAsset): Promise<ServiceInspectResult> {
    return this.getBuilder(service.stack).inspect(service);
  }

  async dryRun(
    service: ServiceAsset,
    server?: ServerConnectionConfig,
  ): Promise<DeployPlan> {
    if (service.libraryOnly || !service.deploy) {
      const repoExists = Boolean(service.build.repoPath && fs.existsSync(service.build.repoPath));
      return {
        serviceId: service.id,
        serviceName: service.name,
        stack: service.stack,
        targetKind: 'library-only',
        serverLabel: '本地构建/安装（无远端部署目标）',
        steps: [
          `检查本地仓库: ${service.build.repoPath || '(未配置)'}`,
          service.stack === 'maven' ? '执行 mvn install -DskipTests 安装到本地仓' : `执行 ${service.stack} 构建`,
        ],
        warnings: repoExists ? [] : [`本地仓库目录不存在: ${service.build.repoPath || '(空)'}`],
        ready: repoExists,
      };
    }
    return this.getDeployer(service.deploy.kind).dryRun(service, server);
  }

  async listBackups(service: ServiceAsset, server: ServerConnectionConfig): Promise<BackupEntry[]> {
    if (!service.deploy) return [];
    return this.getDeployer(service.deploy.kind).listBackups(service, server);
  }

  async checkStatus(
    service: ServiceAsset,
    server: ServerConnectionConfig,
  ): Promise<ServiceRuntimeStatus> {
    if (!service.deploy) {
      return {
        serviceId: service.id,
        serviceName: service.name,
        stack: service.stack,
        status: 'unknown',
        summary: '该服务为纯构建库，无远端运行目标',
        checkedAt: new Date().toISOString(),
      };
    }
    return this.getDeployer(service.deploy.kind).checkStatus(service, server);
  }

  async fetchLogs(
    service: ServiceAsset,
    server: ServerConnectionConfig,
    lines = 120,
  ): Promise<string> {
    if (!service.deploy) return '（该服务无远端运行目标）';
    return this.getDeployer(service.deploy.kind).fetchLogs(service, server, lines);
  }

  async deployService(
    service: ServiceAsset,
    server: ServerConnectionConfig | undefined,
    options: ReleaseRunOptions = {},
  ): Promise<DeployResult> {
    const lockKey = computeReleaseTargetLockKey(service);
    return this.queue.enqueue(
      lockKey,
      () => this.executeDeployInternal(service, server, options),
      options.onQueued,
    );
  }

  async rollbackService(
    service: ServiceAsset,
    server: ServerConnectionConfig,
    backup: BackupEntry,
    options: ReleaseRunOptions = {},
  ): Promise<DeployResult> {
    if (!service.deploy) {
      return {
        ok: false,
        serviceId: service.id,
        serviceName: service.name,
        action: 'rollback',
        summary: `服务 ${service.name} 未配置远端部署目标，无法回滚`,
        steps: [],
      };
    }
    const lockKey = computeReleaseTargetLockKey(service);
    return this.queue.enqueue(
      lockKey,
      () => this.executeRollbackInternal(service, server, backup, options),
      options.onQueued,
    );
  }

  private createSteps(): PipelineStepState[] {
    return DEFAULT_STEPS.map((s) => ({ id: s.id, label: s.label, status: 'pending' }));
  }

  private async executeDeployInternal(
    service: ServiceAsset,
    server: ServerConnectionConfig | undefined,
    options: ReleaseRunOptions,
  ): Promise<DeployResult> {
    const steps = this.createSteps();
    const tailLines: string[] = [];
    const secrets = [server?.password, server?.privateKeyPassphrase];
    let activeStep: DeployStepId = 'prepare';
    let tempArtifactPath: string | undefined;

    const emitSteps = () => options.onSteps?.(steps.map((s) => ({ ...s })));
    const setStep = (id: DeployStepId, status: PipelineStepState['status'], message?: string) => {
      const step = steps.find((s) => s.id === id);
      if (!step) return;
      const now = Date.now();
      step.status = status;
      if (message !== undefined) step.message = message;
      if (status === 'running') {
        step.startedAt = now;
        step.finishedAt = undefined;
        step.durationMs = undefined;
      } else if (status === 'success' || status === 'failed' || status === 'skipped') {
        step.finishedAt = now;
        if (step.startedAt) step.durationMs = now - step.startedAt;
      }
      emitSteps();
    };

    const log = (
      level: DeployLogEntry['level'],
      text: string,
      step?: DeployStepId,
    ) => {
      const clean = sanitizeSecrets(text, secrets);
      tailLines.push(`[${formatTime()}] [${level}] ${clean}`);
      if (tailLines.length > 80) tailLines.shift();
      options.onLog?.({
        id: this.logSeq++,
        timestamp: formatTime(),
        level,
        step,
        text: clean,
      });
    };

    try {
      setStep('prepare', 'running', '已获得目标发布锁，准备构建...');
      if (!service.libraryOnly && service.deploy && !server) {
        throw new Error(`未找到服务 ${service.name} 关联的服务器配置 (${service.deploy.serverId})`);
      }
      setStep('prepare', 'success', '预检通过');

      // Build or locate artifact
      activeStep = 'build';
      const builder = this.getBuilder(service.stack);
      let artifact: BuildArtifact;
      if (options.skipBuild && builder.locateExistingArtifact) {
        setStep('build', 'running', '跳过构建，定位现有产物...');
        artifact = await builder.locateExistingArtifact(service);
        setStep('build', 'skipped', `使用现有产物 ${artifact.fileName}`);
      } else {
        setStep('build', 'running', `正在执行 ${service.stack} 构建...`);
        artifact = await builder.build(service, {
          signal: options.signal,
          installLocally: options.installLocally || service.libraryOnly,
          onLog: log,
        });
        setStep('build', 'success', artifact.fileName);
      }
      if (artifact.temporary) tempArtifactPath = artifact.localPath;

      // Pure library / local install stops here
      if (service.libraryOnly || !service.deploy || options.installLocally) {
        setStep('upload', 'skipped', '纯库无需上传');
        setStep('backup_switch', 'skipped', '纯库无需部署');
        setStep('restart', 'skipped', '纯库无需重启');
        setStep('health_check', 'skipped', '纯库无需探活');
        const summary = `本地构建/安装完成: ${service.name} (${artifact.fileName})`;
        log('success', summary, 'build');
        return {
          ok: true,
          serviceId: service.id,
          serviceName: service.name,
          action: 'deploy',
          summary,
          artifactPath: artifact.localPath,
          steps,
          tailLog: tailLines.slice(-40).join('\n'),
        };
      }

      const deployer = this.getDeployer(service.deploy.kind);
      const outcome = await deployer.deploy(service, artifact, {
        server: server!,
        signal: options.signal,
        skipHealthCheck: options.skipHealthCheck,
        steps,
        setStep,
        setActiveStep: (id) => {
          activeStep = id;
        },
        onLog: log,
        onUploadProgress: options.onUploadProgress,
      });

      log(outcome.warning ? 'warn' : 'success', outcome.summary);
      return {
        ok: true,
        serviceId: service.id,
        serviceName: service.name,
        action: 'deploy',
        summary: outcome.summary,
        warning: outcome.warning,
        backupName: outcome.backupName,
        artifactPath: artifact.localPath,
        pid: outcome.pid,
        port: outcome.port,
        steps,
        tailLog: tailLines.slice(-40).join('\n'),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStep(activeStep, 'failed', msg);
      log('error', `发布失败 (${activeStep}): ${msg}`, activeStep);
      return {
        ok: false,
        serviceId: service.id,
        serviceName: service.name,
        action: 'deploy',
        summary: msg,
        failedStep: activeStep,
        steps,
        tailLog: tailLines.slice(-50).join('\n'),
      };
    } finally {
      if (tempArtifactPath && fs.existsSync(tempArtifactPath)) {
        try {
          fs.unlinkSync(tempArtifactPath);
        } catch {
          // ignore
        }
      }
    }
  }

  private async executeRollbackInternal(
    service: ServiceAsset,
    server: ServerConnectionConfig,
    backup: BackupEntry,
    options: ReleaseRunOptions,
  ): Promise<DeployResult> {
    const steps: PipelineStepState[] = [
      { id: 'backup_switch', label: '1. 恢复备份', status: 'pending' },
      { id: 'restart', label: '2. 重启重载', status: 'pending' },
      { id: 'health_check', label: '3. 健康校验', status: 'pending' },
    ];
    const tailLines: string[] = [];
    const secrets = [server.password, server.privateKeyPassphrase];
    let activeStep: DeployStepId = 'backup_switch';

    const setStep = (id: DeployStepId, status: PipelineStepState['status'], message?: string) => {
      const step = steps.find((s) => s.id === id);
      if (!step) return;
      step.status = status;
      if (message !== undefined) step.message = message;
      options.onSteps?.(steps.map((s) => ({ ...s })));
    };
    const log = (level: DeployLogEntry['level'], text: string, step?: DeployStepId) => {
      const clean = sanitizeSecrets(text, secrets);
      tailLines.push(`[${formatTime()}] [${level}] ${clean}`);
      if (tailLines.length > 80) tailLines.shift();
      options.onLog?.({ id: this.logSeq++, timestamp: formatTime(), level, step, text: clean });
    };

    try {
      const deployer = this.getDeployer(service.deploy!.kind);
      const outcome = await deployer.rollback(service, backup, {
        server,
        signal: options.signal,
        skipHealthCheck: options.skipHealthCheck,
        steps,
        setStep,
        setActiveStep: (id) => {
          activeStep = id;
        },
        onLog: log,
      });
      return {
        ok: true,
        serviceId: service.id,
        serviceName: service.name,
        action: 'rollback',
        summary: outcome.summary,
        warning: outcome.warning,
        backupName: outcome.backupName,
        pid: outcome.pid,
        port: outcome.port,
        steps,
        tailLog: tailLines.slice(-40).join('\n'),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStep(activeStep, 'failed', msg);
      log('error', `回滚失败: ${msg}`, activeStep);
      return {
        ok: false,
        serviceId: service.id,
        serviceName: service.name,
        action: 'rollback',
        summary: msg,
        failedStep: activeStep,
        backupName: backup.name,
        steps,
        tailLog: tailLines.slice(-50).join('\n'),
      };
    }
  }
}
