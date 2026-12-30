# Agent One — 本地研发交付 Agent 工作台架构与接口设计文档

> **版本**：v0.1 Draft（架构评审稿）  
> **仓库目录**：`D:\vibeCode\agent-one`  
> **安装包产物**：`Agent-One-Setup-<version>.exe`（Windows NSIS）  
> **用户数据目录**：`%APPDATA%\Agent One`（配置文件 `agent-one-data.json`，启动时自动从旧 `%APPDATA%\Agenti\agenti-data.json` 无损复制迁移；macOS: `~/Library/Application Support/Agent One`，Linux: `~/.config/Agent One`）  
> **核心定位**：融合原 **BugPilot**（多源缺陷监控与 AI 调度）与 **Deploy**（构建发版与回滚引擎），构建面向「**缺陷收单 → AI 排查修复 → 自动依赖识别与发版校验 → 平台流转闭环**」的一体化本地研发交付 Agent 工作台，并通过**内置本地 MCP Server** 对外向 T3 Code / Codex / Antigravity / CodeBuddy / Claude Code 等主流 Coding Agent 暴露安全受控的交付工具链。

---

## 1. 产品定位与架构原则

### 1.1 端到端闭环全景

```mermaid
flowchart LR
  S["缺陷来源<br/>(禅道 / GitHub / GitLab / Webhook)"] --> M["Agenti 监控与路由引擎"]
  M --> R["多 AI 编码执行器<br/>(T3 / Codex / Agy / CodeBuddy / Claude)"]
  R <-->|"本地 MCP Server<br/>(stdio 桥接 / Loopback HTTP)"| G["策略网关与工具执行层<br/>(Policy Gate + Approval)"]
  G --> I["影响与依赖分析<br/>(Git Diff + pom.xml + package.json)"]
  G --> B["多技术栈构建与发版引擎<br/>(Maven / Vue·React / Node / Custom)"]
  G --> H["缺陷平台流转引擎<br/>(修复交测 / 按分工指派 / Web表单回退)"]
  G -.->|"触发门禁或 AI 主动求助"| U["人工审批卡片 & 桌面浮窗<br/>(批准 / 拒绝 / 补充指示)"]
  U -.->|"签发 approvalToken<br/>自动 resume 原会话"| R
```

### 1.2 五条核心架构铁律

1. **智能大脑与确定性工具严格分离**
   - Coding Agent 负责**需要判断力与创造力的工作**：理解缺陷与截图、查只读库、定位根因、修改代码、运行单测、决定是否需要自愈重试、撰写清晰的流转备注。
   - Agenti 确定性引擎负责**高风险副作用操作**：Git 精准提交推送、依赖拓扑计算、构建产物、SFTP+MD5 校验、备份与原子切换、健康检查与回滚、禅道定制字段回退提交。
2. **Agent 自主调工具 + MCP 层硬策略兜底**
   - 允许 Agent 自主编排工具顺序（例如发版健康检查失败后自行读 `.out` 日志定位再修复重发）；
   - 所有写操作均经过 MCP 内置 **Policy Gate** 硬校验（全局总开关、闭环等级、分支/文件红线、审批令牌），不单纯依赖提示词自律。
3. **技术栈可扩展（原生支持 Java/Maven + 前端 Vue/React + Node + Custom）**
   - 从第一版起按 `Builder`（构建器）与 `Deployer`（部署器）接口解耦，避免写死在 Maven/JAR 上。
4. **源码零个人硬编码 & 凭据加密隔离**
   - 代码库严禁出现个人 IP、路径、账号、私钥或业务仓库名；
   - 所有敏感凭据（禅道密码、Git Token、SSH 密码/口令、数据库密码、加密环境变量）全部通过 Electron `safeStorage` 落盘加密，MCP 侧永不向模型输出明文密钥。
5. **平滑迁移，不中断现有工具**
   - 独立建设在 `D:\vibeCode\agent-one`，与既有 `BugPilot` / `Deploy` 互不冲突；
   - 首次启动支持一键导入现有 `%APPDATA%\BugPilot\bugpilot-data.json` 与 `%APPDATA%\jar-docker-deployer\deploy-config.json`。

---

## 2. 技术栈与项目目录结构

### 2.1 技术选型

| 层级 | 选型 | 说明 |
| --- | --- | --- |
| 桌面壳与主进程 | Electron 33 + TypeScript 5.7 | 与现有两个项目完全对齐，支持 Win11 Mica / Fluent 2 |
| 渲染层 | React 18 + Vite 6 + Lucide React | 延续深浅主题自适应、Split View、代码高亮与 Diff 视图 |
| SSH / SFTP 通道 | `ssh2` | 纯 Node 实现，支持私钥、口令、密码与流式输出 |
| MCP 协议层 | 自研轻量标准 JSON-RPC 2.0 MCP Server + 零依赖 `stdio` 桥接脚本 | 兼顾 Streamable HTTP 与 `stdio`，桥接脚本 `agenti-mcp.mjs` 零第三方依赖，跨所有 AI CLI 开箱即用 |
| 测试框架 | `node:test` + `assert/strict` | 零额外重依赖，覆盖引擎、依赖分析、策略网关与 MCP 端到端链路 |

