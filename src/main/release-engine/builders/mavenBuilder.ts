import fs from 'node:fs';
import path from 'node:path';
import type {
  BuildArtifact,
  ServiceAsset,
  ServiceInspectResult,
} from '../../../shared/types';
import { inspectGitRepo } from '../gitService';
import { computeLocalMd5, runLocalCommand, splitCommandArgs } from '../utils';
import type { BuildContext, IArtifactBuilder } from './types';

const EXCLUDED_JAR_PATTERNS = [
  /-sources\.jar$/i,
  /-javadoc\.jar$/i,
  /-tests\.jar$/i,
  /-test-sources\.jar$/i,
  /^original-.*\.jar$/i,
  /-plain\.jar$/i,
];

function stripXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, '');
}

export function parseMavenModules(projectDir: string): { isMavenProject: boolean; modules: string[] } {
  const rootPom = path.join(projectDir, 'pom.xml');
  if (!fs.existsSync(rootPom)) {
    return { isMavenProject: false, modules: [] };
  }

  const found: string[] = [];
  const visited = new Set<string>();

  const walk = (baseDir: string, relativePrefix: string, depth: number) => {
    if (depth > 3) return;
    const pomPath = path.join(baseDir, 'pom.xml');
    if (!fs.existsSync(pomPath)) return;
    const realKey = path.resolve(pomPath).toLowerCase();
    if (visited.has(realKey)) return;
    visited.add(realKey);

    let xml = '';
    try {
      xml = stripXmlComments(fs.readFileSync(pomPath, 'utf8'));
    } catch {
      return;
    }

    const modulesBlocks = xml.match(/<modules\b[^>]*>[\s\S]*?<\/modules>/gi) ?? [];
    for (const block of modulesBlocks) {
      const moduleMatches = block.matchAll(/<module\b[^>]*>([\s\S]*?)<\/module>/gi);
      for (const m of moduleMatches) {
        const modName = m[1].trim();
        if (!modName) continue;
        const modDir = path.resolve(baseDir, modName);
        const rel = relativePrefix ? `${relativePrefix}/${modName}` : modName;
        const normalizedRel = rel.replace(/\\/g, '/').replace(/\/+/g, '/');
        if (fs.existsSync(path.join(modDir, 'pom.xml'))) {
          found.push(normalizedRel);
          walk(modDir, normalizedRel, depth + 1);
        }
      }
    }
  };

  walk(projectDir, '', 0);
  return { isMavenProject: true, modules: Array.from(new Set(found)) };
}

export interface JarFileCandidate {
  path: string;
  name: string;
  sizeBytes: number;
  mtimeMs: number;
  relativePath: string;
}

function collectJarsInDir(targetDir: string, projectDir: string): JarFileCandidate[] {
  if (!fs.existsSync(targetDir)) return [];
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(targetDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: JarFileCandidate[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.toLowerCase().endsWith('.jar')) continue;
    if (EXCLUDED_JAR_PATTERNS.some((re) => re.test(entry.name))) continue;
    const fullPath = path.join(targetDir, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      results.push({
        path: fullPath,
        name: entry.name,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
        relativePath: path.relative(projectDir, fullPath).replace(/\\/g, '/'),
      });
    } catch {
      // ignore
    }
  }
  return results;
}

