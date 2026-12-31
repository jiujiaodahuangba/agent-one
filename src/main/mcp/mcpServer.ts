import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { extractApprovalOptionsFromText, normalizeApprovalOptions } from '../../shared/approvalOptions';
import { resolveEffectiveGates } from '../../shared/policy';
import type {
  AppConfig,
  ApprovalKind,
  ApprovalRecord,
  AutonomyLevel,
  BackupEntry,
  BranchIntegrateResult,
  CaseSearchHit,
  DatabaseConnectionConfig,
  DbQueryResult,
  DeliveryTask,
  DeployPlan,
  DeployPlanRunResult,
  DeployResult,
  HttpVerifyResult,
  ImpactAnalysisResult,
  IssueDetail,
  IssueHandoffRequest,
  IssueHandoffResult,
  IssueItem,
  IssueWorkflowMeta,
  McpRuntimeMetadata,
  MemoryScope,
  MemorySuggestion,
  ProjectEnvProfile,
  RepoGitPreflight,
  ServerConnectionConfig,
  ServiceAsset,
  ServiceInspectResult,
  ServiceRuntimeStatus,
  TriageVerdict,
  WorkflowPreferences,
  WorkflowRoleKey,
} from '../../shared/types';
import { matchRoleAssignee } from '../../shared/workflowRoles';
import { matchProjectEnvironments } from '../agent-runtime/prompt';
import { executeReadOnlyDbQuery, inspectDatabaseSchema } from '../env-tools/dbRunner';
import { runHttpVerifyProbe } from '../env-tools/httpVerify';
import {
  commitAndPushSelectedFiles,
  inspectGitRepo,
  integrateWorktreeToTargetBranch,
  resolveActualBranchName,
  type SafeCommitPushResult,
} from '../release-engine/gitService';
import { analyzeWorkspaceImpact } from '../release-engine/impactAnalyzer';
import { computeTargetDigest, PolicyGateRuntime } from './policyGate';

const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024;
const MCP_PROTOCOL_VERSION = '2024-11-05';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface AgentiMcpBackend {
  getConfig: () => AppConfig;
  getWorkflowPrefs: () => WorkflowPreferences;
  getTask: (taskId: string) => DeliveryTask | undefined;
  findActiveTaskForContext?: (hint: { issueKey?: string; repoPath?: string }) => DeliveryTask | undefined;
  updateTaskImpact: (taskId: string, impact: ImpactAnalysisResult) => void;
  markTaskWaitingApproval: (taskId: string, approval: ApprovalRecord) => void;
  incrementTaskDeployRetries: (taskId: string) => number;
  listIssues: (filters: {
    sourceId?: string;
    status?: string;
    priority?: string;
    query?: string;
    parkedOnly?: boolean;
    includeClosed?: boolean;
  }) => IssueItem[];
  resolveIssueByRef: (ref: string) => { issue?: IssueItem; error?: string };
  getIssueDetail: (issueKey: string) => Promise<IssueDetail>;
  getIssueWorkflowMeta: (issueKey: string, taskId?: string) => Promise<IssueWorkflowMeta>;
  parkIssue: (issueKey: string, park: boolean, note?: string, resumeAt?: string | null) => Promise<{ ok: boolean; message: string }>;
  handoffIssue: (req: IssueHandoffRequest) => Promise<IssueHandoffResult>;
  gitPreflight: (workDir: string) => Promise<RepoGitPreflight>;
  inspectService: (service: ServiceAsset) => Promise<ServiceInspectResult>;
  dryRunDeploy: (service: ServiceAsset) => Promise<DeployPlan>;
  runDeploy: (params: {
    service: ServiceAsset;
    taskId?: string;
    skipBuild?: boolean;
    skipHealthCheck?: boolean;
    installLocally?: boolean;
  }) => Promise<DeployResult>;
  checkServiceStatus: (service: ServiceAsset) => Promise<ServiceRuntimeStatus>;
  fetchServiceLogs: (service: ServiceAsset, lines?: number) => Promise<string>;
  listServiceBackups: (service: ServiceAsset) => Promise<BackupEntry[]>;
  rollbackService: (params: {
    service: ServiceAsset;
    backupName?: string;
    latest?: boolean;
    taskId?: string;
  }) => Promise<DeployResult>;
  isServiceBusy: (service: ServiceAsset) => boolean;
  onCommitPush?: (info: {
    taskId?: string;
    issueKey?: string;
    repoPath: string;
    message: string;
    files: string[];
    push: boolean;
    result?: SafeCommitPushResult;
    error?: string;
  }) => void;
  saveMemoryRule?: (params: {
    rule: string;
    category: MemorySuggestion['category'];
    scope?: MemoryScope;
    scopeTargetId?: string;
    scopeLabel?: string;
    reason: string;
    applyImmediately?: boolean;
    taskId?: string;
  }) => { ok: boolean; applied?: boolean; duplicate?: boolean; suggestionId?: string; message: string };
  onBranchIntegrated?: (info: {
    taskId?: string;
    issueKey?: string;
    result: BranchIntegrateResult;
  }) => void;
  runDeployPlan?: (params: {
    taskId?: string;
    serviceIds?: string[];
    skipHealthCheck?: boolean;
  }) => Promise<DeployPlanRunResult>;
  onHttpVerified?: (info: {
    taskId?: string;
    issueKey?: string;
    result: HttpVerifyResult;
  }) => void;
  searchSimilarCases?: (params: {
    query: string;
    service?: string;
    excludeIssueKey?: string;
    limit?: number;
  }) => CaseSearchHit[];
  submitTriageVerdict?: (params: {
    taskId: string;
    verdict: TriageVerdict;
  }) => Promise<{ ok: boolean; escalated?: boolean; assigned?: boolean; message: string }>;
  onTaskActivity?: (taskId: string, toolName: string) => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', message: string) => void;
}

