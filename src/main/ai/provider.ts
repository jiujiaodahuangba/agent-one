import { APICallError, generateText, Output, type LanguageModel } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { z } from 'zod';
import type {
  LlmHelperConfig,
  LlmProtocol,
  LlmUsageFeature,
  LlmUsageStats,
} from '../../shared/types';

// Silence non-actionable SDK compatibility console warnings in Electron main process
(globalThis as Record<string, unknown>).AI_SDK_LOG_WARNINGS = false;

export interface LlmTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface LlmUsageEvent {
  feature: LlmUsageFeature;
  model: string;
  protocol: LlmProtocol;
  usage: LlmTokenUsage;
  latencyMs: number;
}

export type LlmUsageRecorder = (event: LlmUsageEvent) => void;

export interface LlmTextCallOptions {
  system?: string;
  prompt: string;
  maxOutputTokens?: number;
  temperature?: number;
  feature?: LlmUsageFeature;
  onUsage?: LlmUsageRecorder;
  /** When true (e.g., connectivity probe), accept non-empty reasoningText as valid response */
  allowReasoningOnly?: boolean;
}

export interface LlmTextCallResult {
  ok: boolean;
  text: string;
  reasoningText?: string;
  finishReason?: string;
  usedThinkingRetry?: boolean;
  latencyMs: number;
  usage?: LlmTokenUsage;
  error?: string;
}

export interface LlmStructuredCallOptions<T extends z.ZodTypeAny> {
  schema: T;
  system: string;
  prompt: string;
  maxOutputTokens?: number;
  temperature?: number;
  feature?: LlmUsageFeature;
  onUsage?: LlmUsageRecorder;
}

export interface LlmStructuredCallResult<T> {
  ok: boolean;
  object?: T;
  rawText?: string;
  latencyMs: number;
  usage?: LlmTokenUsage;
  usedFallback?: boolean;
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 25_000;

export function createEmptyLlmUsageStats(): LlmUsageStats {
  return {
    totalCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    byFeature: {
      triage: { calls: 0, totalTokens: 0 },
      log_summary: { calls: 0, totalTokens: 0 },
      memory: { calls: 0, totalTokens: 0 },
      note_polish: { calls: 0, totalTokens: 0 },
      test: { calls: 0, totalTokens: 0 },
    },
  };
}

export function normalizeLlmUsageStats(raw?: Partial<LlmUsageStats> | null): LlmUsageStats {
  const empty = createEmptyLlmUsageStats();
  if (!raw || typeof raw !== 'object') return empty;
  const byFeature = { ...empty.byFeature };
  if (raw.byFeature && typeof raw.byFeature === 'object') {
    for (const key of Object.keys(byFeature) as LlmUsageFeature[]) {
      const entry = raw.byFeature[key];
      if (entry && typeof entry === 'object') {
        byFeature[key] = {
          calls: Math.max(0, Number(entry.calls) || 0),
          totalTokens: Math.max(0, Number(entry.totalTokens) || 0),
        };
      }
    }
  }
  return {
    totalCalls: Math.max(0, Number(raw.totalCalls) || 0),
    promptTokens: Math.max(0, Number(raw.promptTokens) || 0),
    completionTokens: Math.max(0, Number(raw.completionTokens) || 0),
    totalTokens: Math.max(0, Number(raw.totalTokens) || 0),
    ...(typeof raw.lastModel === 'string' && raw.lastModel ? { lastModel: raw.lastModel } : {}),
    ...(raw.lastProtocol === 'openai-compatible' ||
    raw.lastProtocol === 'anthropic' ||
    raw.lastProtocol === 'google'
      ? { lastProtocol: raw.lastProtocol }
      : {}),
    ...(typeof raw.lastUsedAt === 'string' && raw.lastUsedAt ? { lastUsedAt: raw.lastUsedAt } : {}),
    byFeature,
  };
}

export function accumulateLlmUsage(
  current: LlmUsageStats | undefined,
  event: LlmUsageEvent,
): LlmUsageStats {
  const base = normalizeLlmUsageStats(current);
  const promptTokens = Math.max(0, Number(event.usage.promptTokens) || 0);
  const completionTokens = Math.max(0, Number(event.usage.completionTokens) || 0);
  const totalTokens = Math.max(
    promptTokens + completionTokens,
    Number(event.usage.totalTokens) || 0,
  );
  const prevFeat = base.byFeature[event.feature] || { calls: 0, totalTokens: 0 };
  return {
    totalCalls: base.totalCalls + 1,
    promptTokens: base.promptTokens + promptTokens,
    completionTokens: base.completionTokens + completionTokens,
    totalTokens: base.totalTokens + totalTokens,
    lastModel: event.model,
    lastProtocol: event.protocol,
    lastUsedAt: new Date().toISOString(),
    byFeature: {
      ...base.byFeature,
      [event.feature]: {
        calls: prevFeat.calls + 1,
        totalTokens: prevFeat.totalTokens + totalTokens,
      },
    },
  };
}

export function redactApiKey(text: string, apiKey?: string): string {
  if (!text) return '';
  let out = text;
  const key = (apiKey || '').trim();
  if (key && key.length >= 6) {
    out = out.split(key).join('***');
  }
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,})\b/g, '***');
  return out;
}

