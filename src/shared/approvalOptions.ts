import type { ApprovalOption, ApprovalRecord, TaskMessage } from './types';

function cleanInlineMarkdown(raw: string): string {
  return raw
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalizes explicit MCP-supplied options (accepting objects or plain strings).
 */
export function normalizeApprovalOptions(input: unknown): ApprovalOption[] {
  if (!Array.isArray(input)) return [];
  const out: ApprovalOption[] = [];
  for (let i = 0; i < input.length && out.length < 6; i += 1) {
    const raw = input[i];
    if (typeof raw === 'string') {
      const cleaned = cleanInlineMarkdown(raw);
      if (!cleaned) continue;
      const m = cleaned.match(/^(方案\s*[A-Za-z0-9]+|选项\s*[A-Za-z0-9]+|[A-F])[（(]([^）)]+)[）)]?\s*[:：\-—]?\s*(.*)$/);
      const splitColon = cleaned.match(/^([^:：]{2,40})[:：]\s*(.+)$/);
      const label = m
        ? `${m[1].replace(/\s+/g, ' ')}（${m[2]}）`
        : splitColon
          ? splitColon[1].trim()
          : cleaned;
      const description = m
        ? m[3].trim() || undefined
        : splitColon
          ? splitColon[2].trim()
          : undefined;
      out.push({
        id: m ? m[1].replace(/^方案\s*|^选项\s*/, '').trim() || `opt-${i + 1}` : String.fromCharCode(65 + i),
        label,
        description,
        recommended: /推荐|recommended/i.test(cleaned),
      });
    } else if (raw && typeof raw === 'object') {
      const obj = raw as Record<string, unknown>;
      const label = cleanInlineMarkdown(String(obj.label || obj.title || obj.id || ''));
      if (!label) continue;
      const id = String(obj.id || String.fromCharCode(65 + i)).trim();
      const desc = typeof obj.description === 'string' ? cleanInlineMarkdown(obj.description) : undefined;
      out.push({
        id,
        label,
        description: desc || undefined,
        recommended: Boolean(obj.recommended) || /推荐|recommended/i.test(label),
      });
    }
  }
  return out;
}

/**
 * Extracts decision options written in prose/markdown (e.g. "- 方案 A（推荐）：...", "1. 选项一：...").
 */
export function extractApprovalOptionsFromText(text?: string): ApprovalOption[] {
  if (!text || !text.trim()) return [];
  const lines = text.split(/\r?\n/);
  const out: ApprovalOption[] = [];
  const seen = new Set<string>();

  const optionLineRe =
    /^\s*(?:[-*•●]|\d+[.、)])?\s*\*{0,2}\s*((?:方案|选项)\s*[A-Za-z0-9一二三四五六](?:\s*[（(][^）)\n]{1,36}[）)])?)\s*\*{0,2}\s*[:：\-—]\s*(.+)$/;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(optionLineRe);
    if (!match) continue;
    const label = cleanInlineMarkdown(match[1]);
    const description = cleanInlineMarkdown(match[2]);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    const idMatch = label.match(/(?:方案|选项)\s*([A-Za-z0-9一二三四五六])/);
    out.push({
      id: idMatch ? idMatch[1] : String.fromCharCode(65 + out.length),
      label,
      description: description || undefined,
      recommended: /推荐|recommended/i.test(label),
    });
    if (out.length >= 6) break;
  }

  return out;
}

/**
 * Resolves options for an approval record from explicit preview.options, reason text,
 * or (for decision approvals) the latest assistant message on the task.
 */
export function resolveApprovalOptions(
  approval: Pick<ApprovalRecord, 'kind' | 'reason' | 'preview'>,
  taskMessages?: TaskMessage[],
): ApprovalOption[] {
  if (approval.preview?.options && approval.preview.options.length > 0) {
    return approval.preview.options;
  }
  const fromReason = extractApprovalOptionsFromText(approval.reason);
  if (fromReason.length >= 2) return fromReason;
  const fromComment = extractApprovalOptionsFromText(approval.preview?.proposedComment);
  if (fromComment.length >= 2) return fromComment;
  if (approval.kind === 'decision' && Array.isArray(taskMessages) && taskMessages.length > 0) {
    for (let i = taskMessages.length - 1; i >= 0; i -= 1) {
      const m = taskMessages[i];
      if (m.role !== 'assistant') continue;
      const fromMsg = extractApprovalOptionsFromText(m.text);
      if (fromMsg.length >= 2) return fromMsg;
      break;
    }
  }
  return [];
}

export function formatSelectedOptionNote(option: ApprovalOption, extraNote?: string): string {
  const choice = `选择${option.label}${option.description ? `：${option.description}` : ''}`;
  const trimmed = (extraNote || '').trim();
  return trimmed ? `${choice}\n补充说明：${trimmed}` : choice;
}

export function formatOptionShortBadge(option: ApprovalOption): string {
  const withoutParens = option.label.replace(/[（(][^）)]*[）)]/g, '').trim();
  const beforeColon = withoutColonSuffix(withoutParens);
  const candidate = beforeColon || withoutParens || option.id;
  return candidate.length > 10 ? `${candidate.slice(0, 9)}…` : candidate;
}

function withoutColonSuffix(text: string): string {
  const parts = text.split(/[：:—–]/);
  const head = (parts[0] || '').trim();
  if (head && head.length <= 12) return head;
  return text.trim();
}
