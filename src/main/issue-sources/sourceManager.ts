import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  IssueActivity,
  IssueAttachment,
  IssueBuildOption,
  IssueDetail,
  IssueHandoffRequest,
  IssueHandoffResult,
  IssueItem,
  IssueSourceConfig,
  IssueUserOption,
  IssueWorkflowMeta,
} from '../../shared/types';

const ZENTAO_RESOLUTIONS: Array<{ value: string; label: string }> = [
  { value: 'fixed', label: '已解决 (fixed)' },
  { value: 'bydesign', label: '设计如此 (bydesign)' },
  { value: 'duplicate', label: '重复 Bug (duplicate)' },
  { value: 'external', label: '外部原因 (external)' },
  { value: 'notrepro', label: '无法重现 (notrepro)' },
  { value: 'postponed', label: '延期处理 (postponed)' },
  { value: 'willnotfix', label: '不予解决 (willnotfix)' },
  { value: 'tostory', label: '转为研发需求 (tostory)' },
];

const WORKFLOW_CACHE_TTL_MS = 5 * 60 * 1000;

function formatZentaoUserLabel(account: string, realname?: string): string {
  const acc = account.trim();
  const name = (realname || '').trim();
  if (!name || name === acc) return acc;
  const initial = acc ? acc[0].toUpperCase() : '';
  return initial ? `${initial}:${name} (${acc})` : `${name} (${acc})`;
}

