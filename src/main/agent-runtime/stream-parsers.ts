import { TaskWorkStep } from '../../shared/types';
import { CommandResult } from './cli';
import { findCodeBuddyPackageJson } from './codebuddy-models';

function classifyToolKind(toolName: string): TaskWorkStep['kind'] {
  const n = toolName.toLowerCase();
  if (/bash|shell|cmd|command|exec|run_command|terminal/.test(n)) return 'command';
  if (/read|write|edit|patch|file|replace|view_file/.test(n)) return 'file';
  if (/grep|glob|search|find|list_dir|web/.test(n)) return 'search';
  return 'tool';
}

function clipStepText(val: unknown, max = 140): string {
  const s = String(val ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

export function extractCodexStreamData(buf: string): {
  text: string;
  steps: TaskWorkStep[];
} {
  const parts: string[] = [];
  const toolNotes: string[] = [];
  const stepMap = new Map<string, TaskWorkStep>();
  let fallbackIdx = 0;

  for (const rawLine of buf.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);
      const item = obj.item;
      if ((obj.type === 'item.started' || obj.type === 'item.completed') && item) {
        const isDone = obj.type === 'item.completed';
        const stepId = String(item.id || `${item.type || 'step'}-${++fallbackIdx}`);
        if (isDone && item.type === 'agent_message' && typeof item.text === 'string') {
          parts.push(item.text.trim());
        } else if (item.type === 'command_execution' && item.command) {
          const cmd = clipStepText(item.command, 140);
          toolNotes.push(isDone ? `> 执行命令：\`${cmd.slice(0, 120)}\`` : `> 正在执行：\`${cmd.slice(0, 120)}\``);
          const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined;
          stepMap.set(stepId, {
            id: stepId,
            kind: 'command',
            title: cmd,
            detail: exitCode !== undefined && exitCode !== 0 ? `退出码 ${exitCode}` : undefined,
            status: isDone ? (exitCode && exitCode !== 0 ? 'error' : 'done') : 'running',
          });
        } else if (item.type === 'file_change' || item.type === 'patch_apply') {
          const changes = Array.isArray(item.changes) ? item.changes : [];
          const fileList = changes
            .map((c: any) => String(c?.path || c?.file || '').trim())
            .filter(Boolean);
          const title =
            fileList.length > 0
              ? `修改文件 ${fileList.slice(0, 3).join('、')}${fileList.length > 3 ? ` 等 ${fileList.length} 个` : ''}`
              : '修改代码文件';
          stepMap.set(stepId, {
            id: stepId,
            kind: 'file',
            title: clipStepText(title, 140),
            status: isDone ? 'done' : 'running',
          });
        } else if (item.type === 'mcp_tool_call' || item.type === 'web_search') {
          const name = String(item.tool || item.name || item.type);
          const detail = item.query ? clipStepText(item.query, 100) : undefined;
          stepMap.set(stepId, {
            id: stepId,
            kind: item.type === 'web_search' ? 'search' : 'tool',
            title: clipStepText(name, 80),
            detail,
            status: isDone ? 'done' : 'running',
          });
        } else if (item.type === 'reasoning' && typeof item.text === 'string' && item.text.trim()) {
          stepMap.set(stepId, {
            id: stepId,
            kind: 'thinking',
            title: clipStepText(item.text, 120),
            status: isDone ? 'done' : 'running',
          });
        }
      }
    } catch {
      // ignore partial line
    }
  }
  const text = parts.length > 0 ? parts.join('\n\n') : toolNotes.slice(-4).join('\n\n');
  return { text, steps: Array.from(stepMap.values()).slice(-40) };
}

export function extractCodexStreamText(buf: string): string {
  return extractCodexStreamData(buf).text;
}

