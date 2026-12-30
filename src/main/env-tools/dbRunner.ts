import fs from 'node:fs';
import mysql from 'mysql2/promise';
import { Client as PgClient } from 'pg';
import type {
  DatabaseConnectionConfig,
  DbQueryResult,
  ServerConnectionConfig,
} from '../../shared/types';
import { SshSession } from '../release-engine/sshService';
import { runLocalCommand } from '../release-engine/utils';
import {
  clampRowLimit,
  validateReadOnlyRedisCommand,
  validateReadOnlySql,
} from './sqlGuard';

const DEFAULT_QUERY_TIMEOUT_MS = 5_000;
const MAX_CELL_CHARS = 1_000;

function sanitizeCellValue(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  if (Buffer.isBuffer(val)) {
    return val.length <= 64 ? `0x${val.toString('hex')}` : `<Buffer ${val.length} bytes>`;
  }
  if (typeof val === 'bigint') return val.toString();
  if (typeof val === 'string') {
    return val.length > MAX_CELL_CHARS ? `${val.slice(0, MAX_CELL_CHARS)}...(truncated)` : val;
  }
  if (typeof val === 'object') {
    try {
      const text = JSON.stringify(val);
      return text.length > MAX_CELL_CHARS ? `${text.slice(0, MAX_CELL_CHARS)}...(truncated)` : val;
    } catch {
      return String(val);
    }
  }
  return val;
}

function sanitizeRows(
  rawRows: unknown[],
  maxRows: number,
): { columns: string[]; rows: Array<Record<string, unknown>>; truncated: boolean } {
  const truncated = rawRows.length > maxRows;
  const sliced = rawRows.slice(0, maxRows);
  const colSet = new Set<string>();
  const rows: Array<Record<string, unknown>> = sliced.map((r) => {
    if (!r || typeof r !== 'object') {
      colSet.add('value');
      return { value: sanitizeCellValue(r) };
    }
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r as Record<string, unknown>)) {
      colSet.add(k);
      obj[k] = sanitizeCellValue(v);
    }
    return obj;
  });
  return { columns: Array.from(colSet), rows, truncated };
}

function parseConnUrlParams(db: DatabaseConnectionConfig): {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
} {
  let host = (db.host || '').trim();
  let port = Number(db.port) || 0;
  let database = (db.database || '').trim();
  let username = (db.username || '').trim();
  let password = db.password || '';

  if (db.connectionUrl?.trim()) {
    try {
      const cleanUrl = db.connectionUrl.trim().replace(/^jdbc:/i, '');
      const u = new URL(cleanUrl);
      if (!host && u.hostname) host = u.hostname;
      if (!port && u.port) port = Number(u.port) || 0;
      if (!database && u.pathname && u.pathname !== '/') {
        database = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
      }
      if (!username && u.username) username = decodeURIComponent(u.username);
      if (!password && u.password) password = decodeURIComponent(u.password);
    } catch {
      // ignore malformed URL; rely on explicit fields
    }
  }

  if (!port) {
    port = db.kind === 'postgresql' ? 5432 : db.kind === 'redis' ? 6379 : 3306;
  }
  return {
    host: host || '127.0.0.1',
    port,
    database,
    username,
    password,
  };
}

