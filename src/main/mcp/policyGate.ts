import crypto from 'node:crypto';
import {
  evaluatePolicyGate,
  resolveWriteToolApprovalKind,
  type GatedWriteTool,
} from '../../shared/policy';
import type {
  ApprovalKind,
  ApprovalOption,
  ApprovalPreview,
  ApprovalRecord,
  AutonomyLevel,
  DispatchMode,
  ImpactAnalysisResult,
  PolicyEvaluationResult,
  SafetyGates,
} from '../../shared/types';

export interface IssuedApprovalToken {
  approvalId: string;
  taskId: string;
  kind: ApprovalKind;
  targetDigest: string;
  token: string;
  expiresAtMs: number;
  consumed: boolean;
}

const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export function computeTargetDigest(payload: unknown): string {
  const canonical = stableStringify(payload);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 24);
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

function safeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export interface PolicyGateRuntimeOptions {
  ttlMs?: number;
  onApprovalChanged?: (record: ApprovalRecord) => void;
}

/**
 * Runtime PolicyGate + scoped one-time approvalToken ledger (zero Electron deps).
 */
export class PolicyGateRuntime {
  private readonly ttlMs: number;
  private readonly records = new Map<string, ApprovalRecord>();
  private readonly tokens = new Map<string, IssuedApprovalToken>();
  private readonly onApprovalChanged?: (record: ApprovalRecord) => void;

  constructor(options: PolicyGateRuntimeOptions = {}) {
    this.ttlMs = Math.max(5_000, options.ttlMs ?? DEFAULT_APPROVAL_TTL_MS);
    this.onApprovalChanged = options.onApprovalChanged;
  }

  hydrateRecords(initial: ApprovalRecord[]): void {
    for (const r of initial || []) {
      if (r?.id) this.records.set(r.id, r);
    }
  }

  listApprovals(): ApprovalRecord[] {
    return Array.from(this.records.values()).sort((a, b) =>
      (b.createdAt || '').localeCompare(a.createdAt || ''),
    );
  }

  getApproval(approvalId: string): ApprovalRecord | undefined {
    return this.records.get(approvalId);
  }

  getPendingCount(): number {
    let count = 0;
    for (const r of this.records.values()) {
      if (r.status === 'pending') count += 1;
    }
    return count;
  }

  /**
   * Verify and atomically consume a scoped one-time approvalToken.
   * Rejects tokens that are unknown, expired, already consumed, or bound to a different task/kind/targetDigest.
   */
  verifyAndConsumeToken(params: {
    token?: string;
    taskId: string;
    kind: ApprovalKind;
    targetDigest: string;
    nowMs?: number;
  }): { valid: boolean; approvalId?: string; reason?: string } {
    const raw = (params.token || '').trim();
    if (!raw) return { valid: false };

    const now = params.nowMs ?? Date.now();
    let matched: IssuedApprovalToken | undefined;
    for (const item of this.tokens.values()) {
      if (safeTokenEqual(item.token, raw)) {
        matched = item;
        break;
      }
    }

    if (!matched) {
      return { valid: false, reason: '无效的审批令牌 approvalToken' };
    }
    if (matched.consumed) {
      return { valid: false, reason: '该审批令牌已被使用并作废（一次性令牌禁止重放）' };
    }
    if (now > matched.expiresAtMs) {
      const rec = this.records.get(matched.approvalId);
      if (rec && rec.status === 'approved') {
        rec.status = 'expired';
        this.onApprovalChanged?.({ ...rec });
      }
      return { valid: false, reason: '审批令牌已过期，请重新发起人工审批' };
    }
    if (matched.taskId !== params.taskId) {
      return { valid: false, reason: '审批令牌与当前任务线程不匹配' };
    }
    if (matched.kind !== params.kind) {
      return { valid: false, reason: `审批令牌作用域不匹配（令牌类型 ${matched.kind}，请求类型 ${params.kind}）` };
    }
    if (matched.targetDigest !== params.targetDigest) {
      return {
        valid: false,
        reason: '审批令牌绑定的操作目标/参数已发生变化，请重新发起审批',
      };
    }

    matched.consumed = true;
    const rec = this.records.get(matched.approvalId);
    if (rec) {
      rec.consumed = true;
      this.onApprovalChanged?.({ ...rec });
    }
    return { valid: true, approvalId: matched.approvalId };
  }

