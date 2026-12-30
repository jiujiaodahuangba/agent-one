import fs from 'fs';
import os from 'os';
import path from 'path';
import { AgentHealthStatus, AgentOptionItem } from '../../shared/types';
import { findCommandInPath, resolveAgentCliPath, spawnCommand } from './cli';

export function getCodexConfiguredModel(): string {
  try {
    const cfgPath = path.join(os.homedir(), '.codex', 'config.toml');
    if (fs.existsSync(cfgPath)) {
      const text = fs.readFileSync(cfgPath, 'utf8');
      const m = text.match(/^\s*model\s*=\s*"([^"]+)"/m);
      if (m?.[1]) return m[1].trim();
    }
  } catch {
    // ignore
  }
  return '';
}

export function discoverCodexModels(): AgentOptionItem[] {
  const result: AgentOptionItem[] = [];
  const seen = new Set<string>();
  const configured = getCodexConfiguredModel();
  const add = (value: string, label?: string) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    const suffix = configured && value === configured ? ' · 当前默认' : '';
    result.push({ value, label: `${label || value}${suffix}` });
  };

  try {
    const cachePath = path.join(os.homedir(), '.codex', 'models_cache.json');
    if (fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const list: any[] = Array.isArray(parsed?.models) ? parsed.models : [];
      const listedOnly = list.filter((m) => m?.visibility === 'list' && m?.slug);
      const sourceList = listedOnly.length > 0 ? listedOnly : list;
      for (const m of sourceList) {
        if (m?.slug) {
          const slug = String(m.slug);
          add(slug, m.display_name ? `${m.display_name} (${slug})` : slug);
        }
      }
    }
  } catch {
    // ignore
  }

  if (configured && !seen.has(configured) && result.length === 0) {
    add(configured, configured);
  }

  return result;
}

export function resolveCodexSafeModel(): string {
  try {
    const cachePath = path.join(os.homedir(), '.codex', 'models_cache.json');
    if (!fs.existsSync(cachePath)) return '';
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    const list: any[] = Array.isArray(parsed?.models) ? parsed.models : [];
    const slugs = new Set(list.map((m) => String(m?.slug || '')).filter(Boolean));

    const cfgPath = path.join(os.homedir(), '.codex', 'config.toml');
    if (fs.existsSync(cfgPath)) {
      const text = fs.readFileSync(cfgPath, 'utf8');
      const m = text.match(/^\s*model\s*=\s*"([^"]+)"/m);
      if (m?.[1] && slugs.has(m[1])) return '';
    }
    const preferred = list.find((m) => m?.visibility === 'list' && m?.slug) || list[0];
    return preferred?.slug ? String(preferred.slug) : '';
  } catch {
    return '';
  }
}

export interface PersistedAgentDiscoveryCache {
  agyModels?: { fetchedAt: number; items: AgentOptionItem[] };
  t3LiveThreads?: { fetchedAt: number; entries: Record<string, string[]> };
  t3Advertised?: Record<string, string[]>;
}

export const AGY_CACHE_TTL_MS = 3 * 60 * 1000;
export const T3_THREADS_CACHE_TTL_MS = 60 * 1000;
export const T3_ADVERTISED_CACHE_TTL_MS = 2 * 60 * 1000;
export const HEALTH_CACHE_TTL_MS = 2 * 60 * 1000;

let agentCacheDirPath = '';
let diskDiscoveryCacheLoaded = false;
let diskDiscoveryCache: PersistedAgentDiscoveryCache = {};

export const agyModelsMemCache = new Map<string, { fetchedAt: number; items: AgentOptionItem[] }>();
export const agyModelsInFlight = new Map<string, Promise<AgentOptionItem[]>>();

let t3ThreadsMemCache: { key: string; fetchedAt: number; byProvider: Map<string, string[]> } | null = null;
export const t3ThreadsInFlight = new Map<string, Promise<Map<string, string[]>>>();

const t3AdvertisedFetchedAt = new Map<string, number>();
export const t3AdvertisedInFlight = new Map<string, Promise<string[]>>();

export const healthMemCache = new Map<string, { fetchedAt: number; status: AgentHealthStatus }>();

export function configureAgentCacheDir(dirPath: string): void {
  agentCacheDirPath = dirPath;
  loadDiskDiscoveryCache();
}

export function getDiskCacheFile(): string {
  return agentCacheDirPath ? path.join(agentCacheDirPath, 'agent-models-cache.json') : '';
}

