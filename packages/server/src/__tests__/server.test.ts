import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLeClickyRuntime,
  createOpenAIRealtimeSession,
  createTierRouter,
  defineTierTool,
  runOpenAIResponses,
  type LLMRequest,
  createModelsStatusHandler,
  createRealtimeSessionHandler,
  createRunModelHandler,
  createSpeakHandler,
  detectSpeakLang,
  ensureLocalModel,
  plainForSpeech,
  resolveCodexBinary,
  resolveServerConfig,
  runAntigravity,
  runCodex,
  runLocalModel,
} from '../index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe('@leclicky/server config resolution', () => {
  it('merges overrides > env > ~/.leclicky/.env & config.json > defaults', () => {
    const cfgDir = makeTempDir('leclicky-cfg-');
    fs.writeFileSync(path.join(cfgDir, '.env'), 'OPENAI_API_KEY=sk-shared-env\nOPENAI_TTS_VOICE=alloy\n');
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({ local: { defaultModel: 'qwen3:14b' } }),
    );

    const prevKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      const fromShared = resolveServerConfig({ configDir: cfgDir });
      expect(fromShared.config.openai.apiKey).toBe('sk-shared-env');
      expect(fromShared.meta.openAIKeySource).toBe('leclicky-config');
      expect(fromShared.config.openai.voice).toBe('alloy');
      expect(fromShared.config.local.defaultModel).toBe('qwen3:14b');

      const overridden = resolveServerConfig({
        configDir: cfgDir,
        openai: { apiKey: 'sk-app-override', voice: 'marin' },
      });
      expect(overridden.config.openai.apiKey).toBe('sk-app-override');
      expect(overridden.meta.openAIKeySource).toBe('override');
      expect(overridden.config.openai.voice).toBe('marin');
    } finally {
      if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
    }
  });
});

