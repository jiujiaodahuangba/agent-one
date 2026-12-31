# Agent One v0.2 — 自治闭环增强与智能演进技术方案

> **状态**：技术方案评审稿（待确认后分批实施）  
> **代码仓库**：`D:\vibeCode\agent-one`  
> **基线架构参考**：[architecture.md](file:///D:/vibeCode/agent-one/docs/architecture.md)  
> **设计目标**：在不破坏现有「智能大脑（Coding Agent）+ 确定性引擎（ReleaseEngine / SourceManager）+ 本地 MCP PolicyGate」架构铁律的前提下，彻底打通 **Worktree 合入、多服务一次审批编排、防误关单状态守卫、复测打回自动续修、硬只读安全查库、发版后业务自验、分层记忆与历史案例检索、两阶段混合分诊、无人值守超时熔断** 九大能力，使 Agent One 从“能调工具的辅助工作台”演进为“可无人值守、越用越懂项目的研发交付 Agent”。

---

## 0. 全局演进全景图

```mermaid
flowchart TB
  subgraph Intake["1. 感知与两阶段混合分诊"]
    I1["新缺陷 / Reopen 打回 / 外部关单"] --> I2["Stage 1: 详情富化 + 确定性规则/关键词秒筛"]
    I2 -->|"高置信度"| Q["DispatchQueue<br/>(含单任务超时 & 无输出心跳熔断)"]
    I2 -->|"短标题/纯截图低置信度"| I3["Stage 2: 读图初诊 + agent_submit_triage"]
    I3 -->|"结构化结论卡 / 可选自动升档"| Q
  end

  subgraph Context["2. 精准上下文与经验注入"]
    M1["分层记忆 ScopedMemory<br/>(Global / Service / Repo / Source)"] --> P["Prompt 组装器<br/>(零明文数据库密码)"]
    M2["历史已解案例 BM25 检索<br/>(memory_search_cases)"] --> P
    Q --> P
  end

  subgraph Tools["3. MCP 扩展工具链与硬门禁 (20 → 27 Tools)"]
    P --> A["Coding Agent<br/>(T3 / Codex / Agy / CodeBuddy / Claude)"]
    A <-->|"只读诊断"| DB["env_db_schema / env_db_query<br/>(SQL 只读 AST 拦截 + SSH 隧道支持)"]
    A <-->|"代码集成"| GIT["workspace_commit_push<br/>workspace_integrate_branch<br/>workspace_cleanup_worktree"]
    A <-->|"拓扑发布"| DEP["deploy_run / deploy_run_plan<br/>(整张 releasePlan 一次审批串行编排)"]
    A <-->|"发版后业务自验"| VER["env_http_verify<br/>(接口探针 + 远端日志增量无异常断言)"]
    A <-->|"受状态守卫约束"| CLS["issue_resolve / issue_assign<br/>(防未提交/发版失败幻觉关单)"]
  end

  subgraph Watch["4. 运行期自愈闭环"]
    W1["Service Watchdog 异常巡检"] --> W2["自动关联 15min 内刚发版任务"]
    W2 --> W3["一键回滚上一备份 / ops-diagnose 唤醒原线程自愈"]
    R1["禅道/GitHub 复测打回 (Reopen)"] --> R2["拉取增量备注与新截图 → 唤醒原线程续修"]
  end
```

---

## 1. 模块一：Worktree 合入基线与生命周期闭环

### 1.1 痛点与现存断链
- 当前默认模式为 `worktree-fix`（在 `.agent-one-worktrees/` 创建 `fix/issue-<id>` 分支），同时 [policy.ts](file:///D:/vibeCode/agent-one/src/shared/policy.ts#L20) 默认 `blockUnmergedWorktreeDeploy: true`，且 [mcpServer.ts](file:///D:/vibeCode/agent-one/src/main/mcp/mcpServer.ts#L1194) 硬编码 `const isWorktreeBranch = task?.mode === 'worktree-fix'`。
- MCP 工具链缺少**将 Worktree 修复分支合入测试基线分支（如 `develop` / `test`）或创建 PR/MR** 的能力，导致：
  1. `workspace_commit_push` 仅推送了临时分支 `fix/issue-<id>`，测试主干分支未包含该修复；
  2. 即便人工强行批准从 Worktree 发版，下次他人从 `develop` 发版会直接覆盖冲掉本次修复；
  3. 任务完结后 `.agent-one-worktrees/` 目录长期残留占盘。

### 1.2 数据模型扩展（[types.ts](file:///D:/vibeCode/agent-one/src/shared/types.ts)）
```ts
// DeliveryTask 新增字段
export interface DeliveryTask {
  // ...既有字段...
  /** 创建 Worktree 时若 baseBranch 为 HEAD，记录解析后的真实基线分支名（如 develop） */
  resolvedBaseBranch?: string;
  /** Worktree 分支已成功合入的目标基线分支名 */
  integratedIntoBranch?: string;
  /** 合入目标分支后的 Commit SHA */
  integratedCommitHash?: string;
  /** 若采用 PR/MR 模式，记录创建的 PR/MR 链接 */
  pullRequestUrl?: string;
  /** Worktree 已自动或手动回收的时间 */
  worktreeCleanedAt?: string;
}

// AppConfig.dispatch 新增回收配置
export interface DispatchSettings {
  // ...既有字段...
  /** 已完结且无未推送改动的 Worktree 自动回收保留时长（小时，默认 72，0 表示不自动清理） */
  worktreeRetentionHours: number;
}
```

### 1.3 新增 MCP 工具设计

#### (1) `workspace_integrate_branch`（写操作 · 受 `PolicyGate` 门禁保护，`kind: 'git-push'`）
- **入参 Schema**：
  - `strategy`: `'merge-to-base' | 'create-pr'`（默认 `'merge-to-base'`）
  - `targetBranch?`: `string`（默认取 `task.resolvedBaseBranch || task.baseBranch`，禁止向 `'HEAD'` 合并；若未解析出具体分支名则报错提示指定目标分支）
  - `push?`: `boolean`（默认 `true`，合并后快进推送到 `origin/<targetBranch>`）
  - `deleteRemoteTopicBranch?`: `boolean`（默认 `false`）
  - `taskId?`: `string`
  - `approvalToken?`: `string`
- **确定性无污染合并算法（`src/main/release-engine/gitService.ts` → `integrateWorktreeToTargetBranch`）**：
  1. **前置干净校验**：校验当前 `task.workDir` 无任何未提交脏文件（必须先走 `workspace_commit_push`），且相对 `targetBranch` 至少有 1 个新提交。
  2. **保护开发者主仓库工作区（关键设计）**：
     - 检查主仓库 `task.repoPath` 当前所在分支与脏状态；
     - **绝不在存在脏文件的主仓库目录直接执行 `git checkout` 或 `git merge`**；
     - 采用临时隔离集成目录 `.agent-one-worktrees/_integrate-<taskId>`（基于 `git fetch origin <targetBranch>` 后的最新 `origin/<targetBranch>` 检出），执行 `git merge --no-edit <task.branchName>`：
       - **若存在合并冲突**：立即 `git merge --abort` 并清理临时集成目录，返回结构化错误 `{ ok: false, code: 'MERGE_CONFLICT', conflictFiles: [...], suggestion: '请在当前 Worktree 执行 git fetch && git rebase origin/<targetBranch> 解决冲突后重试' }`；
       - **若合并成功**：当 `push !== false` 时执行 `git push origin HEAD:refs/heads/<targetBranch>`（仅允许快进推送，严禁 `--force`）；若主仓库当前正好停在 `targetBranch` 且工作区完全干净，顺带对其执行 `git merge --ff-only origin/<targetBranch>` 保持本地同步。
  3. **状态联动**：
     - 更新 `task.integratedIntoBranch = targetBranch`、`task.integratedCommitHash = sha`；
     - 写入 `issueEvents`（新增类型 `branch_integrated`）；
     - 后续调用 `deploy_run` / `deploy_run_plan` 时，`isWorktreeBranch = task.mode === 'worktree-fix' && !task.integratedIntoBranch` 自动变为 `false`，顺畅衔接测试环境发布。

#### (2) `workspace_cleanup_worktree`（受控本地清理工具）
- **安全红线**：清理前强制检查 `inspectGitRepo(workDir)`——只要存在 `isDirty === true` 或 `aheadCount > 0`（且未合入 `integratedIntoBranch`），默认拒绝删除并返回原因（除非用户在 UI 弹窗显式勾选「强制丢弃未提交改动」）。
- **自动 GC 定时任务**：`orchestrator.ts` 每小时巡检一次已完成/已关闭超过 `worktreeRetentionHours`（默认 72 小时）且满足“零脏文件 + 已推送/已合入”的任务，执行 `git -C <repoPath> worktree remove <workDir>` + `git worktree prune`，并标记 `task.worktreeCleanedAt`。

---

## 2. 模块二：多服务拓扑原子发布编排（`deploy_run_plan`）

### 2.1 痛点
- 单次 `deploy_run` 的 `approvalToken` 绑定单个 `serviceId` 且消费即作废（[policyGate.ts](file:///D:/vibeCode/agent-one/src/main/mcp/policyGate.ts#L153)）。涉及 `公共库 install → 服务 A → 服务 B` 时会触发 3 次串行审批暂停与 3 次模型唤醒。

### 2.2 新增 MCP 工具：`deploy_run_plan`
- **入参 Schema**：
  ```json
  {
    "serviceIds": ["可选：限定执行的服务 ID/名称数组；留空则自动读取或实时计算 workspace_detect_impact 的 releasePlan"],
    "skipHealthCheck": false,
    "taskId": "task-xxx",
    "approvalToken": "可选：人工批准整张计划后签发的一次性令牌"
  }
  ```
- **整张计划级审批签名（`planDigest`）**：
  - 将拓扑排序后的有效步骤序列 `steps = releasePlan.filter(s => s.action !== 'skip-docs-only').map(s => ({ order: s.order, serviceId: s.serviceId, action: s.action }))` 计算唯一 `targetDigest`。
  - `PolicyGate.checkWriteGate` 对 `tool: 'deploy_run_plan'` 进行一次性评估（传入 `targetServiceCount: deploySteps.length` 及全量 `impact`）：
    - 若命中 `approve-before-release`、`multi-service-deploy` 或 `sql_or_ddl_changed` 门禁，仅生成 **1 张聚合审批卡 & 浮窗**，完整展示拓扑链路（如 `1. common-base [本地安装] → 2. order-api [构建发版] → 3. admin-web [静态发版]`）；
    - 用户点击批准 **1 次**，签发绑定该 `planDigest` 的 `approvalToken` 并自动唤醒 Agent。
- **确定性串行执行与故障熔断**：
  - `orchestrator.runDeployPlan(task, planSteps)` 按 `order` 严格串行调用 `runDeploy`：
    - `action === 'local-install'` → `runDeploy({ service, installLocally: true, taskId })`；
    - `action === 'build-and-deploy'` → `runDeploy({ service, skipHealthCheck, taskId })`。
  - **中途失败熔断**：若第 `k` 步返回 `ok: false`：
    - 立即中止第 `k+1..N` 步（标记为 `aborted_by_upstream`）；
    - 按 `gates.onDeployFailure` 处置（自动回滚第 `k` 步 / 挂起人工介入 / 将 `completedSteps + failedStep + tailLog` 结构化返回给 Agent 修复后重试剩余步骤）。

---

## 3. 模块三：状态机与策略门禁三大漏洞封堵

### 3.1 封堵「未提交 / 发版失败 / 漏发版却幻觉关单」（`issue_resolve` 状态守卫）
在 [policy.ts](file:///D:/vibeCode/agent-one/src/shared/policy.ts) 的 `evaluatePolicyGate` 与 [mcpServer.ts](file:///D:/vibeCode/agent-one/src/main/mcp/mcpServer.ts) 的 `issue_resolve` 入口增加 `TaskClosureReadiness` 实证校验（仅当 `resolution` 为 `'fixed'` 或空时生效；`'bydesign' | 'notrepro' | 'duplicate' | 'external'` 不要求代码提交与发版）：

| 检查项 | 判定条件 | 拦截行为 |
| --- | --- | --- |
| **工作区未提交代码拦截** | `task.mode !== 'analyze-only'` 且当前 `workDir` 存在非基线脏文件（对比 `task.baselineDirtyFiles`） | **直接返回可自愈错误**（`isError: true`），提示 Agent 先调用 `workspace_commit_push` 提交或清理临时文件，不乱弹审批卡打扰用户 |
| **最近发版失败未恢复拦截** | `task.deployments` 中任一关联服务的**最新一条**记录为 `status === 'failed'` | 注入风险信号 `'unresolved_deploy_failure'`，强制降级为 `require_approval`（即使在 `full-auto` 下也禁止带病自动关单） |
| **应发版但未发版守卫** | 新增门禁开关 `gates.requireDeployBeforeAutoResolve`（默认 `true`）：任务已产生代码提交且绑定了可部署服务（`!svc.libraryOnly && svc.deploy`），但 `task.deployments` 无任何成功发版记录 | 在 `full-auto` 下自动转为 `require_approval`（提示“已完成代码提交但尚未发布测试环境，请先调用 `deploy_run` 或由人工确认直接关单”） |

### 3.2 修复巡检排查线程 `analyze-only` 无法发起回滚死锁
- **问题**：[orchestrator.ts](file:///D:/vibeCode/agent-one/src/main/orchestrator.ts#L804) `investigateServiceAlert` 传入了 `mode: 'analyze-only'`，导致 Agent 诊断出需回滚并调用 `deploy_rollback` 时被 `PolicyGate` 硬拒绝（`decision: 'deny'`），连审批卡片都无法生成。
- **方案**：
  - 将 `investigateServiceAlert` 创建的任务设为 `mode: 'current-branch-fix'` + `autonomyLevel: 'approve-before-push'`，并在系统提示词中明确约束“未获用户指示前严禁修改本地代码，如需回滚或重启发版可直接调用 `deploy_rollback` / `deploy_run` 发起人工审批卡片”。
  - 这样读状态/读日志 100% 免批执行，而回滚/重发则精准弹出审批卡片交由用户一键确认。

### 3.3 接通 `dirty_unrelated_files` 门禁信号
- 在 `analyzeWorkspaceImpact`（[impactAnalyzer.ts](file:///D:/vibeCode/agent-one/src/main/release-engine/impactAnalyzer.ts)）新增可选入参 `baselineDirtyFilesByRepo?: Record<string, Record<string, string>>`：
  1. **提交阶段（`workspace_commit_push`）**：若 Agent 传入的 `files[]` 中包含任务启动前已存在于 `task.baselineDirtyFiles` 且指纹未变（或非本任务修改）的文件，触发 `dirty_unrelated_files` → 要求人工确认提交清单；
  2. **构建阶段（`deploy_run` / `deploy_run_plan`）**：在 `current-branch-fix`（非隔离 Worktree）模式下，若目标服务目录内存在未提交的 `baselineDirtyFiles` 源码文件（会被 `mvn package` 或前端 `build` 一并打进产物包），自动注入 `dirty_unrelated_files` 风险信号，在全自动发版前提醒人工确认，防止把本地写了一半的其他功能误发上测试环境。

---

## 4. 模块四：缺陷外部状态双向联动（Reopen 自动续修 & 外部撤单止损）

### 4.1 复测打回（Reopen）自动唤醒原线程续修
- **配置项**：`config.autonomy.autoResumeOnReopen: boolean`（默认 `true`）。
- **触发条件**（在 `orchestrator.checkNow()` 与 `webhookServer` 中统一检测）：
  1. 某缺陷 `prev` 状态为非活跃（`resolved` / `closed`），`fresh` 状态变为活跃（`active` / `reopened` / `open`）；
  2. 本地存在该 `issueKey` 最近一次已执行过的 `DeliveryTask`（状态为 `completed` 或 `stopped`），且该缺陷未被手动 `park`。
- **防抖与执行流程（`handleIssueReopened(prev, fresh, existingTask)`）**：
  1. 拉取最新 `getIssueDetail(fresh.key)`（自动把测试同学最新贴在激活备注里的报错截图下载到本地 `media-cache`）；
  2. 提取 `existingTask.updatedAt` 之后的**增量流转记录（`deltaActivities`）**与新增截图路径；
  3. 记录时间轴事件 `kind: 'reopened'`（`title: '复测打回重新激活'`）；
  4. **工作区恢复检查**：若原 `existingTask.workDir`（Worktree）已被 GC 清理，在续聊前由 `runner.ts` 自动基于最新基线或原 `branchName` 重建 Worktree；同时重置 `existingTask.deployRetries = 0`、`existingTask.integratedIntoBranch = undefined`；
  5. 若 `allowAutonomousExecution && autoResumeOnReopen` 开启，直接调用 `continueTaskWithAgent` 向原线程注入 `buildReopenFollowUpPrompt`（附带打回原因、新截图路径与上次改动摘要），让拥有完整前序记忆的同一线程接着修；否则发送高优先级桌面浮窗（带「一键唤醒原线程续修」按钮）。

### 4.2 外部撤单 / 关单自动止损
- 当轮询检测到远端缺陷从活跃变为 `closed / resolved`（且距离本地最近一次 `handoffIssue` 超过 60 秒，即属于**外部他人关单**，或被外部转派给其他非本人账号且开启了 `onlyAssignedToMe`）：
  - 若关联任务处于 `queued`：直接从 `DispatchQueue` 取消出队，状态置为 `stopped`，释放队列；
  - 若关联任务处于 `waiting_approval`：自动将该任务名下所有 `pending` 审批单置为 `expired`（备注：`远端缺陷已关闭/转出，自动作废待审批单`），任务置为 `stopped`，避免过期的审批卡片被误点执行。

---

## 5. 模块五：零明文凭据的硬只读数据库工具（`env_db_schema` / `env_db_query`）

### 5.1 痛点与安全重构
- 现存风险：[prompt.ts](file:///D:/vibeCode/agent-one/src/main/agent-runtime/prompt.ts#L74-L78) 将 `db.password` 与 `db.connectionUrl` 明文写入 Prompt，违反“MCP 侧永不向模型输出明文密钥”铁律，且无法在底层阻止模型通过 Shell 执行 `UPDATE / DELETE`。
- **重构动作**：
  1. `formatEnvironmentProfiles` 默认**彻底移除 `db.password`、`db.connectionUrl` 以及 `envVar.secret === true` 的明文输出**（仅展示 `db.id`、别名、库类型、库名、只读标签与业务说明）；
  2. 在 `DatabaseConnectionConfig` 增加可选 `sshServerId?: string`（支持复用已配置的测试 SSH 服务器做端口转发直连内网容器/数据库，无需把测试库端口暴露到公网或开发机网段）。

### 5.2 纯 TypeScript 硬只读 SQL 校验器（`src/main/env-tools/sqlGuard.ts`）
在建立数据库连接前执行 **5 层静态拦截**（`db.readOnly !== false` 时强制启用）：
1. **词法剥离与多语句阻断**：状态机剥离单行/多行注释（`--`、`#`、`/* */`）与引号字面量后，若分号 `;` 后仍存在任何非空 Token，**立即拒绝**（彻底杜绝 `SELECT 1; DELETE FROM ...` 注入）。
2. **首关键字白名单**：仅允许 `SELECT`、`WITH`、`SHOW`、`DESCRIBE`、`DESC`、`EXPLAIN`。
3. **危险关键字全扫描黑名单**（即使出现在 `WITH` CTE 或子查询中也一律拦截）：
   - 写/DDL/权限类：`INSERT`、`UPDATE`、`DELETE`、`REPLACE`、`MERGE`、`UPSERT`、`DROP`、`ALTER`、`TRUNCATE`、`CREATE`、`RENAME`、`GRANT`、`REVOKE`、`CALL`、`EXEC`、`EXECUTE`、`PREPARE`、`SET`、`USE`；
   - 文件/锁/阻塞类：`INTO OUTFILE`、`INTO DUMPFILE`、`LOAD_FILE`、`LOAD DATA`、`FOR UPDATE`、`LOCK IN SHARE MODE`、`SLEEP`、`PG_SLEEP`、`BENCHMARK`。
4. **行数上限与查询超时**：`SELECT` 结果集在驱动流/数组层强制截断为 `maxRows = Math.min(limit || 50, 200)`（并返回 `truncated: boolean`），单次查询硬超时 `5000ms`。
5. **会话级只读双保险**：
   - MySQL：`SET SESSION TRANSACTION READ ONLY` + `SET SESSION MAX_EXECUTION_TIME=5000`；
   - PostgreSQL：`SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY` + `SET statement_timeout = 5000`；
   - SQLite：只读模式打开文件 + `PRAGMA query_only = ON`；
   - Redis：仅放行只读命令白名单（`GET / MGET / HGET / HGETALL / HMGET / TTL / TYPE / EXISTS / LLEN / LRANGE / SCARD / SMEMBERS / ZRANGE / SCAN`），硬拦 `KEYS *`、`SET*`、`DEL`、`FLUSH*`、`EVAL`、`CONFIG`。

### 5.3 驱动选型（零 C++ 原生编译依赖）
- 引入纯 JS 驱动 `mysql2` 与 `pg`（必要时加 `ioredis`）：**无任何 node-gyp / C++ 原生模块**，不影响 Windows `electron-builder` 打包体积与兼容性。
- 当配置了 `db.sshServerId` 时，直接复用现有 `SshSession`（`ssh2` 的 `client.forwardOut` Duplex Stream）作为 `mysql2.createConnection({ stream })` 的底层流，零本地临时端口泄漏。

### 5.4 新增 MCP 工具定义
1. `env_db_schema`：
   - 入参：`{ dbId?: string, table?: string, keyword?: string, taskId?: string }`（若当前任务仅匹配 1 个数据库可省略 `dbId`）
   - 功能：不传 `table` 时返回库内表名与表注释列表；传 `table` 时返回字段定义、主键与索引结构。
2. `env_db_query`：
   - 入参：`{ dbId?: string, query: string, limit?: number, taskId?: string }`
   - 返回：`{ ok: true, dbName, columns, rows, rowCount, truncated, durationMs }`（单字段超过 1000 字符自动截断标注；审计日志记录查询耗时与行数，不落盘业务明细）。

---

## 6. 模块六：发版后业务级自验工具（`env_http_verify`）

### 6.1 设计目标
解决“`start.sh` 显示 `Started ` 就算成功，但业务接口一调仍报 500”的假阳性闭环问题。

### 6.2 新增 MCP 工具：`env_http_verify`
- **入参 Schema**：
  - `endpointId?`: `string`（引用 `ProjectEnvProfile.services[]` 中的端点 ID 或名称）
  - `url?`: `string`（完整 URL 或相对 `endpointId` 的路径，如 `/api/v1/orders?page=1`）
  - `method?`: `'GET' | 'HEAD' | 'POST'`（默认 `'GET'`；在 `analyze-only` 模式下仅允许 `'GET' | 'HEAD'`）
  - `headers?`: `Record<string, string>`（**支持 `{{ENV.KEY_NAME}}` 占位符**：由主进程在发请求前从当前匹配的 `ProjectEnvProfile.envVars` 注入加密 Token/Cookie，LLM 全程看不到明文密钥）
  - `body?`: `string`
  - `expectStatus?`: `number`（默认 `200`）
  - `expectBodyContains?`: `string`
  - `watchService?`: `string`（可选：关联的 `ServiceAsset` 名称/ID，用于在请求前后比对远端容器日志增量）
  - `taskId?`: `string`
- **SSRF 安全边界**：
  - 目标 URL 的 `hostname` **必须命中白名单**（已配置的 `ProjectEnvProfile.services[].url` 域名/IP、`ServerConnectionConfig.host` 或 `ServiceAsset.deploy.*.healthCheckUrl`），严禁访问未注册的内网网段或云主机元数据地址（如 `169.254.169.254`）。
- **日志增量断言流程**：
  1. 若指定了 `watchService`，请求前先抓取远端最后 20 行日志指纹；
  2. 执行 HTTP 请求（超时 `10s`，响应体截取前 `16 KB`）；
  3. 延迟 `800ms` 再抓取远端最新 60 行日志，提取请求期间新增的日志行，用 `extractErrorHighlightFromLogs` 检测是否出现新增 `Exception / StackTrace / ERROR`；
  4. 返回 `{ ok, statusMatched, httpStatus, latencyMs, responsePreview, logDeltaClean, newErrorLines }`，并在通过时写入 `issueEvents`（`kind: 'verified'`）。

---

## 7. 模块七：分层作用域记忆 + 本地历史相似案例检索

### 7.1 分层记忆模型（`ScopedMemory`）
将原先单一扁平字符串 `config.agentMemory` 升级为结构化分层记忆（100% 向后兼容旧字符串自动迁移）：

```ts
export type MemoryScope = 'global' | 'service' | 'repo' | 'source';

export interface MemoryEntry {
  id: string;
  rule: string;
  category: 'routing' | 'deploy' | 'code' | 'workflow' | 'general';
  scope: MemoryScope;
  /** 当 scope !== 'global' 时绑定对应的 serviceId / 归一化 repoPath / sourceId */
  scopeTargetId?: string;
  scopeLabel?: string;
  enabled: boolean;
  sourceTaskId?: string;
  createdAt: string;
  updatedAt: string;
}
```
- **按需精准注入（`selectScopedMemoriesForTask`）**：
  - 派发任务时，仅筛选 `enabled === true` 且满足 `scope === 'global'` 或命中当前任务 `sourceId`、`primaryServiceId / relatedServiceIds`、`repoPath` 的记忆条目（上限 25 条），消除多项目规则互相污染并节省上下文 Token。
- **升级 `agent_save_memory` 工具**：
  - 新增可选参数 `scope?: 'global' | 'service' | 'source'` 与 `service?: string`；
  - 若 Agent 未显式传 `scope`：`category` 为 `'code' | 'deploy'` 且当前任务绑定了 `primaryServiceId` 时自动归入该 `service` 作用域；`category` 为 `'routing' | 'workflow'` 且绑定了 `sourceId` 时自动归入该 `source` 作用域。

### 7.2 本地历史相似案例检索（`memory_search_cases` · 零外部向量库依赖）
- **索引数据源**：直接复用本地 `agent-one-data.json` 中已持久化的已完成 `tasks` + `issueEvents`（提取：缺陷标题、模块、关联服务、提交过的 `files[]`、根因与修复备注摘要）。
- **纯 TS 混合分词 + BM25 检索器（`src/shared/caseSearch.ts`）**：
  - 同时对**中文双字切词（CJK Bigram）**与**代码标识符（驼峰/下划线拆分类名、接口路径、异常名，如 `OrderExportService` / `NullPointerException`）**建倒排权重：
    - 异常类名 / 接口路径 / 模块名匹配权重 `3.0x`；
    - 标题与服务名权重 `2.5x`；
    - 历史改动文件名与修复摘要权重 `1.5x`。
  - 1,000 条历史任务检索耗时 `< 3ms`，无需嵌入模型或外部数据库。
- **双重赋能方式**：
  1. **派发前自动附带 Top-2 参考**：`buildDeliveryPrompt` 自动检索同来源/同服务下得分超过阈值的最多 2 条历史已修复案例，注入 `## 历史相似已解案例参考（仅供定位借鉴）`（含历史单号、改动文件清单与一句话修复结论）；
  2. **新增只读 MCP 工具 `memory_search_cases`**：入参 `{ query: string, service?: string, limit?: number }`，供 Agent 在排查陌生模块或报错栈时主动查阅历史修复经验。

---

## 8. 模块八：两阶段混合分诊与「初诊 → 修复」无缝升档

### 8.1 解决短标题 / 纯截图缺陷的误分诊
1. **Stage 1 详情预富化（零大模型开销，立竿见影）**：
   - 修复当前 [orchestrator.ts](file:///D:/vibeCode/agent-one/src/main/orchestrator.ts#L577) 仅用列表概要 `IssueItem` 做 `triageIncomingIssue` 的局限：当列表字段未命中高置信度服务时，先调用一次 `getIssueDetail(issue.key)`，将富文本重现步骤、历史流转备注、附件文件名一并纳入 `triageIncomingIssue` 匹配——大量在正文/备注中含有接口路径或模块名的单子将直接升为 `high/medium` 置信度命中正确仓库。
2. **Stage 2 结构化初诊提交工具（`agent_submit_triage`）**：
   - 新增只读/元数据 MCP 工具 `agent_submit_triage`，供处于 `analyze-only` 初诊模式的 Agent 在读完截图和代码后提交结构化结论：
     ```ts
     export interface TriageVerdict {
       confidence: 'high' | 'medium' | 'low';
       ownerRole: WorkflowRoleKey; // 'backend' | 'frontend' | 'product' | 'qa' | 'ops' ...
       targetService?: string;     // 定位到的真实 ServiceAsset ID 或名称
       rootCause: string;          // 根因与证据摘要
       suspectFiles?: string[];    // 涉及代码文件
       recommendedNext: 'escalate-to-fix' | 'assign-role' | 'wait-human';
       proposedComment?: string;   // 建议转派说明备注
       submittedAt: string;
     }
     ```
   - `DeliveryTask` 保存 `triageVerdict?: TriageVerdict`。
3. **「初诊 → 修复 / 转派」一键与自动升档**：
   - **UI 交互卡**：`ThreadView` 顶部对含 `triageVerdict` 的只读初诊线程展示醒目操作卡：
     - 按钮 1：**`切至 ${targetService} Worktree 立即修复`**（调用新增 IPC `escalateTaskToFix(taskId)`：自动切换绑定服务与 `repoPath`、创建独立 Worktree 分支、将模式从 `analyze-only` 升档为 `worktree-fix` + 默认闭环策略，并带着初诊结论续聊直接改代码）；
     - 按钮 2：**`采纳结论转派给 ${ownerRole}`**（预填 `proposedComment` 一键执行或打开确认框）。
   - **可选全自动升档**：新增 `config.autonomy.autoEscalateTriage: boolean`（默认 `false`），开启且全局总开关放行时，若 `confidence === 'high'`，自动完成转派或升档进入 Worktree 修复。

---

## 9. 模块九：无人值守运行护栏、巡检发版关联与效能看板

### 9.1 单任务超时与无输出心跳看门狗
- **`AppConfig.dispatch` 新增字段**：
  - `taskTimeoutMinutes: number`（单轮最大挂钟时长，默认 `30` 分钟，`0` 为不限）；
  - `idleTimeoutMinutes: number`（无流式输出且无 MCP 调用的最大静默时长，默认 `12` 分钟；**注：当任务处于 `waiting_approval` 或正在执行 `ReleaseEngine` 构建/上传时自动豁免计时**）。
- **熔断恢复机制**：
  - `orchestrator.ts` 维护活跃任务心跳表 `lastActivityAtByTask`（每次 `onProgress`、每次收到该 `taskId` 的 MCP 请求、每次 T3 `activeRunId` 步进时刷新时间戳）；
  - 超时触发后自动调用 `stopTask` 终止进程树 / 中断 T3 线程，状态置为 `failed`（标记 `error: '任务执行超时自动熔断，已释放并发槽位'`），写入时间轴与桌面提醒，并立即触发 `DispatchQueue.drain()` 让后续排队缺陷继续执行。

### 9.2 巡检异常（Watchdog）自动关联最近发版记录
- `ServiceAlertRecord` 新增可选关联字段：`suspectDeploymentId?: string`、`suspectTaskId?: string`、`suspectBackupName?: string`。
- 在 `runServiceWatchNow()` 检测到服务 `stopped / degraded` 时，自动查询 `recentDeployments` 中同一 `serviceId` 在 **15 分钟内**完成的部署记录：
  - 若命中，自动关联原 `taskId` 与刚生成的 `backupName`；
  - 告警卡片与桌面浮窗直接提示 **「疑似与 N 分钟前 #缺陷号 的发版有关」**，提供 **「一键回滚至刚备份版本」** 与 **「唤醒原线程自愈」** 快捷动作。

### 9.3 Agent 交付效能统计概览（纯本地计算）
- 新增共享纯函数 `computeAgentDeliveryMetrics(snapshot)`（`src/shared/agentMetrics.ts`），在 `AgentHomeView` 顶部以轻量指标条展示近 7 天 / 累计数据：
  - **自动接单数**、**闭环交付数**、**一次复测通过率**（未发生 `reopened` 的比例）、**平均修复耗时**、**安全门禁拦截次数**。

---

## 10. 新增 MCP 工具汇总（20 → 27 个）

| 新增 Tool | 分类 | 读写属性 | 门禁策略 | 一句话职责 |
| --- | --- | --- | --- | --- |
| `workspace_integrate_branch` | 工作区与 Git | 写 | `PolicyGate` (`git-push`) | 无污染将 Worktree 修复分支合入测试基线分支并推送（或提 PR） |
| `workspace_cleanup_worktree` | 工作区与 Git | 本地清理 | 脏文件/未推送硬保护 | 安全回收已完成任务的隔离 Worktree 目录 |
| `deploy_run_plan` | 构建与发布 | 写 | `PolicyGate` (`multi-service-deploy`) | 按拓扑顺序对整张多服务 `releasePlan` 一次审批、串行构建发版与熔断 |
| `env_db_schema` | 环境与自验 | 只读 | 会话只读 + 白名单 | 零明文密码查看测试数据库表清单、字段结构与索引 |
| `env_db_query` | 环境与自验 | 只读 | 5 层 SQL 只读 AST + 超时限行 | 零明文密码安全执行只读 `SELECT / EXPLAIN`（支持复用 SSH 隧道） |
| `env_http_verify` | 环境与自验 | 只读探针 | 域名白名单防 SSRF | 发版后请求测试接口并断言远端服务日志无新增异常堆栈 |
| `memory_search_cases` | 记忆与分诊 | 只读 | 无副作用 | 基于本地 BM25 检索历史相似已解缺陷的根因与改动文件清单 |
| `agent_submit_triage` | 记忆与分诊 | 元数据 | 仅更新当前任务结论卡 | 初诊完成后提交结构化归属分工、目标服务与升档修复建议 |

*(注：连同既有 20 个工具，共 28 个工具；若将 `workspace_cleanup_worktree` 合并为 `workspace_integrate_branch` 的 `cleanupWorktree` 参数及后台自动 GC，则精简为 **27 个 MCP 工具**，推荐采用 27 个工具的精简方案以降低模型选工具的认知负担。)*

---

## 11. 分批落地与测试验收计划

为保证每一步都可独立编译、单测全绿、随时可打包使用，建议按 **3 个批次（Phase A → B → C）** 递进实施：

### Phase A：堵漏洞与打通核心闭环（最高优先级）
1. **范围**：
   - 模块三（`issue_resolve` 防未提交/发版失败幻觉关单守卫 + `investigateServiceAlert` 回滚审批解锁 + `dirty_unrelated_files` 门禁接线）；
   - 模块一（`workspace_integrate_branch` 无污染合入测试基线分支 + Worktree 自动/手动安全回收）；
   - 模块四（禅道/GitHub 复测打回 `Reopen` 自动抓取增量备注与截图唤醒原线程续修 + 外部关单自动撤单止损）；
   - 模块九之「单任务超时 & 无输出心跳熔断」与「巡检关联最近发版」。
2. **新增单测**：
   - `PolicyGate` 拒绝发版失败/未提交代码下的 `full-auto` `issue_resolve`；
   - 真实临时 Git 仓库下 Worktree 修改 → `workspace_integrate_branch` 合入 `develop`（主仓库含未提交脏文件时零冲突无污染合入）+ 合并冲突安全回退；
   - 模拟缺陷 `resolved -> active` Reopen 自动唤醒续修与外部 `closed` 自动作废 `pending` 审批单；
   - 单任务静默超时自动终止进程树并触发队列 `drain()`。

### Phase B：多服务原子编排 + 安全查库与发版后自验
1. **范围**：
   - 模块二（`deploy_run_plan` 整张 `releasePlan` 一次审批串行拓扑执行与失败熔断）；
   - 模块五（移除 Prompt 明文数据库密码，落地 `sqlGuard.ts` + `mysql2`/`pg` + SSH `forwardOut` 隧道 + `env_db_schema` / `env_db_query`）；
   - 模块六（`env_http_verify` 接口探针 + `{{ENV.XXX}}` 密文注入 + SSRF 白名单 + 远端日志增量无异常断言）。
2. **新增单测**：
   - `sqlGuard` 全量对抗测试（多语句注入、注释绕过、`WITH` 嵌写操作、`INTO OUTFILE`、`FOR UPDATE`、`SLEEP` 100% 拦截；合法复杂 `JOIN / CTE / EXPLAIN` 正常放行并自动限行）；
   - 3 服务拓扑链 `common-lib → svc-a → svc-b` 通过 `deploy_run_plan` 仅签发 1 次 `planDigest` 令牌跑完全程，以及中间节点失败熔断下游验证；
   - `env_http_verify` SSRF 越界拦截与日志新增异常识别测试。

### Phase C：分层记忆、历史案例检索与两阶段智能分诊
1. **范围**：
   - 模块七（`MemoryEntry` 按 `global / service / repo / source` 分层存储、旧 `agentMemory` 无损自动迁移、按需注入 + `caseSearch.ts` 本地 BM25 历史相似缺陷自动提示与 `memory_search_cases` 工具）；
   - 模块八（Stage 1 详情预富化分诊 + `agent_submit_triage` 结构化结论卡 + 一键/自动从 `analyze-only` 升档至目标服务 `worktree-fix`）；
   - 模块九之 `AgentHomeView` 交付效能指标看板 + UI 设置项同步更新。
2. **新增单测**：
   - 分层记忆跨服务隔离注入测试与旧配置升级兼容测试；
   - 中英文混合 + Java 异常类名 BM25 历史案例检索排序测试；
   - `analyze-only` 初诊提交 `TriageVerdict` 后升档切换服务仓库与 Worktree 端到端测试。

---

## 12. 待拍板的 3 个关键设计确认项

1. **Worktree 合入测试分支的默认方式**：你日常测试环境是希望 Agent 修完后**直接无冲突合并推送到测试基线分支（如 `develop` / `test`）再发版**（`merge-to-base`），还是倾向于**提 PR/MR**？*(方案中默认设为 `merge-to-base`，冲突时立即中止并呼唤人工，最契合内网测试环境快速闭环。)*
2. **复测打回（Reopen）的默认动作**：检测到禅道单从 `resolved` 被测试同学重新激活为 `active` 时，默认是**自动唤醒原线程直接开修（受当前门禁保护）**，还是**先弹桌面浮窗点一下再唤醒**？*(方案中设为跟随 `allowAutonomousExecution` 总开关：总开关开则自动唤醒续修，关则弹浮窗一键唤醒。)*
3. **工具精简策略**：将 Worktree 清理由后台自动 GC + `workspace_integrate_branch(cleanupWorktree)` 承载，使总 MCP 工具控制在 **27 个**（不单独暴露低频 `workspace_cleanup_worktree` 给模型），是否认可？