export function parseAgyStreamJson(stdout: string): {
  sessionId?: string;
  assistantText: string;
  errorText?: string;
  deniedActions?: string[];
  isStream?: boolean;
  steps?: TaskWorkStep[];
} {
  let sessionId: string | undefined;
  const responseSteps = new Map<number, string>();
  const toolSteps = new Map<number, string>();
  const structuredSteps = new Map<number, TaskWorkStep>();
  let fallbackStepCounter = 0;
  let finalResponse = '';
  let errorText: string | undefined;
  let deniedActions: string[] | undefined;
  let sawEvent = false;
  let isThinking = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.conversation_id && !sessionId) sessionId = String(obj.conversation_id);
      if (obj.event === 'init') {
        sawEvent = true;
      } else if (obj.event === 'step_update' && obj.step_update) {
        sawEvent = true;
        const su = obj.step_update;
        if (su.conversation_id && !sessionId) sessionId = String(su.conversation_id);
        const stepIdx = typeof su.step_index === 'number' ? su.step_index : ++fallbackStepCounter;

        if (su.step_type === 'agent_response') {
          if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
            responseSteps.set(stepIdx, (responseSteps.get(stepIdx) || '') + su.text_delta);
            isThinking = false;
          } else if (su.state === 'ACTIVE') {
            isThinking = true;
          }
        } else if ((su.step_type === 'tool' || su.step_type === 'tool_call') && su.tool_name) {
          const toolName = String(su.tool_name);
          const params = su.tool_info?.parameters || {};
          const hintRaw = params.Path || params.CommandLine || params.Query || '';
          const hint = hintRaw ? ` (${String(hintRaw).slice(0, 60)})` : '';
          const done = su.state === 'DONE';
          const failed = su.state === 'ERROR' || su.state === 'FAILED';
          toolSteps.set(
            stepIdx,
            done ? `> ✓ \`${toolName}\`${hint}` : `> ⏳ 正在调用 \`${toolName}\`${hint}...`,
          );
          structuredSteps.set(stepIdx, {
            id: `agy-${stepIdx}`,
            kind: classifyToolKind(toolName),
            title: toolName,
            detail: hintRaw ? clipStepText(hintRaw, 120) : undefined,
            status: failed ? 'error' : done ? 'done' : 'running',
          });
        }
      } else if (obj.event === 'result' && obj.result) {
        sawEvent = true;
        const r = obj.result;
        if (r.conversation_id) sessionId = String(r.conversation_id);
        if (typeof r.response === 'string' && r.response.trim()) finalResponse = r.response.trim();
        if (Array.isArray(r.denied_actions) && r.denied_actions.length > 0) {
          deniedActions = r.denied_actions
            .map((d: any) => String(d?.display_name || d?.action || '未知权限'))
            .filter(Boolean);
        }
        if (String(r.status || '').toUpperCase() === 'ERROR' && r.error) {
          errorText = String(r.error);
        }
      }
    } catch {
      // ignore partial JSON line
    }
  }

  if (!sawEvent) {
    return parseGenericJsonOutput(stdout);
  }

  const orderedText = Array.from(responseSteps.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v.trim())
    .filter(Boolean)
    .join('\n\n');

  const recentTools = Array.from(toolSteps.entries())
    .sort((a, b) => a[0] - b[0])
    .slice(-4)
    .map(([, v]) => v)
    .join('\n');

  const steps = Array.from(structuredSteps.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, s]) => (finalResponse && s.status === 'running' ? { ...s, status: 'done' as const } : s))
    .slice(-40);

  let text = finalResponse || orderedText;
  if (!finalResponse && text && recentTools) {
    text = `${recentTools}\n\n${text}`;
  } else if (!text) {
    text = recentTools || (isThinking ? '> ⏳ Antigravity 正在思考分析...' : '');
  }

  if (deniedActions && deniedActions.length > 0 && finalResponse) {
    text += `\n\n> ⚠️ 部分工具权限被拒绝：${deniedActions.join('、')}。若当前为只读分析模式属正常保护；如需自动修改代码，请切换为 Worktree 隔离修复模式并保持执行模式为 accept-edits 或 auto。`;
  }

  return { sessionId, assistantText: text, errorText, deniedActions, isStream: true, steps };
}

