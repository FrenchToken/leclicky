// Pure OpenAI Realtime WebRTC event mapping and client event builders.
// Browser-safe (no Node imports): used by audio-renderer.ts, realtime.ts, and unit tests.

import type { ToolSpec, VoiceEvent, VoiceMode } from '../../shared/contracts.js';

// ── IPC message protocol between main and hidden audio renderer ──

export type AudioToRendererMessage =
  | {
      type: 'connect';
      clientSecret: string;
      callsUrl: string;
      model: string;
      voice?: string;
      instructions: string;
      mode: VoiceMode;
      tools: ToolSpec[];
    }
  | { type: 'disconnect' }
  | { type: 'start-talking' }
  | { type: 'stop-talking' }
  | { type: 'tool-output'; callId: string; output: Record<string, unknown>; triggerResponse?: boolean }
  | { type: 'send-text'; text: string }
  | { type: 'speak-ack'; text: string }
  | { type: 'interrupt'; itemId?: string; playedMs: number };

export type AudioFromRendererMessage =
  | { type: 'voice-event'; event: VoiceEvent }
  | { type: 'connect-result'; ok: boolean; error?: string }
  | { type: 'mic-level'; level: number };

// ── Outgoing OpenAI Realtime data-channel events ─────────────────

export interface RealtimeClientEvent {
  type: string;
  [key: string]: unknown;
}

export function buildTurnDetection(mode: VoiceMode): Record<string, unknown> | null {
  return mode === 'hands-free' ? { type: 'semantic_vad' } : null;
}

export function buildSessionUpdateEvent(opts: {
  instructions: string;
  mode: VoiceMode;
  voice?: string;
  tools: ToolSpec[];
}): RealtimeClientEvent {
  const turnDetection = buildTurnDetection(opts.mode);
  const tools = opts.tools.map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));

  const session: Record<string, unknown> = {
    type: 'realtime',
    instructions: opts.instructions,
    tools,
    audio: {
      input: {
        turn_detection: turnDetection,
      },
      ...(opts.voice ? { output: { voice: opts.voice } } : {}),
    },
  };

  return { type: 'session.update', session };
}

/** Toggle mode stop-talking: commit buffered user audio and request a response. */
export function buildStopTalkingEvents(): RealtimeClientEvent[] {
  return [{ type: 'input_audio_buffer.commit' }, { type: 'response.create' }];
}

/**
 * D9 WebRTC manual interruption:
 * - send `response.cancel` if a response is active
 * - send `output_audio_buffer.clear` if playback is ongoing
 * - NEVER send `conversation.item.truncate` on WebRTC (clearing already truncates)
 */
export function buildWebRtcInterruptEvents(state: {
  responseActive: boolean;
  audioPlaying: boolean;
}): RealtimeClientEvent[] {
  const events: RealtimeClientEvent[] = [];
  if (state.responseActive) events.push({ type: 'response.cancel' });
  if (state.audioPlaying) events.push({ type: 'output_audio_buffer.clear' });
  return events;
}

export function buildToolOutputEvents(
  callId: string,
  output: Record<string, unknown>,
  triggerResponse = true,
): RealtimeClientEvent[] {
  const events: RealtimeClientEvent[] = [
    {
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: JSON.stringify(output),
      },
    },
  ];
  if (triggerResponse) {
    events.push({ type: 'response.create' });
  }
  return events;
}

/** D8: short out-of-band spoken acknowledgement when thinking exceeds 1.2 s. */
export function buildSpeakAckEvent(text: string): RealtimeClientEvent {
  return {
    type: 'response.create',
    response: {
      conversation: 'none',
      instructions: `Say only this short acknowledgement in a calm, brief tone without calling any tools: "${text}"`,
    },
  };
}

export function buildSendTextEvents(text: string): RealtimeClientEvent[] {
  return [
    {
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text }],
      },
    },
    { type: 'response.create' },
  ];
}

// ── Incoming OpenAI Realtime server event mapper ─────────────────

export interface RealtimeServerEvent {
  type: string;
  [key: string]: unknown;
}

export interface RealtimeMapperState {
  readyEmitted: boolean;
  responseActive: boolean;
  audioPlaying: boolean;
  currentResponseId?: string;
  currentItemId?: string;
}

export class RealtimeEventMapper {
  private readonly now: () => number;
  private state: RealtimeMapperState = {
    readyEmitted: false,
    responseActive: false,
    audioPlaying: false,
  };

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  getState(): Readonly<RealtimeMapperState> {
    return { ...this.state };
  }

  reset(): void {
    this.state = {
      readyEmitted: false,
      responseActive: false,
      audioPlaying: false,
    };
  }

