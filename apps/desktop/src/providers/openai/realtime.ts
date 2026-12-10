// Main-process OpenAIRealtimeProvider (SPEC §H, D8, D9).
// Mints ephemeral client secrets in main (API key never leaves main) and bridges WebRTC control
// and VoiceEvents through AudioRendererBridge.

import type {
  VoiceCapabilities,
  VoiceEvent,
  VoiceProvider,
  VoiceSessionConfig,
} from '../../shared/contracts';
import type { AudioRendererBridge } from '../index';
import { ProviderError } from '../errors';
import {
  buildTurnDetection,
  type AudioFromRendererMessage,
  type AudioToRendererMessage,
} from './events';

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-realtime';

export interface OpenAIRealtimeProviderOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  voice?: string;
  bridge: AudioRendererBridge;
  fetchImpl?: typeof fetch;
}

export class OpenAIRealtimeProvider implements VoiceProvider {
  readonly id = 'openai-realtime';
  readonly capabilities: VoiceCapabilities = {
    duplex: true,
    vad: 'server',
    toolCalls: true,
    audioIn: 'webrtc',
    audioOut: 'webrtc',
    truncation: true,
  };

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly defaultModel: string;
  private readonly defaultVoice?: string;
  private readonly bridge: AudioRendererBridge;
  private readonly fetchImpl: typeof fetch;

  private readonly listeners = new Set<(e: VoiceEvent) => void>();
  private unsubscribeBridge: (() => void) | null = null;
  private pendingConnect: { resolve: () => void; reject: (err: Error) => void } | null = null;
  private connected = false;

  constructor(opts: OpenAIRealtimeProviderOptions) {
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    this.defaultModel = opts.model ?? DEFAULT_MODEL;
    this.defaultVoice = opts.voice;
    this.bridge = opts.bridge;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  }

  onEvent(listener: (e: VoiceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async connect(config: VoiceSessionConfig): Promise<void> {
    if (!this.apiKey) {
      throw new ProviderError({
        code: 'missing_key',
        providerId: this.id,
        message: 'OPENAI_API_KEY is required for OpenAIRealtimeProvider',
        recoverable: false,
      });
    }

    await this.bridge.ensureWindow();
    this.attachBridgeListener();

    const model = config.model || this.defaultModel;
    const voice = config.voice ?? this.defaultVoice;
    const clientSecret = await this.mintClientSecret({
      model,
      voice,
      instructions: config.instructions,
      mode: config.mode,
      tools: config.tools,
    });

    const callsUrl = `${this.baseUrl}/realtime/calls`;

    const connectPromise = new Promise<void>((resolve, reject) => {
      this.pendingConnect = { resolve, reject };
    });

    this.sendToRenderer({
      type: 'connect',
      clientSecret,
      callsUrl,
      model,
      voice,
      instructions: config.instructions,
      mode: config.mode,
      tools: config.tools,
    });

    await connectPromise;
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    if (this.pendingConnect) {
      this.pendingConnect.reject(
        new ProviderError({
          code: 'aborted',
          providerId: this.id,
          message: 'Disconnected before WebRTC connect completed',
        }),
      );
      this.pendingConnect = null;
    }
    this.sendToRenderer({ type: 'disconnect' });
    if (this.unsubscribeBridge) {
      this.unsubscribeBridge();
      this.unsubscribeBridge = null;
    }
  }

  async startTalking(): Promise<void> {
    this.ensureConnected();
    this.sendToRenderer({ type: 'start-talking' });
  }

  async stopTalking(): Promise<void> {
    this.ensureConnected();
    this.sendToRenderer({ type: 'stop-talking' });
  }

  async sendToolOutput(
    callId: string,
    output: Record<string, unknown>,
    opts?: { triggerResponse?: boolean },
  ): Promise<void> {
    this.ensureConnected();
    this.sendToRenderer({
      type: 'tool-output',
      callId,
      output,
      ...(opts?.triggerResponse !== undefined ? { triggerResponse: opts.triggerResponse } : {}),
    });
  }

  async sendText(text: string): Promise<void> {
    this.ensureConnected();
    this.sendToRenderer({ type: 'send-text', text });
  }

  async interrupt(p: { itemId?: string; playedMs: number }): Promise<void> {
    if (!this.connected) return;
    this.sendToRenderer({ type: 'interrupt', itemId: p.itemId, playedMs: p.playedMs });
  }

  async speakAck(text: string): Promise<void> {
    if (!this.connected) return;
    this.sendToRenderer({ type: 'speak-ack', text });
  }

  /** Mints an ephemeral client secret via POST /v1/realtime/client_secrets (key stays in main). */
  async mintClientSecret(session: {
    model: string;
    voice?: string;
    instructions: string;
    mode: VoiceSessionConfig['mode'];
    tools: VoiceSessionConfig['tools'];
  }): Promise<string> {
    const url = `${this.baseUrl}/realtime/client_secrets`;
    const body = {
      session: {
        type: 'realtime',
        model: session.model,
        instructions: session.instructions,
        tools: session.tools.map((t) => ({
          type: 'function',
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
        audio: {
          input: {
            turn_detection: buildTurnDetection(session.mode),
          },
          ...(session.voice ? { output: { voice: session.voice } } : {}),
        },
      },
    };

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new ProviderError({
        code: 'network_error',
        providerId: this.id,
        message: `Failed to reach OpenAI client_secrets endpoint: ${(err as Error).message}`,
        cause: err,
      });
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new ProviderError({
        code: 'http_error',
        providerId: this.id,
        status: res.status,
        message: `OpenAI client_secrets returned HTTP ${res.status}: ${detail.slice(0, 200)}`,
      });
    }

    let json: unknown;
    try {
      json = await res.json();
    } catch (err) {
      throw new ProviderError({
        code: 'parse_error',
        providerId: this.id,
        message: 'Invalid JSON from OpenAI client_secrets endpoint',
        cause: err,
      });
    }

    const obj = json as Record<string, unknown> | null;
    const nested = obj?.['client_secret'] as Record<string, unknown> | undefined;
    const value =
      (typeof obj?.['value'] === 'string' && obj['value']) ||
      (typeof nested?.['value'] === 'string' && nested['value']) ||
      '';

    if (!value) {
      throw new ProviderError({
        code: 'parse_error',
        providerId: this.id,
        message: 'OpenAI client_secrets response did not contain a secret value',
      });
    }

    return value;
  }

  private attachBridgeListener(): void {
    if (this.unsubscribeBridge) return;
    this.unsubscribeBridge = this.bridge.onMessage((raw) => {
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as AudioFromRendererMessage;
      if (msg.type === 'connect-result') {
        const pending = this.pendingConnect;
        this.pendingConnect = null;
        if (!pending) return;
        if (msg.ok) {
          pending.resolve();
        } else {
          pending.reject(
            new ProviderError({
              code: 'network_error',
              providerId: this.id,
              message: msg.error ?? 'Audio renderer failed to establish WebRTC session',
            }),
          );
        }
        return;
      }

      if (msg.type === 'voice-event' && msg.event) {
        this.emit(msg.event);
      }
    });
  }

  private ensureConnected(): void {
    if (!this.connected) {
      throw new ProviderError({
        code: 'not_connected',
        providerId: this.id,
        message: 'OpenAIRealtimeProvider is not connected',
      });
    }
  }

  private sendToRenderer(msg: AudioToRendererMessage): void {
    this.bridge.send(msg);
  }

  private emit(event: VoiceEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
