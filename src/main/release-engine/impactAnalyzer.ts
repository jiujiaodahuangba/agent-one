import fs from 'node:fs';
import path from 'node:path';
import {
  detectRiskSignals,
  isDocsOrCommentsOnlyFile,
} from '../../shared/policy';
import type {
  DependencyEdge,
  ImpactAnalysisResult,
  ImpactServiceEntry,
  ReleasePlanStep,
  ServiceAsset,
} from '../../shared/types';
import { inspectGitRepo } from './gitService';

function stripXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, '');
}

function normalizePathKey(p: string): string {
  const resolved = path.resolve((p || '').trim()).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

interface MavenPomInfo {
  groupId: string;
  artifactId: string;
  dependencies: Array<{ groupId?: string; artifactId: string }>;
  modules: string[];
}

function parseSinglePom(pomPath: string): MavenPomInfo | null {
  if (!fs.existsSync(pomPath)) return null;
  let xml = '';
  try {
    xml = stripXmlComments(fs.readFileSync(pomPath, 'utf8'));
  } catch {
    return null;
  }

  const parentMatch = xml.match(/<parent\b[^>]*>([\s\S]*?)<\/parent>/i);
  const parentGroupId = parentMatch?.[1]?.match(/<groupId\s*>([^<]+)<\/groupId>/i)?.[1]?.trim() || '';

  const withoutParent = xml.replace(/<parent\b[^>]*>[\s\S]*?<\/parent>/i, '');
  const withoutDeps = withoutParent
    .replace(/<dependencies\b[^>]*>[\s\S]*?<\/dependencies>/gi, '')
    .replace(/<dependencyManagement\b[^>]*>[\s\S]*?<\/dependencyManagement>/gi, '')
    .replace(/<build\b[^>]*>[\s\S]*?<\/build>/gi, '');

  const ownGroupId = withoutDeps.match(/<groupId\s*>([^<]+)<\/groupId>/i)?.[1]?.trim() || parentGroupId;
  const artifactId = withoutDeps.match(/<artifactId\s*>([^<]+)<\/artifactId>/i)?.[1]?.trim() || '';

  const modules: string[] = [];
  const modBlocks = xml.match(/<modules\b[^>]*>[\s\S]*?<\/modules>/gi) || [];
  for (const block of modBlocks) {
    for (const m of block.matchAll(/<module\b[^>]*>([\s\S]*?)<\/module>/gi)) {
      const mod = m[1].trim();
      if (mod) modules.push(mod);
    }
  }

  // Extract <dependencies> outside <dependencyManagement> and <build>
  const strippedMgmt = xml
    .replace(/<dependencyManagement\b[^>]*>[\s\S]*?<\/dependencyManagement>/gi, '')
    .replace(/<build\b[^>]*>[\s\S]*?<\/build>/gi, '');
  const dependencies: Array<{ groupId?: string; artifactId: string }> = [];
  const depBlocks = strippedMgmt.match(/<dependencies\b[^>]*>[\s\S]*?<\/dependencies>/gi) || [];
  for (const block of depBlocks) {
    for (const depMatch of block.matchAll(/<dependency\b[^>]*>([\s\S]*?)<\/dependency>/gi)) {
      const depXml = depMatch[1];
      const depArt = depXml.match(/<artifactId\s*>([^<]+)<\/artifactId>/i)?.[1]?.trim();
      if (!depArt) continue;
      const depGrp = depXml.match(/<groupId\s*>([^<]+)<\/groupId>/i)?.[1]?.trim();
      dependencies.push({ groupId: depGrp, artifactId: depArt });
    }
  }

  return { groupId: ownGroupId, artifactId, dependencies, modules };
}

function collectMavenArtifactsAndDeps(repoPath: string, subModule?: string): {
  provided: Set<string>;
  required: Set<string>;
} {
  const provided = new Set<string>();
  const required = new Set<string>();
  const visited = new Set<string>();

  const scanDir = (dir: string, depth: number) => {
    if (depth > 3) return;
    const pomPath = path.join(dir, 'pom.xml');
    const key = normalizePathKey(pomPath);
    if (visited.has(key) || !fs.existsSync(pomPath)) return;
    visited.add(key);

    const info = parseSinglePom(pomPath);
    if (!info) return;
    if (info.artifactId) {
      provided.add(info.artifactId);
      if (info.groupId) provided.add(`${info.groupId}:${info.artifactId}`);
    }
    for (const dep of info.dependencies) {
      required.add(dep.artifactId);
      if (dep.groupId) required.add(`${dep.groupId}:${dep.artifactId}`);
    }
    for (const mod of info.modules) {
      scanDir(path.resolve(dir, mod), depth + 1);
    }
  };

  if (subModule?.trim()) {
    const subDir = path.resolve(repoPath, subModule.trim());
    scanDir(subDir, 0);
    // Also read root pom dependencies if root provides common artifacts
    const rootInfo = parseSinglePom(path.join(repoPath, 'pom.xml'));
    if (rootInfo) {
      for (const dep of rootInfo.dependencies) {
        required.add(dep.artifactId);
        if (dep.groupId) required.add(`${dep.groupId}:${dep.artifactId}`);
      }
    }
  } else {
    scanDir(repoPath, 0);
  }

  return { provided, required };
}

function collectPackageJsonIdentityAndDeps(repoPath: string, subModule?: string): {
  provided: Set<string>;
  required: Set<string>;
} {
  const provided = new Set<string>();
  const required = new Set<string>();

  const readPkg = (dir: string) => {
    const pkgPath = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch {
      return null;
    }
  };

  const workDir = subModule?.trim() ? path.resolve(repoPath, subModule.trim()) : repoPath;
  const pkg = readPkg(workDir);
  if (pkg) {
    if (typeof pkg.name === 'string' && pkg.name.trim()) {
      provided.add(pkg.name.trim());
    }
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const deps = pkg[field];
      if (deps && typeof deps === 'object') {
        for (const depName of Object.keys(deps)) {
          required.add(depName.trim());
        }
      }
    }
    // Check workspace sub-packages if root package defines workspaces
    const workspaces: string[] = Array.isArray(pkg.workspaces)
      ? pkg.workspaces
      : Array.isArray(pkg.workspaces?.packages)
        ? pkg.workspaces.packages
        : [];
    for (const pattern of workspaces) {
      const clean = String(pattern || '').replace(/\/?\*+$/, '');
      if (!clean) continue;
      const base = path.resolve(workDir, clean);
      if (!fs.existsSync(base)) continue;
      try {
        for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const childPkg = readPkg(path.join(base, entry.name));
          if (childPkg?.name) provided.add(String(childPkg.name).trim());
        }
      } catch {
        // ignore
      }
    }
  }
  return { provided, required };
}