### 2.2 目录规划（`D:\vibeCode\agent-one`）

```text
D:\vibeCode\agent-one\
├─ docs\
│  └─ architecture.md                 # 本架构与接口设计文档
├─ assets\                            # 应用图标（icon.png / icon.ico）
├─ mcp-bridge\                        # 随安装包 extraResources 发布的外部接入桥接与说明
│  ├─ agenti-mcp.mjs                  # 零依赖 stdio MCP Server 桥接（严格绑定 Agenti 生命周期）
│  ├─ agenti-cli.mjs                  # 可选调试/兜底 CLI（复用同一回环协议）
│  └─ SKILL.md                        # 兼容 Skill 规范的简明引导（供不支持 MCP 的执行器兜底）
├─ src\
│  ├─ shared\                         # 主进程与渲染层共享纯类型与纯函数（零 Electron 依赖）
│  │  ├─ types.ts                     # 核心配置、资产、任务、策略、审批、MCP 类型定义
│  │  ├─ policy.ts                    # 闭环等级、门禁判定与全局总开关纯逻辑
│  │  ├─ workflowRoles.ts             # 团队分工预设、别名匹配、快捷胶囊去重排序
│  │  ├─ promptDefaults.ts            # 面向 MCP 工具链的内置提示词模板库
│  │  ├─ issueFilters.ts              # 缺陷状态归类与过滤
│  │  ├─ markdownLinks.ts             # 本地文件/URL 链接安全解析
│  │  └─ codeHighlight.ts             # 代码块语法高亮
│  ├─ main\
│  │  ├─ index.ts                     # Electron 生命周期、窗口/托盘、IPC、MCP 自动注册
│  │  ├─ store.ts                     # 原子持久化、safeStorage 加密、旧版数据迁移导入器
│  │  ├─ orchestrator.ts              # 缺陷监控、路由匹配、任务调度、审批恢复（resume）
│  │  ├─ toastWindow.ts               # 桌面置顶浮窗（新缺陷 / 待审批 / 任务与发版完成）
│  │  ├─ webhookServer.ts             # 本机 Webhook 缺陷接收
│  │  ├─ issue-sources\               # 缺陷来源适配器（禅道含 Web 表单回退 / GitHub / GitLab / REST）
│  │  ├─ agent-runtime\               # 多 AI 执行器适配（T3 / Codex / Agy / CodeBuddy / Claude / Custom）
│  │  │  ├─ runner.ts                 # 启动、续聊、MCP 环境变量注入、Worktree 管理
│  │  │  ├─ stream-parsers.ts         # 流式输出与步骤时间线解析
│  │  │  ├─ model-discovery.ts        # 模型探测与健康检查
│  │  │  └─ mcp-registrar.ts          # 自动/一键将 agenti-mcp.mjs 注册到本机各 AI 客户端
│  │  ├─ release-engine\              # 多技术栈构建、发版、依赖识别与回滚引擎（纯 Node）
│  │  │  ├─ impactAnalyzer.ts         # pom.xml + package.json 依赖图解析 & git diff 影响计算
│  │  │  ├─ releaseQueue.ts           # 按目标服务/容器维度的发布互斥队列（防并发覆盖）
│  │  │  ├─ sshService.ts             # SSH / SFTP 封装与命令转义
│  │  │  ├─ builders\                 # IArtifactBuilder 实现：maven / frontend / node / custom
│  │  │  └─ deployers\                # IDeployTarget 实现：docker-start-sh / ssh-static / node-runtime / custom
│  │  └─ mcp\                         # 内置本地 MCP Server（仅绑定 127.0.0.1 + Bearer Token）
│  │     ├─ mcpServer.ts              # JSON-RPC 2.0 MCP 路由（initialize / tools/list / tools/call / resources）
│  │     ├─ policyGate.ts             # 策略门禁校验、高危改动检测与一次性 approvalToken 验签
│  │     └─ tools\                    # issueTools / workspaceTools / deployTools / approvalTools
│  ├─ preload\
│  │  └─ index.ts                     # 最小权限 contextBridge API
│  └─ renderer\                       # React + Fluent 2 前端工作台
│     ├─ App.tsx                      # 主壳（侧栏导航 + 线程列表 + 主画布）
│     └─ components\
│        ├─ InboxView.tsx             # 缺陷收件箱（Split View + 截图预览 + 派发）
│        ├─ ReleaseConsoleView.tsx    # 发布控制台（服务三色体检、手动发版、实时日志、备份回滚）
│        ├─ ThreadView.tsx            # 交付线程视图（对话 + Diff 卡 + 实时发版卡 + 审批卡 + 流转卡）
│        ├─ AssetsView.tsx            # 「项目与服务」统一配置（路由 + 环境 + 构建/部署 + 依赖图）
│        ├─ SourcesView.tsx           # 缺陷来源配置
│        ├─ AgentsView.tsx            # AI 执行器配置
│        ├─ TemplatesTeamView.tsx     # 模板与人员（双标签：提示词模板 + 团队分工表）
│        ├─ PolicyMcpView.tsx         # 交付策略、安全门禁与 MCP 客户端接入中心
│        └─ SettingsView.tsx          # 纯系统设置（外观 / 监控 / 托盘 / 数据导入 / 运行日志）
└─ tests\                             # 单元测试与端到端集成测试
```