function validateIdentifier(ident: string): string {
  const clean = (ident || '').trim();
  if (!/^[a-zA-Z0-9_.$`-]+$/.test(clean) || clean.length > 128) {
    throw new Error(`非法表名/标识符: ${ident}`);
  }
  return clean.replace(/`/g, '');
}

async function runMysqlQuery(
  db: DatabaseConnectionConfig,
  sql: string,
  maxRows: number,
  sshServer?: ServerConnectionConfig,
): Promise<{ columns: string[]; rows: Array<Record<string, unknown>>; truncated: boolean }> {
  const p = parseConnUrlParams(db);
  let ssh: SshSession | null = null;
  let conn: mysql.Connection | null = null;
  try {
    const connOpts: mysql.ConnectionOptions = {
      user: p.username || undefined,
      password: p.password || undefined,
      database: p.database || undefined,
      connectTimeout: 8_000,
      multipleStatements: false,
      rowsAsArray: false,
    };
    if (sshServer) {
      ssh = new SshSession(sshServer);
      await ssh.connect();
      const stream = await ssh.forwardOut(p.host, p.port);
      connOpts.stream = stream as unknown as NodeJS.ReadWriteStream;
    } else {
      connOpts.host = p.host;
      connOpts.port = p.port;
    }

    conn = await mysql.createConnection(connOpts);
    await conn.query('SET SESSION TRANSACTION READ ONLY').catch(() => undefined);
    await conn.query(`SET SESSION MAX_EXECUTION_TIME=${DEFAULT_QUERY_TIMEOUT_MS}`).catch(() => undefined);

    const [result] = await conn.query({
      sql,
      timeout: DEFAULT_QUERY_TIMEOUT_MS,
    });
    const arr = Array.isArray(result) ? result : [];
    return sanitizeRows(arr, maxRows);
  } finally {
    if (conn) await conn.end().catch(() => undefined);
    if (ssh) ssh.close();
  }
}

async function runPostgresQuery(
  db: DatabaseConnectionConfig,
  sql: string,
  maxRows: number,
  sshServer?: ServerConnectionConfig,
): Promise<{ columns: string[]; rows: Array<Record<string, unknown>>; truncated: boolean }> {
  const p = parseConnUrlParams(db);
  let ssh: SshSession | null = null;
  let client: PgClient | null = null;
  try {
    const cfg: any = {
      user: p.username || undefined,
      password: p.password || undefined,
      database: p.database || undefined,
      connectionTimeoutMillis: 8_000,
      statement_timeout: DEFAULT_QUERY_TIMEOUT_MS,
      query_timeout: DEFAULT_QUERY_TIMEOUT_MS,
    };
    if (sshServer) {
      ssh = new SshSession(sshServer);
      await ssh.connect();
      const stream = await ssh.forwardOut(p.host, p.port);
      cfg.stream = stream;
    } else {
      cfg.host = p.host;
      cfg.port = p.port;
    }

    client = new PgClient(cfg);
    await client.connect();
    await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY').catch(() => undefined);
    const res = await client.query(sql);
    return sanitizeRows(res.rows || [], maxRows);
  } finally {
    if (client) await client.end().catch(() => undefined);
    if (ssh) ssh.close();
  }
}

async function runSqliteQuery(
  db: DatabaseConnectionConfig,
  sql: string,
  maxRows: number,
): Promise<{ columns: string[]; rows: Array<Record<string, unknown>>; truncated: boolean }> {
  const filePath = (db.database || db.connectionUrl || db.host || '').trim().replace(/^sqlite:\/\//i, '');
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`SQLite 数据库文件不存在: ${filePath || '(未配置)'}`);
  }
  const res = await runLocalCommand({
    command: 'sqlite3',
    args: ['-readonly', '-json', filePath, sql],
    cwd: process.cwd(),
  });
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || 'sqlite3 查询失败');
  }
  const text = res.stdout.trim();
  const parsed = text ? JSON.parse(text) : [];
  return sanitizeRows(Array.isArray(parsed) ? parsed : [], maxRows);
}

