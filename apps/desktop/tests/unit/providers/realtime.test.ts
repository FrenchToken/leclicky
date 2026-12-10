import { describe, expect, it } from 'vitest';
import type { VoiceEvent } from '../../../src/shared/contracts';
import {
  OpenAIRealtimeProvider,
  ProviderError,
  RealtimeEventMapper,
  buildSendTextEvents,
  buildSessionUpdateEvent,
  buildSpeakAckEvent,
  buildStopTalkingEvents,
  buildToolOutputEvents,
  buildWebRtcInterruptEvents,
  type AudioFromRendererMessage,
  type AudioRendererBridge,
  type AudioToRendererMessage,
} from '../../../src/providers';

describe('OpenAI Realtime event mapping & WebRTC protocol (D8, D9)', () => {
  it('maps server events into canonical VoiceEvents', () => {
    let t = 5000;
    const mapper = new RealtimeEventMapper(() => (t += 10));

    expect(mapper.map({ type: 'session.created' })).toEqual([{ type: 'session.ready', tsMs: 5010 }]);
    // Second session.created is deduplicated.
    expect(mapper.map({ type: 'session.created' })).toEqual([]);

    expect(mapper.map({ type: 'input_audio_buffer.speech_started' })).toEqual([
      { type: 'user.speech_started', tsMs: 5030 },
    ]);
    expect(
      mapper.map({ type: 'conversation.item.input_audio_transcription.delta', delta: 'montre' }),
    ).toEqual([{ type: 'user.transcript', text: 'montre', final: false, tsMs: 5040 }]);
    expect(
      mapper.map({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'montre le gradient',
      }),
    ).toEqual([{ type: 'user.transcript', text: 'montre le gradient', final: true, tsMs: 5050 }]);
    expect(mapper.map({ type: 'input_audio_buffer.speech_stopped' })).toEqual([
      { type: 'user.speech_stopped', tsMs: 5060 },
    ]);

    expect(mapper.map({ type: 'response.created', response: { id: 'resp_1' } })).toEqual([]);
    expect(mapper.map({ type: 'response.output_item.added', item: { id: 'item_1' } })).toEqual([]);
    expect(mapper.getState().responseActive).toBe(true);

    expect(mapper.map({ type: 'output_audio_buffer.started' })).toEqual([
      { type: 'assistant.audio_started', itemId: 'item_1', tsMs: 5090 },
    ]);
    expect(mapper.getState().audioPlaying).toBe(true);

    expect(
      mapper.map({
        type: 'response.output_audio_transcript.delta',
        item_id: 'item_1',
        delta: 'Regarde ici.',
      }),
    ).toEqual([{ type: 'assistant.text_delta', itemId: 'item_1', delta: 'Regarde ici.', tsMs: 5100 }]);

    expect(
      mapper.map({
        type: 'response.function_call_arguments.done',
        call_id: 'call_42',
        name: 'circle',
        arguments: JSON.stringify({ target: 'gradient' }),
      }),
    ).toEqual([
      {
        type: 'assistant.tool_call',
        callId: 'call_42',
        name: 'circle',
        args: { target: 'gradient' },
        tsMs: 5110,
      },
    ]);

    expect(mapper.map({ type: 'output_audio_buffer.stopped' })).toEqual([
      { type: 'assistant.audio_done', itemId: 'item_1', tsMs: 5120 },
    ]);
    expect(mapper.getState().audioPlaying).toBe(false);

    expect(mapper.map({ type: 'response.done', response: { id: 'resp_1', status: 'completed' } })).toEqual([
      { type: 'assistant.response_done', itemId: 'resp_1', status: 'completed', tsMs: 5130 },
    ]);
    expect(mapper.getState().responseActive).toBe(false);
  });

  it('maps cancelled responses and malformed tool arguments safely without throwing', () => {
    const mapper = new RealtimeEventMapper(() => 9000);
    const badArgs = mapper.map({
      type: 'response.function_call_arguments.done',
      call_id: 'call_bad',
      name: 'circle',
      arguments: '{not-json',
    });
    expect(badArgs[0]?.type).toBe('error');

    const cancelled = mapper.map({
      type: 'response.done',
      response: { id: 'resp_2', status: 'cancelled' },
    });
    expect(cancelled).toEqual([
      { type: 'assistant.response_done', itemId: 'resp_2', status: 'cancelled', tsMs: 9000 },
    ]);
  });

  it('builds toggle vs hands-free session updates, optional response.create, speakAck and D9 WebRTC interrupts (never truncate)', () => {
    const toggleUpdate = buildSessionUpdateEvent({
      instructions: 'Be concise.',
      mode: 'toggle',
      voice: 'marin',
      tools: [{ name: 'circle', description: 'Circle target', parameters: { type: 'object' } }],
    });
    expect((toggleUpdate['session'] as any).audio.input.turn_detection).toBeNull();

    const handsFreeUpdate = buildSessionUpdateEvent({
      instructions: 'Be concise.',
      mode: 'hands-free',
      tools: [],
    });
    expect((handsFreeUpdate['session'] as any).audio.input.turn_detection).toEqual({
      type: 'semantic_vad',
    });

    expect(buildStopTalkingEvents().map((e) => e.type)).toEqual([
      'input_audio_buffer.commit',
      'response.create',
    ]);

    const interruptBoth = buildWebRtcInterruptEvents({ responseActive: true, audioPlaying: true });
    expect(interruptBoth.map((e) => e.type)).toEqual(['response.cancel', 'output_audio_buffer.clear']);
    expect(interruptBoth.some((e) => e.type === 'conversation.item.truncate')).toBe(false);

    expect(buildWebRtcInterruptEvents({ responseActive: false, audioPlaying: false })).toEqual([]);
    expect(buildToolOutputEvents('c1', { ok: true }).map((e) => e.type)).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
    expect(buildToolOutputEvents('c1', { ok: false, reason: 'cancelled' }, false).map((e) => e.type)).toEqual([
      'conversation.item.create',
    ]);
    const ack = buildSpeakAckEvent('Looking closely…');
    expect(ack.type).toBe('response.create');
    expect((ack['response'] as any).conversation).toBe('none');
    expect(buildSendTextEvents('bonjour').map((e) => e.type)).toEqual([
      'conversation.item.create',
      'response.create',
    ]);
  });

  it('mints an ephemeral secret in main and never sends the API key to the audio renderer', async () => {
    const sentToRenderer: AudioToRendererMessage[] = [];
    let fromRendererCb: ((msg: AudioFromRendererMessage) => void) | null = null;
    const bridge: AudioRendererBridge = {
      ensureWindow: async () => undefined,
      send: (msg) => {
        const typed = msg as AudioToRendererMessage;
        sentToRenderer.push(typed);
        if (typed.type === 'connect') {
          queueMicrotask(() => {
            fromRendererCb?.({ type: 'connect-result', ok: true });
            fromRendererCb?.({ type: 'voice-event', event: { type: 'session.ready', tsMs: 1234 } });
          });
        }
      },
      onMessage: (cb) => {
        fromRendererCb = cb;
        return () => {
          fromRendererCb = null;
        };
      },
    };

    const fetchCalls: Array<{ url: string; auth: string | null }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      fetchCalls.push({ url: String(input), auth: headers.get('Authorization') });
      return new Response(JSON.stringify({ value: 'ek_ephemeral_secret_999' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const provider = new OpenAIRealtimeProvider({
      apiKey: 'test-value',
      model: 'gpt-realtime',
      voice: 'marin',
      bridge,
      fetchImpl: fakeFetch,
    });

    const received: VoiceEvent[] = [];
    provider.onEvent((e) => received.push(e));

    await provider.connect({
      model: 'gpt-realtime',
      instructions: 'Tutor instructions',
      mode: 'toggle',
      tools: [],
    });

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe('https://api.openai.com/v1/realtime/client_secrets');
    expect(fetchCalls[0]?.auth).toBe('Bearer test-value');

    const connectMsg = sentToRenderer.find((m) => m.type === 'connect');
    expect(connectMsg?.type).toBe('connect');
    if (connectMsg?.type === 'connect') {
      expect(connectMsg.clientSecret).toBe('ek_ephemeral_secret_999');
      expect(connectMsg.callsUrl).toBe('https://api.openai.com/v1/realtime/calls');
      expect(JSON.stringify(connectMsg)).not.toContain('test-value');
    }

    await provider.startTalking();
    await provider.stopTalking();
    await provider.sendToolOutput('c1', { ok: false, reason: 'cancelled' }, { triggerResponse: false });
    await provider.speakAck('Looking closely…');
    await provider.interrupt({ playedMs: 420 });
    await provider.disconnect();

    expect(sentToRenderer.map((m) => m.type)).toEqual([
      'connect',
      'start-talking',
      'stop-talking',
      'tool-output',
      'speak-ack',
      'interrupt',
      'disconnect',
    ]);
    const toolOutMsg = sentToRenderer.find((m) => m.type === 'tool-output');
    if (toolOutMsg?.type === 'tool-output') {
      expect(toolOutMsg.triggerResponse).toBe(false);
    }
    expect(received).toContainEqual({ type: 'session.ready', tsMs: 1234 });
  });

  it('throws a typed ProviderError if client_secrets minting fails', async () => {
    const bridge: AudioRendererBridge = {
      ensureWindow: async () => undefined,
      send: () => undefined,
      onMessage: () => () => undefined,
    };
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });

    const provider = new OpenAIRealtimeProvider({
      apiKey: 'test-value',
      bridge,
      fetchImpl: fakeFetch,
    });

    await expect(
      provider.connect({ model: 'gpt-realtime', instructions: '', mode: 'toggle', tools: [] }),
    ).rejects.toBeInstanceOf(ProviderError);
  });
});
