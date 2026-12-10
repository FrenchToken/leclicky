// OpenSourceVLLMProvider (grounder: Qwen3-VL xyxy-norm1000 via OpenAI-compatible vLLM)
// and VLLMOmniVoiceProvider (voice half 'vllm-omni': half-duplex text skeleton, duplex=false).
// SPEC §H, D13.

import type {
  BboxConvention,
  GroundingRequest,
  GroundingResult,
  VisionGrounder,
  VoiceCapabilities,
  VoiceEvent,
  VoiceProvider,
  VoiceSessionConfig,
} from '../shared/contracts';
import { newId } from '../shared/ids';
import { isAbortError } from './errors';
import { VLMGrounderProvider } from './vlm';

export const DEFAULT_VLLM_BASE_URL = 'http://127.0.0.1:8000/v1';
export const DEFAULT_VLLM_GROUNDER_MODEL = 'Qwen/Qwen3-VL-8B-Instruct';
export const DEFAULT_VLLM_OMNI_MODEL = 'Qwen/Qwen3-Omni-30B-A3B-Instruct';

export interface OpenSourceVLLMProviderOptions {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  bboxConvention?: BboxConvention;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * Vision grounder targeting a local or self-hosted vLLM OpenAI-compatible endpoint.
 * Qwen3-VL is pinned to `xyxy-norm1000` by default (D13).
 */
export class OpenSourceVLLMProvider implements VisionGrounder {
  readonly id = 'vllm';
  readonly bboxConvention: BboxConvention;
  private readonly inner: VLMGrounderProvider;

  constructor(opts: OpenSourceVLLMProviderOptions = {}) {
    this.bboxConvention = opts.bboxConvention ?? 'xyxy-norm1000';
    this.inner = new VLMGrounderProvider({
      id: this.id,
      api: 'openai-chat',
      baseUrl: opts.baseUrl ?? DEFAULT_VLLM_BASE_URL,
      model: opts.model ?? DEFAULT_VLLM_GROUNDER_MODEL,
      apiKey: opts.apiKey,
      bboxConvention: this.bboxConvention,
      fetchImpl: opts.fetchImpl,
      now: opts.now,
    });
  }

  ground(req: GroundingRequest, signal: AbortSignal): Promise<GroundingResult> {
    return this.inner.ground(req, signal);
  }
}

export interface VLLMOmniVoiceOptions {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * Half-duplex text skeleton for Qwen3-Omni via vLLM OpenAI-compatible chat/completions (SPEC §B, §H).
 * Audio streaming is V1.1; `capabilities.duplex = false` and `vad = 'none'`.
 */
export class VLLMOmniVoiceProvider implements VoiceProvider {
  readonly id = 'vllm-omni';
  readonly capabilities: VoiceCapabilities = {
    duplex: false,
    vad: 'none',
    toolCalls: false,
    audioIn: 'none',
    audioOut: 'none',
    truncation: false,
  };

  private readonly baseUrl: string;
  private readonly defaultModel: string;
  private readonly apiKey?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  private readonly listeners = new Set<(e: VoiceEvent) => void>();
  private config: VoiceSessionConfig | null = null;
  private history: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];
  private activeAbort: { itemId: string; controller: AbortController } | null = null;

  constructor(opts: VLLMOmniVoiceOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_VLLM_BASE_URL).replace(/\/$/, '');
    this.defaultModel = opts.model ?? DEFAULT_VLLM_OMNI_MODEL;
    this.apiKey = opts.apiKey;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.now = opts.now ?? (() => Date.now());
  }

  onEvent(listener: (e: VoiceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async connect(config: VoiceSessionConfig): Promise<void> {
    this.config = config;
    this.history = config.instructions ? [{ role: 'system', content: config.instructions }] : [];
    this.emit({ type: 'session.ready', tsMs: this.now() });
  }

  async disconnect(): Promise<void> {
    if (this.activeAbort) {
      this.activeAbort.controller.abort();
      this.activeAbort = null;
    }
    this.config = null;
    this.history = [];
  }

  async startTalking(): Promise<void> {
    this.emit({ type: 'user.speech_started', tsMs: this.now() });
  }

  async stopTalking(): Promise<void> {
    this.emit({ type: 'user.speech_stopped', tsMs: this.now() });
  }

  async sendToolOutput(callId: string, output: Record<string, unknown>): Promise<void> {
    this.history.push({
      role: 'user',
      content: `[tool_output ${callId}] ${JSON.stringify(output)}`,
    });
  }

  async sendText(text: string): Promise<void> {
    this.emit({ type: 'user.transcript', text, final: true, tsMs: this.now() });
    this.history.push({ role: 'user', content: text });

    const itemId = newId('vllm');
    const controller = new AbortController();
    this.activeAbort = { itemId, controller };

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers['Authorization'] = `Bearer ${this.apiKey}`;

    const model = this.config?.model || this.defaultModel;
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, messages: this.history }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        this.emit({
          type: 'error',
          code: `http_${res.status}`,
          message: `vLLM omni returned HTTP ${res.status}: ${detail.slice(0, 160)}`,
          recoverable: true,
          tsMs: this.now(),
        });
        return;
      }

      const json = (await res.json()) as Record<string, unknown>;
      const choices = json['choices'];
      const first = Array.isArray(choices) ? (choices[0] as Record<string, unknown> | undefined) : undefined;
      const msg = first?.['message'] as Record<string, unknown> | undefined;
      const reply = typeof msg?.['content'] === 'string' ? msg['content'] : '';

      if (controller.signal.aborted) return;

      this.history.push({ role: 'assistant', content: reply });
      const ts = this.now();
      this.emit({ type: 'assistant.audio_started', itemId, tsMs: ts });
      if (reply) {
        this.emit({ type: 'assistant.text_delta', itemId, delta: reply, tsMs: ts });
      }
      this.emit({ type: 'assistant.audio_done', itemId, tsMs: this.now() });
      this.emit({ type: 'assistant.response_done', itemId, status: 'completed', tsMs: this.now() });
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) return;
      this.emit({
        type: 'error',
        code: 'network_error',
        message: `vLLM omni request failed: ${(err as Error).message}`,
        recoverable: true,
        tsMs: this.now(),
      });
    } finally {
      if (this.activeAbort?.itemId === itemId) {
        this.activeAbort = null;
      }
    }
  }

  async interrupt(p: { itemId?: string; playedMs: number }): Promise<void> {
    if (!this.activeAbort) return;
    if (p.itemId && p.itemId !== this.activeAbort.itemId) return;
    const { itemId, controller } = this.activeAbort;
    this.activeAbort = null;
    controller.abort();
    this.emit({
      type: 'assistant.response_done',
      itemId,
      status: 'cancelled',
      tsMs: this.now(),
    });
  }

  private emit(event: VoiceEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
