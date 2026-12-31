import type {
  AppConfig,
  AutonomyLevel,
  IssueDetail,
  IssueItem,
  LlmHelperConfig,
  LlmProtocol,
  MemorySuggestion,
} from '../shared/types';
import { isDuplicateMemoryRule } from './memoryExtractor';
import type { TriageDecision } from './triageEngine';

export interface LlmChatResult {
  ok: boolean;
  text: string;
  latencyMs: number;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  error?: string;
}

export interface LlmConnectionTestResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
  model?: string;
  error?: string;
}

export interface LlmMemoryCandidate {
  rule: string;
  category: MemorySuggestion['category'];
  reason: string;
}

export function createDefaultLlmConfig(): LlmHelperConfig {
  return {
    enabled: false,
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    enableForTriage: true,
    enableForLogSummary: true,
    enableForMemoryExtract: true,
    enableForNotePolish: true,
    timeoutMs: 15_000,
  };
}

export function isLlmConfigured(cfg?: LlmHelperConfig | null): cfg is LlmHelperConfig {
  return Boolean(
    cfg &&
      cfg.enabled &&
      cfg.baseUrl?.trim() &&
      cfg.apiKey?.trim() &&
      cfg.model?.trim(),
  );
}

export function normalizeLlmEndpoint(baseUrl: string, protocol: LlmProtocol): string {
  const clean = (baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) throw new Error('Base URL 不能为空');
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error('Base URL 不是合法的 HTTP/HTTPS 地址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Base URL 仅支持 http:// 或 https:// 协议');
  }

  if (protocol === 'anthropic') {
    if (/\/messages$/i.test(clean)) return clean;
    if (/\/v\d+$/i.test(clean)) return `${clean}/messages`;
    return `${clean}/v1/messages`;
  }

  // OpenAI-compatible (OpenAI, DeepSeek, Qwen, Zhipu, Volcengine, OneAPI, Ollama...)
  if (/\/chat\/completions$/i.test(clean)) return clean;
  if (/\/v\d+(?:alpha|beta)?$/i.test(clean) || /\/openai$/i.test(clean)) {
    return `${clean}/chat/completions`;
  }
  return `${clean}/v1/chat/completions`;
}

function redactKey(text: string, apiKey?: string): string {
  let out = text || '';
  const key = (apiKey || '').trim();
  if (key.length >= 6) {
    out = out.split(key).join('***');
  }
  return out;
}

function clampTimeout(ms?: number): number {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return 15_000;
  return Math.max(3_000, Math.min(60_000, Math.round(n)));
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Try extracting the outermost {...}
  }
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Low-level HTTP chat completion client (zero external SDK deps).
 * Supports both OpenAI-compatible `/chat/completions` and Anthropic `/v1/messages`.
 */