async function runRedisQuery(
  db: DatabaseConnectionConfig,
  commandText: string,
  sshServer?: ServerConnectionConfig,
): Promise<{ columns: string[]; rows: Array<Record<string, unknown>>; truncated: boolean }> {
  const guard = validateReadOnlyRedisCommand(commandText);
  if (!guard.ok) throw new Error(guard.reason || '只读 Redis 守卫拒绝该命令');

  const p = parseConnUrlParams(db);
  if (sshServer) {
    const ssh = new SshSession(sshServer);
    try {
      await ssh.connect();
      const quotedArgs = guard.tokens.map((t) => `'${t.replace(/'/g, `'\\''`)}'`).join(' ');
      const authFlag = p.password ? ` -a '${p.password.replace(/'/g, `'\\''`)}' --no-auth-warning` : '';
      const dbFlag = p.database ? ` -n '${p.database.replace(/'/g, `'\\''`)}'` : '';
      const cmd = `redis-cli -h '${p.host}' -p ${p.port}${authFlag}${dbFlag} ${quotedArgs}`;
      const r = await ssh.exec({ command: cmd });
      if (r.code !== 0) throw new Error(r.stderr.trim() || r.stdout.trim() || 'redis-cli 执行失败');
      return {
        columns: ['result'],
        rows: [{ result: sanitizeCellValue(r.stdout.trim()) }],
        truncated: false,
      };
    } finally {
      ssh.close();
    }
  }

  const args = ['-h', p.host, '-p', String(p.port)];
  if (p.password) args.push('-a', p.password, '--no-auth-warning');
  if (p.database) args.push('-n', p.database);
  args.push(...guard.tokens);
  const res = await runLocalCommand({ command: 'redis-cli', args, cwd: process.cwd() });
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || 'redis-cli 执行失败');
  }
  return {
    columns: ['result'],
    rows: [{ result: sanitizeCellValue(res.stdout.trim()) }],
    truncated: false,
  };
}

export async function executeReadOnlyDbQuery(params: {
  db: DatabaseConnectionConfig;
  query: string;
  limit?: number;
  sshServer?: ServerConnectionConfig;
}): Promise<DbQueryResult> {
  const start = Date.now();
  const maxRows = clampRowLimit(params.limit, 50, 200);
  const dbName = params.db.name || params.db.database || params.db.kind;

  try {
    if (params.db.kind === 'redis') {
      const out = await runRedisQuery(params.db, params.query, params.sshServer);
      return {
        ok: true,
        dbId: params.db.id,
        dbName,
        kind: params.db.kind,
        columns: out.columns,
        rows: out.rows,
        rowCount: out.rows.length,
        truncated: out.truncated,
        durationMs: Date.now() - start,
      };
    }

    const guard = validateReadOnlySql(params.query);
    if (!guard.ok) {
      return {
        ok: false,
        dbId: params.db.id,
        dbName,
        kind: params.db.kind,
        columns: [],
        rows: [],
        rowCount: 0,
        truncated: false,
        durationMs: Date.now() - start,
        error: guard.reason || '只读 SQL 校验未通过',
      };
    }

    let out: { columns: string[]; rows: Array<Record<string, unknown>>; truncated: boolean };
    if (params.db.kind === 'mysql') {
      out = await runMysqlQuery(params.db, guard.normalizedQuery, maxRows, params.sshServer);
    } else if (params.db.kind === 'postgresql') {
      out = await runPostgresQuery(params.db, guard.normalizedQuery, maxRows, params.sshServer);
    } else if (params.db.kind === 'sqlite') {
      out = await runSqliteQuery(params.db, guard.normalizedQuery, maxRows);
    } else {
      throw new Error(`暂不支持直接直连该数据库类型「${params.db.kind}」，当前内置只读驱动支持 mysql / postgresql / sqlite / redis`);
    }

    return {
      ok: true,
      dbId: params.db.id,
      dbName,
      kind: params.db.kind,
      columns: out.columns,
      rows: out.rows,
      rowCount: out.rows.length,
      truncated: out.truncated,
      durationMs: Date.now() - start,
    };
  } catch (err) {
    return {
      ok: false,
      dbId: params.db.id,
      dbName,
      kind: params.db.kind,
      columns: [],
      rows: [],
      rowCount: 0,
      truncated: false,
      durationMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function inspectDatabaseSchema(params: {
  db: DatabaseConnectionConfig;
  table?: string;
  keyword?: string;
  sshServer?: ServerConnectionConfig;
}): Promise<DbQueryResult> {
  const table = (params.table || '').trim();
  const keyword = (params.keyword || '').trim().replace(/'/g, '');
  const parsed = parseConnUrlParams(params.db);

  if (params.db.kind === 'mysql') {
    if (table) {
      const safeTable = validateIdentifier(table);
      return executeReadOnlyDbQuery({
        db: params.db,
        query: `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, COLUMN_COMMENT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${safeTable}' ORDER BY ORDINAL_POSITION`,
        limit: 200,
        sshServer: params.sshServer,
      });
    }
    const likeClause = keyword ? ` AND (TABLE_NAME LIKE '%${keyword}%' OR TABLE_COMMENT LIKE '%${keyword}%')` : '';
    return executeReadOnlyDbQuery({
      db: params.db,
      query: `SELECT TABLE_NAME, TABLE_ROWS, TABLE_COMMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()${likeClause} ORDER BY TABLE_NAME LIMIT 120`,
      limit: 120,
      sshServer: params.sshServer,
    });
  }

  if (params.db.kind === 'postgresql') {
    if (table) {
      const safeTable = validateIdentifier(table);
      return executeReadOnlyDbQuery({
        db: params.db,
        query: `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema NOT IN ('pg_catalog','information_schema') AND table_name = '${safeTable}' ORDER BY ordinal_position`,
        limit: 200,
        sshServer: params.sshServer,
      });
    }
    const likeClause = keyword ? ` AND table_name ILIKE '%${keyword}%'` : '';
    return executeReadOnlyDbQuery({
      db: params.db,
      query: `SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema')${likeClause} ORDER BY table_schema, table_name LIMIT 120`,
      limit: 120,
      sshServer: params.sshServer,
    });
  }

  if (params.db.kind === 'sqlite') {
    if (table) {
      const safeTable = validateIdentifier(table);
      return executeReadOnlyDbQuery({
        db: params.db,
        query: `SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${safeTable}')`,
        limit: 200,
      });
    }
    const likeClause = keyword ? ` AND name LIKE '%${keyword}%'` : '';
    return executeReadOnlyDbQuery({
      db: params.db,
      query: `SELECT name, type FROM sqlite_master WHERE type IN ('table','view')${likeClause} ORDER BY name LIMIT 120`,
      limit: 120,
    });
  }

  return {
    ok: false,
    dbId: params.db.id,
    dbName: params.db.name || parsed.database || params.db.kind,
    kind: params.db.kind,
    columns: [],
    rows: [],
    rowCount: 0,
    truncated: false,
    durationMs: 0,
    error: `数据库类型「${params.db.kind}」暂不支持自动 Schema 探查`,
  };
}