export function normalizeAgyCachedItems(items: AgentOptionItem[]): AgentOptionItem[] {
  const seen = new Set<string>();
  const out: AgentOptionItem[] = [];
  for (const item of items) {
    const baseSlug = normalizeAgyBaseSlug(item.value);
    if (!baseSlug || seen.has(baseSlug)) continue;
    seen.add(baseSlug);
    const cleanLabel = item.label.replace(/\s*\((Low|Medium|High|XHigh|Max)\)\s*$/i, '').trim();
    out.push({
      value: baseSlug,
      label: cleanLabel && cleanLabel.includes(baseSlug) ? cleanLabel : `${cleanLabel || baseSlug} (${baseSlug})`,
    });
  }
  return out;
}

export function loadDiskDiscoveryCache(): void {
  if (diskDiscoveryCacheLoaded) return;
  diskDiscoveryCacheLoaded = true;
  const file = getDiskCacheFile();
  if (!file || !fs.existsSync(file)) return;
  try {
    diskDiscoveryCache = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
    if (diskDiscoveryCache.agyModels?.items?.length) {
      const normalized = normalizeAgyCachedItems(diskDiscoveryCache.agyModels.items);
      diskDiscoveryCache.agyModels.items = normalized;
      agyModelsMemCache.set('default', diskDiscoveryCache.agyModels);
    }
    if (diskDiscoveryCache.t3Advertised && typeof diskDiscoveryCache.t3Advertised === 'object') {
      for (const [providerId, list] of Object.entries(diskDiscoveryCache.t3Advertised)) {
        if (Array.isArray(list) && list.length > 0) {
          t3AdvertisedCache.set(providerId, list.map(String).filter(Boolean));
        }
      }
    }
  } catch {
    diskDiscoveryCache = {};
  }
}

export function saveDiskDiscoveryCache(): void {
  const file = getDiskCacheFile();
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(diskDiscoveryCache, null, 2), 'utf8');
  } catch {
    // ignore cache write failure
  }
}

export const AGY_EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

export function normalizeAgyBaseSlug(slug: string): string {
  return slug.trim().replace(AGY_EFFORT_SUFFIX_RE, '');
}

export async function discoverAgyModels(bin: string): Promise<AgentOptionItem[]> {
  try {
    const res = await spawnCommand(bin, ['models'], { timeoutMs: 10_000 });
    if (res.code !== 0) return [];
    const items: AgentOptionItem[] = [];
    const seen = new Set<string>();
    for (const line of res.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('Fetching')) continue;
      const parts = trimmed.split(/\t+/);
      const rawSlug = parts[0]?.trim();
      const rawLabel = parts[1]?.trim() || '';
      if (!rawSlug || rawSlug.includes(' ')) continue;
      // agy models 会为同一模型按思考深度拆成 4 行，归并为单一基础模型并交由「推理强度」统一控制
      const baseSlug = normalizeAgyBaseSlug(rawSlug);
      if (seen.has(baseSlug)) continue;
      seen.add(baseSlug);
      const cleanLabel = rawLabel.replace(/\s*\((Low|Medium|High|XHigh|Max)\)\s*$/i, '').trim();
      items.push({
        value: baseSlug,
        label: cleanLabel ? `${cleanLabel} (${baseSlug})` : baseSlug,
      });
    }
    return items;
  } catch {
    return [];
  }
}

export async function getSharedAgyModels(
  bin: string,
  options: { force?: boolean; quickOnly?: boolean } = {},
): Promise<{ items: AgentOptionItem[]; fromCache: boolean; pending?: Promise<AgentOptionItem[]> }> {
  loadDiskDiscoveryCache();
  const cacheKey = bin || 'default';
  const mem = agyModelsMemCache.get(cacheKey) || agyModelsMemCache.get('default');
  const now = Date.now();

  if (!options.force && mem && now - mem.fetchedAt < AGY_CACHE_TTL_MS && mem.items.length > 0) {
    return { items: mem.items, fromCache: true };
  }

  const startFetch = (): Promise<AgentOptionItem[]> => {
    const existing = agyModelsInFlight.get(cacheKey);
    if (existing) return existing;
    const p = discoverAgyModels(bin)
      .then((items) => {
        if (items.length > 0) {
          const entry = { fetchedAt: Date.now(), items };
          agyModelsMemCache.set(cacheKey, entry);
          agyModelsMemCache.set('default', entry);
          diskDiscoveryCache.agyModels = entry;
          saveDiskDiscoveryCache();
        }
        return items;
      })
      .finally(() => {
        agyModelsInFlight.delete(cacheKey);
      });
    agyModelsInFlight.set(cacheKey, p);
    return p;
  };

  if (options.quickOnly) {
    const staleItems = mem?.items || diskDiscoveryCache.agyModels?.items || [];
    const pending = startFetch();
    return { items: staleItems, fromCache: staleItems.length > 0, pending };
  }

  const items = await startFetch();
  return {
    items: items.length > 0 ? items : mem?.items || diskDiscoveryCache.agyModels?.items || [],
    fromCache: false,
  };
}