---

## 3. 核心数据模型设计

### 3.1 统一项目与服务资产（`ServiceAsset`）

彻底消除旧版「BugPilot 路由配置一份路径 + Deploy 服务列表再配一份路径」的割裂，一个服务资产同时承载 **代码仓库、构建器、部署目标、依赖关系与环境信息**：

```ts
export type ServiceStack = 'maven' | 'frontend' | 'node' | 'custom';

export type DeployTargetKind =
  | 'docker-start-sh'   // Java JAR → Docker 容器 + start.sh（完整兼容原 Deploy）
  | 'ssh-static-web'    // Vue/React 静态 dist → SSH 备份切换 + 可选 Nginx reload
  | 'node-runtime'      // Node 服务 → Docker / PM2 / systemd 重启与探活
  | 'custom-script';    // 自定义宿主机/容器脚本

export interface BuildSpec {
  stack: ServiceStack;
  /** 本地代码仓库根目录 */
  repoPath: string;
  /** 子模块路径（Maven 多模块 -pl 或 monorepo 子包目录，可空） */
  subModule?: string;
  /** Maven 专属 */
  maven?: {
    mvnPath?: string;
    javaHome?: string;
    settingsXml?: string;
    profiles?: string;
    args?: string;              // 默认 clean package -DskipTests
    installLocallyWhenDep?: boolean; // 作为公共依赖被下游引用时自动执行 mvn install
  };
  /** 前端 Vue/React 或 Node 专属 */
  node?: {
    packageManager?: 'auto' | 'pnpm' | 'npm' | 'yarn';
    nodePath?: string;
    installCommand?: string;    // 默认仅在 lockfile 变更或无 node_modules 时安装
    buildCommand?: string;      // 如 "pnpm run build"
    outputDir?: string;         // 如 "dist" / "build" / ".output"
  };
  /** 自定义构建 */
  custom?: {
    buildCommand: string;
    artifactPath: string;       // 文件或目录路径（支持 glob）
  };
}

export interface DeployTargetSpec {
  kind: DeployTargetKind;
  /** 关联的 SSH 服务器配置 ID（复用统一服务器连接管理） */
  serverId: string;
  enableBackup: boolean;
  keepBackups: number;
  verifyMd5: boolean;
  dockerStartSh?: {
    containerName: string;
    startShPath: string;        // 如 /data/webapps/start.sh
    baseDir: string;            // 如 /data/webapps
    jarDir: string;             // 如 /data/webapps/jars
    logDir: string;             // 如 /data/webapps/logs
    serviceName: string;        // 如 base-business
    jarName: string;            // 如 base-business-server-1.0.0-SNAPSHOT.jar
    port: number;
    preCheck: boolean;
    startupKeyword: string;     // 如 "Started "
    startupTimeoutSec: number;
  };
  sshStaticWeb?: {
    remoteDeployDir: string;    // 如 /data/nginx/html/admin（或软链目标）
    backupBaseDir: string;      // 如 /data/nginx/backups/admin
    useSymlinkSwitch?: boolean; // 推荐：releases/<ts> + current 原子切链，秒级回滚
    reloadCommand?: string;     // 如 "nginx -t && nginx -s reload" 或 "docker exec nginx nginx -s reload"
    healthCheckUrl?: string;    // 如 http://127.0.0.1:8080/ 或测试域名（探活 200）
  };
  nodeRuntime?: {
    runtime: 'docker' | 'pm2' | 'systemd';
    remoteAppDir: string;
    serviceOrContainerName: string;
    restartCommand: string;
    port?: number;
    healthCheckUrl?: string;
    logCommand?: string;
  };
  customScript?: {
    remoteTempDir: string;
    target: 'host' | 'container';
    containerName?: string;
    scriptContent: string;
  };
}

export interface ServiceAsset {
  id: string;
  name: string;                 // 唯一短名，如 base-business / admin-web / digital-base
  displayName?: string;
  enabled: boolean;
  stack: ServiceStack;
  /** 仅构建/本地库（如纯 SDK/基座库，可能仅需 mvn install/deploy 而不单独部署容器） */
  libraryOnly?: boolean;
  build: BuildSpec;
  deploy?: DeployTargetSpec;
  /** 关联的项目环境档案（数据库只读连接、测试地址、环境变量） */
  envProfileIds?: string[];
  /** 手动补充的上游依赖 serviceId（与自动解析的 pom.xml/package.json 依赖合并去重） */
  manualDependsOn?: string[];
  /** 匹配缺陷的关键词（用于默认路由归属） */
  matchKeywords?: string[];
}
```

### 3.2 交付闭环策略与安全门禁（`DeliveryPolicy`）