export async function requestLlmChat(
  cfg: LlmHelperConfig,
  params: {
    system?: string;
    user: string;
    maxTokens?: number;
    temperature?: number;
    jsonMode?: boolean;
  },
): Promise<LlmChatResult> {
  const startedAt = Date.now();
  const apiKey = (cfg.apiKey || '').trim();
  const model = (cfg.model || '').trim();
  if (!apiKey) {
    return { ok: false, text: '', latencyMs: 0, error: '未填写 API Key' };
  }
  if (!model) {
    return { ok: false, text: '', latencyMs: 0, error: '未填写模型名称' };
  }

  let endpoint: string;
  try {
    endpoint = normalizeLlmEndpoint(cfg.baseUrl, cfg.protocol);
  } catch (err) {
    return { ok: false, text: '', latencyMs: 0, error: (err as Error).message };
  }

  const timeoutMs = clampTimeout(cfg.timeoutMs);
  const maxTokens = Math.max(16, Math.min(2048, params.maxTokens ?? 512));
  const temperature = params.temperature ?? 0.2;

  try {
    if (cfg.protocol === 'anthropic') {
      const body: Record<string, unknown> = {
        model,
        max_tokens: maxTokens,
        temperature,
        messages: [{ role: 'user', content: params.user }],
      };
      if (params.system?.trim()) body.system = params.system.trim();

      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const rawText = await resp.text();
      const latencyMs = Date.now() - startedAt;
      if (!resp.ok) {
        return {
          ok: false,
          text: '',
          latencyMs,
          error: redactKey(`HTTP ${resp.status}: ${rawText.slice(0, 260)}`, apiKey),
        };
      }
      const data = JSON.parse(rawText) as any;
      const text = Array.isArray(data?.content)
        ? data.content
            .filter((c: any) => c?.type === 'text' && typeof c?.text === 'string')
            .map((c: any) => c.text)
            .join('\n')
            .trim()
        : '';
      return {
        ok: Boolean(text),
        text,
        latencyMs,
        usage: data?.usage
          ? {
              promptTokens: data.usage.input_tokens,
              completionTokens: data.usage.output_tokens,
              totalTokens:
                Number(data.usage.input_tokens || 0) + Number(data.usage.output_tokens || 0),
            }
          : undefined,
        error: text ? undefined : '模型返回内容为空',
      };
    }

    // OpenAI-compatible protocol
    const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
    if (params.system?.trim()) {
      messages.push({ role: 'system', content: params.system.trim() });
    }
    messages.push({ role: 'user', content: params.user });

    const doPost = async (withJsonFormat: boolean) => {
      const body: Record<string, unknown> = {
        model,
        messages,
        max_tokens: maxTokens,
        temperature,
      };
      if (withJsonFormat) {
        body.response_format = { type: 'json_object' };
      }
      return fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    };

    let resp = await doPost(Boolean(params.jsonMode));
    let rawText = await resp.text();
    // Retry once without response_format for providers that reject json_object
    if (!resp.ok && params.jsonMode && resp.status === 400 && /response_format/i.test(rawText)) {
      resp = await doPost(false);
      rawText = await resp.text();
    }

    const latencyMs = Date.now() - startedAt;
    if (!resp.ok) {
      return {
        ok: false,
        text: '',
        latencyMs,
        error: redactKey(`HTTP ${resp.status}: ${rawText.slice(0, 260)}`, apiKey),
      };
    }

    const data = JSON.parse(rawText) as any;
    const content = data?.choices?.[0]?.message?.content;
    const text =
      typeof content === 'string'
        ? content.trim()
        : Array.isArray(content)
          ? content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('\n').trim()
          : '';
    return {
      ok: Boolean(text),
      text,
      latencyMs,
      usage: data?.usage
        ? {
            promptTokens: data.usage.prompt_tokens,
            completionTokens: data.usage.completion_tokens,
            totalTokens: data.usage.total_tokens,
          }
        : undefined,
      error: text ? undefined : '模型返回内容为空',
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      text: '',
      latencyMs,
      error: redactKey(msg, apiKey),
    };
  }
}

export async function testLlmConnection(cfg: LlmHelperConfig): Promise<LlmConnectionTestResult> {
  const probeCfg: LlmHelperConfig = {
    ...cfg,
    enabled: true,
    timeoutMs: Math.min(clampTimeout(cfg.timeoutMs), 20_000),
  };
  const res = await requestLlmChat(probeCfg, {
    system: '你是连通性探测助手。',
    user: '请仅回复 OK',
    maxTokens: 16,
    temperature: 0,
  });
  if (!res.ok) {
    return {
      ok: false,
      message: `连接失败：${res.error || '未知错误'}`,
      latencyMs: res.latencyMs,
      error: res.error,
    };
  }
  return {
    ok: true,
    message: `连接成功 · ${probeCfg.model} · ${res.latencyMs}ms`,
    latencyMs: res.latencyMs,
    model: probeCfg.model,
  };
}

const AUTONOMY_RANK: Record<AutonomyLevel, number> = {
  'analyze-only': 0,
  'approve-before-push': 1,
  'approve-before-release': 2,
  'full-auto': 3,
};

/**
 * Enhances a deterministic triage decision using the lightweight read-only LLM helper.
 * Safety invariant: NEVER escalates above policy.allowAutonomousExecution / baseDecision ceiling.
 */
