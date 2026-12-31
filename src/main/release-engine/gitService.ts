import fs from 'node:fs';
import path from 'node:path';
import type { BranchIntegrateResult } from '../../shared/types';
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
  let commitHash = hashRes.stdout.trim() || 'HEAD';

  let pushed = false;
  let pulledRemoteCommits = 0;
  if (params.push !== false) {
    const remote = (params.remote || 'origin').trim();
    if (summary.hasUpstream) {
      const upRes = await runLocalCommand({
        command: 'git',
        args: ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
        cwd: repoPath,
        env: getGitEnv(),
        signal: params.signal,
      });
      const upstreamRef = upRes.code === 0 ? upRes.stdout.trim() : `${remote}/${branch}`;
      const fetchRemote = upstreamRef.includes('/') ? upstreamRef.split('/')[0] : remote;

      const fetchRes = await runLocalCommand({
        command: 'git',
        args: ['fetch', '--no-tags', fetchRemote],
        cwd: repoPath,
        env: getGitEnv(),
        signal: params.signal,
      });
      if (fetchRes.code !== 0) {
        throw new Error(
          `本地提交 ${commitHash} 已成功，但推送前拉取远端 ${fetchRemote} 失败: ${fetchRes.stderr.trim() || fetchRes.stdout.trim()}`,
        );
      }

      const behindRes = await runLocalCommand({
        command: 'git',
        args: ['rev-list', '--count', `HEAD..${upstreamRef}`],
        cwd: repoPath,
        env: getGitEnv(),
        signal: params.signal,
      });
      pulledRemoteCommits = behindRes.code === 0 ? Number.parseInt(behindRes.stdout.trim(), 10) || 0 : 0;
      if (pulledRemoteCommits > 0) {
        const rebaseRes = await runLocalCommand({
          command: 'git',
          args: ['rebase', '--autostash', upstreamRef],
          cwd: repoPath,
          env: getGitEnv(),
          signal: params.signal,
        });
        if (rebaseRes.code !== 0) {
          await runLocalCommand({
            command: 'git',
            args: ['rebase', '--abort'],
            cwd: repoPath,
            env: getGitEnv(),
          }).catch(() => undefined);
          throw new Error(
            `远端 ${upstreamRef} 有 ${pulledRemoteCommits} 个新提交，自动 rebase 发生冲突已安全中止（本地提交 ${commitHash} 已保留），请人工解决冲突后重试: ${rebaseRes.stderr.trim() || rebaseRes.stdout.trim()}`,
          );
        }
        const reHashRes = await runLocalCommand({
          command: 'git',
          args: ['rev-parse', '--short', 'HEAD'],
          cwd: repoPath,
          env: getGitEnv(),
          signal: params.signal,
        });
        commitHash = reHashRes.stdout.trim() || commitHash;
      }
    }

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
      ? `已${pulledRemoteCommits > 0 ? `先拉取合并远端 ${pulledRemoteCommits} 个新提交，` : ''}提交 ${commitHash}（${stagedFiles.length} 个文件）并推送到 ${branch}`
      : `已在本地分支 ${branch} 提交 ${commitHash}（${stagedFiles.length} 个文件，未推送）`,
  };
}

/**
 * Resolve concrete branch name for a repo (returns undefined if detached HEAD or not git).
 */
export async function resolveActualBranchName(repoDir: string): Promise<string | undefined> {
  if (!repoDir || !fs.existsSync(repoDir)) return undefined;
  const res = await runLocalCommand({
    command: 'git',
    args: ['rev-parse', '--abbrev-ref', 'HEAD'],
    cwd: repoDir,
    env: getGitEnv(),
  }).catch(() => ({ code: -1, stdout: '', stderr: '' }));
  if (res.code !== 0) return undefined;
  const name = res.stdout.trim();
  return name && name !== 'HEAD' ? name : undefined;
}

/**
 * Safely remove a git worktree directory, refusing to discard dirty or unpushed work
 * unless `force` is explicitly true.
 */