  /**
   * Create a pending approval request (deduplicating identical pending requests for the same task+kind+targetDigest).
   */
  createApprovalRequest(params: {
    taskId: string;
    kind: ApprovalKind;
    title: string;
    reason: string;
    targetDigest: string;
    preview: ApprovalPreview;
  }): ApprovalRecord {
    for (const existing of this.records.values()) {
      if (
        existing.status === 'pending' &&
        existing.taskId === params.taskId &&
        existing.kind === params.kind &&
        existing.targetDigest === params.targetDigest
      ) {
        return existing;
      }
    }

    const now = new Date();
    const record: ApprovalRecord = {
      id: `apr-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      taskId: params.taskId,
      kind: params.kind,
      title: params.title,
      reason: params.reason,
      targetDigest: params.targetDigest,
      preview: params.preview,
      status: 'pending',
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.ttlMs).toISOString(),
      consumed: false,
    };
    this.records.set(record.id, record);
    this.onApprovalChanged?.({ ...record });
    return record;
  }

  /**
   * Attaches resolved choice options to an existing approval record without re-triggering
   * creation notifications (e.g. when extracted from the assistant message right after the tool call).
   */
  setPreviewOptions(approvalId: string, options: ApprovalOption[]): ApprovalRecord | undefined {
    const rec = this.records.get(approvalId);
    if (!rec || options.length === 0) return undefined;
    rec.preview = { ...rec.preview, options };
    return { ...rec, preview: { ...rec.preview } };
  }

  /**
   * User approves a pending request -> marks approved and mints a scoped one-time approvalToken.
   */
  approve(
    approvalId: string,
    userNote?: string,
  ): { ok: boolean; record?: ApprovalRecord; token?: string; error?: string } {
    const rec = this.records.get(approvalId);
    if (!rec) return { ok: false, error: `未找到审批记录: ${approvalId}` };
    if (rec.status !== 'pending') {
      return { ok: false, error: `审批记录当前状态为 ${rec.status}，无法重复批准` };
    }

    const nowMs = Date.now();
    rec.status = 'approved';
    rec.decidedAt = new Date(nowMs).toISOString();
    rec.expiresAt = new Date(nowMs + this.ttlMs).toISOString();
    if (userNote?.trim()) rec.userNote = userNote.trim();

    // Pure human decision requests (from agent_request_approval) do not bind to a write-tool targetDigest
    if (rec.kind === 'decision') {
      rec.consumed = true;
      this.onApprovalChanged?.({ ...rec });
      return { ok: true, record: { ...rec } };
    }

    const token = `agt_apr_${crypto.randomBytes(24).toString('base64url')}`;
    this.tokens.set(rec.id, {
      approvalId: rec.id,
      taskId: rec.taskId,
      kind: rec.kind,
      targetDigest: rec.targetDigest,
      token,
      expiresAtMs: nowMs + this.ttlMs,
      consumed: false,
    });

    this.onApprovalChanged?.({ ...rec });
    return { ok: true, record: { ...rec }, token };
  }

  /**
   * User rejects a pending request (with optional redirect note for the resumed agent).
   */
  reject(
    approvalId: string,
    userNote?: string,
  ): { ok: boolean; record?: ApprovalRecord; error?: string } {
    const rec = this.records.get(approvalId);
    if (!rec) return { ok: false, error: `未找到审批记录: ${approvalId}` };
    if (rec.status !== 'pending') {
      return { ok: false, error: `审批记录当前状态为 ${rec.status}，无法拒绝` };
    }
    rec.status = 'rejected';
    rec.decidedAt = new Date().toISOString();
    if (userNote?.trim()) rec.userNote = userNote.trim();
    this.onApprovalChanged?.({ ...rec });
    return { ok: true, record: { ...rec } };
  }

  dismiss(
    approvalId: string,
    userNote?: string,
  ): { ok: boolean; record?: ApprovalRecord; error?: string } {
    const rec = this.records.get(approvalId);
    if (!rec) return { ok: false, error: `未找到审批记录: ${approvalId}` };
    if (rec.status !== 'pending') {
      return { ok: false, error: `审批记录当前状态为 ${rec.status}，无法忽略` };
    }
    rec.status = 'expired';
    rec.decidedAt = new Date().toISOString();
    rec.userNote = userNote?.trim() || '用户已忽略，未唤醒 AI';
    this.onApprovalChanged?.({ ...rec });
    return { ok: true, record: { ...rec } };
  }

  /**
   * Expire all pending approvals belonging to a task (e.g., when remote issue is closed externally).
   */
  expireApprovalsForTask(taskId: string, reason: string): ApprovalRecord[] {
    const expired: ApprovalRecord[] = [];
    const nowIso = new Date().toISOString();
    for (const rec of this.records.values()) {
      if (rec.taskId === taskId && rec.status === 'pending') {
        rec.status = 'expired';
        rec.decidedAt = nowIso;
        if (reason.trim()) rec.userNote = reason.trim();
        this.onApprovalChanged?.({ ...rec });
        expired.push({ ...rec });
      }
    }
    return expired;
  }

  /**
   * End-to-end check for a gated MCP write tool call:
   * 1) Checks approvalToken validity if supplied (and rejects invalid/replayed tokens explicitly);
   * 2) Runs pure PolicyGate evaluation;
   * 3) If decision is `require_approval`, creates/reuses pending ApprovalRecord so caller can return `waiting_approval`.
   */
  checkWriteGate(params: {
    taskId: string;
    tool: GatedWriteTool;
    globalAllowAutonomous: boolean;
    autonomyLevel: AutonomyLevel;
    workMode?: DispatchMode;
    gates: SafetyGates;
    approvalToken?: string;
    deployRetriesUsed?: number;
    impact?: Pick<ImpactAnalysisResult, 'riskSignals' | 'impactedServices' | 'hasCycle'>;
    explicitFiles?: string[];
    targetServiceCount?: number;
    isWorktreeBranch?: boolean;
    isRoleBasedAssign?: boolean;
    hasDirtyUnrelatedFiles?: boolean;
    hasUnresolvedDeployFailure?: boolean;
    hasUndeployedCodeChanges?: boolean;
    targetPayloadForDigest: unknown;
    approvalTitle: string;
    approvalPreview: ApprovalPreview;
  }): {
    evaluation: PolicyEvaluationResult;
    approval?: ApprovalRecord;
    tokenError?: string;
  } {
    const targetDigest = computeTargetDigest({
      tool: params.tool,
      target: params.targetPayloadForDigest,
    });
    const expectedKind: ApprovalKind = resolveWriteToolApprovalKind({
      tool: params.tool,
      targetServiceCount: params.targetServiceCount,
      impact: params.impact,
    });

    let hasValidApprovalToken = false;
    if (params.approvalToken?.trim()) {
      const check = this.verifyAndConsumeToken({
        token: params.approvalToken,
        taskId: params.taskId,
        kind: expectedKind,
        targetDigest,
      });
      if (!check.valid) {
        return {
          evaluation: {
            decision: 'deny',
            reason: check.reason || '审批令牌校验失败',
            riskSignals: params.impact?.riskSignals || [],
          },
          tokenError: check.reason,
        };
      }
      hasValidApprovalToken = true;
    }

    const evaluation = evaluatePolicyGate({
      tool: params.tool,
      globalAllowAutonomous: params.globalAllowAutonomous,
      autonomyLevel: params.autonomyLevel,
      workMode: params.workMode,
      gates: params.gates,
      hasValidApprovalToken,
      deployRetriesUsed: params.deployRetriesUsed,
      impact: params.impact,
      explicitFiles: params.explicitFiles,
      targetServiceCount: params.targetServiceCount,
      isWorktreeBranch: params.isWorktreeBranch,
      isRoleBasedAssign: params.isRoleBasedAssign,
      hasDirtyUnrelatedFiles: params.hasDirtyUnrelatedFiles,
      hasUnresolvedDeployFailure: params.hasUnresolvedDeployFailure,
      hasUndeployedCodeChanges: params.hasUndeployedCodeChanges,
    });

    if (evaluation.decision === 'require_approval') {
      const approval = this.createApprovalRequest({
        taskId: params.taskId,
        kind: evaluation.approvalKind || expectedKind,
        title: params.approvalTitle,
        reason: evaluation.reason,
        targetDigest,
        preview: {
          ...params.approvalPreview,
          riskSignals: evaluation.riskSignals,
        },
      });
      return { evaluation, approval };
    }

    return { evaluation };
  }
}