export async function enhanceTriageWithLlm(
  issue: IssueItem,
  detail: IssueDetail | undefined,
  config: AppConfig,
  baseDecision: TriageDecision,
): Promise<TriageDecision> {
  const llm = config.llm;
  if (!isLlmConfigured(llm) || !llm.enableForTriage) return baseDecision;

  const services = config.services
    .filter((s) => s.enabled !== false && Boolean(s.build.repoPath?.trim()))
    .slice(0, 30)
    .map((s) => ({
      id: s.id,
      name: s.name,
      stack: s.stack,
      subModule: s.build.subModule || '',
      keywords: (s.matchKeywords || []).join(','),
    }));

  const desc = (detail?.descriptionText || issue.description || '').slice(0, 1200);
  const res = await requestLlmChat(llm, {
    system: [
      '你是研发缺陷自动分诊助手，仅做只读分类判断，严格输出 JSON 对象。',
      '字段：',
      '- matchedServiceId: 命中的服务 id（无把握填 ""）',
      '- confidence: "high" | "medium" | "low"',
      '- needHumanConfirm: boolean（需求不明、涉及产品口径/UI设计稿/线上数据变更/删库风险时为 true）',
      '- reason: 一句简短中文理由（<= 60 字）',
    ].join('\n'),
    user: JSON.stringify({
      issue: {
        id: issue.externalId,
        title: issue.title,
        project: issue.projectName,
        module: issue.moduleTitle || '',
        priority: issue.priority,
        description: desc,
      },
      services,
      ruleDecision: {
        confidence: baseDecision.confidence,
        matchedService: baseDecision.matchedService?.id || '',
        reason: baseDecision.reason,
      },
    }),
    maxTokens: 256,
    temperature: 0.1,
    jsonMode: true,
  });

  if (!res.ok) return baseDecision;
  const parsed = extractJsonObject(res.text);
  if (!parsed) return baseDecision;

  const llmReason = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 120) : '';
  const needConfirm = Boolean(parsed.needHumanConfirm);
  const llmConf =
    parsed.confidence === 'high' || parsed.confidence === 'medium' || parsed.confidence === 'low'
      ? parsed.confidence
      : baseDecision.confidence;
  const llmSvcId = typeof parsed.matchedServiceId === 'string' ? parsed.matchedServiceId.trim() : '';
  const llmSvc = llmSvcId
    ? config.services.find((s) => s.id === llmSvcId && s.enabled !== false && Boolean(s.build.repoPath?.trim()))
    : undefined;

  const next = { ...baseDecision };
  // Never overwrite an explicit route rule's matched service
  if (!next.matchedRule && !next.matchedService && llmSvc) {
    next.matchedService = llmSvc;
    next.repoPath = llmSvc.build.repoPath;
  }

  // If LLM flags human confirmation or low confidence -> safely downgrade to analyze-only
  if (needConfirm || llmConf === 'low') {
    next.workMode = 'analyze-only';
    next.autonomyLevel = 'analyze-only';
    next.confidence = llmConf === 'high' ? 'medium' : llmConf;
    if (llmReason) {
      next.reason = `${llmReason}（LLM 复核：降级只读研判）`;
    }
    return next;
  }

  // Guardrail: LLM may never raise autonomy above global switch or rule/default ceiling
  const maxAllowed: AutonomyLevel = !config.policy.allowAutonomousExecution
    ? 'analyze-only'
    : config.policy.defaultAutonomyLevel;
  if (AUTONOMY_RANK[next.autonomyLevel] > AUTONOMY_RANK[maxAllowed]) {
    next.autonomyLevel = maxAllowed;
  }
  if (next.matchedService && !next.shouldDispatch && config.autonomy?.autoTriageNewIssues) {
    next.shouldDispatch = true;
    next.confidence = llmConf;
    // Newly dispatched via LLM service match always starts cautiously if not allowed
    if (!config.policy.allowAutonomousExecution || maxAllowed === 'analyze-only') {
      next.workMode = 'analyze-only';
      next.autonomyLevel = 'analyze-only';
    } else {
      next.workMode = config.dispatch.defaultMode || 'worktree-fix';
      next.autonomyLevel = maxAllowed;
    }
  }
  if (llmReason) {
    next.reason = `${llmReason}（LLM 辅助分诊）`;
  }
  return next;
}

/**
 * Generates a concise Chinese root-cause summary for service anomaly logs.
 * Returns empty string on failure so caller keeps the deterministic regex highlight.
 */
export async function summarizeErrorLogWithLlm(
  serviceName: string,
  tailLog: string,
  fallbackHighlight: string,
  cfg?: LlmHelperConfig | null,
): Promise<string> {
  if (!isLlmConfigured(cfg) || !cfg.enableForLogSummary) return fallbackHighlight;
  const snippet = (tailLog || fallbackHighlight || '').trim().slice(-3200);
  if (snippet.length < 20) return fallbackHighlight;

  const res = await requestLlmChat(cfg, {
    system:
      '你是后端运维日志分析助手。请根据服务异常日志尾输出不超过 3 行的简短中文摘要：第 1 行点出最可能的直接根因，后续行给出关键报错/建议排查点。严禁编造日志里没有的信息。',
    user: `服务：${serviceName}\n日志尾部：\n${snippet}`,
    maxTokens: 240,
    temperature: 0.1,
  });
  if (!res.ok || !res.text) return fallbackHighlight;
  const summary = res.text.trim().slice(0, 420);
  return fallbackHighlight ? `[AI 摘要] ${summary}\n---\n${fallbackHighlight}` : `[AI 摘要] ${summary}`;
}

