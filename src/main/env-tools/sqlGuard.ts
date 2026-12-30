/**
 * 5-layer deterministic Read-Only SQL & Redis Query Guard (zero Electron dependencies).
 *
 * Defenses:
 * 1. Lexical comment & string-literal stripping to defeat obfuscation and comment-hidden writes.
 * 2. Strict single-statement enforcement (rejects `; <more tokens>` multi-statement injection).
 * 3. First-keyword whitelist: SELECT | WITH | SHOW | DESCRIBE | DESC | EXPLAIN.
 * 4. Full-body forbidden keyword/clause blacklist (even inside CTEs / subqueries).
 * 5. Mandatory row limit clamp (1..200) and execution timeout guard.
 */

export interface SqlGuardResult {
  ok: boolean;
  normalizedQuery: string;
  statementKind?: string;
  reason?: string;
}

const ALLOWED_SQL_HEADS = new Set(['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN']);

const FORBIDDEN_SQL_TOKENS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'UPSERT',
  'MERGE',
  'DROP',
  'ALTER',
  'TRUNCATE',
  'CREATE',
  'RENAME',
  'GRANT',
  'REVOKE',
  'CALL',
  'EXEC',
  'EXECUTE',
  'PREPARE',
  'DEALLOCATE',
  'DO',
  'SET',
  'USE',
  'LOCK',
  'UNLOCK',
  'HANDLER',
  'LOAD',
  'COPY',
  'VACUUM',
  'ANALYZE',
  'CLUSTER',
  'REINDEX',
  'PURGE',
  'RESET',
  'SHUTDOWN',
  'KILL',
  'INSTALL',
  'UNINSTALL',
  'ATTACH',
  'DETACH',
  'PRAGMA',
]);

