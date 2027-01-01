import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  AgentConfig,
  DispatchMode,
  GitBranchesResult,
  GitBranchOption,
  GitChangedFile,
  GitDiffSummaryResult,
  GitFileDiffResult,
  IssueDetail,
  RepoGitPreflight,
  TaskWorkStep,
} from '../../shared/types';
import { findCommandInPath, resolveAgentCliPath, parseExtraArgs, spawnCommand } from './cli';
import { getCodeBuddyConfiguredModel } from './codebuddy-models';
import {
  getCodexConfiguredModel,
  getT3ConfiguredDefaultModel,
  normalizeAgyBaseSlug,
  resolveCodexSafeModel,
  resolveT3DefaultModel,
  resolveT3FallbackIfDisabled,
  resolveT3ProviderForModel,
  setT3AdvertisedModels,
} from './model-discovery';
import {
  extractCodexStreamData,
  parseAgyStreamJson,
  parseClaudeStreamOutput,
  parseCodeBuddyResult,
  parseCodeBuddyStreamOutput,
  parseCodexJsonl,
} from './stream-parsers';

export async function isGitRepo(repoPath: string): Promise<boolean> {
  try {
    const check = await spawnCommand('git', ['-C', repoPath, 'rev-parse', '--is-inside-work-tree'], {
      timeoutMs: 10_000,
    });
    return check.code === 0 && check.stdout.trim() === 'true';
  } catch {
    return false;
  }
}

export function parseGitBranchesOutput(stdout: string): {
  currentBranch: string;
  branches: GitBranchOption[];
} {
  let currentBranch = '';
  const locals: GitBranchOption[] = [];
  const remotes: GitBranchOption[] = [];
  const seen = new Set<string>();

  for (const rawLine of (stdout || '').split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const [headMark = '', fullRef = '', shortName = '', symref = ''] = rawLine.split('\t');
    const name = shortName.trim();
    if (!name || symref.trim() || name.endsWith('/HEAD')) continue;
    const isRemote = fullRef.startsWith('refs/remotes/');
    const isCurrent = headMark.trim() === '*';
    if (seen.has(name)) continue;
    seen.add(name);

    const opt: GitBranchOption = { name, isCurrent, isRemote };
    if (isCurrent) {
      currentBranch = name;
      locals.unshift(opt);
    } else if (isRemote) {
      remotes.push(opt);
    } else {
      locals.push(opt);
    }
  }

  return {
    currentBranch,
    branches: [...locals, ...remotes],
  };
}

export async function listGitBranches(repoPath: string): Promise<GitBranchesResult> {
  const clean = (repoPath || '').trim();
  if (!clean || !fs.existsSync(clean)) {
    return {
      ok: true,
      isGit: false,
      currentBranch: '',
      branches: [],
    };
  }
  const isGit = await isGitRepo(clean);
  if (!isGit) {
    return {
      ok: true,
      isGit: false,
      currentBranch: '',
      branches: [],
    };
  }
  try {
    const res = await spawnCommand(
      'git',
      [
        '-C',
        clean,
        'for-each-ref',
        '--sort=-committerdate',
        '--format=%(HEAD)%09%(refname)%09%(refname:short)%09%(symref)',
        'refs/heads',
        'refs/remotes',
      ],
      { timeoutMs: 8_000 },
    );
    if (res.code !== 0) {
      return {
        ok: false,
        isGit: true,
        currentBranch: '',
        branches: [],
        error: res.stderr || res.stdout || `git 退出码 ${res.code}`,
      };
    }
    const parsed = parseGitBranchesOutput(res.stdout);
    return {
      ok: true,
      isGit: true,
      currentBranch: parsed.currentBranch,
      branches: parsed.branches,
    };
  } catch (err) {
    return {
      ok: false,
      isGit: true,
      currentBranch: '',
      branches: [],
      error: (err as Error).message,
    };
  }
}

export function parseGitNumstat(
  stdout: string,
): Map<string, { additions: number; deletions: number; binary: boolean }> {
  const map = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  for (const rawLine of (stdout || '').split(/\r?\n/)) {
    if (!rawLine) continue;
    const parts = rawLine.split('\t');
    if (parts.length < 3) continue;
    const [addRaw, delRaw, ...pathParts] = parts;
    let filePath = pathParts.join('\t').trim();
    if (!filePath) continue;
    // 处理 git 重命名格式：dir/{old => new}/file 或 old => new
    if (filePath.includes(' => ')) {
      if (filePath.includes('{') && filePath.includes('}')) {
        filePath = filePath.replace(/\{[^{}]* => ([^{}]*)\}/g, '$1').replace(/\/+/g, '/');
      } else {
        filePath = filePath.split(' => ').pop()!.trim();
      }
    }
    const binary = addRaw === '-' || delRaw === '-';
    const additions = binary ? 0 : Math.max(0, Number.parseInt(addRaw, 10) || 0);
    const deletions = binary ? 0 : Math.max(0, Number.parseInt(delRaw, 10) || 0);
    map.set(filePath, { additions, deletions, binary });
  }
  return map;
}

export function parseGitPorcelainZ(
  stdout: string,
): Array<{ path: string; status: GitChangedFile['status']; staged: boolean }> {
  const entries = (stdout || '').split('\0');
  const results: Array<{ path: string; status: GitChangedFile['status']; staged: boolean }> = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3);
    if (!filePath) continue;
    // 重命名/复制在 -z 输出中后面紧跟旧路径，跳过下一项
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1;
    }
    let status: GitChangedFile['status'] = 'modified';
    if (x === '?' && y === '?') status = 'untracked';
    else if (x === 'A' || y === 'A') status = 'added';
    else if (x === 'D' || y === 'D') status = 'deleted';
    else if (x === 'R' || y === 'R') status = 'renamed';
    const staged = x !== ' ' && x !== '?';
    results.push({ path: filePath, status, staged });
  }
  return results;
}

function countTextFileLines(absPath: string): { lines: number; binary: boolean } {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size === 0) return { lines: 0, binary: false };
    if (stat.size > 200 * 1024) return { lines: 0, binary: true };
    const buf = fs.readFileSync(absPath);
    if (buf.includes(0)) return { lines: 0, binary: true };
    const text = buf.toString('utf8');
    const lines = text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length;
    return { lines, binary: false };
  } catch {
    return { lines: 0, binary: false };
  }
}

function normalizeGitRelPath(workDir: string, filePath: string): string | null {
  const cleanRel = (filePath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleanRel || cleanRel.includes('\0')) return null;
  const root = path.resolve(workDir);
  const abs = path.resolve(root, cleanRel);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return cleanRel;
}

function clipDiffOutput(diffText: string, maxLines = 450, maxChars = 90_000): {
  diffText: string;
  truncated: boolean;
} {
  let text = diffText || '';
  let truncated = false;
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
    truncated = true;
  }
  const lines = text.split(/\r?\n/);
  if (lines.length > maxLines) {
    text = lines.slice(0, maxLines).join('\n');
    truncated = true;
  }
  return { diffText: text, truncated };
}

function getFileDirtyFingerprint(workDir: string, relPath: string, status: GitChangedFile['status']): string {
  try {
    const abs = path.join(workDir, relPath);
    if (!fs.existsSync(abs)) return `${status}|missing`;
    const stat = fs.statSync(abs);
    return `${status}|${stat.size}|${Math.trunc(stat.mtimeMs)}`;
  } catch {
    return `${status}|err`;
  }
}

/**
 * Capture a lightweight fingerprint map of pre-existing uncommitted files in a repo
 * before a task starts, so the thread Diff panel only shows files actually modified by this task.
 */
export async function captureRepoDirtyBaseline(workDir: string): Promise<Record<string, string>> {
  const dir = (workDir || '').trim();
  if (!dir || !fs.existsSync(dir)) return {};
  const inside = await isGitRepo(dir);
  if (!inside) return {};
  try {
    const statusRes = await spawnCommand(
      'git',
      ['-C', dir, 'status', '--porcelain=v1', '-z', '-uall'],
      { timeoutMs: 6_000, preserveWhitespace: true },
    );
    if (statusRes.code !== 0) return {};
    const porcelain = parseGitPorcelainZ(statusRes.stdout);
    const baseline: Record<string, string> = {};
    for (const item of porcelain.slice(0, 400)) {
      baseline[item.path] = getFileDirtyFingerprint(dir, item.path, item.status);
    }
    return baseline;
  } catch {
    return {};
  }
}

