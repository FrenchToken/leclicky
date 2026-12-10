import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_STREAM_CHAT_MODEL,
  OPENAI_REALTIME_MODELS,
  createLeClickyRuntime,
  isValidRealtimeModel,
  mintRealtimeSession,
  resolveServerConfig,
  streamOpenAIResponses,
  type OpenAIResponseInputItem,
  type OpenAIResponseTool,
  type StreamChatEvent,
} from '../index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sseFrame(event: string, data: Record<string, unknown>, crlf = false): string {
  const sep = crlf ? '\r\n' : '\n';
  return `event: ${event}${sep}data: ${JSON.stringify(data)}${sep}${sep}`;
}

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index++]);
    },
  });
}

function splitBytes(text: string, chunkSize: number): Uint8Array[] {
  const bytes = new TextEncoder().encode(text);
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    out.push(bytes.slice(i, i + chunkSize));
  }
  return out;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe('@leclicky/server streamOpenAIResponses', () => {
  it('handles arbitrary UTF-8 chunk splits across multi-byte chars and CRLF SSE boundaries', async () => {
    const rawSse = [
      ': keep-alive comment\r\n\r\n',
      sseFrame('response.created', {
        type: 'response.created',
        response: { id: 'resp_utf8_1', model: 'gpt-6-luna' },
      }, true),
      sseFrame('response.output_text.delta', {
        type: 'response.output_text.delta',
        delta: 'Café ',
      }, true),
      sseFrame('response.output_text.delta', {
        type: 'response.output_text.delta',
        delta: 'prêt 🚀!',
      }, true),
      sseFrame('response.completed', {
        type: 'response.completed',
        response: {
          id: 'resp_utf8_1',
          model: 'gpt-6-luna',
          usage: { input_tokens: 42, output_tokens: 9, total_tokens: 51 },
        },
      }, true),
    ].join('');

    // Split every 3 bytes — intentionally cuts inside 2-byte ('é', 'ê'), 4-byte ('🚀'), and \r\n\r\n delimiters!
    const chunks = splitBytes(rawSse, 3);
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(streamFromChunks(chunks), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const events: StreamChatEvent[] = [];
    const result = await streamOpenAIResponses(
      {
        apiKey: 'sk-test-stream',
        baseUrl: 'https://api.openai.com',
        instructions: 'Sois bref.',
        input: 'Dis bonjour',
        maxOutputTokens: 128,
        onEvent: (ev) => events.push(ev),
      },
      mockFetch,
    );

    expect(capturedUrl).toBe('https://api.openai.com/v1/responses');
    expect(capturedBody.model).toBe(DEFAULT_STREAM_CHAT_MODEL);
    expect(capturedBody.stream).toBe(true);
    expect(capturedBody.instructions).toBe('Sois bref.');
    expect(capturedBody.max_output_tokens).toBe(128);
    expect(capturedBody.reasoning).toEqual({ effort: 'none' });

    expect(result.responseId).toBe('resp_utf8_1');
    expect(result.model).toBe('gpt-6-luna');
    expect(result.text).toBe('Café prêt 🚀!');
    expect(result.functionCalls).toEqual([]);
    expect(result.usage).toEqual({ inputTokens: 42, outputTokens: 9, totalTokens: 51 });
    expect(result.ttftMs).not.toBeNull();
    expect(result.ttftMs).toBeGreaterThanOrEqual(0);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);

    expect(events.map((e) => e.type)).toEqual([
      'response_created',
      'text_delta',
      'text_delta',
      'done',
    ]);
    expect(events[1]).toEqual({ type: 'text_delta', delta: 'Café ' });
    expect(events[2]).toEqual({ type: 'text_delta', delta: 'prêt 🚀!' });
  });

  it('streams parallel function_call events without duplicates and passes multi-turn input items', async () => {
    const rawSse = [
      sseFrame('response.created', {
        type: 'response.created',
        response: { id: 'resp_tools_1', model: 'gpt-6-luna' },
      }),
      sseFrame('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: 'fc_1', type: 'function_call', call_id: 'call_work', name: 'work_today', arguments: '' },
      }),
      sseFrame('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: 1,
        item: { id: 'fc_2', type: 'function_call', call_id: 'call_inbox', name: 'inbox_list', arguments: '' },
      }),
      sseFrame('response.function_call_arguments.delta', {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_1',
        output_index: 0,
        delta: '{"include',
      }),
      sseFrame('response.function_call_arguments.delta', {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_2',
        output_index: 1,
        delta: '{"limit":5}',
      }),
      sseFrame('response.function_call_arguments.delta', {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc_1',
        output_index: 0,
        delta: 'Projects":true}',
      }),
      sseFrame('response.function_call_arguments.done', {
        type: 'response.function_call_arguments.done',
        item_id: 'fc_1',
        output_index: 0,
        arguments: '{"includeProjects":true}',
      }),
      // Duplicate output_item.done for fc_1 should NOT re-emit function_call_done
      sseFrame('response.output_item.done', {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          id: 'fc_1',
          type: 'function_call',
          call_id: 'call_work',
          name: 'work_today',
          arguments: '{"includeProjects":true}',
        },
      }),
      // fc_2 finishes via output_item.done (without function_call_arguments.done)
      sseFrame('response.output_item.done', {
        type: 'response.output_item.done',
        output_index: 1,
        item: {
          id: 'fc_2',
          type: 'function_call',
          call_id: 'call_inbox',
          name: 'inbox_list',
          arguments: '{"limit":5}',
        },
      }),
      sseFrame('response.completed', {
        type: 'response.completed',
        response: {
          id: 'resp_tools_1',
          model: 'gpt-6-luna',
          output: [
            { id: 'fc_1', type: 'function_call', call_id: 'call_work', name: 'work_today', arguments: '{"includeProjects":true}' },
            { id: 'fc_2', type: 'function_call', call_id: 'call_inbox', name: 'inbox_list', arguments: '{"limit":5}' },
          ],
          usage: { input_tokens: 120, output_tokens: 24, total_tokens: 144 },
        },
      }),
    ].join('');

    const tools: OpenAIResponseTool[] = [
      {
        type: 'function',
        name: 'work_today',
        description: 'List open tasks for today.',
        parameters: {
          type: 'object',
          properties: { includeProjects: { type: 'boolean' } },
          additionalProperties: false,
        },
        strict: true,
      },
      {
        type: 'function',
        name: 'inbox_list',
        description: 'List pending Inbox cards.',
        parameters: {
          type: 'object',
          properties: { limit: { type: 'number' } },
          additionalProperties: false,
        },
      },
    ];

    const multiTurnInput: OpenAIResponseInputItem[] = [
      { role: 'user', content: 'Montre mes tâches et ma boîte' },
      { type: 'function_call', call_id: 'prev_1', name: 'read_page', arguments: '{}' },
      { type: 'function_call_output', call_id: 'prev_1', output: '{"route":"/"}' },
    ];

    let capturedBody: Record<string, unknown> = {};
    const mockFetch: typeof fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(streamFromChunks(splitBytes(rawSse, 17)), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const events: StreamChatEvent[] = [];
    const result = await streamOpenAIResponses(
      {
        apiKey: 'sk-test-tools',
        baseUrl: 'https://api.openai.com/v1/',
        input: multiTurnInput,
        previousResponseId: 'resp_prev_0',
        tools,
        toolChoice: 'auto',
        parallelToolCalls: true,
        reasoningEffort: 'minimal',
        onEvent: (ev) => events.push(ev),
      },
      mockFetch,
    );

    expect(capturedBody.previous_response_id).toBe('resp_prev_0');
    expect(capturedBody.parallel_tool_calls).toBe(true);
    expect(capturedBody.tool_choice).toBe('auto');
    expect(capturedBody.tools).toEqual(tools);
    expect(capturedBody.input).toEqual(multiTurnInput);
    // gpt-6-luna normalizes 'minimal' -> 'none' to prevent HTTP 400
    expect(capturedBody.reasoning).toEqual({ effort: 'none' });

    expect(result.ttftMs).toBeNull();
    expect(result.text).toBe('');
    expect(result.functionCalls).toEqual([
      { callId: 'call_work', name: 'work_today', argumentsJson: '{"includeProjects":true}' },
      { callId: 'call_inbox', name: 'inbox_list', argumentsJson: '{"limit":5}' },
    ]);

    const fcEvents = events.filter((e) => e.type === 'function_call_done');
    expect(fcEvents).toHaveLength(2);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('omits reasoning field for non-reasoning models like gpt-4.1-mini', async () => {
    let capturedBody: Record<string, unknown> = {};
    const mockFetch: typeof fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const sse = sseFrame('response.output_text.delta', { type: 'response.output_text.delta', delta: 'OK' });
      return new Response(streamFromChunks(splitBytes(sse, 64)), { status: 200 });
    };

    const result = await streamOpenAIResponses(
      {
        apiKey: 'sk-test',
        model: 'gpt-4.1-mini',
        reasoningEffort: 'low',
        input: 'Say OK',
      },
      mockFetch,
    );
    expect(result.text).toBe('OK');
    expect(capturedBody).not.toHaveProperty('reasoning');
  });

  it('propagates AbortSignal mid-stream and releases reader lock cleanly', async () => {
    const controller = new AbortController();
    let streamCancelled = false;

    const hangingStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(
          new TextEncoder().encode(
            sseFrame('response.output_text.delta', {
              type: 'response.output_text.delta',
              delta: 'Part 1',
            }),
          ),
        );
      },
      cancel() {
        streamCancelled = true;
      },
    });

    const mockFetch: typeof fetch = async () =>
      new Response(hangingStream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });

    const seenDeltas: string[] = [];
    const promise = streamOpenAIResponses(
      {
        apiKey: 'sk-abort',
        input: 'Stream forever',
        signal: controller.signal,
        onEvent: (ev) => {
          if (ev.type === 'text_delta') {
            seenDeltas.push(ev.delta);
            controller.abort(new DOMException('User cancelled', 'AbortError'));
          }
        },
      },
      mockFetch,
    );

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(seenDeltas).toEqual(['Part 1']);
    expect(streamCancelled).toBe(true);
    expect(hangingStream.locked).toBe(false);
  });

  it('propagates HTTP errors, response.failed, and stream error events without emitting done', async () => {
    const httpFailFetch: typeof fetch = async () =>
      new Response('{"error":{"message":"Rate limit exceeded"}}', { status: 429 });

    await expect(
      streamOpenAIResponses({ apiKey: 'sk-err', input: 'hi' }, httpFailFetch),
    ).rejects.toThrow(/HTTP 429.*Rate limit exceeded/);

    const failedEvents: StreamChatEvent[] = [];
    const failedFetch: typeof fetch = async () =>
      new Response(
        streamFromChunks(
          splitBytes(
            sseFrame('response.failed', {
              type: 'response.failed',
              response: { error: { code: 'server_error', message: 'Backend overloaded' } },
            }),
            32,
          ),
        ),
        { status: 200 },
      );

    await expect(
      streamOpenAIResponses(
        { apiKey: 'sk-err', input: 'hi', onEvent: (e) => failedEvents.push(e) },
        failedFetch,
      ),
    ).rejects.toThrow(/OpenAI response failed: Backend overloaded \(server_error\)/);
    expect(failedEvents.some((e) => e.type === 'done')).toBe(false);

    const streamErrFetch: typeof fetch = async () =>
      new Response(
        streamFromChunks(
          splitBytes(
            sseFrame('error', {
              type: 'error',
              error: { code: 'invalid_request_error', message: 'Bad tool schema' },
            }),
            32,
          ),
        ),
        { status: 200 },
      );

    await expect(
      streamOpenAIResponses({ apiKey: 'sk-err', input: 'hi' }, streamErrFetch),
    ).rejects.toThrow(/OpenAI stream error: Bad tool schema \(invalid_request_error\)/);
  });

  it('wires runtime.models.streamChat with runtime OpenAI credentials and config', async () => {
    const cfgDir = makeTempDir('leclicky-stream-rt-');
    fs.writeFileSync(path.join(cfgDir, '.env'), 'OPENAI_API_KEY=sk-from-shared-env\n');

    let capturedAuth: string | null = null;
    let capturedUrl = '';
    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedAuth = new Headers(init?.headers).get('authorization');
      const sse =
        sseFrame('response.created', { type: 'response.created', response: { id: 'resp_rt', model: 'gpt-6-luna' } }) +
        sseFrame('response.output_text.delta', { type: 'response.output_text.delta', delta: 'Salut!' }) +
        sseFrame('response.completed', { type: 'response.completed', response: { id: 'resp_rt', model: 'gpt-6-luna' } });
      return new Response(streamFromChunks(splitBytes(sse, 20)), { status: 200 });
    };

    const prevKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      const runtime = createLeClickyRuntime({
        configDir: cfgDir,
        openai: { baseUrl: 'https://proxy.example/v1' },
        fetchImpl: mockFetch,
      });

      const res = await runtime.models.streamChat({ input: 'Hello' });
      expect(capturedAuth).toBe('Bearer sk-from-shared-env');
      expect(capturedUrl).toBe('https://proxy.example/v1/responses');
      expect(res.text).toBe('Salut!');
      expect(res.responseId).toBe('resp_rt');
      expect(res.model).toBe('gpt-6-luna');
    } finally {
      if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
    }
  });
});