export async function safeRemoveGitWorktree(
  repoPath: string,
  workDir: string,
  options?: { force?: boolean; integratedIntoBranch?: string },
): Promise<{ ok: boolean; message: string; error?: string }> {
  const normRepo = path.resolve(repoPath || '').toLowerCase();
  const normWork = path.resolve(workDir || '').toLowerCase();
  if (!workDir || !normRepo || normRepo === normWork) {
    return { ok: false, message: '主仓库目录不允许作为 Worktree 清理', error: '目标目录即为主仓库' };
  }
  if (!fs.existsSync(workDir)) {
    await runLocalCommand({
      command: 'git',
      args: ['worktree', 'prune'],
      cwd: repoPath,
      env: getGitEnv(),
    }).catch(() => undefined);
    return { ok: true, message: 'Worktree 目录已不存在，已清理 Git worktree 引用' };
  }

  const summary = await inspectGitRepo(workDir);
  if (!options?.force) {
    if (summary.isDirty) {
      return {
        ok: false,
        message: `Worktree 中仍有 ${summary.dirtyFiles.length} 个未提交改动，已阻止自动清理`,
        error: `Worktree 中仍有 ${summary.dirtyFiles.length} 个未提交改动`,
      };
    }
    if (!options?.integratedIntoBranch && (!summary.hasUpstream || summary.aheadCount > 0)) {
      return {
        ok: false,
        message: 'Worktree 分支仍有未推送或未合入基线的提交，已阻止自动清理',
        error: '存在未推送或未合入的本地提交',
      };
    }
  }

  const args = options?.force
    ? ['worktree', 'remove', '--force', workDir]
    : ['worktree', 'remove', workDir];
  const rmRes = await runLocalCommand({
    command: 'git',
    args,
    cwd: repoPath,
    env: getGitEnv(),
  });
  await runLocalCommand({
    command: 'git',
    args: ['worktree', 'prune'],
    cwd: repoPath,
    env: getGitEnv(),
  }).catch(() => undefined);

  if (rmRes.code !== 0 && fs.existsSync(workDir)) {
    const errText = rmRes.stderr.trim() || rmRes.stdout.trim() || `git worktree remove 退出码 ${rmRes.code}`;
    return { ok: false, message: `清理 Worktree 失败: ${errText}`, error: errText };
  }
  return { ok: true, message: `已安全清理隔离 Worktree: ${workDir}` };
}

export interface IntegrateWorktreeParams {
  repoPath: string;
  workDir: string;
  targetBranch: string;
  strategy?: 'merge-to-base' | 'create-pr';
  push?: boolean;
  remote?: string;
  cleanupWorktree?: boolean;
  prTitle?: string;
  prBody?: string;
  signal?: AbortSignal;
}

/**
 * Integrates a worktree fix branch cleanly into `targetBranch` without EVER touching
 * uncommitted edits in the developer's primary `repoPath` working tree.
 *
 * Strategy `merge-to-base`:
 * 1. Verifies worktree has no dirty files and has >= 1 commit ahead of targetBranch;
 * 2. Fetches origin (if remote exists) and checks out an ephemeral clean integration worktree
 *    at targetBranch (detached), merges sourceBranch with `--no-edit`;
 * 3. On merge conflict: immediately aborts, cleans up ephemeral worktree, returns `conflictFiles[]`;
 * 4. On clean merge: updates local targetBranch ref (fast-forward if primary repo isn't dirty on it)
 *    and pushes `HEAD:refs/heads/<targetBranch>` to origin (strictly fast-forward, never --force).
 */