export async function getRepoDiffSummary(
  workDir: string,
  baseBranch?: string,
  baselineDirtyFiles?: Record<string, string>,
): Promise<GitDiffSummaryResult> {
  const dir = (workDir || '').trim();
  if (!dir || !fs.existsSync(dir)) {
    return {
      ok: true,
      isGitRepo: false,
      workDir: dir,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      scope: 'clean',
    };
  }
  const inside = await isGitRepo(dir);
  if (!inside) {
    return {
      ok: true,
      isGitRepo: false,
      workDir: dir,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      scope: 'clean',
    };
  }

  try {
    const branchRes = await spawnCommand('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      timeoutMs: 6_000,
    });
    const branch = branchRes.code === 0 ? branchRes.stdout.trim() : undefined;

    const statusRes = await spawnCommand(
      'git',
      ['-C', dir, 'status', '--porcelain=v1', '-z', '-uall'],
      { timeoutMs: 8_000, preserveWhitespace: true },
    );
    const rawPorcelain = statusRes.code === 0 ? parseGitPorcelainZ(statusRes.stdout) : [];
    const porcelain = baselineDirtyFiles
      ? rawPorcelain.filter((item) => {
          const prevFp = baselineDirtyFiles[item.path];
          if (!prevFp) return true;
          return getFileDirtyFingerprint(dir, item.path, item.status) !== prevFp;
        })
      : rawPorcelain;

    if (porcelain.length > 0) {
      let numstatRes = await spawnCommand(
        'git',
        ['-C', dir, '-c', 'core.quotepath=false', 'diff', '--numstat', 'HEAD'],
        { timeoutMs: 8_000, preserveWhitespace: true },
      );
      if (numstatRes.code !== 0) {
        numstatRes = await spawnCommand(
          'git',
          ['-C', dir, '-c', 'core.quotepath=false', 'diff', '--numstat'],
          { timeoutMs: 8_000, preserveWhitespace: true },
        );
      }
      const stats = numstatRes.code === 0 ? parseGitNumstat(numstatRes.stdout) : new Map();

      const files: GitChangedFile[] = porcelain.slice(0, 120).map((item) => {
        if (item.status === 'untracked') {
          const info = countTextFileLines(path.join(dir, item.path));
          return {
            path: item.path,
            status: 'untracked',
            additions: info.lines,
            deletions: 0,
            staged: false,
            binary: info.binary,
          };
        }
        const st = stats.get(item.path);
        return {
          path: item.path,
          status: item.status,
          additions: st?.additions ?? 0,
          deletions: st?.deletions ?? 0,
          staged: item.staged,
          binary: st?.binary,
        };
      });

      const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
      const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);
      return {
        ok: true,
        isGitRepo: true,
        workDir: dir,
        branch,
        files,
        totalAdditions,
        totalDeletions,
        scope: 'working-tree',
        scopeLabel: '工作区改动',
      };
    }

    // 工作区干净时，若相对上游或基线分支存在本地提交，也展示这些提交的文件改动
    let compareBase = '';
    const upstreamRes = await spawnCommand(
      'git',
      ['-C', dir, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
      { timeoutMs: 6_000 },
    );
    if (upstreamRes.code === 0 && upstreamRes.stdout.trim()) {
      compareBase = upstreamRes.stdout.trim();
    } else if (baseBranch && baseBranch.trim() && baseBranch.trim() !== 'HEAD' && baseBranch.trim() !== branch) {
      const verify = await spawnCommand(
        'git',
        ['-C', dir, 'rev-parse', '--verify', '--quiet', baseBranch.trim()],
        { timeoutMs: 6_000 },
      );
      if (verify.code === 0) {
        compareBase = baseBranch.trim();
      }
    }

    if (compareBase) {
      const aheadRes = await spawnCommand(
        'git',
        ['-C', dir, 'rev-list', '--count', `${compareBase}..HEAD`],
        { timeoutMs: 6_000 },
      );
      const ahead = aheadRes.code === 0 ? Number.parseInt(aheadRes.stdout.trim(), 10) || 0 : 0;
      if (ahead > 0) {
        const [numRes, nameStatusRes] = await Promise.all([
          spawnCommand(
            'git',
            ['-C', dir, '-c', 'core.quotepath=false', 'diff', '--numstat', `${compareBase}..HEAD`],
            { timeoutMs: 8_000 },
          ),
          spawnCommand(
            'git',
            ['-C', dir, '-c', 'core.quotepath=false', 'diff', '--name-status', `${compareBase}..HEAD`],
            { timeoutMs: 8_000 },
          ),
        ]);
        const stats = numRes.code === 0 ? parseGitNumstat(numRes.stdout) : new Map();
        const files: GitChangedFile[] = [];
        for (const rawLine of (nameStatusRes.stdout || '').split(/\r?\n/)) {
          if (!rawLine.trim()) continue;
          const parts = rawLine.split('\t');
          if (parts.length < 2) continue;
          const code = parts[0].trim();
          const filePath = (parts[parts.length - 1] || '').trim();
          if (!filePath) continue;
          let status: GitChangedFile['status'] = 'modified';
          if (code.startsWith('A')) status = 'added';
          else if (code.startsWith('D')) status = 'deleted';
          else if (code.startsWith('R')) status = 'renamed';
          const st = stats.get(filePath);
          files.push({
            path: filePath,
            status,
            additions: st?.additions ?? 0,
            deletions: st?.deletions ?? 0,
            binary: st?.binary,
          });
          if (files.length >= 120) break;
        }
        const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
        const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);
        return {
          ok: true,
          isGitRepo: true,
          workDir: dir,
          branch,
          files,
          totalAdditions,
          totalDeletions,
          scope: 'branch-commits',
          baseRef: compareBase,
          scopeLabel: `待推送提交（${ahead} 次 · 相对 ${compareBase}）`,
        };
      }
    }

    return {
      ok: true,
      isGitRepo: true,
      workDir: dir,
      branch,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      scope: 'clean',
    };
  } catch (err) {
    return {
      ok: false,
      isGitRepo: true,
      workDir: dir,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      scope: 'clean',
      error: (err as Error).message,
    };
  }
}

export async function getRepoFileDiff(params: {
  workDir: string;
  filePath: string;
  scope: 'working-tree' | 'branch-commits';
  baseRef?: string;
}): Promise<GitFileDiffResult> {
  const dir = (params.workDir || '').trim();
  const safeRel = normalizeGitRelPath(dir, params.filePath);
  if (!dir || !safeRel || !fs.existsSync(dir)) {
    return { ok: false, filePath: params.filePath, diffText: '', error: '文件路径无效或不在仓库目录内' };
  }
  const inside = await isGitRepo(dir);
  if (!inside) {
    return { ok: false, filePath: safeRel, diffText: '', error: '当前目录非 Git 仓库' };
  }

  try {
    if (params.scope === 'branch-commits' && params.baseRef?.trim()) {
      const res = await spawnCommand(
        'git',
        [
          '-C',
          dir,
          '-c',
          'core.quotepath=false',
          'diff',
          '--unified=3',
          `${params.baseRef.trim()}..HEAD`,
          '--',
          safeRel,
        ],
        { timeoutMs: 8_000, preserveWhitespace: true },
      );
      if (res.code !== 0) {
        return { ok: false, filePath: safeRel, diffText: '', error: res.stderr || '读取 Diff 失败' };
      }
      const clipped = clipDiffOutput(res.stdout);
      return { ok: true, filePath: safeRel, diffText: clipped.diffText, truncated: clipped.truncated };
    }

    // 工作区改动：判断是否为未跟踪新文件
    const tracked = await spawnCommand(
      'git',
      ['-C', dir, 'ls-files', '--error-unmatch', '--', safeRel],
      { timeoutMs: 5_000 },
    );
    if (tracked.code !== 0) {
      const absPath = path.join(dir, safeRel);
      if (!fs.existsSync(absPath)) {
        return { ok: true, filePath: safeRel, diffText: '（文件已被删除）' };
      }
      const stat = fs.statSync(absPath);
      if (!stat.isFile()) {
        return { ok: true, filePath: safeRel, diffText: '（非普通文本文件）' };
      }
      if (stat.size > 120 * 1024) {
        return {
          ok: true,
          filePath: safeRel,
          diffText: `（新增文件过大：${Math.round(stat.size / 1024)} KB，请点击打开文件查看）`,
          truncated: true,
        };
      }
      const buf = fs.readFileSync(absPath);
      if (buf.includes(0)) {
        return { ok: true, filePath: safeRel, diffText: '（二进制文件，不支持文本 Diff 预览）' };
      }
      const rawLines = buf.toString('utf8').replace(/\r\n/g, '\n').split('\n');
      if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
      const synthetic = [
        `--- /dev/null`,
        `+++ b/${safeRel}`,
        `@@ -0,0 +1,${rawLines.length} @@`,
        ...rawLines.map((l) => `+${l}`),
      ].join('\n');
      const clipped = clipDiffOutput(synthetic);
      return { ok: true, filePath: safeRel, diffText: clipped.diffText, truncated: clipped.truncated };
    }

    let res = await spawnCommand(
      'git',
      ['-C', dir, '-c', 'core.quotepath=false', 'diff', '--unified=3', 'HEAD', '--', safeRel],
      { timeoutMs: 8_000, preserveWhitespace: true },
    );
    if (res.code !== 0) {
      res = await spawnCommand(
        'git',
        ['-C', dir, '-c', 'core.quotepath=false', 'diff', '--unified=3', '--', safeRel],
        { timeoutMs: 8_000, preserveWhitespace: true },
      );
    }
    if (res.code !== 0) {
      return { ok: false, filePath: safeRel, diffText: '', error: res.stderr || '读取 Diff 失败' };
    }
    const clipped = clipDiffOutput(res.stdout);
    return {
      ok: true,
      filePath: safeRel,
      diffText: clipped.diffText || '（无文本行差异，可能仅变更文件权限或为二进制文件）',
      truncated: clipped.truncated,
    };
  } catch (err) {
    return { ok: false, filePath: safeRel, diffText: '', error: (err as Error).message };
  }
}