export const AGENTI_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'agent_get_context',
    description:
      '获取当前 Agent One 任务线程绑定上下文：有效闭环级别 (autonomyLevel)、安全门禁配置、绑定缺陷摘要、关联服务资产与团队分工指派表（绝不返回任何明文凭据）。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '可选：任务线程 ID，默认自动从环境变量/请求头读取' },
      },
    },
  },
  {
    name: 'issue_list',
    description: '列出或筛选已同步的多源缺陷列表（禅道 / GitHub / GitLab / REST / Webhook）。',
    inputSchema: {
      type: 'object',
      properties: {
        sourceId: { type: 'string', description: '按来源 ID 过滤' },
        status: { type: 'string', description: '按缺陷状态过滤（如 active / open / resolved）' },
        priority: { type: 'string', description: '按优先级过滤' },
        query: { type: 'string', description: '标题、编号、指派人或模块关键词搜索' },
        parkedOnly: { type: 'boolean', description: '仅返回已挂起项' },
        includeClosed: { type: 'boolean', description: '是否包含已解决/已关闭项（默认 false）' },
      },
    },
  },
  {
    name: 'issue_detail',
    description: '拉取缺陷完整详情、历史流转备注，并自动鉴权下载全部截图到本地返回 localPath 供读图分析。',
    inputSchema: {
      type: 'object',
      properties: {
        issueKey: { type: 'string', description: '缺陷完整 key 或短编号（如 "10185" 或 "#10185"）' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID' },
      },
      required: ['issueKey'],
    },
  },
  {
    name: 'issue_workflow_meta',
    description: '获取缺陷来源成员列表、修复版本列表、解决方案、Git 预检信息与团队分工指派表。',
    inputSchema: {
      type: 'object',
      properties: {
        issueKey: { type: 'string', description: '缺陷完整 key 或短编号' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID' },
      },
      required: ['issueKey'],
    },
  },
  {
    name: 'issue_park',
    description: '挂起或恢复指定缺陷。',
    inputSchema: {
      type: 'object',
      properties: {
        issueKey: { type: 'string', description: '缺陷 key 或短编号' },
        park: { type: 'boolean', description: 'true=挂起，false=恢复' },
        note: { type: 'string', description: '挂起备注原因（可选）' },
        resumeAt: { type: 'string', description: '自动恢复时间 ISO 字符串（可选）' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID' },
      },
      required: ['issueKey', 'park'],
    },
  },
  {
    name: 'issue_resolve',
    description:
      '将缺陷标记为已解决并交测试复测（受 PolicyGate 门禁保护，禅道自动兼容 fixDuration 等定制必填字段并自动回退同源 Web 表单）。',
    inputSchema: {
      type: 'object',
      properties: {
        issueKey: { type: 'string', description: '缺陷 key 或短编号' },
        assignedTo: { type: 'string', description: '复测人账号（留空优先取默认修复接收人或提单人）' },
        resolution: { type: 'string', description: '解决方案（默认 fixed）' },
        resolvedBuild: { type: 'string', description: '修复版本（默认 trunk）' },
        consumed: { type: 'number', description: '修复耗时（小时，如 0.5 或 1）' },
        mailto: { type: 'array', items: { type: 'string' }, description: '抄送人账号列表' },
        comment: { type: 'string', description: '清晰结构化的中文修复流转备注' },
        closeIssue: { type: 'boolean', description: 'GitHub/GitLab 解决时是否同时关闭' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID（外部客户端如 T3 Code 建议显式传入）' },
        approvalToken: { type: 'string', description: '人工审批通过后下发的一次性审批令牌' },
      },
      required: ['issueKey', 'comment'],
    },
  },
  {
    name: 'issue_assign',
    description:
      '将缺陷转派给指定同事或团队分工（支持传 role 自动匹配产品/前端/后端/测试/运维等分工表，受 PolicyGate 门禁保护）。',
    inputSchema: {
      type: 'object',
      properties: {
        issueKey: { type: 'string', description: '缺陷 key 或短编号' },
        role: { type: 'string', description: '目标分工标识或名称（如 product / frontend / backend / 前端）' },
        assignedTo: { type: 'string', description: '直接指定目标账号（若未传 role）' },
        mailto: { type: 'array', items: { type: 'string' }, description: '抄送人账号列表' },
        comment: { type: 'string', description: '清晰的中文转派说明备注' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID（外部客户端如 T3 Code 建议显式传入）' },
        approvalToken: { type: 'string', description: '人工审批通过后下发的一次性审批令牌' },
      },
      required: ['issueKey', 'comment'],
    },
  },
  {
    name: 'workspace_detect_impact',
    description:
      '结合 Git Diff 与 pom.xml / package.json 依赖图自动识别受影响的 Java / 前端 / Node 服务、拓扑发布顺序 (releasePlan) 与风险信号 (riskSignals)。',
    inputSchema: {
      type: 'object',
      properties: {
        serviceIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：限定扫描范围的服务 ID 或名称列表，留空扫描全部已启用服务',
        },
        isWorktree: { type: 'boolean', description: '可选：当前是否处于未合并的独立 Worktree 分支' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID' },
      },
    },
  },
  {
    name: 'workspace_git_preflight',
    description: '检查指定目录或当前任务工作区的 Git 分支、脏文件数量及与远端的 ahead 状态。',
    inputSchema: {
      type: 'object',
      properties: {
        workDir: { type: 'string', description: '本地仓库目录路径（留空默认取当前任务工作区）' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID' },
      },
    },
  },
  {
    name: 'workspace_commit_push',
    description:
      '安全提交并快进推送指定文件列表：仅允许显式传入 files[]，严禁整仓 git add -A/. 与 --force（受 PolicyGate 门禁保护）。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '代码仓库路径（留空默认取当前任务工作区）' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '必填：本次缺陷实际修改的相对文件路径数组',
        },
        message: { type: 'string', description: '清晰的中文或规范 commit message' },
        push: { type: 'boolean', description: '是否提交后推送到远端（默认 true）' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID（外部客户端如 T3 Code 建议显式传入）' },
        approvalToken: { type: 'string', description: '人工审批通过后下发的一次性审批令牌' },
      },
      required: ['files', 'message'],
    },
  },
  {
    name: 'workspace_integrate_branch',
    description:
      '将当前独立 Worktree 修复分支无冲突合入目标测试基线分支（如 develop/test）并快进推送，或创建 PR/MR（绝不触碰开发者主仓库未提交脏文件；受 PolicyGate 门禁保护；成功后自动解除未合入 Worktree 发版限制）。',
    inputSchema: {
      type: 'object',
      properties: {
        strategy: {
          type: 'string',
          enum: ['merge-to-base', 'create-pr'],
          description: '集成策略：merge-to-base（默认，合入测试基线并推送）或 create-pr（推送分支并提 PR）',
        },
        targetBranch: {
          type: 'string',
          description: '目标基线分支名（留空自动取任务 resolvedBaseBranch/baseBranch，如 develop）',
        },
        push: { type: 'boolean', description: '合入后是否推送远端（默认 true）' },
        cleanupWorktree: { type: 'boolean', description: '合入成功后是否立即安全清理隔离 Worktree（发版前请保持 false）' },
        prTitle: { type: 'string', description: 'strategy=create-pr 时的 PR 标题（可选）' },
        prBody: { type: 'string', description: 'strategy=create-pr 时的 PR 描述（可选）' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID' },
        approvalToken: { type: 'string', description: '人工审批通过后下发的一次性审批令牌' },
      },
    },
  },
  {
    name: 'deploy_list_services',
    description: '列出全部已配置服务资产（含技术栈、依赖关系、部署目标类型与当前发布锁忙闲状态）。',
    inputSchema: {
      type: 'object',
      properties: {
        stack: { type: 'string', description: '可选：按技术栈筛选 (maven / frontend / node / custom)' },
      },
    },
  },
  {
    name: 'deploy_inspect',
    description: '检查指定服务的本地 Git 状态、包管理器/模块列表与最新构建产物。',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', description: '服务 ID 或名称' },
      },
      required: ['service'],
    },
  },
  {
    name: 'deploy_dry_run',
    description: '预演指定服务的构建与发布计划（不连接远端服务器）。',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', description: '服务 ID 或名称' },
      },
      required: ['service'],
    },
  },
  {
    name: 'deploy_run',
    description:
      '执行指定服务的构建、上传校验、备份切换、重启/重载与健康校验（受 PolicyGate 门禁与单目标互斥锁保护；失败时返回 failedStep 与 tailLog 供自愈）。',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', description: '服务 ID 或名称' },
        skipBuild: { type: 'boolean', description: '跳过构建直接使用最新本地产物（默认 false）' },
        skipHealthCheck: { type: 'boolean', description: '跳过健康校验（默认 false）' },
        installLocally: { type: 'boolean', description: '仅本地构建/安装（例如 Maven 公共依赖库 mvn install）' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID（外部客户端如 T3 Code 建议显式传入）' },
        approvalToken: { type: 'string', description: '人工审批通过后下发的一次性审批令牌' },
      },
      required: ['service'],
    },
  },
  {
    name: 'deploy_run_plan',
    description:
      '按 workspace_detect_impact 计算出的拓扑依赖顺序一次性编排多服务构建与发布（例如 公共库 mvn install → 上游服务发版 → 下游服务发版）：整张计划只需 1 次审批，中途任一步失败立刻熔断下游并返回失败日志供自愈。',
    inputSchema: {
      type: 'object',
      properties: {
        serviceIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：限定执行的服务 ID 或名称列表；留空使用当前任务或实时计算的完整拓扑 releasePlan',
        },
        skipHealthCheck: { type: 'boolean', description: '是否跳过健康校验（默认 false）' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID' },
        approvalToken: { type: 'string', description: '人工批准整张拓扑发布计划后签发的一次性审批令牌' },
      },
    },
  },
  {
    name: 'deploy_status',
    description: '查询指定远端服务的运行状态（Docker start.sh / Nginx 静态软链 / Node PM2·systemd·Docker）。',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', description: '服务 ID 或名称' },
      },
      required: ['service'],
    },
  },
  {
    name: 'deploy_logs',
    description: '拉取指定远端服务最近 N 行运行日志，用于排查发布或运行时报错。',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', description: '服务 ID 或名称' },
        lines: { type: 'number', description: '日志行数（默认 120）' },
      },
      required: ['service'],
    },
  },
  {
    name: 'deploy_backups',
    description: '列出指定服务的远端历史备份版本列表（用于选择回滚版本）。',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', description: '服务 ID 或名称' },
      },
      required: ['service'],
    },
  },
  {
    name: 'deploy_rollback',
    description: '将指定服务回滚至最新备份或指定备份版本并执行健康校验（受 PolicyGate 门禁保护）。',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', description: '服务 ID 或名称' },
        latest: { type: 'boolean', description: '回滚至最近一份备份' },
        backupName: { type: 'string', description: '指定备份文件名/版本名' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID' },
        approvalToken: { type: 'string', description: '人工审批通过后下发的一次性审批令牌' },
      },
      required: ['service'],
    },
  },
  {
    name: 'agent_request_approval',
    description:
      '当遇到需求歧义、高危决策或需要人工确认方案时，主动在 Agent One 线程与桌面浮窗发起非阻塞人工审批请求，随后结束本轮等待用户审批后自动恢复会话。若需用户从多个方案（如 方案 A / 方案 B / 方案 C）中单选，请务必传入 options[]，以便桌面浮窗与卡片直接显示可点击选项。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['git-push', 'deploy', 'multi-service-deploy', 'handoff', 'rollback', 'decision'],
          description: '审批类别',
        },
        title: { type: 'string', description: '简明审批标题' },
        reason: { type: 'string', description: '需要人工确认的原因说明' },
        services: { type: 'array', items: { type: 'string' }, description: '涉及服务列表' },
        files: { type: 'array', items: { type: 'string' }, description: '涉及改动文件列表' },
        proposedAction: { type: 'string', description: '拟执行的后续操作' },
        proposedAssignee: { type: 'string', description: '拟指派人' },
        proposedComment: { type: 'string', description: '拟写入的流转备注' },
        options: {
          type: 'array',
          description: '可选：给用户单选的方案列表（如 方案 A / 方案 B / 方案 C）。用户点选后会把具体方案传回给你。',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '选项标识（如 A / B / C）' },
              label: { type: 'string', description: '简短选项标题' },
              description: { type: 'string', description: '可选：方案说明' },
              recommended: { type: 'boolean', description: '是否推荐项' },
            },
            required: ['label'],
          },
        },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID（外部客户端如 T3 Code 建议显式传入）' },
      },
      required: ['title', 'reason'],
    },
  },
  {
    name: 'agent_save_memory',
    description:
      '将对话中学到的可复用团队习惯、分工指派偏好、构建/发版注意事项沉淀为 Agent One 分层记忆（支持 global/service/source 作用域；默认生成待确认建议卡，用户明确要求记住时可传 applyImmediately: true 直接写入）。',
    inputSchema: {
      type: 'object',
      properties: {
        rule: { type: 'string', description: '简洁明确的中文习惯或规则（1 句话）' },
        category: {
          type: 'string',
          enum: ['routing', 'deploy', 'code', 'workflow', 'general'],
          description: '记忆分类',
        },
        scope: {
          type: 'string',
          enum: ['global', 'service', 'source'],
          description: '可选：记忆作用域（global=全局，service=绑定当前/指定服务，source=绑定当前缺陷来源；留空自动推断）',
        },
        service: { type: 'string', description: '可选：当 scope=service 时指定服务 ID 或名称' },
        reason: { type: 'string', description: '沉淀原因或来源说明' },
        applyImmediately: {
          type: 'boolean',
          description: '是否直接追加进 Agent 记忆（仅当用户明确要求记住时设为 true，默认 false 生成建议卡）',
        },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID' },
      },
      required: ['rule'],
    },
  },
  {
    name: 'env_db_schema',
    description:
      '零明文凭据探查项目环境档案中配置的测试数据库表清单或单表字段结构（由 Agent One 主进程持有加密密码并自动支持 SSH 隧道，底层硬只读）。',
    inputSchema: {
      type: 'object',
      properties: {
        dbId: { type: 'string', description: '可选：数据库连接 ID 或别名（若当前环境仅配 1 个库可省略）' },
        table: { type: 'string', description: '可选：查看指定表的列定义与主键索引；留空列出库内表清单' },
        keyword: { type: 'string', description: '可选：按表名或注释模糊筛选表清单' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID' },
      },
    },
  },
  {
    name: 'env_db_query',
    description:
      '零明文凭据向测试数据库执行硬只读查询（5 层 SQL/Redis 只读安全守卫：严格仅放行单条 SELECT/WITH/SHOW/DESCRIBE/EXPLAIN，硬拦截一切写/DDL/锁/多语句注入，自动限行 <=200 与 5s 超时）。',
    inputSchema: {
      type: 'object',
      properties: {
        dbId: { type: 'string', description: '可选：数据库连接 ID 或别名（若当前环境仅配 1 个库可省略）' },
        query: { type: 'string', description: '必填：单条只读 SQL 语句（或 Redis 只读命令）' },
        limit: { type: 'number', description: '返回最大行数（默认 50，上限 200）' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID' },
      },
      required: ['query'],
    },
  },
  {
    name: 'env_http_verify',
    description:
      '发版后业务级接口自验探针：请求环境档案已注册的测试服务端点（支持 {{ENV.KEY}} 密文 Header 注入与 SSRF 白名单防护），并可在请求前后自动比对远端容器日志增量，断言无新增 Exception/ERROR 堆栈。',
    inputSchema: {
      type: 'object',
      properties: {
        endpointId: { type: 'string', description: '可选：项目环境档案中的服务端点 ID 或名称' },
        url: { type: 'string', description: '完整测试 URL，或配合 endpointId 使用的相对路径（如 /api/orders?page=1）' },
        method: { type: 'string', enum: ['GET', 'HEAD', 'POST'], description: 'HTTP 方法（默认 GET；只读模式仅允许 GET/HEAD）' },
        headers: { type: 'object', description: '可选：自定义请求头（支持 {{ENV.KEY}} 自动注入环境档案中的加密变量）' },
        body: { type: 'string', description: '可选：POST 请求体字符串' },
        expectStatus: { type: 'number', description: '期望 HTTP 状态码（默认 200）' },
        expectBodyContains: { type: 'string', description: '可选：期望响应正文包含的关键子串' },
        watchService: { type: 'string', description: '可选：发请求前后监控其远端日志是否新增异常的服务 ID 或名称' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID' },
      },
    },
  },
  {
    name: 'memory_search_cases',
    description:
      '基于本地 BM25 检索历史已解决的相似缺陷案例（支持中文与代码类名/异常名混合检索），返回历史上定位过的改动文件清单与修复摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '报错关键词、异常类名、接口路径或缺陷标题片段' },
        service: { type: 'string', description: '可选：限定按某个服务 ID 或名称检索' },
        limit: { type: 'number', description: '返回条数（默认 5，上限 15）' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID' },
      },
      required: ['query'],
    },
  },
  {
    name: 'agent_submit_triage',
    description:
      '在只读初诊（analyze-only）完成根因与归属定位后，提交结构化初诊结论卡（归属分工、目标服务、可疑文件、建议下一步动作），供用户在界面一键切入目标服务 Worktree 修复或采纳转派。',
    inputSchema: {
      type: 'object',
      properties: {
        confidence: { type: 'string', enum: ['high', 'medium', 'low'], description: '定位置信度' },
        ownerRole: {
          type: 'string',
          enum: ['product', 'frontend', 'backend', 'qa', 'mobile', 'ops', 'design', 'dev', 'other'],
          description: '归属团队分工',
        },
        targetService: { type: 'string', description: '可选：定位到的目标服务资产 ID 或名称' },
        rootCause: { type: 'string', description: '清晰简明的根因与证据总结' },
        suspectFiles: { type: 'array', items: { type: 'string' }, description: '定位到的代码文件路径列表' },
        recommendedNext: {
          type: 'string',
          enum: ['escalate-to-fix', 'assign-role', 'wait-human'],
          description: '建议下一步动作',
        },
        proposedComment: { type: 'string', description: '可选：若建议转派，预写清晰中文转派备注' },
        taskId: { type: 'string', description: '可选：当前 Agent One 任务线程 ID' },
      },
      required: ['confidence', 'ownerRole', 'rootCause', 'recommendedNext'],
    },
  },
];

function isPathInsideOrEqual(targetDir: string, rootDir: string): boolean {
  const normRoot = path.resolve(rootDir).replace(/[\\/]+$/, '');
  const normTarget = path.resolve(targetDir).replace(/[\\/]+$/, '');
  const a = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  const b = process.platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  const rel = path.relative(a, b);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isAllowedWorkspaceRepo(
  targetDir: string,
  cfg: AppConfig,
  task?: DeliveryTask,
): boolean {
  const candidates: string[] = [
    task?.workDir || '',
    task?.repoPath || '',
    ...(task?.extraRepoPaths || []),
    cfg.dispatch.defaultRepoPath || '',
    ...(cfg.dispatch.extraRepoPaths || []),
    ...cfg.services.map((s) => s.build.repoPath || ''),
    ...cfg.rules.flatMap((r) => [r.repoPath || '', ...(r.extraRepoPaths || [])]),
    ...cfg.environments.map((e) => e.repoPath || ''),
  ].filter((p) => Boolean(p && p.trim()));

  for (const root of candidates) {
    if (isPathInsideOrEqual(targetDir, root)) return true;
    const siblingWorktrees = path.join(path.dirname(path.resolve(root)), '.agenti-worktrees');
    if (isPathInsideOrEqual(targetDir, siblingWorktrees)) return true;
  }
  return false;
}
function isLoopbackHostHeader(host?: string): boolean {
  if (!host) return true;
  const normalized = host.trim().toLowerCase();
  return (
    normalized.startsWith('127.0.0.1') ||
    normalized.startsWith('localhost') ||
    normalized.startsWith('[::1]')
  );
}

function isBearerMatch(expected: string, authHeader?: string): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice('Bearer '.length).trim();
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export class AgentiMcpServer {
  private server: http.Server | null = null;
  private token = '';
  private port = 0;
  private runtimeFilePath = '';

  constructor(
    private readonly backend: AgentiMcpBackend,
    private readonly policyGate: PolicyGateRuntime,
  ) {}

  isListening(): boolean {
    return this.server !== null && this.server.listening;
  }

  getUrl(): string | null {
    return this.isListening() ? `http://127.0.0.1:${this.port}/mcp` : null;
  }

  getToken(): string {
    return this.token;
  }

  getRuntimeFilePath(): string {
    return this.runtimeFilePath;
  }

  async start(options: {
    userDataDir: string;
    preferredPort?: number;
    bridgeScriptPath?: string;
  }): Promise<McpRuntimeMetadata> {
    await this.stop();
    this.token = crypto.randomBytes(32).toString('hex');
    this.runtimeFilePath = path.join(options.userDataDir, 'mcp-runtime.json');
    fs.mkdirSync(options.userDataDir, { recursive: true });

    const listenOn = (port: number) =>
      new Promise<http.Server>((resolve, reject) => {
        const srv = http.createServer((req, res) => {
          void this.handleHttpRequest(req, res);
        });
        srv.once('error', reject);
        srv.listen(port, '127.0.0.1', () => {
          srv.removeListener('error', reject);
          resolve(srv);
        });
      });

    const preferred = Number(options.preferredPort) || 0;
    try {
      this.server = await listenOn(preferred);
    } catch {
      this.server = await listenOn(0);
    }

    const addr = this.server.address();
    this.port = typeof addr === 'object' && addr ? addr.port : 0;

    const metadata: McpRuntimeMetadata = {
      version: 1,
      pid: process.pid,
      url: `http://127.0.0.1:${this.port}/mcp`,
      port: this.port,
      token: this.token,
      startedAt: new Date().toISOString(),
      bridgeScriptPath: options.bridgeScriptPath,
    };

    const tmp = `${this.runtimeFilePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(metadata, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.runtimeFilePath);

    this.backend.onLog?.('success', `本地 MCP Server 已启动: ${metadata.url} (${AGENTI_MCP_TOOLS.length} tools)`);
    return metadata;
  }

  async stop(): Promise<void> {
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        try {
          srv.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    if (this.runtimeFilePath && fs.existsSync(this.runtimeFilePath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(this.runtimeFilePath, 'utf8'));
        if (existing?.pid === process.pid) {
          fs.unlinkSync(this.runtimeFilePath);
        }
      } catch {
        try {
          fs.unlinkSync(this.runtimeFilePath);
        } catch {
          // ignore
        }
      }
    }
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Reject browser cross-origin and DNS rebinding requests strictly
    if (req.headers.origin) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Browser Origin requests are forbidden' }));
      return;
    }
    if (!isLoopbackHostHeader(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Non-loopback Host header rejected' }));
      return;
    }

    const urlPath = (req.url || '').split('?')[0];
    if (req.method === 'GET' && urlPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, service: 'Agent One Local MCP Server', tools: AGENTI_MCP_TOOLS.length }));
      return;
    }

    if (!isBearerMatch(this.token, req.headers.authorization)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized: invalid Bearer token' }));
      return;
    }

    if (req.method !== 'POST' || urlPath !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Use POST /mcp with JSON-RPC 2.0 payload' }));
      return;
    }

    let bodyText = '';
    try {
      bodyText = await this.readBody(req);
    } catch (err) {
      res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: (err as Error).message }));
      return;
    }

    let msg: any;
    try {
      msg = JSON.parse(bodyText);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }

    const taskIdHeader = String(req.headers['x-agenti-task-id'] || '').trim();
    const issueKeyHeader = String(req.headers['x-agenti-issue-key'] || '').trim();
    const response = await this.handleJsonRpc(msg, {
      taskId: taskIdHeader || undefined,
      issueKey: issueKeyHeader || undefined,
    });

    if (response === null) {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(response));
  }

  private readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_MCP_BODY_BYTES) {
          req.destroy();
          reject(new Error('MCP payload exceeds 4MB limit'));
          return;
        }
        chunks.push(buf);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  private async handleJsonRpc(
    msg: any,
    reqCtx: { taskId?: string; issueKey?: string },
  ): Promise<Record<string, unknown> | null> {
    const id = msg?.id;
    const isNotification = !Object.prototype.hasOwnProperty.call(msg || {}, 'id') || id === undefined || id === null;
    const method = String(msg?.method || '');

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return null;
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'agent-one', version: '0.1.0' },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: AGENTI_MCP_TOOLS },
      };
    }

    if (method === 'tools/call') {
      const toolName = String(msg?.params?.name || '').trim();
      const args = (msg?.params?.arguments && typeof msg.params.arguments === 'object'
        ? msg.params.arguments
        : {}) as Record<string, any>;
      try {
        const { payload, isError } = await this.executeTool(toolName, args, reqCtx);
        if (isNotification) return null;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
            ...(isError ? { isError: true } : {}),
          },
        };
      } catch (err) {
        const errPayload = {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
        if (isNotification) return null;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(errPayload, null, 2) }],
            structuredContent: errPayload,
            isError: true,
          },
        };
      }
    }

    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  private resolveService(ref: string): ServiceAsset {
    const clean = (ref || '').trim().toLowerCase();
    if (!clean) throw new Error('必须提供服务名称或 ID (service)');
    const services = this.backend.getConfig().services;
    const exact = services.find(
      (s) => s.id.toLowerCase() === clean || s.name.toLowerCase() === clean,
    );
    if (!exact) {
      throw new Error(`未找到服务资产: ${ref}。请先调用 deploy_list_services 查看可用服务列表。`);
    }
    return exact;
  }

  private resolveTaskContext(
    reqCtx: { taskId?: string; issueKey?: string },
    args: Record<string, any>,
  ) {
    const cfg = this.backend.getConfig();
    const explicitTaskId = (
      (typeof args.taskId === 'string' ? args.taskId : '') ||
      reqCtx.taskId ||
      ''
    ).trim();
    let task = explicitTaskId ? this.backend.getTask(explicitTaskId) : undefined;

    if (!task && this.backend.findActiveTaskForContext) {
      const hintIssue =
        (typeof args.issueKey === 'string' ? args.issueKey.trim() : '') || reqCtx.issueKey;
      let hintRepo =
        (typeof args.repoPath === 'string' ? args.repoPath.trim() : '') ||
        (typeof args.workDir === 'string' ? args.workDir.trim() : '');
      if (!hintRepo && typeof args.service === 'string' && args.service.trim()) {
        const svc = cfg.services.find(
          (s) =>
            s.id.toLowerCase() === args.service.trim().toLowerCase() ||
            s.name.toLowerCase() === args.service.trim().toLowerCase(),
        );
        if (svc?.build.repoPath) hintRepo = svc.build.repoPath;
      }
      if (hintIssue || hintRepo) {
        task = this.backend.findActiveTaskForContext({
          issueKey: hintIssue || undefined,
          repoPath: hintRepo || undefined,
        });
      }
    }

    const taskId = task?.id || explicitTaskId || 'external-mcp-client';
    const autonomyLevel: AutonomyLevel = task?.autonomyLevel || cfg.policy.defaultAutonomyLevel;
    const gates = resolveEffectiveGates(cfg.policy.gates, task?.gatesOverride);
    return { cfg, taskId, task, autonomyLevel, gates };
  }

  private resolveEnvProfilesForTask(cfg: AppConfig, task?: DeliveryTask): ProjectEnvProfile[] {
    if (!task) return (cfg.environments || []).filter((e) => e.enabled);
    const relatedIds = new Set(
      [task.primaryServiceId, ...(task.relatedServiceIds || [])].filter(Boolean) as string[],
    );
    const explicitEnvIds = cfg.services
      .filter((s) => relatedIds.has(s.id))
      .flatMap((s) => s.envProfileIds || []);
    return matchProjectEnvironments(
      cfg.environments,
      task.repoPath,
      task.extraRepoPaths,
      explicitEnvIds,
    );
  }

  private resolveDbForTask(
    cfg: AppConfig,
    task: DeliveryTask | undefined,
    dbRef?: string,
  ): { db: DatabaseConnectionConfig; sshServer?: ServerConnectionConfig } {
    const matchedProfiles = this.resolveEnvProfilesForTask(cfg, task);
    const allProfiles = [
      ...matchedProfiles,
      ...(cfg.environments || []).filter((e) => e.enabled && !matchedProfiles.some((m) => m.id === e.id)),
    ];
    const allDbs = allProfiles.flatMap((p) => p.databases || []);
    if (allDbs.length === 0) {
      throw new Error('当前项目环境档案尚未配置任何数据库连接');
    }

    const cleanRef = (dbRef || '').trim().toLowerCase();
    let picked: DatabaseConnectionConfig | undefined;
    if (cleanRef) {
      picked = allDbs.find(
        (d) =>
          d.id.toLowerCase() === cleanRef ||
          (d.name || '').trim().toLowerCase() === cleanRef ||
          (d.database || '').trim().toLowerCase() === cleanRef,
      );
      if (!picked) {
        throw new Error(
          `未找到数据库连接「${dbRef}」。可用 dbId：${allDbs.map((d) => `${d.id}(${d.name})`).join(', ')}`,
        );
      }
    } else {
      const scopedDbs = matchedProfiles.flatMap((p) => p.databases || []);
      if (scopedDbs.length === 1) {
        picked = scopedDbs[0];
      } else if (allDbs.length === 1) {
        picked = allDbs[0];
      } else {
        throw new Error(
          `当前匹配到多个数据库，请显式传入 dbId：${(scopedDbs.length > 0 ? scopedDbs : allDbs)
            .map((d) => `${d.id}(${d.name || d.database || d.kind})`)
            .join(', ')}`,
        );
      }
    }

    const sshServer = picked.sshServerId
      ? cfg.servers.find((s) => s.id === picked!.sshServerId)
      : undefined;
    return { db: picked, sshServer };
  }

  private async executeTool(
    name: string,
    args: Record<string, any>,
    reqCtx: { taskId?: string; issueKey?: string },
  ): Promise<{ payload: Record<string, unknown>; isError?: boolean }> {
    const { cfg, taskId, task, autonomyLevel, gates } = this.resolveTaskContext(reqCtx, args);
    if (task?.id) {
      this.backend.onTaskActivity?.(task.id, name);
    }

    switch (name) {
      case 'agent_get_context': {
        const prefs = this.backend.getWorkflowPrefs();
        const sourceId = task?.sourceId;
        const relatedIds = new Set(
          [task?.primaryServiceId, ...(task?.relatedServiceIds || [])].filter(Boolean) as string[],
        );
        const services = cfg.services
          .filter((s) => s.enabled !== false && (relatedIds.size === 0 || relatedIds.has(s.id)))
          .map((s) => ({
            id: s.id,
            name: s.name,
            stack: s.stack,
            libraryOnly: Boolean(s.libraryOnly),
            repoPath: s.build.repoPath,
            subModule: s.build.subModule,
            deployKind: s.deploy?.kind,
            busy: this.backend.isServiceBusy(s),
          }));

        return {
          payload: {
            ok: true,
            taskId,
            boundTask: task
              ? {
                  id: task.id,
                  issueKey: task.issueKey,
                  externalId: task.externalId,
                  sourceId: task.sourceId,
                  sourceName: task.sourceName,
                  issueTitle: task.issueTitle,
                  repoPath: task.repoPath,
                  workDir: task.workDir,
                  mode: task.mode,
                  branchName: task.branchName,
                  phase: task.phase,
                }
              : null,
            policy: {
              globalAllowAutonomous: cfg.policy.allowAutonomousExecution,
              effectiveAutonomyLevel: autonomyLevel,
              gates,
            },
            services,
            handoffDefaults: sourceId
              ? {
                  defaultResolveAssignee: prefs.defaultResolveAssigneeBySource?.[sourceId] || null,
                  defaultAssignAssignee: prefs.defaultAssignAssigneeBySource?.[sourceId] || null,
                  roleAssignees: prefs.roleAssigneesBySource?.[sourceId] || [],
                }
              : {
                  roleAssigneesBySource: prefs.roleAssigneesBySource || {},
                },
          },
        };
      }

      case 'issue_list': {
        const items = this.backend.listIssues({
          sourceId: typeof args.sourceId === 'string' ? args.sourceId : undefined,
          status: typeof args.status === 'string' ? args.status : undefined,
          priority: typeof args.priority === 'string' ? args.priority : undefined,
          query: typeof args.query === 'string' ? args.query : undefined,
          parkedOnly: Boolean(args.parkedOnly),
          includeClosed: Boolean(args.includeClosed),
        });
        return { payload: { ok: true, count: items.length, issues: items } };
      }

      case 'issue_detail': {
        const ref = String(args.issueKey || reqCtx.issueKey || task?.issueKey || '').trim();
        const resolved = this.backend.resolveIssueByRef(ref);
        if (!resolved.issue) {
          return { payload: { ok: false, error: resolved.error || `未找到缺陷: ${ref}` }, isError: true };
        }
        const detail = await this.backend.getIssueDetail(resolved.issue.key);
        // Strip bulky base64 previewDataUrl to keep token usage lean; keep localPath for reading images
        const leanDetail = {
          ...detail,
          attachments: (detail.attachments || []).map(({ previewDataUrl: _drop, ...rest }) => rest),
        };
        return { payload: { ok: true, detail: leanDetail } };
      }

      case 'issue_workflow_meta': {
        const ref = String(args.issueKey || reqCtx.issueKey || task?.issueKey || '').trim();
        const resolved = this.backend.resolveIssueByRef(ref);
        if (!resolved.issue) {
          return { payload: { ok: false, error: resolved.error || `未找到缺陷: ${ref}` }, isError: true };
        }
        const meta = await this.backend.getIssueWorkflowMeta(resolved.issue.key, task?.id);
        return { payload: { ok: true, meta } };
      }

      case 'issue_park': {
        const ref = String(args.issueKey || reqCtx.issueKey || task?.issueKey || '').trim();
        const resolved = this.backend.resolveIssueByRef(ref);
        if (!resolved.issue) {
          return { payload: { ok: false, error: resolved.error || `未找到缺陷: ${ref}` }, isError: true };
        }
        const res = await this.backend.parkIssue(
          resolved.issue.key,
          Boolean(args.park),
          typeof args.note === 'string' ? args.note : undefined,
          typeof args.resumeAt === 'string' ? args.resumeAt : undefined,
        );
        return { payload: { ...res, issueKey: resolved.issue.key } };
      }

      case 'issue_resolve': {
        const ref = String(args.issueKey || reqCtx.issueKey || task?.issueKey || '').trim();
        const resolved = this.backend.resolveIssueByRef(ref);
        if (!resolved.issue) {
          return { payload: { ok: false, error: resolved.error || `未找到缺陷: ${ref}` }, isError: true };
        }
        const issue = resolved.issue;
        const prefs = this.backend.getWorkflowPrefs();
        const defaultRes = prefs.defaultResolveAssigneeBySource?.[issue.sourceId];
        const assignedTo =
          String(args.assignedTo || '').trim() ||
          defaultRes?.value ||
          issue.openedByAccount ||
          '';
        const comment = String(args.comment || '').trim();
        if (!comment) {
          return { payload: { ok: false, error: '流转备注 comment 不能为空' }, isError: true };
        }
        const resolution = typeof args.resolution === 'string' && args.resolution.trim() ? args.resolution.trim() : 'fixed';
        const isCodeFixResolution = resolution.toLowerCase() === 'fixed';

        // Closure Integrity Guard 1: reject resolving as "fixed" while non-baseline uncommitted changes remain in workDir
        if (isCodeFixResolution && task && task.mode !== 'analyze-only') {
          const checkDir = task.workDir || task.repoPath;
          if (checkDir) {
            const repoSummary = await inspectGitRepo(checkDir).catch(() => null);
            if (repoSummary?.isGitRepo && repoSummary.dirtyFiles.length > 0) {
              const baseline = task.baselineDirtyFiles || {};
              const nonBaselineDirty = repoSummary.dirtyFiles.filter((f) => !(f in baseline));
              if (nonBaselineDirty.length > 0) {
                return {
                  payload: {
                    ok: false,
                    status: 'uncommitted_changes',
                    dirtyFiles: nonBaselineDirty.slice(0, 20),
                    error: `工作区仍有 ${nonBaselineDirty.length} 个未提交代码改动（${nonBaselineDirty.slice(0, 5).join(', ')}），请先调用 workspace_commit_push 提交（若无需改代码请将 resolution 设为 bydesign/notrepro）。`,
                  },
                  isError: true,
                };
              }
            }
          }
        }

        // Closure Integrity Guard 2 & 3: unresolved deploy failure & undeployed code changes
        let hasUnresolvedDeployFailure = false;
        let hasUndeployedCodeChanges = false;
        if (isCodeFixResolution && task && task.mode !== 'analyze-only') {
          const latestDeployByService = new Map<string, string>();
          for (const dep of task.deployments || []) {
            if (!latestDeployByService.has(dep.serviceId)) {
              latestDeployByService.set(dep.serviceId, dep.status);
            }
          }
          for (const st of latestDeployByService.values()) {
            if (st === 'failed') {
              hasUnresolvedDeployFailure = true;
              break;
            }
          }

          const hasAnySuccessDeploy = (task.deployments || []).some(
            (d) => d.action === 'deploy' && d.status === 'success',
          );
          const deployableImpacted =
            (task.impact?.impactedServices || []).some((s) => s.needsDeploy) ||
            Boolean(
              task.hasCommittedCode &&
                task.primaryServiceId &&
                cfg.services.some(
                  (s) => s.id === task.primaryServiceId && !s.libraryOnly && Boolean(s.deploy),
                ),
            );
          if (deployableImpacted && !hasAnySuccessDeploy) {
            hasUndeployedCodeChanges = true;
          }
        }

        const gate = this.policyGate.checkWriteGate({
          taskId,
          tool: 'issue_resolve',
          globalAllowAutonomous: cfg.policy.allowAutonomousExecution,
          autonomyLevel,
          workMode: task?.mode,
          gates,
          approvalToken: typeof args.approvalToken === 'string' ? args.approvalToken : undefined,
          impact: task?.impact,
          hasUnresolvedDeployFailure,
          hasUndeployedCodeChanges,
          targetPayloadForDigest: {
            issueKey: issue.key,
            assignedTo,
            resolution,
            resolvedBuild: args.resolvedBuild || 'trunk',
          },
          approvalTitle: `确认标记解决缺陷 #${issue.externalId}`,
          approvalPreview: {
            proposedAction: `resolve #${issue.externalId} (${resolution})`,
            proposedAssignee: assignedTo || '(提单人)',
            proposedComment: comment,
          },
        });

        if (gate.evaluation.decision === 'deny') {
          return { payload: { ok: false, status: 'denied', reason: gate.evaluation.reason }, isError: true };
        }
        if (gate.evaluation.decision === 'require_approval' && gate.approval) {
          this.backend.markTaskWaitingApproval(taskId, gate.approval);
          return {
            payload: {
              ok: false,
              status: 'waiting_approval',
              approvalId: gate.approval.id,
              kind: gate.approval.kind,
              reason: gate.evaluation.reason,
              instruction: '已生成人工审批卡片，请汇总当前进展与拟写备注后结束本轮，等待用户批准后自动恢复继续。',
            },
          };
        }

        const handoffRes = await this.backend.handoffIssue({
          issueKey: issue.key,
          taskId: task?.id,
          action: 'resolve',
          assignedTo: assignedTo || undefined,
          resolution: typeof args.resolution === 'string' ? args.resolution : 'fixed',
          resolvedBuild: typeof args.resolvedBuild === 'string' ? args.resolvedBuild : 'trunk',
          consumed: typeof args.consumed === 'number' ? args.consumed : undefined,
          mailto: Array.isArray(args.mailto) ? args.mailto.map(String) : undefined,
          closeIssue: Boolean(args.closeIssue),
          comment,
        });
        return { payload: { ...handoffRes }, isError: !handoffRes.ok };
      }

      case 'issue_assign': {
        const ref = String(args.issueKey || reqCtx.issueKey || task?.issueKey || '').trim();
        const resolved = this.backend.resolveIssueByRef(ref);
        if (!resolved.issue) {
          return { payload: { ok: false, error: resolved.error || `未找到缺陷: ${ref}` }, isError: true };
        }
        const issue = resolved.issue;
        const comment = String(args.comment || '').trim();
        if (!comment) {
          return { payload: { ok: false, error: '转派备注 comment 不能为空' }, isError: true };
        }

        const prefs = this.backend.getWorkflowPrefs();
        const roleQuery = typeof args.role === 'string' ? args.role.trim() : '';
        let assignedTo = typeof args.assignedTo === 'string' ? args.assignedTo.trim() : '';
        let assignedToLabel: string | undefined;

        if (!assignedTo && roleQuery) {
          const matched = matchRoleAssignee(prefs.roleAssigneesBySource?.[issue.sourceId], roleQuery);
          if (!matched) {
            return {
              payload: {
                ok: false,
                error: `未在来源「${issue.sourceName}」的分工指派表中匹配到「${roleQuery}」，请改用 agent_request_approval 请人工确认指派对象`,
              },
              isError: true,
            };
          }
          assignedTo = matched.value;
          assignedToLabel = matched.label;
        }
        if (!assignedTo) {
          const fallback = prefs.defaultAssignAssigneeBySource?.[issue.sourceId];
          if (fallback?.value) {
            assignedTo = fallback.value;
            assignedToLabel = fallback.label;
          }
        }
        if (!assignedTo) {
          return {
            payload: { ok: false, error: '请提供 assignedTo 或 role 参数指定指派对象' },
            isError: true,
          };
        }

        const gate = this.policyGate.checkWriteGate({
          taskId,
          tool: 'issue_assign',
          globalAllowAutonomous: cfg.policy.allowAutonomousExecution,
          autonomyLevel,
          workMode: task?.mode,
          gates,
          approvalToken: typeof args.approvalToken === 'string' ? args.approvalToken : undefined,
          isRoleBasedAssign: Boolean(roleQuery),
          targetPayloadForDigest: {
            issueKey: issue.key,
            assignedTo,
            role: roleQuery || undefined,
          },
          approvalTitle: `确认转派缺陷 #${issue.externalId} 给 ${assignedToLabel || assignedTo}`,
          approvalPreview: {
            proposedAction: `assign #${issue.externalId}${roleQuery ? ` (role=${roleQuery})` : ''}`,
            proposedAssignee: assignedToLabel || assignedTo,
            proposedComment: comment,
          },
        });

        if (gate.evaluation.decision === 'deny') {
          return { payload: { ok: false, status: 'denied', reason: gate.evaluation.reason }, isError: true };
        }
        if (gate.evaluation.decision === 'require_approval' && gate.approval) {
          this.backend.markTaskWaitingApproval(taskId, gate.approval);
          return {
            payload: {
              ok: false,
              status: 'waiting_approval',
              approvalId: gate.approval.id,
              kind: gate.approval.kind,
              reason: gate.evaluation.reason,
              instruction: '已生成转派审批卡片，请说明转派理由与备注后结束本轮，等待用户批准后自动恢复继续。',
            },
          };
        }

        const handoffRes = await this.backend.handoffIssue({
          issueKey: issue.key,
          taskId: task?.id,
          action: 'assign',
          assignedTo,
          assignedToLabel,
          role: roleQuery || undefined,
          mailto: Array.isArray(args.mailto) ? args.mailto.map(String) : undefined,
          comment,
        });
        return { payload: { ...handoffRes }, isError: !handoffRes.ok };
      }

      case 'workspace_detect_impact': {
        const rawIds: string[] = Array.isArray(args.serviceIds) ? args.serviceIds.map(String) : [];
        const scopeIds =
          rawIds.length > 0
            ? rawIds
                .map((ref) => cfg.services.find((s) => s.id === ref || s.name === ref)?.id)
                .filter((id): id is string => Boolean(id))
            : undefined;
        const isWorktree =
          typeof args.isWorktree === 'boolean'
            ? args.isWorktree
            : task?.mode === 'worktree-fix' && !task?.integratedIntoBranch;

        const repoPathOverrides =
          task?.workDir &&
          task.repoPath &&
          path.resolve(task.workDir).toLowerCase() !== path.resolve(task.repoPath).toLowerCase()
            ? { [task.repoPath]: task.workDir }
            : undefined;

        const baselineDirtyFilesByRepo =
          task?.baselineDirtyFiles && Object.keys(task.baselineDirtyFiles).length > 0 && task.repoPath
            ? { [task.repoPath]: task.baselineDirtyFiles }
            : undefined;

        const impact = await analyzeWorkspaceImpact({
          services: cfg.services,
          scopeServiceIds: scopeIds,
          repoPathOverrides,
          baselineDirtyFilesByRepo,
          fallbackBaseRef: task?.resolvedBaseBranch || task?.baseBranch,
          isUnmergedWorktree: isWorktree,
        });
        if (task) this.backend.updateTaskImpact(task.id, impact);
        return { payload: { ok: true, impact } };
      }

      case 'workspace_git_preflight': {
        const workDir = String(args.workDir || task?.workDir || task?.repoPath || '').trim();
        if (!workDir) {
          return { payload: { ok: false, error: '未指定 workDir 且当前任务无绑定仓库' }, isError: true };
        }
        if (!isAllowedWorkspaceRepo(workDir, cfg, task)) {
          return {
            payload: { ok: false, error: `目录不在 Agent One 已注册的工作区白名单内: ${workDir}` },
            isError: true,
          };
        }
        const preflight = await this.backend.gitPreflight(workDir);
        return { payload: { ok: true, preflight } };
      }

      case 'workspace_commit_push': {
        const repoPath = String(args.repoPath || task?.workDir || task?.repoPath || '').trim();
        const files = Array.isArray(args.files) ? args.files.map(String) : [];
        const message = String(args.message || '').trim();
        const push = args.push !== false;

        if (!repoPath || files.length === 0 || !message) {
          return {
            payload: { ok: false, error: 'workspace_commit_push 需要有效的 repoPath、非空 files[] 与 message' },
            isError: true,
          };
        }
        if (!isAllowedWorkspaceRepo(repoPath, cfg, task)) {
          return {
            payload: { ok: false, error: `拒绝提交未在 Agent One 注册的外部目录: ${repoPath}` },
            isError: true,
          };
        }

        const baselineSet = new Set(Object.keys(task?.baselineDirtyFiles || {}));
        const hasDirtyUnrelatedFiles =
          baselineSet.size > 0 &&
          files.some((f) => baselineSet.has(f.replace(/\\/g, '/').replace(/^\.\//, '')));

        const gate = this.policyGate.checkWriteGate({
          taskId,
          tool: 'workspace_commit_push',
          globalAllowAutonomous: cfg.policy.allowAutonomousExecution,
          autonomyLevel,
          workMode: task?.mode,
          gates,
          approvalToken: typeof args.approvalToken === 'string' ? args.approvalToken : undefined,
          impact: task?.impact,
          explicitFiles: files,
          hasDirtyUnrelatedFiles,
          targetPayloadForDigest: {
            repoPath: path.resolve(repoPath).toLowerCase(),
            files: [...files].sort(),
            push,
          },
          approvalTitle: `确认提交${push ? '并推送' : ''} ${files.length} 个文件`,
          approvalPreview: {
            files,
            branch: task?.branchName,
            proposedAction: `git commit ${push ? '&& git push' : '(local only)'}: ${message}`,
          },
        });

        if (gate.evaluation.decision === 'deny') {
          return { payload: { ok: false, status: 'denied', reason: gate.evaluation.reason }, isError: true };
        }
        if (gate.evaluation.decision === 'require_approval' && gate.approval) {
          this.backend.markTaskWaitingApproval(taskId, gate.approval);
          return {
            payload: {
              ok: false,
              status: 'waiting_approval',
              approvalId: gate.approval.id,
              kind: gate.approval.kind,
              reason: gate.evaluation.reason,
              riskSignals: gate.evaluation.riskSignals,
              instruction: '代码提交/推送已触发审批门禁，请向用户汇总改动文件与验证结果后结束本轮，等待审批恢复。',
            },
          };
        }

        try {
          const commitRes: SafeCommitPushResult = await commitAndPushSelectedFiles({
            repoPath,
            files,
            message,
            push,
          });
          this.backend.onCommitPush?.({
            taskId: task?.id,
            issueKey: reqCtx.issueKey || task?.issueKey,
            repoPath,
            message,
            files,
            push,
            result: commitRes,
          });
          return { payload: { ...commitRes } };
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          this.backend.onCommitPush?.({
            taskId: task?.id,
            issueKey: reqCtx.issueKey || task?.issueKey,
            repoPath,
            message,
            files,
            push,
            error: errMsg,
          });
          return { payload: { ok: false, error: errMsg }, isError: true };
        }
      }

      case 'workspace_integrate_branch': {
        const repoPath = String(task?.repoPath || '').trim();
        const workDir = String(task?.workDir || task?.repoPath || '').trim();
        if (!repoPath || !workDir) {
          return {
            payload: { ok: false, error: '当前任务未绑定有效代码仓库，无法合入分支' },
            isError: true,
          };
        }
        if (!isAllowedWorkspaceRepo(workDir, cfg, task)) {
          return {
            payload: { ok: false, error: `目录不在 Agent One 工作区白名单内: ${workDir}` },
            isError: true,
          };
        }

        const strategy: 'merge-to-base' | 'create-pr' =
          args.strategy === 'create-pr' ? 'create-pr' : 'merge-to-base';
        let targetBranch = String(
          args.targetBranch || task?.resolvedBaseBranch || task?.baseBranch || '',
        )
          .trim()
          .replace(/^origin\//, '');
        if (!targetBranch || targetBranch === 'HEAD') {
          targetBranch = (await resolveActualBranchName(repoPath)) || '';
        }
        if (!targetBranch) {
          return {
            payload: {
              ok: false,
              error: '未能自动解析目标基线分支名，请显式传入 targetBranch（如 develop / test / main）',
            },
            isError: true,
          };
        }
        const push = args.push !== false;
        const cleanupWorktree = Boolean(args.cleanupWorktree);

        const gate = this.policyGate.checkWriteGate({
          taskId,
          tool: 'workspace_integrate_branch',
          globalAllowAutonomous: cfg.policy.allowAutonomousExecution,
          autonomyLevel,
          workMode: task?.mode,
          gates,
          approvalToken: typeof args.approvalToken === 'string' ? args.approvalToken : undefined,
          impact: task?.impact,
          targetPayloadForDigest: {
            repoPath: path.resolve(repoPath).toLowerCase(),
            sourceBranch: task?.branchName || '',
            targetBranch,
            strategy,
            push,
          },
          approvalTitle:
            strategy === 'create-pr'
              ? `确认创建 PR：${task?.branchName || '修复分支'} → ${targetBranch}`
              : `确认合入测试基线分支：${task?.branchName || '修复分支'} → ${targetBranch}`,
          approvalPreview: {
            branch: `${task?.branchName || 'HEAD'} → ${targetBranch}`,
            proposedAction:
              strategy === 'create-pr'
                ? `push & create PR -> ${targetBranch}`
                : `merge into ${targetBranch}${push ? ' & push origin' : ''}`,
          },
        });

        if (gate.evaluation.decision === 'deny') {
          return { payload: { ok: false, status: 'denied', reason: gate.evaluation.reason }, isError: true };
        }
        if (gate.evaluation.decision === 'require_approval' && gate.approval) {
          this.backend.markTaskWaitingApproval(taskId, gate.approval);
          return {
            payload: {
              ok: false,
              status: 'waiting_approval',
              approvalId: gate.approval.id,
              kind: gate.approval.kind,
              reason: gate.evaluation.reason,
              instruction: '分支集成合入已触发审批门禁，请向用户汇总提交内容与目标基线后结束本轮等待批准。',
            },
          };
        }

        const intRes = await integrateWorktreeToTargetBranch({
          repoPath,
          workDir,
          targetBranch,
          strategy,
          push,
          cleanupWorktree,
          prTitle: typeof args.prTitle === 'string' ? args.prTitle : task ? `fix(#${task.externalId}): ${task.issueTitle}` : undefined,
          prBody: typeof args.prBody === 'string' ? args.prBody : undefined,
        });
        this.backend.onBranchIntegrated?.({
          taskId: task?.id,
          issueKey: reqCtx.issueKey || task?.issueKey,
          result: intRes,
        });
        return { payload: { ...intRes }, isError: !intRes.ok };
      }

      case 'deploy_list_services': {
        const stackFilter = typeof args.stack === 'string' ? args.stack.trim().toLowerCase() : '';
        const list = cfg.services
          .filter((s) => !stackFilter || s.stack === stackFilter)
          .map((s) => {
            const server = s.deploy ? cfg.servers.find((srv) => srv.id === s.deploy?.serverId) : undefined;
            return {
              id: s.id,
              name: s.name,
              displayName: s.displayName || s.name,
              enabled: s.enabled,
              stack: s.stack,
              libraryOnly: Boolean(s.libraryOnly),
              repoPath: s.build.repoPath,
              subModule: s.build.subModule,
              deployKind: s.deploy?.kind || 'library-only',
              serverName: server ? `${server.name} (${server.host}:${server.port})` : undefined,
              manualDependsOn: s.manualDependsOn || [],
              busy: this.backend.isServiceBusy(s),
            };
          });
        return { payload: { ok: true, count: list.length, services: list } };
      }

      case 'deploy_inspect': {
        const service = this.resolveService(String(args.service || ''));
        const inspect = await this.backend.inspectService(service);
        return { payload: { ok: true, inspect } };
      }

      case 'deploy_dry_run': {
        const service = this.resolveService(String(args.service || ''));
        const plan = await this.backend.dryRunDeploy(service);
        return { payload: { ok: true, plan } };
      }

      case 'deploy_run': {
        const service = this.resolveService(String(args.service || ''));
        const skipBuild = Boolean(args.skipBuild);
        const skipHealthCheck = Boolean(args.skipHealthCheck);
        const installLocally = Boolean(args.installLocally);
        const isWorktreeBranch = task?.mode === 'worktree-fix' && !task?.integratedIntoBranch;
        const hasDirtyUnrelatedFiles =
          task?.mode === 'current-branch-fix' &&
          Boolean(task.baselineDirtyFiles && Object.keys(task.baselineDirtyFiles).length > 0);

        const gate = this.policyGate.checkWriteGate({
          taskId,
          tool: 'deploy_run',
          globalAllowAutonomous: cfg.policy.allowAutonomousExecution,
          autonomyLevel,
          workMode: task?.mode,
          gates,
          approvalToken: typeof args.approvalToken === 'string' ? args.approvalToken : undefined,
          deployRetriesUsed: task?.deployRetries || 0,
          impact: task?.impact,
          isWorktreeBranch,
          hasDirtyUnrelatedFiles,
          targetPayloadForDigest: {
            serviceId: service.id,
            skipBuild,
            installLocally,
          },
          approvalTitle: `确认${installLocally || service.libraryOnly ? '构建安装' : '构建并发布'}服务 ${service.name}`,
          approvalPreview: {
            services: [service.name],
            branch: task?.branchName,
            proposedAction: `deploy_run(${service.name}, stack=${service.stack}, target=${service.deploy?.kind || 'local-install'})`,
          },
        });

        if (gate.evaluation.decision === 'deny') {
          return { payload: { ok: false, status: 'denied', reason: gate.evaluation.reason }, isError: true };
        }
        if (gate.evaluation.decision === 'require_approval' && gate.approval) {
          this.backend.markTaskWaitingApproval(taskId, gate.approval);
          return {
            payload: {
              ok: false,
              status: 'waiting_approval',
              approvalId: gate.approval.id,
              kind: gate.approval.kind,
              reason: gate.evaluation.reason,
              riskSignals: gate.evaluation.riskSignals,
              instruction: '发版操作已触发审批门禁，请向用户展示拟发版服务、改动与验证结果并结束本轮，待用户批准后自动唤醒继续。',
            },
          };
        }

        const deployRes = await this.backend.runDeploy({
          service,
          taskId: task?.id,
          skipBuild,
          skipHealthCheck,
          installLocally,
        });

        if (!deployRes.ok) {
          const failedRetries = task ? this.backend.incrementTaskDeployRetries(task.id) : 0;
          if (
            gates.onDeployFailure === 'auto-rollback' &&
            !installLocally &&
            !service.libraryOnly &&
            service.deploy
          ) {
            const autoRollback = await this.backend.rollbackService({
              service,
              latest: true,
              taskId: task?.id,
            });
            return {
              payload: {
                ...deployRes,
                failedDeployRetries: failedRetries,
                failurePolicy: 'auto-rollback',
                autoRollback,
              },
              isError: true,
            };
          }

          if (gates.onDeployFailure === 'pause-for-human') {
            const pauseApproval = this.policyGate.createApprovalRequest({
              taskId,
              kind: 'decision',
              title: `发布失败需人工介入：${service.name}`,
              reason: `步骤 ${deployRes.failedStep || 'deploy'} 失败：${deployRes.summary}`,
              targetDigest: computeTargetDigest({
                kind: 'deploy-failure-pause',
                serviceId: service.id,
                failedStep: deployRes.failedStep,
                failedRetries,
              }),
              preview: {
                services: [service.name],
                proposedAction: `处理 ${service.name} 发布失败（重试 / 回滚 / 人工接管）`,
              },
            });
            this.backend.markTaskWaitingApproval(taskId, pauseApproval);
            return {
              payload: {
                ...deployRes,
                failedDeployRetries: failedRetries,
                status: 'waiting_approval',
                approvalId: pauseApproval.id,
                failurePolicy: 'pause-for-human',
                instruction: '发布失败已触发人工介入策略，请汇总报错日志并结束本轮等待人工指示。',
              },
              isError: true,
            };
          }

          return {
            payload: {
              ...deployRes,
              failedDeployRetries: failedRetries,
              failurePolicy: 'return-logs-to-agent',
            },
            isError: true,
          };
        }

        return { payload: { ...deployRes }, isError: false };
      }

      case 'deploy_run_plan': {
        if (!this.backend.runDeployPlan) {
          return { payload: { ok: false, error: '当前运行环境不支持 deploy_run_plan' }, isError: true };
        }
        const rawIds: string[] = Array.isArray(args.serviceIds) ? args.serviceIds.map(String) : [];
        const scopeIds =
          rawIds.length > 0
            ? rawIds
                .map((ref) => cfg.services.find((s) => s.id === ref || s.name === ref)?.id)
                .filter((id): id is string => Boolean(id))
            : undefined;
        const skipHealthCheck = Boolean(args.skipHealthCheck);
        const isWorktreeBranch = task?.mode === 'worktree-fix' && !task?.integratedIntoBranch;
        const hasDirtyUnrelatedFiles =
          task?.mode === 'current-branch-fix' &&
          Boolean(task.baselineDirtyFiles && Object.keys(task.baselineDirtyFiles).length > 0);

        const repoPathOverrides =
          task?.workDir &&
          task.repoPath &&
          path.resolve(task.workDir).toLowerCase() !== path.resolve(task.repoPath).toLowerCase()
            ? { [task.repoPath]: task.workDir }
            : undefined;
        const baselineDirtyFilesByRepo =
          task?.baselineDirtyFiles && Object.keys(task.baselineDirtyFiles).length > 0 && task.repoPath
            ? { [task.repoPath]: task.baselineDirtyFiles }
            : undefined;

        const impact =
          !scopeIds && task?.impact && task.impact.releasePlan.length > 0
            ? task.impact
            : await analyzeWorkspaceImpact({
                services: cfg.services,
                scopeServiceIds: scopeIds,
                repoPathOverrides,
                baselineDirtyFilesByRepo,
                fallbackBaseRef: task?.resolvedBaseBranch || task?.baseBranch,
                isUnmergedWorktree: isWorktreeBranch,
              });
        if (task) this.backend.updateTaskImpact(task.id, impact);

        const activePlanSteps = impact.releasePlan.filter((s) => s.action !== 'skip-docs-only');
        if (activePlanSteps.length === 0) {
          return {
            payload: {
              ok: true,
              summary: '当前影响分析无可构建/可发布服务步骤（或仅文档改动），无需执行发布。',
              steps: [],
            },
          };
        }

        const deployableCount = activePlanSteps.filter((s) => s.action === 'build-and-deploy').length;
        const planSummaryNames = activePlanSteps.map(
          (s) => `${s.order}. ${s.serviceName}${s.action === 'local-install' ? ' [本地安装]' : ' [构建发版]'}`,
        );

        const gate = this.policyGate.checkWriteGate({
          taskId,
          tool: 'deploy_run_plan',
          globalAllowAutonomous: cfg.policy.allowAutonomousExecution,
          autonomyLevel,
          workMode: task?.mode,
          gates,
          approvalToken: typeof args.approvalToken === 'string' ? args.approvalToken : undefined,
          deployRetriesUsed: task?.deployRetries || 0,
          impact,
          targetServiceCount: Math.max(deployableCount, activePlanSteps.length > 1 ? 2 : 1),
          isWorktreeBranch,
          hasDirtyUnrelatedFiles,
          targetPayloadForDigest: {
            planSteps: activePlanSteps.map((s) => ({ serviceId: s.serviceId, action: s.action })),
            skipHealthCheck,
          },
          approvalTitle: `确认按拓扑顺序执行发布计划（共 ${activePlanSteps.length} 步）`,
          approvalPreview: {
            services: planSummaryNames,
            branch: task?.integratedIntoBranch || task?.branchName,
            proposedAction: `deploy_run_plan: ${planSummaryNames.join(' → ')}`,
          },
        });

        if (gate.evaluation.decision === 'deny') {
          return { payload: { ok: false, status: 'denied', reason: gate.evaluation.reason }, isError: true };
        }
        if (gate.evaluation.decision === 'require_approval' && gate.approval) {
          this.backend.markTaskWaitingApproval(taskId, gate.approval);
          return {
            payload: {
              ok: false,
              status: 'waiting_approval',
              approvalId: gate.approval.id,
              kind: gate.approval.kind,
              reason: gate.evaluation.reason,
              plan: activePlanSteps,
              instruction: '整张多服务拓扑发布计划已生成单次审批卡，请汇总计划清单并结束本轮，用户批准一次后将自动按序跑完全程。',
            },
          };
        }

        const planRes = await this.backend.runDeployPlan({
          taskId: task?.id,
          serviceIds: activePlanSteps.map((s) => s.serviceId),
          skipHealthCheck,
        });
        if (!planRes.ok && task) {
          this.backend.incrementTaskDeployRetries(task.id);
        }
        return { payload: { ...planRes }, isError: !planRes.ok };
      }

      case 'deploy_status': {
        const service = this.resolveService(String(args.service || ''));
        const status = await this.backend.checkServiceStatus(service);
        return { payload: { ok: true, status } };
      }

      case 'deploy_logs': {
        const service = this.resolveService(String(args.service || ''));
        const lines = typeof args.lines === 'number' ? args.lines : 120;
        const logs = await this.backend.fetchServiceLogs(service, lines);
        return { payload: { ok: true, service: service.name, lines, logs } };
      }

      case 'deploy_backups': {
        const service = this.resolveService(String(args.service || ''));
        const backups = await this.backend.listServiceBackups(service);
        return { payload: { ok: true, service: service.name, count: backups.length, backups } };
      }

      case 'deploy_rollback': {
        const service = this.resolveService(String(args.service || ''));
        const latest = Boolean(args.latest);
        const backupName = typeof args.backupName === 'string' ? args.backupName.trim() : undefined;
        if (!latest && !backupName) {
          return {
            payload: { ok: false, error: '回滚请传入 latest: true 或指定 backupName' },
            isError: true,
          };
        }

        const gate = this.policyGate.checkWriteGate({
          taskId,
          tool: 'deploy_rollback',
          globalAllowAutonomous: cfg.policy.allowAutonomousExecution,
          autonomyLevel,
          workMode: task?.mode,
          gates,
          approvalToken: typeof args.approvalToken === 'string' ? args.approvalToken : undefined,
          targetPayloadForDigest: {
            serviceId: service.id,
            latest,
            backupName: backupName || '',
          },
          approvalTitle: `确认回滚服务 ${service.name}`,
          approvalPreview: {
            services: [service.name],
            proposedAction: `rollback(${service.name}, ${latest ? 'latest' : backupName})`,
          },
        });

        if (gate.evaluation.decision === 'deny') {
          return { payload: { ok: false, status: 'denied', reason: gate.evaluation.reason }, isError: true };
        }
        if (gate.evaluation.decision === 'require_approval' && gate.approval) {
          this.backend.markTaskWaitingApproval(taskId, gate.approval);
          return {
            payload: {
              ok: false,
              status: 'waiting_approval',
              approvalId: gate.approval.id,
              kind: gate.approval.kind,
              reason: gate.evaluation.reason,
              instruction: '回滚操作需人工确认，请汇总原因后结束本轮等待批准。',
            },
          };
        }

        const rbRes = await this.backend.rollbackService({
          service,
          latest,
          backupName,
          taskId: task?.id,
        });
        return { payload: { ...rbRes }, isError: !rbRes.ok };
      }

      case 'agent_request_approval': {
        const title = String(args.title || '').trim();
        const reason = String(args.reason || '').trim();
        if (!title || !reason) {
          return { payload: { ok: false, error: 'agent_request_approval 需要提供 title 与 reason' }, isError: true };
        }
        const explicitOptions = normalizeApprovalOptions(args.options);
        const inferredOptions =
          explicitOptions.length > 0 ? explicitOptions : extractApprovalOptionsFromText(reason);
        const approval = this.policyGate.createApprovalRequest({
          taskId,
          kind: 'decision',
          title,
          reason,
          targetDigest: computeTargetDigest({ kind: 'decision', title, reason, services: args.services, files: args.files }),
          preview: {
            services: Array.isArray(args.services) ? args.services.map(String) : undefined,
            files: Array.isArray(args.files) ? args.files.map(String) : undefined,
            proposedAction: typeof args.proposedAction === 'string' ? args.proposedAction : undefined,
            proposedAssignee: typeof args.proposedAssignee === 'string' ? args.proposedAssignee : undefined,
            proposedComment: typeof args.proposedComment === 'string' ? args.proposedComment : undefined,
            options: inferredOptions.length > 0 ? inferredOptions : undefined,
          },
        });
        this.backend.markTaskWaitingApproval(taskId, approval);
        return {
          payload: {
            ok: true,
            status: 'waiting_approval',
            approvalId: approval.id,
            kind: approval.kind,
            instruction: '已向用户发送人工审批卡片，请结束本轮并等待用户审批回复后自动恢复继续。',
          },
        };
      }

      case 'agent_save_memory': {
        const rule = String(args.rule || '').trim();
        if (!rule) {
          return { payload: { ok: false, error: 'agent_save_memory 需要提供 rule' }, isError: true };
        }
        const categoryRaw = String(args.category || 'general');
        const category: MemorySuggestion['category'] = (
          ['routing', 'deploy', 'code', 'workflow', 'general'].includes(categoryRaw)
            ? categoryRaw
            : 'general'
        ) as MemorySuggestion['category'];
        const reason = String(args.reason || '由 Agent 在执行中自动提炼').trim();
        const applyImmediately = Boolean(args.applyImmediately);

        if (!this.backend.saveMemoryRule) {
          return { payload: { ok: false, error: '当前运行环境不支持写入 Agent 记忆' }, isError: true };
        }

        // Resolve or auto-infer memory scope (global / service / source)
        let scope: MemoryScope = 'global';
        let scopeTargetId: string | undefined;
        let scopeLabel: string | undefined;
        const explicitScope = typeof args.scope === 'string' ? args.scope.trim() : '';
        const explicitSvcRef = typeof args.service === 'string' ? args.service.trim() : '';

        if (explicitScope === 'service' || explicitSvcRef) {
          const svc = explicitSvcRef
            ? cfg.services.find(
                (s) =>
                  s.id.toLowerCase() === explicitSvcRef.toLowerCase() ||
                  s.name.toLowerCase() === explicitSvcRef.toLowerCase(),
              )
            : task?.primaryServiceId
              ? cfg.services.find((s) => s.id === task.primaryServiceId)
              : undefined;
          if (svc) {
            scope = 'service';
            scopeTargetId = svc.id;
            scopeLabel = `服务:${svc.displayName || svc.name}`;
          }
        } else if (explicitScope === 'source') {
          if (task?.sourceId && !task.issueKey.startsWith('chat:')) {
            scope = 'source';
            scopeTargetId = task.sourceId;
            scopeLabel = `来源:${task.sourceName}`;
          }
        } else if (!explicitScope) {
          if ((category === 'code' || category === 'deploy') && task?.primaryServiceId) {
            const svc = cfg.services.find((s) => s.id === task.primaryServiceId);
            if (svc) {
              scope = 'service';
              scopeTargetId = svc.id;
              scopeLabel = `服务:${svc.displayName || svc.name}`;
            }
          } else if ((category === 'routing' || category === 'workflow') && task?.sourceId && !task.issueKey.startsWith('chat:')) {
            scope = 'source';
            scopeTargetId = task.sourceId;
            scopeLabel = `来源:${task.sourceName}`;
          }
        }

        const res = this.backend.saveMemoryRule({
          rule,
          category,
          scope,
          scopeTargetId,
          scopeLabel,
          reason,
          applyImmediately,
          taskId: task?.id || (taskId !== 'external-mcp-client' ? taskId : undefined),
        });
        return { payload: res, isError: !res.ok };
      }

      case 'env_db_schema': {
        const { db, sshServer } = this.resolveDbForTask(
          cfg,
          task,
          typeof args.dbId === 'string' ? args.dbId : undefined,
        );
        const res = await inspectDatabaseSchema({
          db,
          table: typeof args.table === 'string' ? args.table : undefined,
          keyword: typeof args.keyword === 'string' ? args.keyword : undefined,
          sshServer,
        });
        this.backend.onLog?.(
          res.ok ? 'info' : 'warn',
          `[env_db_schema] ${db.name || db.id}: ${res.ok ? `返回 ${res.rowCount} 条结构记录 (${res.durationMs}ms)` : res.error}`,
        );
        return { payload: { ...res }, isError: !res.ok };
      }

      case 'env_db_query': {
        const query = String(args.query || '').trim();
        if (!query) {
          return { payload: { ok: false, error: 'env_db_query 需要提供只读 SQL 或 Redis 查询语句 (query)' }, isError: true };
        }
        const { db, sshServer } = this.resolveDbForTask(
          cfg,
          task,
          typeof args.dbId === 'string' ? args.dbId : undefined,
        );
        const res: DbQueryResult = await executeReadOnlyDbQuery({
          db,
          query,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
          sshServer,
        });
        this.backend.onLog?.(
          res.ok ? 'info' : 'warn',
          `[env_db_query] ${db.name || db.id}: ${res.ok ? `返回 ${res.rowCount} 行 (${res.durationMs}ms)` : res.error}`,
        );
        return { payload: { ...res }, isError: !res.ok };
      }

      case 'env_http_verify': {
        const method = String(args.method || 'GET').trim().toUpperCase();
        if ((autonomyLevel === 'analyze-only' || task?.mode === 'analyze-only') && method !== 'GET' && method !== 'HEAD') {
          return {
            payload: {
              ok: false,
              error: `当前任务处于只读模式 (analyze-only)，env_http_verify 仅允许 GET/HEAD，拒绝 ${method}`,
            },
            isError: true,
          };
        }
        const envProfiles = this.resolveEnvProfilesForTask(cfg, task);
        const watchSvc =
          typeof args.watchService === 'string' && args.watchService.trim()
            ? this.resolveService(args.watchService)
            : undefined;
        const result = await runHttpVerifyProbe({
          config: cfg,
          envProfiles,
          endpointId: typeof args.endpointId === 'string' ? args.endpointId : undefined,
          url: typeof args.url === 'string' ? args.url : undefined,
          method,
          headers: args.headers && typeof args.headers === 'object' ? args.headers : undefined,
          body: typeof args.body === 'string' ? args.body : undefined,
          expectStatus: typeof args.expectStatus === 'number' ? args.expectStatus : undefined,
          expectBodyContains: typeof args.expectBodyContains === 'string' ? args.expectBodyContains : undefined,
          watchService: watchSvc,
          fetchServiceLogs: watchSvc
            ? (svc, lines) => this.backend.fetchServiceLogs(svc, lines)
            : undefined,
        });
        this.backend.onHttpVerified?.({
          taskId: task?.id,
          issueKey: reqCtx.issueKey || task?.issueKey,
          result,
        });
        return { payload: { ...result }, isError: !result.ok };
      }

      case 'memory_search_cases': {
        const query = String(args.query || '').trim();
        if (!query) {
          return { payload: { ok: false, error: 'memory_search_cases 需要提供搜索关键词 (query)' }, isError: true };
        }
        const hits = this.backend.searchSimilarCases
          ? this.backend.searchSimilarCases({
              query,
              service: typeof args.service === 'string' ? args.service : undefined,
              excludeIssueKey: task?.issueKey,
              limit: typeof args.limit === 'number' ? args.limit : 5,
            })
          : [];
        return { payload: { ok: true, count: hits.length, hits } };
      }

      case 'agent_submit_triage': {
        if (!task) {
          return { payload: { ok: false, error: 'agent_submit_triage 需要绑定有效的 taskId' }, isError: true };
        }
        if (!this.backend.submitTriageVerdict) {
          return { payload: { ok: false, error: '当前运行环境不支持提交初诊结论' }, isError: true };
        }
        const targetRef = typeof args.targetService === 'string' ? args.targetService.trim() : '';
        const matchedSvc = targetRef
          ? cfg.services.find(
              (s) =>
                s.id.toLowerCase() === targetRef.toLowerCase() ||
                s.name.toLowerCase() === targetRef.toLowerCase(),
            )
          : undefined;
        const verdict: TriageVerdict = {
          confidence:
            args.confidence === 'high' || args.confidence === 'medium' || args.confidence === 'low'
              ? args.confidence
              : 'medium',
          ownerRole: (args.ownerRole || 'backend') as WorkflowRoleKey,
          targetServiceId: matchedSvc?.id,
          targetServiceName: matchedSvc?.displayName || matchedSvc?.name || (targetRef || undefined),
          rootCause: String(args.rootCause || '').trim(),
          suspectFiles: Array.isArray(args.suspectFiles) ? args.suspectFiles.map(String).slice(0, 15) : undefined,
          recommendedNext:
            args.recommendedNext === 'escalate-to-fix' ||
            args.recommendedNext === 'assign-role' ||
            args.recommendedNext === 'wait-human'
              ? args.recommendedNext
              : 'wait-human',
          proposedComment: typeof args.proposedComment === 'string' ? args.proposedComment.trim() : undefined,
          submittedAt: new Date().toISOString(),
        };
        if (!verdict.rootCause) {
          return { payload: { ok: false, error: 'rootCause 不能为空' }, isError: true };
        }
        const res = await this.backend.submitTriageVerdict({ taskId: task.id, verdict });
        return { payload: res, isError: !res.ok };
      }

      default:
        return { payload: { ok: false, error: `未知 MCP 工具: ${name}` }, isError: true };
    }
  }
}