/**
 * Normalize provider Base URL for Vercel AI SDK provider factories.
 * Rejects non-http(s) URLs so crafted settings cannot trigger unintended schemes.
 */
export function normalizeLlmBaseUrl(rawBaseUrl: string, protocol: LlmProtocol): string {
  const trimmed = (rawBaseUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('Base URL 不能为空');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Base URL 格式无效（需以 http:// 或 https:// 开头）');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Base URL 仅支持 http:// 或 https:// 协议');
  }

  let normalized = trimmed;
  if (protocol === 'anthropic') {
    normalized = normalized.replace(/\/messages$/i, '');
    const p = new URL(normalized).pathname.replace(/\/+$/, '');
    if (!p) normalized = `${normalized}/v1`;
    return normalized;
  }

  if (protocol === 'google') {
    normalized = normalized.replace(/\/models(?:\/.*)?$/i, '');
    const p = new URL(normalized).pathname.replace(/\/+$/, '');
    if (!p) normalized = `${normalized}/v1beta`;
    return normalized;
  }

  // openai-compatible
  normalized = normalized.replace(/\/chat\/completions$/i, '');
  const p = new URL(normalized).pathname.replace(/\/+$/, '');
  if (!p) normalized = `${normalized}/v1`;
  return normalized;
}

/**
 * Compute human-readable / diagnostic endpoint URL for a provider protocol.
 */
export function normalizeLlmEndpoint(rawBaseUrl: string, protocol: LlmProtocol): string {
  const base = normalizeLlmBaseUrl(rawBaseUrl, protocol);
  if (protocol === 'anthropic') return `${base}/messages`;
  if (protocol === 'google') return `${base}/models`;
  return `${base}/chat/completions`;
}

/**
 * Create a Vercel AI SDK LanguageModel from Agent One's LlmHelperConfig.
 * Designed to be reused directly by both the read-only decision helper today
 * and any future built-in native direct-API Agent runner (streamText / ToolLoopAgent).
 */
export function createLanguageModel(cfg: LlmHelperConfig): LanguageModel {
  const apiKey = (cfg.apiKey || '').trim();
  const modelId = (cfg.model || '').trim();
  if (!apiKey) throw new Error('未填写 API Key');
  if (!modelId) throw new Error('未填写模型名称');

  const baseURL = normalizeLlmBaseUrl(cfg.baseUrl, cfg.protocol);

  if (cfg.protocol === 'anthropic') {
    const anthropic = createAnthropic({ baseURL, apiKey });
    return anthropic(modelId);
  }

  if (cfg.protocol === 'google') {
    const google = createGoogleGenerativeAI({ baseURL, apiKey });
    return google(modelId);
  }

  const openaiCompatible = createOpenAICompatible({
    name: 'agent-one',
    baseURL,
    apiKey,
    includeUsage: true,
  });
  return openaiCompatible.chatModel(modelId);
}

function normalizeSdkUsage(rawUsage?: {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}): LlmTokenUsage | undefined {
  if (!rawUsage) return undefined;
  const promptTokens = Number(rawUsage.inputTokens) || 0;
  const completionTokens = Number(rawUsage.outputTokens) || 0;
  const totalTokens = Number(rawUsage.totalTokens) || promptTokens + completionTokens;
  if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) {
    return undefined;
  }
  return { promptTokens, completionTokens, totalTokens };
}

function mergeUsage(a?: LlmTokenUsage, b?: LlmTokenUsage): LlmTokenUsage | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

function formatSdkError(err: unknown, apiKey?: string, timeoutMs?: number): string {
  if (APICallError.isInstance(err)) {
    const status = err.statusCode ? `HTTP ${err.statusCode}` : 'API 错误';
    const bodyPreview = (err.responseBody || err.message || '').replace(/\s+/g, ' ').trim().slice(0, 220);
    return redactApiKey(`${status}: ${bodyPreview || '接口调用失败'}`, apiKey);
  }
  const e = err as { name?: string; message?: string; cause?: { message?: string } };
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError') {
    return `请求超时（>${Math.round((timeoutMs || DEFAULT_TIMEOUT_MS) / 1000)}s）`;
  }
  const rawMsg = e?.message || e?.cause?.message || String(err);
  return redactApiKey(rawMsg, apiKey).slice(0, 260);
}

