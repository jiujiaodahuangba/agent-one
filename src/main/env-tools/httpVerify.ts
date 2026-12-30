import type {
  AppConfig,
  HttpVerifyResult,
  ProjectEnvProfile,
  ServiceAsset,
} from '../../shared/types';
import { extractErrorHighlightFromLogs } from '../memoryExtractor';

const MAX_RESPONSE_PREVIEW_CHARS = 16_000;
const BLOCKED_METADATA_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal']);

function extractAllowedHosts(config: AppConfig, envProfiles: ProjectEnvProfile[]): Set<string> {
  const hosts = new Set<string>(['127.0.0.1', 'localhost', '::1']);
  const addFromUrl = (raw?: string) => {
    const clean = (raw || '').trim();
    if (!clean) return;
    try {
      const u = new URL(clean);
      if (u.hostname) hosts.add(u.hostname.toLowerCase());
    } catch {
      // ignore invalid URL
    }
  };
  for (const p of envProfiles) {
    for (const s of p.services || []) addFromUrl(s.url);
  }
  for (const p of config.environments || []) {
    for (const s of p.services || []) addFromUrl(s.url);
  }
  for (const srv of config.servers || []) {
    if (srv.host?.trim()) hosts.add(srv.host.trim().toLowerCase());
  }
  for (const svc of config.services || []) {
    addFromUrl(svc.deploy?.sshStaticWeb?.healthCheckUrl);
    addFromUrl(svc.deploy?.nodeRuntime?.healthCheckUrl);
  }
  return hosts;
}

export function interpolateSecretHeaders(
  headers: Record<string, string> | undefined,
  envProfiles: ProjectEnvProfile[],
): Record<string, string> {
  if (!headers) return {};
  const varMap = new Map<string, string>();
  for (const p of envProfiles) {
    for (const ev of p.envVars || []) {
      if (ev.key?.trim()) varMap.set(ev.key.trim(), ev.value ?? '');
    }
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = String(v ?? '').replace(/\{\{\s*ENV\.([A-Za-z0-9_.-]+)\s*\}\}/g, (_m, key) => {
      return varMap.get(key) ?? '';
    });
  }
  return out;
}

