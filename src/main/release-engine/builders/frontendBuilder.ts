import fs from 'node:fs';
import path from 'node:path';
import type {
  BuildArtifact,
  ServiceAsset,
  ServiceInspectResult,
} from '../../../shared/types';
import { inspectGitRepo } from '../gitService';
import { archiveDirectoryToTarGz, runLocalCommand, splitCommandArgs } from '../utils';
import type { BuildContext, IArtifactBuilder } from './types';

export type NodePackageManager = 'pnpm' | 'yarn' | 'npm';

export function detectNodePackageManager(
  workDir: string,
  preferred?: 'auto' | 'pnpm' | 'npm' | 'yarn',
): NodePackageManager {
  if (preferred && preferred !== 'auto') return preferred;
  const checkDirs = [workDir, path.dirname(workDir)];
  for (const dir of checkDirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml')) || fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) {
      return 'pnpm';
    }
    if (fs.existsSync(path.join(dir, 'yarn.lock'))) {
      return 'yarn';
    }
    if (fs.existsSync(path.join(dir, 'package-lock.json'))) {
      return 'npm';
    }
  }
  return 'npm';
}

export function resolveNodeWorkDir(service: ServiceAsset): string {
  const repoPath = (service.build.repoPath || '').trim();
  const sub = (service.build.subModule || '').trim();
  return sub ? path.resolve(repoPath, sub) : repoPath;
}

export function resolveFrontendOutputDir(service: ServiceAsset): string {
  const workDir = resolveNodeWorkDir(service);
  const configured = (service.build.node?.outputDir || '').trim();
  if (configured) return path.resolve(workDir, configured);
  for (const candidate of ['dist', 'build', '.output/public', 'out']) {
    const full = path.join(workDir, candidate);
    if (fs.existsSync(full) && fs.statSync(full).isDirectory()) return full;
  }
  return path.join(workDir, 'dist');
}

function buildNodeEnv(nodePath?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { CI: 'true' };
  const trimmed = nodePath?.trim();
  if (trimmed) {
    const binDir = fs.existsSync(trimmed) && fs.statSync(trimmed).isFile() ? path.dirname(trimmed) : trimmed;
    const pathKey =
      Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ??
      (process.platform === 'win32' ? 'Path' : 'PATH');
    env[pathKey] = `${binDir}${path.delimiter}${process.env[pathKey] ?? ''}`;
  }
  return env;
}

async function runShellStep(
  commandLine: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  ctx: BuildContext,
): Promise<void> {
  const tokens = splitCommandArgs(commandLine);
  if (tokens.length === 0) throw new Error('构建命令为空');
  const [cmd, ...args] = tokens;
  const useShell = process.platform === 'win32';
  ctx.onLog('cmd', commandLine, 'build');
  const res = await runLocalCommand({
    command: cmd,
    args,
    cwd,
    env,
    useShell,
    signal: ctx.signal,
    onStdoutLine: (line) => ctx.onLog('info', line, 'build'),
    onStderrLine: (line) => ctx.onLog(/error|err!/i.test(line) ? 'error' : 'warn', line, 'build'),
  });
  if (res.code !== 0) {
    throw new Error(`命令执行失败（退出码 ${res.code}）: ${commandLine}`);
  }
}