```ts
export type AutonomyLevel =
  | 'analyze-only'            // 只读研判：禁止改代码、推送、发版、改缺陷状态
  | 'approve-before-push'     // 修完待审：改代码+本地验证后停在审批卡（Diff+发版计划+备注）
  | 'approve-before-release'  // 发版前确认：自动修复并推送，发测试环境前停下确认
  | 'full-auto';              // 全自动闭环：满足安全门禁时自动修→推→发→校验→流转

export interface SafetyGates {
  /** 改动涉及 SQL / DDL / 敏感配置文件（如 application*.yml, .env）时强制人工审批 */
  requireApprovalOnSqlOrConfig: boolean;
  /** 改动影响 >= 2 个服务（或公共基座库）时的策略 */
  multiServiceMode: 'auto-topo-order' | 'require-approval';
  /** 是否允许 Agent 自动按团队分工转派（assign --role） */
  allowAutoAssignByRole: boolean;
  /** 是否允许 Agent 在验证与发版通过后自动标记解决（resolve） */
  allowAutoResolve: boolean;
  /** 发版健康检查失败时的处置策略 */
  onDeployFailure: 'return-logs-to-agent' | 'auto-rollback' | 'pause-for-human';
  /** 单任务允许 Agent 自动重试发版的最大次数（默认 2，防死循环） */
  maxDeployRetriesPerTask: number;
  /** 禁止在独立 Worktree 未合并分支上直接发布跟踪主分支的测试服务 */
  blockUnmergedWorktreeDeploy: boolean;
}

export interface RoutePolicyRule {
  id: string;
  name: string;
  enabled: boolean;
  sourceId: string;               // 空表示全部来源
  keywords: string;
  primaryServiceId: string;       // 主服务资产 ID
  relatedServiceIds: string[];    // 关联跨仓服务资产 ID（含前端/基座）
  agentId: string;                // 空沿用全局默认
  promptTemplateId?: string;      // 空沿用全局默认
  workMode: 'worktree-fix' | 'current-branch-fix' | 'analyze-only';
  baseBranch: string;
  /** 该规则命中新缺陷时是否自动触发（需与全局总开关同时开启：AND 语义） */
  autoTriggerOnNewIssue: boolean;
  autonomyLevel: AutonomyLevel;
  gatesOverride?: Partial<SafetyGates>;
  extraPrompt?: string;
}
```

### 3.3 交付任务线程与结构化卡片（`DeliveryTask` & `ApprovalRecord`）

```ts
export type TaskPhase =
  | 'queued'
  | 'investigating'       // 读缺陷/查库/编码验证
  | 'waiting_approval'    // 挂起等待人工审批
  | 'deploying'           // 正在执行构建与发布
  | 'verifying'           // 健康检查/日志核验
  | 'closing'             // 正在回写禅道/流转
  | 'completed'
  | 'failed'
  | 'stopped';

export interface ApprovalRecord {
  id: string;
  taskId: string;
  kind: 'git-push' | 'deploy' | 'multi-service-deploy' | 'handoff' | 'decision';
  title: string;
  reason: string;
  /** 展示给用户的结构化预览（受影响文件、服务发布顺序、拟写流转备注等） */
  preview: {
    services?: string[];
    files?: string[];
    branch?: string;
    proposedAction?: string;
    proposedAssignee?: string;
    proposedComment?: string;
  };
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  createdAt: string;
  decidedAt?: string;
  userNote?: string;
  /** 批准后签发的一次性令牌（绑定 taskId + kind + digest，仅内存校验，不写日志） */
  tokenDigest?: string;
}

export interface TaskDeploymentRecord {
  id: string;
  taskId: string;
  serviceId: string;
  serviceName: string;
  stack: ServiceStack;
  action: 'deploy' | 'rollback';
  status: 'running' | 'success' | 'failed' | 'cancelled';
  steps: PipelineStepState[];
  backupName?: string;
  startedAt: string;
  finishedAt?: string;
  summary?: string;
  tailLog?: string;
}
```

### 3.4 旧配置一键迁移映射

| 原配置路径 | 迁移到 Agenti 的目标位置 | 说明 |
| --- | --- | --- |
| `%APPDATA%\BugPilot\bugpilot-data.json` | `sources`, `agents`, `environments`, `promptTemplates`, `workflowPrefs.roleAssigneesBySource`, `workflowPrefs.defaultResolve/Assign`, `preferWebResolveBySource` | 自动保留全部分工指派人、禅道 Web 表单记忆与模板 |
| `%APPDATA%\jar-docker-deployer\deploy-config.json` | `servers[]`（SSH 配置）, `services[]`（12 个 `start.sh` 服务资产与本地仓库绑定） | 自动按 `repoPath` 与 BugPilot 路由/环境合并关联 |

> 凭据处理：同 Windows 用户下优先尝试 `safeStorage.decryptString` 无缝迁移；若因跨机器/跨应用上下文无法解密，则明确标注需重填密码的项（RSA 无口令私钥路径可 100% 直接复用）。

---

## 4. 多技术栈构建、发版与自动依赖识别引擎

### 4.1 可扩展插件接口