export function isUrlAllowedForVerify(
  rawUrl: string,
  config: AppConfig,
  envProfiles: ProjectEnvProfile[],
): { ok: boolean; url?: URL; reason?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: `无效的目标 URL: ${rawUrl}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `仅允许 http/https 协议，拒绝: ${parsed.protocol}` };
  }
  const host = parsed.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    return { ok: false, reason: `SSRF 防护拒绝访问敏感元数据主机: ${host}` };
  }
  const allowed = extractAllowedHosts(config, envProfiles);
  if (!allowed.has(host)) {
    return {
      ok: false,
      reason: `SSRF 白名单拦截：主机「${host}」未在项目环境服务端点、服务器列表或服务健康探活地址中配置`,
    };
  }
  return { ok: true, url: parsed };
}

function diffLogTail(beforeLogs: string, afterLogs: string): string {
  const beforeLines = (beforeLogs || '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
  const afterLines = (afterLogs || '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
  if (afterLines.length === 0) return '';
  if (beforeLines.length === 0) return afterLines.join('\n');

  const anchor = beforeLines[beforeLines.length - 1];
  const idx = afterLines.lastIndexOf(anchor);
  if (idx >= 0 && idx < afterLines.length - 1) {
    return afterLines.slice(idx + 1).join('\n');
  }
  // If anchor was rotated out, compare against second-to-last or take last 20 lines
  if (beforeLines.length >= 2) {
    const prevAnchor = beforeLines[beforeLines.length - 2];
    const idx2 = afterLines.lastIndexOf(prevAnchor);
    if (idx2 >= 0 && idx2 < afterLines.length - 1) {
      return afterLines.slice(idx2 + 1).join('\n');
    }
  }
  return afterLines.slice(-20).join('\n');
}

export async function runHttpVerifyProbe(params: {
  config: AppConfig;
  envProfiles: ProjectEnvProfile[];
  endpointId?: string;
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  expectStatus?: number;
  expectBodyContains?: string;
  watchService?: ServiceAsset;
  fetchServiceLogs?: (svc: ServiceAsset, lines: number) => Promise<string>;
  timeoutMs?: number;
}): Promise<HttpVerifyResult> {
  const method = (params.method || 'GET').trim().toUpperCase();
  const expectStatus = typeof params.expectStatus === 'number' ? params.expectStatus : 200;

  let targetUrl = (params.url || '').trim();
  if (params.endpointId?.trim()) {
    const ref = params.endpointId.trim().toLowerCase();
    const allEndpoints = [
      ...params.envProfiles.flatMap((p) => p.services || []),
      ...(params.config.environments || []).flatMap((p) => p.services || []),
    ];
    const ep = allEndpoints.find(
      (s) => s.id.toLowerCase() === ref || s.name.trim().toLowerCase() === ref,
    );
    if (!ep?.url?.trim()) {
      return {
        ok: false,
        url: targetUrl,
        method,
        statusMatched: false,
        bodyMatched: false,
        latencyMs: 0,
        responsePreview: '',
        error: `未找到环境服务端点: ${params.endpointId}`,
      };
    }
    if (!targetUrl) {
      targetUrl = ep.url.trim();
    } else if (!/^https?:\/\//i.test(targetUrl)) {
      const base = ep.url.trim().replace(/\/+$/, '');
      const rel = targetUrl.startsWith('/') ? targetUrl : `/${targetUrl}`;
      targetUrl = `${base}${rel}`;
    }
  }

  const check = isUrlAllowedForVerify(targetUrl, params.config, params.envProfiles);
  if (!check.ok || !check.url) {
    return {
      ok: false,
      url: targetUrl,
      method,
      statusMatched: false,
      bodyMatched: false,
      latencyMs: 0,
      responsePreview: '',
      error: check.reason || '目标地址未通过白名单校验',
    };
  }

  let beforeLogs = '';
  if (params.watchService && params.fetchServiceLogs) {
    beforeLogs = await params.fetchServiceLogs(params.watchService, 25).catch(() => '');
  }

  const start = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), params.timeoutMs ?? 10_000);
  try {
    const resolvedHeaders = interpolateSecretHeaders(params.headers, params.envProfiles);
    const resp = await fetch(check.url.toString(), {
      method,
      headers: resolvedHeaders,
      body: method !== 'GET' && method !== 'HEAD' && params.body !== undefined ? params.body : undefined,
      signal: ctrl.signal,
    });
    const latencyMs = Date.now() - start;
    const rawText = await resp.text().catch(() => '');
    const responsePreview =
      rawText.length > MAX_RESPONSE_PREVIEW_CHARS
        ? `${rawText.slice(0, MAX_RESPONSE_PREVIEW_CHARS)}...(truncated)`
        : rawText;

    const statusMatched = resp.status === expectStatus;
    const bodyMatched = params.expectBodyContains
      ? rawText.includes(params.expectBodyContains)
      : true;

    let logDeltaClean: boolean | undefined;
    let newErrorLines: string | undefined;
    if (params.watchService && params.fetchServiceLogs) {
      await new Promise((r) => setTimeout(r, 800));
      const afterLogs = await params.fetchServiceLogs(params.watchService, 60).catch(() => '');
      const delta = diffLogTail(beforeLogs, afterLogs);
      if (delta) {
        const hasErr = /(Exception|Error:|FATAL|\bERROR\b|Caused by:|NullPointerException|500 Internal)/i.test(
          delta,
        );
        logDeltaClean = !hasErr;
        if (hasErr) {
          newErrorLines = extractErrorHighlightFromLogs(delta);
        }
      } else {
        logDeltaClean = true;
      }
    }

    const ok = statusMatched && bodyMatched && logDeltaClean !== false;
    return {
      ok,
      url: check.url.toString(),
      method,
      httpStatus: resp.status,
      statusMatched,
      bodyMatched,
      latencyMs,
      responsePreview,
      logDeltaClean,
      newErrorLines,
      ...(!ok
        ? {
            error: !statusMatched
              ? `HTTP 状态码不符：期望 ${expectStatus}，实际 ${resp.status}`
              : !bodyMatched
                ? `响应正文未包含期望片段：${params.expectBodyContains}`
                : `接口返回 ${resp.status}，但远端服务日志出现新增异常堆栈`,
          }
        : {}),
    };
  } catch (err) {
    return {
      ok: false,
      url: check.url.toString(),
      method,
      statusMatched: false,
      bodyMatched: false,
      latencyMs: Date.now() - start,
      responsePreview: '',
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
