---
name: agent-one
description: Unified local R&D delivery agent workbench (multi-source issues, dependency impact detection, multi-stack Java/Frontend/Node build & deploy, policy-gated git push & issue handoff) exposed via built-in local MCP Server.
---

# Agent One MCP Bridge & Delivery Guide

Agent One runs a loopback-only local MCP Server (`127.0.0.1` + per-launch Bearer token) bound to the desktop app lifecycle.

## Standard MCP Client Setup (`stdio`)

Point your Coding Agent (T3 Code, Codex, Claude Code, Antigravity, CodeBuddy, Cursor) to the zero-dependency bridge script:

```json
{
  "mcpServers": {
    "agent-one": {
      "command": "node",
      "args": ["<USER_HOME>/.agent-one/mcp/agent-one-mcp.mjs"]
    }
  }
}
```

## Available MCP Tools (19 Core Tools)

- **Context & Approval**: `agent_get_context`, `agent_request_approval`
- **Issue Sources**: `issue_list`, `issue_detail`, `issue_workflow_meta`, `issue_park`, `issue_resolve`, `issue_assign`
- **Workspace & Git**: `workspace_detect_impact`, `workspace_git_preflight`, `workspace_commit_push`
- **Multi-Stack Build & Deploy (Maven / Vue·React / Node / Custom)**: `deploy_list_services`, `deploy_inspect`, `deploy_dry_run`, `deploy_run`, `deploy_status`, `deploy_logs`, `deploy_backups`, `deploy_rollback`

## Human-in-the-Loop Approval Protocol

When a write tool returns `{ "status": "waiting_approval", "approvalId": "..." }`:
1. Summarize your findings, proposed changes, and pending action clearly.
2. End your current turn cleanly (do NOT poll or loop).
3. Once the user approves in Agent One, Agent One automatically resumes your session with a scoped one-time `approvalToken`. Pass that `approvalToken` when re-invoking the gated tool.