export function getDiskCachedT3Threads(): Map<string, string[]> {
  loadDiskDiscoveryCache();
  const map = new Map<string, string[]>();
  const entries = diskDiscoveryCache.t3LiveThreads?.entries;
  if (entries) {
    for (const [k, v] of Object.entries(entries)) {
      if (Array.isArray(v)) map.set(k, v);
    }
  }
  return map;
}

export async function discoverT3LiveThreadModels(
  t3Bin: string,
  projectPaths: string[],
  options: { force?: boolean; quickOnly?: boolean } = {},
): Promise<{ byProvider: Map<string, string[]>; pending?: Promise<Map<string, string[]>> }> {
  loadDiskDiscoveryCache();
  const validProjects = Array.from(new Set(projectPaths.filter((p) => p && fs.existsSync(p)))).slice(0, 6);
  const cacheKey = validProjects.join('|');
  const now = Date.now();

  if (
    !options.force &&
    t3ThreadsMemCache &&
    t3ThreadsMemCache.key === cacheKey &&
    now - t3ThreadsMemCache.fetchedAt < T3_THREADS_CACHE_TTL_MS
  ) {
    return { byProvider: t3ThreadsMemCache.byProvider };
  }

  const startFetch = (): Promise<Map<string, string[]>> => {
    const existing = t3ThreadsInFlight.get(cacheKey);
    if (existing) return existing;

    const p = (async () => {
      const byProvider = new Map<string, string[]>();
      const add = (provider: string, model: string) => {
        if (!provider || !model) return;
        const arr = byProvider.get(provider) || [];
        if (!arr.includes(model)) arr.push(model);
        byProvider.set(provider, arr);
      };

      await Promise.all(
        validProjects.map(async (proj) => {
          try {
            const res = await spawnCommand(t3Bin, ['thread', 'list', '--project', proj, '--json'], {
              timeoutMs: 5_000,
            });
            if (res.code !== 0 || !res.stdout) return;
            const list = JSON.parse(res.stdout);
            if (!Array.isArray(list)) return;
            for (const item of list) {
              const pid = String(item?.providerInstanceId || '').trim();
              const model = String(item?.model || '').trim();
              if (pid && model) add(pid, model);
            }
          } catch {
            // ignore
          }
        }),
      );

      if (byProvider.size > 0) {
        // 与磁盘历史记录合并（新发现的排在前面），避免线程切换 Provider 后丢失旧实例已确认过的模型
        const merged = new Map<string, string[]>();
        const prevEntries = diskDiscoveryCache.t3LiveThreads?.entries || {};
        for (const [k, v] of byProvider.entries()) {
          const prev = Array.isArray(prevEntries[k]) ? prevEntries[k] : [];
          merged.set(k, Array.from(new Set([...v, ...prev])).slice(0, 20));
        }
        for (const [k, prev] of Object.entries(prevEntries)) {
          if (!merged.has(k) && Array.isArray(prev) && prev.length > 0) {
            merged.set(k, prev.slice(0, 20));
          }
        }
        t3ThreadsMemCache = { key: cacheKey, fetchedAt: Date.now(), byProvider: merged };
        const entries: Record<string, string[]> = {};
        for (const [k, v] of merged.entries()) entries[k] = v;
        diskDiscoveryCache.t3LiveThreads = { fetchedAt: Date.now(), entries };
        saveDiskDiscoveryCache();
        return merged;
      }
      return getDiskCachedT3Threads();
    })().finally(() => {
      t3ThreadsInFlight.delete(cacheKey);
    });

    t3ThreadsInFlight.set(cacheKey, p);
    return p;
  };

  if (options.quickOnly) {
    const cached =
      t3ThreadsMemCache?.key === cacheKey ? t3ThreadsMemCache.byProvider : getDiskCachedT3Threads();
    return { byProvider: cached, pending: startFetch() };
  }

  const byProvider = await startFetch();
  return { byProvider };
}

