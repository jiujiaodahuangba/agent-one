import fs from 'node:fs';
import path from 'node:path';
import type { ServiceAsset, ServiceStack } from '../shared/types';

export interface DiscoveredServiceCandidate {
  id: string;
  name: string;
  displayName: string;
  stack: ServiceStack;
  repoPath: string;
  subModule?: string;
  libraryOnly: boolean;
  packageManager?: 'pnpm' | 'yarn' | 'npm';
  buildCommand?: string;
  outputDir?: string;
  summary: string;
}

export interface WorkspaceScanResult {
  ok: boolean;
  rootDir: string;
  discovered: DiscoveredServiceCandidate[];
  addedCount: number;
  skippedCount: number;
  warnings: string[];
  error?: string;
}

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.idea',
  '.vscode',
  '.agent-one-worktrees',
  'target',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'out',
  'release',
  'coverage',
  '__pycache__',
  '.gradle',
]);

const FRONTEND_DEPS = [
  'vue',
  'react',
  'react-dom',
  'vite',
  'next',
  'nuxt',
  '@angular/core',
  'svelte',
  'umi',
  '@vue/cli-service',
];

const LIBRARY_NAME_HINTS = [
  'api',
  'sdk',
  'common',
  'commons',
  'client',
  'core',
  'model',
  'dto',
  'spi',
  'facade',
  'starter',
  'parent',
  'filter',
  'meta',
  'driver',
  'dbsync',
  'protocol',
  'sink',
  'store',
  'adapter',
  'parse',
  'util',
  'utils',
  'framework',
  'demo',
  'test',
  'example',
];

function slugifyId(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || `svc-${Date.now().toString(36)}`
  );
}

function safeReadText(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return '';
  }
}

function parseMavenArtifactId(pomXml: string, fallback: string): string {
  // Remove <parent>...</parent> block so we pick the module's own artifactId
  const withoutParent = pomXml.replace(/<parent>[\s\S]*?<\/parent>/gi, '');
  const m = withoutParent.match(/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/i);
  return m?.[1]?.trim() || fallback;
}

function parseMavenModules(pomXml: string): string[] {
  const block = pomXml.match(/<modules>([\s\S]*?)<\/modules>/i);
  if (!block) return [];
  const mods: string[] = [];
  const re = /<module>\s*([^<\s]+)\s*<\/module>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block[1])) !== null) {
    if (m[1]?.trim()) mods.push(m[1].trim());
  }
  return mods;
}

function isLikelyMavenLibrary(artifactId: string, pomXml: string): boolean {
  if (/<packaging>\s*pom\s*<\/packaging>/i.test(pomXml)) return true;
  if (/spring-boot-maven-plugin/i.test(pomXml)) return false;
  const lower = artifactId.toLowerCase();
  if (lower.endsWith('-server') || lower.endsWith('-service') || lower.endsWith('-app') || lower.endsWith('-web')) {
    return false;
  }
  return LIBRARY_NAME_HINTS.some(
    (hint) => lower === hint || lower.endsWith(`-${hint}`) || lower.endsWith(`.${hint}`),
  );
}