```ts
export interface BuildArtifact {
  serviceId: string;
  kind: 'file' | 'directory' | 'archive';
  localPath: string;            // 如 target/app.jar 或打包好的 dist-20261229.tar.gz
  fileName: string;
  sizeBytes: number;
  md5?: string;
  gitCommit?: string;
  gitBranch?: string;
}

export interface IArtifactBuilder {
  readonly stack: ServiceStack;
  inspect(service: ServiceAsset): Promise<ServiceInspectResult>;
  build(service: ServiceAsset, ctx: BuildContext): Promise<BuildArtifact>;
}

export interface IDeployTarget {
  readonly kind: DeployTargetKind;
  dryRun(service: ServiceAsset, artifact?: BuildArtifact): Promise<DeployPlan>;
  deploy(service: ServiceAsset, artifact: BuildArtifact, ctx: DeployContext): Promise<DeployResult>;
  listBackups(service: ServiceAsset): Promise<BackupEntry[]>;
  rollback(service: ServiceAsset, backup: BackupEntry, ctx: DeployContext): Promise<DeployResult>;
  checkStatus(service: ServiceAsset): Promise<ServiceRuntimeStatus>;
  fetchLogs(service: ServiceAsset, lines?: number): Promise<string>;
}
```

### 4.2 四类技术栈开箱方案

| 技术栈 | Builder 行为 | Deployer 行为 | 健康校验与回滚 |
| --- | --- | --- | --- |
| **Java / Maven** (`maven`) | 自动探测 JDK/Maven；支持 `-pl <mod> -am`；公共库支持先 `mvn install` 到本地仓 | 复用原 Deploy 完整流程：SFTP + MD5 → `archive-YYYYMMDD` 备份 → `docker cp` → `start.sh check & restart` | PID + 端口监听 + `.out` 启动关键字三重校验；支持按历史备份一键回滚 |
| **前端 Vue / React** (`frontend`) | 自动识别 `pnpm-lock.yaml` / `yarn.lock` / `package-lock.json`；仅在依赖变更或缺少 `node_modules` 时 install；执行 build 并将 `dist/` 打包为 `.tar.gz` | SFTP 上传压缩包 + MD5 校验 → 远端解压到 `releases/<timestamp>` → 备份旧版本并原子切换 `current` 软链（或目录替换）→ 执行可选 `nginx -t && nginx -s reload` | HTTP 探活（状态码 200 + 非空 HTML / 关键资源校验）；回滚直接秒切上一版 `releases/<ts>` 软链 |
| **Node.js 服务端** (`node`) | 执行 `npm/pnpm run build`；打包产物与必要运行时文件 | 上传并备份旧版 → 远端按需装生产依赖 → 通过 Docker / PM2 / systemd 重启 | 进程状态 + 端口/HTTP 探活 + 日志尾抓取；支持备份回滚 |
| **自定义** (`custom`) | 执行自定义构建命令并定位产物路径 | 宿主机/容器占位符脚本部署 | 自定义探活命令 / HTTP 校验 |

### 4.3 依赖图与变更影响自动识别（`ImpactAnalyzer`）

1. **静态依赖图自动扫描**（启动时与刷新工作区时缓存）：
   - **Maven 解析器**：递归扫描各服务 `repoPath` 的根 `pom.xml` 与 `<modules>` 子 `pom.xml`，提取每个模块的 `groupId:artifactId`（自动继承 `<parent>` 的 `groupId`）与 `<dependencies>`；若服务 B 声明依赖服务 A 的 `artifactId`（例如 `base-business` 依赖 `digital-base` 里的 `sls-platform-client`），自动建立有向边 `digital-base → base-business`。
   - **Frontend / Node 解析器**：扫描 `package.json` 的 `name`、`workspaces`、`dependencies` / `devDependencies`（含 `workspace:*`、`file:`、私有共享包名），自动识别共享 UI/SDK 包与前端应用之间的构建依赖边。
   - **手动补充边**：与 `service.manualDependsOn` 合并，补齐跨服务 HTTP/RPC 接口级运行期依赖（例如“前端某页面依赖后端新接口，应先发后端再发前端”）。
2. **变更影响实时计算（`workspace_detect_impact`）**：
   - 对当前任务涉及的主仓库与全部关联服务仓库执行 `git status --porcelain` 与 `git diff --name-only`（含相对 `origin/<branch>` 未推送的提交文件）；
   - 将变更文件路径精确映射到具体的 `ServiceAsset` 与子模块（仅修改 `README.md` / `*.md` / 注释测试文件时标记 `needsDeploy: false` 并说明原因）；
   - 基于依赖图执行 **Kahn 拓扑排序**，输出有序的 `releasePlan`：
     - 区分 `action: 'local-install'`（如纯库模块需先 `mvn install`）与 `action: 'build-and-deploy'`（需构建发版的服务）；
     - 同步检测 **风险信号 (`riskSignals`)**：`sql_or_ddl_changed`、`config_or_env_changed`、`multi_service_impact`、`dirty_unrelated_files`、`unmerged_worktree_branch`、`has_cycle`。

---

## 5. 内置本地 MCP Server 与接口规范

### 5.1 协议与生命周期绑定

- **传输双支持**：
  1. **主进程回环 HTTP 端点**：仅监听 `127.0.0.1:<随机端口>`，实现 MCP Streamable HTTP (`POST /mcp`)，Header 强制 `Authorization: Bearer <per-launch-token>`，严格拒绝任何携带浏览器 `Origin` 或非回环 `Host` 的请求；
  2. **固定 `stdio` 桥接脚本 (`agenti-mcp.mjs`)**：安装/启动时自动同步到 `%USERPROFILE%\.agenti\mcp\agenti-mcp.mjs`（零外部依赖），优先读取 `%APPDATA%\Agent One\mcp-runtime.json`（兼容旧 `%APPDATA%\Agenti\mcp-runtime.json`）转发 JSON-RPC 请求。