export function parseCodeBuddyStreamOutput(stdout: string): {
  sessionId?: string;
  assistantText: string;
  errorText?: string;
  steps?: TaskWorkStep[];
} {
  let sessionId: string | undefined;
  let deltaBuf = '';
  let lastMessageText = '';
  let toolTrace = '';
  let resultText = '';
  let errorText: string | undefined;
  let sawNdjson = false;
  const steps: TaskWorkStep[] = [];
  const seenStepIds = new Set<string>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);
      sawNdjson = true;
      if (obj.session_id && !sessionId) sessionId = String(obj.session_id);
      if (obj.sessionId && !sessionId) sessionId = String(obj.sessionId);

      if (obj.type === 'stream_event' && obj.event?.delta?.type === 'text_delta' && obj.event.delta.text) {
        deltaBuf += String(obj.event.delta.text);
      } else if (obj.type === 'content_block_delta' && obj.delta?.text) {
        deltaBuf += String(obj.delta.text);
      } else if (obj.type === 'assistant' && obj.message?.content) {
        const content = obj.message.content;
        if (typeof content === 'string') {
          lastMessageText = content;
        } else if (Array.isArray(content)) {
          const texts = content
            .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
            .map((b: any) => b.text);
          if (texts.length > 0) lastMessageText = texts.join('\n');
          const toolUses = content.filter((b: any) => b?.type === 'tool_use' && b?.name);
          if (toolUses.length > 0) {
            toolTrace = toolUses.map((t: any) => `> ⏳ 正在调用 \`${String(t.name)}\`...`).join('\n');
            for (const s of steps) {
              if (s.status === 'running') s.status = 'done';
            }
            for (const t of toolUses) {
              const id = String(t.id || `cb-${steps.length + 1}`);
              if (seenStepIds.has(id)) continue;
              seenStepIds.add(id);
              const input = t.input || {};
              const detailRaw =
                input.file_path || input.path || input.command || input.pattern || input.query || '';
              steps.push({
                id,
                kind: classifyToolKind(String(t.name)),
                title: String(t.name),
                detail: detailRaw ? clipStepText(detailRaw, 120) : undefined,
                status: 'running',
              });
            }
          }
        }
      } else if (obj.type === 'result') {
        for (const s of steps) {
          if (s.status === 'running') s.status = obj.is_error ? 'error' : 'done';
        }
        if (obj.is_error && obj.result) errorText = String(obj.result);
        else if (obj.is_error && Array.isArray(obj.errors) && obj.errors.length > 0) {
          errorText = String(obj.errors[0]);
        } else if (typeof obj.result === 'string') resultText = obj.result;
      }
    } catch {
      // ignore partial line
    }
  }

  if (!sawNdjson) {
    return parseGenericJsonOutput(stdout);
  }
  return {
    sessionId,
    assistantText: (resultText || lastMessageText || deltaBuf || toolTrace).trim(),
    errorText,
    steps: steps.slice(-40),
  };
}