describe('@leclicky/server mintRealtimeSession model override', () => {
  it('supports default and eco realtime model overrides and rejects invalid models', async () => {
    const { config } = resolveServerConfig({
      configDir: makeTempDir('leclicky-rt-model-'),
      openai: { apiKey: 'sk-rt-key', mock: false },
    });

    const sentModels: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { session?: { model?: string } };
      sentModels.push(String(body.session?.model ?? ''));
      return Response.json({ value: 'ek_secret', expires_at: 1_900_000_000 });
    };

    const def = await mintRealtimeSession(config.openai, {}, mockFetch);
    expect(def.model).toBe('gpt-realtime-2.1');

    const mini = await mintRealtimeSession(config.openai, { model: 'gpt-realtime-2.1-mini' }, mockFetch);
    expect(mini.model).toBe('gpt-realtime-2.1-mini');

    const future = await mintRealtimeSession(config.openai, { model: 'gpt-realtime-2.2-preview' }, mockFetch);
    expect(future.model).toBe('gpt-realtime-2.2-preview');

    expect(sentModels).toEqual(['gpt-realtime-2.1', 'gpt-realtime-2.1-mini', 'gpt-realtime-2.2-preview']);

    expect(OPENAI_REALTIME_MODELS).toContain('gpt-realtime-2.1');
    expect(OPENAI_REALTIME_MODELS).toContain('gpt-realtime-2.1-mini');
    expect(isValidRealtimeModel('gpt-realtime-2.1-mini')).toBe(true);
    expect(isValidRealtimeModel('gpt-4.1-mini')).toBe(false);

    for (const badModel of ['gpt-4.1-mini', '../etc/passwd', 'gpt-realtime-2.1; rm -rf', 'gpt-realtime with spaces']) {
      await expect(
        mintRealtimeSession(config.openai, { model: badModel }, mockFetch),
      ).rejects.toThrow(/Invalid OpenAI Realtime model/);
    }
  });
});
