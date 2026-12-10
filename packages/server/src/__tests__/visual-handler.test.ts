import { describe, expect, it, vi } from 'vitest';
import { createVisualExplainerHandler } from '../handlers.js';
import type { LeClickyRuntime } from '../runtime.js';
import type { ModelRunRequest, ModelRunResult } from '../types.js';

function makeMockRuntime(runImpl: (req: ModelRunRequest) => Promise<ModelRunResult>): LeClickyRuntime {
  return {
    models: {
      run: vi.fn(runImpl),
    },
  } as unknown as LeClickyRuntime;
}

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    requestId: 'req-123',
    generation: 1,
    brief: {
      title: 'Backpropagation',
      firstFact: 'The output error supplies the gradient for the last layer.',
      goal: 'Show forward activations and backward gradients through three layers.',
      prefer: 'flow',
    },
    ...overrides,
  };
}

const VALID_FLOW_ARTIFACT = {
  kind: 'flow',
  spec: {
    title: 'Backpropagation',
    nodes: [
      { id: 'input', label: 'Input x', accent: 'blue' },
      { id: 'hidden', label: 'Hidden h', accent: 'teal' },
      { id: 'loss', label: 'Loss L', accent: 'ember' },
    ],
    edges: [
      { from: 'input', to: 'hidden', animated: true },
      { from: 'hidden', to: 'loss', animated: true },
    ],
    steps: [
      { highlightNodes: ['loss'], caption: 'Compute loss gradient first.' },
      { highlightNodes: ['hidden', 'input'], caption: 'Propagate gradients backward.' },
    ],
  },
};