export function parseCodeBuddyResult(
  res: CommandResult,
  bin?: string,
): { sessionId?: string; assistantText: string; steps?: TaskWorkStep[] } {
  const combinedErr = `${res.stderr}\n${res.stdout}`;
  if (/Authentication required/i.test(combinedErr)) {
    const pkg = bin ? findCodeBuddyPackageJson(bin) : null;
    const hint = bin ? `（当前调用：${bin}${pkg ? ` v${pkg.version}` : ''}）` : '';
    throw new Error(
      `CodeBuddy CLI 尚未登录${hint}，请在终端运行 codebuddy 并执行 /login 登录后重试`,
    );
  }
  if (res.code !== 0 || (!res.stdout.trim() && res.stderr.trim())) {
    const cleanErr = res.stderr
      .split(/\r?\n/)
      .filter((l) => !/BaseMarketplace|_validateActiveBindingCount|_getActiveBindings|Container\.|at\s+/.test(l))
      .join('\n')
      .trim();
    throw new Error(cleanErr || res.stdout.slice(-400) || `codebuddy 执行失败（退出码 ${res.code}）`);
  }
  const parsed = parseCodeBuddyStreamOutput(res.stdout);
  if (parsed.errorText) {
    if (/Authentication required/i.test(parsed.errorText)) {
      const pkg = bin ? findCodeBuddyPackageJson(bin) : null;
      const hint = bin ? `（当前调用：${bin}${pkg ? ` v${pkg.version}` : ''}）` : '';
      throw new Error(
        `CodeBuddy CLI 尚未登录${hint}，请在终端运行 codebuddy 并执行 /login 登录后重试`,
      );
    }
    throw new Error(parsed.errorText);
  }
  return {
    sessionId: parsed.sessionId,
    assistantText: parsed.assistantText,
    steps: parsed.steps?.map((s) => (s.status === 'running' ? { ...s, status: 'done' } : s)),
  };
}

export function parseClaudeStreamOutput(stdout: string): {
  sessionId?: string;
  assistantText: string;
  errorText?: string;
  steps?: TaskWorkStep[];
} {
  let sessionId: string | undefined;
  let deltaBuf = '';
  let lastMessageText = '';
  const toolNotes: string[] = [];
  const steps: TaskWorkStep[] = [];
  const seenStepIds = new Set<string>();
  let resultText = '';
  let errorText: string | undefined;
  let sawNdjson = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);
      sawNdjson = true;
      if (obj.session_id && !sessionId) sessionId = String(obj.session_id);
      if (obj.sessionId && !sessionId) sessionId = String(obj.sessionId);

      if (obj.type === 'stream_event' && obj.event?.delta?.type === 'text_delta' && obj.event.delta.text) {
        deltaBuf += String(obj.event.delta.text);
      } else if (obj.type === 'content_block_delta' && obj.delta?.text) {
        deltaBuf += String(obj.delta.text);
      } else if (obj.type === 'assistant' && obj.message?.content) {
        const content = obj.message.content;
        if (typeof content === 'string') {
          if (content.trim()) lastMessageText = content;
        } else if (Array.isArray(content)) {
          const texts = content
            .filter((b: any) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim())
            .map((b: any) => b.text);
          if (texts.length > 0) {
            lastMessageText = texts.join('\n');
            deltaBuf = '';
          }
          const toolUses = content.filter((b: any) => b?.type === 'tool_use' && b?.name);
          if (toolUses.length > 0) {
            for (const s of steps) {
              if (s.status === 'running') s.status = 'done';
            }
          }
          for (const t of toolUses) {
            const input = t.input || {};
            const hintRaw = input.file_path || input.path || input.command || input.pattern || input.query || '';
            const hint = hintRaw ? ` (${String(hintRaw).slice(0, 60)})` : '';
            toolNotes.push(`> ⏳ 正在调用 \`${String(t.name)}\`${hint}...`);
            const id = String(t.id || `claude-${steps.length + 1}`);
            if (!seenStepIds.has(id)) {
              seenStepIds.add(id);
              steps.push({
                id,
                kind: classifyToolKind(String(t.name)),
                title: String(t.name),
                detail: hintRaw ? clipStepText(hintRaw, 120) : undefined,
                status: 'running',
              });
            }
          }
        }
      } else if (obj.type === 'result') {
        for (const s of steps) {
          if (s.status === 'running') s.status = obj.is_error ? 'error' : 'done';
        }
        if (obj.is_error) {
          if (typeof obj.result === 'string' && obj.result.trim()) errorText = obj.result.trim();
          else if (Array.isArray(obj.errors) && obj.errors.length > 0) errorText = String(obj.errors[0]);
          else errorText = 'Claude Code 执行返回错误';
        } else if (typeof obj.result === 'string' && obj.result.trim()) {
          resultText = obj.result.trim();
        }
      }
    } catch {
      // ignore partial JSON line
    }
  }

  if (!sawNdjson) {
    return parseGenericJsonOutput(stdout);
  }

  const liveText = (resultText || deltaBuf || lastMessageText).trim();
  const recentTools = toolNotes.slice(-4).join('\n');
  let assistantText = liveText;
  if (!resultText && liveText && recentTools) {
    assistantText = `${recentTools}\n\n${liveText}`;
  } else if (!assistantText) {
    assistantText = recentTools;
  }

  return {
    sessionId,
    assistantText,
    errorText,
    steps: steps.slice(-40),
  };
}