function normalizeMatchKey(raw: string): string {
  return (raw || '')
    .toLowerCase()
    .replace(/\.jar$/i, '')
    .replace(/[-_.](\d+\.)*\d+(-snapshot|-release)?$/i, '')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Matches a locally discovered candidate against services already bound to a server.
 * Used to scope workspace discovery strictly to real server-registered projects.
 */
export function matchCandidateToServerService(
  candidate: DiscoveredServiceCandidate,
  serverServices: ServiceAsset[],
): ServiceAsset | null {
  if (serverServices.length === 0) return null;
  const candRepo = path.resolve(candidate.repoPath || '').toLowerCase();
  const candSub = (candidate.subModule || '').toLowerCase();
  const candSubBase = path.basename(candSub);
  const candNameNorm = normalizeMatchKey(candidate.name);
  const candSubNorm = normalizeMatchKey(candSubBase);

  // 1. Exact repoPath + subModule + stack
  for (const svc of serverServices) {
    const svcRepo = svc.build.repoPath?.trim() ? path.resolve(svc.build.repoPath).toLowerCase() : '';
    const svcSub = (svc.build.subModule || '').toLowerCase();
    if (svcRepo && svcRepo === candRepo && svcSub === candSub && svc.stack === candidate.stack) {
      return svc;
    }
  }

  // 2. Match by start.sh jarName stem (highest-confidence deploy artifact match)
  for (const svc of serverServices) {
    const jarStem = normalizeMatchKey(svc.deploy?.dockerStartSh?.jarName || '');
    if (!jarStem) continue;
    if (jarStem === candNameNorm || (candSubNorm && jarStem === candSubNorm)) {
      return svc;
    }
  }

  // 3. Match by subModule when repo matches or service has no local repoPath yet
  if (candSub) {
    for (const svc of serverServices) {
      const svcRepo = svc.build.repoPath?.trim() ? path.resolve(svc.build.repoPath).toLowerCase() : '';
      const svcSub = (svc.build.subModule || '').toLowerCase();
      if (svcSub && svcSub === candSub && (!svcRepo || svcRepo === candRepo)) {
        return svc;
      }
    }
  }

  // 4. Match by normalized service name / start.sh serviceName when unbound locally
  for (const svc of serverServices) {
    const hasRepo = Boolean(svc.build.repoPath?.trim());
    if (hasRepo && path.resolve(svc.build.repoPath).toLowerCase() !== candRepo) continue;
    const names = [
      svc.name,
      svc.displayName || '',
      svc.deploy?.dockerStartSh?.serviceName || '',
    ]
      .map(normalizeMatchKey)
      .filter(Boolean);
    if (names.includes(candNameNorm) || (candSubNorm && names.includes(candSubNorm))) {
      return svc;
    }
  }

  return null;
}

function detectPackageManager(dir: string): 'pnpm' | 'yarn' | 'npm' {
  if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(dir, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

function inspectMavenDir(dir: string): DiscoveredServiceCandidate[] {
  const pomPath = path.join(dir, 'pom.xml');
  if (!fs.existsSync(pomPath)) return [];
  const pomXml = safeReadText(pomPath);
  const folderName = path.basename(dir);
  const modules = parseMavenModules(pomXml);

  if (modules.length > 0) {
    const found: DiscoveredServiceCandidate[] = [];
    for (const mod of modules) {
      const modDir = path.join(dir, mod);
      const modPomPath = path.join(modDir, 'pom.xml');
      if (!fs.existsSync(modPomPath)) continue;
      const modPom = safeReadText(modPomPath);
      if (/<packaging>\s*pom\s*<\/packaging>/i.test(modPom)) continue;
      const artifactId = parseMavenArtifactId(modPom, path.basename(mod));
      const lib = isLikelyMavenLibrary(artifactId, modPom);
      found.push({
        id: `svc-${slugifyId(artifactId)}`,
        name: artifactId,
        displayName: artifactId,
        stack: 'maven',
        repoPath: dir,
        subModule: mod,
        libraryOnly: lib,
        summary: lib ? `Maven 公共库模块 (${mod})` : `Maven 后端服务模块 (${mod})`,
      });
    }
    if (found.length > 0) return found;
  }

  const artifactId = parseMavenArtifactId(pomXml, folderName);
  const lib = isLikelyMavenLibrary(artifactId, pomXml);
  return [
    {
      id: `svc-${slugifyId(artifactId)}`,
      name: artifactId,
      displayName: artifactId,
      stack: 'maven',
      repoPath: dir,
      libraryOnly: lib,
      summary: lib ? 'Maven 公共库项目' : 'Maven 后端服务',
    },
  ];
}

function inspectNodeDir(dir: string): DiscoveredServiceCandidate | null {
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(safeReadText(pkgPath)) as Record<string, unknown>;
  } catch {
    return null;
  }

  const deps = {
    ...((pkg.dependencies as Record<string, string>) || {}),
    ...((pkg.devDependencies as Record<string, string>) || {}),
  };
  const scripts = (pkg.scripts as Record<string, string>) || {};
  const pm = detectPackageManager(dir);
  const isFrontend = FRONTEND_DEPS.some((dep) => dep in deps);
  const stack: ServiceStack = isFrontend ? 'frontend' : 'node';
  const rawName = String(pkg.name || path.basename(dir))
    .replace(/^@[^/]+\//, '')
    .trim();
  const name = rawName || path.basename(dir);
  const hasBuild = Boolean(scripts.build);
  const outputDir = deps.next ? '.next' : deps.nuxt ? '.output' : 'dist';

  return {
    id: `svc-${slugifyId(name)}`,
    name,
    displayName: name,
    stack,
    repoPath: dir,
    libraryOnly: !hasBuild && !scripts.start && !scripts.serve,
    packageManager: pm,
    buildCommand: hasBuild ? `${pm} run build` : undefined,
    outputDir: isFrontend ? outputDir : undefined,
    summary: isFrontend
      ? `前端应用 (${pm}${hasBuild ? ' · build' : ''})`
      : `Node.js 服务 (${pm}${hasBuild ? ' · build' : ''})`,
  };
}

/**
 * Scan a local workspace folder (single repo OR parent folder containing multiple repos)
 * up to depth 2 and discover Maven / Frontend / Node services automatically.
 */
export function discoverWorkspaceServices(rootDir: string): DiscoveredServiceCandidate[] {
  const resolvedRoot = path.resolve((rootDir || '').trim());
  if (!resolvedRoot || !fs.existsSync(resolvedRoot)) {
    throw new Error(`目录不存在: ${rootDir}`);
  }
  const stat = fs.statSync(resolvedRoot);
  if (!stat.isDirectory()) {
    throw new Error(`目标路径不是目录: ${rootDir}`);
  }

  const results: DiscoveredServiceCandidate[] = [];
  const seenKeys = new Set<string>();

  const pushCandidate = (item: DiscoveredServiceCandidate) => {
    const key = `${item.repoPath.toLowerCase()}::${(item.subModule || '').toLowerCase()}::${item.stack}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    results.push(item);
  };

  const scanDir = (dir: string, depth: number) => {
    const mavenItems = inspectMavenDir(dir);
    const nodeItem = inspectNodeDir(dir);
    for (const m of mavenItems) pushCandidate(m);
    if (nodeItem) pushCandidate(nodeItem);

    // If this directory itself is already a concrete project root (has pom.xml or package.json),
    // don't recurse arbitrarily deep into its sub-folders except when it's a container folder.
    if (mavenItems.length > 0 || nodeItem) return;
    if (depth >= 2) return;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith('.') || IGNORED_DIRS.has(ent.name)) continue;
      scanDir(path.join(dir, ent.name), depth + 1);
    }
  };

  scanDir(resolvedRoot, 0);
  return results;
}

export function candidateToServiceAsset(c: DiscoveredServiceCandidate): ServiceAsset {
  return {
    id: c.id,
    name: c.name,
    displayName: c.displayName,
    enabled: true,
    stack: c.stack,
    libraryOnly: c.libraryOnly,
    build: {
      stack: c.stack,
      repoPath: c.repoPath,
      subModule: c.subModule,
      ...(c.stack === 'maven'
        ? {
            maven: {
              args: '-DskipTests',
              installLocallyWhenDep: c.libraryOnly,
            },
          }
        : {}),
      ...(c.stack === 'frontend' || c.stack === 'node'
        ? {
            node: {
              packageManager: c.packageManager || 'auto',
              buildCommand: c.buildCommand,
              outputDir: c.outputDir,
            },
          }
        : {}),
    },
  };
}