/**
 * Uses the lightweight LLM to extract clean, reusable team habits/rules from user feedback.
 */
export async function extractMemoryWithLlm(
  text: string,
  source: 'user_message' | 'approval_note',
  options: {
    existingMemory?: string;
    existingSuggestionRules?: string[];
  },
  cfg?: LlmHelperConfig | null,
): Promise<LlmMemoryCandidate[] | null> {
  if (!isLlmConfigured(cfg) || !cfg.enableForMemoryExtract) return null;
  const clean = (text || '').trim();
  if (clean.length < 8 || clean.length > 800) return null;

  const res = await requestLlmChat(cfg, {
    system: [
      '你是团队偏好记忆提炼助手。仅提取明确、可长期复用的团队规则/禁忌/分工偏好；一次性的调试指令或提问返回空数组。',
      '严格输出 JSON：{"rules":[{"rule":"简短可执行中文规则","category":"routing|deploy|code|workflow|general","reason":"提炼依据"}]}，最多 2 条。',
    ].join('\n'),
    user: `来源：${source === 'approval_note' ? '人工审批意见' : '用户对话纠正'}\n内容：${clean}`,
    maxTokens: 260,
    temperature: 0.1,
    jsonMode: true,
  });
  if (!res.ok) return null;
  const parsed = extractJsonObject(res.text);
  const rawList = Array.isArray(parsed?.rules) ? parsed.rules : [];
  if (rawList.length === 0) return [];

  const validCats = new Set<MemorySuggestion['category']>([
    'routing',
    'deploy',
    'code',
    'workflow',
    'general',
  ]);
  const pool = [...(options.existingSuggestionRules || [])];
  const out: LlmMemoryCandidate[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const rule = typeof obj.rule === 'string' ? obj.rule.trim().slice(0, 140) : '';
    const rawCat = typeof obj.category === 'string' ? obj.category.trim() : 'general';
    const category = validCats.has(rawCat as MemorySuggestion['category'])
      ? (rawCat as MemorySuggestion['category'])
      : 'general';
    const reason =
      typeof obj.reason === 'string' && obj.reason.trim()
        ? `${obj.reason.trim().slice(0, 80)}（LLM 提炼）`
        : '由轻量辅助模型从对话/审批中提炼';
    if (!rule || rule.length < 6) continue;
    if (isDuplicateMemoryRule(rule, options.existingMemory, pool)) continue;
    pool.push(rule);
    out.push({ rule, category, reason });
    if (out.length >= 2) break;
  }
  return out;
}

/**
 * Polishes a ZenTao / GitHub / GitLab resolve or assign note using issue context & recent task summary.
 */
export async function polishHandoffNoteWithLlm(
  params: {
    action: 'resolve' | 'assign';
    issueExternalId: string;
    issueTitle: string;
    issueDescription?: string;
    taskSummary?: string;
    assignedToLabel?: string;
    resolution?: string;
    draftComment?: string;
  },
  cfg?: LlmHelperConfig | null,
): Promise<{ ok: boolean; note?: string; error?: string }> {
  if (!isLlmConfigured(cfg)) {
    return { ok: false, error: '尚未启用或配置轻量辅助大模型 API Key（请前往 设置 → 执行引擎）' };
  }
  if (!cfg.enableForNotePolish) {
    return { ok: false, error: '未开启「流转备注润色」开关（请前往 设置 → 执行引擎）' };
  }
  const actionLabel = params.action === 'resolve' ? '修复解决并交复测' : '转派给相关同事';
  const res = await requestLlmChat(cfg, {
    system:
      '你是研发缺陷流转备注撰写助手。请输出一段简洁、客观、可直接粘贴到禅道/GitHub 的中文流转备注（不超过 220 字，可用 2-4 条短点，不要编造未在上下文中出现的提交哈希、环境地址或测试结论）。',
    user: JSON.stringify({
      操作: actionLabel,
      缺陷: `#${params.issueExternalId} ${params.issueTitle}`,
      缺陷描述摘要: (params.issueDescription || '').slice(0, 400),
      最近处理摘要: (params.taskSummary || '').slice(0, 600),
      指派给: params.assignedToLabel || '',
      解决方式: params.resolution || '',
      用户草稿: (params.draftComment || '').slice(0, 600),
    }),
    maxTokens: 320,
    temperature: 0.2,
  });
  if (!res.ok || !res.text) {
    return { ok: false, error: res.error || '润色失败' };
  }
  return { ok: true, note: res.text.trim() };
}
