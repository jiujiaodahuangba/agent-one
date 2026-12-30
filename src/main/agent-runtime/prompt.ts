import path from 'node:path';
import { formatAutonomyLabel, formatModeShortLabel, formatStackLabel } from '../../shared/formatters';
import type {
  ApprovalKind,
  AutonomyLevel,
  DispatchMode,
  IssueDetail,
  IssueHandoffRequest,
  IssueItem,
  IssueUserOption,
  ProjectEnvProfile,
  RoleAssigneeEntry,
  SafetyGates,
  ServiceAsset,
} from '../../shared/types';

function normalizeRepoForMatch(p: string): string {
  const trimmed = (p || '').trim();
  if (!trimmed) return '';
  const resolved = path.resolve(trimmed).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function matchProjectEnvironments(
  profiles: ProjectEnvProfile[] | undefined,
  repoPath: string,
  extraRepoPaths?: string[],
  explicitProfileIds?: string[],
): ProjectEnvProfile[] {
  const enabled = (profiles || []).filter((p) => p && p.enabled);
  if (enabled.length === 0) return [];

  const result: ProjectEnvProfile[] = [];
  const seen = new Set<string>();
  const add = (p?: ProjectEnvProfile) => {
    if (!p || seen.has(p.id)) return;
    seen.add(p.id);
    result.push(p);
  };

  for (const id of explicitProfileIds || []) {
    if (id) add(enabled.find((p) => p.id === id));
  }

  const targetRepos = new Set(
    [repoPath, ...(extraRepoPaths || [])].map(normalizeRepoForMatch).filter(Boolean),
  );
  if (targetRepos.size > 0) {
    for (const p of enabled) {
      const rp = normalizeRepoForMatch(p.repoPath);
      if (rp && targetRepos.has(rp)) add(p);
    }
  }

  for (const p of enabled) {
    if (!p.repoPath?.trim()) add(p);
  }
  return result;
}

function formatEnvironmentProfiles(profiles: ProjectEnvProfile[]): string[] {
  if (!profiles || profiles.length === 0) return [];
  const lines: string[] = ['', '## 项目环境与数据库参考'];
  for (const p of profiles) {
    const scope = p.repoPath?.trim() ? `（关联目录：${p.repoPath.trim()}）` : '（全局通用环境）';
    lines.push('', `### ${p.name}${scope}`);

    if (p.databases && p.databases.length > 0) {
      lines.push('**数据库连接：**');
      for (const db of p.databases) {
        const parts: string[] = [];
        if (db.host?.trim()) {
          parts.push(db.port?.trim() ? `${db.host.trim()}:${db.port.trim()}` : db.host.trim());
        }
        if (db.database?.trim()) parts.push(`库名/DB: ${db.database.trim()}`);
        if (db.username?.trim()) parts.push(`用户: ${db.username.trim()}`);
        if (db.password) parts.push(`密码: ${db.password}`);
        if (db.connectionUrl?.trim()) parts.push(`连接串: ${db.connectionUrl.trim()}`);
        const detail = parts.length > 0 ? parts.join(' | ') : '（未填连接参数）';
        const roTag = db.readOnly !== false ? ' [⚠️ 只读：仅允许查询，严禁写/删数据]' : '';
        lines.push(`- **${db.name || db.kind}** (${db.kind}): ${detail}${roTag}`);
        if (db.notes?.trim()) lines.push(`  - 说明：${db.notes.trim()}`);
      }
    }

    const validServices = (p.services || []).filter((s) => s.name?.trim() || s.url?.trim());
    if (validServices.length > 0) {
      lines.push('**服务与接口环境：**');
      for (const s of validServices) {
        const note = s.notes?.trim() ? `（${s.notes.trim()}）` : '';
        lines.push(`- ${s.name?.trim() || '服务'}: ${s.url?.trim() || '-'}${note}`);
      }
    }

    const validVars = (p.envVars || []).filter((v) => v.key?.trim());
    if (validVars.length > 0) {
      lines.push('**环境变量：**');
      for (const v of validVars) {
        lines.push(`- \`${v.key.trim()}=${v.value ?? ''}\``);
      }
    }

    if (p.commands?.trim()) lines.push('**常用命令：**', '```', p.commands.trim(), '```');
    if (p.notes?.trim()) lines.push(`**环境说明：** ${p.notes.trim()}`);
  }
  return lines;
}

export interface BuildDeliveryPromptParams {
  taskId: string;
  issue: IssueDetail;
  mode: DispatchMode;
  autonomyLevel: AutonomyLevel;
  gates: SafetyGates;
  templateContent: string;
  services?: ServiceAsset[];
  extraDirs?: string[];
  envProfiles?: ProjectEnvProfile[];
  handoffDefaults?: {
    resolve?: IssueUserOption;
    assign?: IssueUserOption;
    roleAssignees?: RoleAssigneeEntry[];
  };
  agentMemory?: string;
  extraPrompt?: string;
}

/**
 * Build the MCP-first prompt for Agenti delivery tasks.
 * Never embeds raw issue-tracker credentials by default; directs the agent to Agenti's local MCP tools.
 */
export function buildDeliveryPrompt(params: BuildDeliveryPromptParams): string {
  const {
    taskId,
    issue,
    mode,
    autonomyLevel,
    gates,
    templateContent,
    services = [],
    extraDirs = [],
    envProfiles = [],
    handoffDefaults,
    agentMemory,
    extraPrompt,
  } = params;

  const firstLine = `[${issue.sourceName}] #${issue.externalId} ${issue.title}`.slice(0, 90);
  const lines: string[] = [
    firstLine,
    '',
    '## Agent One 任务与策略上下文',
    `- Task ID: \`${taskId}\` | Issue Key: \`${issue.key}\``,
    `- 工作模式: **${formatModeShortLabel(mode)}** (\`${mode}\`)`,
    `- 闭环策略级别: **${formatAutonomyLabel(autonomyLevel)}** (\`${autonomyLevel}\`)`,
    `- 安全门禁: SQL/配置审批=${gates.requireApprovalOnSqlOrConfig ? '开启' : '关闭'} | 多服务策略=${gates.multiServiceMode} | 自动标记解决=${gates.allowAutoResolve ? '允许' : '需审批'} | 按分工转派=${gates.allowAutoAssignByRole ? '允许' : '需审批'}`,
    `- **内置本地 MCP 工具**：可直接使用 \`agent_get_context\` / \`workspace_detect_impact\` / \`workspace_commit_push\` / \`deploy_dry_run\` / \`deploy_run\` / \`deploy_logs\` / \`issue_resolve\` / \`issue_assign\` / \`agent_request_approval\` / \`agent_save_memory\`。调用上述工具时请一并传入 \`taskId: "${taskId}"\` 确保状态卡片与审批精准绑定当前线程（若工具返回 \`waiting_approval\`，请立即汇总进展并结束本轮等待人工审批恢复；若在对话中被用户纠正偏好或发现可复用的项目构建/分工规律，可调用 \`agent_save_memory\` 沉淀记忆）。`,
    '',
    '## 缺陷 / 任务详情',
    `- 来源: ${issue.sourceName} (${issue.sourceKind})`,
    `- 编号: #${issue.externalId}`,
    `- 标题: ${issue.title}`,
    `- 项目/产品: ${issue.projectName}`,
    `- 模块: ${issue.moduleTitle || '-'}`,
    `- 状态: ${issue.statusSummary || issue.status} | 优先级: ${issue.priority} | 指派人: ${issue.assignee}`,
    issue.webUrl ? `- 原始链接: ${issue.webUrl}` : '',
    '',
    '## 复现步骤 / 详细描述',
    issue.descriptionText || '（未提供详细描述）',
  ].filter((x) => x !== undefined);

  if (issue.activities && issue.activities.length > 0) {
    lines.push('', '## 流转状态与备注记录');
    for (const act of issue.activities.slice(-15)) {
      const changeText = act.changes && act.changes.length > 0 ? ` [${act.changes.join('；')}]` : '';
      lines.push(`- ${act.date ? `${act.date} ` : ''}${act.summary}${changeText}`);
      if (act.comment) lines.push(`  - 备注：${act.comment}`);
    }
  }

  if (issue.attachments.length > 0) {
    const localMedia = issue.attachments.filter((a) => a.localPath);
    if (localMedia.length > 0) {
      lines.push('', '## 截图与附件（已自动下载到本地，可直接读取查看）');
      for (const a of localMedia) {
        lines.push(`- ${a.isImage ? '[截图]' : '[附件]'} ${a.title}: \`${a.localPath}\``);
      }
    }
  }

  if (services.length > 0) {
    lines.push('', '## 关联服务资产（可通过 MCP deploy_* / workspace_detect_impact 自动识别与发布）');
    for (const svc of services) {
      const role = svc.libraryOnly ? '公共库 (local-install)' : svc.deploy ? `可发布 (${svc.deploy.kind})` : '仅构建';
      lines.push(
        `- **${svc.name}** (${formatStackLabel(svc.stack)} · ${role}) — 仓库: \`${svc.build.repoPath}\`${svc.build.subModule ? ` / 模块: \`${svc.build.subModule}\`` : ''}`,
      );
    }
  }

  const cleanExtraDirs = extraDirs.map((d) => d.trim()).filter(Boolean);
  if (cleanExtraDirs.length > 0) {
    lines.push('', '## 关联参考目录');
    for (const dir of cleanExtraDirs) lines.push(`- \`${dir}\``);
  }

  const roleAssignees = (handoffDefaults?.roleAssignees || []).filter((r) => r.value?.trim());
  lines.push('', '## 默认流转接收人与团队分工表（调用 issue_resolve / issue_assign 时使用）');
  if (handoffDefaults?.resolve?.value) {
    lines.push(`- 默认「修复」接收人: ${handoffDefaults.resolve.label} (\`${handoffDefaults.resolve.value}\`)`);
  } else if (issue.openedByAccount) {
    lines.push(`- 默认「修复」接收人（回退提单人）: ${issue.openedBy || issue.openedByAccount} (\`${issue.openedByAccount}\`)`);
  }
  if (handoffDefaults?.assign?.value) {
    lines.push(`- 默认「指派」兜底接收人: ${handoffDefaults.assign.label} (\`${handoffDefaults.assign.value}\`)`);
  }
  if (roleAssignees.length > 0) {
    for (const r of roleAssignees) {
      const resp = r.responsibility?.trim() ? ` — ${r.responsibility.trim()}` : '';
      lines.push(`- **${r.roleLabel}** (\`role=${r.roleKey}\`): ${r.label} (\`${r.value}\`)${resp}`);
    }
  }

  if (agentMemory?.trim()) {
    lines.push('', '## Agent 记忆与团队习惯（用户自然语言偏好）', agentMemory.trim());
  }

  lines.push('', '## 执行规范', templateContent.trim());

  if (envProfiles.length > 0) {
    lines.push(...formatEnvironmentProfiles(envProfiles));
  }

  if (extraPrompt?.trim()) {
    lines.push('', '## 补充说明', extraPrompt.trim());
  }

  return lines.join('\n');
}

export interface BuildFreeformPromptParams {
  taskId: string;
  userPrompt: string;
  mode: DispatchMode;
  autonomyLevel: AutonomyLevel;
  gates: SafetyGates;
  services?: ServiceAsset[];
  openIssues?: IssueItem[];
  extraDirs?: string[];
  envProfiles?: ProjectEnvProfile[];
  agentMemory?: string;
}

/**
 * Build a concise, MCP-first system+user prompt for direct conversational Agent tasks
 * that are not tied to a single pre-selected issue.
 */
export function buildFreeformAgentPrompt(params: BuildFreeformPromptParams): string {
  const {
    taskId,
    userPrompt,
    mode,
    autonomyLevel,
    gates,
    services = [],
    openIssues = [],
    extraDirs = [],
    envProfiles = [],
    agentMemory,
  } = params;

  const headline = userPrompt.trim().split(/\r?\n/)[0].slice(0, 88) || 'Agent One 对话任务';
  const lines: string[] = [
    headline,
    '',
    '## 用户指令',
    userPrompt.trim(),
    '',
    '## Agent One 交付上下文与内置 MCP 工具',
    `- Task ID: \`${taskId}\``,
    `- 工作模式: **${formatModeShortLabel(mode)}** (\`${mode}\`) | 放权级别: **${formatAutonomyLabel(autonomyLevel)}** (\`${autonomyLevel}\`)`,
    `- 安全门禁: SQL/配置审批=${gates.requireApprovalOnSqlOrConfig ? '开启' : '关闭'} | 多服务策略=${gates.multiServiceMode} | 自动标记解决=${gates.allowAutoResolve ? '允许' : '需审批'}`,
    `- 你可以直接调用内置 Agent One MCP 工具完成全链路操作：\`issue_list\` / \`issue_detail\` / \`issue_resolve\` / \`issue_assign\` / \`workspace_detect_impact\` / \`workspace_commit_push\` / \`deploy_inspect\` / \`deploy_dry_run\` / \`deploy_run\` / \`deploy_status\` / \`deploy_logs\` / \`deploy_rollback\` / \`agent_request_approval\` / \`agent_save_memory\`。调用时请传入 \`taskId: "${taskId}"\`。若工具返回 \`waiting_approval\`，请汇总当前方案并结束本轮等待用户审批恢复；若用户表达了长期工作偏好，可调用 \`agent_save_memory\` 沉淀记忆。`,
  ];

  if (services.length > 0) {
    lines.push('', '## 已认知的项目与服务清单');
    for (const svc of services.slice(0, 24)) {
      const role = svc.libraryOnly ? '公共库 (local-install)' : svc.deploy ? `可发布 (${svc.deploy.kind})` : '仅本地构建';
      lines.push(
        `- **${svc.name}** (${formatStackLabel(svc.stack)} · ${role}) — 仓库: \`${svc.build.repoPath}\`${svc.build.subModule ? ` / 模块: \`${svc.build.subModule}\`` : ''}`,
      );
    }
  }

  if (openIssues.length > 0) {
    lines.push('', `## 当前活跃待办缺陷摘要（共 ${openIssues.length} 条，展示前 ${Math.min(12, openIssues.length)} 条；可用 issue_list / issue_get_detail 查全量）`);
    for (const item of openIssues.slice(0, 12)) {
      lines.push(`- \`${item.key}\` (#${item.externalId}) [${item.sourceName}] ${item.title} (${item.status} · ${item.assignee || '-'})`);
    }
  }

  const cleanExtraDirs = extraDirs.map((d) => d.trim()).filter(Boolean);
  if (cleanExtraDirs.length > 0) {
    lines.push('', '## 其他本地参考仓库目录');
    for (const dir of cleanExtraDirs.slice(0, 12)) lines.push(`- \`${dir}\``);
  }

  if (agentMemory?.trim()) {
    lines.push('', '## Agent 记忆与团队习惯（务必遵守）', agentMemory.trim());
  }

  if (envProfiles.length > 0) {
    lines.push(...formatEnvironmentProfiles(envProfiles));
  }

  return lines.join('\n');
}

export function buildApprovalResumeMessage(params: {
  approvalId: string;
  approvalKind?: ApprovalKind;
  approved: boolean;
  approvalToken?: string;
  actionTitle: string;
  userNote?: string;
}): string {
  if (params.approved) {
    if (params.approvalKind === 'decision' || !params.approvalToken) {
      const lines = [
        `用户已在 Agent One 界面**确认同意**了你的请示（\`${params.approvalId}\`：${params.actionTitle}）。`,
        '- 请按照确认后的方案继续推进后续步骤（注：本次为人工决策确认，若后续调用受门禁保护的 MCP 写工具，请直接正常调用，无需将本决策 ID 作为 `approvalToken` 传入）。',
      ];
      if (params.userNote?.trim()) {
        const note = params.userNote.trim();
        if (/^选择(?:方案|选项)/.test(note)) {
          lines.push(`- **用户已选定方案**：${note}`);
        } else {
          lines.push(`- 用户补充指示：${note}`);
        }
      }
      return lines.join('\n');
    }

    const lines = [
      `用户已在 Agent One 界面**批准**了你的审批请求（\`${params.approvalId}\`：${params.actionTitle}）。`,
      `- 一次性审批令牌 \`approvalToken\`: \`${params.approvalToken}\``,
      '- 请使用该 `approvalToken` 参数继续调用先前被拦截的 Agent One MCP 工具，完成后续发版校验与缺陷流转闭环。',
    ];
    if (params.userNote?.trim()) {
      lines.push(`- 用户补充指示：${params.userNote.trim()}`);
    }
    return lines.join('\n');
  }

  const lines = [
    `用户已在 Agent One 界面**拒绝**了你的审批请求（\`${params.approvalId}\`：${params.actionTitle}）。`,
    '- 请不要继续执行被拒绝的写入操作；如用户给出了新的指示，请按新指示调整处理（例如改用 `issue_assign` 转派或修改代码后重新验证）。',
  ];
  if (params.userNote?.trim()) {
    lines.push(`- 用户意见与改向指示：${params.userNote.trim()}`);
  }
  return lines.join('\n');
}

export function buildHandoffViaAgentPrompt(params: {
  taskId: string;
  issue: Pick<IssueItem, 'key' | 'externalId' | 'title' | 'sourceName' | 'sourceKind'> & {
    descriptionText?: string;
  };
  req: IssueHandoffRequest;
  branchName?: string;
}): string {
  const { taskId, issue, req, branchName } = params;
  const isResolve = req.action === 'resolve';
  const actionLabel = isResolve ? '修复' : '指派';
  const targetDesc = req.assignedToLabel || req.assignedTo || (isResolve ? '默认复测人/提单人' : '目标同事');

  const lines: string[] = [
    `请立即协助执行缺陷 #${issue.externalId}（${issue.title}）的「${actionLabel}」流转操作：`,
    '',
    '## 流转参数',
    `- Task ID: \`${taskId}\` | Issue Key: \`${issue.key}\``,
    `- 动作: **${actionLabel}** (\`${req.action}\`)`,
    `- 目标接收人: ${targetDesc}${req.assignedTo ? ` (\`assignedTo: "${req.assignedTo}"\`)` : ''}`,
  ];
  if (isResolve) {
    lines.push(`- 修复方案 (resolution): \`${req.resolution || 'fixed'}\``);
    lines.push(`- 修复版本 (resolvedBuild): \`${req.resolvedBuild || 'trunk'}\``);
    if (typeof req.consumed === 'number' && Number.isFinite(req.consumed)) {
      lines.push(`- 修复耗时 (consumed): \`${req.consumed}\` 小时`);
    }
    if (branchName) {
      lines.push(`- 当前工作分支: \`${branchName}\``);
    }
  }
  if (req.comment?.trim()) {
    lines.push('', '## 用户补充要点（请融入最终流转备注）', req.comment.trim());
  }
  if (issue.descriptionText?.trim()) {
    lines.push('', '## 缺陷背景摘要', issue.descriptionText.trim().slice(0, 2000));
  }

  lines.push(
    '',
    '## 执行要求',
    isResolve
      ? '1. 请结合本线程已完成的根因定位、实际代码改动、构建发版结果与测试注意事项，撰写一段**结构清晰、重点明确、测试同学可直接照做复测的中文修复备注**（分点列出：问题原因、修复改动、已发布环境/分支、复测建议）；'
      : '1. 请结合本线程已确认的现象与根因线索，撰写一段**清晰明确的中文转派说明备注**（分点列出：已排查结论、涉及模块/接口、需要接手同事协助事项）；',
    isResolve
      ? `2. 直接调用 Agent One 内置 MCP 工具 \`issue_resolve\`（传入 \`taskId: "${taskId}"\`, \`issueKey: "${issue.key}"\`${req.assignedTo ? `, \`assignedTo: "${req.assignedTo}"\`` : ''}, \`resolution: "${req.resolution || 'fixed'}"\`, \`resolvedBuild: "${req.resolvedBuild || 'trunk'}"\`${typeof req.consumed === 'number' ? `, \`consumed: ${req.consumed}\`` : ''}, 以及你撰写的 \`comment\`）完成提交；`
      : `2. 直接调用 Agent One 内置 MCP 工具 \`issue_assign\`（传入 \`taskId: "${taskId}"\`, \`issueKey: "${issue.key}"\`, \`assignedTo: "${req.assignedTo || ''}"\`, 以及你撰写的 \`comment\`）完成转派；`,
    '3. 若工具返回 `waiting_approval`，请向用户展示拟写入备注后结束本轮等待批准；完成后汇报调用结果与写入的完整备注全文。',
  );
  return lines.join('\n');
}
