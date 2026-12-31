# Agent One

> 本地研发交付 Agent 工作台（缺陷收单 → AI 自主排查修复 → 自动依赖识别与多技术栈发版校验 → 平台流转闭环）

Agent One 融合多源缺陷监控、多 AI Coding Agent 调度、多技术栈构建发布引擎（Java/Maven、前端 Vue/React、Node.js、Custom）与**内置本地 MCP Server**，采用「**Agent 自主编排工具 + MCP 策略网关硬门禁 + 永不超时的混合人工审批**」架构。

## 核心能力

- **多源缺陷接入**：禅道（含定制必填字段如 `fixDuration` 自动回退同源 Web 表单与记忆）、GitHub、GitLab、自定义 REST 与本机 Webhook。
- **多技术栈构建与发版引擎**：
  - **Java / Maven**：多模块 `-pl -am`、公共库 `mvn install`、SFTP + MD5、`archive-YYYYMMDD` 备份、`docker cp`、`start.sh check/restart` 与 PID/端口/`.out` 三重健康校验。
  - **前端 Vue / React**：自动识别 `pnpm`/`yarn`/`npm`、增量依赖安装、`dist` 归档上传 + MD5、`releases/<ts>` 原子软链切换、可选 Nginx 重载、HTTP 探活与秒级回滚。
  - **Node.js 服务**：构建归档、备份解压、Docker/PM2/systemd 重启、端口/HTTP 探活与回滚。
  - **自定义技术栈**：自定义构建命令与宿主机/容器部署脚本。
- **自动依赖识别 (`ImpactAnalyzer`)**：自动解析跨仓 `pom.xml`、`package.json` 与手动依赖边，结合 `git diff` 输出拓扑发布计划 (`releasePlan`) 与风险信号 (`riskSignals`)。
- **内置本地 MCP Server（27 个核心 Tool）**：仅监听 `127.0.0.1` 随机端口 + 每次启动随机 Bearer Token + 拒绝浏览器 `Origin`；附带零依赖 `stdio` 桥接脚本 [`mcp-bridge/agent-one-mcp.mjs`](./mcp-bridge/agent-one-mcp.mjs)（兼容 NDJSON 与 Content-Length 帧格式），覆盖 Worktree 无污染合入测试基线、多服务拓扑一次审批编排、零明文密码只读查库（支持 SSH 隧道）、发版后业务接口与日志断言自验、历史案例 BM25 检索与结构化初诊升档。
- **硬策略门禁与非阻塞审批**：支持 `analyze-only` / `approve-before-push` / `approve-before-release` / `full-auto` 四级闭环策略、全局总开关（`AND` 语义）、SQL/配置/多服务门禁，以及一次性作用域受限 `approvalToken` + 自动 `resume` 原会话。
- **旧版配置平滑迁移**：支持一键合并导入已有 `BugPilot` 与 `Deploy` 的本地配置（自动按 `repoPath` 关联路由与服务资产）。

## 开发与验证

```bash
npm install
npm run typecheck
npm test
npm run build
```

详细架构与接口设计见 [`docs/architecture.md`](./docs/architecture.md)。
