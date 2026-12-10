// Local OpenAI-compatible mock vLLM server (SPEC §H, §L.3, SEAMS.md).
// Serves POST /v1/chat/completions returning Qwen3-VL style JSON:
//   {"targets":[{"label":"...","bbox_2d":[x1,y1,x2,y2]}],"answer":"..."} in xyxy-norm1000.

import http from 'node:http';
import type { AddressInfo } from 'node:net';

export type RawBoxTuple = [number, number, number, number];

export interface MockVllmRequestRecord {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

export interface MockVllmServerOptions {
  port?: number;
  host?: string;
  /** Target label -> [x1, y1, x2, y2] in xyxy-norm1000 (or custom convention for tests). */
  targets?: Record<string, RawBoxTuple>;
  /** Fallback box if no target key matches the prompt. */
  defaultBox?: RawBoxTuple;
  /** Optional artificial response delay in milliseconds. */
  delayMs?: number;
  /** Optional custom handler returning raw content or HTTP status for error-path tests. */
  customHandler?: (body: unknown) => { status?: number; content?: string; rawBody?: string } | undefined;
}

export interface MockVllmServerHandle {
  baseUrl: string;
  port: number;
  requests: MockVllmRequestRecord[];
  stop(): Promise<void>;
}

const DEFAULT_TARGETS: Record<string, RawBoxTuple> = {
  gradient: [320, 260, 680, 520],
  calculer: [120, 200, 280, 270],
  softmax: [120, 340, 740, 430],
};

function extractUserText(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const messages = (body as Record<string, unknown>)['messages'];
  if (!Array.isArray(messages)) return '';
  const parts: string[] = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const msg = m as Record<string, unknown>;
    if (msg['role'] !== 'user') continue;
    const content = msg['content'];
    if (typeof content === 'string') {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === 'object' && (block as Record<string, unknown>)['type'] === 'text') {
          const text = (block as Record<string, unknown>)['text'];
          if (typeof text === 'string') parts.push(text);
        }
      }
    }
  }
  return parts.join('\n');
}

function resolveTarget(
  userText: string,
  targets: Record<string, RawBoxTuple>,
  defaultBox?: RawBoxTuple,
): Array<{ label: string; bbox_2d: RawBoxTuple }> {
  const lower = userText.toLowerCase();
  for (const [label, box] of Object.entries(targets)) {
    if (lower.includes(label.toLowerCase())) {
      return [{ label, bbox_2d: box }];
    }
  }
  if (defaultBox) {
    return [{ label: 'target', bbox_2d: defaultBox }];
  }
  const first = Object.entries(targets)[0];
  return first ? [{ label: first[0], bbox_2d: first[1] }] : [];
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function start(opts: MockVllmServerOptions = {}): Promise<MockVllmServerHandle> {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 0;
  const targets = opts.targets ?? DEFAULT_TARGETS;
  const requests: MockVllmRequestRecord[] = [];

  const server = http.createServer((req, res) => {
    void (async () => {
      const urlPath = req.url ?? '/';
      const method = req.method ?? 'GET';

      if (method === 'GET' && (urlPath === '/health' || urlPath === '/v1/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', data: [{ id: 'Qwen/Qwen3-VL-8B-Instruct' }] }));
        return;
      }

      if (method === 'POST' && urlPath === '/v1/chat/completions') {
        const raw = await readRequestBody(req);
        let parsed: unknown = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid JSON body' } }));
          return;
        }

        requests.push({ method, path: urlPath, headers: req.headers, body: parsed });

        if (opts.delayMs && opts.delayMs > 0) {
          await new Promise((r) => setTimeout(r, opts.delayMs));
        }

        if (opts.customHandler) {
          const custom = opts.customHandler(parsed);
          if (custom) {
            const status = custom.status ?? 200;
            res.writeHead(status, { 'Content-Type': 'application/json' });
            if (custom.rawBody !== undefined) {
              res.end(custom.rawBody);
            } else {
              res.end(
                JSON.stringify({
                  id: 'chatcmpl-mock-vllm',
                  object: 'chat.completion',
                  created: Math.floor(Date.now() / 1000),
                  model: (parsed as Record<string, unknown> | null)?.['model'] ?? 'Qwen/Qwen3-VL-8B-Instruct',
                  choices: [
                    {
                      index: 0,
                      message: { role: 'assistant', content: custom.content ?? '' },
                      finish_reason: 'stop',
                    },
                  ],
                }),
              );
            }
            return;
          }
        }

        const userText = extractUserText(parsed);
        const found = resolveTarget(userText, targets, opts.defaultBox);
        const payload = {
          targets: found,
          answer: found.length > 0 ? `Located ${found[0]!.label}` : 'Target not found',
        };

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-mock-vllm',
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: (parsed as Record<string, unknown> | null)?.['model'] ?? 'Qwen/Qwen3-VL-8B-Instruct',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: JSON.stringify(payload),
                },
                finish_reason: 'stop',
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Not found: ${method} ${urlPath}` } }));
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const actualPort = addr.port;
  const baseUrl = `http://${host}:${actualPort}/v1`;

  return {
    baseUrl,
    port: actualPort,
    requests,
    stop: () => stopHandle(server),
  };
}

function stopHandle(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

export async function stop(handle: MockVllmServerHandle): Promise<void> {
  await handle.stop();
}