  map(raw: unknown): VoiceEvent[] {
    if (!raw || typeof raw !== 'object') return [];
    const msg = raw as RealtimeServerEvent;
    if (typeof msg.type !== 'string') return [];

    const tsMs = this.now();
    switch (msg.type) {
      case 'session.created': {
        if (this.state.readyEmitted) return [];
        this.state.readyEmitted = true;
        return [{ type: 'session.ready', tsMs }];
      }

      case 'input_audio_buffer.speech_started':
        return [{ type: 'user.speech_started', tsMs }];

      case 'input_audio_buffer.speech_stopped':
        return [{ type: 'user.speech_stopped', tsMs }];

      case 'conversation.item.input_audio_transcription.delta': {
        const text = typeof msg['delta'] === 'string' ? msg['delta'] : '';
        if (!text) return [];
        return [{ type: 'user.transcript', text, final: false, tsMs }];
      }

      case 'conversation.item.input_audio_transcription.completed': {
        const text = typeof msg['transcript'] === 'string' ? msg['transcript'] : '';
        return [{ type: 'user.transcript', text, final: true, tsMs }];
      }

      case 'response.created': {
        const resp = msg['response'] as Record<string, unknown> | undefined;
        this.state.responseActive = true;
        this.state.currentResponseId = typeof resp?.['id'] === 'string' ? resp['id'] : undefined;
        return [];
      }

      case 'response.output_item.added': {
        const item = msg['item'] as Record<string, unknown> | undefined;
        if (typeof item?.['id'] === 'string') {
          this.state.currentItemId = item['id'];
        }
        return [];
      }

      case 'output_audio_buffer.started': {
        const itemId = this.resolveItemId(msg);
        this.state.audioPlaying = true;
        return [{ type: 'assistant.audio_started', itemId, tsMs }];
      }

      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared': {
        const wasPlaying = this.state.audioPlaying;
        const itemId = this.resolveItemId(msg);
        this.state.audioPlaying = false;
        if (!wasPlaying && msg.type === 'output_audio_buffer.cleared') return [];
        return [{ type: 'assistant.audio_done', itemId, tsMs }];
      }

      case 'response.audio_transcript.delta':
      case 'response.output_audio_transcript.delta':
      case 'response.text.delta':
      case 'response.output_text.delta': {
        const delta = typeof msg['delta'] === 'string' ? msg['delta'] : '';
        if (!delta) return [];
        const itemId = this.resolveItemId(msg);
        return [{ type: 'assistant.text_delta', itemId, delta, tsMs }];
      }

      case 'response.function_call_arguments.done': {
        const callId = typeof msg['call_id'] === 'string' ? msg['call_id'] : this.resolveItemId(msg);
        const name = typeof msg['name'] === 'string' ? msg['name'] : '';
        const rawArgs = msg['arguments'];
        if (!name) {
          return [
            {
              type: 'error',
              code: 'malformed_tool_call',
              message: 'Function call missing name',
              recoverable: true,
              tsMs,
            },
          ];
        }
        let args: Record<string, unknown> = {};
        if (typeof rawArgs === 'string' && rawArgs.trim().length > 0) {
          try {
            const parsed: unknown = JSON.parse(rawArgs);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              args = parsed as Record<string, unknown>;
            } else {
              return [
                {
                  type: 'error',
                  code: 'malformed_tool_args',
                  message: `Tool "${name}" arguments must be a JSON object`,
                  recoverable: true,
                  tsMs,
                },
              ];
            }
          } catch (e) {
            return [
              {
                type: 'error',
                code: 'malformed_tool_args',
                message: `Failed to parse tool "${name}" arguments: ${(e as Error).message}`,
                recoverable: true,
                tsMs,
              },
            ];
          }
        } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
          args = rawArgs as Record<string, unknown>;
        }
        return [{ type: 'assistant.tool_call', callId, name, args, tsMs }];
      }

      case 'response.done': {
        const resp = msg['response'] as Record<string, unknown> | undefined;
        const rawStatus = typeof resp?.['status'] === 'string' ? resp['status'] : 'completed';
        const status: 'completed' | 'cancelled' =
          rawStatus === 'cancelled' || rawStatus === 'incomplete' ? 'cancelled' : 'completed';
        const itemId = this.resolveItemId(msg, resp);
        this.state.responseActive = false;
        this.state.currentResponseId = undefined;
        return [{ type: 'assistant.response_done', itemId, status, tsMs }];
      }

      case 'error': {
        const err = msg['error'] as Record<string, unknown> | undefined;
        const code = typeof err?.['code'] === 'string' ? err['code'] : 'realtime_error';
        const message =
          typeof err?.['message'] === 'string' ? err['message'] : 'OpenAI Realtime server error';
        return [{ type: 'error', code, message, recoverable: true, tsMs }];
      }

      default:
        return [];
    }
  }

  private resolveItemId(msg: RealtimeServerEvent, resp?: Record<string, unknown>): string {
    if (typeof msg['item_id'] === 'string' && msg['item_id']) return msg['item_id'];
    if (typeof msg['response_id'] === 'string' && msg['response_id']) return msg['response_id'];
    if (typeof resp?.['id'] === 'string' && resp['id']) return resp['id'];
    return this.state.currentItemId ?? this.state.currentResponseId ?? 'oai_item';
  }
}