export function parseCodexJsonl(stdout: string): {
  sessionId?: string;
  assistantText: string;
  errorText?: string;
  steps?: TaskWorkStep[];
} {
  let sessionId: string | undefined;
  const agentMessages: string[] = [];
  const fallbackParts: string[] = [];
  let errorText: string | undefined;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);
      if (!sessionId && (obj.thread_id || obj.session_id)) {
        sessionId = String(obj.thread_id || obj.session_id);
      }
      if (obj.type === 'turn.failed' && obj.error?.message) {
        errorText = String(obj.error.message);
      } else if (obj.type === 'error' && obj.message) {
        errorText = String(obj.message);
      } else if (obj.type === 'item.completed' && obj.item) {
        const text = obj.item.text || obj.item.message || '';
        if (typeof text === 'string' && text.trim()) {
          if (obj.item.type === 'agent_message') {
            agentMessages.push(text.trim());
          } else if (obj.item.type !== 'reasoning' && obj.item.type !== 'error') {
            fallbackParts.push(text.trim());
          }
        }
      } else if (obj.type === 'message' && obj.role === 'assistant' && typeof obj.content === 'string') {
        agentMessages.push(obj.content.trim());
      } else if (typeof obj.output_text === 'string' && obj.output_text.trim()) {
        agentMessages.push(obj.output_text.trim());
      }
    } catch {
      // 非 JSON 行跳过
    }
  }
  const combined = agentMessages.length > 0 ? agentMessages.join('\n\n') : fallbackParts.join('\n\n');
  const streamData = extractCodexStreamData(stdout);
  return {
    sessionId,
    assistantText: combined || stdout.slice(-1500),
    errorText,
    steps: streamData.steps.map((s) => (s.status === 'running' ? { ...s, status: 'done' } : s)),
  };
}

export function tryParseJsonFragment(stdout: string): Record<string, any> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const s = line.trim();
      if (s.startsWith('{') && s.endsWith('}')) {
        try {
          return JSON.parse(s);
        } catch {
          // continue
        }
      }
    }
    return null;
  }
}

export function parseGenericJsonOutput(stdout: string): {
  sessionId?: string;
  assistantText: string;
  errorText?: string;
} {
  const obj = tryParseJsonFragment(stdout);
  if (!obj) {
    return { assistantText: stdout.slice(-1500) };
  }
  const sessionId =
    obj.conversation_id || obj.conversationId || obj.session_id || obj.sessionId || obj.threadId || obj.id;
  const errorText =
    String(obj.status || '').toUpperCase() === 'ERROR' && obj.error
      ? String(obj.error)
      : undefined;
  const text =
    obj.result ||
    obj.response ||
    obj.text ||
    obj.output ||
    obj.message ||
    (Array.isArray(obj.messages) ? obj.messages.map((m: any) => m.text || m.content).join('\n') : '');
  return {
    sessionId: sessionId ? String(sessionId) : undefined,
    assistantText: typeof text === 'string' && text.trim() ? text.trim() : stdout.slice(-1500),
    errorText,
  };
}