export async function integrateWorktreeToTargetBranch(
  params: IntegrateWorktreeParams,
): Promise<BranchIntegrateResult> {
  const strategy = params.strategy || 'merge-to-base';
  const remote = (params.remote || 'origin').trim();
  const repoPath = path.resolve(params.repoPath || '');
  const workDir = path.resolve(params.workDir || params.repoPath || '');
  const cleanTarget = (params.targetBranch || '').trim().replace(/^origin\//, '');

  if (!cleanTarget || cleanTarget === 'HEAD') {
    return {
      ok: false,
      strategy,
      sourceBranch: '',
      targetBranch: cleanTarget || 'HEAD',
      summary: '目标基线分支不能为空或 HEAD，请明确指定分支名（如 develop / test / main）',
      error: '目标基线分支无效（不能为 HEAD）',
    };
  }

  const wtSummary = await inspectGitRepo(workDir);
  if (!wtSummary.isGitRepo) {
    return {
      ok: false,
      strategy,
      sourceBranch: '',
      targetBranch: cleanTarget,
      summary: `工作目录不是有效 Git 仓库: ${workDir}`,
      error: '无效 Git 仓库',
    };
  }
  const sourceBranch = wtSummary.currentBranch || '';
  if (!sourceBranch || sourceBranch === 'HEAD') {
    return {
      ok: false,
      strategy,
      sourceBranch: 'HEAD',
      targetBranch: cleanTarget,
      summary: '当前处于 detached HEAD，无法集成合入目标分支',
      error: 'detached HEAD',
    };
  }
  if (wtSummary.isDirty) {
    return {
      ok: false,
      strategy,
      sourceBranch,
      targetBranch: cleanTarget,
      summary: `工作区仍有 ${wtSummary.dirtyFiles.length} 个未提交文件，请先调用 workspace_commit_push 提交后再合入基线`,
      error: '工作区存在未提交改动',
    };
  }
  if (sourceBranch === cleanTarget) {
    return {
      ok: true,
      strategy,
      sourceBranch,
      targetBranch: cleanTarget,
      pushed: wtSummary.hasUpstream && wtSummary.aheadCount === 0,
      summary: `当前已在目标分支 ${cleanTarget} 上，无需额外合入`,
    };
  }

  // Check if remote exists
  const remoteCheck = await runLocalCommand({
    command: 'git',
    args: ['remote', 'get-url', remote],
    cwd: repoPath,
    env: getGitEnv(),
    signal: params.signal,
  });
  const hasRemote = remoteCheck.code === 0 && Boolean(remoteCheck.stdout.trim());

  if (strategy === 'create-pr') {
    if (!hasRemote) {
      return {
        ok: false,
        strategy,
        sourceBranch,
        targetBranch: cleanTarget,
        summary: '当前仓库未配置远端 remote，无法创建 PR',
        error: '缺少远端仓库配置',
      };
    }
    const pushTopic = await runLocalCommand({
      command: 'git',
      args: ['push', '-u', remote, sourceBranch],
      cwd: workDir,
      env: getGitEnv(),
      signal: params.signal,
    });
    if (pushTopic.code !== 0) {
      const err = pushTopic.stderr.trim() || pushTopic.stdout.trim();
      return {
        ok: false,
        strategy,
        sourceBranch,
        targetBranch: cleanTarget,
        summary: `推送修复分支 ${sourceBranch} 失败: ${err}`,
        error: err,
      };
    }
    const prRes = await runLocalCommand({
      command: 'gh',
      args: [
        'pr',
        'create',
        '--base',
        cleanTarget,
        '--head',
        sourceBranch,
        '--title',
        params.prTitle || `fix: merge ${sourceBranch}`,
        '--body',
        params.prBody || `Automated fix from Agent One (${sourceBranch} -> ${cleanTarget}).`,
      ],
      cwd: workDir,
      env: getGitEnv(),
      signal: params.signal,
    }).catch((err) => ({ code: -1, stdout: '', stderr: (err as Error).message }));

    if (prRes.code !== 0) {
      const err = prRes.stderr.trim() || prRes.stdout.trim();
      return {
        ok: false,
        strategy,
        sourceBranch,
        targetBranch: cleanTarget,
        pushed: true,
        summary: `已推送分支 ${sourceBranch}，但调用 gh pr create 失败: ${err}`,
        error: err,
      };
    }
    const prUrl = prRes.stdout.trim().split(/\r?\n/).find((l) => /^https?:\/\//i.test(l.trim()))?.trim();
    return {
      ok: true,
      strategy,
      sourceBranch,
      targetBranch: cleanTarget,
      pushed: true,
      pullRequestUrl: prUrl,
      summary: `已推送 ${sourceBranch} 并创建 PR${prUrl ? `: ${prUrl}` : ''}`,
    };
  }

  // Strategy: merge-to-base via ephemeral clean integration worktree
  if (hasRemote) {
    await runLocalCommand({
      command: 'git',
      args: ['fetch', remote, cleanTarget],
      cwd: repoPath,
      env: getGitEnv(),
      signal: params.signal,
    }).catch(() => undefined);
  }

  // Resolve base ref (prefer remote/targetBranch if exists, otherwise local targetBranch)
  let baseRef = cleanTarget;
  if (hasRemote) {
    const verifyRemoteRef = await runLocalCommand({
      command: 'git',
      args: ['rev-parse', '--verify', '--quiet', `${remote}/${cleanTarget}`],
      cwd: repoPath,
      env: getGitEnv(),
    });
    if (verifyRemoteRef.code === 0) {
      baseRef = `${remote}/${cleanTarget}`;
    }
  }
  const verifyBase = await runLocalCommand({
    command: 'git',
    args: ['rev-parse', '--verify', '--quiet', baseRef],
    cwd: repoPath,
    env: getGitEnv(),
  });
  if (verifyBase.code !== 0) {
    return {
      ok: false,
      strategy,
      sourceBranch,
      targetBranch: cleanTarget,
      summary: `未找到目标基线分支 ${cleanTarget}（本地及 ${remote} 均不存在）`,
      error: `分支 ${cleanTarget} 不存在`,
    };
  }

  // Ensure sourceBranch actually has commits ahead of baseRef
  const aheadCheck = await runLocalCommand({
    command: 'git',
    args: ['rev-list', '--count', `${baseRef}..${sourceBranch}`],
    cwd: repoPath,
    env: getGitEnv(),
  });
  const aheadCount = aheadCheck.code === 0 ? Number.parseInt(aheadCheck.stdout.trim(), 10) || 0 : 0;
  if (aheadCount === 0) {
    const shaRes = await runLocalCommand({
      command: 'git',
      args: ['rev-parse', '--short', baseRef],
      cwd: repoPath,
      env: getGitEnv(),
    });
    return {
      ok: true,
      strategy,
      sourceBranch,
      targetBranch: cleanTarget,
      mergedCommitHash: shaRes.stdout.trim() || undefined,
      pushed: hasRemote && params.push !== false,
      summary: `分支 ${sourceBranch} 的提交已全部包含在 ${cleanTarget} 中`,
    };
  }

  const wtRoot = path.join(path.dirname(repoPath), '.agent-one-worktrees');
  fs.mkdirSync(wtRoot, { recursive: true });
  const tempIntegrateDir = path.join(
    wtRoot,
    `_integrate-${path.basename(repoPath)}-${Date.now().toString(36)}`,
  );

  try {
    const addTmp = await runLocalCommand({
      command: 'git',
      args: ['worktree', 'add', '--detach', tempIntegrateDir, baseRef],
      cwd: repoPath,
      env: getGitEnv(),
      signal: params.signal,
    });
    if (addTmp.code !== 0) {
      const err = addTmp.stderr.trim() || addTmp.stdout.trim();
      return {
        ok: false,
        strategy,
        sourceBranch,
        targetBranch: cleanTarget,
        summary: `创建临时集成工作区失败: ${err}`,
        error: err,
      };
    }

    const mergeRes = await runLocalCommand({
      command: 'git',
      args: [
        'merge',
        '--no-edit',
        '-m',
        `Merge branch '${sourceBranch}' into ${cleanTarget}`,
        sourceBranch,
      ],
      cwd: tempIntegrateDir,
      env: getGitEnv(),
      signal: params.signal,
    });

    if (mergeRes.code !== 0) {
      const conflictRes = await runLocalCommand({
        command: 'git',
        args: ['diff', '--name-only', '--diff-filter=U'],
        cwd: tempIntegrateDir,
        env: getGitEnv(),
      });
      const conflictFiles = conflictRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      await runLocalCommand({
        command: 'git',
        args: ['merge', '--abort'],
        cwd: tempIntegrateDir,
        env: getGitEnv(),
      }).catch(() => undefined);
      const errDetail = mergeRes.stderr.trim() || mergeRes.stdout.trim();
      return {
        ok: false,
        strategy,
        sourceBranch,
        targetBranch: cleanTarget,
        conflictFiles,
        summary:
          conflictFiles.length > 0
            ? `合入 ${cleanTarget} 发生冲突（${conflictFiles.length} 个文件：${conflictFiles.slice(0, 5).join(', ')}），已安全中止，请先在 Worktree 内 rebase ${baseRef} 解决冲突后重试`
            : `合入 ${cleanTarget} 失败: ${errDetail}`,
        error: errDetail || '合并冲突',
      };
    }

    const mergedShaRes = await runLocalCommand({
      command: 'git',
      args: ['rev-parse', 'HEAD'],
      cwd: tempIntegrateDir,
      env: getGitEnv(),
    });
    const mergedFullSha = mergedShaRes.stdout.trim();
    const mergedShortSha = mergedFullSha.slice(0, 8);

    // Push to remote targetBranch if requested and remote exists (strictly fast-forward)
    let pushed = false;
    if (params.push !== false && hasRemote) {
      const pushRes = await runLocalCommand({
        command: 'git',
        args: ['push', remote, `HEAD:refs/heads/${cleanTarget}`],
        cwd: tempIntegrateDir,
        env: getGitEnv(),
        signal: params.signal,
      });
      if (pushRes.code !== 0) {
        const err = pushRes.stderr.trim() || pushRes.stdout.trim();
        return {
          ok: false,
          strategy,
          sourceBranch,
          targetBranch: cleanTarget,
          mergedCommitHash: mergedShortSha,
          summary: `合并成功但推送远端 ${remote}/${cleanTarget} 失败（严禁强推）: ${err}`,
          error: err,
        };
      }
      pushed = true;
    }

    // Safely advance local targetBranch ref without ever touching dirty developer edits in repoPath
    const primarySummary = await inspectGitRepo(repoPath);
    if (primarySummary.currentBranch === cleanTarget) {
      if (!primarySummary.isDirty) {
        await runLocalCommand({
          command: 'git',
          args: ['merge', '--ff-only', mergedFullSha],
          cwd: repoPath,
          env: getGitEnv(),
        }).catch(() => undefined);
      }
    } else {
      await runLocalCommand({
        command: 'git',
        args: ['branch', '-f', cleanTarget, mergedFullSha],
        cwd: repoPath,
        env: getGitEnv(),
      }).catch(() => undefined);
    }

    // Fast-forward the worktree itself to mergedFullSha so subsequent build in worktree matches targetBranch
    await runLocalCommand({
      command: 'git',
      args: ['merge', '--ff-only', mergedFullSha],
      cwd: workDir,
      env: getGitEnv(),
    }).catch(() => undefined);

    let worktreeCleaned = false;
    if (params.cleanupWorktree && path.resolve(workDir).toLowerCase() !== path.resolve(repoPath).toLowerCase()) {
      const rm = await safeRemoveGitWorktree(repoPath, workDir, {
        integratedIntoBranch: cleanTarget,
      });
      worktreeCleaned = rm.ok;
    }

    return {
      ok: true,
      strategy,
      sourceBranch,
      targetBranch: cleanTarget,
      mergedCommitHash: mergedShortSha,
      pushed,
      worktreeCleaned,
      summary: `已将 ${sourceBranch} 无冲突合入 ${cleanTarget} (${mergedShortSha})${pushed ? ` 并推送至 ${remote}/${cleanTarget}` : ''}${worktreeCleaned ? '，且已清理隔离 Worktree' : ''}`,
    };
  } finally {
    await runLocalCommand({
      command: 'git',
      args: ['worktree', 'remove', '--force', tempIntegrateDir],
      cwd: repoPath,
      env: getGitEnv(),
    }).catch(() => undefined);
    if (fs.existsSync(tempIntegrateDir)) {
      try {
        fs.rmSync(tempIntegrateDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    await runLocalCommand({
      command: 'git',
      args: ['worktree', 'prune'],
      cwd: repoPath,
      env: getGitEnv(),
    }).catch(() => undefined);
  }
}