describe('@leclicky/server OpenAI Realtime + TTS + Responses', () => {
  it('mints ephemeral Realtime client secrets for voice and video modes', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')),
        auth: new Headers(init?.headers).get('authorization'),
      });
      return new Response(JSON.stringify({ value: 'ek_live_secret', expires_at: 1_900_000_000 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const runtime = createLeClickyRuntime({
      configDir: makeTempDir('leclicky-rt-'),
      openai: { apiKey: 'sk-host-key', realtimeModel: 'gpt-realtime-2.1', voice: 'marin' },
      fetchImpl: mockFetch,
    });

    const voice = await runtime.realtime.mintSession({
      mode: 'voice',
      instructions: 'Guide vocal test',
    });
    expect(voice.clientSecret).toBe('ek_live_secret');
    expect(voice.model).toBe('gpt-realtime-2.1');
    expect(calls[0]?.auth).toBe('Bearer sk-host-key');
    expect((calls[0]?.body.session as Record<string, unknown>).output_modalities).toEqual(['audio']);

    const video = await runtime.realtime.mintSession({
      mode: 'video',
      apiKey: 'sk-per-call',
    });
    expect(video.clientSecret).toBe('ek_live_secret');
    expect(calls[1]?.auth).toBe('Bearer sk-per-call');
    expect((calls[1]?.body.session as Record<string, unknown>).output_modalities).toEqual(['text']);
  });

  it.each([
    { mode: 'video' as const, createResponse: false, interruptResponse: false },
    { mode: 'video' as const, turnDetection: { type: 'server_vad', createResponse: false, interruptResponse: false } },
  ])('supports client-managed response creation and interruption', async request => {
    const { config } = resolveServerConfig({ openai: { apiKey: 'test-key', mock: false } });
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ value: 'ephemeral' }));
    await createOpenAIRealtimeSession(config.openai, request, fetchImpl);
    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    const detection = body.session.audio.input.turn_detection;
    expect(detection).toMatchObject({ type: 'server_vad', create_response: false, interrupt_response: false });
    expect(detection).not.toHaveProperty('createResponse');
    expect(detection).not.toHaveProperty('interruptResponse');
  });

  it('keeps push-to-talk null and preserves native VAD configuration', async () => {
    const { config } = resolveServerConfig({ openai: { apiKey: 'test-key', mock: false } });
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ value: 'ephemeral' }));
    await createOpenAIRealtimeSession(config.openai, { turnDetection: null, createResponse: false }, fetchImpl);
    const native = { type: 'semantic_vad', eagerness: 'low', interrupt_response: true };
    await createOpenAIRealtimeSession(config.openai, { turnDetection: native }, fetchImpl);
    const wire = fetchImpl.mock.calls.map(([, options]) => JSON.parse(String(options?.body)).session.audio.input.turn_detection);
    expect(wire).toEqual([null, native]);
  });

  it.each([undefined, false])('sends structured high-detail vision with storage disabled (strict = %s)', async strict => {
    const { config } = resolveServerConfig({ openai: { apiKey: 'test-key' } });
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ output: [
      { type: 'message', content: [{ type: 'output_text', text: '{"visible":true}' }] },
    ] }));
    const schema = {
      type: 'object', additionalProperties: false, required: ['visible'], properties: { visible: { type: 'boolean' } },
    };
    const image = 'data:image/jpeg;base64,AABB';
    const request: LLMRequest = {
      prompt: 'Is the object visible?', images: [{ dataUrl: image, detail: 'high' }],
      jsonSchema: { name: 'observation', schema, strict }, store: false,
    };
    const result = await runOpenAIResponses(config.openai, request, fetchImpl);
    expect(result.text).toBe('{"visible":true}');
    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(body.store).toBe(false);
    expect(body.text).toEqual({ format: { type: 'json_schema', name: 'observation', schema, strict: strict ?? true } });
    expect(body.input).toEqual([{ role: 'user', content: [
      { type: 'input_text', text: request.prompt }, { type: 'input_image', image_url: image, detail: 'high' },
    ] }]);
  });

  it('streams TTS mp3 and hits disk cache on repeat calls', async () => {
    const cacheDir = makeTempDir('leclicky-tts-');
    let fetchCount = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCount += 1;
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    };

    const runtime = createLeClickyRuntime({
      configDir: makeTempDir('leclicky-tts-cfg-'),
      openai: { apiKey: 'sk-tts', ttsCacheDir: cacheDir },
      fetchImpl: mockFetch,
    });

    const handler = createSpeakHandler(runtime);
    const first = await handler.GET(new Request('https://app.test/api/voice/speak?text=Bonjour+Alex'));
    expect(first.status).toBe(200);
    expect(first.headers.get('X-Voice-Cache')).toBe('miss');
    const bytes1 = new Uint8Array(await first.arrayBuffer());
    expect(bytes1.length).toBe(4);
    expect(fetchCount).toBe(1);

    const second = await handler.POST(
      new Request('https://app.test/api/voice/speak', {
        method: 'POST',
        body: JSON.stringify({ text: 'Bonjour Alex' }),
      }),
    );
    expect(second.status).toBe(200);
    expect(second.headers.get('X-Voice-Cache')).toBe('hit');
    expect(fetchCount).toBe(1);
  });

  it('normalizes markdown and detects FR/EN/TR', () => {
    expect(plainForSpeech('**Bonjour** [lien](https://a.fr) `code`')).toBe('Bonjour lien code');
    expect(detectSpeakLang('Bonjour, voici votre rendez-vous avec le médecin')).toBe('fr');
    expect(detectSpeakLang('Hello, this is your report with details about the plan')).toBe('en');
    expect(detectSpeakLang('Merhaba, bu ilaç için nasıl bir dozaj gerekli?')).toBe('tr');
  });

  it('runs OpenAI Responses with web search and multimodal images via drop-in handler', async () => {
    const image = 'data:image/jpeg;base64,AABB';
    const schema = { type: 'object', additionalProperties: false, properties: {}, required: [] };
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      expect(body.input[0].content[1]).toEqual({ type: 'input_image', image_url: image, detail: 'high' });
      expect(body.store).toBe(false);
      expect(body.text.format).toEqual({ type: 'json_schema', name: 'result', schema, strict: true });
      expect(body.tools).toEqual([{ type: 'web_search_preview' }]);
      return new Response(JSON.stringify({ output_text: 'Answer from OpenAI' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const runtime = createLeClickyRuntime({
      configDir: makeTempDir('leclicky-resp-'),
      openai: { apiKey: 'sk-resp' },
      fetchImpl: mockFetch,
    });

    const handler = createRunModelHandler(runtime);
    const res = await handler(
      new Request('https://app.test/api/leclicky/run', {
        method: 'POST',
        body: JSON.stringify({
          prompt: 'Test query', provider: 'openai', webSearch: true, store: false,
          images: [{ dataUrl: image, detail: 'high' }], jsonSchema: { name: 'result', schema },
        }),
      }),
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { provider: string; text: string };
    expect(data.provider).toBe('openai');
    expect(data.text).toBe('Answer from OpenAI');
    for (const invalid of [{ store: 'false' }, { images: [{}] }, { jsonSchema: { name: 'result', schema: [] } }]) {
      const rejected = await handler(new Request('https://app.test/api/leclicky/run', {
        method: 'POST', body: JSON.stringify({ prompt: 'Test query', ...invalid }),
      }));
      expect(rejected.status).toBe(400);
    }
  });
});

describe('@leclicky/server Antigravity Gemini provider', () => {
  it('spawns agy with strict sandbox flags and parses NDJSON stream', async () => {
    const fakeBin = path.join(makeTempDir('leclicky-bin-'), 'agy');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const seenSteps: string[] = [];
    let capturedArgs: string[] = [];

    const fakeSpawn = ((_bin: string, args: string[]) => {
      capturedArgs = args;
      const proc = new EventEmitter() as EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        kill: () => void;
      };
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => undefined;

      queueMicrotask(() => {
        proc.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv_123' }) + '\n');
        proc.stdout.write(
          JSON.stringify({
            event: 'step_update',
            step_update: { step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: 'Salut!' },
          }) + '\n',
        );
        proc.stdout.write(
          JSON.stringify({
            event: 'result',
            result: { conversation_id: 'conv_123', status: 'SUCCESS', response: 'Salut depuis Gemini!' },
          }) + '\n',
        );
        proc.stdout.end();
        proc.emit('close', 0);
      });
      return proc;
    }) as unknown as typeof import('node:child_process').spawn;

    const result = await runAntigravity(
      {
        binary: fakeBin,
        models: { fast: 'gemini-4-neon-medium', balanced: 'gemini-4-neon-medium', deep: 'gemini-4-neon-high' },
        timeoutSec: 60,
        maxOutputBytes: 1024 * 1024,
        sandboxed: true,
      },
      {
        prompt: 'Dis bonjour',
        depth: 'fast',
        onStep: (s) => seenSteps.push(`${s.id}:${s.status}`),
      },
      fakeSpawn,
    );

    expect(result.provider).toBe('antigravity');
    expect(result.model).toBe('gemini-4-neon-medium');
    expect(result.text).toBe('Salut depuis Gemini!');
    expect(result.conversationId).toBe('conv_123');
    expect(seenSteps).toEqual(['antigravity-1:done']);
    expect(capturedArgs).toContain('--sandbox');
    expect(capturedArgs).toContain('gemini-4-neon-medium');
  });
});

describe('@leclicky/server Codex CLI provider', () => {
  it('spawns codex exec in read-only sandbox, pipes prompt to stdin, and reads -o last message', async () => {
    const fakeBin = path.join(makeTempDir('leclicky-codex-bin-'), 'codex');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const seenSteps: string[] = [];
    let capturedArgs: string[] = [];
    let capturedStdin = '';

    const fakeSpawn = ((_bin: string, args: string[]) => {
      capturedArgs = args;
      const proc = new EventEmitter() as EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        kill: () => void;
      };
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = () => undefined;

      proc.stdin.on('data', (chunk: Buffer) => {
        capturedStdin += chunk.toString('utf8');
      });
      proc.stdin.on('end', () => {
        const outIdx = args.indexOf('-o');
        if (outIdx >= 0 && args[outIdx + 1]) {
          fs.writeFileSync(args[outIdx + 1]!, 'Summary from Codex CLI\n');
        }
        proc.stdout.end('codex banner noise\n');
        proc.emit('close', 0);
      });
      return proc;
    }) as unknown as typeof import('node:child_process').spawn;

    const result = await runCodex(
      {
        binary: fakeBin,
        model: 'gpt-5.4',
        sandboxed: true,
        timeoutMs: 30_000,
      },
      {
        prompt: 'Explain the diff',
        system: 'Be brief.',
        onStep: (s) => seenSteps.push(`${s.id}:${s.status}`),
      },
      fakeSpawn,
    );

    expect(result.provider).toBe('codex');
    expect(result.model).toBe('gpt-5.4');
    expect(result.text).toBe('Summary from Codex CLI');
    expect(seenSteps).toEqual(['codex:running', 'codex:done']);
    expect(capturedArgs).toContain('exec');
    expect(capturedArgs).toContain('--skip-git-repo-check');
    expect(capturedArgs).toContain('--sandbox');
    expect(capturedArgs).toContain('read-only');
    expect(capturedArgs).toContain('--model');
    expect(capturedArgs).toContain('gpt-5.4');
    expect(capturedStdin.trim()).toBe('Be brief.\n\nExplain the diff');
  });

  it('respects explicit missing binary path and resolves LECLICKY_MODEL_PROVIDER=codex', () => {
    expect(resolveCodexBinary('/nonexistent/path/codex')).toBeNull();
    const cfgDir = makeTempDir('leclicky-codex-cfg-');
    fs.writeFileSync(path.join(cfgDir, '.env'), 'LECLICKY_MODEL_PROVIDER=codex\nCODEX_MODEL=o3\n');
    const prevProvider = process.env.LECLICKY_MODEL_PROVIDER;
    delete process.env.LECLICKY_MODEL_PROVIDER;
    try {
      const loaded = resolveServerConfig({ configDir: cfgDir });
      expect(loaded.config.defaultModelProvider).toBe('codex');
      expect(loaded.config.codex.model).toBe('o3');
    } finally {
      if (prevProvider !== undefined) process.env.LECLICKY_MODEL_PROVIDER = prevProvider;
    }
  });
});

