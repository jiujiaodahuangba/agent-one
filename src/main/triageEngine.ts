import path from 'node:path';
import { isIssueOpen } from '../shared/issueFilters';
import type {
  AppConfig,
  AutonomyLevel,
  DispatchMode,
  IssueDetail,
  IssueItem,
  RoutePolicyRule,
  ServiceAsset,
} from '../shared/types';

export interface TriageDecision {
  shouldDispatch: boolean;
  confidence: 'high' | 'medium' | 'low';
  matchedRule?: RoutePolicyRule;
  matchedService?: ServiceAsset;
  repoPath?: string;
  workMode: DispatchMode;
  autonomyLevel: AutonomyLevel;
  reason: string;
}

const AMBIGUOUS_OR_PRODUCT_KEYWORDS = [
  '需求确认',
  '需求变更',
  '原型',
  '设计稿',
  'ui走查',
  '待确认',
  '讨论',
  '评估',
  '调研',
  '方案评审',
  '生产环境',
  '线上数据',
  '删库',
  '数据迁移',
  '全量清洗',
];

function tokenizeServiceHints(svc: ServiceAsset): string[] {
  const hints = new Set<string>();
  const push = (raw?: string) => {
    const clean = (raw || '').trim().toLowerCase();
    if (clean.length >= 2) hints.add(clean);
    for (const part of clean.split(/[-_./\\\s,，]+/)) {
      if (part.length >= 3) hints.add(part);
    }
  };
  push(svc.name);
  push(svc.displayName);
  push(svc.build.subModule);
  if (svc.build.repoPath) {
    push(path.basename(svc.build.repoPath));
  }
  for (const kw of svc.matchKeywords || []) {
    push(kw);
  }
  return Array.from(hints);
}

export function matchRuleForIssueConfig(
  issue: IssueItem,
  rules: RoutePolicyRule[],
): RoutePolicyRule | undefined {
  const haystack = [
    issue.title,
    issue.projectName,
    issue.moduleTitle || '',
    ...(issue.labels || []),
  ]
    .join(' ')
    .toLowerCase();

  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (rule.sourceId && rule.sourceId !== issue.sourceId) continue;
    const kws = (rule.keywords || '')
      .split(/[,，\n]/)
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);
    if (kws.length === 0 || kws.some((kw) => haystack.includes(kw))) {
      return rule;
    }
  }
  return undefined;
}

/**
 * Deterministic proactive triage engine for incoming issues:
 * - Clear match (explicit rule or high-confidence service match) -> dispatch with effective autonomy level
 * - Ambiguous / vague / high-risk product-confirmation issue -> safely downgrade to analyze-only
 * - No repo configured at all -> skip cleanly
 */
