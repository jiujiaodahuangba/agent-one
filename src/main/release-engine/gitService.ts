import fs from 'node:fs';
import path from 'node:path';
import { runLocalCommand } from './utils';

export interface GitRepoSummary {
  isGitRepo: boolean;
  currentBranch?: string;
  branches: string[];
  isDirty: boolean;
  dirtyFiles: string[];
  unpushedFiles: string[];
  committedSinceBaseFiles?: string[];
  aheadCount: number;
  hasUpstream: boolean;
  lastCommit?: string;
}

function getGitEnv(): NodeJS.ProcessEnv {
  return {
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C.UTF-8',
    LANG: 'C.UTF-8',
  };
}

export async function inspectGitRepo(
  repoDir: string,
  options?: { fallbackBaseRef?: string },
): Promise<GitRepoSummary> {
  if (!repoDir || !fs.existsSync(repoDir)) {
    return {
      isGitRepo: false,
      branches: [],
      isDirty: false,
      dirtyFiles: [],
      unpushedFiles: [],
      aheadCount: 0,
      hasUpstream: false,
    };
  }

  const check = await runLocalCommand({
    command: 'git',
    args: ['rev-parse', '--is-inside-work-tree'],
    cwd: repoDir,
    env: getGitEnv(),
  }).catch(() => ({ code: -1, stdout: '', stderr: '' }));

  if (check.code !== 0 || check.stdout.trim() !== 'true') {
    return {
      isGitRepo: false,
      branches: [],
      isDirty: false,
      dirtyFiles: [],
      unpushedFiles: [],
      aheadCount: 0,
      hasUpstream: false,
    };
  }

  const [branchRes, branchesRes, statusRes, logRes, upstreamRes] = await Promise.all([
    runLocalCommand({
      command: 'git',
      args: ['rev-parse', '--abbrev-ref', 'HEAD'],
      cwd: repoDir,
      env: getGitEnv(),
    }),
    runLocalCommand({
      command: 'git',
      args: ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes/origin'],
      cwd: repoDir,
      env: getGitEnv(),
    }),
    runLocalCommand({
      command: 'git',
      args: ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'],
      cwd: repoDir,
      env: getGitEnv(),
    }),
    runLocalCommand({
      command: 'git',
      args: ['-c', 'core.quotepath=false', 'log', '-1', '--pretty=format:%h %s (%an, %cr)'],
      cwd: repoDir,
      env: getGitEnv(),
    }),
    runLocalCommand({
      command: 'git',
      args: ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
      cwd: repoDir,
      env: getGitEnv(),
    }),
  ]);

  const currentBranch = branchRes.code === 0 ? branchRes.stdout.trim() : undefined;
  const branchSet = new Set<string>();
  if (branchesRes.code === 0) {
    for (const raw of branchesRes.stdout.split(/\r?\n/)) {
      const name = raw.trim();
      if (!name || name === 'origin/HEAD' || name === 'origin') continue;
      branchSet.add(name.startsWith('origin/') ? name.slice('origin/'.length) : name);
    }
  }

  const dirtyFiles: string[] = [];
  if (statusRes.code === 0) {
    for (const rawLine of statusRes.stdout.split(/\r?\n/)) {
      if (!rawLine || rawLine.length < 4) continue;
      let filePath = rawLine.slice(3).trim();
      if (filePath.includes(' -> ')) {
        filePath = filePath.split(' -> ').pop()!.trim();
      }
      if (filePath.startsWith('"') && filePath.endsWith('"')) {
        filePath = filePath.slice(1, -1);
      }
      if (filePath) dirtyFiles.push(filePath.replace(/\\/g, '/'));
    }
  }

  const hasUpstream = upstreamRes.code === 0 && Boolean(upstreamRes.stdout.trim());
  let aheadCount = 0;
  let unpushedFiles: string[] = [];
  if (hasUpstream) {
    const [aheadRes, diffRes] = await Promise.all([
      runLocalCommand({
        command: 'git',
        args: ['rev-list', '--count', '@{u}..HEAD'],
        cwd: repoDir,
        env: getGitEnv(),
      }),
      runLocalCommand({
        command: 'git',
        args: ['-c', 'core.quotepath=false', 'diff', '--name-only', '@{u}..HEAD'],
        cwd: repoDir,
        env: getGitEnv(),
      }),
    ]);
    aheadCount = aheadRes.code === 0 ? Number.parseInt(aheadRes.stdout.trim(), 10) || 0 : 0;
    if (aheadCount > 0 && diffRes.code === 0) {
      unpushedFiles = diffRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim().replace(/\\/g, '/'))
        .filter(Boolean);
    }
  }

  // Fallback for worktree branches without upstream or right after pushing commits to origin
  let committedSinceBaseFiles: string[] | undefined;
  const baseRef = (options?.fallbackBaseRef || '').trim();
  if (
    dirtyFiles.length === 0 &&
    unpushedFiles.length === 0 &&
    baseRef &&
    baseRef !== 'HEAD' &&
    baseRef !== currentBranch
  ) {
    const verifyBase = await runLocalCommand({
      command: 'git',
      args: ['rev-parse', '--verify', baseRef],
      cwd: repoDir,
      env: getGitEnv(),
    });
    if (verifyBase.code === 0) {
      const countRes = await runLocalCommand({
        command: 'git',
        args: ['rev-list', '--count', `${baseRef}..HEAD`],
        cwd: repoDir,
        env: getGitEnv(),
      });
      const baseAhead = countRes.code === 0 ? Number.parseInt(countRes.stdout.trim(), 10) || 0 : 0;
      if (baseAhead > 0 && baseAhead <= 50) {
        const diffBaseRes = await runLocalCommand({
          command: 'git',
          args: ['-c', 'core.quotepath=false', 'diff', '--name-only', `${baseRef}..HEAD`],
          cwd: repoDir,
          env: getGitEnv(),
        });
        if (diffBaseRes.code === 0) {
          committedSinceBaseFiles = diffBaseRes.stdout
            .split(/\r?\n/)
            .map((l) => l.trim().replace(/\\/g, '/'))
            .filter(Boolean);
        }
      }
    }
  }

  return {
    isGitRepo: true,
    currentBranch,
    branches: Array.from(branchSet),
    isDirty: dirtyFiles.length > 0,
    dirtyFiles,
    unpushedFiles,
    ...(committedSinceBaseFiles && committedSinceBaseFiles.length > 0
      ? { committedSinceBaseFiles }
      : {}),
    aheadCount,
    hasUpstream,
    lastCommit: logRes.code === 0 ? logRes.stdout.trim() : undefined,
  };
}

