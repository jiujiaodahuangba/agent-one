import fs from 'node:fs';
import path from 'node:path';
import type {
  BuildArtifact,
  ServiceAsset,
  ServiceInspectResult,
} from '../../../shared/types';
import { inspectGitRepo } from '../gitService';
import { archiveDirectoryToTarGz, computeLocalMd5, runLocalCommand, splitCommandArgs } from '../utils';
import type { BuildContext, IArtifactBuilder } from './types';

export class CustomBuilder implements IArtifactBuilder {
  readonly stack = 'custom' as const;

  async inspect(service: ServiceAsset): Promise<ServiceInspectResult> {
    const repoPath = (service.build.repoPath || '').trim();
    const repoExists = Boolean(repoPath && fs.existsSync(repoPath));
    const git = repoExists ? await inspectGitRepo(repoPath) : null;
    const warnings: string[] = [];
    if (!repoExists) warnings.push(`目录不存在: ${repoPath || '(未配置)'}`);
    if (!service.build.custom?.buildCommand?.trim()) warnings.push('未配置自定义构建命令');
    return {
      serviceId: service.id,
      serviceName: service.name,
      stack: 'custom',
      repoExists,
      isGitRepo: Boolean(git?.isGitRepo),
      currentBranch: git?.currentBranch,
      branches: git?.branches || [],
      isDirty: Boolean(git?.isDirty),
      dirtyFiles: git?.dirtyFiles || [],
      lastCommit: git?.lastCommit,
      warnings,
    };
  }

  async locateExistingArtifact(service: ServiceAsset): Promise<BuildArtifact> {
    const repoPath = (service.build.repoPath || '').trim();
    const artifactSpec = (service.build.custom?.artifactPath || '').trim();
    if (!artifactSpec) {
      throw new Error('自定义构建未配置 artifactPath');
    }
    const targetPath = path.isAbsolute(artifactSpec) ? artifactSpec : path.resolve(repoPath, artifactSpec);
    if (!fs.existsSync(targetPath)) {
      throw new Error(`未找到自定义构建产物: ${targetPath}`);
    }
    const git = repoPath && fs.existsSync(repoPath) ? await inspectGitRepo(repoPath) : null;
    const stat = fs.statSync(targetPath);
    if (stat.isDirectory()) {
      const packed = await archiveDirectoryToTarGz({ sourceDir: targetPath, archivePrefix: service.name });
      return {
        serviceId: service.id,
        serviceName: service.name,
        stack: 'custom',
        kind: 'archive',
        localPath: packed.archivePath,
        fileName: packed.fileName,
        sizeBytes: packed.sizeBytes,
        md5: packed.md5,
        gitBranch: git?.currentBranch,
        gitCommit: git?.lastCommit,
        temporary: true,
      };
    }
    const { md5, sizeBytes } = await computeLocalMd5(targetPath);
    return {
      serviceId: service.id,
      serviceName: service.name,
      stack: 'custom',
      kind: 'file',
      localPath: targetPath,
      fileName: path.basename(targetPath),
      sizeBytes,
      md5,
      gitBranch: git?.currentBranch,
      gitCommit: git?.lastCommit,
    };
  }

  async build(service: ServiceAsset, ctx: BuildContext): Promise<BuildArtifact> {
    const repoPath = (service.build.repoPath || '').trim();
    const cmdLine = (service.build.custom?.buildCommand || '').trim();
    if (!repoPath || !fs.existsSync(repoPath)) {
      throw new Error(`项目目录不存在: ${repoPath || '(空)'}`);
    }
    if (!cmdLine) {
      throw new Error('自定义服务未配置 buildCommand');
    }

    const [cmd, ...args] = splitCommandArgs(cmdLine);
    ctx.onLog('cmd', cmdLine, 'build');
    const res = await runLocalCommand({
      command: cmd,
      args,
      cwd: repoPath,
      useShell: true,
      signal: ctx.signal,
      onStdoutLine: (line) => ctx.onLog('info', line, 'build'),
      onStderrLine: (line) => ctx.onLog('warn', line, 'build'),
    });
    if (res.code !== 0) {
      throw new Error(`自定义构建命令失败（退出码 ${res.code}）`);
    }
    return this.locateExistingArtifact(service);
  }
}