- **严格生命周期绑定**：Agent One 启动写入 `mcp-runtime.json`（权限 `0600`），退出自动删除；若 Agent One 未启动或 PID 已退出，桥接脚本立即返回标准 MCP 错误提示启动 Agent One。
- **线程上下文透传**：Agenti 调度任意 AI 执行器时注入环境变量 `AGENTI_TASK_ID=<taskId>` 与 `AGENTI_ISSUE_KEY=<issueKey>`，桥接脚本自动将其附在 HTTP Header `X-Agenti-Task-Id` 上，使得所有工具调用天然归属到对应任务线程并实时驱动 UI 卡片。

### 5.2 MCP Tools 完整清单

| 分组 | Tool 名称 | 副作用 | 说明与核心参数 / 返回值 |
| --- | --- | --- | --- |
| **策略与上下文** | `agent_get_context` | 只读 | 获取当前任务绑定的缺陷摘要、有效闭环等级（`autonomyLevel`）、安全门禁配置、关联服务列表与分工指派表 |
| **缺陷来源** | `issue_list` | 只读 | 按来源/状态/优先级/关键词/挂起状态筛选缺陷 |
| | `issue_detail` | 只读 | 拉取缺陷完整描述、流转历史，并自动鉴权下载截图返回本地 `localPath` |
| | `issue_workflow_meta` | 只读 | 拉取可指派成员、修复版本、解决方案、Git 预检与分工指派表 |
| | `issue_park` | 写 | 挂起或恢复缺陷（`issueKey`, `park: boolean`, `note?`, `resumeAt?`） |
| | `issue_resolve` | 写（受门禁） | 标记解决并提交复测（支持默认复测人、`fixDuration` Web 表单自动回退与记忆、`approvalToken?`） |
| | `issue_assign` | 写（受门禁） | 转派给指定账号或分工（`role?: 'product' \| 'frontend' \| 'backend' \| ...`、`assignedTo?`、`comment`、`approvalToken?`） |
| **工作区与 Git** | `workspace_detect_impact` | 只读 | 结合 `git diff` + `pom.xml`/`package.json` 依赖图，返回受影响服务、拓扑发布顺序与风险信号 `riskSignals` |
| | `workspace_git_preflight` | 只读 | 检查分支、工作区脏文件列表、与远端 ahead/behind 状态 |
| | `workspace_commit_push` | 写（受门禁） | 仅 `git add` 显式传入的 `files[]`（严禁 `-A`/`.` 与 `--force`），提交并快进推送，返回 `commitHash` 与 `branch` |
| **构建与发布** | `deploy_list_services` | 只读 | 列出全部已配置服务（含技术栈、依赖边、容器/部署目标与当前忙闲状态） |
| | `deploy_inspect` | 只读 | 检查指定服务的本地 Git 分支/脏状态、最近产物与依赖前置状态 |
| | `deploy_dry_run` | 只读 | 预演指定服务的构建与发布计划（不连 SSH） |
| | `deploy_run` | 写（受门禁） | 执行构建、上传、备份、部署与健康校验；实时同步进度条到 Agenti 线程与发布控制台；失败时结构化返回 `failedStep` 与 `tailLog` 供 Agent 自愈 |
| | `deploy_status` | 只读 | 查询远端服务运行状态（Docker `start.sh` / Nginx / PM2） |
| | `deploy_logs` | 只读 | 拉取远端服务最近 N 行运行日志 |
| | `deploy_backups` | 只读 | 列出指定服务的远端历史备份 |
| | `deploy_rollback` | 写（受门禁） | 回滚指定服务至 `--latest` 或指定 `backupName` 并核验恢复 |
| **人机协同** | `agent_request_approval` | 挂起 | Agent 主动发起人工审批/决策请求（`kind`, `title`, `reason`, `preview`），返回 `{ status: 'waiting_approval', approvalId }` 并弹出审批卡与桌面浮窗 |

### 5.3 Policy Gate 拦截规则矩阵

所有写操作 Tool 执行前统一经过 `PolicyGate.evaluate(task, toolName, args, impact)`：

| 闭环级别 (`autonomyLevel`) | `workspace_commit_push` | `deploy_run` | `issue_resolve` / `issue_assign` |
| --- | --- | --- | --- |
| `analyze-only` | ❌ 硬拒绝 | ❌ 硬拒绝 | ❌ 硬拒绝 |
| `approve-before-push` | ⏸️ 需审批（首次） | ⏸️ 复用已批计划或需审批 | ⏸️ 需审批或随批准放行 |
| `approve-before-release` | ✅ 通过检查后放行 | ⏸️ 需审批 | ✅ 发版成功后放行（受细粒度开关约束） |
| `full-auto` | ✅ 无脏无关文件即放行 | ✅ 无高危信号即放行；触发 SQL/DDL 或多服务门禁时转 ⏸️ 审批 | ✅ 按 `allowAutoResolve` / `allowAutoAssignByRole` 放行 |