export async function checkRepoGitPreflight(workDir: string): Promise<RepoGitPreflight> {
  const dir = (workDir || '').trim();
  if (!dir || !fs.existsSync(dir)) {
    return {
      isGitRepo: false,
      workDir: dir,
      dirtyCount: 0,
      unpushedCount: 0,
      hasUpstream: false,
      summary: '未定位到本地代码目录',
    };
  }
  const inside = await isGitRepo(dir);
  if (!inside) {
    return {
      isGitRepo: false,
      workDir: dir,
      dirtyCount: 0,
      unpushedCount: 0,
      hasUpstream: false,
      summary: '当前目录非 Git 仓库',
    };
  }

  try {
    const [branchRes, statusRes, upstreamRes] = await Promise.all([
      spawnCommand('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 5_000 }),
      spawnCommand('git', ['-C', dir, 'status', '--porcelain'], { timeoutMs: 5_000 }),
      spawnCommand('git', ['-C', dir, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], {
        timeoutMs: 5_000,
      }),
    ]);

    const branch = branchRes.code === 0 ? branchRes.stdout.trim() : '';
    const dirtyLines =
      statusRes.code === 0
        ? statusRes.stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
        : [];
    const dirtyCount = dirtyLines.length;
    const hasUpstream = upstreamRes.code === 0 && Boolean(upstreamRes.stdout.trim());

    let unpushedCount = 0;
    if (hasUpstream) {
      const aheadRes = await spawnCommand('git', ['-C', dir, 'rev-list', '--count', '@{u}..HEAD'], {
        timeoutMs: 5_000,
      });
      if (aheadRes.code === 0) {
        unpushedCount = Number.parseInt(aheadRes.stdout.trim(), 10) || 0;
      }
    }

    const warnings: string[] = [];
    if (dirtyCount > 0) warnings.push(`有 ${dirtyCount} 个未提交改动`);
    if (!hasUpstream) {
      warnings.push('当前分支尚未推送到远端');
    } else if (unpushedCount > 0) {
      warnings.push(`有 ${unpushedCount} 个本地提交尚未推送`);
    }

    const summary =
      warnings.length > 0
        ? `分支 ${branch || 'HEAD'}：${warnings.join('，')}`
        : `分支 ${branch || 'HEAD'} 工作区干净且已同步远端`;

    return {
      isGitRepo: true,
      workDir: dir,
      branch: branch || undefined,
      dirtyCount,
      unpushedCount,
      hasUpstream,
      summary,
    };
  } catch {
    return {
      isGitRepo: true,
      workDir: dir,
      dirtyCount: 0,
      unpushedCount: 0,
      hasUpstream: false,
      summary: '无法读取 Git 状态，请确认代码是否已提交并推送',
    };
  }
}

/**
 * 为 CLI 执行器创建独立 Git Worktree 隔离目录
 */
export async function prepareGitWorktree(
  repoPath: string,
  branchName: string,
  baseBranch: string,
): Promise<string> {
  if (!(await isGitRepo(repoPath))) {
    return repoPath;
  }
  const safeName = branchName.replace(/[^a-zA-Z0-9._-]/g, '-');
  const wtRoot = path.join(path.dirname(repoPath), '.agent-one-worktrees');
  fs.mkdirSync(wtRoot, { recursive: true });
  const wtDir = path.join(wtRoot, `${path.basename(repoPath)}-${safeName}`);

  if (fs.existsSync(wtDir) && fs.existsSync(path.join(wtDir, '.git'))) {
    return wtDir;
  }

  await spawnCommand('git', ['-C', repoPath, 'worktree', 'prune'], { timeoutMs: 10_000 }).catch(() => undefined);

  const add = await spawnCommand(
    'git',
    ['-C', repoPath, 'worktree', 'add', '-B', branchName, wtDir, baseBranch || 'HEAD'],
    { timeoutMs: 30_000 },
  );
  if (add.code !== 0) {
    throw new Error(`创建 Git Worktree 失败：${add.stderr || add.stdout}`);
  }
  return wtDir;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; message?: string };
  return e.message === 'TASK_ABORTED' || e.name === 'AbortError';
}

export function normalizeExtraDirs(workDir: string, extraDirs?: string[]): string[] {
  if (!Array.isArray(extraDirs) || extraDirs.length === 0) return [];
  const mainNorm = path.resolve(workDir || '').toLowerCase();
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of extraDirs) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    const key = resolved.toLowerCase();
    if (key === mainNorm || seen.has(key)) continue;
    if (!fs.existsSync(resolved)) continue;
    seen.add(key);
    result.push(resolved);
  }
  return result;
}

const CODEX_VISION_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

export function extractAttachmentDirs(issue?: Pick<IssueDetail, 'attachments'>): string[] {
  if (!issue?.attachments || issue.attachments.length === 0) return [];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const att of issue.attachments) {
    const raw = String(att?.localPath || '').trim();
    if (!raw) continue;
    const dir = path.dirname(path.resolve(raw));
    const key = dir.toLowerCase();
    if (seen.has(key)) continue;
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        seen.add(key);
        dirs.push(dir);
      }
    } catch {
      // ignore
    }
  }
  return dirs;
}

export function extractCodexImagePaths(
  issue?: Pick<IssueDetail, 'attachments'>,
  maxImages = 5,
): string[] {
  if (!issue?.attachments || issue.attachments.length === 0) return [];
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const att of issue.attachments) {
    if (att?.isImage === false) continue;
    const raw = String(att?.localPath || '').trim();
    if (!raw || !CODEX_VISION_EXT_RE.test(raw)) continue;
    const resolved = path.resolve(raw);
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    try {
      const stat = fs.statSync(resolved);
      if (stat.isFile() && stat.size > 0) {
        seen.add(key);
        paths.push(resolved);
        if (paths.length >= maxImages) break;
      }
    } catch {
      // ignore
    }
  }
  return paths;
}

export interface AgentStartParams {
  agent: AgentConfig;
  repoPath: string;
  extraDirs?: string[];
  mode: DispatchMode;
  baseBranch?: string;
  branchName?: string;
  issue: IssueDetail;
  prompt: string;
  extraEnv?: Record<string, string>;
  mcpBridgeScriptPath?: string;
  signal?: AbortSignal;
  onProgress?: (rawSnippet: string, streamingText?: string, streamingSteps?: TaskWorkStep[]) => void;
}

export interface AgentRunResult {
  sessionId?: string;
  workDir: string;
  status: 'running' | 'completed';
  summary: string;
  assistantText?: string;
  rawLog?: string;
  steps?: TaskWorkStep[];
}

export async function resolveWorkDir(
  repoPath: string,
  mode: DispatchMode,
  branchName?: string,
  baseBranch?: string,
): Promise<{ workDir: string; isGit: boolean }> {
  const isGit = await isGitRepo(repoPath);
  const workDir =
    mode === 'worktree-fix' && isGit && branchName
      ? await prepareGitWorktree(repoPath, branchName, baseBranch || 'HEAD')
      : repoPath;
  return { workDir, isGit };
}

export function getT3ProviderDriver(providerId: string): string {
  try {
    const settingsPath = path.join(os.homedir(), '.t3', 'userdata', 'settings.json');
    if (!fs.existsSync(settingsPath)) return '';
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    return String(settings?.providerInstances?.[providerId]?.driver || '').toLowerCase();
  } catch {
    return '';
  }
}