function shouldFallbackFromStructuredError(err: unknown): boolean {
  if (APICallError.isInstance(err)) {
    const status = err.statusCode;
    // Do not retry auth / rate-limit / missing-endpoint / server failures
    if (status === 401 || status === 403 || status === 404 || status === 429) return false;
    if (status && status >= 500) return false;
    // HTTP 400 / 422 often indicates relay does not support response_format / json_schema
    if (status === 400 || status === 422) return true;
    return false;
  }
  const name = String((err as { name?: string })?.name || '');
  if (name === 'AbortError' || name === 'TimeoutError') return false;
  // AI_NoObjectGeneratedError / AI_JSONParseError / AI_TypeValidationError -> retry plain text + Zod
  if (/NoObjectGenerated|JSONParse|TypeValidation/i.test(name)) return true;
  const msg = String((err as { message?: string })?.message || '');
  if (/response_format|json_schema|structured|No object generated|parse/i.test(msg)) return true;
  return false;
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Try extracting fenced JSON or outermost object block
  }
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    try {
      const parsed = JSON.parse(fenceMatch[1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through
    }
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function createTimeoutController(timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

/**
 * Execute a plain-text LLM call via Vercel AI SDK with unified timeout, usage tracking,
 * thinking-model truncation retry, and API key redaction.
 */
export async function generateLlmText(
  cfg: LlmHelperConfig,
  options: LlmTextCallOptions,
): Promise<LlmTextCallResult> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(2_000, Math.min(60_000, Number(cfg.timeoutMs) || DEFAULT_TIMEOUT_MS));
  const initialMaxTokens = options.maxOutputTokens ?? 1024;

  let model: LanguageModel;
  try {
    model = createLanguageModel(cfg);
  } catch (err) {
    return {
      ok: false,
      text: '',
      latencyMs: Date.now() - startedAt,
      error: redactApiKey(err instanceof Error ? err.message : String(err), cfg.apiKey),
    };
  }

  const runOnce = async (maxTokens: number) => {
    const { signal, cleanup } = createTimeoutController(timeoutMs);
    try {
      const result = await generateText({
        model,
        ...(options.system ? { system: options.system } : {}),
        prompt: options.prompt,
        maxOutputTokens: maxTokens,
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        maxRetries: 0,
        abortSignal: signal,
      });
      return {
        text: (result.text || '').trim(),
        reasoningText: (result.reasoningText || '').trim(),
        finishReason: result.finishReason,
        usage: normalizeSdkUsage(result.usage),
      };
    } finally {
      cleanup();
    }
  };

  try {
    let first = await runOnce(initialMaxTokens);
    let totalUsage = first.usage;
    let usedThinkingRetry = false;

    // Thinking/reasoning models (e.g. qwen4-max, qwen3-max, deepseek-reasoner, gemini-2.5)
    // may spend small maxOutputTokens entirely in reasoning_content before emitting final text.
    if (!first.text && first.reasoningText && first.finishReason === 'length' && initialMaxTokens < 2048) {
      usedThinkingRetry = true;
      const expandedMaxTokens = Math.min(4096, Math.max(2048, initialMaxTokens * 4));
      const second = await runOnce(expandedMaxTokens);
      totalUsage = mergeUsage(totalUsage, second.usage);
      first = {
        text: second.text,
        reasoningText: second.reasoningText || first.reasoningText,
        finishReason: second.finishReason,
        usage: totalUsage,
      };
    }

    const latencyMs = Date.now() - startedAt;
    const effectiveText =
      first.text || (options.allowReasoningOnly && first.reasoningText ? first.reasoningText : '');

    if (!effectiveText) {
      const reasonDetail =
        first.reasoningText && first.finishReason === 'length'
          ? '模型思考过程耗尽输出上限（未产出正文），建议改用响应更快的非思考模型（如 qwen-plus / deepseek-chat）'
          : first.finishReason === 'content-filter'
            ? '模型响应被内容安全策略拦截'
            : `模型返回为空（finishReason: ${first.finishReason || 'unknown'}）`;
      return {
        ok: false,
        text: '',
        ...(first.reasoningText ? { reasoningText: first.reasoningText } : {}),
        finishReason: first.finishReason,
        usedThinkingRetry,
        latencyMs,
        usage: totalUsage,
        error: reasonDetail,
      };
    }

    if (options.onUsage && options.feature) {
      options.onUsage({
        feature: options.feature,
        model: cfg.model.trim(),
        protocol: cfg.protocol,
        usage: totalUsage || { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        latencyMs,
      });
    }
    return {
      ok: true,
      text: effectiveText,
      ...(first.reasoningText ? { reasoningText: first.reasoningText } : {}),
      finishReason: first.finishReason,
      usedThinkingRetry,
      latencyMs,
      usage: totalUsage,
    };
  } catch (err) {
    return {
      ok: false,
      text: '',
      latencyMs: Date.now() - startedAt,
      error: formatSdkError(err, cfg.apiKey, timeoutMs),
    };
  }
}

/**
 * Execute a Zod-validated structured-object LLM call via Vercel AI SDK.
 * Uses Output.object({ schema }) first, and automatically falls back to plain generateText
 * + JSON extraction + schema.safeParse() when an OpenAI-compatible relay rejects response_format.
 */
export async function generateStructuredObject<T extends z.ZodTypeAny>(
  cfg: LlmHelperConfig,
  options: LlmStructuredCallOptions<T>,
): Promise<LlmStructuredCallResult<z.infer<T>>> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(2_000, Math.min(60_000, Number(cfg.timeoutMs) || DEFAULT_TIMEOUT_MS));

  let model: LanguageModel;
  try {
    model = createLanguageModel(cfg);
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: redactApiKey(err instanceof Error ? err.message : String(err), cfg.apiKey),
    };
  }

  let accumulatedUsage: LlmTokenUsage | undefined;
  const primaryTimeout = createTimeoutController(timeoutMs);
  try {
    const result = await generateText({
      model,
      system: options.system,
      prompt: options.prompt,
      output: Output.object({ schema: options.schema }),
      maxOutputTokens: options.maxOutputTokens ?? 1024,
      temperature: options.temperature ?? 0.1,
      maxRetries: 0,
      abortSignal: primaryTimeout.signal,
    });
    const latencyMs = Date.now() - startedAt;
    const usage = normalizeSdkUsage(result.usage);
    const validated = options.schema.safeParse(result.output);
    if (validated.success) {
      if (options.onUsage && options.feature) {
        options.onUsage({
          feature: options.feature,
          model: cfg.model.trim(),
          protocol: cfg.protocol,
          usage: usage || { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          latencyMs,
        });
      }
      return {
        ok: true,
        object: validated.data,
        rawText: result.text,
        latencyMs,
        usage,
        usedFallback: false,
      };
    }
    accumulatedUsage = usage;
  } catch (err) {
    if (!shouldFallbackFromStructuredError(err)) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: formatSdkError(err, cfg.apiKey, timeoutMs),
      };
    }
  } finally {
    primaryTimeout.cleanup();
  }

  // Fallback: plain text generation (without response_format) + JSON extraction + Zod validation
  const fallbackTimeout = createTimeoutController(timeoutMs);
  try {
    const fallbackSystem = `${options.system}\n只输出严格合法的 JSON 对象，不要包含 Markdown 代码块或任何额外解释。`;
    const result = await generateText({
      model,
      system: fallbackSystem,
      prompt: options.prompt,
      maxOutputTokens: Math.min(4096, Math.max(1536, (options.maxOutputTokens ?? 1024) * 2)),
      temperature: options.temperature ?? 0.1,
      maxRetries: 0,
      abortSignal: fallbackTimeout.signal,
    });
    const latencyMs = Date.now() - startedAt;
    const usage = mergeUsage(accumulatedUsage, normalizeSdkUsage(result.usage));
    const rawText = (result.text || '').trim();
    const extracted = extractJsonObject(rawText);
    if (!extracted) {
      return {
        ok: false,
        rawText,
        latencyMs,
        usage,
        usedFallback: true,
        error: '模型输出不是合法 JSON 对象',
      };
    }
    const validated = options.schema.safeParse(extracted);
    if (!validated.success) {
      return {
        ok: false,
        rawText,
        latencyMs,
        usage,
        usedFallback: true,
        error: `模型输出未通过结构校验: ${validated.error.issues[0]?.message || 'schema mismatch'}`,
      };
    }
    if (options.onUsage && options.feature) {
      options.onUsage({
        feature: options.feature,
        model: cfg.model.trim(),
        protocol: cfg.protocol,
        usage: usage || { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        latencyMs,
      });
    }
    return {
      ok: true,
      object: validated.data,
      rawText,
      latencyMs,
      usage,
      usedFallback: true,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      usage: accumulatedUsage,
      usedFallback: true,
      error: formatSdkError(err, cfg.apiKey, timeoutMs),
    };
  } finally {
    fallbackTimeout.cleanup();
  }
}
