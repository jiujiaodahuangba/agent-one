import fs from 'node:fs';
import path from 'node:path';
import type {
  BuildArtifact,
  ServiceAsset,
  ServiceInspectResult,
} from '../../../shared/types';
import { inspectGitRepo } from '../gitService';
import { archiveDirectoryToTarGz, runLocalCommand, splitCommandArgs } from '../utils';
import {
  detectNodePackageManager,
  resolveNodeWorkDir,
  shouldInstallNodeDeps,
} from './frontendBuilder';
import type { BuildContext, IArtifactBuilder } from './types';

function readPackageScripts(workDir: string): Record<string, string> {
  try {
    const raw = fs.readFileSync(path.join(workDir, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.scripts === 'object' ? parsed.scripts : {};
  } catch {
    return {};
  }
}

export class NodeServiceBuilder implements IArtifactBuilder {
  readonly stack = 'node' as const;

  async inspect(service: ServiceAsset): Promise<ServiceInspectResult> {
    const repoPath = (service.build.repoPath || '').trim();
    const workDir = resolveNodeWorkDir(service);
    const repoExists = Boolean(workDir && fs.existsSync(workDir));
    const warnings: string[] = [];
    if (!repoExists) warnings.push(`Node 服务目录不存在: ${workDir || '(未配置)'}`);
    const git = repoPath && fs.existsSync(repoPath) ? await inspectGitRepo(repoPath) : null;
    const pm = repoExists ? detectNodePackageManager(workDir, service.build.node?.packageManager) : undefined;
    if (repoExists && !fs.existsSync(path.join(workDir, 'package.json'))) {
      warnings.push('目录未检测到 package.json');
    }

    return {
      serviceId: service.id,
      serviceName: service.name,
      stack: 'node',
      repoExists,
      isGitRepo: Boolean(git?.isGitRepo),
      currentBranch: git?.currentBranch,
      branches: git?.branches || [],
      isDirty: Boolean(git?.isDirty),
      dirtyFiles: git?.dirtyFiles || [],
      lastCommit: git?.lastCommit,
      detectedPackageManager: pm,
      warnings,
    };
  }

  async locateExistingArtifact(service: ServiceAsset): Promise<BuildArtifact> {
    const repoPath = (service.build.repoPath || '').trim();
    const workDir = resolveNodeWorkDir(service);
    if (!fs.existsSync(workDir)) {
      throw new Error(`Node 服务目录不存在: ${workDir}`);
    }
    const packed = await archiveDirectoryToTarGz({
      sourceDir: workDir,
      archivePrefix: service.name,
      excludes: ['.git', 'node_modules', '.env', '.env.local', '*.log'],
    });
    const git = repoPath && fs.existsSync(repoPath) ? await inspectGitRepo(repoPath) : null;
    return {
      serviceId: service.id,
      serviceName: service.name,
      stack: 'node',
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

  async build(service: ServiceAsset, ctx: BuildContext): Promise<BuildArtifact> {
    const repoPath = (service.build.repoPath || '').trim();
    const workDir = resolveNodeWorkDir(service);
    if (!workDir || !fs.existsSync(workDir)) {
      throw new Error(`Node 服务目录不存在: ${workDir || '(空)'}`);
    }
    if (!fs.existsSync(path.join(workDir, 'package.json'))) {
      throw new Error(`Node 服务目录缺少 package.json: ${workDir}`);
    }

    const nodeCfg = service.build.node || {};
    const pm = detectNodePackageManager(workDir, nodeCfg.packageManager);
    const git = repoPath && fs.existsSync(repoPath) ? await inspectGitRepo(repoPath) : null;
    const useShell = process.platform === 'win32';
    const env: NodeJS.ProcessEnv = { CI: 'true' };

    const runStep = async (cmdLine: string) => {
      const [cmd, ...args] = splitCommandArgs(cmdLine);
      ctx.onLog('cmd', cmdLine, 'build');
      const res = await runLocalCommand({
        command: cmd,
        args,
        cwd: workDir,
        env,
        useShell,
        signal: ctx.signal,
        onStdoutLine: (line) => ctx.onLog('info', line, 'build'),
        onStderrLine: (line) => ctx.onLog(/error|err!/i.test(line) ? 'error' : 'warn', line, 'build'),
      });
      if (res.code !== 0) {
        throw new Error(`Node 构建命令失败（退出码 ${res.code}）: ${cmdLine}`);
      }
    };

    if (shouldInstallNodeDeps(workDir, repoPath, git?.dirtyFiles || [])) {
      const installCmd = nodeCfg.installCommand?.trim() || `${pm} install`;
      await runStep(installCmd);
    }

    const scripts = readPackageScripts(workDir);
    const buildCmd = nodeCfg.buildCommand?.trim() || (scripts.build ? `${pm} run build` : '');
    if (buildCmd) {
      await runStep(buildCmd);
    } else {
      ctx.onLog('info', 'package.json 未定义 build 脚本，直接打包运行时源码与配置', 'build');
    }

    const packSource = nodeCfg.outputDir?.trim()
      ? path.resolve(workDir, nodeCfg.outputDir.trim())
      : workDir;
    if (!fs.existsSync(packSource)) {
      throw new Error(`Node 构建产物目录不存在: ${packSource}`);
    }

    const packed = await archiveDirectoryToTarGz({
      sourceDir: packSource,
      archivePrefix: service.name,
      excludes: ['.git', 'node_modules', '.env', '.env.local', '*.log'],
      signal: ctx.signal,
    });
    ctx.onLog(
      'success',
      `Node 服务归档完成: ${packed.fileName}（${(packed.sizeBytes / 1024 / 1024).toFixed(2)} MB）`,
      'build',
    );

    return {
      serviceId: service.id,
      serviceName: service.name,
      stack: 'node',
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
}