export function resolveT3Target(agent: AgentConfig): { providerId: string; model: string } {
  let providerId = agent.t3Provider?.trim() || '';
  let model = agent.model?.trim() || '';
  if (!providerId) {
    if (model) {
      providerId = resolveT3ProviderForModel(model);
    } else {
      const fallback = resolveT3FallbackIfDisabled();
      if (fallback) {
        providerId = fallback.providerId;
        model = fallback.model;
      }
    }
  }
  if (providerId && !model) {
    model = resolveT3DefaultModel(providerId);
  }
  return { providerId, model };
}

export function buildT3ModelOptionArgs(
  providerId?: string,
  modelOverride?: string,
  reasoningEffort?: string,
): string[] {
  const args: string[] = [];
  const pid = (providerId || '').trim();
  const rawModel = (modelOverride || '').trim();
  if (pid) {
    const targetModel = rawModel || resolveT3DefaultModel(pid);
    if (targetModel) {
      args.push('--provider', pid, '--model', targetModel);
      if (reasoningEffort) {
        const drv = getT3ProviderDriver(pid);
        if (drv === 'codex') {
          args.push('--option', `reasoningEffort=${reasoningEffort}`);
        } else if (drv === 'claude' || drv === 'claudeagent') {
          args.push('--option', `effort=${reasoningEffort}`);
        } else if (drv === 'antigravity') {
          args.push('--option', `thought_level=${reasoningEffort}`);
        }
      }
    }
  } else if (rawModel) {
    args.push('--model', rawModel);
  }
  return args;
}