describe('@leclicky/server Local open-source models (Ollama & vLLM)', () => {
  it('detects loaded weights, pulls missing Ollama weights, and runs chat completions', async () => {
    let pulled = false;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/api/tags')) {
        return new Response(
          JSON.stringify({
            models: pulled ? [{ name: 'qwen3:8b', size: 5_000_000_000 }] : [],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/models')) {
        return Promise.reject(new Error('ECONNREFUSED'));
      }
      if (url.endsWith('/api/pull')) {
        pulled = true;
        return new Response(
          JSON.stringify({ status: 'downloading', completed: 50, total: 100 }) +
            '\n' +
            JSON.stringify({ status: 'success' }) +
            '\n',
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/chat/completions')) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'Réponse locale Qwen3' } }] }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const localCfg = {
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      vllmBaseUrl: 'http://127.0.0.1:8000/v1',
      defaultModel: 'qwen3:8b',
      defaultVisionModel: 'Qwen/Qwen3-VL-8B-Instruct',
      backend: 'auto' as const,
    };

    const before = await ensureLocalModel(localCfg, 'qwen3:8b', {
      pullIfMissing: false,
      fetchImpl: mockFetch,
    });
    expect(before.ready).toBe(false);

    const progress: string[] = [];
    const after = await ensureLocalModel(localCfg, 'qwen3:8b', {
      pullIfMissing: true,
      onProgress: (s) => progress.push(s),
      fetchImpl: mockFetch,
    });
    expect(after.ready).toBe(true);
    expect(after.pulled).toBe(true);
    expect(progress).toContain('success');

    const run = await runLocalModel(localCfg, { prompt: 'Salut local' }, mockFetch);
    expect(run.provider).toBe('local');
    expect(run.model).toBe('qwen3:8b');
    expect(run.text).toBe('Réponse locale Qwen3');
  });

  it('reports live model status and realtime handler auth guard', async () => {
    const mockFetch: typeof fetch = async () => Promise.reject(new Error('offline'));
    const runtime = createLeClickyRuntime({
      configDir: makeTempDir('leclicky-status-'),
      openai: { apiKey: '' },
      antigravity: { binary: '/nonexistent/agy' },
      claudeCode: { binary: '/nonexistent/claude' },
      codex: { binary: '/nonexistent/codex' },
      fetchImpl: mockFetch,
    });

    const statusHandler = createModelsStatusHandler(runtime);
    const statusRes = await statusHandler(new Request('https://app.test/api/leclicky/models'));
    expect(statusRes.status).toBe(200);
    const report = (await statusRes.json()) as {
      openai: { ready: boolean };
      local: { ready: boolean };
      codex: { ready: boolean; binary: string | null };
    };
    expect(report.openai.ready).toBe(false);
    expect(report.local.ready).toBe(false);
    expect(report.codex).toEqual({ ready: false, binary: null });

    const rtHandler = createRealtimeSessionHandler(runtime, {
      authorize: () => ({ allowed: false, status: 401, error: 'Unauthorized' }),
    });
    const rtRes = await rtHandler(new Request('https://app.test/api/web-guide/session', { method: 'POST' }));
    expect(rtRes.status).toBe(401);
  });
});

describe('@leclicky/server 3-tier router', () => {
  it('routes Tier 1 realtime locally, Tier 2 vlm to OpenAI VLM, and Tier 3 deep to explicit defaultModelProvider even when agy is installed', async () => {
    const fakeAgy = path.join(makeTempDir('leclicky-agy-present-'), 'agy');
    fs.writeFileSync(fakeAgy, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    for (const explicitAgent of ['claude-code', 'codex'] as const) {
      const runtime = createLeClickyRuntime({
        configDir: makeTempDir('leclicky-tiers-'),
        defaultModelProvider: explicitAgent,
        openai: { apiKey: 'sk-tier-test', vlmModel: 'gpt-6.2-sol' },
        antigravity: { binary: fakeAgy },
      });
      const runSpy = vi.spyOn(runtime.models, 'run').mockImplementation(async (req) => ({
        provider: req.provider && req.provider !== 'auto' ? req.provider : 'openai',
        model: req.model ?? `${req.provider}-default`,
        text: req.provider === 'openai' ? '{"text":"valve located"}' : `handled by ${req.provider}`,
        durationMs: 5,
      }));

      const stringArgs = {
        parse(raw: unknown): { query: string } {
          if (!raw || typeof raw !== 'object' || typeof (raw as { query?: unknown }).query !== 'string') {
            throw new Error('Invalid query');
          }
          return { query: (raw as { query: string }).query };
        },
      };
      const stringOutput = {
        parse(raw: unknown): string {
          if (typeof raw !== 'string') throw new Error('Invalid output');
          return raw;
        },
      };

      const router = createTierRouter({
        runtime,
        tools: {
          quickAck: defineTierTool({
            tier: 'realtime',
            args: stringArgs,
            output: stringOutput,
            authorize: () => true,
            execute: (_ctx, args) => `ack:${args.query}`,
          }),
          locateObject: defineTierTool({
            tier: 'vlm',
            args: stringArgs,
            output: stringOutput,
            authorize: () => true,
            execute: async (_ctx, args, runModel) => {
              const res = await runModel({
                prompt: args.query,
                images: [{ dataUrl: 'data:image/jpeg;base64,AAAA' }],
              });
              return `${res.provider}:${res.model}:${res.text}`;
            },
          }),
          deepAudit: defineTierTool({
            tier: 'deep',
            args: stringArgs,
            output: stringOutput,
            authorize: () => true,
            execute: async (_ctx, args, runModel) => {
              const res = await runModel({ prompt: args.query });
              return `${res.provider}:${res.text}`;
            },
          }),
        },
      });

      // Tier 1 — Realtime (local, zero background model calls)
      expect(await router.dispatch('quickAck', {}, { query: 'status' })).toBe('ack:status');
      expect(runSpy).not.toHaveBeenCalled();

      // Tier 2 — VLM (always routes to OpenAI VLM with high-detail images)
      const vlmOut = await router.dispatch('locateObject', {}, { query: 'Find the silver valve' });
      expect(vlmOut).toBe('openai:gpt-6.2-sol:{"text":"valve located"}');
      expect(runSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          provider: 'openai',
          model: 'gpt-6.2-sol',
          images: [{ dataUrl: 'data:image/jpeg;base64,AAAA', detail: 'high' }],
        }),
      );

      // Tier 3 — Deep (respects explicit defaultModelProvider even with agy installed)
      const deepOut = await router.dispatch('deepAudit', {}, { query: 'Inspect worker retries' });
      expect(deepOut).toBe(`${explicitAgent}:handled by ${explicitAgent}`);
      expect(runSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          provider: explicitAgent,
          sandboxed: true,
          store: false,
        }),
      );
    }
  });
});
