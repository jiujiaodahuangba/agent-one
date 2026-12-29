import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { AgentOptionItem } from '../../shared/types';
import { spawnCommand } from './cli';

export const CB_IGNORED_MODEL_RE =
  /^(codewise-|completion-|quick-answer|hunyuan-3b|hunyuan-7b|.*-(image|video)(-|$)|.*(ctrl|dev\d*|exp\d*)$)/i;

export function isValidCodeBuddyCatalogModel(id: string): boolean {
  return Boolean(id) && !CB_IGNORED_MODEL_RE.test(id);
}

export function collectModelsFromProductConfig(
  prod: any,
  add: (value: string, label?: string) => void,
): void {
  if (!prod || typeof prod !== 'object') return;
  const catalogList: any[] = Array.isArray(prod.models) ? prod.models : [];
  const metaById = new Map<string, { name?: string }>();
  for (const m of catalogList) {
    if (m?.id) metaById.set(String(m.id), { name: m.name ? String(m.name) : undefined });
  }

  const cliAgent = Array.isArray(prod.agents)
    ? prod.agents.find((a: any) => a?.name === 'cli') || prod.agents[0]
    : null;
  const cliModels: string[] = Array.isArray(cliAgent?.models) ? cliAgent.models.map(String) : [];

  for (const slug of cliModels) {
    const name = metaById.get(slug)?.name;
    add(slug, name && name !== slug ? `${name} (${slug})` : slug);
  }

  // 仅当配置未显式声明 CLI 可用模型清单时，再从全量目录补充对话模型
  if (cliModels.length === 0) {
    for (const m of catalogList) {
      const slug = m?.id ? String(m.id) : '';
      if (!isValidCodeBuddyCatalogModel(slug)) continue;
      const name = m?.name ? String(m.name) : '';
      add(slug, name && name !== slug ? `${name} (${slug})` : slug);
    }
  }
}

export function decodeCodeBuddyLocalStorageEntry(filePath: string): any | null {
  try {
    let raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'string' && parsed.startsWith('H4sI')) {
      raw = zlib.gunzipSync(Buffer.from(parsed, 'base64')).toString('utf8');
      return JSON.parse(raw);
    }
    return parsed;
  } catch {
    return null;
  }
}