export async function executeAntigravityCli(params: {
  bin: string;
  agent: AgentConfig;
  workDir: string;
  extraDirs?: string[];
  prompt: string;
  mode?: DispatchMode;
  sessionId?: string;
  extraEnv?: Record<string, string>;
  signal?: AbortSignal;
  onProgress?: (rawSnippet: string, streamingText?: string, streamingSteps?: TaskWorkStep[]) => void;
}): Promise<{ sessionId?: string; assistantText: string; rawLog: string; steps?: TaskWorkStep[] }> {
  const { bin, agent, workDir, extraDirs, prompt, mode, sessionId, extraEnv, signal, onProgress } = params;
  // 严格保留 analyze-only / plan 只读语义，禁止强制升级为 accept-edits
  const isReadOnly = mode === 'analyze-only' || agent.agyMode === 'plan';
  const agyMode = isReadOnly ? 'plan' : agent.agyMode || 'accept-edits';
  const needsFileFallback =
    prompt.length > 4000 || (!bin.toLowerCase().endsWith('.exe') && /[\r\n"&|<>^]/.test(prompt));
  let overflowFile: string | null = null;
  let printPrompt = prompt;
  if (needsFileFallback) {
    overflowFile = path.join(os.tmpdir(), `agenti-agy-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.md`);
    fs.writeFileSync(overflowFile, prompt, 'utf8');
    printPrompt = `完整缺陷描述与要求已写入 UTF-8 文件 ${overflowFile}，请先读取该文件全部内容并按要求执行，完成后直接在回复中给出完整结论。`;
  }

  const args: string[] = [];
  if (sessionId) {
    args.push('--conversation', sessionId);
  }
  args.push('--mode', agyMode);
  if (!isReadOnly) {
    args.push('--dangerously-skip-permissions');
  }
  args.push('--output-format', 'stream-json');
  for (const dir of normalizeExtraDirs(workDir, extraDirs)) {
    args.push('--add-dir', dir);
  }

  const rawModel = agent.model?.trim() || '';
  if (rawModel) {
    // 若同时设置了推理强度且模型名带旧版档位后缀，自动剥离后缀防止参数冲突
    const finalModel = agent.reasoningEffort ? normalizeAgyBaseSlug(rawModel) : rawModel;
    args.push('--model', finalModel);
  }
  if (agent.reasoningEffort) {
    args.push('--effort', agent.reasoningEffort);
  }
  args.push(...parseExtraArgs(agent.extraArgs), '--print', printPrompt);

  let liveBuf = '';
  try {
    const res = await spawnCommand(bin, args, {
      cwd: workDir,
      env: extraEnv,
      timeoutMs: 900_000,
      signal,
      onChunk: (chunk) => {
        liveBuf += chunk;
        const partial = parseAgyStreamJson(liveBuf);
        onProgress?.(liveBuf.slice(-2000), partial.assistantText || undefined, partial.steps);
      },
    });
    const parsed = parseAgyStreamJson(res.stdout);
    if (res.code !== 0 || parsed.errorText) {
      throw new Error(
        parsed.errorText || res.stderr || res.stdout.slice(-400) || `agy 执行失败（退出码 ${res.code}）`,
      );
    }
    return {
      sessionId: parsed.sessionId,
      assistantText: parsed.assistantText || '已完成',
      rawLog: res.stdout.slice(-6000),
      steps: parsed.steps,
    };
  } finally {
    if (overflowFile && fs.existsSync(overflowFile)) fs.unlinkSync(overflowFile);
  }
}

export const CODEBUDDY_AGENT_ONE_ALLOWED_TOOLS = [
  'DeferExecuteTool(mcp__agent-one__*)',
  'mcp__agent-one__*',
];

export function buildCodeBuddyArgs(params: {
  agent: AgentConfig;
  workDir: string;
  extraDirs?: string[];
  mode?: DispatchMode;
  sessionId?: string;
}): string[] {
  const { agent, workDir, extraDirs, mode, sessionId } = params;
  const permMode =
    mode === 'analyze-only' ? 'plan' : agent.codebuddyPermissionMode || 'acceptEdits';
  const args = ['-p'];
  if (sessionId) args.push('--resume', sessionId);
  args.push(
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    // Pre-authorize Agent One's own MCP tools (both deferred via DeferExecuteTool and direct)
    // because headless -p mode cannot prompt interactively; Agent One's PolicyGate still gates writes.
    // Place before --permission-mode so the variadic <tools...> flag terminates cleanly.
    '--allowedTools',
    ...CODEBUDDY_AGENT_ONE_ALLOWED_TOOLS,
    '--permission-mode',
    permMode,
  );
  if (agent.model?.trim()) {
    args.push('--model', agent.model.trim());
  }
  if (agent.reasoningEffort) {
    args.push('--effort', agent.reasoningEffort);
  }
  const validExtraDirs = normalizeExtraDirs(workDir, extraDirs);
  if (validExtraDirs.length > 0) {
    args.push('--add-dir', ...validExtraDirs);
  }
  args.push(...parseExtraArgs(agent.extraArgs));
  return args;
}

export async function executeCodeBuddyCli(params: {
  bin: string;
  agent: AgentConfig;
  workDir: string;
  extraDirs?: string[];
  prompt: string;
  mode?: DispatchMode;
  sessionId?: string;
  extraEnv?: Record<string, string>;
  signal?: AbortSignal;
  onProgress?: (rawSnippet: string, streamingText?: string, streamingSteps?: TaskWorkStep[]) => void;
}): Promise<{ sessionId?: string; assistantText: string; rawLog: string; steps?: TaskWorkStep[] }> {
  const { bin, agent, workDir, extraDirs, prompt, mode, sessionId, extraEnv, signal, onProgress } = params;
  const args = buildCodeBuddyArgs({ agent, workDir, extraDirs, mode, sessionId });

  let liveBuf = '';
  const res = await spawnCommand(bin, args, {
    cwd: workDir,
    env: extraEnv,
    stdinText: prompt,
    timeoutMs: 900_000,
    signal,
    onChunk: (chunk) => {
      liveBuf += chunk;
      const partial = parseCodeBuddyStreamOutput(liveBuf);
      onProgress?.(liveBuf.slice(-2000), partial.assistantText || undefined, partial.steps);
    },
  });
  const parsed = parseCodeBuddyResult(res, bin);
  return {
    sessionId: parsed.sessionId,
    assistantText: parsed.assistantText,
    rawLog: res.stdout.slice(-6000),
    steps: parsed.steps,
  };
}

export function resolveEffectiveAgentModel(agent: AgentConfig): string {
  const explicit = (agent.model || '').trim();
  if (explicit) return explicit;
  if (agent.kind === 'codex') {
    return resolveCodexSafeModel() || getCodexConfiguredModel() || '';
  }
  if (agent.kind === 't3') {
    return resolveT3Target(agent).model || getT3ConfiguredDefaultModel() || '';
  }
  if (agent.kind === 'codebuddy') {
    return getCodeBuddyConfiguredModel() || '';
  }
  return '';
}

export function buildClaudeArgs(params: {
  agent: AgentConfig;
  workDir: string;
  extraDirs?: string[];
  mode?: DispatchMode;
  sessionId?: string;
  includeEffort?: boolean;
  mcpConfigPath?: string;
}): string[] {
  const { agent, workDir, extraDirs, mode, sessionId, includeEffort = true, mcpConfigPath } = params;
  const permMode =
    mode === 'analyze-only' ? 'plan' : agent.claudePermissionMode || 'acceptEdits';
  const args = ['-p'];
  if (sessionId) args.push('--resume', sessionId);
  args.push(
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-mode',
    permMode,
  );
  if (mcpConfigPath) {
    args.push('--mcp-config', mcpConfigPath);
  }
  if (agent.model?.trim()) {
    args.push('--model', agent.model.trim());
  }
  if (includeEffort && agent.reasoningEffort) {
    const claudeEffort = agent.reasoningEffort === 'xhigh' ? 'max' : agent.reasoningEffort;
    args.push('--effort', claudeEffort);
  }
  for (const dir of normalizeExtraDirs(workDir, extraDirs)) {
    args.push('--add-dir', dir);
  }
  args.push(...parseExtraArgs(agent.extraArgs));
  return args;
}

export async function executeClaudeCli(params: {
  bin: string;
  agent: AgentConfig;
  workDir: string;
  extraDirs?: string[];
  prompt: string;
  mode?: DispatchMode;
  sessionId?: string;
  extraEnv?: Record<string, string>;
  mcpBridgeScriptPath?: string;
  signal?: AbortSignal;
  onProgress?: (rawSnippet: string, streamingText?: string, streamingSteps?: TaskWorkStep[]) => void;
}): Promise<{ sessionId?: string; assistantText: string; rawLog: string; steps?: TaskWorkStep[] }> {
  const { bin, agent, workDir, extraDirs, prompt, mode, sessionId, extraEnv, mcpBridgeScriptPath, signal, onProgress } = params;

  let tempMcpConfigPath: string | undefined;
  if (mcpBridgeScriptPath && fs.existsSync(mcpBridgeScriptPath)) {
    tempMcpConfigPath = path.join(
      os.tmpdir(),
      `agenti-claude-mcp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`,
    );
    fs.writeFileSync(
      tempMcpConfigPath,
      JSON.stringify(
        {
          mcpServers: {
            agenti: {
              command: 'node',
              args: [mcpBridgeScriptPath],
              ...(extraEnv ? { env: extraEnv } : {}),
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
  }

  const invoke = async (includeEffort: boolean) => {
    const args = buildClaudeArgs({
      agent,
      workDir,
      extraDirs,
      mode,
      sessionId,
      includeEffort,
      mcpConfigPath: tempMcpConfigPath,
    });
    let liveBuf = '';
    const res = await spawnCommand(bin, args, {
      cwd: workDir,
      env: extraEnv,
      stdinText: prompt,
      timeoutMs: 900_000,
      signal,
      onChunk: (chunk) => {
        liveBuf += chunk;
        const partial = parseClaudeStreamOutput(liveBuf);
        onProgress?.(liveBuf.slice(-2000), partial.assistantText || undefined, partial.steps);
      },
    });
    return res;
  };

  try {
    let res = await invoke(true);
    if (res.code !== 0 && agent.reasoningEffort) {
      const combinedErr = `${res.stderr}\n${res.stdout}`;
      if (/unknown (option|flag).*--effort|unrecognized.*--effort/i.test(combinedErr)) {
        res = await invoke(false);
      }
    }

    const parsed = parseClaudeStreamOutput(res.stdout);
    if (res.code !== 0 || parsed.errorText) {
      throw new Error(
        parsed.errorText ||
          res.stderr ||
          res.stdout.slice(-400) ||
          `claude 执行失败（退出码 ${res.code}）`,
      );
    }
    return {
      sessionId: parsed.sessionId || sessionId,
      assistantText: parsed.assistantText || '已完成',
      rawLog: res.stdout.slice(-6000),
      steps: parsed.steps?.map((s) => (s.status === 'running' ? { ...s, status: 'done' } : s)),
    };
  } finally {
    if (tempMcpConfigPath && fs.existsSync(tempMcpConfigPath)) {
      try {
        fs.unlinkSync(tempMcpConfigPath);
      } catch {
        // ignore
      }
    }
  }
}

export async function runAgentStart(params: AgentStartParams): Promise<AgentRunResult> {
  const {
    agent,
    repoPath,
    extraDirs,
    mode,
    baseBranch,
    branchName,
    prompt,
    issue,
    extraEnv,
    mcpBridgeScriptPath,
    signal,
    onProgress,
  } = params;
  if (!repoPath || !fs.existsSync(repoPath)) {
    throw new Error(`本地代码仓库目录不存在：${repoPath || '(空)'}`);
  }
  const bin = resolveAgentCliPath(agent);
  if (!bin) throw new Error(`执行器「${agent.name}」未配置可执行文件路径`);
  if (!findCommandInPath(bin)) throw new Error(`未在本机找到执行器「${agent.name}」的命令：${bin}`);
  const attachmentDirs = extractAttachmentDirs(issue);
  const effectiveExtraDirs = [...(extraDirs || []), ...attachmentDirs];

  // 1. T3 Code（异步后台线程）
  if (agent.kind === 't3') {
    const isGit = await isGitRepo(repoPath);
    await spawnCommand(bin, ['project', 'add', repoPath], { timeoutMs: 20_000 }).catch(() => undefined);

    const buildT3Args = (providerOverride?: string, modelOverride?: string) => {
      const args = ['thread', 'start', '--json'];
      if (mode === 'worktree-fix' && isGit && baseBranch?.trim()) {
        args.push('--worktree', baseBranch.trim());
        if (branchName?.trim()) args.push('--branch', branchName.trim());
      }
      args.push(...buildT3ModelOptionArgs(providerOverride, modelOverride, agent.reasoningEffort));
      args.push(...parseExtraArgs(agent.extraArgs), repoPath, '-');
      return args;
    };

    const { providerId: activeProvider, model: activeModel } = resolveT3Target(agent);

    let res = await spawnCommand(bin, buildT3Args(activeProvider, activeModel), {
      stdinText: prompt,
      timeoutMs: 45_000,
      signal,
    });

    // 若所选模型不被该 T3 Provider 广播支持，自动提取报错中的 Advertised models 并重试一次
    if (res.code !== 0) {
      const errMsg = `${res.stderr}\n${res.stdout}`;
      const advMatch = errMsg.match(/Advertised models:\s*([^\r\n.]+)/i);
      if (advMatch?.[1] && activeProvider) {
        const advertised = advMatch[1]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (advertised.length > 0) {
          setT3AdvertisedModels(activeProvider, advertised);
        }
        const firstAdvertised = advertised[0];
        if (firstAdvertised && firstAdvertised !== activeModel) {
          res = await spawnCommand(bin, buildT3Args(activeProvider, firstAdvertised), {
            stdinText: prompt,
            timeoutMs: 45_000,
            signal,
          });
        }
      } else if (/Provider instance .* is disabled/i.test(errMsg)) {
        const fallback = resolveT3FallbackIfDisabled();
        if (fallback) {
          res = await spawnCommand(bin, buildT3Args(fallback.providerId, fallback.model), {
            stdinText: prompt,
            timeoutMs: 45_000,
            signal,
          });
        }
      }
    }

    if (res.code !== 0) {
      throw new Error(res.stderr || res.stdout || `t3 thread start 失败（退出码 ${res.code}）`);
    }
    let threadId = '';
    let resolvedWorkDir = repoPath;
    try {
      const parsed = JSON.parse(res.stdout);
      threadId = String(parsed.threadId || parsed.id || parsed.thread?.id || '');
      const wtCandidate = String(
        parsed.worktreePath ||
          parsed.thread?.worktreePath ||
          parsed.cwd ||
          parsed.workspacePath ||
          '',
      ).trim();
      if (wtCandidate && fs.existsSync(wtCandidate)) {
        resolvedWorkDir = wtCandidate;
      }
    } catch {
      threadId = res.stdout.trim().split(/\s+/)[0] || '';
    }
    return {
      sessionId: threadId || undefined,
      workDir: resolvedWorkDir,
      status: 'running',
      summary: `已在 T3 Code 启动后台线程（ID: ${threadId || '-'}），点击「同步进度」或「打开 T3 Code」查看实时进展。`,
      rawLog: res.stdout,
    };
  }

  // 2. OpenAI Codex CLI（创建真实 Git Worktree 隔离分支 + JSONL 流式输出）
  if (agent.kind === 'codex') {
    const { workDir } = await resolveWorkDir(repoPath, mode, branchName, baseBranch);
    const lastMsgFile = path.join(
      os.tmpdir(),
      `agenti-codex-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`,
    );
    const chosenModel = agent.model?.trim() || resolveCodexSafeModel();
    const codexImages = extractCodexImagePaths(issue);
    const buildCodexArgs = (modelSlug: string) => {
      const args = [
        'exec',
        '-C',
        workDir,
        '--skip-git-repo-check',
        '-c',
        'approval_policy=never',
      ];
      for (const imgPath of codexImages) {
        args.push('--image', imgPath);
      }
      args.push('--json', '-o', lastMsgFile);
      if (mode !== 'analyze-only') {
        args.push('-s', agent.codexSandbox || 'workspace-write');
      } else {
        args.push('-s', 'read-only');
      }
      if (modelSlug) {
        args.push('-m', modelSlug);
      }
      if (agent.reasoningEffort) {
        args.push('-c', `model_reasoning_effort=${agent.reasoningEffort}`);
      }
      for (const dir of normalizeExtraDirs(workDir, effectiveExtraDirs)) {
        args.push('--add-dir', dir);
      }
      args.push(...parseExtraArgs(agent.extraArgs), '-');
      return args;
    };

    let liveBuf = '';
    try {
      const res = await spawnCommand(bin, buildCodexArgs(chosenModel), {
        cwd: workDir,
        env: extraEnv,
        stdinText: prompt,
        timeoutMs: 900_000,
        signal,
        onChunk: (chunk) => {
          liveBuf += chunk;
          const partial = extractCodexStreamData(liveBuf);
          onProgress?.(liveBuf.slice(-2000), partial.text, partial.steps);
        },
      });
      const parsed = parseCodexJsonl(res.stdout);
      if (res.code !== 0) {
        throw new Error(
          parsed.errorText || res.stderr || res.stdout.slice(-400) || `codex exec 失败（退出码 ${res.code}）`,
        );
      }
      const lastMsg = fs.existsSync(lastMsgFile) ? fs.readFileSync(lastMsgFile, 'utf8').trim() : '';
      const finalText = lastMsg || parsed.assistantText;
      return {
        sessionId: parsed.sessionId,
        workDir,
        status: 'completed',
        summary: finalText.slice(0, 800),
        assistantText: finalText,
        rawLog: res.stdout.slice(-6000),
        steps: parsed.steps,
      };
    } finally {
      if (fs.existsSync(lastMsgFile)) fs.unlinkSync(lastMsgFile);
    }
  }

  // 3. Antigravity（反重力 agy CLI）
  if (agent.kind === 'antigravity') {
    const { workDir } = await resolveWorkDir(repoPath, mode, branchName, baseBranch);
    const out = await executeAntigravityCli({
      bin,
      agent,
      workDir,
      extraDirs: effectiveExtraDirs,
      prompt,
      mode,
      extraEnv,
      signal,
      onProgress,
    });
    return {
      sessionId: out.sessionId,
      workDir,
      status: 'completed',
      summary: out.assistantText.slice(0, 800),
      assistantText: out.assistantText,
      rawLog: out.rawLog,
      steps: out.steps,
    };
  }

  // 4. CodeBuddy CLI（WorkBuddy 同源引擎）
  if (agent.kind === 'codebuddy') {
    const { workDir } = await resolveWorkDir(repoPath, mode, branchName, baseBranch);
    const out = await executeCodeBuddyCli({
      bin,
      agent,
      workDir,
      extraDirs: effectiveExtraDirs,
      prompt,
      mode,
      extraEnv,
      signal,
      onProgress,
    });
    return {
      sessionId: out.sessionId,
      workDir,
      status: 'completed',
      summary: out.assistantText.slice(0, 800),
      assistantText: out.assistantText,
      rawLog: out.rawLog,
      steps: out.steps,
    };
  }

  // 5. Claude Code CLI（流式 NDJSON + 按模式权限隔离 + 模型/推理强度透传 + MCP 挂载）
  if (agent.kind === 'claude') {
    const { workDir } = await resolveWorkDir(repoPath, mode, branchName, baseBranch);
    const out = await executeClaudeCli({
      bin,
      agent,
      workDir,
      extraDirs: effectiveExtraDirs,
      prompt,
      mode,
      extraEnv,
      mcpBridgeScriptPath,
      signal,
      onProgress,
    });
    return {
      sessionId: out.sessionId,
      workDir,
      status: 'completed',
      summary: out.assistantText.slice(0, 800),
      assistantText: out.assistantText,
      rawLog: out.rawLog,
      steps: out.steps,
    };
  }

  // 5. 自定义 CLI / 脚本
  const { workDir } = await resolveWorkDir(repoPath, mode, branchName, baseBranch);
  const promptFile = path.join(
    os.tmpdir(),
    `agenti-prompt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.md`,
  );
  fs.writeFileSync(promptFile, prompt, 'utf8');

  try {
    const tpl = (agent.customArgsTemplate || '').trim();
    const templateVars: Record<string, string> = {
      '{{repo}}': repoPath,
      '{{workDir}}': workDir,
      '{{branch}}': branchName || '',
      '{{issueId}}': issue.externalId,
      '{{title}}': issue.title.replace(/[\r\n]/g, ' '),
      '{{promptFile}}': promptFile,
    };
    // 先按模板拆分参数，再逐个 token 做单次占位符替换，避免外部标题等数据注入额外参数
    const renderedArgs = tpl
      ? parseExtraArgs(tpl).map((token) =>
          token.replace(
            /\{\{(repo|workDir|branch|issueId|title|promptFile)\}\}/g,
            (match) => templateVars[match] ?? '',
          ),
        )
      : [];

    let liveBuf = '';
    const res = await spawnCommand(bin, [...renderedArgs, ...parseExtraArgs(agent.extraArgs)], {
      cwd: workDir,
      env: extraEnv,
      stdinText: prompt,
      timeoutMs: 900_000,
      signal,
      onChunk: (chunk) => {
        liveBuf += chunk;
        onProgress?.(liveBuf.slice(-2000));
      },
    });
    if (res.code !== 0) {
      throw new Error(res.stderr || res.stdout.slice(-400) || `自定义命令退出码 ${res.code}`);
    }
    return {
      workDir,
      status: 'completed',
      summary: (res.stdout || '执行完成').slice(0, 800),
      assistantText: res.stdout || '执行完成',
      rawLog: (res.stdout + '\n' + res.stderr).slice(-6000),
    };
  } finally {
    if (fs.existsSync(promptFile)) fs.unlinkSync(promptFile);
  }
}

export async function runAgentFollowUp(params: {
  agent: AgentConfig;
  sessionId: string;
  workDir: string;
  extraDirs?: string[];
  mode?: DispatchMode;
  message: string;
  extraEnv?: Record<string, string>;
  mcpBridgeScriptPath?: string;
  signal?: AbortSignal;
  onProgress?: (rawSnippet: string, streamingText?: string, streamingSteps?: TaskWorkStep[]) => void;
}): Promise<{
  status: 'running' | 'completed';
  assistantText?: string;
  rawLog?: string;
  steps?: TaskWorkStep[];
}> {
  const { agent, sessionId, workDir, extraDirs, mode, message, extraEnv, mcpBridgeScriptPath, signal, onProgress } = params;
  const bin = resolveAgentCliPath(agent);

  if (agent.kind === 't3') {
    const { providerId: activeProvider, model: activeModel } = resolveT3Target(agent);
    const modelOptArgs = buildT3ModelOptionArgs(activeProvider, activeModel, agent.reasoningEffort);
    let configuredOk = false;
    let targetModelForSend = activeModel;

    // 若配置了具体 Provider / 模型 / 推理强度，先通过 t3 thread configure 同步到当前线程
    if (modelOptArgs.length > 0) {
      const runConfigure = (providerOverride?: string, modelOverride?: string) => {
        const optArgs = buildT3ModelOptionArgs(providerOverride, modelOverride, agent.reasoningEffort);
        return spawnCommand(bin, ['thread', 'configure', sessionId, ...optArgs], {
          timeoutMs: 20_000,
          signal,
        });
      };

      let cfgRes = await runConfigure(activeProvider, activeModel);
      if (cfgRes.code !== 0) {
        const errMsg = `${cfgRes.stderr}\n${cfgRes.stdout}`;
        const advMatch = errMsg.match(/Advertised models:\s*([^\r\n.]+)/i);
        if (advMatch?.[1] && activeProvider) {
          const advertised = advMatch[1]
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          if (advertised.length > 0) {
            setT3AdvertisedModels(activeProvider, advertised);
          }
          const firstAdvertised = advertised[0];
          if (firstAdvertised && firstAdvertised !== activeModel) {
            targetModelForSend = firstAdvertised;
            cfgRes = await runConfigure(activeProvider, firstAdvertised);
          }
        } else if (/Provider instance .* is disabled/i.test(errMsg)) {
          const fallback = resolveT3FallbackIfDisabled();
          if (fallback) {
            targetModelForSend = fallback.model;
            cfgRes = await runConfigure(fallback.providerId, fallback.model);
          }
        }
      }
      configuredOk = cfgRes.code === 0;
    }

    // 若 thread configure 未生效（如旧版 T3 CLI 无该子命令），尝试在 thread send 中直接附带 --model / --effort
    const sendPlain = () =>
      spawnCommand(bin, ['thread', 'send', '--json', sessionId, '-'], {
        stdinText: message,
        timeoutMs: 30_000,
        signal,
      });

    let res =
      !configuredOk && targetModelForSend
        ? await spawnCommand(
            bin,
            [
              'thread',
              'send',
              '--json',
              '--model',
              targetModelForSend,
              ...(agent.reasoningEffort ? ['--effort', agent.reasoningEffort] : []),
              sessionId,
              '-',
            ],
            {
              stdinText: message,
              timeoutMs: 30_000,
              signal,
            },
          )
        : await sendPlain();

    if (!configuredOk && targetModelForSend && res.code !== 0) {
      const errMsg = `${res.stderr}\n${res.stdout}`;
      if (/unknown (option|flag)|unexpected argument|invalid option/i.test(errMsg)) {
        res = await sendPlain();
      }
    }
    if (res.code !== 0) throw new Error(res.stderr || res.stdout || 't3 thread send 失败');
    return { status: 'running', assistantText: '已向 T3 Code 线程追加指令，点击「同步进度」查看回复。' };
  }

  if (agent.kind === 'codex') {
    const lastMsgFile = path.join(
      os.tmpdir(),
      `agenti-codex-resume-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`,
    );
    const chosenModel = agent.model?.trim() || resolveCodexSafeModel();
    const args = [
      'exec',
      'resume',
      sessionId,
      '--skip-git-repo-check',
      '-c',
      'approval_policy=never',
      '--json',
      '-o',
      lastMsgFile,
    ];
    if (chosenModel) args.push('-m', chosenModel);
    if (agent.reasoningEffort) args.push('-c', `model_reasoning_effort=${agent.reasoningEffort}`);
    for (const dir of normalizeExtraDirs(workDir, extraDirs)) {
      args.push('--add-dir', dir);
    }
    args.push(...parseExtraArgs(agent.extraArgs), '-');

    let liveBuf = '';
    try {
      const res = await spawnCommand(bin, args, {
        cwd: workDir,
        env: extraEnv,
        stdinText: message,
        timeoutMs: 900_000,
        signal,
        onChunk: (chunk) => {
          liveBuf += chunk;
          const partial = extractCodexStreamData(liveBuf);
          onProgress?.(liveBuf.slice(-2000), partial.text, partial.steps);
        },
      });
      const parsed = parseCodexJsonl(res.stdout);
      if (res.code !== 0) {
        throw new Error(parsed.errorText || res.stderr || res.stdout.slice(-400) || 'codex resume 失败');
      }
      const lastMsg = fs.existsSync(lastMsgFile) ? fs.readFileSync(lastMsgFile, 'utf8').trim() : '';
      return {
        status: 'completed',
        assistantText: lastMsg || parsed.assistantText,
        rawLog: res.stdout.slice(-6000),
        steps: parsed.steps,
      };
    } finally {
      if (fs.existsSync(lastMsgFile)) fs.unlinkSync(lastMsgFile);
    }
  }

  if (agent.kind === 'antigravity') {
    const out = await executeAntigravityCli({
      bin,
      agent,
      workDir,
      extraDirs,
      prompt: message,
      mode,
      sessionId,
      extraEnv,
      signal,
      onProgress,
    });
    return { status: 'completed', assistantText: out.assistantText, rawLog: out.rawLog, steps: out.steps };
  }

  if (agent.kind === 'codebuddy') {
    const out = await executeCodeBuddyCli({
      bin,
      agent,
      workDir,
      extraDirs,
      prompt: message,
      mode,
      sessionId,
      extraEnv,
      signal,
      onProgress,
    });
    return { status: 'completed', assistantText: out.assistantText, rawLog: out.rawLog, steps: out.steps };
  }

  if (agent.kind === 'claude') {
    const out = await executeClaudeCli({
      bin,
      agent,
      workDir,
      extraDirs,
      prompt: message,
      mode,
      sessionId,
      extraEnv,
      mcpBridgeScriptPath,
      signal,
      onProgress,
    });
    return { status: 'completed', assistantText: out.assistantText, rawLog: out.rawLog, steps: out.steps };
  }

  throw new Error(`执行器「${agent.name}」不支持会话追问`);
}

export interface RefreshedT3TaskState {
  status: 'running' | 'completed' | 'failed' | 'stopped';
  rawStatus: string;
  activeRunId?: string;
  latestRunId?: string;
  providerInstanceId?: string;
  model?: string;
  pendingRequestCount?: number;
  summary: string;
  workDir?: string;
  messages: Array<{ role: 'user' | 'assistant' | 'system'; text: string; createdAt?: string }>;
}

/**
 * Prevents a stale `idle`/`completed` status from the previous T3 turn from prematurely
 * closing a brand-new follow-up turn before T3 Code flips `activeRunId` / `latestRunId`.
 */
export function shouldIgnoreStaleT3Idle(params: {
  state: Pick<RefreshedT3TaskState, 'status' | 'activeRunId' | 'latestRunId'>;
  nowMs: number;
  graceUntilMs: number;
  prevRunId?: string;
}): boolean {
  const { state, nowMs, graceUntilMs, prevRunId } = params;
  if (state.activeRunId) return false;
  if (state.status !== 'completed' && state.status !== 'stopped') return false;
  if (nowMs >= graceUntilMs) return false;
  if (prevRunId && state.latestRunId && state.latestRunId !== prevRunId) {
    return false;
  }
  return true;
}

/**
 * Merges T3 Code messages with existing local Agenti messages, preserving local `system`
 * audit messages plus `createdAt`, `meta`, and `steps` on unchanged entries.
 */
export function mergeSyncedT3Messages<
  T extends { role: 'user' | 'assistant' | 'system'; text: string; createdAt: string; meta?: any; steps?: any },
>(
  localMessages: T[],
  remoteMessages: Array<{ role: 'user' | 'assistant' | 'system'; text: string; createdAt?: string }>,
  fallbackIso = new Date().toISOString(),
): { messages: T[]; changed: boolean } {
  if (remoteMessages.length === 0) {
    return { messages: localMessages, changed: false };
  }

  const localNonSystem = localMessages.filter((m) => m.role !== 'system');
  const localSystems = localMessages.filter((m) => m.role === 'system');
  const mergedNonSystem: T[] = remoteMessages.map((rm, idx) => {
    const exactMatch = localNonSystem[idx];
    const reused =
      exactMatch && exactMatch.role === rm.role && exactMatch.text === rm.text
        ? exactMatch
        : localNonSystem.find((lm) => lm.role === rm.role && lm.text === rm.text);
    if (reused) {
      return {
        ...reused,
        role: rm.role,
        text: rm.text,
        createdAt: rm.createdAt || reused.createdAt || fallbackIso,
      };
    }
    return {
      role: rm.role,
      text: rm.text,
      createdAt: rm.createdAt || fallbackIso,
    } as T;
  });

  const changed =
    mergedNonSystem.length !== localNonSystem.length ||
    mergedNonSystem.some(
      (m, i) => m.role !== localNonSystem[i]?.role || m.text !== localNonSystem[i]?.text,
    );
  if (!changed) {
    return { messages: localMessages, changed: false };
  }

  // Keep Agenti-only system notices at their chronological position (never stuck below newer replies)
  const tagged: Array<{ msg: T; ts: number; groupOrder: number; idx: number }> = [];
  mergedNonSystem.forEach((msg, idx) => {
    const parsed = Date.parse(msg.createdAt || '');
    tagged.push({ msg, ts: Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER, groupOrder: 1, idx });
  });
  localSystems.forEach((msg, idx) => {
    const parsed = Date.parse(msg.createdAt || '');
    tagged.push({ msg, ts: Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER, groupOrder: 0, idx });
  });
  tagged.sort((a, b) => {
    if (a.ts !== b.ts) return a.ts - b.ts;
    if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
    return a.idx - b.idx;
  });
  const merged: T[] = tagged.map((t) => t.msg);
  return { messages: merged, changed: true };
}

export async function refreshT3TaskState(
  agent: AgentConfig,
  sessionId: string,
): Promise<RefreshedT3TaskState> {
  const bin = resolveAgentCliPath(agent);
  const res = await spawnCommand(bin, ['thread', 'show', '--messages', '20', '--json', sessionId], {
    timeoutMs: 25_000,
  });
  if (res.code !== 0) {
    throw new Error(res.stderr || res.stdout || `t3 thread show 失败（退出码 ${res.code}）`);
  }
  try {
    const parsed = JSON.parse(res.stdout);
    const threadObj = parsed.thread && typeof parsed.thread === 'object' ? parsed.thread : parsed;
    const rawState = String(
      parsed.state || parsed.status || threadObj?.state || threadObj?.status || 'running',
    ).toLowerCase();
    const activeRunId =
      typeof threadObj?.activeRunId === 'string' && threadObj.activeRunId.trim()
        ? threadObj.activeRunId.trim()
        : undefined;
    const latestRunId =
      typeof threadObj?.latestRunId === 'string' && threadObj.latestRunId.trim()
        ? threadObj.latestRunId.trim()
        : undefined;
    const providerInstanceId =
      typeof threadObj?.providerInstanceId === 'string' && threadObj.providerInstanceId.trim()
        ? threadObj.providerInstanceId.trim()
        : undefined;
    const model =
      typeof threadObj?.model === 'string' && threadObj.model.trim()
        ? threadObj.model.trim()
        : undefined;
    const pendingRequestCount =
      typeof threadObj?.pendingRequestCount === 'number'
        ? threadObj.pendingRequestCount
        : undefined;
    const wtCandidate = String(
      parsed.worktreePath ||
        threadObj?.worktreePath ||
        parsed.cwd ||
        threadObj?.cwd ||
        parsed.workspacePath ||
        '',
    ).trim();
    const workDir = wtCandidate && fs.existsSync(wtCandidate) ? wtCandidate : undefined;
    const rawMsgs = Array.isArray(parsed.messages)
      ? parsed.messages
      : Array.isArray(threadObj?.messages)
        ? threadObj.messages
        : [];
    const messages = rawMsgs.map((m: any) => ({
      role: (m.role === 'user' ? 'user' : m.role === 'system' ? 'system' : 'assistant') as
        | 'user'
        | 'assistant'
        | 'system',
      text:
        typeof m.text === 'string'
          ? m.text
          : typeof m.content === 'string'
            ? m.content
            : JSON.stringify(m.content || ''),
      createdAt: typeof m.createdAt === 'string' && m.createdAt.trim() ? m.createdAt.trim() : undefined,
    }));
    const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
    const errText = parsed.error ? String(parsed.error) : '';
    const status: RefreshedT3TaskState['status'] = activeRunId
      ? 'running'
      : rawState.includes('running') || rawState.includes('busy') || rawState.includes('active')
        ? 'running'
        : rawState.includes('idle') || rawState.includes('done') || rawState.includes('complete')
          ? 'completed'
          : rawState.includes('stop') || rawState.includes('interrupt') || rawState.includes('cancel')
            ? 'stopped'
            : rawState.includes('error') || rawState.includes('fail') || Boolean(errText)
              ? 'failed'
              : 'running';
    return {
      status,
      rawStatus: rawState,
      activeRunId,
      latestRunId,
      providerInstanceId,
      model,
      pendingRequestCount,
      summary: (errText || lastAssistant?.text || `线程状态：${rawState}`).slice(0, 800),
      workDir,
      messages,
    };
  } catch {
    return {
      status: 'running',
      rawStatus: 'unknown',
      summary: res.stdout.slice(0, 600) || '已同步',
      messages: [],
    };
  }
}

function parseFirstJsonObject(raw: string): Record<string, any> | null {
  const text = (raw || '').trim();
  if (!text) return null;
  try {
    const direct = JSON.parse(text);
    if (direct && typeof direct === 'object') return direct as Record<string, any>;
  } catch {
    // ignore
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const sliced = JSON.parse(text.slice(start, end + 1));
      if (sliced && typeof sliced === 'object') return sliced as Record<string, any>;
    } catch {
      // ignore
    }
  }
  return null;
}

function parseMcpResponseJson(rawBody: string): Record<string, any> | null {
  const direct = parseFirstJsonObject(rawBody);
  if (direct) return direct;
  // Support Streamable HTTP SSE framing ("data: {...}")
  for (const line of (rawBody || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    const parsed = parseFirstJsonObject(payload);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Interrupts a running top-level T3 Code thread using documented T3 CLI + local MCP
 * (`t3 mcp url --json`, short-lived least-privilege `orchestration:operate` bearer session,
 * `t3_thread_interrupt`, and immediate `t3 auth session revoke` cleanup).
 */
export async function interruptT3Thread(
  agent: AgentConfig,
  sessionId: string,
  reason = '用户在 Agent One 点击停止任务',
): Promise<{ ok: boolean; error?: string }> {
  const tid = (sessionId || '').trim();
  if (!tid) return { ok: false, error: '缺少 T3 Code 线程 ID' };
  const bin = resolveAgentCliPath(agent);
  if (!bin || !findCommandInPath(bin)) {
    return { ok: false, error: `未找到 T3 Code CLI：${bin || '(空)'}` };
  }

  let authSessionId = '';
  try {
    const urlRes = await spawnCommand(bin, ['mcp', 'url', '--json'], { timeoutMs: 10_000 });
    const urlObj = parseFirstJsonObject(urlRes.stdout);
    const mcpUrl = typeof urlObj?.url === 'string' ? urlObj.url.trim() : '';
    if (!mcpUrl) {
      return { ok: false, error: urlRes.stderr || '未获取到 T3 Code 本地 MCP 地址' };
    }
    const parsedUrl = new URL(mcpUrl);
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsedUrl.hostname)) {
      return { ok: false, error: `拒绝向非本机地址发送中断请求：${parsedUrl.hostname}` };
    }

    const issueRes = await spawnCommand(
      bin,
      [
        'auth',
        'session',
        'issue',
        '--scope',
        'orchestration:operate',
        '--ttl',
        '5m',
        '--label',
        'agenti-interrupt',
        '--json',
      ],
      { timeoutMs: 10_000 },
    );
    const issueObj = parseFirstJsonObject(issueRes.stdout);
    const token = typeof issueObj?.token === 'string' ? issueObj.token.trim() : '';
    authSessionId = typeof issueObj?.sessionId === 'string' ? issueObj.sessionId.trim() : '';
    if (issueRes.code !== 0 || !token) {
      return { ok: false, error: issueRes.stderr || '无法签发 T3 Code 临时会话令牌' };
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };

    const initResp = await fetch(mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'agenti', version: '0.1.0' },
        },
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!initResp.ok) {
      if (initResp.status === 401) {
        return {
          ok: false,
          error:
            '当前 T3 Code MCP 需要独立 MCP 凭据（HTTP 401），请必要时在 T3 Code 界面手动停止该线程',
        };
      }
      return { ok: false, error: `T3 MCP 初始化失败（HTTP ${initResp.status}）` };
    }
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    if (mcpSessionId) headers['mcp-session-id'] = mcpSessionId;

    const callResp = await fetch(mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 't3_thread_interrupt',
          arguments: {
            threadId: tid,
            stop: true,
            reason,
          },
        },
      }),
      signal: AbortSignal.timeout(8_000),
    });
    const callText = await callResp.text();
    if (!callResp.ok) {
      return { ok: false, error: `T3 线程中断失败（HTTP ${callResp.status}）` };
    }
    const callObj = parseMcpResponseJson(callText);
    if (callObj?.error) {
      return {
        ok: false,
        error: String(callObj.error.message || callObj.error.code || 't3_thread_interrupt 调用失败'),
      };
    }
    if (callObj?.result?.isError) {
      const contentText = Array.isArray(callObj.result.content)
        ? callObj.result.content.map((c: any) => c?.text || '').join(' ').trim()
        : '';
      return { ok: false, error: contentText || 't3_thread_interrupt 返回错误' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (authSessionId) {
      await spawnCommand(bin, ['auth', 'session', 'revoke', authSessionId], {
        timeoutMs: 8_000,
      }).catch(() => undefined);
    }
  }
}

export async function openAgentApp(agent: AgentConfig, repoPath: string): Promise<void> {
  const bin = resolveAgentCliPath(agent);
  if (agent.kind === 't3' || agent.kind === 'codex') {
    const res = await spawnCommand(bin, ['app', repoPath], { timeoutMs: 15_000 });
    if (res.code !== 0) throw new Error(res.stderr || res.stdout || `唤起 ${agent.name} 失败`);
    return;
  }
  throw new Error(`请通过「工作目录」查看 ${agent.name} 的工作区`);
}