> **全局总开关规则**：当系统全局总开关 `allowAutonomousExecution === false` 时，所有 `full-auto` 规则自动降级为需人工审批，且不再自动派发新缺陷。

---

## 6. 混合式人工审批机制（永不超时的 Human-in-the-loop）

为避免同步阻塞导致各 AI CLI 工具超时断连，采用 **「挂起返回 + 一次性审批令牌 + 自动 `resume` 续聊」** 机制：

```mermaid
sequenceDiagram
  participant Agent as Coding Agent (T3 / Codex / Claude / Agy)
  participant MCP as Agenti MCP Server & PolicyGate
  participant UI as Agenti 线程视图 & 桌面浮窗
  participant User as 开发者

  Agent->>MCP: tools/call("deploy_run", { service: "base-business" })
  MCP->>MCP: PolicyGate 命中审批卡点（如涉及 SQL 或处于 approve-before-release）
  MCP->>UI: 创建 ApprovalRecord(pending) + 线程审批卡片 + 桌面置顶提醒浮窗
  MCP-->>Agent: 返回 { status: "waiting_approval", approvalId: "apr-01", instruction: "请结束本轮并等待人工审批结果" }
  Agent-->>UI: 输出本轮总结，暂停执行（保留 sessionId）

  Note over User,UI: 无论 10 秒还是 2 小时后
  User->>UI: 查看 Diff / 影响服务 / 拟写备注，点击「批准并继续」（可附补充意见）
  UI->>MCP: 签发一次性 approvalToken（绑定 taskId + action + targetDigest）
  MCP->>Agent: 自动 resume 原会话，注入「用户已批准 apr-01，approvalToken=xxx，补充意见=...，请继续执行」
  Agent->>MCP: tools/call("deploy_run", { service: "base-business", approvalToken: "xxx" })
  MCP->>MCP: 验签并消费 approvalToken，放行构建发布
  MCP-->>UI: 实时推送 6 步发版进度条与日志卡片
  MCP-->>Agent: 返回 { ok: true, pid, port, summary }
  Agent->>MCP: tools/call("issue_resolve", { ... })
  MCP-->>UI: 更新禅道流转成功卡片 + 完成桌面提醒
```

**安全与体验保障**：
- **令牌最小权限**：`approvalToken` 绑定 `(taskId, kind, targetDigest)` 且 24 小时有效、成功执行后立即作废，防止被误用于其他服务或操作；
- **拒绝与人工改向**：用户点击「拒绝」并输入意见（如“先别发版，直接转派给前端”）时，同样自动 `resume` 原会话把新指令交回给 Agent 执行；
- **一键直接接管**：审批卡片上也提供「直接由工作台执行发布」快捷按钮，必要时无需再等模型多跑一轮。

---

## 7. 多 AI 执行器接入与并发隔离

### 7.1 MCP 客户端自动注册

在「策略与 MCP」页提供实时状态检测与一键注册：
- **Claude Code**：支持每次调用自动通过 `--mcp-config` 动态挂载，也支持一键写入用户级配置；
- **Codex**：自动注册 `agenti` stdio MCP 项（指向固定的 `agenti-mcp.mjs`）；
- **T3 Code / Antigravity / CodeBuddy / Cursor**：展示一键复制的 JSON/TOML 标准 MCP 配置片段，并支持自动写入已识别的本地客户端配置目录；
- **兜底兼容**：对于不支持 MCP 的自定义 CLI，保留配套的轻量 `agenti-cli.mjs` + `SKILL.md`。

### 7.2 并发安全（多缺陷并发修复，单服务串行发版）

- **代码层隔离**：多条缺陷线程继续按 `maxConcurrent` 并发排查与修复（同仓库不同缺陷建议使用 Worktree 隔离，避免工作区互相污染）；
- **发布层互斥锁 (`ReleaseQueue`)**：按 `serverId + deployTarget` 加队列锁。若线程 A 和线程 B 同时修完都要发布 `base-business`，第二个任务自动进入队列等待（线程卡片显示「排队等待 `base-business` 发布释放锁」），前一个完成健康检查后再开始下一个，绝不会发生并发 `docker cp` 或进程踩踏。

---

## 8. 界面信息架构（Fluent 2 桌面工作台）

### 8.1 左侧导航结构

- **工作区**
  - `缺陷收件箱`（多源同步、状态/优先级过滤、挂起、截图 Lightbox、快捷派发）
  - `发布控制台`（保留原 Deploy 完整能力：按技术栈筛选服务、全部服务状态体检、手动一键构建发版、实时日志、备份列表与一键回滚）
- **配置中心**
  - `缺陷来源`（禅道 / GitHub / GitLab / Webhook）
  - `项目与服务`（**统一资产页**：服务器连接、项目环境数据库、Java/前端/Node 服务列表、自动解析的依赖拓扑图、路由与闭环策略规则）
  - `AI 执行器`（各 CLI 健康状态、模型探测与默认推理强度）
  - `模板与人员`（双标签：提示词模板库 + 来源实时同步的团队分工指派表）
  - `策略与 MCP`（全局总开关、默认安全门禁、MCP 运行状态与各客户端一键接入）
