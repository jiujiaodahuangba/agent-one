import { z } from 'zod';
import type {
  AppConfig,
  AutonomyLevel,
  IssueDetail,
  IssueItem,
  LlmConnectionTestResult,
  LlmHelperConfig,
  LlmUsageFeature,
  MemorySuggestion,
} from '../shared/types';
import {
  accumulateLlmUsage,
  createEmptyLlmUsageStats,
  createLanguageModel,
  extractJsonObject,
  generateLlmText,
  generateStructuredObject,
  normalizeLlmBaseUrl,
  normalizeLlmEndpoint,
  normalizeLlmUsageStats,
  redactApiKey,
  type LlmTokenUsage,
  type LlmUsageEvent,
  type LlmUsageRecorder,
} from './ai/provider';
import { isDuplicateMemoryRule } from './memoryExtractor';
import type { TriageDecision } from './triageEngine';

export {
  accumulateLlmUsage,
  createEmptyLlmUsageStats,
  createLanguageModel,
  normalizeLlmBaseUrl,
  normalizeLlmEndpoint,
  normalizeLlmUsageStats,
  redactApiKey,
  type LlmTokenUsage,
  type LlmUsageEvent,
  type LlmUsageRecorder,
};

export interface LlmChatRequest {
  system?: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
  jsonMode?: boolean;
  feature?: LlmUsageFeature;
  onUsage?: LlmUsageRecorder;
}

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

export interface LlmMemoryCandidate {
  rule: string;
  category: MemorySuggestion['category'];
  reason: string;
}

const DEFAULT_TIMEOUT_MS = 25_000;

export const TriageLlmOutputSchema = z.object({
  matchedServiceId: z.string().nullable().optional().catch(''),
  confidence: z.enum(['high', 'medium', 'low']).optional().catch(undefined),
  needHumanConfirm: z.boolean().optional().catch(false),
  reason: z.string().optional().catch(''),
});

const MemoryCategorySchema = z
  .enum(['routing', 'deploy', 'code', 'workflow', 'general'])
  .catch('general');

export const MemoryExtractLlmOutputSchema = z.object({
  rules: z
    .array(
      z.object({
        rule: z.string(),
        category: MemoryCategorySchema.optional().default('general'),
        reason: z.string().optional().catch(''),
      }),
    )
    .default([]),
});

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
    timeoutMs: DEFAULT_TIMEOUT_MS,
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

function clampTimeout(ms?: number): number {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 2_000) return DEFAULT_TIMEOUT_MS;
  return Math.min(60_000, Math.floor(n));
}

export async function requestLlmChat(
  cfg: LlmHelperConfig,
  params: LlmChatRequest,
): Promise<LlmChatResult> {
  const normalizedCfg: LlmHelperConfig = {
    ...cfg,
    timeoutMs: clampTimeout(cfg.timeoutMs),
  };

  if (params.jsonMode) {
    const res = await generateStructuredObject(normalizedCfg, {
      schema: z.record(z.string(), z.unknown()),
      system: params.system || '请输出严格合法的 JSON 对象。',
      prompt: params.user,
      maxOutputTokens: params.maxTokens ?? 512,
      temperature: params.temperature ?? 0.1,
      feature: params.feature,
      onUsage: params.onUsage,
    });
    if (!res.ok) {
      return {
        ok: false,
        text: res.rawText || '',
        latencyMs: res.latencyMs,
        usage: res.usage,
        error: res.error,
      };
    }
    return {
      ok: true,
      text: res.object ? JSON.stringify(res.object) : (res.rawText || ''),
      latencyMs: res.latencyMs,
      usage: res.usage,
    };
  }

  return generateLlmText(normalizedCfg, {
    system: params.system,
    prompt: params.user,
    maxOutputTokens: params.maxTokens ?? 512,
    temperature: params.temperature ?? 0.2,
    feature: params.feature,
    onUsage: params.onUsage,
  });
}