const FORBIDDEN_SQL_PHRASES: Array<{ re: RegExp; label: string }> = [
  { re: /\bINTO\s+OUTFILE\b/i, label: 'INTO OUTFILE' },
  { re: /\bINTO\s+DUMPFILE\b/i, label: 'INTO DUMPFILE' },
  { re: /\bINTO\s+TABLE\b/i, label: 'INTO TABLE' },
  { re: /\bLOAD_FILE\s*\(/i, label: 'LOAD_FILE()' },
  { re: /\bFOR\s+UPDATE\b/i, label: 'FOR UPDATE' },
  { re: /\bFOR\s+SHARE\b/i, label: 'FOR SHARE' },
  { re: /\bLOCK\s+IN\s+SHARE\s+MODE\b/i, label: 'LOCK IN SHARE MODE' },
  { re: /\bSLEEP\s*\(/i, label: 'SLEEP()' },
  { re: /\bPG_SLEEP\s*\(/i, label: 'PG_SLEEP()' },
  { re: /\bBENCHMARK\s*\(/i, label: 'BENCHMARK()' },
  { re: /\bPG_TERMINATE_BACKEND\s*\(/i, label: 'PG_TERMINATE_BACKEND()' },
  { re: /\bPG_CANCEL_BACKEND\s*\(/i, label: 'PG_CANCEL_BACKEND()' },
  { re: /\bXP_CMDSHELL\b/i, label: 'XP_CMDSHELL' },
];

const ALLOWED_REDIS_COMMANDS = new Set([
  'GET',
  'MGET',
  'STRLEN',
  'HGET',
  'HMGET',
  'HGETALL',
  'HKEYS',
  'HLEN',
  'HEXISTS',
  'LLEN',
  'LRANGE',
  'LINDEX',
  'SCARD',
  'SMEMBERS',
  'SISMEMBER',
  'ZCARD',
  'ZRANGE',
  'ZREVRANGE',
  'ZSCORE',
  'TTL',
  'PTTL',
  'TYPE',
  'EXISTS',
  'SCAN',
  'HSCAN',
  'SSCAN',
  'ZSCAN',
  'DBSIZE',
  'PING',
]);

/**
 * Strips SQL comments (`-- ...`, `# ...`, `/* ... *\/`) and replaces quoted string/identifier
 * contents with benign placeholders so keyword scanning cannot be fooled by quotes or comments.
 * Note: MySQL executable comments `/*!50000 ... *\/` are unwrapped rather than stripped so hidden
 * write payloads inside versioned comments are still caught!
 */
export function stripSqlCommentsAndLiterals(rawSql: string): string {
  const src = rawSql || '';
  let out = '';
  let i = 0;

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1] || '';

    // Block comment /* ... */ (unwrap MySQL executable comments /*! ... */)
    if (ch === '/' && next === '*') {
      const isExecutable = src[i + 2] === '!';
      if (isExecutable) {
        // Keep interior tokens visible to the guard by stripping /*!12345 prefix and closing */
        i += 3;
        while (i < src.length && /[0-9]/.test(src[i])) i += 1;
        out += ' ';
        continue;
      }
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i = Math.min(src.length, i + 2);
      out += ' ';
      continue;
    }

    // Closing */ left from an unwrapped /*! ... */ comment
    if (ch === '*' && next === '/') {
      i += 2;
      out += ' ';
      continue;
    }

    // Line comment -- ... or # ...
    if ((ch === '-' && next === '-') || ch === '#') {
      while (i < src.length && src[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }

    // Single-quoted string literal '...'
    if (ch === "'") {
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\' && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (src[i] === "'" && src[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (src[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += " '' ";
      continue;
    }

    // Dollar-quoted PostgreSQL string $$...$$ or $tag$...$tag$
    if (ch === '$') {
      const tagMatch = src.slice(i).match(/^\$[a-zA-Z0-9_]*\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = src.indexOf(tag, i + tag.length);
        if (endIdx >= 0) {
          i = endIdx + tag.length;
          out += " '' ";
          continue;
        }
      }
    }

    // Backtick / double-quoted identifiers: keep as safe placeholder identifier
    if (ch === '`' || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < src.length) {
        if (src[i] === quote && src[i + 1] === quote) {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += ' _ident_ ';
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

export function validateReadOnlySql(rawSql: string): SqlGuardResult {
  const trimmed = (rawSql || '').trim();
  if (!trimmed) {
    return { ok: false, normalizedQuery: '', reason: 'SQL 查询语句不能为空' };
  }
  if (trimmed.length > 20_000) {
    return { ok: false, normalizedQuery: '', reason: 'SQL 语句过长（上限 20,000 字符）' };
  }

  const stripped = stripSqlCommentsAndLiterals(trimmed);
  const parts = stripped
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length === 0) {
    return { ok: false, normalizedQuery: '', reason: '未检测到有效 SQL 语句' };
  }
  if (parts.length > 1) {
    return {
      ok: false,
      normalizedQuery: '',
      reason: '只读安全守卫禁止一次执行多条 SQL 语句（检测到分号分隔的额外语句）',
    };
  }

  const body = parts[0];
  const headMatch = body.match(/^[\s(]*([a-zA-Z_]+)/);
  const head = (headMatch?.[1] || '').toUpperCase();
  if (!ALLOWED_SQL_HEADS.has(head)) {
    return {
      ok: false,
      normalizedQuery: '',
      reason: `只读数据库守卫拒绝语句类型「${head || 'UNKNOWN'}」；仅允许 SELECT / WITH / SHOW / DESCRIBE / EXPLAIN`,
    };
  }

  for (const { re, label } of FORBIDDEN_SQL_PHRASES) {
    if (re.test(body)) {
      return {
        ok: false,
        normalizedQuery: '',
        reason: `只读数据库守卫拒绝包含高危子句或函数「${label}」的查询`,
      };
    }
  }

  const tokens = body.toUpperCase().match(/\b[A-Z_][A-Z0-9_]*\b/g) || [];
  for (const tok of tokens) {
    if (FORBIDDEN_SQL_TOKENS.has(tok)) {
      return {
        ok: false,
        normalizedQuery: '',
        reason: `只读数据库守卫拒绝包含写/管理关键字「${tok}」的 SQL 语句`,
      };
    }
  }

  // Strip trailing semicolons cleanly
  const normalizedQuery = trimmed.replace(/;+\s*$/, '').trim();
  return {
    ok: true,
    normalizedQuery,
    statementKind: head,
  };
}

export function validateReadOnlyRedisCommand(rawCommand: string): {
  ok: boolean;
  tokens: string[];
  reason?: string;
} {
  const clean = (rawCommand || '').trim();
  if (!clean) {
    return { ok: false, tokens: [], reason: 'Redis 查询命令不能为空' };
  }
  if (/[\r\n;]/.test(clean)) {
    return { ok: false, tokens: [], reason: '禁止在单次 Redis 查询中包含多行或分号命令' };
  }
  const tokens: string[] = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  const cmd = (tokens[0] || '').toUpperCase();
  if (!ALLOWED_REDIS_COMMANDS.has(cmd)) {
    return {
      ok: false,
      tokens: [],
      reason: `只读 Redis 守卫拒绝命令「${cmd || 'EMPTY'}」（仅允许 GET/MGET/HGETALL/LRANGE/SMEMBERS/ZRANGE/TTL/TYPE/SCAN 等只读命令，禁止 KEYS * 及任何写命令）`,
    };
  }
  return { ok: true, tokens };
}

export function clampRowLimit(limit?: number, defaultLimit = 50, maxLimit = 200): number {
  const n = Number(limit);
  if (!Number.isFinite(n) || n <= 0) return defaultLimit;
  return Math.max(1, Math.min(Math.floor(n), maxLimit));
}