export function triageIncomingIssue(
  issue: IssueItem,
  config: AppConfig,
  detail?: IssueDetail,
): TriageDecision {
  const defaultMode: DispatchMode = config.dispatch.defaultMode || 'worktree-fix';
  const defaultAutonomy: AutonomyLevel = config.policy.defaultAutonomyLevel || 'approve-before-release';

  if (!isIssueOpen(issue)) {
    return {
      shouldDispatch: false,
      confidence: 'low',
      workMode: 'analyze-only',
      autonomyLevel: 'analyze-only',
      reason: `缺陷当前状态为 ${issue.status}（非活跃），跳过自动分诊`,
    };
  }

  const rule = matchRuleForIssueConfig(issue, config.rules);
  const autoTriageEnabled = Boolean(config.autonomy?.autoTriageNewIssues);
  const ruleTriggers = Boolean(
    config.policy.allowAutonomousExecution && rule?.enabled && rule.autoTriggerOnNewIssue,
  );

  if (!ruleTriggers && !autoTriageEnabled) {
    return {
      shouldDispatch: false,
      confidence: 'low',
      matchedRule: rule,
      workMode: defaultMode,
      autonomyLevel: defaultAutonomy,
      reason: '未开启「新缺陷自动分诊」且未命中自动触发路由规则',
    };
  }

  const detailDesc = (detail?.descriptionText || issue.description || '').trim();
  const activityText = (detail?.activities || [])
    .slice(-6)
    .map((a) => `${a.summary || ''} ${a.comment || ''}`)
    .join(' ');
  const attachmentText = (detail?.attachments || []).map((a) => a.title || '').join(' ');
  const hasScreenshots = Boolean(detail?.attachments?.some((a) => a.isImage));

  const haystack = [
    issue.title || '',
    detailDesc,
    activityText,
    attachmentText,
    issue.projectName || '',
    issue.moduleTitle || '',
    ...(issue.labels || []),
  ]
    .join(' ')
    .toLowerCase();

  const hitAmbiguousKeyword = AMBIGUOUS_OR_PRODUCT_KEYWORDS.find((kw) => haystack.includes(kw));
  const titleLen = (issue.title || '').trim().length;
  const descLen = detailDesc.length;
  const isVague =
    titleLen < 8 && descLen < 20 && !(issue.moduleTitle || '').trim() && !hasScreenshots;

  // 1. Explicit rule match
  if (rule) {
    const primarySvc = rule.primaryServiceId
      ? config.services.find((s) => s.id === rule.primaryServiceId && s.enabled !== false)
      : undefined;
    const repoPath =
      primarySvc?.build.repoPath?.trim() ||
      rule.repoPath?.trim() ||
      config.dispatch.defaultRepoPath?.trim() ||
      '';
    if (!repoPath) {
      return {
        shouldDispatch: false,
        confidence: 'low',
        matchedRule: rule,
        workMode: 'analyze-only',
        autonomyLevel: 'analyze-only',
        reason: `命中规则「${rule.name}」，但未绑定本地代码仓库路径`,
      };
    }

    const canEdit =
      config.policy.allowAutonomousExecution &&
      rule.autonomyLevel !== 'analyze-only' &&
      rule.workMode !== 'analyze-only' &&
      !hitAmbiguousKeyword &&
      !isVague;

    const workMode: DispatchMode = canEdit ? rule.workMode || defaultMode : 'analyze-only';
    const autonomyLevel: AutonomyLevel = canEdit
      ? rule.autonomyLevel || defaultAutonomy
      : 'analyze-only';

    return {
      shouldDispatch: true,
      confidence: 'high',
      matchedRule: rule,
      matchedService: primarySvc,
      repoPath,
      workMode,
      autonomyLevel,
      reason: canEdit
        ? `命中路由规则「${rule.name}」${primarySvc ? `（服务 ${primarySvc.name}）` : ''}，按「${autonomyLevel}」自动接单`
        : `命中路由规则「${rule.name}」，但${hitAmbiguousKeyword ? `含高风险/待确认词「${hitAmbiguousKeyword}」` : isVague ? '描述过短模糊' : '当前策略为只读'}，自动降级为只读研判`,
    };
  }

  // 2. Auto-match against discovered ServiceAssets (zero manual route rules required!)
  const enabledServices = config.services.filter(
    (s) => s.enabled !== false && Boolean(s.build.repoPath?.trim()),
  );
  let bestSvc: ServiceAsset | undefined;
  let bestScore = 0;
  let matchedHint = '';

  for (const svc of enabledServices) {
    const explicitKws = new Set(
      (svc.matchKeywords || []).map((k) => k.trim().toLowerCase()).filter((k) => k.length >= 2),
    );
    const hints = tokenizeServiceHints(svc);
    let score = 0;
    let topHint = '';
    for (const h of hints) {
      if (haystack.includes(h)) {
        const isExactName =
          h === svc.name.toLowerCase() || h === (svc.displayName || '').toLowerCase();
        const isExplicitKw = explicitKws.has(h);
        const hasCjk = /[\u4e00-\u9fff]/.test(h);
        const weight = isExactName ? 4 : isExplicitKw ? 3 : hasCjk || h.length >= 4 ? 2 : 1;
        score += weight;
        if (!topHint || weight >= 3) {
          topHint = h;
        }
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestSvc = svc;
      matchedHint = topHint;
    }
  }

  if (bestSvc && bestScore >= 2) {
    const canEdit =
      config.policy.allowAutonomousExecution &&
      defaultAutonomy !== 'analyze-only' &&
      defaultMode !== 'analyze-only' &&
      !hitAmbiguousKeyword &&
      !isVague;

    return {
      shouldDispatch: true,
      confidence: bestScore >= 4 ? 'high' : 'medium',
      matchedService: bestSvc,
      repoPath: bestSvc.build.repoPath.trim(),
      workMode: canEdit ? defaultMode : 'analyze-only',
      autonomyLevel: canEdit ? defaultAutonomy : 'analyze-only',
      reason: canEdit
        ? `自动匹配到服务「${bestSvc.name}」（关键词 ${matchedHint}），按全局「${defaultAutonomy}」自动接单`
        : `自动匹配到服务「${bestSvc.name}」，但${hitAmbiguousKeyword ? `含待确认词「${hitAmbiguousKeyword}」` : isVague ? '信息模糊' : '当前为只读/未放权状态'}，先执行只读根因研判`,
    };
  }

  // 3. Fallback: defaultRepoPath or first service repo -> always safe analyze-only initial triage
  const fallbackRepo =
    config.dispatch.defaultRepoPath?.trim() || enabledServices[0]?.build.repoPath?.trim() || '';
  if (!fallbackRepo) {
    return {
      shouldDispatch: false,
      confidence: 'low',
      workMode: 'analyze-only',
      autonomyLevel: 'analyze-only',
      reason: '尚未配置任何本地项目仓库目录，无法自动分诊',
    };
  }

  return {
    shouldDispatch: true,
    confidence: 'low',
    repoPath: fallbackRepo,
    workMode: 'analyze-only',
    autonomyLevel: 'analyze-only',
    reason: '未明确命中单个微服务，已自动启动「只读研判」进行初诊定位，待人工确认后修改',
  };
}