export interface SafeCommitPushParams {
  repoPath: string;
  files: string[];
  message: string;
  push?: boolean;
  remote?: string;
  signal?: AbortSignal;
}

export interface SafeCommitPushResult {
  ok: boolean;
  branch: string;
  commitHash: string;
  pushed: boolean;
  committedFiles: string[];
  summary: string;
}

const FORBIDDEN_FILE_PATTERNS = new Set(['.', '..', '*', '-A', '--all', '-a', '-u', '.git']);

function validateExplicitRepoFiles(repoPath: string, files: string[]): string[] {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('必须显式传入要提交的 files[] 文件列表（严禁整仓 git add -A 或 .）');
  }
  const repoRoot = path.resolve(repoPath);
  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const raw of files) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    if (FORBIDDEN_FILE_PATTERNS.has(trimmed) || trimmed.startsWith('-')) {
      throw new Error(`禁止使用通配或危险参数作为文件路径: ${trimmed}`);
    }
    const cleanRel = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
    const abs = path.resolve(repoRoot, cleanRel);
    const rel = path.relative(repoRoot, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel) || rel === '' || rel === '.git' || rel.startsWith(`.git${path.sep}`)) {
      throw new Error(`文件路径越界或非法: ${trimmed}`);
    }
    const posixRel = rel.replace(/\\/g, '/');
    if (!seen.has(posixRel)) {
      seen.add(posixRel);
      normalized.push(posixRel);
    }
  }

  if (normalized.length === 0) {
    throw new Error('没有有效的待提交文件路径');
  }
  return normalized;
}

