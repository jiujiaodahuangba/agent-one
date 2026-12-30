import {
  ApprovalKind,
  AutonomyLevel,
  DispatchMode,
  ImpactAnalysisResult,
  PolicyEvaluationResult,
  RiskSignal,
  RoutePolicyRule,
  SafetyGates,
} from './types';

export const DEFAULT_SAFETY_GATES: SafetyGates = {
  requireApprovalOnSqlOrConfig: true,
  multiServiceMode: 'require-approval',
  allowAutoAssignByRole: true,
  allowAutoResolve: true,
  requireDeployBeforeAutoResolve: true,
  onDeployFailure: 'return-logs-to-agent',
  maxDeployRetriesPerTask: 2,
  blockUnmergedWorktreeDeploy: true,
};

export function resolveEffectiveGates(
  globalGates: SafetyGates,
  override?: Partial<SafetyGates>,
): SafetyGates {
  return {
    ...DEFAULT_SAFETY_GATES,
    ...globalGates,
    ...(override || {}),
  };
}

/**
 * Strict AND semantics: global master switch AND rule-level switch must both be enabled.
 */
export function shouldAutoTriggerRule(
  globalAllowAutonomous: boolean,
  rule?: Pick<RoutePolicyRule, 'enabled' | 'autoTriggerOnNewIssue'> | null,
): boolean {
  if (!globalAllowAutonomous) return false;
  if (!rule || !rule.enabled) return false;
  return Boolean(rule.autoTriggerOnNewIssue);
}

const SQL_OR_DDL_PATH_RE =
  /(^|\/)([^/]*\.(sql|ddl|liquibase\.xml)|migrations?\/|flyway\/|db\/migration\/)/i;

const SENSITIVE_CONFIG_PATH_RE =
  /(^|\/)(\.env(\.[^/]+)?|application(-[^/]+)?\.(ya?ml|properties)|bootstrap(-[^/]+)?\.(ya?ml|properties)|nginx\.conf|docker-compose[^/]*\.ya?ml|Dockerfile[^/]*|pom\.xml)$/i;

export function isSqlOrDdlFile(filePath: string): boolean {
  const norm = (filePath || '').replace(/\\/g, '/').trim();
  return SQL_OR_DDL_PATH_RE.test(norm);
}

export function isSensitiveConfigFile(filePath: string): boolean {
  const norm = (filePath || '').replace(/\\/g, '/').trim();
  return SENSITIVE_CONFIG_PATH_RE.test(norm);
}