export function findCodeBuddyPackageJson(resolvedBin: string): { pkgDir: string; version: string } | null {
  const candidates: string[] = [];
  if (resolvedBin && path.isAbsolute(resolvedBin)) {
    const dir = path.dirname(resolvedBin);
    candidates.push(
      path.join(dir, 'node_modules', '@tencent-ai', 'codebuddy-code', 'package.json'),
      path.resolve(dir, '..', 'package.json'),
    );
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  candidates.push(
    path.join(appData, 'npm', 'node_modules', '@tencent-ai', 'codebuddy-code', 'package.json'),
  );

  for (const pkgPath of candidates) {
    try {
      if (!fs.existsSync(pkgPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.name === '@tencent-ai/codebuddy-code' && pkg?.version) {
        const pkgDir = path.dirname(pkgPath);
        const binRel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.codebuddy;
        if (!binRel || fs.existsSync(path.join(pkgDir, binRel))) {
          return { pkgDir, version: String(pkg.version) };
        }
      }
    } catch {
      // ignore
    }
  }
  return null;
}

export const CB_RECOMMENDED_MODELS = new Set([
  'hy4std',
  'glm-5.4',
  'glm-5.3',
  'deepseek-v4-pro',
  'deepseek-v4.1-flash',
  'kimi-k3.1-pro',
  'minimax-m4',
]);

export const codeBuddyHelpCache = new Map<string, { fetchedAt: number; slugs: string[] }>();
export const CB_HELP_CACHE_TTL_MS = 5 * 60_000;

function isLikelyIoaResidual(cliModels: string[]): boolean {
  if (cliModels.length === 0) return false;
  const ioaCount = cliModels.filter((m) => /(-ioa$|^claude-|^gemini-|^gpt-)/i.test(m)).length;
  return ioaCount / cliModels.length >= 0.5;
}

export function getCodeBuddyConfiguredModel(): string | undefined {
  try {
    const sf = path.join(os.homedir(), '.codebuddy', 'settings.json');
    if (!fs.existsSync(sf)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(sf, 'utf8'));
    const val = typeof parsed?.model === 'string' ? parsed.model.trim() : '';
    return val || undefined;
  } catch {
    return undefined;
  }
}

export async function discoverCodeBuddyModels(
  bin: string,
  options: { skipCliHelp?: boolean; forceHelp?: boolean } = {},
): Promise<AgentOptionItem[]> {
  const result: AgentOptionItem[] = [];
  const seen = new Set<string>();
  const metaNameById = new Map<string, string>();
  const customModels: Array<{ slug: string; label: string }> = [];
  const add = (value: string, label?: string, groupOverride?: string) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    const group =
      groupOverride ||
      (value.startsWith('custom-local:') || CB_RECOMMENDED_MODELS.has(value)
        ? '推荐与主力模型'
        : '更多可用模型');
    result.push({ value, label: label || value, group });
  };

  // 1. 用户自定义本地模型 (~/.codebuddy/models.json、~/.codebuddycn/models.json、~/.workbuddy/models.json)
  const home = os.homedir();
  for (const dirName of ['.codebuddy', '.codebuddycn', '.workbuddy']) {
    try {
      const modelsFile = path.join(home, dirName, 'models.json');
      if (!fs.existsSync(modelsFile)) continue;
      const parsed = JSON.parse(fs.readFileSync(modelsFile, 'utf8'));
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.models)
          ? parsed.models
          : [];
      for (const m of list) {
        if (m?.id) {
          const id = String(m.id);
          const slug = id.startsWith('custom-local:') ? id : `custom-local:${id}`;
          const label = `${m.name || id} (本地自定义 · ${slug})`;
          metaNameById.set(slug, label);
          customModels.push({ slug, label });
        }
      }
    } catch {
      // ignore
    }
  }

  // 2. 读取 CodeBuddy local_storage 中的真实 CLI 配置（仅取最新有效的一条，不混入旧 IOA 残留与 WorkBuddy 桌面端专用模型）
  let bestDomesticCliModels: string[] = [];
  let fallbackLocalCliModels: string[] = [];
  try {
    const lsDir = path.join(home, '.codebuddy', 'local_storage');
    if (fs.existsSync(lsDir)) {
      const infoFiles = fs
        .readdirSync(lsDir)
        .filter((f) => f.endsWith('.info'))
        .map((f) => {
          const fp = path.join(lsDir, f);
          return { fp, mtimeMs: fs.statSync(fp).mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      for (const item of infoFiles) {
        const obj = decodeCodeBuddyLocalStorageEntry(item.fp);
        if (!obj || typeof obj !== 'object' || (!Array.isArray(obj.models) && !Array.isArray(obj.agents))) {
          continue;
        }
        const catalogList: any[] = Array.isArray(obj.models) ? obj.models : [];
        const cliAgent = Array.isArray(obj.agents)
          ? obj.agents.find((a: any) => a?.name === 'cli') || obj.agents[0]
          : null;
        const cliModels: string[] = Array.isArray(cliAgent?.models) ? cliAgent.models.map(String) : [];
        const endpoint = String(obj.endpoint || '').toLowerCase();
        const isDomestic = endpoint.includes('copilot.tencent.com');
        const isIoa = isLikelyIoaResidual(cliModels);

        // 优先用非 IOA 的最新条目填充友好展示名称
        if (!isIoa) {
          for (const m of catalogList) {
            if (m?.id && m?.name && !metaNameById.has(String(m.id))) {
              const id = String(m.id);
              const name = String(m.name);
              metaNameById.set(id, name !== id ? `${name} (${id})` : id);
            }
          }
        }

        if (isDomestic && !isIoa && bestDomesticCliModels.length === 0 && cliModels.length > 0) {
          bestDomesticCliModels = cliModels;
        } else if (fallbackLocalCliModels.length === 0 && cliModels.length > 0 && !isIoa) {
          fallbackLocalCliModels = cliModels;
        }
      }
    }
  } catch {
    // ignore
  }

  // 3. 若允许调用 CLI --help（或缓存已命中），以真实 `codebuddy --help` 输出的 Currently supported 为唯一权威清单
  let helpSlugs: string[] | null = null;
  const cachedHelp = codeBuddyHelpCache.get(bin);
  if (
    cachedHelp &&
    !options.forceHelp &&
    Date.now() - cachedHelp.fetchedAt < CB_HELP_CACHE_TTL_MS &&
    cachedHelp.slugs.length > 0
  ) {
    helpSlugs = cachedHelp.slugs;
  } else if (!options.skipCliHelp) {
    try {
      const res = await spawnCommand(bin, ['--help'], { timeoutMs: 10_000 });
      const unwrapped = `${res.stdout}\n${res.stderr}`
        .replace(/\r?\n(?=\S)/g, '')
        .replace(/\r?\n\s+/g, ' ');
      const m = unwrapped.match(/Currently supported:\s*\(([^)]+)\)/i);
      if (m?.[1]) {
        const parsedSlugs = m[1]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (parsedSlugs.length > 0) {
          helpSlugs = parsedSlugs;
          codeBuddyHelpCache.set(bin, { fetchedAt: Date.now(), slugs: parsedSlugs });
        }
      }
    } catch {
      // ignore
    }
  }

  if (helpSlugs && helpSlugs.length > 0) {
    // 优先展示自定义本地模型（若在 CLI 支持列表中），再展示官方模型
    const helpSet = new Set(helpSlugs);
    for (const cm of customModels) {
      if (helpSet.has(cm.slug)) {
        add(cm.slug, cm.label);
      }
    }
    for (const slug of helpSlugs) {
      add(slug, metaNameById.get(slug) || slug);
    }
    return result;
  }

  // 4. Fast Pass 回退：自定义本地模型 + 最新一条有效国内 copilot.tencent.com CLI 清单
  for (const cm of customModels) {
    add(cm.slug, cm.label);
  }
  const chosenLocal = bestDomesticCliModels.length > 0 ? bestDomesticCliModels : fallbackLocalCliModels;
  for (const slug of chosenLocal) {
    add(slug, metaNameById.get(slug) || slug);
  }

  // 5. 若本地均为空，最后才尝试包内置 product 配置
  if (result.length === 0) {
    const pkgInfo = findCodeBuddyPackageJson(bin);
    if (pkgInfo) {
      for (const fileName of ['product.cloudhosted.json', 'product.internal.json', 'product.json']) {
        try {
          const prodPath = path.join(pkgInfo.pkgDir, fileName);
          if (!fs.existsSync(prodPath)) continue;
          const prod = JSON.parse(fs.readFileSync(prodPath, 'utf8'));
          collectModelsFromProductConfig(prod, add);
          if (result.length > 0) break;
        } catch {
          // ignore
        }
      }
    }
  }

  return result;
}

