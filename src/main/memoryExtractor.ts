import type { MemorySuggestion } from '../shared/types';

export interface ExtractedMemoryCandidate {
  rule: string;
  category: MemorySuggestion['category'];
  reason: string;
}

const ERROR_LINE_PATTERNS: RegExp[] = [
  /OutOfMemoryError|StackOverflowError/i,
  /BindException|Address already in use|EADDRINUSE/i,
  /Caused by:\s*.+/i,
  /Exception(?: in thread)?|Error:|FATAL|CRITICAL|PANIC/i,
  /\bERROR\b/,
  /Connection refused|ECONNREFUSED|Access denied for user/i,
  /exit code [1-9]\d*|Exited with status/i,
];

/**
 * Extract the most diagnostic 1-4 error lines from a remote service log tail
 * for immediate surface in anomaly alerts and toast notifications.
 */
export function extractErrorHighlightFromLogs(logs: string): string {
  const lines = (logs || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';

  const picked: string[] = [];
  const seen = new Set<string>();

  for (let i = lines.length - 1; i >= 0 && picked.length < 3; i--) {
    const line = lines[i];
    if (ERROR_LINE_PATTERNS.some((re) => re.test(line))) {
      const normalized = line.slice(0, 220);
      if (!seen.has(normalized)) {
        seen.add(normalized);
        picked.unshift(normalized);
      }
    }
  }

  if (picked.length > 0) {
    return picked.join('\n');
  }

  return lines.slice(-2).map((l) => l.slice(0, 220)).join('\n');
}

function classifyMemoryCategory(text: string): MemorySuggestion['category'] {
  if (/指派|转派|转给|复测|前端|后端|产品|测试|抄送/.test(text)) return 'routing';
  if (/发版|发布|部署|回滚|容器|端口|maven|构建|打包|start\.sh|nginx|pm2/i.test(text)) return 'deploy';
  if (/sql|ddl|数据库|分支|worktree|单测|测试|提交|commit|push/i.test(text)) return 'code';
  if (/解决|关闭|流转|备注|禅道|审批|确认/.test(text)) return 'workflow';
  return 'general';
}

function normalizeForDedup(s: string): string {
  return s
    .toLowerCase()
    .replace(/^[-*•\d.)\s]+/, '')
    .replace(/[\s，。、；;：:！!？?'"`]+/g, '');
}

export function isDuplicateMemoryRule(rule: string, existingMemory = '', existingSuggestions: string[] = []): boolean {
  const norm = normalizeForDedup(rule);
  if (!norm || norm.length < 6) return true;

  const existingLines = existingMemory
    .split(/\r?\n/)
    .map((l) => normalizeForDedup(l))
    .filter(Boolean);
  for (const line of existingLines) {
    if (line === norm || line.includes(norm) || norm.includes(line)) return true;
  }

  for (const s of existingSuggestions) {
    const ns = normalizeForDedup(s);
    if (ns && (ns === norm || ns.includes(norm) || norm.includes(ns))) return true;
  }
  return false;
}

const PREFERENCE_SENTENCE_RES: Array<{ re: RegExp; reason: string }> = [
  { re: /^(?:请)?记住[：:，,\s]*(.+)$/, reason: '你在对话中明确要求记住该习惯' },
  { re: /^(?:以后|今后|后续|每次|下次|默认)([^。！？\n]{5,120})/, reason: '检测到你在对话中约定了长期默认习惯' },
  { re: /^(?:不要|别|禁止|严禁|切忌)([^。！？\n]{5,100})/, reason: '检测到你在对话中指出了操作禁区' },
  { re: /^(?:必须|一定要|务必|先问我|先确认)([^。！？\n]{5,100})/, reason: '检测到你在对话中提出了强制前置约束' },
  { re: /((?:前端|后端|产品|测试|运维|移动端)[^。！？\n]{2,40}(?:转给|指派给|交给|找)[^。！？\n]{1,30})/, reason: '检测到团队分工指派偏好' },
];

/**
 * Extract clean, non-duplicate, reusable preference candidates from a user's
 * follow-up chat message or approval rejection/decision note.
 */
export function extractMemoryCandidatesFromText(
  text: string,
  options: {
    source: 'user_message' | 'approval_note';
    existingMemory?: string;
    existingSuggestionRules?: string[];
  },
): ExtractedMemoryCandidate[] {
  const clean = (text || '').trim();
  if (clean.length < 6 || clean.length > 600) return [];

  const segments = clean
    .split(/[\r\n。！？；;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6 && s.length <= 140);

  const out: ExtractedMemoryCandidate[] = [];
  const existingPool = [...(options.existingSuggestionRules || [])];

  for (const seg of segments) {
    // Skip questions or purely one-off greetings
    if (/[？?]$/.test(seg) || /^(你好|谢谢|ok|好的|继续|可以)$/i.test(seg)) continue;

    let matchedRule = '';
    let matchedReason = '';

    for (const { re, reason } of PREFERENCE_SENTENCE_RES) {
      const m = seg.match(re);
      if (m) {
        matchedRule = (m[0] || m[1] || '').replace(/^(?:请)?记住[：:，,\s]*/, '').trim();
        matchedReason = options.source === 'approval_note' ? '从审批指示中自动提炼' : reason;
        break;
      }
    }

    // For approval rejection notes, even short imperative guidance is often a reusable rule
    if (!matchedRule && options.source === 'approval_note' && seg.length >= 8 && /(不要|先|仅|只|转给|指派|必须|跳过)/.test(seg)) {
      matchedRule = seg;
      matchedReason = '从人工审批反馈中自动提炼';
    }

    if (!matchedRule || matchedRule.length < 6) continue;
    if (isDuplicateMemoryRule(matchedRule, options.existingMemory, existingPool)) continue;

    existingPool.push(matchedRule);
    out.push({
      rule: matchedRule,
      category: classifyMemoryCategory(matchedRule),
      reason: matchedReason,
    });
    if (out.length >= 2) break;
  }

  return out;
}

export function appendRuleToAgentMemory(existingMemory: string | undefined, rule: string): string {
  const cleanRule = rule.trim().replace(/^[-*•]\s*/, '');
  if (!cleanRule) return existingMemory || '';
  const base = (existingMemory || '').trimEnd();
  if (isDuplicateMemoryRule(cleanRule, base)) return base;
  return base ? `${base}\n- ${cleanRule}` : `- ${cleanRule}`;
}