export async function testLlmConnection(
  cfg: LlmHelperConfig,
  onUsage?: LlmUsageRecorder,
): Promise<LlmConnectionTestResult> {
  const probeCfg: LlmHelperConfig = {
    ...cfg,
    enabled: true,
    timeoutMs: Math.min(Math.max(clampTimeout(cfg.timeoutMs), 25_000), 30_000),
  };
  const res = await generateLlmText(probeCfg, {
    system: '你是连通性探测助手，直接输出 OK，不要做多余推理。',
    prompt: '请仅回复 OK',
    maxOutputTokens: 256,
    feature: 'test',
    onUsage,
    allowReasoningOnly: true,
  });
  if (!res.ok) {
    return {
      ok: false,
      message: `连接失败：${res.error || '未知错误'}`,
      latencyMs: res.latencyMs,
      error: res.error,
    };
  }
  const tokenHint =
    res.usage?.totalTokens && res.usage.totalTokens > 0
      ? ` · ${res.usage.totalTokens} tokens`
      : '';
  const thinkingHint = res.reasoningText ? '（思考模型）' : '';
  return {
    ok: true,
    message: `连接成功 · ${probeCfg.model} · ${res.latencyMs}ms${tokenHint}${thinkingHint}`,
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
 * Enhances a deterministic triage decision using the lightweight read-only LLM helper
 * backed by Vercel AI SDK + Zod structured validation.
 * Safety invariant: NEVER escalates above policy.allowAutonomousExecution / baseDecision ceiling.
 */
export async function enhanceTriageWithLlm(
  issue: IssueItem,
  detail: IssueDetail | undefined,
  config: AppConfig,
  baseDecision: TriageDecision,
  onUsage?: LlmUsageRecorder,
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
  const res = await generateStructuredObject(
    { ...llm, timeoutMs: clampTimeout(llm.timeoutMs) },
    {
      schema: TriageLlmOutputSchema,
      system: [
        '你是研发缺陷自动分诊助手，仅做只读分类判断，严格输出 JSON 对象。',
        '字段：',
        '- matchedServiceId: 命中的服务 id（无把握填 ""）',
        '- confidence: "high" | "medium" | "low"',
        '- needHumanConfirm: boolean（需求不明、涉及产品口径/UI设计稿/线上数据变更/删库风险时为 true）',
        '- reason: 一句简短中文理由（<= 60 字）',
      ].join('\n'),
      prompt: JSON.stringify({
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
      maxOutputTokens: 1024,
      temperature: 0.1,
      feature: 'triage',
      onUsage,
    },
  );

  if (!res.ok || !res.object) return baseDecision;
  const parsed = res.object;

  const llmReason = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 120) : '';
  const needConfirm = Boolean(parsed.needHumanConfirm);
  const llmConf = parsed.confidence || baseDecision.confidence;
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
 * Returns fallbackHighlight on failure so caller keeps the deterministic regex highlight.
 */
export async function summarizeErrorLogWithLlm(
  serviceName: string,
  tailLog: string,
  fallbackHighlight: string,
  cfg?: LlmHelperConfig | null,
  onUsage?: LlmUsageRecorder,
): Promise<string> {
  if (!isLlmConfigured(cfg) || !cfg.enableForLogSummary) return fallbackHighlight;
  const snippet = (tailLog || fallbackHighlight || '').trim().slice(-3200);
  if (snippet.length < 20) return fallbackHighlight;

  const res = await generateLlmText(
    { ...cfg, timeoutMs: clampTimeout(cfg.timeoutMs) },
    {
      system:
        '你是后端运维日志分析助手。请根据服务异常日志尾输出不超过 3 行的简短中文摘要：第 1 行点出最可能的直接根因，后续行给出关键报错/建议排查点。严禁编造日志里没有的信息。',
      prompt: `服务：${serviceName}\n日志尾部：\n${snippet}`,
      maxOutputTokens: 1024,
      temperature: 0.1,
      feature: 'log_summary',
      onUsage,
    },
  );
  if (!res.ok || !res.text) return fallbackHighlight;
  const summary = res.text.trim().slice(0, 420);
  return fallbackHighlight ? `[AI 摘要] ${summary}\n---\n${fallbackHighlight}` : `[AI 摘要] ${summary}`;
}

/**
 * Uses the lightweight LLM + Zod schema to extract clean, reusable team habits/rules from user feedback.
 */
export async function extractMemoryWithLlm(
  text: string,
  source: 'user_message' | 'approval_note',
  options: {
    existingMemory?: string;
    existingSuggestionRules?: string[];
  },
  cfg?: LlmHelperConfig | null,
  onUsage?: LlmUsageRecorder,
): Promise<LlmMemoryCandidate[] | null> {
  if (!isLlmConfigured(cfg) || !cfg.enableForMemoryExtract) return null;
  const clean = (text || '').trim();
  if (clean.length < 8 || clean.length > 800) return null;

  const res = await generateStructuredObject(
    { ...cfg, timeoutMs: clampTimeout(cfg.timeoutMs) },
    {
      schema: MemoryExtractLlmOutputSchema,
      system: [
        '你是团队偏好记忆提炼助手。仅提取明确、可长期复用的团队规则/禁忌/分工偏好；一次性的调试指令或提问返回空数组。',
        '严格输出 JSON：{"rules":[{"rule":"简短可执行中文规则","category":"routing|deploy|code|workflow|general","reason":"提炼依据"}]}，最多 2 条。',
      ].join('\n'),
      prompt: `来源：${source === 'approval_note' ? '人工审批意见' : '用户对话纠正'}\n内容：${clean}`,
      maxOutputTokens: 1024,
      temperature: 0.1,
      feature: 'memory',
      onUsage,
    },
  );

  // Backwards-compatible fallback if rawText had JSON even though schema partially failed
  let rawList = res.object?.rules;
  if (!res.ok || !rawList) {
    const extracted = res.rawText ? extractJsonObject(res.rawText) : null;
    const rechecked = extracted ? MemoryExtractLlmOutputSchema.safeParse(extracted) : null;
    if (!rechecked?.success) return null;
    rawList = rechecked.data.rules;
  }

  if (rawList.length === 0) return [];

  const pool = [...(options.existingSuggestionRules || [])];
  const out: LlmMemoryCandidate[] = [];
  for (const item of rawList) {
    const rule = (item.rule || '').trim().slice(0, 140);
    const category: MemorySuggestion['category'] = item.category || 'general';
    const reason =
      typeof item.reason === 'string' && item.reason.trim()
        ? `${item.reason.trim().slice(0, 80)}（LLM 提炼）`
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
  onUsage?: LlmUsageRecorder,
): Promise<{ ok: boolean; note?: string; error?: string }> {
  if (!isLlmConfigured(cfg)) {
    return { ok: false, error: '尚未启用或配置轻量辅助大模型 API Key（请前往 设置 → 执行引擎）' };
  }
  if (!cfg.enableForNotePolish) {
    return { ok: false, error: '未开启「流转备注润色」开关（请前往 设置 → 执行引擎）' };
  }
  const actionLabel = params.action === 'resolve' ? '修复解决并交复测' : '转派给相关同事';
  const res = await generateLlmText(
    { ...cfg, timeoutMs: clampTimeout(cfg.timeoutMs) },
    {
      system:
        '你是研发缺陷流转备注撰写助手。请输出一段简洁、客观、可直接粘贴到禅道/GitHub 的中文流转备注（不超过 220 字，可用 2-4 条短点，不要编造未在上下文中出现的提交哈希、环境地址或测试结论）。',
      prompt: JSON.stringify({
        操作: actionLabel,
        缺陷: `#${params.issueExternalId} ${params.issueTitle}`,
        缺陷描述摘要: (params.issueDescription || '').slice(0, 400),
        最近处理摘要: (params.taskSummary || '').slice(0, 600),
        指派给: params.assignedToLabel || '',
        解决方式: params.resolution || '',
        用户草稿: (params.draftComment || '').slice(0, 600),
      }),
      maxOutputTokens: 1024,
      temperature: 0.2,
      feature: 'note_polish',
      onUsage,
    },
  );
  if (!res.ok || !res.text) {
    return { ok: false, error: res.error || '润色失败' };
  }
  return { ok: true, note: res.text.trim() };
}
