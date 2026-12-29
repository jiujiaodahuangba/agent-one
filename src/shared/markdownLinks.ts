export type InlineCodeTarget =
  | { kind: 'url'; url: string }
  | { kind: 'file'; localPath: string }
  | { kind: 'command'; command: string }
  | { kind: 'code' };

const SAFE_EXTERNAL_PROTOCOL_RE = /^(https?|mailto):/i;
const FILE_PROTOCOL_RE = /^file:/i;
const WIN_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const REL_FILE_WITH_LINE_RE = /^[\w\u4e00-\u9fff./\\-]+\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?)?(?:#L?\d+(?:-L?\d+)?)?$/;
const INLINE_URL_RE = /^https?:\/\/[^\s<>()]+$/i;
const INLINE_WIN_PATH_RE = /^[A-Za-z]:[\\/][^\r\n<>|*?"]+$/;
const INLINE_REL_PATH_RE =
  /^(?:\.\.?[\\/])?(?:[\w.\u4e00-\u9fff-]+[\\/])+[\w.\u4e00-\u9fff-]+\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?)?(?:#L?\d+(?:-L?\d+)?)?$/;

const SHELL_CMD_PREFIX_RE =
  /^(?:mvn|mvnw|gradle|gradlew|\.\/gradlew|git|npm|npx|pnpm|yarn|node|tsx|ts-node|python|python3|pip|pytest|java|javac|go|cargo|rustc|dotnet|docker|docker-compose|kubectl|helm|curl|wget|ssh|scp|mysql|psql|redis-cli|gh|t3|codex|claude|agy|codebuddy|bash|sh|pwsh|powershell)\s+\S/i;

export function safeMarkdownUrlTransform(value: string): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (SAFE_EXTERNAL_PROTOCOL_RE.test(raw) || FILE_PROTOCOL_RE.test(raw)) return raw;
  if (WIN_DRIVE_PATH_RE.test(raw)) return raw;
  if (REL_FILE_WITH_LINE_RE.test(raw)) return raw;
  const colon = raw.indexOf(':');
  const slash = raw.search(/[\\/]/);
  const query = raw.indexOf('?');
  const hash = raw.indexOf('#');
  if (
    colon === -1 ||
    (slash !== -1 && colon > slash) ||
    (query !== -1 && colon > query) ||
    (hash !== -1 && colon > hash)
  ) {
    return raw;
  }
  return '';
}

function safeDecodeUri(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}

function stripLineAndHashSuffix(p: string): string {
  let cleaned = p.replace(/#.*$/, '');
  cleaned = cleaned.replace(/(?<!^[A-Za-z]):\d+(?::\d+)?$/, '');
  return cleaned;
}

function joinBaseAndRelative(baseDir: string, relPath: string): string {
  const base = baseDir.trim().replace(/[\\/]+$/, '');
  const rel = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!base) return rel.replace(/\//g, '\\');
  const baseParts = base.replace(/\\/g, '/').split('/');
  const relParts = rel.split('/');
  for (const seg of relParts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (baseParts.length > 1) baseParts.pop();
    } else {
      baseParts.push(seg);
    }
  }
  return baseParts.join('\\');
}

export function resolveLocalFilePath(href: string, baseDir?: string): string | null {
  const raw = (href || '').trim();
  if (!raw) return null;
  if (SAFE_EXTERNAL_PROTOCOL_RE.test(raw) || raw.startsWith('#')) return null;

  if (FILE_PROTOCOL_RE.test(raw)) {
    let cleaned = safeDecodeUri(raw.replace(/^file:\/\//i, ''));
    cleaned = stripLineAndHashSuffix(cleaned);
    if (/^\/+[A-Za-z]:[\\/]/.test(cleaned)) {
      cleaned = cleaned.replace(/^\/+/, '');
    }
    return cleaned ? cleaned.replace(/\//g, '\\') : null;
  }

  if (/^\/?[A-Za-z]:[\\/]/.test(raw)) {
    let cleaned = safeDecodeUri(raw);
    cleaned = stripLineAndHashSuffix(cleaned);
    if (cleaned.startsWith('/')) cleaned = cleaned.slice(1);
    return cleaned ? cleaned.replace(/\//g, '\\') : null;
  }

  if (baseDir && baseDir.trim()) {
    const cleaned = stripLineAndHashSuffix(safeDecodeUri(raw));
    if (cleaned && !/^[A-Za-z][A-Za-z0-9+.-]+:/.test(cleaned)) {
      return joinBaseAndRelative(baseDir, cleaned);
    }
  }

  return null;
}

export function detectInlineCodeTarget(text: string, baseDir?: string): InlineCodeTarget {
  const trimmed = (text || '').trim();
  if (!trimmed || trimmed.includes('\n')) return { kind: 'code' };

  if (INLINE_URL_RE.test(trimmed)) return { kind: 'url', url: trimmed };

  if (FILE_PROTOCOL_RE.test(trimmed) || INLINE_WIN_PATH_RE.test(trimmed)) {
    const resolved = resolveLocalFilePath(trimmed, baseDir);
    if (resolved) return { kind: 'file', localPath: resolved };
  }

  if (baseDir && INLINE_REL_PATH_RE.test(trimmed)) {
    const resolved = resolveLocalFilePath(trimmed, baseDir);
    if (resolved) return { kind: 'file', localPath: resolved };
  }

  if (SHELL_CMD_PREFIX_RE.test(trimmed)) return { kind: 'command', command: trimmed };

  return { kind: 'code' };
}