export function shouldInstallNodeDeps(workDir: string, repoRoot: string, dirtyFiles: string[]): boolean {
  const hasNodeModules =
    fs.existsSync(path.join(workDir, 'node_modules')) ||
    fs.existsSync(path.join(repoRoot, 'node_modules'));
  if (!hasNodeModules) return true;
  return dirtyFiles.some((f) =>
    /(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/i.test(f),
  );
}

export class FrontendBuilder implements IArtifactBuilder {
  readonly stack = 'frontend' as const;

  async inspect(service: ServiceAsset): Promise<ServiceInspectResult> {
    const repoPath = (service.build.repoPath || '').trim();
    const workDir = resolveNodeWorkDir(service);
    const repoExists = Boolean(workDir && fs.existsSync(workDir));
    const warnings: string[] = [];
    if (!repoExists) {
      warnings.push(`前端项目目录不存在: ${workDir || '(未配置)'}`);
    }
    const git = repoPath && fs.existsSync(repoPath) ? await inspectGitRepo(repoPath) : null;
    const pm = repoExists ? detectNodePackageManager(workDir, service.build.node?.packageManager) : undefined;
    if (repoExists && !fs.existsSync(path.join(workDir, 'package.json'))) {
      warnings.push('项目目录未检测到 package.json');
    }
    const outDir = repoExists ? resolveFrontendOutputDir(service) : '';
    let latestArtifact: ServiceInspectResult['latestArtifact'];
    if (outDir && fs.existsSync(outDir)) {
      try {
        const stat = fs.statSync(outDir);
        latestArtifact = {
          path: outDir,
          name: path.basename(outDir),
          sizeBytes: 0,
          mtimeMs: stat.mtimeMs,
        };
      } catch {
        // ignore
      }
    }

    return {
      serviceId: service.id,
      serviceName: service.name,
      stack: 'frontend',
      repoExists,
      isGitRepo: Boolean(git?.isGitRepo),
      currentBranch: git?.currentBranch,
      branches: git?.branches || [],
      isDirty: Boolean(git?.isDirty),
      dirtyFiles: git?.dirtyFiles || [],
      lastCommit: git?.lastCommit,
      detectedPackageManager: pm,
      latestArtifact,
      warnings,
    };
  }

  async locateExistingArtifact(service: ServiceAsset): Promise<BuildArtifact> {
    const repoPath = (service.build.repoPath || '').trim();
    const outDir = resolveFrontendOutputDir(service);
    if (!fs.existsSync(outDir)) {
      throw new Error(`未找到已构建的前端产物目录: ${outDir}，请先执行构建`);
    }
    const packed = await archiveDirectoryToTarGz({
      sourceDir: outDir,
      archivePrefix: service.name,
    });
    const git = repoPath && fs.existsSync(repoPath) ? await inspectGitRepo(repoPath) : null;
    return {
      serviceId: service.id,
      serviceName: service.name,
      stack: 'frontend',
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
      throw new Error(`前端项目目录不存在: ${workDir || '(空)'}`);
    }
    if (!fs.existsSync(path.join(workDir, 'package.json'))) {
      throw new Error(`前端目录缺少 package.json: ${workDir}`);
    }

    const nodeCfg = service.build.node || {};
    const pm = detectNodePackageManager(workDir, nodeCfg.packageManager);
    const env = buildNodeEnv(nodeCfg.nodePath);
    const git = repoPath && fs.existsSync(repoPath) ? await inspectGitRepo(repoPath) : null;

    const needsInstall = shouldInstallNodeDeps(workDir, repoPath, git?.dirtyFiles || []);
    if (needsInstall) {
      const installCmd =
        nodeCfg.installCommand?.trim() ||
        (pm === 'pnpm' ? 'pnpm install --frozen-lockfile' : pm === 'yarn' ? 'yarn install --frozen-lockfile' : 'npm ci');
      ctx.onLog('info', `检测到依赖变更或缺少 node_modules，执行安装 (${pm})...`, 'build');
      try {
        await runShellStep(installCmd, workDir, env, ctx);
      } catch (err) {
        // Fallback when lockfile is out of sync and no custom installCommand was set
        if (!nodeCfg.installCommand?.trim() && /frozen-lockfile|npm ci/i.test(installCmd)) {
          ctx.onLog('warn', `严格锁文件安装失败，回退常规 ${pm} install 重试`, 'build');
          await runShellStep(`${pm} install`, workDir, env, ctx);
        } else {
          throw err;
        }
      }
    } else {
      ctx.onLog('info', `node_modules 已就绪且依赖文件未变更，跳过 ${pm} install`, 'build');
    }

    const buildCmd = nodeCfg.buildCommand?.trim() || `${pm} run build`;
    await runShellStep(buildCmd, workDir, env, ctx);

    const outDir = resolveFrontendOutputDir(service);
    if (!fs.existsSync(outDir)) {
      throw new Error(`前端构建完成，但未找到产物目录: ${outDir}`);
    }

    ctx.onLog('info', `正在将前端静态产物 ${outDir} 打包为 .tar.gz...`, 'build');
    const packed = await archiveDirectoryToTarGz({
      sourceDir: outDir,
      archivePrefix: service.name,
      signal: ctx.signal,
    });
    ctx.onLog(
      'success',
      `前端构建与归档完成: ${packed.fileName}（${(packed.sizeBytes / 1024 / 1024).toFixed(2)} MB）`,
      'build',
    );

    return {
      serviceId: service.id,
      serviceName: service.name,
      stack: 'frontend',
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
