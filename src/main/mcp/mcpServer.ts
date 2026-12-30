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
  DeliveryTask,
  DeployPlan,
  DeployResult,
  ImpactAnalysisResult,
  IssueDetail,
  IssueHandoffRequest,
  IssueHandoffResult,
  IssueItem,
  IssueWorkflowMeta,
  McpRuntimeMetadata,
  MemorySuggestion,
  RepoGitPreflight,
  ServiceAsset,
  ServiceInspectResult,
  ServiceRuntimeStatus,
  WorkflowPreferences,
} from '../../shared/types';
import { matchRoleAssignee } from '../../shared/workflowRoles';
import { commitAndPushSelectedFiles, type SafeCommitPushResult } from '../release-engine/gitService';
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
    reason: string;
    applyImmediately?: boolean;
    taskId?: string;
  }) => { ok: boolean; applied?: boolean; duplicate?: boolean; suggestionId?: string; message: string };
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
      '将对话中学到的可复用团队习惯、分工指派偏好、构建/发版注意事项沉淀为 Agent One 记忆（默认生成待确认建议卡；用户明确说“记住/以后都这样”时可传 applyImmediately: true 直接写入）。',
    inputSchema: {
      type: 'object',
      properties: {
        rule: { type: 'string', description: '简洁明确的中文习惯或规则（1 句话）' },
        category: {
          type: 'string',
          enum: ['routing', 'deploy', 'code', 'workflow', 'general'],
          description: '记忆分类',
        },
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

    this.backend.onLog?.('success', `本地 MCP Server 已启动: ${metadata.url} (19 tools)`);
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
          serverInfo: { name: 'agenti', version: '0.1.0' },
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

  private async executeTool(
    name: string,
    args: Record<string, any>,
    reqCtx: { taskId?: string; issueKey?: string },
  ): Promise<{ payload: Record<string, unknown>; isError?: boolean }> {
    const { cfg, taskId, task, autonomyLevel, gates } = this.resolveTaskContext(reqCtx, args);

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

        const gate = this.policyGate.checkWriteGate({
          taskId,
          tool: 'issue_resolve',
          globalAllowAutonomous: cfg.policy.allowAutonomousExecution,
          autonomyLevel,
          workMode: task?.mode,
          gates,
          approvalToken: typeof args.approvalToken === 'string' ? args.approvalToken : undefined,
          impact: task?.impact,
          targetPayloadForDigest: {
            issueKey: issue.key,
            assignedTo,
            resolution: args.resolution || 'fixed',
            resolvedBuild: args.resolvedBuild || 'trunk',
          },
          approvalTitle: `确认标记解决缺陷 #${issue.externalId}`,
          approvalPreview: {
            proposedAction: `resolve #${issue.externalId} (${args.resolution || 'fixed'})`,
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
            : task?.mode === 'worktree-fix';

        const repoPathOverrides =
          task?.workDir &&
          task.repoPath &&
          path.resolve(task.workDir).toLowerCase() !== path.resolve(task.repoPath).toLowerCase()
            ? { [task.repoPath]: task.workDir }
            : undefined;

        const impact = await analyzeWorkspaceImpact({
          services: cfg.services,
          scopeServiceIds: scopeIds,
          repoPathOverrides,
          fallbackBaseRef: task?.baseBranch,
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
        const isWorktreeBranch = task?.mode === 'worktree-fix';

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
        const res = this.backend.saveMemoryRule({
          rule,
          category,
          reason,
          applyImmediately,
          taskId: task?.id || (taskId !== 'external-mcp-client' ? taskId : undefined),
        });
        return { payload: res, isError: !res.ok };
      }

      default:
        return { payload: { ok: false, error: `未知 MCP 工具: ${name}` }, isError: true };
    }
  }
}
