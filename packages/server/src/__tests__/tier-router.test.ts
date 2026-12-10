import { afterEach, expect, expectTypeOf, it, vi } from 'vitest';
import { createLeClickyRuntime } from '../runtime.js';
import { resolveAntigravityBinary } from '../providers/antigravity.js';
import { createTierRouter, defineTierTool, type TierModelRequest, type TierTelemetry } from '../tier-router.js';

vi.mock('../providers/antigravity.js', async importOriginal => ({
  ...await importOriginal<typeof import('../providers/antigravity.js')>(),
  resolveAntigravityBinary: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

type Access = { subject: string };
const scopedArgs = { parse(raw: unknown): Access {
  if (!raw || typeof raw !== 'object' || !('subject' in raw) || typeof raw.subject !== 'string' ||
      Object.keys(raw).length !== 1) throw new Error('Invalid arguments');
  return { subject: raw.subject };
} };
const numberOutput = { parse(raw: unknown): number {
  if (typeof raw !== 'number') throw new Error('Invalid output');
  return raw;
} };
function setup(defaultModelProvider: 'auto' | 'openai' | 'claude-code' | 'codex' | 'antigravity' | 'local' = 'auto') {
  const runtime = createLeClickyRuntime({ configDir: '/nonexistent-leclicky-test-config',
    defaultModelProvider, openai: { apiKey: 'mock-key', vlmModel: 'fast-vision' },
    antigravity: { models: { fast: 'gemini-fast', balanced: 'gemini-balanced', deep: 'gemini-deep' } } });
  const run = vi.spyOn(runtime.models, 'run').mockImplementation(async req => ({
    provider: req.provider && req.provider !== 'auto' ? req.provider : 'openai', model: req.model ?? 'fallback',
    durationMs: 4, text: '3',
  }));
  const execute = vi.fn((_ctx: Access, _args: Access) => 3);
  const authorize = vi.fn((ctx: Access, args: Access) => ctx.subject === args.subject);
  const count = defineTierTool({ tier: 'realtime', args: scopedArgs, output: numberOutput, authorize, execute });
  const inspect = defineTierTool({
    tier: 'vlm', args: scopedArgs, output: numberOutput, authorize,
    execute: async (_ctx: Access, _args: Access, runModel) => Number((await runModel({ prompt: 'Count' })).text),
  });
  const telemetry: TierTelemetry[] = [];
  const admitted = vi.fn();
  const jobs = { run<T>(meta: unknown, job: () => Promise<T>) { admitted(meta); return job(); } };
  const router = createTierRouter({
    runtime, tools: { count, inspect }, jobs, deepFallback: 'openai', onTelemetry: e => telemetry.push(e),
  });
  return { runtime, router, run, execute, authorize, telemetry, admitted };
}

it('rejects unregistered names, inherited properties, unauthorized subjects, and invalid arguments before execution or admission', async () => {
  const h = setup();
  const ctx = { subject: 'oak' };
  for (const name of ['other', 'toString', '__proto__']) {
    await expect(h.router.dispatch(name, ctx, ctx)).rejects.toThrow('Unregistered');
  }
  await expect(h.router.dispatch('inspect', ctx, { subject: 'elm' })).rejects.toThrow('Unauthorized');
  for (const input of [null, {}, { ...ctx, provider: 'attacker' }, { ...ctx, apiKey: 'untrusted' }, { ...ctx, url: 'elsewhere' }]) {
    await expect(h.router.dispatch('inspect', ctx, input)).rejects.toThrow('Invalid arguments');
  }
  expect(h.authorize).toHaveBeenCalledOnce();
  expect(h.execute).not.toHaveBeenCalled();
  expect(h.admitted).not.toHaveBeenCalled();
  expect(h.run).not.toHaveBeenCalled();
  expect(h.telemetry.every(e => e.status === 'rejected')).toBe(true);
});

it('keeps quick lookups deterministic, validates results and admits only an authorized background tool', async () => {
  const h = setup();
  const ctx = { subject: 'oak' };
  const quick = h.router.dispatch('count', ctx, ctx);
  expectTypeOf(quick).toEqualTypeOf<Promise<number>>();
  expect(await quick).toBe(3);
  expect(h.run).not.toHaveBeenCalled();
  expect(h.admitted).not.toHaveBeenCalled();
  h.execute.mockReturnValueOnce('bad' as unknown as number);
  await expect(h.router.dispatch('count', ctx, ctx)).rejects.toThrow('Invalid output');
  expect(await h.router.dispatch('inspect', ctx, ctx)).toBe(3);
  expect(h.admitted).toHaveBeenCalledOnce();
  expect(h.telemetry).toEqual(expect.arrayContaining([
    expect.objectContaining({ toolName: 'count', tier: 'realtime', status: 'completed', provider: 'host', model: null }),
    expect.objectContaining({ toolName: 'count', tier: 'realtime', status: 'failed' }),
    expect.objectContaining({ toolName: 'inspect', tier: 'vlm', provider: 'openai', model: 'fast-vision', durationMs: expect.any(Number) }),
  ]));
});

it('sends configured VLM, high-detail images, strict schema and store:false on the actual Responses wire', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ output_text: '{"count":3}' }));
  const runtime = createLeClickyRuntime({
    configDir: '/nonexistent-leclicky-test-config', openai: { apiKey: 'host-only', vlmModel: 'vision-model', baseUrl: 'https://host.test/v1' }, fetchImpl,
  });
  const router = createTierRouter({ runtime, tools: {} });
  const schema = { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false };
  const request = { prompt: 'Count', images: [{ dataUrl: 'data:image/jpeg;base64,AAAA', detail: 'low' }],
    jsonSchema: { name: 'count', schema, strict: false }, apiKey: 'injected', provider: 'local', store: true,
    workspaceDir: '/untrusted', webSearch: true } as TierModelRequest;
  const result = await router.runTierModel('vlm', request);
  expect(result).toMatchObject({ tier: 'vlm', provider: 'openai', model: 'vision-model', text: '{"count":3}', durationMs: expect.any(Number) });
  const [url, init] = fetchImpl.mock.calls[0];
  expect(url).toBe('https://host.test/v1/responses');
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer host-only');
  const wire = JSON.parse(String(init?.body));
  expect(wire).toMatchObject({ model: 'vision-model', store: false, text: { format: { type: 'json_schema', strict: true, name: 'count', schema } } });
  expect(wire.input[0].content[1]).toEqual({ type: 'input_image', image_url: 'data:image/jpeg;base64,AAAA', detail: 'high' });
  expect(wire.tools).toBeUndefined();
  expect(resolveAntigravityBinary).not.toHaveBeenCalled();
});