function jsonReq(body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://127.0.0.1/api/leclicky/visual', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('createVisualExplainerHandler', () => {
  it('returns 200 VisualResponse with Cache-Control: no-store and enforces fixed provider options', async () => {
    let capturedReq: ModelRunRequest | undefined;
    const runtime = makeMockRuntime(async (req) => {
      capturedReq = req;
      return {
        provider: 'antigravity',
        model: 'gemini-4-neon-high',
        text: JSON.stringify(VALID_FLOW_ARTIFACT),
        durationMs: 120,
      };
    });

    const handler = createVisualExplainerHandler(runtime, { provider: 'antigravity' });
    const res = await handler(jsonReq(validBody()));

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const data = await res.json();
    expect(data).toEqual({
      version: 1,
      requestId: 'req-123',
      generation: 1,
      artifact: VALID_FLOW_ARTIFACT,
    });
    expect(capturedReq?.provider).toBe('antigravity');
    expect(capturedReq?.depth).toBe('fast');
    expect(capturedReq?.sandboxed).toBe(true);
    expect(capturedReq?.webSearch).toBe(false);
    expect(capturedReq?.resumeConversationId).toBeUndefined();
  });

  it('runs authorize before body parsing and preserves host status', async () => {
    const runtime = makeMockRuntime(async () => {
      throw new Error('should not run');
    });
    const handler = createVisualExplainerHandler(runtime, {
      provider: 'antigravity',
      authorize: async () => ({ allowed: false, status: 403, error: 'owner only' }),
    });

    const res = await handler(
      new Request('http://127.0.0.1/api/leclicky/visual', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'not json at all',
      }),
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('returns 415 for non-JSON content types', async () => {
    const runtime = makeMockRuntime(async () => {
      throw new Error('should not run');
    });
    const handler = createVisualExplainerHandler(runtime, { provider: 'antigravity' });
    const res = await handler(
      new Request('http://127.0.0.1/api/leclicky/visual', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify(validBody()),
      }),
    );
    expect(res.status).toBe(415);
  });

  it('enforces 8 KiB streamed body limit even when Content-Length is omitted', async () => {
    const runtime = makeMockRuntime(async () => {
      throw new Error('should not run');
    });
    const handler = createVisualExplainerHandler(runtime, { provider: 'antigravity' });

    const bigChunk = new Uint8Array(4500).fill(97); // 'a'
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bigChunk);
        controller.enqueue(bigChunk); // 9000 bytes > 8192
        controller.close();
      },
    });
    const req = new Request('http://127.0.0.1/api/leclicky/visual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit);

    const res = await handler(req);
    expect(res.status).toBe(413);
    const data = await res.json();
    expect(data.error.code).toBe('payload_too_large');
  });

  it('rejects unknown keys and invalid brief fields with 400', async () => {
    const runtime = makeMockRuntime(async () => {
      throw new Error('should not run');
    });
    const handler = createVisualExplainerHandler(runtime, { provider: 'antigravity' });

    const res1 = await handler(jsonReq({ ...validBody(), provider: 'openai' }));
    expect(res1.status).toBe(400);

    const res2 = await handler(
      jsonReq(
        validBody({
          brief: {
            title: 'x'.repeat(101),
            firstFact: 'Fact',
            goal: 'Goal',
            prefer: 'auto',
          },
        }),
      ),
    );
    expect(res2.status).toBe(400);
  });

  it('rejects wrong artifact kind when prefer is explicit with 502', async () => {
    const runtime = makeMockRuntime(async () => ({
      provider: 'antigravity',
      model: 'gemini-4-neon-high',
      text: JSON.stringify({
        kind: '3d',
        spec: {
          title: 'Cube',
          objects: [{ id: 'box1', kind: 'box', pos: [0, 0, 0] }],
        },
      }),
      durationMs: 40,
    }));

    const handler = createVisualExplainerHandler(runtime, { provider: 'antigravity' });
    const res = await handler(jsonReq(validBody())); // prefer: 'flow'
    expect(res.status).toBe(502);
    const data = await res.json();
    expect(data.error.code).toBe('invalid_output');
  });

  it('returns 504 on deadline timeout and aborts provider signal', async () => {
    let signalAborted = false;
    const runtime = makeMockRuntime(async (req) => {
      return new Promise((_resolve, reject) => {
        req.signal?.addEventListener('abort', () => {
          signalAborted = true;
          reject(new Error('aborted'));
        });
      });
    });

    const handler = createVisualExplainerHandler(runtime, { provider: 'antigravity', timeoutMs: 40 });
    const res = await handler(jsonReq(validBody()));
    expect(res.status).toBe(504);
    expect(signalAborted).toBe(true);
    const data = await res.json();
    expect(data.error.code).toBe('timeout');
  });

  it('returns 429 busy when maxConcurrent is exceeded', async () => {
    let releaseFirst!: () => void;
    const runtime = makeMockRuntime(
      async () =>
        new Promise<ModelRunResult>((resolve) => {
          releaseFirst = () =>
            resolve({
              provider: 'antigravity',
              model: 'gemini-4-neon-high',
              text: JSON.stringify(VALID_FLOW_ARTIFACT),
              durationMs: 10,
            });
        }),
    );

    const handler = createVisualExplainerHandler(runtime, { provider: 'antigravity', maxConcurrent: 1 });
    const firstPromise = handler(jsonReq(validBody()));
    // Yield a microtask so first request enters in-flight state
    await new Promise((r) => setTimeout(r, 10));

    const secondRes = await handler(jsonReq(validBody({ requestId: 'req-2', generation: 2 })));
    expect(secondRes.status).toBe(429);
    const secondData = await secondRes.json();
    expect(secondData.error.code).toBe('busy');

    releaseFirst();
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(200);
  });

  it('accepts fenced ```json block and validates sandbox specs strictly', async () => {
    const sandboxArtifact = {
      kind: 'sandbox',
      spec: {
        title: 'Gradient Step',
        description: 'Adjust learning rate to see the step move.',
        controls: [
          { kind: 'range', id: 'lr', label: 'Learning rate', min: 0, max: 1, step: 0.1, initial: 0.3 },
          { kind: 'toggle', id: 'damp', label: 'Damping', initial: false },
        ],
        marks: [
          { kind: 'point', id: 'pt1', x: { control: 'lr', scale: 0.8, offset: 0.1 }, y: 0.5, label: 'Step' },
          { kind: 'bar', id: 'b1', x: 0.1, y: 0.7, w: { control: 'lr', scale: 0.6, offset: 0.1 }, h: 0.1 },
        ],
        steps: [{ caption: 'Move lr slider', highlightIds: ['lr', 'pt1'] }],
      },
    };
    const runtime = makeMockRuntime(async () => ({
      provider: 'antigravity',
      model: 'gemini-4-neon-high',
      text: '```json\n' + JSON.stringify(sandboxArtifact) + '\n```',
      durationMs: 90,
    }));

    const handler = createVisualExplainerHandler(runtime, { provider: 'antigravity' });
    const res = await handler(
      jsonReq(
        validBody({
          brief: {
            title: 'Gradient Step',
            firstFact: 'Larger learning rates take bigger steps along the negative gradient.',
            goal: 'Interactive learning-rate slider.',
            prefer: 'sandbox',
          },
        }),
      ),
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.artifact.kind).toBe('sandbox');
  });
});