/**
 * Safe deterministic commit & fast-forward push:
 * - Only stages explicitly named files (`git add -- <files...>`)
 * - Never runs `git add -A`, `git add .`, or `git push --force`
 */
export async function commitAndPushSelectedFiles(
  params: SafeCommitPushParams,
): Promise<SafeCommitPushResult> {
  const repoPath = (params.repoPath || '').trim();
  if (!repoPath || !fs.existsSync(repoPath)) {
    throw new Error(`代码仓库目录不存在: ${repoPath || '(空)'}`);
  }
  const message = (params.message || '').trim();
  if (!message) {
    throw new Error('提交信息 message 不能为空');
  }
  const files = validateExplicitRepoFiles(repoPath, params.files);

  const summary = await inspectGitRepo(repoPath);
  if (!summary.isGitRepo) {
    throw new Error(`目标目录不是有效 Git 仓库: ${repoPath}`);
  }
  const branch = summary.currentBranch || 'HEAD';
  if (branch === 'HEAD') {
    throw new Error('当前处于 detached HEAD 状态，禁止自动提交推送');
  }

  const addRes = await runLocalCommand({
    command: 'git',
    args: ['add', '--', ...files],
    cwd: repoPath,
    env: getGitEnv(),
    signal: params.signal,
  });
  if (addRes.code !== 0) {
    throw new Error(`git add 失败: ${addRes.stderr.trim() || addRes.stdout.trim()}`);
  }

  // Verify staged diff actually has changes for the explicit files
  const stagedRes = await runLocalCommand({
    command: 'git',
    args: ['diff', '--cached', '--name-only', '--', ...files],
    cwd: repoPath,
    env: getGitEnv(),
    signal: params.signal,
  });
  const stagedFiles = stagedRes.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (stagedFiles.length === 0) {
    throw new Error('所选文件在暂存区没有实际改动，无需提交');
  }

  const commitRes = await runLocalCommand({
    command: 'git',
    args: ['commit', '-m', message, '--', ...files],
    cwd: repoPath,
    env: getGitEnv(),
    signal: params.signal,
  });
  if (commitRes.code !== 0) {
    throw new Error(`git commit 失败: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`);
  }

  const hashRes = await runLocalCommand({
    command: 'git',
    args: ['rev-parse', '--short', 'HEAD'],
    cwd: repoPath,
    env: getGitEnv(),
    signal: params.signal,
  });
  const commitHash = hashRes.stdout.trim() || 'HEAD';

  let pushed = false;
  if (params.push !== false) {
    const remote = (params.remote || 'origin').trim();
    const pushArgs = summary.hasUpstream ? ['push'] : ['push', '-u', remote, branch];
    const pushRes = await runLocalCommand({
      command: 'git',
      args: pushArgs,
      cwd: repoPath,
      env: getGitEnv(),
      signal: params.signal,
    });
    if (pushRes.code !== 0) {
      throw new Error(
        `本地提交 ${commitHash} 已成功，但 git push 失败（严禁强推）: ${pushRes.stderr.trim() || pushRes.stdout.trim()}`,
      );
    }
    pushed = true;
  }

  return {
    ok: true,
    branch,
    commitHash,
    pushed,
    committedFiles: stagedFiles,
    summary: pushed
      ? `已提交 ${commitHash}（${stagedFiles.length} 个文件）并推送到 ${branch}`
      : `已在本地分支 ${branch} 提交 ${commitHash}（${stagedFiles.length} 个文件，未推送）`,
  };
}
