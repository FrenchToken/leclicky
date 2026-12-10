import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type { VisualArtifact, VisualBrief, VisualRequest } from '@leclicky/core/visual';
import { WebWhiteboard } from '../src/whiteboard.js';
import { VisualDirector, type VisualInvalidationReason } from '../src/visual-director.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SAMPLE_BRIEF: VisualBrief = {
  title: 'Backpropagation',
  firstFact: 'The output error supplies the gradient for the last layer.',
  goal: 'Explain forward activations and backward gradients across 3 layers.',
  prefer: 'flow',
};

const SAMPLE_FLOW: VisualArtifact = {
  kind: 'flow',
  spec: {
    title: 'Backpropagation Flow',
    nodes: [
      { id: 'x', label: 'Input' },
      { id: 'h', label: 'Hidden' },
      { id: 'loss', label: 'Loss' },
    ],
    edges: [
      { from: 'x', to: 'h', animated: true },
      { from: 'h', to: 'loss', animated: true },
    ],
    steps: [
      { highlightNodes: ['loss'], caption: 'Loss gradient first.' },
      { highlightNodes: ['h', 'x'], caption: 'Backward pass.' },
    ],
  },
};

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

describe('VisualDirector (Two-Speed Async Synthesis & Cancellation)', () => {
  let dom: JSDOM;
  let prevDoc: typeof globalThis.document;
  let prevWin: typeof globalThis.window;
  let prevEl: typeof globalThis.HTMLElement;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:47831/' });
    prevDoc = globalThis.document;
    prevWin = globalThis.window;
    prevEl = globalThis.HTMLElement;
    (globalThis as unknown as { document: Document }).document = dom.window.document;
    (globalThis as unknown as { window: Window }).window = dom.window as unknown as Window;
    (globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.window.HTMLElement;
    dom.window.HTMLElement.prototype.scrollIntoView = () => {};
    dom.window.HTMLCanvasElement.prototype.getContext = () => null;
  });

  afterEach(() => {
    (globalThis as unknown as { document: Document }).document = prevDoc;
    (globalThis as unknown as { window: Window }).window = prevWin;
    (globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = prevEl;
  });

  it('synchronously renders useful first-fact card and returns immediate pending ACK before fetch resolves', async () => {
    const reqDeferred = deferred<Response>();
    const fetchMock = vi.fn(() => reqDeferred.promise);
    const published: Array<{ key: string; text: string }> = [];

    const wb = new WebWhiteboard();
    const director = new VisualDirector({
      whiteboard: wb,
      visualEndpoint: '/api/leclicky/visual',
      sessionHeaders: { 'x-master-board-action': 'local' },
      fetchImpl: fetchMock as unknown as typeof fetch,
      getSessionState: () => ({ sessionSeq: 1, turnToken: 1, connected: true }),
      publishSilentVisualContext: (key, text) => {
        published.push({ key, text });
        return true;
      },
      coalesceMs: 0,
    });

    const ack = director.requestVisual(SAMPLE_BRIEF);
    expect(ack).toEqual({
      ok: true,
      status: 'pending',
      blockId: 'wb_1',
      generation: 1,
    });

    // Synchronously visible in DOM without awaiting fetch
    expect(wb.isOpen()).toBe(true);
    expect(dom.window.document.querySelector('.oc-wb-panel')?.classList.contains('is-instant')).toBe(true);
    expect(dom.window.document.querySelector('.oc-wb-first-fact')?.textContent).toBe(SAMPLE_BRIEF.firstFact);
    expect(dom.window.document.querySelector('[data-wb-block="wb_1"]')?.getAttribute('data-wb-status')).toBe('pending');

    // Resolve fetch and verify in-place replacement keeping wb_1 + silent context publish
    const sentReq = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as VisualRequest;
    expect(sentReq.version).toBe(1);
    expect(sentReq.generation).toBe(1);
    expect((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].cache).toBe('no-store');
    expect((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].credentials).toBe('same-origin');

    reqDeferred.resolve(
      makeJsonResponse({
        version: 1,
        requestId: sentReq.requestId,
        generation: sentReq.generation,
        artifact: SAMPLE_FLOW,
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(wb.getBlocks().map((b) => `${b.id}:${b.kind}`)).toEqual(['wb_1:animated-flow']);
    expect(dom.window.document.querySelector('[data-wb-block="wb_1"]')?.getAttribute('data-wb-status')).toBe('ready');
    expect(published).toHaveLength(1);
    expect(published[0]!.key).toBe('1:wb_1:1:1');
    expect(published[0]!.text).toContain('Loss gradient first.');

    director.destroy();
    wb.destroy();
  });

  it('A -> B where B resolves first commits B once; late A success/rejection/finally cannot touch B', async () => {
    const defA = deferred<Response>();
    const defB = deferred<Response>();
    const reqs: VisualRequest[] = [];
    let callIdx = 0;

    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      reqs.push(JSON.parse(String(init?.body)) as VisualRequest);
      return callIdx++ === 0 ? defA.promise : defB.promise;
    });

    const wb = new WebWhiteboard();
    const director = new VisualDirector({
      whiteboard: wb,
      visualEndpoint: '/api/leclicky/visual',
      fetchImpl: fetchMock as unknown as typeof fetch,
      getSessionState: () => ({ sessionSeq: 1, turnToken: 1, connected: true }),
      publishSilentVisualContext: () => true,
      coalesceMs: 0,
    });

    const ackA = director.requestVisual({ ...SAMPLE_BRIEF, title: 'Visual A' });
    const ackB = director.requestVisual({ ...SAMPLE_BRIEF, title: 'Visual B' });
    expect(ackA.ok && ackB.ok).toBe(true);

    // B resolves first
    defB.resolve(
      makeJsonResponse({
        version: 1,
        requestId: reqs[1]!.requestId,
        generation: reqs[1]!.generation,
        artifact: {
          kind: 'flow',
          spec: { ...SAMPLE_FLOW.spec, title: 'Committed B' },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(wb.getBlocks().map((b) => b.id)).toEqual(['wb_2']);
    expect(dom.window.document.querySelector('.oc-wb-card-title')?.textContent).toBe('Committed B');

    // Now A resolves LATE (simulating provider ignoring AbortSignal!)
    defA.resolve(
      makeJsonResponse({
        version: 1,
        requestId: reqs[0]!.requestId,
        generation: reqs[0]!.generation,
        artifact: {
          kind: 'flow',
          spec: { ...SAMPLE_FLOW.spec, title: 'Stale A' },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(wb.getBlocks().map((b) => b.id)).toEqual(['wb_2']);
    expect(dom.window.document.querySelector('.oc-wb-card-title')?.textContent).toBe('Committed B');

    director.destroy();
    wb.destroy();
  });

  it.each<VisualInvalidationReason>([
    'barge_in',
    'toggle_interrupt',
    'typed_turn',
    'route_change',
    'close',
    'clear',
    'disconnect',
    'adapter_abort',
    'destroy',
    'direct_draw',
  ])('invalidates pending generation cleanly on "%s" even when provider ignores abort', async (reason) => {
    const reqDef = deferred<Response>();
    let sentReq!: VisualRequest;
    let aborted = false;

    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      sentReq = JSON.parse(String(init?.body)) as VisualRequest;
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      return reqDef.promise;
    });

    const wb = new WebWhiteboard();
    const director = new VisualDirector({
      whiteboard: wb,
      visualEndpoint: '/api/leclicky/visual',
      fetchImpl: fetchMock as unknown as typeof fetch,
      getSessionState: () => ({ sessionSeq: 1, turnToken: 1, connected: false }),
      publishSilentVisualContext: () => true,
      coalesceMs: 0,
    });

    const ack = director.requestVisual(SAMPLE_BRIEF);
    expect(ack.ok).toBe(true);

    if (reason === 'close') wb.close();
    else if (reason === 'clear') wb.clear();
    else if (reason === 'destroy') director.destroy();
    else if (reason === 'direct_draw') wb.drawAnimatedFlow(SAMPLE_FLOW.spec);
    else director.invalidate(reason);

    expect(aborted).toBe(true);
    // Pending card removed silently without error or retry button
    expect(dom.window.document.querySelector('.oc-wb-retry-btn')).toBeNull();
    expect(dom.window.document.querySelector('[data-wb-status="pending"]')).toBeNull();

    // Even if provider ignores abort and resolves later, nothing commits for the stale pending block
    reqDef.resolve(
      makeJsonResponse({
        version: 1,
        requestId: sentReq.requestId,
        generation: sentReq.generation,
        artifact: SAMPLE_FLOW,
      }),
    );
    await new Promise((r) => setTimeout(r, 15));

    if (reason === 'direct_draw') {
      expect(wb.getBlocks().map((b) => b.id)).toEqual(['wb_2']);
    } else {
      expect(wb.getBlocks()).toHaveLength(0);
    }

    director.destroy();
    wb.destroy();
  });

  it('rejects wrong echoed requestId/generation and supports Retry with fresh identity', async () => {
    const reqs: VisualRequest[] = [];
    let attempt = 0;

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as VisualRequest;
      reqs.push(parsed);
      attempt += 1;
      if (attempt === 1) {
        // Wrong echoed generation!
        return makeJsonResponse({
          version: 1,
          requestId: parsed.requestId,
          generation: parsed.generation + 99,
          artifact: SAMPLE_FLOW,
        });
      }
      return makeJsonResponse({
        version: 1,
        requestId: parsed.requestId,
        generation: parsed.generation,
        artifact: SAMPLE_FLOW,
      });
    });

    const wb = new WebWhiteboard();
    const director = new VisualDirector({
      whiteboard: wb,
      visualEndpoint: '/api/leclicky/visual',
      fetchImpl: fetchMock as unknown as typeof fetch,
      getSessionState: () => ({ sessionSeq: 1, turnToken: 1, connected: true }),
      publishSilentVisualContext: () => true,
      coalesceMs: 0,
    });

    director.requestVisual(SAMPLE_BRIEF);
    await new Promise((r) => setTimeout(r, 20));

    // Kept first fact + rendered Retry button
    expect(dom.window.document.querySelector('.oc-wb-first-fact')?.textContent).toBe(SAMPLE_BRIEF.firstFact);
    const retryBtn = dom.window.document.querySelector('.oc-wb-retry-btn') as HTMLButtonElement | null;
    expect(retryBtn).not.toBeNull();

    // Click Retry → fresh requestId and generation
    retryBtn!.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(reqs).toHaveLength(2);
    expect(reqs[1]!.requestId).not.toBe(reqs[0]!.requestId);
    expect(reqs[1]!.generation).toBeGreaterThan(reqs[0]!.generation);
    expect(wb.getBlocks()).toHaveLength(1);
    expect(wb.getBlocks()[0]!.kind).toBe('animated-flow');

    director.destroy();
    wb.destroy();
  });

  it('handles mount throw gracefully and rejects cross-origin visualEndpoint', async () => {
    const wb = new WebWhiteboard();
    const crossOriginDirector = new VisualDirector({
      whiteboard: wb,
      visualEndpoint: 'https://evil.example/visual',
      fetchImpl: vi.fn() as unknown as typeof fetch,
      getSessionState: () => ({ sessionSeq: 1, turnToken: 1, connected: true }),
      publishSilentVisualContext: () => true,
    });
    const badRes = crossOriginDirector.requestVisual(SAMPLE_BRIEF);
    expect(badRes.ok).toBe(false);
    crossOriginDirector.destroy();

    // Simulate throw during commitPendingVisual
    const spy = vi.spyOn(wb, 'commitPendingVisual').mockImplementationOnce(() => {
      throw new Error('simulated DOM mount crash');
    });
    const director = new VisualDirector({
      whiteboard: wb,
      visualEndpoint: '/api/leclicky/visual',
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as VisualRequest;
        return makeJsonResponse({
          version: 1,
          requestId: parsed.requestId,
          generation: parsed.generation,
          artifact: SAMPLE_FLOW,
        });
      }) as unknown as typeof fetch,
      getSessionState: () => ({ sessionSeq: 1, turnToken: 1, connected: true }),
      publishSilentVisualContext: () => true,
    });

    director.requestVisual(SAMPLE_BRIEF);
    await new Promise((r) => setTimeout(r, 20));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(dom.window.document.querySelector('.oc-wb-retry-btn')).not.toBeNull();
    expect(dom.window.document.querySelector('.oc-wb-first-fact')?.textContent).toBe(SAMPLE_BRIEF.firstFact);

    director.destroy();
    wb.destroy();
  });
});