export function isDocsOrCommentsOnlyFile(filePath: string): boolean {
  const norm = (filePath || '').replace(/\\/g, '/').trim().toLowerCase();
  if (!norm) return true;
  if (/\.(md|mdx|txt|rst|adoc|png|jpe?g|gif|svg|webp|ico)$/i.test(norm)) return true;
  if (/^(docs?|documentation)\//i.test(norm)) return true;
  return false;
}

export function detectRiskSignals(params: {
  changedFiles: string[];
  deployableServiceCount: number;
  sharedLibraryChanged?: boolean;
  dirtyUnrelatedFiles?: boolean;
  isUnmergedWorktree?: boolean;
  hasCycle?: boolean;
}): RiskSignal[] {
  const signals = new Set<RiskSignal>();
  for (const raw of params.changedFiles || []) {
    const f = (raw || '').replace(/\\/g, '/');
    if (isSqlOrDdlFile(f)) {
      signals.add('sql_or_ddl_changed');
    } else if (isSensitiveConfigFile(f)) {
      signals.add('config_or_env_changed');
    }
  }
  if (params.deployableServiceCount >= 2) {
    signals.add('multi_service_impact');
  }
  if (params.sharedLibraryChanged) {
    signals.add('shared_library_changed');
  }
  if (params.dirtyUnrelatedFiles) {
    signals.add('dirty_unrelated_files');
  }
  if (params.isUnmergedWorktree) {
    signals.add('unmerged_worktree_branch');
  }
  if (params.hasCycle) {
    signals.add('dependency_cycle');
  }
  return Array.from(signals);
}

export type GatedWriteTool =
  | 'workspace_commit_push'
  | 'workspace_integrate_branch'
  | 'deploy_run'
  | 'deploy_run_plan'
  | 'deploy_rollback'
  | 'issue_resolve'
  | 'issue_assign';

export interface PolicyEvaluationInput {
  tool: GatedWriteTool;
  globalAllowAutonomous: boolean;
  autonomyLevel: AutonomyLevel;
  workMode?: DispatchMode;
  gates: SafetyGates;
  hasValidApprovalToken: boolean;
  /** Number of deploy retries already attempted in this task */
  deployRetriesUsed?: number;
  /** Optional fresh impact analysis for git/deploy operations */
  impact?: Pick<ImpactAnalysisResult, 'riskSignals' | 'impactedServices' | 'hasCycle'>;
  /** Explicit changed files passed to workspace_commit_push */
  explicitFiles?: string[];
  /** Target services count (defaults to 1 or impact count) */
  targetServiceCount?: number;
  /** True when the current workspace is a detached/unmerged worktree branch */
  isWorktreeBranch?: boolean;
  /** True when issue_assign is invoked via --role / role auto-routing */
  isRoleBasedAssign?: boolean;
  /** True when workspace_commit_push / current-branch deploy detects unrelated pre-existing dirty files */
  hasDirtyUnrelatedFiles?: boolean;
  /** True when latest deployment for any deployed service in this task ended in failed state */
  hasUnresolvedDeployFailure?: boolean;
  /** True when task committed code for a deployable service without any successful deployment yet */
  hasUndeployedCodeChanges?: boolean;
}

function mapToolToApprovalKind(
  tool: GatedWriteTool,
  multiServiceOrSharedLib: boolean,
): ApprovalKind {
  if (tool === 'workspace_commit_push' || tool === 'workspace_integrate_branch') return 'git-push';
  if (tool === 'deploy_rollback') return 'rollback';
  if (tool === 'deploy_run' || tool === 'deploy_run_plan') {
    return multiServiceOrSharedLib ? 'multi-service-deploy' : 'deploy';
  }
  return 'handoff';
}

export function resolveWriteToolApprovalKind(params: {
  tool: GatedWriteTool;
  targetServiceCount?: number;
  impact?: Pick<ImpactAnalysisResult, 'riskSignals' | 'impactedServices'>;
}): ApprovalKind {
  const deployableCount =
    params.targetServiceCount ??
    (params.impact ? params.impact.impactedServices.filter((s) => s.needsDeploy).length : 1);
  const hasSharedLib = Boolean(params.impact?.riskSignals?.includes('shared_library_changed'));
  const hasMultiSignal = Boolean(params.impact?.riskSignals?.includes('multi_service_impact'));
  return mapToolToApprovalKind(
    params.tool,
    deployableCount >= 2 || hasSharedLib || hasMultiSignal,
  );
}

/**
 * Hard PolicyGate decision engine enforced by Agenti MCP Server on every write tool.
 */
export function evaluatePolicyGate(input: PolicyEvaluationInput): PolicyEvaluationResult {
  const {
    tool,
    globalAllowAutonomous,
    autonomyLevel,
    workMode,
    gates,
    hasValidApprovalToken,
    deployRetriesUsed = 0,
    impact,
    explicitFiles = [],
    targetServiceCount,
    isWorktreeBranch = false,
    isRoleBasedAssign = false,
    hasDirtyUnrelatedFiles = false,
    hasUnresolvedDeployFailure = false,
    hasUndeployedCodeChanges = false,
  } = input;

  const isDeployTool = tool === 'deploy_run' || tool === 'deploy_run_plan';
  const isGitWriteTool = tool === 'workspace_commit_push' || tool === 'workspace_integrate_branch';

  // Merge risk signals from impact analysis and explicit files
  const combinedSignals = new Set<RiskSignal>(impact?.riskSignals || []);
  for (const f of explicitFiles) {
    if (isSqlOrDdlFile(f)) combinedSignals.add('sql_or_ddl_changed');
    if (isSensitiveConfigFile(f)) combinedSignals.add('config_or_env_changed');
  }
  const deployableCount =
    targetServiceCount ??
    (impact ? impact.impactedServices.filter((s) => s.needsDeploy).length : 1);
  if (deployableCount >= 2) {
    combinedSignals.add('multi_service_impact');
  }
  if (isWorktreeBranch && isDeployTool) {
    combinedSignals.add('unmerged_worktree_branch');
  }
  if (impact?.hasCycle) {
    combinedSignals.add('dependency_cycle');
  }
  if (hasDirtyUnrelatedFiles) {
    combinedSignals.add('dirty_unrelated_files');
  }
  if (hasUnresolvedDeployFailure) {
    combinedSignals.add('unresolved_deploy_failure');
  }
  if (hasUndeployedCodeChanges) {
    combinedSignals.add('undeployed_code_changes');
  }
  const riskSignals = Array.from(combinedSignals);
  const approvalKind = mapToolToApprovalKind(
    tool,
    deployableCount >= 2 ||
      combinedSignals.has('multi_service_impact') ||
      combinedSignals.has('shared_library_changed'),
  );

  // 1. analyze-only is always a hard deny (even approval tokens cannot bypass read-only mode)
  if (autonomyLevel === 'analyze-only' || workMode === 'analyze-only') {
    return {
      decision: 'deny',
      reason: '当前任务处于「仅分析定位 (analyze-only)」模式，禁止执行代码推送、发布、回滚或缺陷流转操作。',
      riskSignals,
    };
  }

  // 2. Hard safety circuit breakers (apply even before checking autonomy level)
  if (isDeployTool) {
    if (gates.blockUnmergedWorktreeDeploy && isWorktreeBranch) {
      if (!hasValidApprovalToken) {
        return {
          decision: 'require_approval',
          approvalKind,
          reason: '当前处于未合入基线的独立 Worktree 分支，请先调用 workspace_integrate_branch 合入测试基线分支，或经人工审批确认后发布。',
          riskSignals,
        };
      }
    }
    if (combinedSignals.has('dependency_cycle')) {
      return {
        decision: 'deny',
        reason: '检测到服务依赖环（dependency_cycle），请先人工排查依赖关系后再执行发布。',
        riskSignals,
      };
    }
    const maxRetries = Math.max(0, Number(gates.maxDeployRetriesPerTask) || 0);
    if (deployRetriesUsed > maxRetries && !hasValidApprovalToken) {
      return {
        decision: 'require_approval',
        approvalKind,
        reason: `当前任务自动发版重试次数已达上限（${maxRetries} 次），需人工介入确认后再继续发布。`,
        riskSignals,
      };
    }
  }

  // 2b. Closure integrity guards for issue_resolve (prevent hallucinated auto-close)
  if (tool === 'issue_resolve' && !hasValidApprovalToken) {
    if (combinedSignals.has('unresolved_deploy_failure')) {
      return {
        decision: 'require_approval',
        approvalKind: 'handoff',
        reason: '检测到本任务最近一次服务发布处于失败状态，禁止自动标记缺陷已解决，请先修复并重新发布成功或经人工确认。',
        riskSignals,
      };
    }
    if (
      gates.requireDeployBeforeAutoResolve !== false &&
      combinedSignals.has('undeployed_code_changes')
    ) {
      return {
        decision: 'require_approval',
        approvalKind: 'handoff',
        reason: '已提交可部署服务的代码改动但尚未成功发布至测试环境，请先执行发版验证或由人工确认直接标记解决。',
        riskSignals,
      };
    }
  }

  // 3. Valid one-time scoped approvalToken satisfies human approval gates
  if (hasValidApprovalToken) {
    return {
      decision: 'allow',
      reason: '已验证一次性人工审批令牌，放行本次操作。',
      riskSignals,
    };
  }

  // 4. Global master kill switch downgrades autonomous writes to require_approval
  if (!globalAllowAutonomous) {
    return {
      decision: 'require_approval',
      approvalKind,
      reason: '全局「自主闭环执行」总开关已关闭，所有写操作需先经人工审批确认。',
      riskSignals,
    };
  }

  // 5. Rollback always requires approval unless explicitly approved
  if (tool === 'deploy_rollback') {
    if (gates.onDeployFailure === 'auto-rollback' && autonomyLevel === 'full-auto') {
      return {
        decision: 'allow',
        reason: '已启用发版失败自动回滚策略，放行回滚操作。',
        riskSignals,
      };
    }
    return {
      decision: 'require_approval',
      approvalKind: 'rollback',
      reason: '回滚线上/测试环境服务属于高风险操作，需人工审批确认。',
      riskSignals,
    };
  }

  // 6. Autonomy level matrix
  if (autonomyLevel === 'approve-before-push') {
    return {
      decision: 'require_approval',
      approvalKind,
      reason: '当前策略为「修完待审 (approve-before-push)」，提交推送、合入分支、发布与缺陷流转均需先由人工确认。',
      riskSignals,
    };
  }

  if (autonomyLevel === 'approve-before-release') {
    if (isDeployTool) {
      return {
        decision: 'require_approval',
        approvalKind,
        reason: '当前策略为「发版前确认 (approve-before-release)」，请人工确认构建与发布计划。',
        riskSignals,
      };
    }
    if (isGitWriteTool) {
      if (
        gates.requireApprovalOnSqlOrConfig &&
        (combinedSignals.has('sql_or_ddl_changed') || combinedSignals.has('config_or_env_changed'))
      ) {
        return {
          decision: 'require_approval',
          approvalKind,
          reason: '检测到 SQL/DDL 或敏感配置文件改动，触发安全门禁，需人工确认后再推送/合入。',
          riskSignals,
        };
      }
      if (combinedSignals.has('dirty_unrelated_files')) {
        return {
          decision: 'require_approval',
          approvalKind,
          reason: '工作区检测到与本缺陷无关的既有脏文件，需人工确认提交/合入清单。',
          riskSignals,
        };
      }
      return { decision: 'allow', reason: '符合 approve-before-release 策略，放行代码提交与分支集成。', riskSignals };
    }
    if (tool === 'issue_resolve' && !gates.allowAutoResolve) {
      return {
        decision: 'require_approval',
        approvalKind: 'handoff',
        reason: '策略未开启自动标记解决（allowAutoResolve=false），需人工确认流转备注。',
        riskSignals,
      };
    }
    if (tool === 'issue_assign' && isRoleBasedAssign && !gates.allowAutoAssignByRole) {
      return {
        decision: 'require_approval',
        approvalKind: 'handoff',
        reason: '策略未开启自动按分工转派（allowAutoAssignByRole=false），需人工确认指派对象。',
        riskSignals,
      };
    }
    return { decision: 'allow', reason: '符合策略门禁要求，放行流转操作。', riskSignals };
  }

  // 7. full-auto with fine-grained safety gates
  if (
    gates.requireApprovalOnSqlOrConfig &&
    (isGitWriteTool || isDeployTool) &&
    (combinedSignals.has('sql_or_ddl_changed') || combinedSignals.has('config_or_env_changed'))
  ) {
    return {
      decision: 'require_approval',
      approvalKind,
      reason: '检测到 SQL/DDL 或敏感配置文件改动，触发安全门禁，需人工审批后继续。',
      riskSignals,
    };
  }

  if (
    isDeployTool &&
    gates.multiServiceMode === 'require-approval' &&
    (combinedSignals.has('multi_service_impact') || combinedSignals.has('shared_library_changed'))
  ) {
    return {
      decision: 'require_approval',
      approvalKind: 'multi-service-deploy',
      reason: '改动影响多个服务或公共基座库，按多服务门禁策略需人工审批拓扑发布顺序。',
      riskSignals,
    };
  }

  if ((isGitWriteTool || isDeployTool) && combinedSignals.has('dirty_unrelated_files')) {
    return {
      decision: 'require_approval',
      approvalKind: isDeployTool ? approvalKind : 'git-push',
      reason: isDeployTool
        ? '当前工作区存在与本缺陷无关的未提交脏文件（可能被一并打包进测试产物），需人工确认后再发布。'
        : '工作区检测到与本缺陷无关的脏文件改动，需人工确认提交文件清单。',
      riskSignals,
    };
  }

  if (tool === 'issue_resolve' && !gates.allowAutoResolve) {
    return {
      decision: 'require_approval',
      approvalKind: 'handoff',
      reason: '策略关闭了自动标记解决（allowAutoResolve=false），需人工确认流转备注。',
      riskSignals,
    };
  }

  if (tool === 'issue_assign' && isRoleBasedAssign && !gates.allowAutoAssignByRole) {
    return {
      decision: 'require_approval',
      approvalKind: 'handoff',
      reason: '策略关闭了自动按分工转派（allowAutoAssignByRole=false），需人工确认转派对象。',
      riskSignals,
    };
  }

  return {
    decision: 'allow',
    reason: '满足全自动闭环（full-auto）与全部安全门禁校验，自动放行。',
    riskSignals,
  };
}