it.each(['balanced', 'deep'] as const)('routes deep work to the available Antigravity %s preset', async depth => {
  vi.mocked(resolveAntigravityBinary).mockReturnValue('/fake/agy');
  const h = setup();
  const result = await h.router.runTierModel('deep', { prompt: 'Explain', depth }, 'explain');
  expect(result).toMatchObject({ tier: 'deep', provider: 'antigravity', model: 'gemini-' + depth, text: '3' });
  expect(h.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: 'antigravity', model: 'gemini-' + depth, sandboxed: true, store: false }));
  expect(h.telemetry).toEqual([{ tier: 'deep', toolName: 'explain', provider: 'antigravity', model: 'gemini-' + depth,
    durationMs: expect.any(Number), status: 'completed' }]);
});

it.each([true, false])('falls back to the configured deep provider (binary present: %s)', async present => {
  vi.mocked(resolveAntigravityBinary).mockReturnValue(present ? '/fake/agy' : null);
  const h = setup();
  if (present) h.run.mockRejectedValueOnce(new Error('No session'));
  const result = await h.router.runTierModel('deep', { prompt: 'Explain' });
  expect(result).toMatchObject({ tier: 'deep', provider: 'openai', model: 'fallback', text: '3' });
  expect(h.run.mock.lastCall?.[0]).toMatchObject({ provider: 'openai', model: undefined, store: false });
});

it('does not retry cancelled work on another provider', async () => {
  vi.mocked(resolveAntigravityBinary).mockReturnValue('/fake/agy');
  const controller = new AbortController();
  const h = setup();
  h.run.mockImplementationOnce(async () => { controller.abort(); throw controller.signal.reason; });
  await expect(h.router.runTierModel('deep', { prompt: 'Explain', signal: controller.signal })).rejects.toThrow();
  expect(h.run).toHaveBeenCalledOnce();
  expect(h.telemetry.at(-1)?.status).toBe('failed');
});

it.each(['claude-code', 'codex', 'openai', 'local'] as const)(
  'respects explicit defaultModelProvider=%s on Tier 3 deep even when Antigravity is available',
  async explicitProvider => {
    vi.mocked(resolveAntigravityBinary).mockReturnValue('/fake/agy');
    const h = setup(explicitProvider);
    const result = await h.router.runTierModel('deep', { prompt: 'Refactor module' }, 'refactor');
    expect(result).toMatchObject({ tier: 'deep', provider: explicitProvider, text: '3' });
    expect(h.run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ provider: explicitProvider, sandboxed: true, store: false }),
    );
    expect(resolveAntigravityBinary).not.toHaveBeenCalled();
  },
);
