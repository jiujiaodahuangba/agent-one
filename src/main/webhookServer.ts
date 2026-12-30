import crypto from 'node:crypto';
import http from 'node:http';
import type { IssueItem, IssueSourceConfig } from '../shared/types';

const MAX_WEBHOOK_BYTES = 2 * 1024 * 1024;

function isSecretMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export interface WebhookCallbacks {
  getSources: () => IssueSourceConfig[];
  onIssueReceived: (issue: IssueItem) => void;
  onLog: (level: 'info' | 'warn' | 'error' | 'success', msg: string) => void;
}

export class WebhookServer {
  private server: http.Server | null = null;
  private port = 0;

  isListening(): boolean {
    return this.server !== null && this.server.listening;
  }

  getUrl(): string | null {
    if (!this.isListening()) return null;
    return `http://127.0.0.1:${this.port}/webhook`;
  }

  start(port: number, cb: WebhookCallbacks): Promise<void> {
    return new Promise((resolve) => {
      this.stop();
      const targetPort = Math.max(1024, Math.min(65535, Number(port) || 19886));
      const srv = http.createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, service: 'Agent One Webhook Receiver' }));
          return;
        }
        if (req.method !== 'POST' || !req.url?.startsWith('/webhook')) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Use POST /webhook or POST /webhook/<sourceId>' }));
          return;
        }

        const chunks: Buffer[] = [];
        let bodyBytes = 0;
        let payloadTooLarge = false;
        req.on('data', (chunk: Buffer | string) => {
          if (payloadTooLarge) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bodyBytes += buf.length;
          if (bodyBytes > MAX_WEBHOOK_BYTES) {
            payloadTooLarge = true;
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Webhook payload exceeds 2MB limit' }));
            req.destroy();
            return;
          }
          chunks.push(buf);
        });

        req.on('end', () => {
          if (payloadTooLarge) return;
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            const segs = (req.url || '').split('?')[0].split('/').filter(Boolean);
            const targetSourceId = segs[1];
            const sources = cb.getSources().filter((s) => s.enabled && s.kind === 'webhook');
            if (sources.length === 0) {
              res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'No enabled webhook sources' }));
              return;
            }
            const matchedSource = targetSourceId
              ? sources.find((s) => s.id === targetSourceId)
              : sources[0];
            if (!matchedSource) {
              res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: `Unknown webhook source: ${targetSourceId}` }));
              return;
            }

            if (matchedSource.webhookSecret?.trim()) {
              const incoming = String(req.headers['x-webhook-secret'] || '');
              if (!isSecretMatch(matchedSource.webhookSecret.trim(), incoming)) {
                res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: false, error: 'Invalid X-Webhook-Secret' }));
                return;
              }
            }

            const nested = payload.issue || payload.object_attributes || payload.bug || payload;
            const extId = String(nested.id || nested.number || nested.key || nested.iid || Date.now());
            const item: IssueItem = {
              key: `${matchedSource.id}:${extId}`,
              externalId: extId,
              sourceId: matchedSource.id,
              sourceName: matchedSource.name,
              sourceKind: 'webhook',
              projectName: String(payload.project?.name || payload.repository?.full_name || matchedSource.name),
              title: String(nested.title || nested.summary || payload.title || `Webhook #${extId}`),
              status: String(nested.status?.name || nested.status || nested.state || 'open'),
              priority: String(nested.priority?.name || nested.priority || nested.severity || 'Normal'),
              assignee: String(
                nested.assignee?.name || nested.assignee?.login || nested.assignee || payload.assignee || '-',
              ),
              openedDate: String(nested.created_at || nested.createdAt || new Date().toISOString()),
              webUrl: String(nested.web_url || nested.html_url || nested.url || payload.url || ''),
              description: String(nested.description || nested.body || nested.steps || payload.message || ''),
            };

            cb.onIssueReceived(item);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, key: item.key }));
          } catch (err) {
            cb.onLog('error', `Webhook parse failed: ${(err as Error).message}`);
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: (err as Error).message }));
          }
        });
      });

      srv.on('error', (err) => {
        cb.onLog('error', `Webhook listen on ${targetPort} failed: ${err.message}`);
        this.server = null;
        resolve();
      });

      srv.listen(targetPort, '127.0.0.1', () => {
        this.server = srv;
        this.port = targetPort;
        cb.onLog('success', `Webhook 监听已就绪: http://127.0.0.1:${targetPort}/webhook`);
        resolve();
      });
    });
  }

  stop(): void {
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // ignore
      }
      this.server = null;
    }
  }
}
