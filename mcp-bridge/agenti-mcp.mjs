#!/usr/bin/env node
/**
 * Agenti Zero-Dependency stdio MCP Bridge
 *
 * Bridges standard MCP JSON-RPC 2.0 messages over stdio (supporting both newline-delimited JSON
 * and Content-Length framed messages) to the running Agenti desktop app's loopback MCP server.
 * Strictly bound to the Agenti process lifecycle via mcp-runtime.json + PID liveness check.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function getRuntimeMetadataPath() {
  const override = (process.env.AGENTI_MCP_RUNTIME_FILE || '').trim();
  if (override) return override;
  let baseDir;
  if (process.platform === 'win32') {
    baseDir = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  } else if (process.platform === 'darwin') {
    baseDir = path.join(os.homedir(), 'Library', 'Application Support');
  } else {
    baseDir = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  }
  const primary = path.join(baseDir, 'Agent One', 'mcp-runtime.json');
  if (fs.existsSync(primary)) return primary;
  const legacy = path.join(baseDir, 'Agenti', 'mcp-runtime.json');
  if (fs.existsSync(legacy)) return legacy;
  return primary;
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function loadActiveRuntime() {
  const filePath = getRuntimeMetadataPath();
  if (!fs.existsSync(filePath)) {
    return {
      ok: false,
      error: `Agent One 未运行（未找到 ${filePath}）。请先启动 Agent One 桌面应用后再调用 MCP 工具。`,
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed.url !== 'string' || typeof parsed.token !== 'string') {
      return { ok: false, error: 'Agent One mcp-runtime.json 格式无效，请重启 Agent One。' };
    }
    if (!isPidAlive(parsed.pid)) {
      return {
        ok: false,
        error: `Agent One 进程已退出（过期 PID ${parsed.pid}）。请启动 Agent One 桌面应用后再调用 MCP 工具。`,
      };
    }
    return { ok: true, runtime: parsed };
  } catch (err) {
    return { ok: false, error: `读取 Agent One 运行时元数据失败: ${err.message}` };
  }
}

let outputMode = 'ndjson'; // auto-switches to 'content-length' if client uses Content-Length framing

function writeMessage(obj) {
  const json = JSON.stringify(obj);
  if (outputMode === 'content-length') {
    const bytes = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
  const loaded = loadActiveRuntime();
  if (!loaded.ok) {
    if (hasId) {
      writeMessage({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32001, message: loaded.error },
      });
    }
    return;
  }

  const { url, token } = loaded.runtime;
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
  if (process.env.AGENTI_TASK_ID) headers['X-Agenti-Task-Id'] = process.env.AGENTI_TASK_ID;
  if (process.env.AGENTI_ISSUE_KEY) headers['X-Agenti-Issue-Key'] = process.env.AGENTI_ISSUE_KEY;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(msg),
    });
    if (res.status === 204 || !hasId) {
      return;
    }
    const text = await res.text();
    if (!text.trim()) return;
    const parsed = JSON.parse(text);
    writeMessage(parsed);
  } catch (err) {
    if (hasId) {
      writeMessage({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32002,
          message: `连接 Agent One 本地 MCP Server 失败（请确认 Agent One 正在运行）: ${err.message}`,
        },
      });
    }
  }
}

let rawBuffer = Buffer.alloc(0);
let chain = Promise.resolve();

function scheduleMessage(msg) {
  chain = chain.then(() => handleJsonRpcMessage(msg)).catch(() => undefined);
}

function drainBuffer() {
  while (rawBuffer.length > 0) {
    // Strip leading whitespace/newlines
    let startIdx = 0;
    while (
      startIdx < rawBuffer.length &&
      (rawBuffer[startIdx] === 0x20 ||
        rawBuffer[startIdx] === 0x09 ||
        rawBuffer[startIdx] === 0x0d ||
        rawBuffer[startIdx] === 0x0a)
    ) {
      startIdx += 1;
    }
    if (startIdx > 0) {
      rawBuffer = rawBuffer.subarray(startIdx);
    }
    if (rawBuffer.length === 0) return;

    // Detect Content-Length framed MCP messages
    const prefix = rawBuffer.subarray(0, Math.min(rawBuffer.length, 32)).toString('ascii');
    if (/^Content-Length:/i.test(prefix)) {
      outputMode = 'content-length';
      const sepCrlf = rawBuffer.indexOf('\r\n\r\n');
      const sepLf = rawBuffer.indexOf('\n\n');
      const sepIdx = sepCrlf >= 0 ? sepCrlf : sepLf;
      const sepLen = sepCrlf >= 0 ? 4 : 2;
      if (sepIdx < 0) return; // Wait for full headers

      const headerStr = rawBuffer.subarray(0, sepIdx).toString('ascii');
      const m = headerStr.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        rawBuffer = rawBuffer.subarray(sepIdx + sepLen);
        continue;
      }
      const contentLen = Number.parseInt(m[1], 10);
      const bodyStart = sepIdx + sepLen;
      if (rawBuffer.length < bodyStart + contentLen) return; // Wait for full body

      const bodyText = rawBuffer.subarray(bodyStart, bodyStart + contentLen).toString('utf8');
      rawBuffer = rawBuffer.subarray(bodyStart + contentLen);
      try {
        scheduleMessage(JSON.parse(bodyText));
      } catch {
        // ignore malformed JSON
      }
      continue;
    }

    // Standard MCP newline-delimited JSON-RPC
    const nlIdx = rawBuffer.indexOf(0x0a);
    if (nlIdx < 0) return; // Wait for newline
    const line = rawBuffer.subarray(0, nlIdx).toString('utf8').trim();
    rawBuffer = rawBuffer.subarray(nlIdx + 1);
    if (!line) continue;
    try {
      scheduleMessage(JSON.parse(line));
    } catch {
      // ignore non-JSON noise
    }
  }
}

process.stdin.on('data', (chunk) => {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
  rawBuffer = Buffer.concat([rawBuffer, buf]);
  drainBuffer();
});

process.stdin.on('end', () => {
  chain.finally(() => process.exit(0));
});