function extractReadableErrorText(rawText: string, status: number): string {
  const trimmed = (rawText || '').trim();
  if (!trimmed) return `HTTP ${status}`;
  try {
    const parsed = JSON.parse(trimmed);
    const err = parsed?.error ?? parsed?.message ?? parsed?.msg;
    if (typeof err === 'string' && err.trim()) return err.trim();
    if (err && typeof err === 'object') {
      const flat = Object.values(err)
        .flatMap((v) => (Array.isArray(v) ? v : [v]))
        .map((v) => String(v || '').trim())
        .filter(Boolean);
      if (flat.length > 0) return flat.join('；');
    }
  } catch {
    // plain text
  }
  return trimmed.slice(0, 180);
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function plainTextToZentaoCommentHtml(text: string): string {
  const normalized = (text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';
  return normalized
    .split(/\n{2,}/)
    .map((para) => `<p>${escapeHtmlText(para).replace(/\n/g, '<br />')}</p>`)
    .join('');
}

function appendZentaoSessionParam(url: string, sessionName: string, sessionId: string): string {
  if (!sessionId) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}${encodeURIComponent(sessionName || 'zentaosid')}=${encodeURIComponent(sessionId)}`;
}

function extractZentaoResolveFormMeta(html: string): {
  uid?: string;
  hasFixDuration: boolean;
  hasConsumed: boolean;
  isLoginPage: boolean;
} {
  const uidMatchA = html.match(/<input[^>]*\bname=["']uid["'][^>]*\bvalue=["']([^"']+)["'][^>]*>/i);
  const uidMatchB = html.match(/<input[^>]*\bvalue=["']([^"']+)["'][^>]*\bname=["']uid["'][^>]*>/i);
  const uid = (uidMatchA?.[1] || uidMatchB?.[1] || '').trim() || undefined;
  const hasField = (name: string) =>
    new RegExp(
      `\\bname=["']${name}["']|["']name["']\\s*:\\s*["']${name}["']|&quot;name&quot;\\s*:\\s*&quot;${name}&quot;`,
      'i',
    ).test(html);
  const isLoginPage =
    /<input[^>]*\bname=["']password["']/i.test(html) &&
    /<input[^>]*\bname=["']account["']/i.test(html);
  return {
    uid,
    hasFixDuration: hasField('fixDuration'),
    hasConsumed: hasField('consumed'),
    isLoginPage,
  };
}

function isZentaoCustomRequiredFieldError(status: number | undefined, message: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return /修复耗时|fixDuration|消耗|consumed|必填/i.test(message);
}

/**
 * 检测 AI 执行禅道「修复」流转完成后的回复/步骤中，是否触发了因 REST API v1 拒绝定制必填字段
 * （如 fixDuration）而降级同源 Web 表单并提交成功的情况，用于自动记忆该禅道来源。
 */
export function detectZentaoWebResolveFallback(assistantText: string, extraContext = ''): boolean {
  const reply = (assistantText || '').trim();
  if (!reply) return false;
  const combined = extraContext ? `${reply}\n${extraContext}` : reply;
  const usedWebResolve =
    /bug-resolve-\d+\.html|m=bug&f=resolve|同源\s*Web\s*表单|Web\s*表单提交/i.test(combined);
  if (!usedWebResolve) return false;
  const hasCustomFieldFallbackReason =
    /fixDuration|修复耗时|定制必填|自定义必填|过滤.*定制|HTTP\s*400|400\b|降级|回退|改走.*Web|改为.*Web/i.test(
      combined,
    );
  if (!hasCustomFieldFallbackReason) return false;
  const hasSuccessSignal =
    /"(?:result|status)"\s*:\s*"success"|保存成功|解决成功|提交成功|流转成功|已标记解决|已解决|状态[^。\n]{0,20}resolved|HTTP\s*200/i.test(
      reply,
    );
  if (!hasSuccessSignal) return false;
  const hasFatalFailure =
    /Web\s*表单[^。\n]{0,20}(?:失败|报错|错误|异常)|均失败|未能完成解决|解决失败/i.test(reply);
  return !hasFatalFailure;
}

function normalizeBase(url: string): string {
  return (url || '').trim().replace(/\/+$/, '');
}

function getZentaoWebBase(source: IssueSourceConfig): string {
  return (
    normalizeBase(source.webBaseUrl || '') ||
    normalizeBase(source.baseUrl || '').replace(/\/api\.php\/v1$/i, '')
  );
}

function sanitizeSegment(s: string): string {
  return (s || 'item').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'item';
}

let mediaCacheRootDir = '';

export function getLegacyTmpMediaCacheRoot(): string {
  return path.join(os.tmpdir(), 'agenti-media');
}

export function configureMediaCacheDir(baseUserDataDir: string): string {
  const clean = (baseUserDataDir || '').trim();
  mediaCacheRootDir = clean ? path.join(path.resolve(clean), 'media-cache') : '';
  return getMediaCacheRoot();
}

export function getMediaCacheRoot(): string {
  return mediaCacheRootDir || getLegacyTmpMediaCacheRoot();
}

export function getIssueMediaDir(sourceId: string, externalId: string): string {
  return path.join(
    getMediaCacheRoot(),
    sanitizeSegment(sourceId),
    sanitizeSegment(externalId),
  );
}

function cleanupExpiredDirTree(rootDir: string, cutoffMs: number, removeRootIfEmpty: boolean): number {
  if (!rootDir || !fs.existsSync(rootDir)) return 0;
  let removed = 0;
  const walk = (dir: string, isRoot: boolean): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    let hasRemaining = false;
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      try {
        if (entry.isDirectory()) {
          const childEmpty = walk(fullPath, false);
          if (childEmpty) {
            fs.rmdirSync(fullPath);
          } else {
            hasRemaining = true;
          }
        } else {
          const st = fs.statSync(fullPath);
          if (st.mtimeMs < cutoffMs) {
            fs.unlinkSync(fullPath);
            removed += 1;
          } else {
            hasRemaining = true;
          }
        }
      } catch {
        hasRemaining = true;
      }
    }
    if (!hasRemaining && isRoot && removeRootIfEmpty) {
      try {
        fs.rmdirSync(dir);
      } catch {
        // ignore
      }
    }
    return !hasRemaining;
  };
  walk(rootDir, true);
  return removed;
}

export function cleanupExpiredMediaCache(maxAgeDays = 14, nowMs = Date.now()): number {
  const safeDays = Math.max(1, Number(maxAgeDays) || 14);
  const cutoffMs = nowMs - safeDays * 24 * 60 * 60 * 1000;
  const primary = getMediaCacheRoot();
  const legacy = getLegacyTmpMediaCacheRoot();
  let removed = cleanupExpiredDirTree(primary, cutoffMs, false);
  if (path.resolve(legacy).toLowerCase() !== path.resolve(primary).toLowerCase()) {
    removed += cleanupExpiredDirTree(legacy, cutoffMs, true);
  }
  return removed;
}

function isImageExt(ext: string): boolean {
  return /^\.?(png|jpe?g|gif|webp|bmp|svg)$/i.test(ext.trim());
}

const KNOWN_IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg'];

export function detectImageFormat(buf: Buffer): { ext: string; mime: string } | null {
  if (!buf || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: '.png', mime: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  // GIF: GIF87a / GIF89a
  const head6 = buf.subarray(0, 6).toString('ascii');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') {
    return { ext: '.gif', mime: 'image/gif' };
  }
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: '.webp', mime: 'image/webp' };
  }
  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return { ext: '.bmp', mime: 'image/bmp' };
  }
  // SVG (reject HTML error/login pages)
  const headText = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart().toLowerCase();
  if (
    headText.startsWith('<!doctype html') ||
    headText.startsWith('<html') ||
    headText.startsWith('<script') ||
    headText.startsWith('<head') ||
    headText.startsWith('<meta')
  ) {
    return null;
  }
  if (headText.startsWith('<svg') || (headText.startsWith('<?xml') && headText.includes('<svg'))) {
    return { ext: '.svg', mime: 'image/svg+xml' };
  }
  return null;
}

function extFromContentType(ct: string): string {
  const lower = (ct || '').toLowerCase();
  if (lower.includes('image/png')) return '.png';
  if (lower.includes('image/jpeg') || lower.includes('image/jpg')) return '.jpg';
  if (lower.includes('image/webp')) return '.webp';
  if (lower.includes('image/gif')) return '.gif';
  if (lower.includes('image/bmp')) return '.bmp';
  if (lower.includes('image/svg')) return '.svg';
  return '';
}

function mimeFromExt(ext: string): string {
  const lower = ext.toLowerCase();
  if (lower === '.png') return 'image/png';
  if (lower === '.jpg' || lower === '.jpeg') return 'image/jpeg';
  if (lower === '.webp') return 'image/webp';
  if (lower === '.gif') return 'image/gif';
  if (lower === '.bmp') return 'image/bmp';
  if (lower === '.svg') return 'image/svg+xml';
  return 'application/octet-stream';
}

function extractSetCookiePairs(headers: Headers): string[] {
  const anyHeaders = headers as Headers & { getSetCookie?: () => string[] };
  const rawList =
    typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : headers.get('set-cookie')
        ? [headers.get('set-cookie')!]
        : [];
  const pairs: string[] = [];
  for (const raw of rawList) {
    const first = String(raw || '').split(';')[0]?.trim();
    if (first && first.includes('=')) {
      pairs.push(first);
    }
  }
  return pairs;
}

function mergeCookieHeader(pairs: string[], extraPairs: string[] = []): string {
  const map = new Map<string, string>();
  for (const raw of [...pairs, ...extraPairs]) {
    for (const part of String(raw || '').split(';')) {
      const pair = part.trim();
      const idx = pair.indexOf('=');
      if (idx <= 0) continue;
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      if (k && v) map.set(k, v);
    }
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function resolveZentaoUrl(rawSrc: string, webBase: string): string | null {
  const src = (rawSrc || '').trim().replace(/&amp;/g, '&');
  if (!src || src.startsWith('data:')) return null;
  if (/^https?:\/\//i.test(src)) return src;
  if (!webBase) return null;
  // 禅道富文本占位符格式：{123.png}
  const braceMatch = src.match(/^\{(\d+)\.([a-zA-Z0-9]+)\}$/);
  if (braceMatch) {
    return `${webBase}/file-read-${braceMatch[1]}.${braceMatch[2]}`;
  }
  try {
    if (src.startsWith('/')) {
      const u = new URL(webBase);
      const basePath = u.pathname.replace(/\/+$/, '');
      if (basePath && !src.startsWith(`${basePath}/`) && src !== basePath) {
        return `${webBase}${src}`;
      }
      return `${u.origin}${src}`;
    }
    return `${webBase}/${src.replace(/^\.?\/+/, '')}`;
  } catch {
    return null;
  }
}

export interface EmbeddedImageRef {
  kind: 'url' | 'data';
  value: string;
  alt?: string;
}

export function extractEmbeddedImages(content: string, webBase = ''): EmbeddedImageRef[] {
  if (!content) return [];
  const rawMatches: Array<EmbeddedImageRef & { pos: number }> = [];
  const pushItem = (pos: number, raw: string, alt?: string) => {
    const trimmed = (raw || '').trim().replace(/&amp;/g, '&');
    if (!trimmed) return;
    if (/^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(trimmed)) {
      rawMatches.push({ pos, kind: 'data', value: trimmed, alt });
      return;
    }
    const resolved = webBase ? resolveZentaoUrl(trimmed, webBase) : /^https?:\/\//i.test(trimmed) ? trimmed : null;
    if (resolved) {
      rawMatches.push({ pos, kind: 'url', value: resolved, alt });
    }
  };

  // 1. HTML <img> 标签（支持双引号、单引号与无引号 src，及 data-src 回退）
  const imgTagRe = /<img\b[^>]*>/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = imgTagRe.exec(content)) !== null) {
    const tag = tagMatch[0];
    const srcMatch =
      tag.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i) ||
      tag.match(/\bdata-src\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    const altMatch = tag.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const srcVal = srcMatch?.[1] || srcMatch?.[2] || srcMatch?.[3] || '';
    const altVal = (altMatch?.[1] || altMatch?.[2] || '').trim() || undefined;
    if (srcVal) pushItem(tagMatch.index, srcVal, altVal);
  }

  // 2. Markdown 图片 ![alt](url)
  const mdImgRe = /!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g;
  let mdMatch: RegExpExecArray | null;
  while ((mdMatch = mdImgRe.exec(content)) !== null) {
    pushItem(mdMatch.index, mdMatch[2], mdMatch[1]?.trim() || undefined);
  }

  // 3. 禅道裸占位符 {123.png}（不在 <img> 内时也能识别）
  if (webBase) {
    const braceRe = /\{(\d+\.(?:png|jpe?g|gif|webp|bmp))\}/gi;
    let bMatch: RegExpExecArray | null;
    while ((bMatch = braceRe.exec(content)) !== null) {
      pushItem(bMatch.index, `{${bMatch[1]}}`);
    }
  }

  rawMatches.sort((a, b) => a.pos - b.pos);
  const items: EmbeddedImageRef[] = [];
  const seen = new Set<string>();
  for (const m of rawMatches) {
    if (seen.has(m.value)) continue;
    seen.add(m.value);
    items.push({ kind: m.kind, value: m.value, alt: m.alt });
  }
  return items;
}

export function buildZentaoMediaUrlCandidates(rawUrl: string, webBase: string, token: string): string[] {
  const out: string[] = [];
  const add = (u?: string) => {
    const clean = (u || '').trim();
    if (clean && !out.includes(clean)) out.push(clean);
  };

  add(rawUrl);

  let parsed: URL | null = null;
  try {
    parsed = new URL(rawUrl);
  } catch {
    parsed = null;
  }

  // 若 webBase 带子路径前缀（如 /zentao），同时尝试带前缀与不带前缀两种路径
  if (parsed && webBase) {
    try {
      const wb = new URL(webBase);
      const basePath = wb.pathname.replace(/\/+$/, '');
      if (parsed.origin === wb.origin && basePath) {
        if (!parsed.pathname.startsWith(`${basePath}/`)) {
          add(`${wb.origin}${basePath}${parsed.pathname}${parsed.search}`);
        } else {
          const stripped = parsed.pathname.slice(basePath.length) || '/';
          add(`${wb.origin}${stripped}${parsed.search}`);
        }
      }
    } catch {
      // ignore
    }
  }

  // 针对禅道 file-read 或 index.php?m=file&f=read 构造 zentaosid 参数与双路由兜底
  const readMatch = rawUrl.match(/file-read-(\d+)(?:\.([a-zA-Z0-9]+))?/i);
  const queryIdMatch = rawUrl.match(/[?&]fileID=(\d+)/i);
  const queryExtMatch = rawUrl.match(/[?&]t=([a-zA-Z0-9]+)/i);
  const fileId = readMatch?.[1] || queryIdMatch?.[1];
  const rawExt = (readMatch?.[2] || queryExtMatch?.[1] || '').toLowerCase();
  const safeExt = isImageExt(rawExt) ? rawExt : '';

  if (token) {
    const sep = rawUrl.includes('?') ? '&' : '?';
    add(`${rawUrl}${sep}zentaosid=${encodeURIComponent(token)}`);
  }

  if (fileId && webBase) {
    const extSuffix = safeExt ? `.${safeExt}` : '';
    const pathInfoUrl = `${webBase}/file-read-${fileId}${extSuffix}`;
    add(pathInfoUrl);
    if (token) {
      add(`${pathInfoUrl}?zentaosid=${encodeURIComponent(token)}`);
    }
    const queryUrl = `${webBase}/index.php?m=file&f=read${safeExt ? `&t=${safeExt}` : ''}&fileID=${fileId}`;
    add(queryUrl);
    if (token) {
      add(`${queryUrl}&zentaosid=${encodeURIComponent(token)}`);
    }
  }

  return out;
}

export function htmlToReadableText(html: string): string {
  if (!html) return '';
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<img[^>]*src=["']([^"']+)["'][^>]*>/gi, (_m, src) => {
      const s = String(src || '').trim();
      return s.startsWith('data:') ? '[内嵌截图]' : `[图片: ${s}]`;
    })
    .replace(/<a[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi, (_m, href, text) => {
      const cleanText = String(text || '').replace(/<[^>]+>/g, '').trim();
      return cleanText && cleanText !== href ? `${cleanText} (${href})` : href;
    })
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function buildFetchSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return external ? AbortSignal.any([timeout, external]) : timeout;
}

function getByPath(obj: any, dotted?: string): any {
  if (!dotted || !dotted.trim()) return obj;
  return dotted
    .trim()
    .split('.')
    .reduce((acc, part) => (acc != null ? acc[part] : undefined), obj);
}

export class SourceManager {
  private zentaoTokens = new Map<string, { token: string; cookies: string[]; sig: string }>();
  private zentaoWebCookies = new Map<
    string,
    { cookieHeader: string; sessionName: string; sessionId: string; sig: string }
  >();
  private usersCache = new Map<string, { fetchedAt: number; users: IssueUserOption[] }>();
  private buildsCache = new Map<string, { fetchedAt: number; builds: IssueBuildOption[] }>();

  async testSource(source: IssueSourceConfig): Promise<{ ok: boolean; message: string; count?: number }> {
    try {
      if (source.kind === 'webhook') {
        return {
          ok: true,
          message: 'Webhook 来源就绪（请在设置中开启本地 Webhook 服务，向对应地址 POST JSON 即可推送）',
        };
      }
      const items = await this.fetchIssues(source);
      return {
        ok: true,
        message: `连接成功，拉取到 ${items.length} 条记录`,
        count: items.length,
      };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }

  async fetchIssues(source: IssueSourceConfig): Promise<IssueItem[]> {
    switch (source.kind) {
      case 'zentao':
        return this.fetchZentaoIssues(source);
      case 'github':
        return this.fetchGitHubIssues(source);
      case 'gitlab':
        return this.fetchGitLabIssues(source);
      case 'custom-rest':
        return this.fetchCustomRestIssues(source);
      case 'webhook':
        return [];
      default:
        throw new Error(`不支持的来源类型：${String(source.kind)}`);
    }
  }

  async fetchIssueDetail(
    source: IssueSourceConfig,
    item: IssueItem,
    signal?: AbortSignal,
  ): Promise<IssueDetail> {
    if (source.kind === 'zentao') {
      return this.fetchZentaoDetail(source, item, signal);
    }
    if (source.kind === 'github') {
      return this.fetchGitHubDetail(source, item, signal);
    }
    if (source.kind === 'gitlab') {
      return this.fetchGitLabDetail(source, item, signal);
    }
    const attachments = await this.collectGenericImageAttachments(
      source,
      item,
      [item.description || ''],
      {},
      undefined,
      signal,
    );
    return {
      ...item,
      descriptionText: item.description ? htmlToReadableText(item.description) : '（暂无详细描述）',
      statusSummary: `状态：${item.status} · 优先级：${item.priority} · 指派：${item.assignee}`,
      attachments,
      activities: [],
    };
  }

  private readCachedImage(
    destDir: string,
    baseName: string,
  ): { localPath: string; isImage: boolean; previewDataUrl?: string } | null {
    for (const ext of KNOWN_IMAGE_EXTS) {
      const candidate = path.join(destDir, `${baseName}${ext}`);
      try {
        if (!fs.existsSync(candidate)) continue;
        const stat = fs.statSync(candidate);
        if (!stat.isFile() || stat.size < 16) continue;
        const buf = fs.readFileSync(candidate);
        const detected = detectImageFormat(buf);
        if (!detected) {
          // 清理此前可能错误落盘的 HTML/损坏文件
          fs.unlinkSync(candidate);
          continue;
        }
        try {
          const now = new Date();
          fs.utimesSync(candidate, now, now);
        } catch {
          // ignore
        }
        const previewDataUrl =
          buf.byteLength <= 8 * 1024 * 1024
            ? `data:${detected.mime};base64,${buf.toString('base64')}`
            : undefined;
        return { localPath: candidate, isImage: true, previewDataUrl };
      } catch {
        // ignore
      }
    }
    return null;
  }

  private saveImageBuffer(
    buf: Buffer,
    destDir: string,
    baseName: string,
    fallbackCt = '',
    fallbackExt = '',
  ): { localPath: string; isImage: boolean; previewDataUrl?: string } | null {
    if (!buf || buf.byteLength < 16 || buf.byteLength > 10 * 1024 * 1024) return null;
    const detected = detectImageFormat(buf);
    if (!detected) return null;
    fs.mkdirSync(destDir, { recursive: true });
    const ext = detected.ext || extFromContentType(fallbackCt) || (isImageExt(fallbackExt) ? fallbackExt : '.png');
    const finalPath = path.join(destDir, `${baseName}${ext}`);
    fs.writeFileSync(finalPath, buf);
    const mime = detected.mime || mimeFromExt(ext);
    const previewDataUrl =
      buf.byteLength <= 8 * 1024 * 1024
        ? `data:${mime};base64,${buf.toString('base64')}`
        : undefined;
    return { localPath: finalPath, isImage: true, previewDataUrl };
  }

  private saveDataUrlImage(
    dataUrl: string,
    destDir: string,
    baseName: string,
  ): { localPath: string; isImage: boolean; previewDataUrl?: string } | null {
    const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match) return null;
    try {
      const buf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
      return this.saveImageBuffer(buf, destDir, baseName, match[1]);
    } catch {
      return null;
    }
  }

  private async collectGenericImageAttachments(
    source: IssueSourceConfig,
    item: IssueItem,
    texts: string[],
    authHeaders: Record<string, string>,
    authOrigin?: string,
    signal?: AbortSignal,
    relativeWebBase = '',
  ): Promise<IssueAttachment[]> {
    const refs: Array<EmbeddedImageRef & { title: string }> = [];
    const seen = new Set<string>();
    let idxCounter = 0;
    for (const txt of texts) {
      for (const ref of extractEmbeddedImages(txt, relativeWebBase)) {
        if (seen.has(ref.value)) continue;
        seen.add(ref.value);
        idxCounter += 1;
        refs.push({ ...ref, title: ref.alt || `截图 ${idxCounter}` });
      }
    }
    if (refs.length === 0) return [];

    const destDir = getIssueMediaDir(source.id, item.externalId);
    return Promise.all(
      refs.slice(0, 8).map(async (ref, idx) => {
        const baseName = `media-${idx + 1}`;
        if (ref.kind === 'data') {
          const saved = this.saveDataUrlImage(ref.value, destDir, baseName);
          if (saved) {
            return {
              title: ref.title,
              localPath: saved.localPath,
              isImage: true,
              previewDataUrl: saved.previewDataUrl,
            };
          }
          return { title: ref.title, isImage: true };
        }
        const cached = this.readCachedImage(destDir, baseName);
        if (cached) {
          return {
            title: ref.title,
            url: ref.value,
            localPath: cached.localPath,
            isImage: true,
            previewDataUrl: cached.previewDataUrl,
          };
        }
        try {
          const reqHeaders: Record<string, string> = { 'User-Agent': 'AgentOne' };
          if (authOrigin && new URL(ref.value).origin === authOrigin) {
            Object.assign(reqHeaders, authHeaders);
          }
          const res = await fetch(ref.value, {
            method: 'GET',
            headers: reqHeaders,
            signal: buildFetchSignal(12_000, signal),
          });
          if (res.ok) {
            const buf = Buffer.from(await res.arrayBuffer());
            const saved = this.saveImageBuffer(buf, destDir, baseName, res.headers.get('content-type') || '');
            if (saved) {
              return {
                title: ref.title,
                url: ref.value,
                localPath: saved.localPath,
                isImage: true,
                previewDataUrl: saved.previewDataUrl,
              };
            }
          }
        } catch {
          // ignore
        }
        return { title: ref.title, url: ref.value, isImage: true };
      }),
    );
  }

  // ==================== 1. 禅道 REST API v1 ====================

  private async zentaoRequest<T>(
    source: IssueSourceConfig,
    endpoint: string,
    options: RequestInit = {},
    token?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    const base = normalizeBase(source.baseUrl || '');
    if (!base) throw new Error('禅道 API 地址未填写');
    const headers: Record<string, string> = {
      ...(options.headers as Record<string, string> | undefined),
    };
    if (token) headers.Token = token;

    const res = await fetch(`${base}${endpoint}`, {
      ...options,
      headers,
      signal: buildFetchSignal(15_000, signal),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const readable = extractReadableErrorText(txt, res.status);
      const err = new Error(`禅道 HTTP ${res.status} (${endpoint})：${readable}`) as Error & {
        status?: number;
        rawBody?: string;
      };
      err.status = res.status;
      err.rawBody = txt;
      throw err;
    }
    const text = await res.text();
    if (!text.trim()) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return { raw: text } as unknown as T;
    }
  }

  private async zentaoLogin(
    source: IssueSourceConfig,
    force = false,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!source.account || !source.password) {
      throw new Error(`来源「${source.name}」未填写禅道账号或密码`);
    }
    const base = normalizeBase(source.baseUrl || '');
    if (!base) throw new Error('禅道 API 地址未填写');
    const sig = `${base}|${source.account}|${source.password}`;
    const cached = this.zentaoTokens.get(source.id);
    if (!force && cached && cached.sig === sig) {
      return cached.token;
    }
    const res = await fetch(`${base}/tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: source.account, password: source.password }),
      signal: buildFetchSignal(15_000, signal),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const err = new Error(`禅道 HTTP ${res.status} /tokens ${txt.slice(0, 140)}`) as Error & {
        status?: number;
      };
      err.status = res.status;
      throw err;
    }
    const cookies = extractSetCookiePairs(res.headers);
    const data = (await res.json()) as { token?: string };
    if (!data.token) throw new Error('禅道登录未返回 Token');
    this.zentaoTokens.set(source.id, { token: data.token, cookies, sig });
    return data.token;
  }

  private async zentaoWebSession(
    source: IssueSourceConfig,
    webBase: string,
    force = false,
    signal?: AbortSignal,
  ): Promise<{ cookieHeader: string; sessionName: string; sessionId: string } | null> {
    if (!webBase || !source.account || !source.password) return null;
    const sig = `${webBase}|${source.account}|${source.password}`;
    const cached = this.zentaoWebCookies.get(source.id);
    if (!force && cached && cached.sig === sig) {
      return {
        cookieHeader: cached.cookieHeader,
        sessionName: cached.sessionName,
        sessionId: cached.sessionId,
      };
    }

    let sessionName = 'zentaosid';
    let sessionId = '';
    let rand = '';
    const collectedCookies: string[] = [];

    for (const sidEndpoint of [
      `${webBase}/api-getSessionID.json`,
      `${webBase}/api-getsessionid.json`,
      `${webBase}/index.php?m=api&f=getSessionID&t=json`,
    ]) {
      try {
        const res = await fetch(sidEndpoint, {
          method: 'GET',
          signal: buildFetchSignal(8_000, signal),
        });
        if (!res.ok) continue;
        collectedCookies.push(...extractSetCookiePairs(res.headers));
        const body = (await res.json()) as Record<string, any>;
        const inner =
          typeof body?.data === 'string'
            ? (JSON.parse(body.data) as Record<string, any>)
            : body?.data || body;
        if (inner?.sessionID) {
          sessionName = String(inner.sessionName || 'zentaosid');
          sessionId = String(inner.sessionID);
          rand = inner.rand !== undefined && inner.rand !== null ? String(inner.rand) : '';
          break;
        }
      } catch {
        // try next endpoint
      }
    }

    if (!sessionId) return null;

    const md5 = (s: string) => crypto.createHash('md5').update(s).digest('hex');
    const hashedPwd = rand ? md5(md5(source.password) + rand) : md5(source.password);
    const passwordCandidates = Array.from(new Set([hashedPwd, source.password]));
    const loginUrls = [
      appendZentaoSessionParam(`${webBase}/user-login.json`, sessionName, sessionId),
      `${webBase}/user-login.json`,
      appendZentaoSessionParam(
        `${webBase}/index.php?m=user&f=login&t=json`,
        sessionName,
        sessionId,
      ),
    ];

    for (const loginUrl of loginUrls) {
      for (const pwd of passwordCandidates) {
        try {
          const form = new URLSearchParams({
            account: source.account,
            password: pwd,
            keepLogin: 'on',
            ...(rand ? { verifyRand: rand } : {}),
          });
          const res = await fetch(loginUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Cookie: mergeCookieHeader(collectedCookies, [`${sessionName}=${sessionId}`]),
              Referer: `${webBase}/`,
            },
            body: form.toString(),
            signal: buildFetchSignal(10_000, signal),
          });
          if (!res.ok) continue;
          const loginCookies = extractSetCookiePairs(res.headers);
          const txt = await res.text();
          let ok = false;
          try {
            const parsed = JSON.parse(txt);
            ok = parsed?.status === 'success' || Boolean(parsed?.user?.account);
          } catch {
            ok = loginCookies.length > 0 && !/user-login/i.test(txt);
          }
          if (ok) {
            const cookieHeader = mergeCookieHeader(
              [...collectedCookies, ...loginCookies],
              [`${sessionName}=${sessionId}`],
            );
            this.zentaoWebCookies.set(source.id, { cookieHeader, sessionName, sessionId, sig });
            return { cookieHeader, sessionName, sessionId };
          }
        } catch {
          // try next
        }
      }
    }
    return null;
  }

  private async zentaoWebLogin(
    source: IssueSourceConfig,
    webBase: string,
    force = false,
    signal?: AbortSignal,
  ): Promise<string> {
    const session = await this.zentaoWebSession(source, webBase, force, signal);
    return session?.cookieHeader || '';
  }

  private async zentaoGet<T>(
    source: IssueSourceConfig,
    endpoint: string,
    signal?: AbortSignal,
  ): Promise<T> {
    let token = await this.zentaoLogin(source, false, signal);
    try {
      return await this.zentaoRequest<T>(source, endpoint, { method: 'GET' }, token, signal);
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 401 || status === 403) {
        token = await this.zentaoLogin(source, true, signal);
        return await this.zentaoRequest<T>(source, endpoint, { method: 'GET' }, token, signal);
      }
      throw err;
    }
  }

  private async zentaoWrite<T>(
    source: IssueSourceConfig,
    method: 'POST' | 'PUT',
    endpoint: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const reqInit: RequestInit = {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    };
    let token = await this.zentaoLogin(source, false, signal);
    try {
      return await this.zentaoRequest<T>(source, endpoint, reqInit, token, signal);
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 401 || status === 403) {
        token = await this.zentaoLogin(source, true, signal);
        return await this.zentaoRequest<T>(source, endpoint, reqInit, token, signal);
      }
      throw err;
    }
  }

  private async tryFetchImage(
    url: string,
    headers: Record<string, string>,
    destDir: string,
    baseName: string,
    hintExt: string,
    signal?: AbortSignal,
  ): Promise<{ localPath: string; isImage: boolean; previewDataUrl?: string } | null> {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers,
        signal: buildFetchSignal(12_000, signal),
      });
      if (!res.ok) return null;
      const ct = res.headers.get('content-type') || '';
      if (ct.toLowerCase().includes('text/html')) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      return this.saveImageBuffer(buf, destDir, baseName, ct, hintExt);
    } catch {
      return null;
    }
  }

  private async downloadZentaoMedia(
    source: IssueSourceConfig,
    url: string,
    webBase: string,
    destDir: string,
    baseName: string,
    hintExt: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<{ localPath: string; isImage: boolean; previewDataUrl?: string } | null> {
    const cached = this.readCachedImage(destDir, baseName);
    if (cached) return cached;

    const tokenEntry = this.zentaoTokens.get(source.id);
    const baseCookie = mergeCookieHeader(
      tokenEntry?.cookies || [],
      token ? [`zentaosid=${token}`] : [],
    );
    const makeHeaders = (activeToken: string, cookieStr: string): Record<string, string> => ({
      ...(activeToken ? { Token: activeToken } : {}),
      ...(cookieStr ? { Cookie: cookieStr } : {}),
      ...(webBase ? { Referer: `${webBase}/` } : {}),
    });

    // 第 1 轮：直接使用 REST Token + Cookie: zentaosid=<token> 及候选路径（兼容 PATH_INFO / 子路径 / query 路由）
    const candidates = buildZentaoMediaUrlCandidates(url, webBase, token);
    for (const candidateUrl of candidates) {
      const saved = await this.tryFetchImage(
        candidateUrl,
        makeHeaders(token, baseCookie),
        destDir,
        baseName,
        hintExt,
        signal,
      );
      if (saved) return saved;
    }

    // 第 2 轮：若 REST Token 会话被禅道 Web 端拒绝，建立禅道 Web Session Cookie 并重试
    const webCookie = await this.zentaoWebLogin(source, webBase, false, signal);
    if (webCookie) {
      const mergedCookie = mergeCookieHeader(baseCookie ? [baseCookie] : [], [webCookie]);
      for (const candidateUrl of candidates) {
        const saved = await this.tryFetchImage(
          candidateUrl,
          makeHeaders(token, mergedCookie),
          destDir,
          baseName,
          hintExt,
          signal,
        );
        if (saved) return saved;
      }
    }

    // 第 3 轮：强制刷新 Token + Web Session 再做最后一次尝试
    const freshToken = await this.zentaoLogin(source, true, signal).catch(() => '');
    const freshWebCookie = await this.zentaoWebLogin(source, webBase, true, signal).catch(() => '');
    if (freshToken || freshWebCookie) {
      const freshEntry = this.zentaoTokens.get(source.id);
      const freshCookie = mergeCookieHeader(
        [...(freshEntry?.cookies || []), ...(freshWebCookie ? [freshWebCookie] : [])],
        freshToken ? [`zentaosid=${freshToken}`] : [],
      );
      const freshCandidates = buildZentaoMediaUrlCandidates(url, webBase, freshToken || token);
      for (const candidateUrl of freshCandidates) {
        const saved = await this.tryFetchImage(
          candidateUrl,
          makeHeaders(freshToken || token, freshCookie),
          destDir,
          baseName,
          hintExt,
          signal,
        );
        if (saved) return saved;
      }
    }

    return null;
  }

  private async fetchZentaoIssues(source: IssueSourceConfig): Promise<IssueItem[]> {
    let products: Array<{ id: number; name: string }>;
    if (source.productId) {
      products = [{ id: source.productId, name: `产品 #${source.productId}` }];
      try {
        const p = await this.zentaoGet<{ name?: string }>(source, `/products/${source.productId}`);
        if (p?.name) products[0].name = p.name;
      } catch {
        // 保留默认产品名
      }
    } else {
      const pRes = await this.zentaoGet<{ products?: Array<{ id: number; name: string }> }>(
        source,
        '/products?limit=200',
      );
      products = (pRes.products || []).map((p) => ({ id: Number(p.id), name: String(p.name) }));
    }

    const webBase =
      normalizeBase(source.webBaseUrl || '') ||
      normalizeBase(source.baseUrl || '').replace(/\/api\.php\/v1$/i, '');

    const result: IssueItem[] = [];
    let failedCount = 0;

    for (const prod of products) {
      try {
        let page = 1;
        while (true) {
          const bj = await this.zentaoGet<{ total?: number; bugs?: Array<Record<string, any>> }>(
            source,
            `/products/${prod.id}/bugs?limit=500&page=${page}`,
          );
          const list = bj.bugs || [];
          for (const b of list) {
            const assignedAcc =
              typeof b.assignedTo === 'string'
                ? b.assignedTo
                : String(b.assignedTo?.account || '');
            if (source.onlyAssignedToMe && assignedAcc !== source.account) continue;
            const bugStatus = String(b.status || 'active');
            if (source.onlyActive && bugStatus.toLowerCase() !== 'active') continue;
            const openedAcc =
              typeof b.openedBy === 'string' ? b.openedBy : String(b.openedBy?.account || '');
            const openedReal =
              typeof b.openedBy === 'object' ? String(b.openedBy?.realname || '') : '';
            const extId = String(b.id);
            result.push({
              key: `${source.id}:${extId}`,
              externalId: extId,
              sourceId: source.id,
              sourceName: source.name,
              sourceKind: 'zentao',
              projectName: prod.name,
              title: String(b.title || ''),
              status: String(b.status || 'active'),
              priority: `P${b.pri || 3}`,
              assignee: String(b.assignedTo?.realname || assignedAcc || '-'),
              assignedToAccount: assignedAcc || undefined,
              openedBy: openedReal || openedAcc || undefined,
              openedByAccount: openedAcc || undefined,
              productId: Number(b.product || prod.id) || prod.id,
              projectId: Number(b.project || 0) || undefined,
              executionId: Number(b.execution || 0) || undefined,
              openedDate: String(b.openedDate || ''),
              moduleTitle: b.moduleTitle ? String(b.moduleTitle) : undefined,
              webUrl: `${webBase}/bug-view-${extId}.html`,
            });
          }
          if (list.length === 0 || page * 500 >= Number(bj.total || 0)) break;
          page += 1;
        }
      } catch (err) {
        failedCount += 1;
        if (source.productId) throw err;
      }
    }

    if (products.length > 0 && failedCount === products.length) {
      throw new Error('禅道所有产品拉取失败');
    }
    return result;
  }

  private async fetchZentaoDetail(
    source: IssueSourceConfig,
    item: IssueItem,
    signal?: AbortSignal,
  ): Promise<IssueDetail> {
    const b = await this.zentaoGet<Record<string, any>>(source, `/bugs/${item.externalId}`, signal);
    const rawFiles = Array.isArray(b.files) ? b.files : Object.values(b.files || {});
    const rawActions = Array.isArray(b.actions) ? b.actions : Object.values(b.actions || {});
    const webBase = getZentaoWebBase(source);

    const activities: IssueActivity[] = rawActions.map((a: any, idx: number) => {
      const historyList = Array.isArray(a?.history) ? a.history : [];
      const changes = historyList.map((h: any) => {
        const field = String(h?.fieldName || h?.field || '字段');
        const oldVal = h?.oldValue ?? h?.old ?? '-';
        const newVal = h?.newValue ?? h?.new ?? '-';
        return `${field}：${oldVal || '(空)'} → ${newVal || '(空)'}`;
      });
      const summary =
        htmlToReadableText(String(a?.desc || '')) ||
        `${a?.actor || '-'} 执行 ${a?.action || '操作'}`;
      const comment = htmlToReadableText(String(a?.comment || ''));
      return {
        id: String(a?.id || idx),
        date: String(a?.date || ''),
        actor: String(a?.actor || '-'),
        action: String(a?.action || ''),
        summary,
        comment: comment || undefined,
        changes: changes.length > 0 ? changes : undefined,
      };
    });

    // 收集正文截图、备注截图、内嵌 Base64 截图与附件图片，并自动带上禅道 Token/Cookie 下载到本地缓存目录
    const mediaCandidates: Array<{
      title: string;
      kind: 'url' | 'data';
      value?: string;
      ext: string;
      isImgHint: boolean;
    }> = [];
    const seenMedia = new Set<string>();

    const stepImgs = extractEmbeddedImages(String(b.steps || ''), webBase);
    stepImgs.forEach((img, idx) => {
      if (seenMedia.has(img.value)) return;
      seenMedia.add(img.value);
      mediaCandidates.push({
        title: img.alt || `复现步骤截图 ${idx + 1}`,
        kind: img.kind,
        value: img.value,
        ext: '',
        isImgHint: true,
      });
    });

    rawActions.forEach((a: any, aIdx: number) => {
      const commentImgs = extractEmbeddedImages(String(a?.comment || ''), webBase);
      commentImgs.forEach((img, cIdx) => {
        if (seenMedia.has(img.value)) return;
        seenMedia.add(img.value);
        mediaCandidates.push({
          title: img.alt || `备注截图 ${aIdx + 1}-${cIdx + 1}`,
          kind: img.kind,
          value: img.value,
          ext: '',
          isImgHint: true,
        });
      });
    });

    const fileOnlyAttachments: IssueAttachment[] = [];
    for (const f of rawFiles as Array<Record<string, any>>) {
      const title = String(f?.title || f?.pathname || '附件');
      const rawExt = String(f?.extension || path.extname(title) || '').replace(/^\./, '');
      const extWithDot = rawExt ? `.${rawExt.toLowerCase()}` : '';
      const candidateUrl =
        resolveZentaoUrl(String(f?.url || f?.webPath || ''), webBase) ||
        (f?.id && webBase ? `${webBase}/file-read-${f.id}${extWithDot}` : null);
      if (candidateUrl && !seenMedia.has(candidateUrl) && isImageExt(extWithDot)) {
        seenMedia.add(candidateUrl);
        mediaCandidates.push({
          title,
          kind: 'url',
          value: candidateUrl,
          ext: extWithDot,
          isImgHint: true,
        });
      } else if (!candidateUrl || !seenMedia.has(candidateUrl)) {
        fileOnlyAttachments.push({ title, url: candidateUrl || undefined, isImage: isImageExt(extWithDot) });
      }
    }

    const destDir = getIssueMediaDir(source.id, item.externalId);
    const token = await this.zentaoLogin(source, false, signal).catch(() => '');
    const downloadedAttachments: IssueAttachment[] = await Promise.all(
      mediaCandidates.slice(0, 12).map(async (c, idx) => {
        const baseName = `media-${idx + 1}`;
        if (c.kind === 'data' && c.value) {
          const saved = this.saveDataUrlImage(c.value, destDir, baseName);
          if (saved) {
            return {
              title: c.title,
              localPath: saved.localPath,
              isImage: true,
              previewDataUrl: saved.previewDataUrl,
            };
          }
          return { title: c.title, isImage: true };
        }
        if (!c.value) {
          return { title: c.title, isImage: c.isImgHint };
        }
        const saved = await this.downloadZentaoMedia(
          source,
          c.value,
          webBase,
          destDir,
          baseName,
          c.ext,
          token,
          signal,
        );
        if (saved) {
          return {
            title: c.title,
            url: c.value,
            localPath: saved.localPath,
            isImage: saved.isImage,
            previewDataUrl: saved.previewDataUrl,
          };
        }
        return { title: c.title, url: c.value, isImage: c.isImgHint };
      }),
    );

    const parts: string[] = [`状态：${String(b.status || item.status)}`];
    if (b.confirmed !== undefined) parts.push(Number(b.confirmed) === 1 ? '已确认' : '未确认');
    if (b.resolution) parts.push(`解决方案：${String(b.resolution)}`);
    if (Number(b.activatedCount) > 0) parts.push(`激活 ${b.activatedCount} 次`);
    const lastEditor = b.lastEditedBy?.realname || b.lastEditedBy?.account;
    if (lastEditor) parts.push(`最近更新：${String(lastEditor)}`);

    const assignedAcc =
      typeof b.assignedTo === 'string'
        ? b.assignedTo
        : String(b.assignedTo?.account || item.assignedToAccount || '');
    const openedAcc =
      typeof b.openedBy === 'string'
        ? b.openedBy
        : String(b.openedBy?.account || item.openedByAccount || '');
    const openedReal =
      typeof b.openedBy === 'object' ? String(b.openedBy?.realname || '') : '';

    return {
      ...item,
      status: String(b.status || item.status),
      assignee: String(b.assignedTo?.realname || assignedAcc || item.assignee),
      assignedToAccount: assignedAcc || undefined,
      openedBy: openedReal || openedAcc || item.openedBy,
      openedByAccount: openedAcc || undefined,
      productId: Number(b.product || item.productId || 0) || item.productId,
      projectId: Number(b.project || item.projectId || 0) || item.projectId,
      executionId: Number(b.execution || item.executionId || 0) || item.executionId,
      moduleTitle: b.moduleTitle ? String(b.moduleTitle) : item.moduleTitle,
      descriptionText: htmlToReadableText(String(b.steps || '')) || '（禅道未填写复现步骤）',
      statusSummary: parts.join(' · '),
      attachments: [...downloadedAttachments, ...fileOnlyAttachments],
      activities,
    };
  }

  private async fetchGitHubDetail(
    source: IssueSourceConfig,
    item: IssueItem,
    signal?: AbortSignal,
  ): Promise<IssueDetail> {
    const repo = (source.githubRepo || '').trim();
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'AgentOne',
    };
    if (source.githubToken?.trim()) {
      headers.Authorization = `Bearer ${source.githubToken.trim()}`;
    }
    let activities: IssueActivity[] = [];
    try {
      const res = await fetch(
        `https://api.github.com/repos/${repo}/issues/${item.externalId}/comments?per_page=50`,
        { headers, signal: buildFetchSignal(10_000, signal) },
      );
      if (res.ok) {
        const comments = (await res.json()) as Array<Record<string, any>>;
        activities = comments.map((c) => ({
          id: String(c.id),
          date: String(c.created_at || ''),
          actor: String(c.user?.login || '-'),
          action: 'comment',
          summary: `${String(c.user?.login || '-')} 添加了备注`,
          comment: String(c.body || ''),
        }));
      }
    } catch {
      // ignore
    }
    const attachments = await this.collectGenericImageAttachments(
      source,
      item,
      [item.description || '', ...activities.map((a) => a.comment || '')],
      source.githubToken?.trim() ? { Authorization: `Bearer ${source.githubToken.trim()}` } : {},
      'https://github.com',
      signal,
    );
    return {
      ...item,
      descriptionText: item.description ? htmlToReadableText(item.description) : '（暂无详细描述）',
      statusSummary: `状态：${item.status} · 优先级：${item.priority} · 指派：${item.assignee}`,
      attachments,
      activities,
    };
  }

  private async fetchGitLabDetail(
    source: IssueSourceConfig,
    item: IssueItem,
    signal?: AbortSignal,
  ): Promise<IssueDetail> {
    const base = normalizeBase(source.gitlabUrl || 'https://gitlab.com');
    const encodedProject = encodeURIComponent((source.gitlabProjectId || '').trim());
    const headers: Record<string, string> = {};
    if (source.gitlabToken?.trim()) {
      headers['PRIVATE-TOKEN'] = source.gitlabToken.trim();
    }
    let activities: IssueActivity[] = [];
    try {
      const res = await fetch(
        `${base}/api/v4/projects/${encodedProject}/issues/${item.externalId}/notes?per_page=50&sort=asc`,
        { headers, signal: buildFetchSignal(10_000, signal) },
      );
      if (res.ok) {
        const notes = (await res.json()) as Array<Record<string, any>>;
        activities = notes.map((n) => ({
          id: String(n.id),
          date: String(n.created_at || ''),
          actor: String(n.author?.name || n.author?.username || '-'),
          action: n.system ? 'system' : 'comment',
          summary: n.system
            ? `${String(n.author?.name || '-')} ${String(n.body || '')}`
            : `${String(n.author?.name || '-')} 添加了备注`,
          comment: n.system ? undefined : String(n.body || ''),
        }));
      }
    } catch {
      // ignore
    }
    let gitlabOrigin: string | undefined;
    try {
      gitlabOrigin = new URL(base).origin;
    } catch {
      gitlabOrigin = undefined;
    }
    const projectPath = (source.gitlabProjectId || '').trim().replace(/^\/+|\/+$/g, '');
    const gitlabProjectBase = projectPath && !/^\d+$/.test(projectPath) ? `${base}/${projectPath}` : base;
    const attachments = await this.collectGenericImageAttachments(
      source,
      item,
      [item.description || '', ...activities.map((a) => a.comment || '')],
      headers,
      gitlabOrigin,
      signal,
      gitlabProjectBase,
    );
    return {
      ...item,
      descriptionText: item.description ? htmlToReadableText(item.description) : '（暂无详细描述）',
      statusSummary: `状态：${item.status} · 优先级：${item.priority} · 指派：${item.assignee}`,
      attachments,
      activities,
    };
  }

  // ==================== 2. GitHub Issues ====================

  private async fetchGitHubIssues(source: IssueSourceConfig): Promise<IssueItem[]> {
    const repo = (source.githubRepo || '').trim();
    if (!repo || !repo.includes('/')) {
      throw new Error('请填写正确的 GitHub 仓库（格式：owner/repo）');
    }
    const qs = new URLSearchParams({ state: 'open', per_page: '100' });
    if (source.githubAssignee?.trim()) qs.set('assignee', source.githubAssignee.trim());
    if (source.githubLabels?.trim()) qs.set('labels', source.githubLabels.trim());

    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'AgentOne',
    };
    if (source.githubToken?.trim()) {
      headers.Authorization = `Bearer ${source.githubToken.trim()}`;
    }

    const res = await fetch(`https://api.github.com/repos/${repo}/issues?${qs.toString()}`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`GitHub HTTP ${res.status}: ${txt.slice(0, 140)}`);
    }
    const raw = (await res.json()) as Array<Record<string, any>>;
    return raw
      .filter((x) => !x.pull_request)
      .map((x) => {
        const extId = String(x.number);
        const labels = Array.isArray(x.labels)
          ? x.labels.map((l: any) => (typeof l === 'string' ? l : String(l?.name || ''))).filter(Boolean)
          : [];
        return {
          key: `${source.id}:${extId}`,
          externalId: extId,
          sourceId: source.id,
          sourceName: source.name,
          sourceKind: 'github',
          projectName: repo,
          title: String(x.title || ''),
          status: String(x.state || 'open'),
          priority: labels.find((l: string) => /p[0-3]|high|urgent|critical/i.test(l)) || 'Normal',
          assignee: String(x.assignee?.login || '-'),
          assignedToAccount: x.assignee?.login ? String(x.assignee.login) : undefined,
          openedBy: x.user?.login ? String(x.user.login) : undefined,
          openedByAccount: x.user?.login ? String(x.user.login) : undefined,
          openedDate: String(x.created_at || ''),
          labels,
          webUrl: String(x.html_url || ''),
          description: String(x.body || ''),
        };
      });
  }

  // ==================== 3. GitLab Issues ====================

  private async fetchGitLabIssues(source: IssueSourceConfig): Promise<IssueItem[]> {
    const base = normalizeBase(source.gitlabUrl || 'https://gitlab.com');
    const projectId = (source.gitlabProjectId || '').trim();
    if (!projectId) throw new Error('请填写 GitLab Project ID 或路径（如 group/repo）');

    const qs = new URLSearchParams({ state: 'opened', per_page: '100' });
    if (source.gitlabAssignee?.trim()) qs.set('assignee_username', source.gitlabAssignee.trim());
    if (source.gitlabLabels?.trim()) qs.set('labels', source.gitlabLabels.trim());

    const headers: Record<string, string> = {};
    if (source.gitlabToken?.trim()) {
      headers['PRIVATE-TOKEN'] = source.gitlabToken.trim();
    }

    const encodedProject = encodeURIComponent(projectId);
    const res = await fetch(`${base}/api/v4/projects/${encodedProject}/issues?${qs.toString()}`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`GitLab HTTP ${res.status}: ${txt.slice(0, 140)}`);
    }
    const raw = (await res.json()) as Array<Record<string, any>>;
    return raw.map((x) => {
      const extId = String(x.iid || x.id);
      const labels = Array.isArray(x.labels) ? x.labels.map(String) : [];
      return {
        key: `${source.id}:${extId}`,
        externalId: extId,
        sourceId: source.id,
        sourceName: source.name,
        sourceKind: 'gitlab',
        projectName: projectId,
        title: String(x.title || ''),
        status: String(x.state || 'opened'),
        priority: String(x.severity || labels.find((l: string) => /p[0-3]|high|urgent/i.test(l)) || 'Normal'),
        assignee: String(x.assignee?.name || x.assignee?.username || '-'),
        assignedToAccount: x.assignee?.username ? String(x.assignee.username) : undefined,
        openedBy: String(x.author?.name || x.author?.username || '') || undefined,
        openedByAccount: x.author?.username ? String(x.author.username) : undefined,
        openedDate: String(x.created_at || ''),
        labels,
        webUrl: String(x.web_url || ''),
        description: String(x.description || ''),
      };
    });
  }

  // ==================== 4. 通用 REST JSON 接口 ====================

  private async fetchCustomRestIssues(source: IssueSourceConfig): Promise<IssueItem[]> {
    const url = (source.restUrl || '').trim();
    if (!url) throw new Error('请填写自定义 REST JSON 接口地址');

    let headers: Record<string, string> = { Accept: 'application/json' };
    if (source.restHeadersJson && source.restHeadersJson.trim()) {
      let parsedHeaders: unknown;
      try {
        parsedHeaders = JSON.parse(source.restHeadersJson);
      } catch {
        throw new Error('自定义请求头不是合法的 JSON 格式');
      }
      if (!parsedHeaders || typeof parsedHeaders !== 'object' || Array.isArray(parsedHeaders)) {
        throw new Error('自定义请求头 JSON 必须为键值对对象');
      }
      headers = { ...headers, ...(parsedHeaders as Record<string, string>) };
    }

    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`REST HTTP ${res.status}: ${txt.slice(0, 140)}`);
    }
    const data = await res.json();
    const list = getByPath(data, source.restItemsPath);
    if (!Array.isArray(list)) {
      throw new Error(`路径「${source.restItemsPath || '(root)'}」解析结果不是数组`);
    }

    const fId = source.restFieldId || 'id';
    const fTitle = source.restFieldTitle || 'title';
    const fStatus = source.restFieldStatus || 'status';
    const fDesc = source.restFieldDescription || 'description';
    const fUrl = source.restFieldUrl || 'url';
    const fAssignee = source.restFieldAssignee || 'assignee';
    const fPriority = source.restFieldPriority || 'priority';

    return list.map((row: any, idx: number) => {
      const extId = String(getByPath(row, fId) ?? idx + 1);
      return {
        key: `${source.id}:${extId}`,
        externalId: extId,
        sourceId: source.id,
        sourceName: source.name,
        sourceKind: 'custom-rest',
        projectName: source.name,
        title: String(getByPath(row, fTitle) || `条目 #${extId}`),
        status: String(getByPath(row, fStatus) || 'open'),
        priority: String(getByPath(row, fPriority) || 'Normal'),
        assignee: String(getByPath(row, fAssignee) || '-'),
        openedDate: String(row.createdAt || row.created_at || row.openedDate || ''),
        webUrl: String(getByPath(row, fUrl) || ''),
        description: String(getByPath(row, fDesc) || ''),
      };
    });
  }

  // ==================== 5. 多平台缺陷流转（指派 / 交测试复测） ====================

  private async fetchZentaoUsers(
    source: IssueSourceConfig,
    force = false,
  ): Promise<IssueUserOption[]> {
    const cacheKey = `${source.id}|${normalizeBase(source.baseUrl || '')}|${source.account || ''}`;
    if (force) {
      this.usersCache.delete(cacheKey);
    }
    const cached = this.usersCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < WORKFLOW_CACHE_TTL_MS) {
      return cached.users;
    }

    const users: IssueUserOption[] = [];
    const seen = new Set<string>();
    const add = (account: string, realname?: string, role?: string) => {
      const acc = (account || '').trim();
      if (!acc || acc === 'closed' || seen.has(acc)) return;
      seen.add(acc);
      users.push({
        value: acc,
        account: acc,
        label: formatZentaoUserLabel(acc, realname),
        ...(role ? { role } : {}),
      });
    };

    try {
      const res = await this.zentaoGet<{ users?: Array<Record<string, any>> } | Array<Record<string, any>>>(
        source,
        '/users?limit=500&page=1',
      );
      const list = Array.isArray(res) ? res : Array.isArray(res?.users) ? res.users : [];
      for (const u of list) {
        if (u?.deleted === '1' || u?.deleted === 1 || u?.deleted === true) continue;
        add(String(u?.account || ''), String(u?.realname || ''), u?.role ? String(u.role) : undefined);
      }
      if (users.length > 0) {
        this.usersCache.set(cacheKey, { fetchedAt: Date.now(), users });
      }
    } catch {
      // 部分账号可能无 /users 权限，交给调用方用 Bug 参与人与手动输入兜底
    }
    return users;
  }

  private async fetchZentaoBuilds(
    source: IssueSourceConfig,
    ids: { executionId?: number; projectId?: number; productId?: number },
  ): Promise<IssueBuildOption[]> {
    const endpoints: string[] = [];
    if (ids.executionId) endpoints.push(`/executions/${ids.executionId}/builds?limit=100`);
    if (ids.projectId) endpoints.push(`/projects/${ids.projectId}/builds?limit=100`);
    if (ids.productId) endpoints.push(`/products/${ids.productId}/builds?limit=100`);

    const cacheKey = `${source.id}|${endpoints.join(',')}`;
    const cached = this.buildsCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < WORKFLOW_CACHE_TTL_MS) {
      return cached.builds;
    }

    const builds: IssueBuildOption[] = [{ value: 'trunk', label: '主干 (trunk)' }];
    const seen = new Set<string>(['trunk']);

    for (const ep of endpoints) {
      try {
        const res = await this.zentaoGet<{ builds?: Array<Record<string, any>> }>(source, ep);
        const list = Array.isArray(res?.builds) ? res.builds : [];
        for (const b of list) {
          const val = String(b?.id ?? '').trim();
          const name = String(b?.name || val).trim();
          if (!val || seen.has(val)) continue;
          seen.add(val);
          builds.push({ value: val, label: name === val ? val : `${name} (#${val})` });
        }
        if (builds.length > 1) break;
      } catch {
        // 尝试下一个备选构建端点
      }
    }

    this.buildsCache.set(cacheKey, { fetchedAt: Date.now(), builds });
    return builds;
  }

  private async fetchGitHubAssignees(
    source: IssueSourceConfig,
    force = false,
  ): Promise<IssueUserOption[]> {
    const repo = (source.githubRepo || '').trim();
    if (!repo || !repo.includes('/')) return [];
    const cacheKey = `gh|${source.id}|${repo}`;
    if (force) {
      this.usersCache.delete(cacheKey);
    }
    const cached = this.usersCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < WORKFLOW_CACHE_TTL_MS) {
      return cached.users;
    }
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'AgentOne',
    };
    if (source.githubToken?.trim()) {
      headers.Authorization = `Bearer ${source.githubToken.trim()}`;
    }
    try {
      const res = await fetch(`https://api.github.com/repos/${repo}/assignees?per_page=100`, {
        headers,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return [];
      const list = (await res.json()) as Array<Record<string, any>>;
      const users: IssueUserOption[] = list
        .filter((u) => u?.login)
        .map((u) => {
          const login = String(u.login);
          return { value: login, account: login, label: `@${login}` };
        });
      if (users.length > 0) {
        this.usersCache.set(cacheKey, { fetchedAt: Date.now(), users });
      }
      return users;
    } catch {
      return [];
    }
  }

  private async fetchGitLabMembers(
    source: IssueSourceConfig,
    force = false,
  ): Promise<IssueUserOption[]> {
    const base = normalizeBase(source.gitlabUrl || 'https://gitlab.com');
    const projectId = (source.gitlabProjectId || '').trim();
    if (!projectId) return [];
    const cacheKey = `gl|${source.id}|${base}|${projectId}`;
    if (force) {
      this.usersCache.delete(cacheKey);
    }
    const cached = this.usersCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < WORKFLOW_CACHE_TTL_MS) {
      return cached.users;
    }
    const headers: Record<string, string> = {};
    if (source.gitlabToken?.trim()) {
      headers['PRIVATE-TOKEN'] = source.gitlabToken.trim();
    }
    try {
      const encoded = encodeURIComponent(projectId);
      const res = await fetch(`${base}/api/v4/projects/${encoded}/members/all?per_page=100`, {
        headers,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return [];
      const list = (await res.json()) as Array<Record<string, any>>;
      const users: IssueUserOption[] = [];
      const seen = new Set<string>();
      for (const m of list) {
        const idNum = Number(m?.id);
        const username = String(m?.username || '').trim();
        const name = String(m?.name || username).trim();
        if (!Number.isFinite(idNum) || idNum <= 0 || seen.has(String(idNum))) continue;
        seen.add(String(idNum));
        users.push({
          value: String(idNum),
          numericId: idNum,
          account: username || String(idNum),
          label: username && name !== username ? `${name} (@${username})` : name,
        });
      }
      if (users.length > 0) {
        this.usersCache.set(cacheKey, { fetchedAt: Date.now(), users });
      }
      return users;
    } catch {
      return [];
    }
  }

  async fetchSourceUsers(
    source: IssueSourceConfig,
    options?: { force?: boolean },
  ): Promise<{ users: IssueUserOption[]; warning?: string }> {
    const force = Boolean(options?.force);
    if (source.kind === 'zentao') {
      if (!source.baseUrl?.trim() || !source.account?.trim() || !source.password) {
        return { users: [], warning: '禅道来源未配置完整接口地址或账号密码，暂无法拉取成员列表' };
      }
      const users = await this.fetchZentaoUsers(source, force);
      return {
        users,
        warning:
          users.length === 0
            ? '未能拉取禅道全员列表（可能受权限或网络限制），可手动输入同事账号'
            : undefined,
      };
    }
    if (source.kind === 'github') {
      if (!source.githubRepo?.trim()) {
        return { users: [], warning: 'GitHub 来源未配置仓库地址（owner/repo）' };
      }
      const users = await this.fetchGitHubAssignees(source, force);
      return {
        users,
        warning:
          users.length === 0
            ? '未能拉取 GitHub 协作成员（私有仓库请先填写 Token），可手动输入用户名'
            : undefined,
      };
    }
    if (source.kind === 'gitlab') {
      if (!source.gitlabProjectId?.trim()) {
        return { users: [], warning: 'GitLab 来源未配置项目路径或项目 ID' };
      }
      const users = await this.fetchGitLabMembers(source, force);
      return {
        users,
        warning:
          users.length === 0
            ? '未能拉取 GitLab 项目成员（请确认已填写具备 read_api 权限的 Token）'
            : undefined,
      };
    }
    return { users: [], warning: '该来源类型不支持自动拉取成员列表，请手动输入账号' };
  }

  async fetchWorkflowMeta(source: IssueSourceConfig, item: IssueItem): Promise<IssueWorkflowMeta> {
    if (source.kind === 'zentao') {
      const webBase = getZentaoWebBase(source);
      let detail: IssueDetail | null = null;
      try {
        detail = await this.fetchZentaoDetail(source, item);
      } catch {
        detail = null;
      }

      const [remoteUsers, builds] = await Promise.all([
        this.fetchZentaoUsers(source),
        this.fetchZentaoBuilds(source, {
          executionId: detail?.executionId ?? item.executionId,
          projectId: detail?.projectId ?? item.projectId,
          productId: detail?.productId ?? item.productId ?? source.productId ?? undefined,
        }),
      ]);

      const users: IssueUserOption[] = [...remoteUsers];
      const seen = new Set(users.map((u) => u.value));
      const ensureUser = (acc?: string, name?: string) => {
        const clean = (acc || '').trim();
        if (!clean || clean === 'closed' || seen.has(clean)) return;
        seen.add(clean);
        users.unshift({
          value: clean,
          account: clean,
          label: formatZentaoUserLabel(clean, name),
        });
      };

      const qaAcc = detail?.openedByAccount || item.openedByAccount;
      const qaName = detail?.openedBy || item.openedBy;
      const curAcc = detail?.assignedToAccount || item.assignedToAccount;
      ensureUser(curAcc, detail?.assignee || item.assignee);
      ensureUser(qaAcc, qaName);

      const qaOption = qaAcc ? users.find((u) => u.value === qaAcc) : undefined;
      return {
        issueKey: item.key,
        sourceId: source.id,
        sourceKind: source.kind,
        sourceName: source.name,
        supportsRemoteAssign: true,
        supportsRemoteResolve: true,
        supportsMailto: true,
        supportsResolution: true,
        supportsBuild: true,
        supportsConsumed: true,
        supportsLabels: false,
        supportsCloseOnResolve: false,
        users,
        builds,
        resolutions: ZENTAO_RESOLUTIONS,
        defaultQaAssignee: qaAcc || undefined,
        defaultQaLabel: qaOption?.label || qaName || qaAcc || undefined,
        currentAssignee: curAcc || undefined,
        fallbackAssignUrl: webBase ? `${webBase}/bug-assignTo-${item.externalId}.html` : item.webUrl,
        fallbackResolveUrl: webBase ? `${webBase}/bug-resolve-${item.externalId}.html` : item.webUrl,
        warning:
          remoteUsers.length === 0
            ? '未能拉取禅道全员列表（可能受权限限制），可直接输入同事账号或使用历史参与人/收藏联系人'
            : undefined,
      };
    }

    if (source.kind === 'github') {
      const users = [...(await this.fetchGitHubAssignees(source))];
      const seen = new Set(users.map((u) => u.value));
      if (item.openedByAccount && !seen.has(item.openedByAccount)) {
        users.unshift({
          value: item.openedByAccount,
          account: item.openedByAccount,
          label: `@${item.openedByAccount}`,
        });
      }
      const hasToken = Boolean(source.githubToken?.trim());
      return {
        issueKey: item.key,
        sourceId: source.id,
        sourceKind: source.kind,
        sourceName: source.name,
        supportsRemoteAssign: hasToken,
        supportsRemoteResolve: hasToken,
        supportsMailto: false,
        supportsResolution: false,
        supportsBuild: false,
        supportsConsumed: false,
        supportsLabels: true,
        supportsCloseOnResolve: true,
        users,
        builds: [],
        resolutions: [],
        defaultQaAssignee: item.openedByAccount,
        defaultQaLabel: item.openedByAccount ? `@${item.openedByAccount}` : undefined,
        currentAssignee: item.assignedToAccount,
        fallbackAssignUrl: item.webUrl,
        fallbackResolveUrl: item.webUrl,
        warning: hasToken ? undefined : '当前 GitHub 来源未配置 Token，仅支持复制备注并打开网页操作',
      };
    }

    if (source.kind === 'gitlab') {
      const users = [...(await this.fetchGitLabMembers(source))];
      const qaMatch = item.openedByAccount
        ? users.find((u) => u.account === item.openedByAccount || u.value === item.openedByAccount)
        : undefined;
      const curMatch = item.assignedToAccount
        ? users.find((u) => u.account === item.assignedToAccount || u.value === item.assignedToAccount)
        : undefined;
      const hasToken = Boolean(source.gitlabToken?.trim());
      return {
        issueKey: item.key,
        sourceId: source.id,
        sourceKind: source.kind,
        sourceName: source.name,
        supportsRemoteAssign: hasToken,
        supportsRemoteResolve: hasToken,
        supportsMailto: false,
        supportsResolution: false,
        supportsBuild: false,
        supportsConsumed: false,
        supportsLabels: true,
        supportsCloseOnResolve: true,
        users,
        builds: [],
        resolutions: [],
        defaultQaAssignee: qaMatch?.value,
        defaultQaLabel: qaMatch?.label || item.openedBy,
        currentAssignee: curMatch?.value,
        fallbackAssignUrl: item.webUrl,
        fallbackResolveUrl: item.webUrl,
        warning: hasToken ? undefined : '当前 GitLab 来源未配置 Token，仅支持复制备注并打开网页操作',
      };
    }

    return {
      issueKey: item.key,
      sourceId: source.id,
      sourceKind: source.kind,
      sourceName: source.name,
      supportsRemoteAssign: false,
      supportsRemoteResolve: false,
      supportsMailto: false,
      supportsResolution: false,
      supportsBuild: false,
      supportsConsumed: false,
      supportsLabels: false,
      supportsCloseOnResolve: false,
      users: [],
      builds: [],
      resolutions: [],
      fallbackAssignUrl: item.webUrl,
      fallbackResolveUrl: item.webUrl,
      warning: '当前来源类型暂不支持远端直接写回，可整理好说明后一键复制并前往原系统提交',
    };
  }

  async handoffIssue(
    source: IssueSourceConfig,
    item: IssueItem,
    req: IssueHandoffRequest,
    options?: { preferWebResolve?: boolean },
  ): Promise<IssueHandoffResult> {
    if (source.kind === 'zentao') {
      return this.handoffZentaoIssue(source, item, req, options);
    }
    if (source.kind === 'github') {
      return this.handoffGitHubIssue(source, item, req);
    }
    if (source.kind === 'gitlab') {
      return this.handoffGitLabIssue(source, item, req);
    }
    return {
      ok: false,
      error: '当前来源类型不支持远端写回，请复制备注后前往原系统操作',
      fallbackUrl: item.webUrl || undefined,
    };
  }

  private async resolveZentaoBugViaWebForm(
    source: IssueSourceConfig,
    item: IssueItem,
    req: IssueHandoffRequest,
    webBase: string,
    fallbackUrl: string | undefined,
    restErrorMsg?: string,
  ): Promise<IssueHandoffResult> {
    const isFallback = Boolean(restErrorMsg);
    const withPrefix = (detail: string) => (restErrorMsg ? `${restErrorMsg}（${detail}）` : detail);
    const resolution = (req.resolution || 'fixed').trim();
    const resolvedBuild = (req.resolvedBuild || 'trunk').trim() || 'trunk';
    const mailto = (req.mailto || []).map((s) => s.trim()).filter(Boolean);
    const routeBases = [
      `${webBase}/bug-resolve-${item.externalId}.html`,
      `${webBase}/index.php?m=bug&f=resolve&bugID=${item.externalId}`,
    ];

    for (const forceLogin of [false, true]) {
      const session = await this.zentaoWebSession(source, webBase, forceLogin);
      if (!session) {
        return {
          ok: false,
          error: withPrefix(
            isFallback
              ? '尝试回退禅道 Web 表单时登录失败，请使用「网页操作」手动提交'
              : '禅道 Web 表单登录失败，请使用「网页操作」手动提交',
          ),
          fallbackUrl,
        };
      }

      let activeUrl = '';
      let pageHtml = '';
      for (const routeBase of routeBases) {
        const candidateUrl = appendZentaoSessionParam(
          routeBase,
          session.sessionName,
          session.sessionId,
        );
        try {
          const getRes = await fetch(candidateUrl, {
            method: 'GET',
            headers: {
              Cookie: session.cookieHeader,
              Referer: `${webBase}/bug-view-${item.externalId}.html`,
            },
            signal: AbortSignal.timeout(15_000),
          });
          if (!getRes.ok) continue;
          activeUrl = candidateUrl;
          pageHtml = await getRes.text();
          break;
        } catch {
          // try next route
        }
      }

      if (!activeUrl) {
        return {
          ok: false,
          error: withPrefix('未能打开禅道 Web 解决表单，请使用「网页操作」手动提交'),
          fallbackUrl,
        };
      }

      const formMeta = extractZentaoResolveFormMeta(pageHtml);
      if (formMeta.isLoginPage) {
        if (!forceLogin) continue;
        return {
          ok: false,
          error: withPrefix('禅道 Web 会话失效，请使用「网页操作」手动提交'),
          fallbackUrl,
        };
      }

      const form = new URLSearchParams();
      form.set('resolution', resolution);
      form.set('resolvedBuild', resolvedBuild);
      if (req.assignedTo?.trim()) form.set('assignedTo', req.assignedTo.trim());
      if (req.resolvedDate?.trim()) form.set('resolvedDate', req.resolvedDate.trim());
      if (resolution === 'duplicate' && req.duplicateBug) {
        form.set('duplicateBug', String(req.duplicateBug));
      }
      if (typeof req.consumed === 'number' && Number.isFinite(req.consumed) && req.consumed >= 0) {
        const durationStr = String(req.consumed);
        if (formMeta.hasFixDuration) form.set('fixDuration', durationStr);
        if (formMeta.hasConsumed) form.set('consumed', durationStr);
        if (!formMeta.hasFixDuration && !formMeta.hasConsumed) {
          if (restErrorMsg && /修复耗时|fixDuration/i.test(restErrorMsg)) {
            form.set('fixDuration', durationStr);
          } else {
            form.set('consumed', durationStr);
          }
        }
      }
      if (req.comment?.trim()) {
        form.set('comment', plainTextToZentaoCommentHtml(req.comment));
      }
      if (formMeta.uid) form.set('uid', formMeta.uid);
      for (const addr of mailto) {
        form.append('mailto[]', addr);
      }

      const submitRes = await fetch(activeUrl, {
        method: 'POST',
        headers: {
          Cookie: session.cookieHeader,
          Referer: activeUrl,
          'X-Requested-With': 'XMLHttpRequest',
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(15_000),
      });
      const txt = await submitRes.text().catch(() => '');
      if (!submitRes.ok) {
        return {
          ok: false,
          error: `禅道 Web 表单提交失败 (HTTP ${submitRes.status})：${extractReadableErrorText(txt, submitRes.status)}`,
          fallbackUrl,
        };
      }

      try {
        const parsed = JSON.parse(txt) as Record<string, any>;
        if (parsed?.result === 'success' || parsed?.status === 'success') {
          return {
            ok: true,
            message: `禅道 Bug #${item.externalId} 已标记解决${req.assignedToLabel || req.assignedTo ? `并指派给 ${req.assignedToLabel || req.assignedTo}` : ''}${
              isFallback ? '（已通过 Web 表单提交兼容定制必填字段）' : '（Web 表单提交）'
            }`,
            ...(isFallback ? { usedWebFormFallback: true } : {}),
          };
        }
        if (parsed?.result === 'fail' || parsed?.status === 'fail' || parsed?.error) {
          return {
            ok: false,
            error: `禅道解决失败：${extractReadableErrorText(txt, submitRes.status)}`,
            fallbackUrl,
          };
        }
      } catch {
        // non-JSON response handled below
      }

      if (extractZentaoResolveFormMeta(txt).isLoginPage && !forceLogin) {
        continue;
      }

      return {
        ok: false,
        error: `禅道 Web 表单返回未预期响应：${extractReadableErrorText(txt, submitRes.status)}`,
        fallbackUrl,
      };
    }

    return {
      ok: false,
      error: restErrorMsg || '禅道 Web 表单提交失败，请使用「网页操作」手动提交',
      fallbackUrl,
    };
  }

  private async handoffZentaoIssue(
    source: IssueSourceConfig,
    item: IssueItem,
    req: IssueHandoffRequest,
    options?: { preferWebResolve?: boolean },
  ): Promise<IssueHandoffResult> {
    const webBase = getZentaoWebBase(source);
    const fallbackUrl =
      req.action === 'resolve'
        ? webBase
          ? `${webBase}/bug-resolve-${item.externalId}.html`
          : item.webUrl
        : webBase
          ? `${webBase}/bug-assignTo-${item.externalId}.html`
          : item.webUrl;

    try {
      if (req.action === 'resolve') {
        if (options?.preferWebResolve && webBase) {
          return await this.resolveZentaoBugViaWebForm(source, item, req, webBase, fallbackUrl);
        }

        const resolution = (req.resolution || 'fixed').trim();
        const payload: Record<string, unknown> = {
          resolution,
          resolvedBuild: (req.resolvedBuild || 'trunk').trim() || 'trunk',
        };
        if (req.assignedTo?.trim()) payload.assignedTo = req.assignedTo.trim();
        if (req.resolvedDate?.trim()) payload.resolvedDate = req.resolvedDate.trim();
        if (typeof req.consumed === 'number' && Number.isFinite(req.consumed) && req.consumed >= 0) {
          payload.consumed = req.consumed;
        }
        if (resolution === 'duplicate' && req.duplicateBug) {
          payload.duplicateBug = req.duplicateBug;
        }
        if (req.comment !== undefined && req.comment.trim()) {
          payload.comment = req.comment.trim();
        }
        const mailto = (req.mailto || []).map((s) => s.trim()).filter(Boolean);
        if (mailto.length > 0) payload.mailto = mailto;

        try {
          await this.zentaoWrite(source, 'POST', `/bugs/${item.externalId}/resolve`, payload);
        } catch (err) {
          const status = (err as { status?: number }).status;
          const errMsg = (err as Error).message || '禅道写回失败';
          // 禅道 REST API v1 会过滤定制扩展字段（如 21.x 表单必填的 fixDuration），自动回退到同源 Web 表单提交
          if (webBase && isZentaoCustomRequiredFieldError(status, errMsg)) {
            return await this.resolveZentaoBugViaWebForm(
              source,
              item,
              req,
              webBase,
              fallbackUrl,
              errMsg,
            );
          }
          throw err;
        }
        return {
          ok: true,
          message: `禅道 Bug #${item.externalId} 已标记解决${req.assignedToLabel || req.assignedTo ? `并指派给 ${req.assignedToLabel || req.assignedTo}` : ''}`,
        };
      }

      // action === 'assign'
      const assignedTo = (req.assignedTo || '').trim();
      if (!assignedTo) {
        return { ok: false, error: '请选择或输入目标指派同事账号', fallbackUrl };
      }
      const payload: Record<string, unknown> = { assignedTo };
      const mailto = (req.mailto || []).map((s) => s.trim()).filter(Boolean);
      if (mailto.length > 0) payload.mailto = mailto;
      if (req.comment?.trim()) payload.comment = req.comment.trim();

      try {
        await this.zentaoWrite(source, 'POST', `/bugs/${item.externalId}/assign`, payload);
      } catch (err) {
        const status = (err as { status?: number }).status;
        // 禅道标准 v1 若无 /bugs/{id}/assign 子路径，自动兼容回退到 PUT /bugs/{id}
        if (status === 404 || status === 405) {
          await this.zentaoWrite(source, 'PUT', `/bugs/${item.externalId}`, payload);
        } else {
          throw err;
        }
      }
      return {
        ok: true,
        message: `禅道 Bug #${item.externalId} 已指派给 ${req.assignedToLabel || assignedTo}`,
      };
    } catch (err) {
      return {
        ok: false,
        error: (err as Error).message || '禅道写回失败',
        fallbackUrl,
      };
    }
  }

  private async handoffGitHubIssue(
    source: IssueSourceConfig,
    item: IssueItem,
    req: IssueHandoffRequest,
  ): Promise<IssueHandoffResult> {
    const repo = (source.githubRepo || '').trim();
    const token = (source.githubToken || '').trim();
    if (!repo || !repo.includes('/')) {
      return { ok: false, error: 'GitHub 仓库配置无效', fallbackUrl: item.webUrl };
    }
    if (!token) {
      return {
        ok: false,
        error: '请先在「缺陷来源」中配置 GitHub Token 才能写回',
        fallbackUrl: item.webUrl,
      };
    }

    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'AgentOne',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    try {
      const patchBody: Record<string, unknown> = {};
      if (req.assignedTo?.trim()) {
        patchBody.assignees = [req.assignedTo.trim()];
      }
      if (req.action === 'resolve') {
        const addLabels = (req.labels || []).map((l) => l.trim()).filter(Boolean);
        if (addLabels.length > 0) {
          patchBody.labels = Array.from(new Set([...(item.labels || []), ...addLabels]));
        }
        if (req.closeIssue) {
          patchBody.state = 'closed';
        }
      }

      if (Object.keys(patchBody).length > 0) {
        const patchRes = await fetch(`https://api.github.com/repos/${repo}/issues/${item.externalId}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify(patchBody),
          signal: AbortSignal.timeout(15_000),
        });
        if (!patchRes.ok) {
          const txt = await patchRes.text().catch(() => '');
          throw new Error(`GitHub 更新失败 (HTTP ${patchRes.status})：${extractReadableErrorText(txt, patchRes.status)}`);
        }
      }

      if (req.comment?.trim()) {
        const commentRes = await fetch(
          `https://api.github.com/repos/${repo}/issues/${item.externalId}/comments`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ body: req.comment.trim() }),
            signal: AbortSignal.timeout(15_000),
          },
        );
        if (!commentRes.ok) {
          const txt = await commentRes.text().catch(() => '');
          throw new Error(`GitHub 评论失败 (HTTP ${commentRes.status})：${extractReadableErrorText(txt, commentRes.status)}`);
        }
      }

      return {
        ok: true,
        message:
          req.action === 'resolve'
            ? `GitHub Issue #${item.externalId} 已更新并通知复测`
            : `GitHub Issue #${item.externalId} 已指派给 ${req.assignedToLabel || req.assignedTo}`,
      };
    } catch (err) {
      return {
        ok: false,
        error: (err as Error).message,
        fallbackUrl: item.webUrl,
      };
    }
  }

  private async handoffGitLabIssue(
    source: IssueSourceConfig,
    item: IssueItem,
    req: IssueHandoffRequest,
  ): Promise<IssueHandoffResult> {
    const base = normalizeBase(source.gitlabUrl || 'https://gitlab.com');
    const projectId = (source.gitlabProjectId || '').trim();
    const token = (source.gitlabToken || '').trim();
    if (!projectId) {
      return { ok: false, error: 'GitLab 项目配置无效', fallbackUrl: item.webUrl };
    }
    if (!token) {
      return {
        ok: false,
        error: '请先在「缺陷来源」中配置 GitLab Token 才能写回',
        fallbackUrl: item.webUrl,
      };
    }

    const encoded = encodeURIComponent(projectId);
    const headers: Record<string, string> = {
      'PRIVATE-TOKEN': token,
      'Content-Type': 'application/json',
    };

    try {
      const putBody: Record<string, unknown> = {};
      if (req.assignedTo?.trim()) {
        let numId = Number(req.assignedTo.trim());
        if (!Number.isFinite(numId) || numId <= 0) {
          const members = await this.fetchGitLabMembers(source);
          const found = members.find(
            (m) => m.account === req.assignedTo!.trim() || m.value === req.assignedTo!.trim(),
          );
          if (found?.numericId) numId = found.numericId;
        }
        if (Number.isFinite(numId) && numId > 0) {
          putBody.assignee_ids = [numId];
        } else if (req.action === 'assign') {
          return {
            ok: false,
            error: `未能解析 GitLab 成员 ID：${req.assignedTo}（请从成员列表中选择）`,
            fallbackUrl: item.webUrl,
          };
        }
      }

      if (req.action === 'resolve') {
        const addLabels = (req.labels || []).map((l) => l.trim()).filter(Boolean);
        if (addLabels.length > 0) putBody.add_labels = addLabels.join(',');
        if (req.closeIssue) putBody.state_event = 'close';
      }

      if (Object.keys(putBody).length > 0) {
        const putRes = await fetch(
          `${base}/api/v4/projects/${encoded}/issues/${item.externalId}`,
          {
            method: 'PUT',
            headers,
            body: JSON.stringify(putBody),
            signal: AbortSignal.timeout(15_000),
          },
        );
        if (!putRes.ok) {
          const txt = await putRes.text().catch(() => '');
          throw new Error(`GitLab 更新失败 (HTTP ${putRes.status})：${extractReadableErrorText(txt, putRes.status)}`);
        }
      }

      if (req.comment?.trim()) {
        const noteRes = await fetch(
          `${base}/api/v4/projects/${encoded}/issues/${item.externalId}/notes`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ body: req.comment.trim() }),
            signal: AbortSignal.timeout(15_000),
          },
        );
        if (!noteRes.ok) {
          const txt = await noteRes.text().catch(() => '');
          throw new Error(`GitLab 评论失败 (HTTP ${noteRes.status})：${extractReadableErrorText(txt, noteRes.status)}`);
        }
      }

      return {
        ok: true,
        message:
          req.action === 'resolve'
            ? `GitLab Issue #${item.externalId} 已更新并通知复测`
            : `GitLab Issue #${item.externalId} 已指派给 ${req.assignedToLabel || req.assignedTo}`,
      };
    } catch (err) {
      return {
        ok: false,
        error: (err as Error).message,
        fallbackUrl: item.webUrl,
      };
    }
  }
}

