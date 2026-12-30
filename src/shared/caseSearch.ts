import type {
  CaseSearchHit,
  DeliveryTask,
  IssueTimelineEvent,
  ServiceAsset,
} from './types';

/**
 * Lightweight hybrid tokenizer (CJK bigrams + camelCase/snake_case code identifiers)
 * for zero-dependency BM25 episodic case search over local task history.
 */
export function tokenizeCaseText(raw: string): string[] {
  const text = (raw || '').trim();
  if (!text) return [];
  const tokens: string[] = [];

  // 1. Extract code identifiers, paths, error classes, and split camelCase/snake_case
  const asciiParts = text.match(/[A-Za-z0-9_./:-]{2,}/g) || [];
  for (const rawPart of asciiParts) {
    const lower = rawPart.toLowerCase();
    if (lower.length >= 2) tokens.push(lower);
    // Split camelCase and path/symbol delimiters
    const subParts = rawPart
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .split(/[._/:\-\s]+/)
      .map((s) => s.toLowerCase())
      .filter((s) => s.length >= 2);
    for (const sp of subParts) {
      if (sp !== lower) tokens.push(sp);
    }
  }

  // 2. Extract CJK bigrams & runs
  const cjkRuns = text.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.push(run.slice(i, i + 2));
    }
  }

  return tokens;
}

interface IndexedCaseDoc {
  task: DeliveryTask;
  serviceName?: string;
  changedFiles: string[];
  summary: string;
  resolvedAt: string;
  termFreqs: Map<string, number>;
  docLen: number;
}

function addWeightedTerms(tf: Map<string, number>, text: string, weight: number): number {
  const toks = tokenizeCaseText(text);
  for (const tok of toks) {
    tf.set(tok, (tf.get(tok) || 0) + weight);
  }
  return toks.length * weight;
}

export function searchSimilarHistoricalCases(params: {
  query: string;
  tasks: DeliveryTask[];
  issueEvents?: Record<string, IssueTimelineEvent[]>;
  services?: ServiceAsset[];
  serviceFilter?: string;
  excludeIssueKey?: string;
  limit?: number;
  minScore?: number;
}): CaseSearchHit[] {
  const queryTokens = Array.from(new Set(tokenizeCaseText(params.query)));
  if (queryTokens.length === 0) return [];

  const serviceById = new Map((params.services || []).map((s) => [s.id, s]));
  const svcFilterNorm = (params.serviceFilter || '').trim().toLowerCase();

  // Build candidate documents from finished/resolved tasks with real outcomes
  const docs: IndexedCaseDoc[] = [];
  const seenIssueKeys = new Set<string>();

  for (const task of params.tasks) {
    if (!task.issueKey || task.issueKey.startsWith('chat:')) continue;
    if (params.excludeIssueKey && task.issueKey === params.excludeIssueKey) continue;
    if (task.status !== 'completed' && !task.hasCommittedCode && !task.integratedIntoBranch) {
      continue;
    }

    const svc = task.primaryServiceId ? serviceById.get(task.primaryServiceId) : undefined;
    const serviceName = svc?.displayName || svc?.name;
    if (
      svcFilterNorm &&
      !(
        (svc?.id || '').toLowerCase() === svcFilterNorm ||
        (svc?.name || '').toLowerCase() === svcFilterNorm ||
        (serviceName || '').toLowerCase().includes(svcFilterNorm)
      )
    ) {
      continue;
    }

    // Deduplicate to latest completed task per issueKey
    if (seenIssueKeys.has(task.issueKey)) continue;
    seenIssueKeys.add(task.issueKey);

    const events = params.issueEvents?.[task.issueKey] || [];
    const fileSet = new Set<string>();
    let resolveComment = '';
    for (const ev of events) {
      if (ev.kind === 'commit_push' && ev.status === 'success') {
        for (const f of ev.meta?.files || []) fileSet.add(f);
      }
      if (ev.kind === 'resolve' && ev.status === 'success' && ev.summary) {
        resolveComment = ev.summary;
      }
    }
    for (const imp of task.impact?.impactedServices || []) {
      for (const f of imp.directChangedFiles || []) fileSet.add(f);
    }

    const changedFiles = Array.from(fileSet).slice(0, 12);
    const lastAssistant = [...(task.messages || [])]
      .reverse()
      .find((m) => m.role === 'assistant' && m.text.trim())?.text;
    const summary = (
      resolveComment ||
      task.triageVerdict?.rootCause ||
      task.summary ||
      lastAssistant ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 320);

    if (!summary && changedFiles.length === 0) continue;

    const tf = new Map<string, number>();
    let docLen = 0;
    docLen += addWeightedTerms(tf, task.issueTitle || '', 3);
    docLen += addWeightedTerms(tf, serviceName || '', 2.5);
    docLen += addWeightedTerms(tf, changedFiles.join(' '), 2);
    docLen += addWeightedTerms(tf, summary, 1.5);
    if (docLen === 0) continue;

    docs.push({
      task,
      serviceName,
      changedFiles,
      summary,
      resolvedAt: task.updatedAt || task.createdAt,
      termFreqs: tf,
      docLen,
    });
  }

  if (docs.length === 0) return [];

  const N = docs.length;
  const avgDocLen = docs.reduce((acc, d) => acc + d.docLen, 0) / N || 1;
  const df = new Map<string, number>();
  for (const tok of queryTokens) {
    let count = 0;
    for (const d of docs) {
      if (d.termFreqs.has(tok)) count += 1;
    }
    df.set(tok, count);
  }

  const k1 = 1.4;
  const b = 0.65;
  const minScore = params.minScore ?? 1.2;
  const limit = Math.max(1, Math.min(params.limit ?? 5, 15));

  const scored: CaseSearchHit[] = [];
  for (const d of docs) {
    let score = 0;
    for (const tok of queryTokens) {
      const f = d.termFreqs.get(tok) || 0;
      if (f <= 0) continue;
      const docFreq = df.get(tok) || 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (d.docLen / avgDocLen))));
    }
    if (score >= minScore) {
      scored.push({
        taskId: d.task.id,
        issueKey: d.task.issueKey,
        externalId: d.task.externalId,
        issueTitle: d.task.issueTitle,
        serviceName: d.serviceName,
        score: Number(score.toFixed(2)),
        changedFiles: d.changedFiles,
        summary: d.summary,
        resolvedAt: d.resolvedAt,
      });
    }
  }

  return scored.sort((a, bHit) => bHit.score - a.score).slice(0, limit);
}