export const t3AdvertisedCache = new Map<string, string[]>();

export function setT3AdvertisedModels(providerId: string, models: string[]): void {
  const pid = (providerId || '').trim();
  const clean = Array.from(new Set(models.map((s) => String(s).trim()).filter(Boolean)));
  if (!pid || clean.length === 0) return;
  loadDiskDiscoveryCache();
  t3AdvertisedCache.set(pid, clean);
  t3AdvertisedFetchedAt.set(pid, Date.now());
  diskDiscoveryCache.t3Advertised = {
    ...(diskDiscoveryCache.t3Advertised || {}),
    [pid]: clean,
  };
  saveDiskDiscoveryCache();
  // 清除健康检查缓存，确保界面下次立即看到最新广播模型
  healthMemCache.clear();
}

function discoverT3RegisteredProjectDirs(): string[] {
  try {
    const dbPath = path.join(os.homedir(), '.t3', 'userdata', 'statev2.sqlite');
    if (!fs.existsSync(dbPath)) return [];
    const stat = fs.statSync(dbPath);
    // 防止极端超大文件阻塞内存，最多只读前 8MB
    const maxBytes = Math.min(stat.size, 8 * 1024 * 1024);
    const fd = fs.openSync(dbPath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    try {
      fs.readSync(fd, buf, 0, maxBytes, 0);
    } finally {
      fs.closeSync(fd);
    }
    const text = buf.toString('utf8');
    const pattern =
      process.platform === 'win32'
        ? /[A-Za-z]:\\[^\x00-\x1f"'*?<>|\r\n]+/g
        : /\/(?:Users|home|workspace|srv|opt|var|projects)\/[^\x00-\x1f"'*?<>|\r\n]+/g;
    const rawMatches = text.match(pattern) || [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawMatches) {
      // 跳过 JSON 转义双反斜杠或过短/过长噪声路径
      if (raw.includes('\\\\') || raw.length < 6 || raw.length > 180) continue;
      const cleaned = raw.replace(/[\\/]+$/, '');
      const lower = cleaned.toLowerCase();
      if (
        lower.includes('\\.t3\\') ||
        lower.includes('/.t3/') ||
        lower.includes('\\appdata\\') ||
        lower.includes('\\windows\\') ||
        lower.includes('\\program files')
      ) {
        continue;
      }
      if (seen.has(lower)) continue;
      try {
        if (fs.existsSync(cleaned) && fs.statSync(cleaned).isDirectory()) {
          seen.add(lower);
          out.push(cleaned);
          if (out.length >= 6) break;
        }
      } catch {
        // ignore
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function probeT3AdvertisedModels(
  t3Bin: string,
  providerId: string,
  projectPaths: string[],
  options: { force?: boolean; quickOnly?: boolean } = {},
): Promise<{ models: string[]; pending?: Promise<string[]> }> {
  loadDiskDiscoveryCache();
  const pid = (providerId || '').trim();
  if (!pid) return { models: [] };

  const cached = t3AdvertisedCache.get(pid) || [];
  const lastFetched = t3AdvertisedFetchedAt.get(pid) || 0;
  if (!options.force && cached.length > 0 && Date.now() - lastFetched < T3_ADVERTISED_CACHE_TTL_MS) {
    return { models: cached };
  }

  const baseCandidates = [...projectPaths, process.cwd()].filter((p) => p && fs.existsSync(p));
  const extraT3Projects = discoverT3RegisteredProjectDirs();
  const candidates = Array.from(new Set([...baseCandidates, ...extraT3Projects])).slice(0, 8);
  if (!t3Bin || candidates.length === 0) {
    return { models: cached };
  }

  const startProbe = (): Promise<string[]> => {
    const existing = t3AdvertisedInFlight.get(pid);
    if (existing) return existing;
    const p = (async () => {
      for (const proj of candidates) {
        try {
          // 传入不存在的占位模型名，T3 服务端会在创建线程前直接校验并返回该实例精确的 Advertised models 列表
          const res = await spawnCommand(
            t3Bin,
            ['thread', 'start', '--provider', pid, '--model', '__agenti_model_probe__', proj, 'probe'],
            { timeoutMs: 5_000 },
          );
          const combined = `${res.stderr || ''}\n${res.stdout || ''}`;
          const m = combined.match(/Advertised models:\s*([^\r\n]+)/i);
          if (m?.[1]) {
            const list = m[1]
              .replace(/\.\s*$/, '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
            if (list.length > 0) {
              setT3AdvertisedModels(pid, list);
              return list;
            }
          }
          // 若是项目路径不匹配 T3 项目，继续尝试下一个候选目录；其他错误则停止探测
          if (!/No T3 Code project matches/i.test(combined)) {
            break;
          }
        } catch {
          // ignore
        }
      }
      return t3AdvertisedCache.get(pid) || [];
    })().finally(() => {
      t3AdvertisedInFlight.delete(pid);
    });
    t3AdvertisedInFlight.set(pid, p);
    return p;
  };

  if (options.quickOnly) {
    return { models: cached, pending: startProbe() };
  }

  const fresh = await startProbe();
  return { models: fresh.length > 0 ? fresh : cached };
}

function readT3SettingsAndManifest(): {
  settings: any;
  manifest: any;
} {
  let settings: any = null;
  let manifest: any = null;
  try {
    const settingsPath = path.join(os.homedir(), '.t3', 'userdata', 'settings.json');
    if (fs.existsSync(settingsPath)) {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    }
  } catch {
    settings = null;
  }
  try {
    const manifestPath = path.join(os.homedir(), '.t3', 'userdata', 'model-manifest.json');
    if (fs.existsSync(manifestPath)) {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))?.manifest || null;
    }
  } catch {
    manifest = null;
  }
  return { settings, manifest };
}

function getT3HiddenAndOrder(
  settings: any,
  providerId?: string,
  driver?: string,
): { hidden: Set<string>; order: Map<string, number> } {
  const hidden = new Set<string>();
  const order = new Map<string, number>();
  const prefs = settings?.providerModelPreferences || {};
  // T3 Code 可能按 providerInstanceId 或按 driver（如 antigravity / codex）存储偏好
  const keys = Array.from(new Set([driver, providerId].filter((k): k is string => Boolean(k))));
  for (const key of keys) {
    const pref = prefs[key];
    if (Array.isArray(pref?.hiddenModels)) {
      for (const m of pref.hiddenModels) hidden.add(String(m));
    }
    if (Array.isArray(pref?.modelOrder) && pref.modelOrder.length > 0 && order.size === 0) {
      pref.modelOrder.forEach((m: unknown, idx: number) => order.set(String(m), idx));
    }
  }
  return { hidden, order };
}

function getManifestModelsForDriver(
  manifest: any,
  driver: string,
): { labels: Map<string, string>; currentSlugs: string[] } {
  const labels = new Map<string, string>();
  const currentSet = new Set<string>(
    Array.isArray(manifest?.currentModels?.[driver])
      ? manifest.currentModels[driver].map(String)
      : [],
  );
  const currentSlugs: string[] = [];
  const seen = new Set<string>();
  const providerModels = Array.isArray(manifest?.providers?.[driver]?.models)
    ? manifest.providers[driver].models
    : [];
  for (const m of providerModels) {
    const slug = m?.slug ? String(m.slug) : '';
    if (!slug) continue;
    const displayName = m?.name ? String(m.name) : '';
    if (displayName && displayName !== slug) {
      labels.set(slug, `${displayName} (${slug})`);
    }
    if ((m?.status === 'current' || currentSet.has(slug)) && !seen.has(slug)) {
      seen.add(slug);
      currentSlugs.push(slug);
    }
  }
  for (const slug of currentSet) {
    if (!seen.has(slug)) {
      seen.add(slug);
      currentSlugs.push(slug);
    }
  }
  return { labels, currentSlugs };
}

function applyModelOrder(items: AgentOptionItem[], order: Map<string, number>): AgentOptionItem[] {
  if (order.size === 0) return items;
  return [...items].sort((a, b) => {
    const ia = order.has(a.value) ? order.get(a.value)! : Number.MAX_SAFE_INTEGER;
    const ib = order.has(b.value) ? order.get(b.value)! : Number.MAX_SAFE_INTEGER;
    return ia - ib;
  });
}

export async function discoverT3Options(
  t3Bin: string | null,
  selectedProvider?: string,
  projectPaths: string[] = [],
  options: { agyModelsCache?: AgentOptionItem[]; force?: boolean; quickOnly?: boolean } = {},
): Promise<{
  providers: AgentOptionItem[];
  models: AgentOptionItem[];
  loadingModels?: boolean;
}> {
  loadDiskDiscoveryCache();
  const providers: AgentOptionItem[] = [];
  const models: AgentOptionItem[] = [];
  const seenModels = new Set<string>();
  const driverMap = new Map<string, string>();
  const enabledProviders: string[] = [];
  const enabledDrivers = new Set<string>();
  let loadingModels = false;

  const { settings, manifest } = readT3SettingsAndManifest();
  const instances = settings?.providerInstances || {};
  for (const [id, info] of Object.entries<any>(instances)) {
    const driver = String(info?.driver || id);
    const displayName = String(info?.displayName || id);
    const enabled = info?.enabled !== false;
    driverMap.set(id, driver);
    if (enabled) {
      enabledProviders.push(id);
      enabledDrivers.add(driver);
    }
    providers.push({
      value: id,
      label: enabled ? `${displayName} (${id})` : `${displayName} (${id}) [T3中已禁用]`,
    });
  }

  const selectedDriver = selectedProvider ? driverMap.get(selectedProvider) || selectedProvider : undefined;
  const manifestLabelsByDriver = new Map<string, Map<string, string>>();
  const getManifestInfo = (drv: string) => {
    const info = getManifestModelsForDriver(manifest, drv);
    manifestLabelsByDriver.set(drv, info.labels);
    return info;
  };
  const { hidden: selectedHidden, order: selectedOrder } = getT3HiddenAndOrder(
    settings,
    selectedProvider,
    selectedDriver,
  );

  // 构建友好展示名称映射（优先 manifest / 本机 agy 缓存）
  const agyLabelMap = new Map<string, string>();
  const agyCached = options.agyModelsCache || diskDiscoveryCache.agyModels?.items || [];
  for (const item of agyCached) {
    const base = normalizeAgyBaseSlug(item.value);
    if (base && item.label) agyLabelMap.set(base, item.label);
  }
  const formatPrettyLabel = (slug: string, driverForPref?: string): string => {
    const fromAgy = agyLabelMap.get(slug);
    if (fromAgy) return fromAgy;
    if (driverForPref) {
      const fromManifest = (
        manifestLabelsByDriver.get(driverForPref) || getManifestInfo(driverForPref).labels
      ).get(slug);
      if (fromManifest) return fromManifest;
    }
    const pretty = slug
      .split('-')
      .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ''))
      .join(' ');
    return pretty && pretty !== slug ? `${pretty} (${slug})` : slug;
  };

  const addModel = (slug: string, label?: string, group?: string, driverForPref?: string) => {
    const clean = (slug || '').trim();
    if (!clean || seenModels.has(clean)) return;
    if (selectedProvider) {
      if (selectedHidden.has(clean)) return;
    } else if (driverForPref) {
      const { hidden } = getT3HiddenAndOrder(settings, undefined, driverForPref);
      if (hidden.has(clean)) return;
    }
    seenModels.add(clean);
    const prettyLabel = label || formatPrettyLabel(clean, driverForPref);
    models.push({ value: clean, label: prettyLabel, group });
  };

  // 1. 优先通过 T3 CLI 实时探测目标 Provider 实例精确广播的模型列表（零副作用，不创建线程）
  // 当未显式指定 Provider 时，优先只按 T3 默认实例（若启用）排序到首位，避免默认实例不兼容其他实例的模型
  const defaultInstanceId = String(settings?.defaultModelSelection?.instanceId || '').trim();
  const orderedEnabledProviders =
    defaultInstanceId && enabledProviders.includes(defaultInstanceId)
      ? [defaultInstanceId, ...enabledProviders.filter((id) => id !== defaultInstanceId)]
      : enabledProviders;
  const targetProviders = selectedProvider ? [selectedProvider] : orderedEnabledProviders;
  if (t3Bin && targetProviders.length > 0) {
    const probeResults = await Promise.all(
      targetProviders.map(async (pid) => ({
        pid,
        res: await probeT3AdvertisedModels(t3Bin, pid, projectPaths, {
          force: options.force,
          quickOnly: options.quickOnly,
        }),
      })),
    );
    for (const { pid, res } of probeResults) {
      if (res.pending) loadingModels = true;
      const drv = driverMap.get(pid);
      const groupName = selectedProvider
        ? 'T3 当前实例实际可用模型'
        : `${instances[pid]?.displayName || pid} (${pid})`;
      for (const slug of res.models) {
        addModel(slug, undefined, groupName, drv);
      }
    }
    // 选定了具体 Provider 且已经拿到该实例精确广播的模型列表时，严格只展示这些真实可用模型
    if (selectedProvider && models.length > 0) {
      return { providers, models: applyModelOrder(models, selectedOrder), loadingModels };
    }
    // 未选定具体 Provider 但已从全部已启用实例拿到精确广播列表时，直接返回
    if (!selectedProvider && models.length > 0) {
      return { providers, models: applyModelOrder(models, selectedOrder), loadingModels };
    }
  }

  // 2. 回退：若 T3 服务未启动或暂无匹配项目，读取历史缓存的广播列表与线程记录
  if (selectedProvider && t3AdvertisedCache.has(selectedProvider)) {
    for (const slug of t3AdvertisedCache.get(selectedProvider)!) {
      addModel(slug, undefined, 'T3 当前实例实际可用模型', selectedDriver);
    }
    if (models.length > 0) {
      return { providers, models: applyModelOrder(models, selectedOrder), loadingModels };
    }
  }

  let liveByProvider = getDiskCachedT3Threads();
  if (t3Bin && projectPaths.length > 0) {
    const liveRes = await discoverT3LiveThreadModels(t3Bin, projectPaths, {
      force: options.force,
      quickOnly: options.quickOnly,
    });
    if (liveRes.pending) loadingModels = true;
    liveByProvider = liveRes.byProvider;
  }
  for (const pid of targetProviders) {
    const drv = driverMap.get(pid);
    for (const m of liveByProvider.get(pid) || []) {
      addModel(m, undefined, '当前实例已确认可用', drv);
    }
  }

  // 3. 仅当上述精确探测与线程记录仍为空时，再按驱动回退到本机 CLI / manifest
  const targetDrivers =
    selectedProvider && selectedDriver
      ? [selectedDriver]
      : enabledDrivers.size > 0
        ? Array.from(enabledDrivers)
        : [];

  if (models.length === 0) {
    for (const drv of targetDrivers) {
      if (drv === 'antigravity') {
        let agyList = options.agyModelsCache;
        if (!agyList) {
          const agyBin = resolveAgentCliPath({ kind: 'antigravity', cliPath: '' });
          const resolvedAgy = findCommandInPath(agyBin);
          if (resolvedAgy) {
            const agyRes = await getSharedAgyModels(resolvedAgy, {
              force: options.force,
              quickOnly: options.quickOnly,
            });
            agyList = agyRes.items;
            if (agyRes.pending) loadingModels = true;
          } else {
            agyList = [];
          }
        }
        for (const item of agyList) {
          const baseSlug = normalizeAgyBaseSlug(item.value);
          addModel(baseSlug, item.label, '本机 CLI 候选模型', drv);
        }
      } else if (drv === 'codex') {
        for (const cm of discoverCodexModels()) {
          addModel(cm.value, cm.label, '本机 CLI 候选模型', drv);
        }
      }
    }
  }

  // 4. 仅当上述实时/本机来源均为空时，回退到 model-manifest.json 的 current 模型
  if (models.length === 0) {
    const drivers = targetDrivers.length > 0 ? targetDrivers : Object.keys(manifest?.currentModels || {});
    for (const drv of drivers) {
      const info = getManifestInfo(drv);
      for (const slug of info.currentSlugs) {
        const normalizedSlug = drv === 'antigravity' ? normalizeAgyBaseSlug(slug) : slug;
        const rawLabel = info.labels.get(slug) || normalizedSlug;
        const cleanLabel =
          drv === 'antigravity'
            ? rawLabel.replace(/\s*\((Low|Medium|High|XHigh|Max)\)\s*/gi, ' ').replace(/\s+/g, ' ').trim()
            : rawLabel;
        addModel(normalizedSlug, cleanLabel, 'T3 清单模型', drv);
      }
    }
  }

  return { providers, models: applyModelOrder(models, selectedOrder), loadingModels };
}

export function resolveT3DefaultModel(providerId: string): string {
  loadDiskDiscoveryCache();
  const { settings, manifest } = readT3SettingsAndManifest();
  const driver = String(settings?.providerInstances?.[providerId]?.driver || providerId);
  const { hidden } = getT3HiddenAndOrder(settings, providerId, driver);

  const advertised = t3AdvertisedCache.get(providerId)?.find((m) => !hidden.has(m));
  if (advertised) return advertised;

  const live = diskDiscoveryCache.t3LiveThreads?.entries?.[providerId]?.find((m) => !hidden.has(m));
  if (live) return live;

  if (driver === 'codex') {
    const codexSafe = resolveCodexSafeModel();
    if (codexSafe && !hidden.has(codexSafe)) return codexSafe;
  }

  const def = manifest?.providers?.[driver]?.defaults?.chat;
  if (typeof def === 'string' && def && !hidden.has(def)) {
    return driver === 'antigravity' ? normalizeAgyBaseSlug(def) : def;
  }

  const info = getManifestModelsForDriver(manifest, driver);
  const firstCurrent = info.currentSlugs.find((m) => !hidden.has(m));
  if (firstCurrent) return firstCurrent;

  const firstAny = Array.isArray(manifest?.providers?.[driver]?.models)
    ? manifest.providers[driver].models.find((m: any) => m?.slug && !hidden.has(String(m.slug)))?.slug
    : '';
  return typeof firstAny === 'string' ? firstAny : '';
}

export function getT3ConfiguredDefaultModel(): string {
  const { settings } = readT3SettingsAndManifest();
  const sel = settings?.defaultModelSelection;
  if (!sel) return '';
  const instances = settings?.providerInstances || {};
  const pid = String(sel.instanceId || '').trim();
  if (pid && instances[pid]?.enabled === false) return '';
  return typeof sel.model === 'string' ? sel.model.trim() : '';
}

export function resolveT3ProviderForModel(modelSlug: string): string {
  const clean = (modelSlug || '').trim();
  if (!clean) return '';
  loadDiskDiscoveryCache();
  const { settings, manifest } = readT3SettingsAndManifest();
  const instances = settings?.providerInstances || {};
  const enabledEntries = Object.entries<any>(instances).filter(([, info]) => info?.enabled !== false);
  if (enabledEntries.length === 0) return '';

  // 1. 优先匹配实时探测到的 Advertised models
  for (const [pid] of enabledEntries) {
    if (t3AdvertisedCache.get(pid)?.includes(clean)) return pid;
  }

  // 2. 匹配历史线程记录中确认过的模型
  const liveEntries = diskDiscoveryCache.t3LiveThreads?.entries || {};
  for (const [pid] of enabledEntries) {
    if (Array.isArray(liveEntries[pid]) && liveEntries[pid].includes(clean)) return pid;
  }

  // 3. 匹配 manifest 对应驱动下的模型清单
  for (const [pid, info] of enabledEntries) {
    const driver = String(info?.driver || pid);
    const providerModels = Array.isArray(manifest?.providers?.[driver]?.models)
      ? manifest.providers[driver].models
      : [];
    const currentList = Array.isArray(manifest?.currentModels?.[driver])
      ? manifest.currentModels[driver].map(String)
      : [];
    const matchesModel = (slug: string) => {
      if (slug === clean) return true;
      return driver === 'antigravity' && normalizeAgyBaseSlug(slug) === clean;
    };
    if (
      currentList.some(matchesModel) ||
      providerModels.some((m: any) => m?.slug && matchesModel(String(m.slug)))
    ) {
      return pid;
    }
  }

  // 4. 回退到 T3 默认选中的已启用实例，或第一个已启用实例
  const defId = String(settings?.defaultModelSelection?.instanceId || '').trim();
  if (defId && instances[defId]?.enabled !== false) return defId;
  return enabledEntries[0][0];
}

export function resolveT3FallbackIfDisabled(): { providerId: string; model: string } | null {
  try {
    const settingsPath = path.join(os.homedir(), '.t3', 'userdata', 'settings.json');
    if (!fs.existsSync(settingsPath)) return null;
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    const instances = settings?.providerInstances || {};
    const defId = settings?.defaultModelSelection?.instanceId;
    if (defId && instances[defId]?.enabled !== false) return null;
    const enabledEntry = Object.entries<any>(instances).find(([, info]) => info?.enabled !== false);
    if (!enabledEntry) return null;
    const [providerId] = enabledEntry;
    const model = resolveT3DefaultModel(providerId);
    return model ? { providerId, model } : null;
  } catch {
    return null;
  }
}

export function resetDiscoveryCaches(): void {
  t3ThreadsMemCache = null;
  t3AdvertisedFetchedAt.clear();
  agyModelsMemCache.clear();
}


