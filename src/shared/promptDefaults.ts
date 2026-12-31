import type { PromptTemplateItem } from './types';

export const DEFAULT_PROMPT_TEMPLATE_ID = 'tpl-full-auto';

export const FULL_AUTO_MCP_TEMPLATE = [
  '请作为资深研发交付工程师排查并闭环处理当前缺陷，优先通过内置 **Agent One MCP 工具链**完成确定性操作（严禁绕过 MCP 强行执行 `git push --force` 或猜测明文凭据）：',
  '1. **获取上下文与定根因**：先调用 `agent_get_context`（了解有效闭环等级、安全门禁、关联服务与分工指派表），结合缺陷描述、历史相似案例（可用 `memory_search_cases` 检索）、已下载的本地截图、只读数据库工具（`env_db_schema` / `env_db_query`）和代码仓库准确定位根因；',
  '2. **最小侵入修复与验证**：仅修改与本缺陷直接相关的代码，运行必要的编译/单元测试确保通过；若发现需求有歧义、涉及高危数据变更或定位不明确，直接调用 `agent_request_approval`（多方案请务必传 `options[]`）请人工决策并结束本轮等待；',
  '3. **自动识别影响范围与依赖顺序**：修改完成后务必调用 `workspace_detect_impact`，核对受影响的 Java/前端/Node 服务列表、拓扑发布顺序 (`releasePlan`) 与风险信号 (`riskSignals`)；',
  '4. **精准提交、合入基线与受控发版**：',
  '   - 推送主分支/共享分支前先拉取远端最新代码（严禁强推），再调用 `workspace_commit_push` 仅提交本缺陷明确修改的 `files[]` 并推送（工具也会自动 `fetch` 并在落后时安全 `rebase --autostash`）；',
  '   - 若当前处于独立 Worktree 修复分支，提交后调用 `workspace_integrate_branch` 将修复分支无冲突合入目标测试基线分支（如 `develop` / `test`）并推送；',
  '   - 若涉及多个依赖服务（或公共库 + 下游服务），优先调用 `deploy_run_plan` 一次性按拓扑序串行构建、发布与健康校验；单服务可调用 `deploy_run`；若发版失败，可根据 `failedStep` 与 `tailLog` 或调用 `deploy_logs` 自愈排查；',
  '   - 发版后若环境档案中配置了测试接口端点，建议调用 `env_http_verify`（配合 `watchService` 日志增量无异常断言）完成业务级自验；',
  '   - **遇到审批拦截 (`status: "waiting_approval"`)**：请立即清晰汇总当前进度、改动说明与待审批事项后结束本轮，等待用户在 Agent One 界面审批后自动唤醒本会话继续执行；',
  '5. **平台闭环流转**：',
  '   - 本端修复并校验通过：调用 `issue_resolve` 写入结构清晰、测试同学可直接照做复测的中文备注并指派给复测人；',
  '   - 定位后需转交其他分工（产品/前端/后端/运维等）：调用 `issue_assign`（可传 `role` 自动匹配分工表）写明根因线索与待配合事项；',
  '6. **安全红线**：数据库查询必须通过 `env_db_query` / `env_db_schema` 只读工具完成；严禁泄露任何凭据或密码；严禁未提交/未验证即发版或关单。',
].join('\n');

export const APPROVE_RELEASE_MCP_TEMPLATE = [
  '请作为资深工程师排查并修复以下缺陷（采用「发版前人工确认」闭环模式）：',
  '1. 先调用 `agent_get_context` 了解任务策略与关联服务，结合缺陷详情、本地截图、`memory_search_cases` 与 `env_db_query` 定位根因；',
  '2. 采用最小侵入原则修改代码并完成本地编译/单元测试验证；',
  '3. 调用 `workspace_detect_impact` 确认受影响服务与风险信号；推送主分支/共享分支前先拉取远端最新代码，通过 `workspace_commit_push` 精准提交相关文件并推送，若在 Worktree 分支再调用 `workspace_integrate_branch` 合入测试基线；',
  '4. 调用 `deploy_run_plan`（多服务）或 `deploy_run`（单服务）时策略网关会暂停并弹出人工审批卡片——收到 `waiting_approval` 返回后请清晰汇总改动文件、验证结果和拟发版服务清单并结束本轮，等待用户批准后自动继续完成发版、`env_http_verify` 业务自验与 `issue_resolve` 流转。',
].join('\n');