/**
 * Automatically build the directed dependency graph across all configured ServiceAssets:
 * An edge `fromServiceId -> toServiceId` means `toServiceId` depends on `fromServiceId`,
 * so `fromServiceId` MUST be built/installed/deployed before `toServiceId`.
 */
export function buildServiceDependencyGraph(services: ServiceAsset[]): DependencyEdge[] {
  const enabled = services.filter((s) => s.enabled !== false);
  const edges: DependencyEdge[] = [];
  const edgeKeys = new Set<string>();

  const addEdge = (fromServiceId: string, toServiceId: string, reason: DependencyEdge['reason'], detail?: string) => {
    if (!fromServiceId || !toServiceId || fromServiceId === toServiceId) return;
    const key = `${fromServiceId}=>${toServiceId}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ fromServiceId, toServiceId, reason, detail });
  };

  // Map Maven coordinates & npm package names -> provider serviceId
  const mavenProviders = new Map<string, string>();
  const mavenMeta = new Map<string, { provided: Set<string>; required: Set<string> }>();
  const npmProviders = new Map<string, string>();
  const npmMeta = new Map<string, { provided: Set<string>; required: Set<string> }>();

  for (const svc of enabled) {
    const repoPath = (svc.build.repoPath || '').trim();
    if (!repoPath || !fs.existsSync(repoPath)) continue;

    if (svc.stack === 'maven' || fs.existsSync(path.join(repoPath, 'pom.xml'))) {
      const info = collectMavenArtifactsAndDeps(repoPath, svc.build.subModule);
      mavenMeta.set(svc.id, info);
      for (const coord of info.provided) {
        if (!mavenProviders.has(coord)) mavenProviders.set(coord, svc.id);
      }
    }

    if (svc.stack === 'frontend' || svc.stack === 'node') {
      const info = collectPackageJsonIdentityAndDeps(repoPath, svc.build.subModule);
      npmMeta.set(svc.id, info);
      for (const pkgName of info.provided) {
        if (!npmProviders.has(pkgName)) npmProviders.set(pkgName, svc.id);
      }
    }
  }

  for (const svc of enabled) {
    const m = mavenMeta.get(svc.id);
    if (m) {
      for (const req of m.required) {
        const providerId = mavenProviders.get(req);
        if (providerId && providerId !== svc.id) {
          addEdge(providerId, svc.id, 'maven-pom', req);
        }
      }
    }
    const n = npmMeta.get(svc.id);
    if (n) {
      for (const req of n.required) {
        const providerId = npmProviders.get(req);
        if (providerId && providerId !== svc.id) {
          addEdge(providerId, svc.id, 'package-json', req);
        }
      }
    }
    for (const depRef of svc.manualDependsOn || []) {
      const clean = depRef.trim();
      const target = enabled.find((s) => s.id === clean || s.name === clean);
      if (target && target.id !== svc.id) {
        addEdge(target.id, svc.id, 'manual', 'manualDependsOn');
      }
    }
  }

  return edges;
}

/**
 * Kahn topological sort over a subset of service IDs.
 * Returns sorted IDs and cycle nodes if a cycle exists.
 */
export function topologicalSortServices(
  serviceIds: string[],
  edges: DependencyEdge[],
): { ordered: string[]; hasCycle: boolean; cycleNodes: string[] } {
  const idSet = new Set(serviceIds);
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();

  for (const id of serviceIds) {
    inDegree.set(id, 0);
    adj.set(id, []);
  }

  for (const edge of edges) {
    if (!idSet.has(edge.fromServiceId) || !idSet.has(edge.toServiceId)) continue;
    adj.get(edge.fromServiceId)!.push(edge.toServiceId);
    inDegree.set(edge.toServiceId, (inDegree.get(edge.toServiceId) || 0) + 1);
  }

  const queue: string[] = [];
  for (const id of serviceIds) {
    if ((inDegree.get(id) || 0) === 0) queue.push(id);
  }

  const ordered: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    ordered.push(cur);
    for (const next of adj.get(cur) || []) {
      const deg = (inDegree.get(next) || 1) - 1;
      inDegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }

  const hasCycle = ordered.length < serviceIds.length;
  const orderedSet = new Set(ordered);
  const cycleNodes = hasCycle ? serviceIds.filter((id) => !orderedSet.has(id)) : [];
  return { ordered: hasCycle ? [...ordered, ...cycleNodes] : ordered, hasCycle, cycleNodes };
}

export interface AnalyzeImpactParams {
  services: ServiceAsset[];
  /** Optional filter to restrict scanning to relevant service IDs (still preserves graph edges) */
  scopeServiceIds?: string[];
  /** Optional explicit changed files map by repoPath (great for deterministic unit tests or dry-run) */
  changedFilesByRepo?: Record<string, string[]>;
  /** Optional mapping from configured service repoPath -> active task worktree directory */
  repoPathOverrides?: Record<string, string>;
  /** Optional pre-existing dirty files baseline (by repoPath) captured before task start */
  baselineDirtyFilesByRepo?: Record<string, Record<string, string>>;
  /** Optional base branch ref (e.g. main/develop) to detect branch commits on worktree or post-push branches */
  fallbackBaseRef?: string;
  /** Flag when caller is running in an unmerged worktree branch */
  isUnmergedWorktree?: boolean;
}

/**
 * Analyze git diffs across all relevant repositories, match files to ServiceAssets,
 * propagate downstream dependencies via pom.xml / package.json / manualDependsOn,
 * compute topological build/release order, and emit safety riskSignals.
 */
export async function analyzeWorkspaceImpact(
  params: AnalyzeImpactParams,
): Promise<ImpactAnalysisResult> {
  const enabledServices = params.services.filter((s) => s.enabled !== false);
  const overrideMap = new Map<string, string>();
  if (params.repoPathOverrides) {
    for (const [origRepo, overrideDir] of Object.entries(params.repoPathOverrides)) {
      if (origRepo?.trim() && overrideDir?.trim()) {
        overrideMap.set(normalizePathKey(origRepo), overrideDir.trim());
      }
    }
  }

  const effectiveServices: ServiceAsset[] = enabledServices.map((svc) => {
    const rp = (svc.build.repoPath || '').trim();
    if (!rp) return svc;
    const mapped = overrideMap.get(normalizePathKey(rp));
    if (!mapped) return svc;
    return {
      ...svc,
      build: { ...svc.build, repoPath: mapped },
    };
  });

  const serviceById = new Map(enabledServices.map((s) => [s.id, s]));
  const allEdges = buildServiceDependencyGraph(effectiveServices);

  // Collect changed files per unique repoPath (using effective worktree paths when overridden)
  const repoToFiles = new Map<string, string[]>();
  const uniqueRepos = new Map<string, string>();
  const scopedIds =
    params.scopeServiceIds && params.scopeServiceIds.length > 0
      ? new Set(params.scopeServiceIds)
      : null;

  for (const svc of effectiveServices) {
    const rp = (svc.build.repoPath || '').trim();
    if (!rp) continue;
    const key = normalizePathKey(rp);
    if (!uniqueRepos.has(key)) uniqueRepos.set(key, rp);
  }

  if (params.changedFilesByRepo) {
    for (const [rp, files] of Object.entries(params.changedFilesByRepo)) {
      const normKey = normalizePathKey(rp);
      const mapped = overrideMap.get(normKey);
      const cleanList = Array.from(
        new Set(files.map((f) => f.replace(/\\/g, '/').trim()).filter(Boolean)),
      );
      repoToFiles.set(normKey, cleanList);
      if (mapped) repoToFiles.set(normalizePathKey(mapped), cleanList);
    }
  } else {
    await Promise.all(
      Array.from(uniqueRepos.entries()).map(async ([key, rp]) => {
        if (!fs.existsSync(rp)) return;
        const git = await inspectGitRepo(rp, { fallbackBaseRef: params.fallbackBaseRef });
        if (!git.isGitRepo) return;
        const merged = Array.from(
          new Set([
            ...git.dirtyFiles,
            ...git.unpushedFiles,
            ...(git.committedSinceBaseFiles || []),
          ]),
        );
        if (merged.length > 0) repoToFiles.set(key, merged);
      }),
    );
  }

  // Match changed files to ServiceAssets
  const directImpact = new Map<string, string[]>();
  const allChangedFiles: string[] = [];

  const baselineByRepoKey = new Map<string, Set<string>>();
  if (params.baselineDirtyFilesByRepo) {
    for (const [rp, fpMap] of Object.entries(params.baselineDirtyFilesByRepo)) {
      if (!rp?.trim() || !fpMap) continue;
      const keys = Object.keys(fpMap).map((f) => f.replace(/\\/g, '/').trim()).filter(Boolean);
      if (keys.length > 0) {
        const normKey = normalizePathKey(rp);
        baselineByRepoKey.set(normKey, new Set(keys));
        const mapped = overrideMap.get(normKey);
        if (mapped) baselineByRepoKey.set(normalizePathKey(mapped), new Set(keys));
      }
    }
  }

  let dirtyUnrelatedFiles = false;
  for (const svc of effectiveServices) {
    if (scopedIds && !scopedIds.has(svc.id)) continue;
    const rp = (svc.build.repoPath || '').trim();
    if (!rp) continue;
    const normRp = normalizePathKey(rp);
    const baselineSet = baselineByRepoKey.get(normRp);
    const rawFiles = repoToFiles.get(normRp) || [];
    if (baselineSet && baselineSet.size > 0) {
      // If pre-existing dirty non-doc files sit in the build workspace of an impacted/scoped repo, flag dirty_unrelated_files
      const hasUnrelated = rawFiles.some((f) => baselineSet.has(f) && !isDocsOrCommentsOnlyFile(f));
      if (hasUnrelated) dirtyUnrelatedFiles = true;
    }
    const files = rawFiles;
    if (files.length === 0) continue;

    const subMod = (svc.build.subModule || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const matchedFiles = subMod
      ? files.filter(
          (f) =>
            f === subMod ||
            f.startsWith(`${subMod}/`) ||
            // Root pom.xml / root package.json affects sub-modules too
            f === 'pom.xml' ||
            f === 'package.json' ||
            f === 'pnpm-lock.yaml' ||
            f === 'package-lock.json',
        )
      : files;

    if (matchedFiles.length > 0) {
      directImpact.set(svc.id, matchedFiles);
      allChangedFiles.push(...matchedFiles);
    }
  }

  // Propagate downstream impacts along directed edges (from -> to)
  const impactedIds = new Set<string>(directImpact.keys());
  const adjacency = new Map<string, string[]>();
  for (const edge of allEdges) {
    const list = adjacency.get(edge.fromServiceId) || [];
    list.push(edge.toServiceId);
    adjacency.set(edge.fromServiceId, list);
  }

  const bfsQueue = Array.from(directImpact.keys());
  while (bfsQueue.length > 0) {
    const cur = bfsQueue.shift()!;
    const curFiles = directImpact.get(cur) || [];
    // If the directly changed service only changed docs/comments, don't propagate build/deploy
    if (curFiles.length > 0 && curFiles.every(isDocsOrCommentsOnlyFile)) continue;
    for (const downstream of adjacency.get(cur) || []) {
      if (!impactedIds.has(downstream)) {
        impactedIds.add(downstream);
        bfsQueue.push(downstream);
      }
    }
  }

  const topo = topologicalSortServices(Array.from(impactedIds), allEdges);
  const impactedServices: ImpactServiceEntry[] = [];
  const releasePlan: ReleasePlanStep[] = [];
  let sharedLibraryChanged = false;
  let stepOrder = 1;

  for (const id of topo.ordered) {
    const svc = serviceById.get(id);
    if (!svc) continue;
    const directFiles = directImpact.get(id) || [];
    const isDirect = directFiles.length > 0;
    const docsOnly = isDirect && directFiles.every(isDocsOrCommentsOnlyFile);

    const upstreamDeps = allEdges
      .filter((e) => e.toServiceId === id && impactedIds.has(e.fromServiceId))
      .map((e) => serviceById.get(e.fromServiceId)?.name || e.fromServiceId);

    const needsBuild = !docsOnly;
    const needsDeploy = !docsOnly && !svc.libraryOnly && Boolean(svc.deploy);
    if (svc.libraryOnly && !docsOnly) {
      sharedLibraryChanged = true;
    }

    impactedServices.push({
      serviceId: svc.id,
      serviceName: svc.name,
      stack: svc.stack,
      repoPath: svc.build.repoPath,
      directChangedFiles: directFiles,
      reason: isDirect ? 'direct-change' : 'transitive-dependency',
      needsBuild,
      needsDeploy,
      note: docsOnly
        ? '仅涉及文档或图片资源变更，无需构建发版'
        : svc.libraryOnly
          ? '公共依赖库，需先构建并安装到本地仓'
          : undefined,
    });

    const action: ReleasePlanStep['action'] = docsOnly
      ? 'skip-docs-only'
      : svc.libraryOnly || !svc.deploy
        ? 'local-install'
        : 'build-and-deploy';

    releasePlan.push({
      order: stepOrder++,
      serviceId: svc.id,
      serviceName: svc.name,
      stack: svc.stack,
      action,
      dependsOn: upstreamDeps,
      reason: docsOnly
        ? '仅文档/资源改动'
        : isDirect
          ? `直接改动 ${directFiles.length} 个文件`
          : `依赖上游变更 (${upstreamDeps.join(', ')})`,
    });
  }

  const deployableCount = impactedServices.filter((s) => s.needsDeploy).length;
  const riskSignals = detectRiskSignals({
    changedFiles: allChangedFiles,
    deployableServiceCount: deployableCount,
    sharedLibraryChanged,
    dirtyUnrelatedFiles,
    isUnmergedWorktree: params.isUnmergedWorktree,
    hasCycle: topo.hasCycle,
  });

  const summary =
    impactedServices.length === 0
      ? '未检测到受影响的服务改动。'
      : `识别到 ${impactedServices.length} 个受影响服务（需发版 ${deployableCount} 个），拓扑顺序：${releasePlan
          .map((p) => `${p.serviceName}${p.action === 'local-install' ? '[install]' : p.action === 'skip-docs-only' ? '[skip]' : ''}`)
          .join(' → ')}`;

  return {
    analyzedAt: new Date().toISOString(),
    impactedServices,
    releasePlan,
    dependencyGraph: allEdges,
    riskSignals,
    hasCycle: topo.hasCycle,
    cycleNodes: topo.cycleNodes.length > 0 ? topo.cycleNodes : undefined,
    summary,
  };
}