export function scanMavenJars(projectDir: string, targetModule?: string): JarFileCandidate[] {
  if (!projectDir || !fs.existsSync(projectDir)) return [];
  const jars: JarFileCandidate[] = [];
  const mod = targetModule?.trim();
  if (mod) {
    jars.push(...collectJarsInDir(path.join(projectDir, mod, 'target'), projectDir));
  } else {
    jars.push(...collectJarsInDir(path.join(projectDir, 'target'), projectDir));
    const { modules } = parseMavenModules(projectDir);
    for (const m of modules) {
      jars.push(...collectJarsInDir(path.join(projectDir, m, 'target'), projectDir));
    }
  }
  return jars.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function buildMavenEnv(javaHome?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const trimmed = javaHome?.trim();
  if (trimmed) {
    env.JAVA_HOME = trimmed;
    const binDir = path.join(trimmed, 'bin');
    const pathKey =
      Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ??
      (process.platform === 'win32' ? 'Path' : 'PATH');
    env[pathKey] = `${binDir}${path.delimiter}${process.env[pathKey] ?? ''}`;
  }
  const existingOpts = process.env.MAVEN_OPTS ?? '';
  if (!existingOpts.includes('-Dfile.encoding=')) {
    env.MAVEN_OPTS = `${existingOpts} -Dfile.encoding=UTF-8`.trim();
  }
  return env;
}

export class MavenBuilder implements IArtifactBuilder {
  readonly stack = 'maven' as const;

  async inspect(service: ServiceAsset): Promise<ServiceInspectResult> {
    const repoPath = (service.build.repoPath || '').trim();
    const repoExists = Boolean(repoPath && fs.existsSync(repoPath));
    const warnings: string[] = [];
    if (!repoExists) {
      warnings.push(`仓库目录不存在: ${repoPath || '(未配置)'}`);
    }
    const git = repoExists ? await inspectGitRepo(repoPath) : null;
    const mavenInfo = repoExists ? parseMavenModules(repoPath) : { isMavenProject: false, modules: [] };
    if (repoExists && !mavenInfo.isMavenProject) {
      warnings.push('仓库根目录未检测到 pom.xml');
    }
    const jars = repoExists ? scanMavenJars(repoPath, service.build.subModule) : [];
    const latest = jars[0];

    return {
      serviceId: service.id,
      serviceName: service.name,
      stack: 'maven',
      repoExists,
      isGitRepo: Boolean(git?.isGitRepo),
      currentBranch: git?.currentBranch,
      branches: git?.branches || [],
      isDirty: Boolean(git?.isDirty),
      dirtyFiles: git?.dirtyFiles || [],
      lastCommit: git?.lastCommit,
      detectedModules: mavenInfo.modules,
      latestArtifact: latest
        ? { path: latest.path, name: latest.name, sizeBytes: latest.sizeBytes, mtimeMs: latest.mtimeMs }
        : undefined,
      warnings,
    };
  }

  async locateExistingArtifact(service: ServiceAsset): Promise<BuildArtifact> {
    const repoPath = (service.build.repoPath || '').trim();
    const jars = scanMavenJars(repoPath, service.build.subModule);
    if (jars.length === 0) {
      throw new Error(`未在 ${repoPath} 找到已打包的 JAR 文件，请先执行构建`);
    }
    const chosen = jars[0];
    const { md5, sizeBytes } = await computeLocalMd5(chosen.path);
    const git = await inspectGitRepo(repoPath);
    return {
      serviceId: service.id,
      serviceName: service.name,
      stack: 'maven',
      kind: 'file',
      localPath: chosen.path,
      fileName: chosen.name,
      sizeBytes,
      md5,
      gitBranch: git.currentBranch,
      gitCommit: git.lastCommit,
    };
  }

  async build(service: ServiceAsset, ctx: BuildContext): Promise<BuildArtifact> {
    const repoPath = (service.build.repoPath || '').trim();
    if (!repoPath || !fs.existsSync(repoPath)) {
      throw new Error(`Maven 项目目录不存在: ${repoPath || '(空)'}`);
    }
    if (!fs.existsSync(path.join(repoPath, 'pom.xml'))) {
      throw new Error(`项目根目录缺少 pom.xml: ${repoPath}`);
    }

    const mavenCfg = service.build.maven || {};
    const mvnExec = mavenCfg.mvnPath?.trim() || (process.platform === 'win32' ? 'mvn.cmd' : 'mvn');
    const defaultGoal = ctx.installLocally || service.libraryOnly
      ? 'clean install -DskipTests'
      : 'clean package -DskipTests';
    let args = splitCommandArgs(mavenCfg.args?.trim() || defaultGoal);
    if (ctx.installLocally && !args.includes('install')) {
      args = args.map((a) => (a === 'package' ? 'install' : a));
      if (!args.includes('install')) args.push('install');
    }

    if (mavenCfg.settingsXml?.trim() && !args.includes('-s') && !args.includes('--settings')) {
      args.push('-s', mavenCfg.settingsXml.trim());
    }
    if (mavenCfg.profiles?.trim() && !args.includes('-P') && !args.includes('--activate-profiles')) {
      args.push('-P', mavenCfg.profiles.trim());
    }
    const subModule = service.build.subModule?.trim();
    if (subModule && !args.includes('-pl') && !args.includes('--projects')) {
      args.push('-pl', subModule, '-am');
    }
    if (!args.includes('-B') && !args.includes('--batch-mode')) {
      args.unshift('-B');
    }
    args.push('-Dstyle.color=never');

    const quoteWinArg = (val: string) => (/\s/.test(val) && !/^".*"$/.test(val) ? `"${val}"` : val);
    const useShell = process.platform === 'win32';
    const finalCmd = useShell ? quoteWinArg(mvnExec) : mvnExec;
    const finalArgs = useShell ? args.map(quoteWinArg) : args;

    ctx.onLog('cmd', `${mvnExec} ${args.join(' ')}`, 'build');

    const res = await runLocalCommand({
      command: finalCmd,
      args: finalArgs,
      cwd: repoPath,
      env: buildMavenEnv(mavenCfg.javaHome),
      useShell,
      signal: ctx.signal,
      onStdoutLine: (line) => {
        const level = /\[ERROR\]/i.test(line) ? 'error' : /\[WARNING\]/i.test(line) ? 'warn' : 'info';
        ctx.onLog(level, line, 'build');
      },
      onStderrLine: (line) => ctx.onLog('warn', line, 'build'),
    });

    if (res.code !== 0) {
      throw new Error(`Maven 构建失败（退出码 ${res.code}）`);
    }

    const git = await inspectGitRepo(repoPath);
    if (ctx.installLocally || service.libraryOnly) {
      ctx.onLog('success', `Maven 本地安装完成（${service.name}）`, 'build');
      const jars = scanMavenJars(repoPath, subModule);
      const first = jars[0];
      return {
        serviceId: service.id,
        serviceName: service.name,
        stack: 'maven',
        kind: 'file',
        localPath: first?.path || path.join(repoPath, 'pom.xml'),
        fileName: first?.name || 'pom.xml',
        sizeBytes: first?.sizeBytes || 0,
        gitBranch: git.currentBranch,
        gitCommit: git.lastCommit,
      };
    }

    const jars = scanMavenJars(repoPath, subModule);
    if (jars.length === 0) {
      throw new Error(`Maven 打包完成，但未在 ${subModule || '.'}/target 下找到可部署 JAR`);
    }
    const chosen = jars[0];
    const { md5, sizeBytes } = await computeLocalMd5(chosen.path);
    ctx.onLog(
      'success',
      `Maven 打包成功: ${chosen.relativePath}（${(sizeBytes / 1024 / 1024).toFixed(2)} MB）`,
      'build',
    );
    return {
      serviceId: service.id,
      serviceName: service.name,
      stack: 'maven',
      kind: 'file',
      localPath: chosen.path,
      fileName: chosen.name,
      sizeBytes,
      md5,
      gitBranch: git.currentBranch,
      gitCommit: git.lastCommit,
    };
  }
}