export const ANALYZE_TRIAGE_MCP_TEMPLATE = [
  '请作为资深工程师对以下缺陷进行**只读排查定位与分工研判**（严禁修改业务代码、推送、发版或改单）：',
  '1. 可调用 `agent_get_context`、`issue_detail`、`issue_workflow_meta`、`memory_search_cases`、`env_db_schema`/`env_db_query` 与 `deploy_status`/`deploy_logs` 等只读 MCP 工具辅助排查；',
  '2. 准确定位问题根因、涉及服务与具体代码行，判断归属分工（产品 / 前端 / 后端 / 测试 / 运维）并给出建议转派对象与修复方案；',
  '3. **务必调用 `agent_submit_triage`** 提交结构化初诊结论（包含 `confidence`、`ownerRole`、`targetService`、`rootCause`、`suspectFiles`、`recommendedNext` 与 `proposedComment`），方便用户在界面一键切入目标服务 Worktree 修复或采纳转派；',
  '4. 最终回复按「问题根因与证据 / 归属分工与建议接收人 / 推荐修复方案与影响范围」分点清晰输出。',
].join('\n');

export function createDefaultPromptTemplates(): PromptTemplateItem[] {
  return [
    {
      id: DEFAULT_PROMPT_TEMPLATE_ID,
      name: '全自动闭环（MCP 自主修复 + 发版 + 流转）',
      description: 'Agent 自主编排 Agent One MCP 工具链完成修复、影响识别、推送、拓扑发版与缺陷流转，触碰门禁自动停下待审批。',
      content: FULL_AUTO_MCP_TEMPLATE,
      builtin: true,
    },
    {
      id: 'tpl-approve-release',
      name: '发版前确认（自动修复推送，发版待审批）',
      description: '自动修复、验证并提交推送；进入测试环境发布前通过审批卡片由人工确认后继续。',
      content: APPROVE_RELEASE_MCP_TEMPLATE,
      builtin: true,
    },
    {
      id: 'tpl-analyze-triage',
      name: '仅排查定位与分工研判（只读）',
      description: '只读排查根因与日志，判断产品 / 前端 / 后端归属与修复建议，不改动代码或发版。',
      content: ANALYZE_TRIAGE_MCP_TEMPLATE,
      builtin: true,
    },
  ];
}

export function resolveEffectivePromptTemplate(
  dispatchConfig: {
    defaultPromptTemplate: string;
    promptTemplates?: PromptTemplateItem[];
    defaultPromptTemplateId?: string;
  },
  explicitTemplateId?: string,
): { id?: string; name?: string; content: string } {
  const templates = Array.isArray(dispatchConfig.promptTemplates)
    ? dispatchConfig.promptTemplates
    : [];
  const wantedId = (explicitTemplateId || dispatchConfig.defaultPromptTemplateId || '').trim();
  if (wantedId) {
    const matched = templates.find((t) => t.id === wantedId && t.content.trim());
    if (matched) return { id: matched.id, name: matched.name, content: matched.content };
  }
  const fallback = dispatchConfig.defaultPromptTemplate?.trim();
  if (fallback) return { content: fallback };
  const first = templates.find((t) => t.content.trim());
  if (first) return { id: first.id, name: first.name, content: first.content };
  return {
    id: DEFAULT_PROMPT_TEMPLATE_ID,
    name: '全自动闭环（MCP 自主修复 + 发版 + 流转）',
    content: FULL_AUTO_MCP_TEMPLATE,
  };
}