- **任务线程**（左侧实时列表，带阶段徽标：`运行中` / `待审批` / `发版中` / `已闭环` / `失败`）
- **底部入口**：`系统设置`（外观主题、轮询与桌面提醒、托盘/开机自启、旧版 BugPilot/Deploy 一键导入、运行日志）

### 8.2 线程视图（`ThreadView`）增强

在保留 Codex 风格对话、工具步骤折叠时间线和 Git Diff 卡片的基础上，新增 **3 类原生结构化交付卡片**：
1. **影响与计划卡**：展示 `workspace_detect_impact` 自动识别出的改动文件、依赖链路（如 `digital-base → base-business → admin-web`）与风险信号；
2. **实时发版进度卡**：直接内嵌 6 步进度条、上传百分比、可展开的 `.out` 实时日志，以及「中止」「查看日志」「一键回滚」按钮；
3. **人工审批卡**：醒目高亮待确认事项（拟提交文件、拟发布服务、拟写禅道备注），提供「批准并继续」「补充意见」「拒绝」按钮，并同步弹出桌面置顶提醒浮窗。

---

## 9. 分期实施路线图（已确认：多技术栈一起落地）

| 阶段 | 核心目标 | 关键交付物 | 验收标准 |
| --- | --- | --- | --- |
| **Phase 1**<br>内核融合、多技术栈引擎与 MCP 基座 | 搭好 `D:\vibeCode\agenti` 工程，一次性建齐 Java/Maven + 前端 Vue/React + Node + Custom 构建部署内核、自动依赖分析与内置本地 MCP Server | • Electron + Vite + React + TS 工程与基础壳<br>• 迁入 BugPilot 核心（多源/多执行器/加密 Store）与多技术栈 `release-engine`（`MavenBuilder`、`FrontendBuilder`、`NodeServiceBuilder`、`CustomBuilder` + `DockerStartShDeployer`、`SshStaticWebDeployer`、`NodeRuntimeDeployer`、`CustomScriptDeployer` + `ReleaseQueue` 互斥锁）<br>• `ImpactAnalyzer`（`pom.xml` + `package.json` 自动依赖拓扑与 `git diff` 影响识别）<br>• 内置本地 MCP Server（19 个 Tool）+ `PolicyGate` + 混合审批令牌机制 + 零依赖 `agenti-mcp.mjs` stdio 桥接<br>• BugPilot / Deploy 旧配置一键导入迁移器 | `npm run typecheck` 通过；单元测试全覆盖多技术栈构建/部署计划、依赖拓扑、`ReleaseQueue` 串行互斥、`PolicyGate` 拦截矩阵、一次性审批令牌与 `agenti-mcp.mjs` 真实 stdio MCP 端到端链路 |
| **Phase 2**<br>统一桌面工作台与线程闭环界面 | 将收单、多栈发布台、统一资产配置、线程内嵌发版/审批卡与 MCP 注册中心做成完整 Fluent 2 桌面体验 | • 「项目与服务」统一资产页（含 Java/前端/Node 资产与自动依赖拓扑展示）<br>• 「发布控制台」（三色状态、手动一键发版、实时日志、备份与一键回滚）<br>• `ThreadView` 原生内嵌「影响计划卡 / 实时发版进度卡 / 人工审批交互卡（批准后自动 `resume`）」<br>• 桌面置顶浮窗（新缺陷 / 待审批 / 发版与任务完成）<br>• 「策略与 MCP」一键注册中心 + 「系统设置」旧配置一键导入 | 端到端在桌面端跑通完整闭环（缺陷收单 → AI 排查修复 → MCP 调工具与审批卡恢复续聊 → 多技术栈发版校验/回滚 → 禅道自动流转） |
| **Phase 3**<br>打包分发与实战打磨 | 产出正式安装包并完成边界加固 | • `Agenti-Setup-0.1.0.exe`（NSIS，内置 `mcp-bridge` 资源与启动自动绑定）<br>• 并发任务 + 单服务发布排队 + 异常重启恢复验证与零个人硬编码校验 | 安装包开箱即用，一键导入现有 `BugPilot` 与 `Deploy` 配置后可直接替代双 App 日常工作流 |

---

## 10. 架构确认记录

- **产品名称与目录**：`Agent One`，代码位于 `D:\vibeCode\agent-one`，安装包 `Agent-One-Setup-<version>.exe`，数据目录 `%APPDATA%\Agent One`（自动从旧 `%APPDATA%\Agenti` 无损迁移）。
- **MCP Tool 清单**：确认按 4 组 19 个核心 Tool 落地（后续按实战需求再增量扩展）。
- **人工审批机制**：确认采用「挂起返回 `waiting_approval` + 一次性作用域受限 `approvalToken` + 自动 `resume` 原会话」，永不因等待人工而超时断链。
- **多技术栈范围**：确认在 Phase 1 同步内置 **Java/Maven、前端 Vue/React（静态原子切链 + Nginx reload + 探活回滚）、Node 服务（Docker/PM2/systemd）与 Custom** 四类构建与部署器。
