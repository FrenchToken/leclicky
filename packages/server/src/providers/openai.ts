import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ModelRunRequest,
  ModelRunResult,
  OpenAIProviderConfig,
  RealtimeSessionRequest,
  RealtimeSessionResult,
  SpeakLang,
  SpeakRequest,
  StreamChatDoneEvent,
  StreamChatFunctionCall,
  StreamChatRequest,
  StreamChatResult,
  StreamChatUsage,
} from '../types.js';

/** Default fast interactive Responses model (benchmarked live for lowest TTFT + tool-calling latency). */
export const DEFAULT_STREAM_CHAT_MODEL = 'gpt-6-luna';

/** Canonical OpenAI Realtime models supported for voice/video WebRTC sessions. */
export const OPENAI_REALTIME_MODELS = [
  'gpt-realtime-2.1',
  'gpt-realtime-2.1-mini',
  'gpt-realtime',
  'gpt-realtime-mini',
  'gpt-4o-realtime-preview',
  'gpt-4o-mini-realtime-preview',
] as const;

export type KnownOpenAIRealtimeModel = (typeof OPENAI_REALTIME_MODELS)[number];

const KNOWN_REALTIME_MODEL_SET = new Set<string>(OPENAI_REALTIME_MODELS);
const SAFE_REALTIME_MODEL_RE = /^gpt-(?:realtime(?:-[a-z0-9._-]+)?|[a-z0-9._-]+-realtime(?:-[a-z0-9._-]+)?)$/i;

/**
 * Validates that a requested Realtime model override is either in the canonical allowlist
 * or matches a strict OpenAI Realtime model identifier pattern.
 */
export function isValidRealtimeModel(model: string): boolean {
  const trimmed = model.trim();
  if (!trimmed || trimmed.length > 80) return false;
  if (KNOWN_REALTIME_MODEL_SET.has(trimmed)) return true;
  return SAFE_REALTIME_MODEL_RE.test(trimmed);
}

function resolveRealtimeModel(requested: string | undefined, fallback: string): string {
  if (requested === undefined) return fallback;
  const trimmed = requested.trim();
  if (!trimmed) return fallback;
  if (!isValidRealtimeModel(trimmed)) {
    throw new Error(
      `Invalid OpenAI Realtime model "${trimmed}". Expected a supported realtime model (e.g. gpt-realtime-2.1 or gpt-realtime-2.1-mini).`,
    );
  }
  return trimmed;
}

const DEFAULT_SPEAK_INSTRUCTIONS: Record<SpeakLang, string> = {
  fr: "Parle en français, d'une voix chaleureuse, calme et naturelle, comme une personne bienveillante. Rythme posé, sans emphase.",
  en: 'Speak in English with a warm, calm, natural voice at a steady, conversational pace.',
  tr: 'Türkçe konuş. Sıcak, sakin ve doğal bir sesle, nazik bir insan gibi. Yavaş ve net.',
};

const MAX_TTS_CHARS = 1500;

export function detectSpeakLang(text: string, fallback: SpeakLang = 'fr'): SpeakLang {
  if (/[ğşıİçöüĞŞÇÖÜ]/.test(text) && /\b(ve|bir|için|ama|değil|ile|nasıl|nedir|evet|hayır)\b/i.test(text)) {
    return 'tr';
  }
  const enHits = (text.match(/\b(the|and|with|for|that|this|from|have|your|about|what)\b/gi) ?? []).length;
  const frHits = (text.match(/\b(le|la|les|des|une|pour|avec|dans|sur|vous|est|pas|qui)\b/gi) ?? []).length;
  if (enHits >= 2 && enHits > frHits) return 'en';
  if (frHits >= 1) return 'fr';
  return fallback;
}

export function plainForSpeech(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s{0,3}>(?![\s=]*[-+]?\d)\s?/gm, '')
    .replace(/[*_~#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function splitSpeechChunks(text: string, maxChars = MAX_TTS_CHARS): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const sentences = clean
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let current = '';
  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) chunks.push(trimmed);
    current = '';
  };
  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      flush();
      const words = sentence.split(/\s+/);
      let part = '';
      for (const word of words) {
        if (part && part.length + 1 + word.length > maxChars) {
          chunks.push(part);
          part = word;
        } else {
          part = part ? `${part} ${word}` : word;
        }
      }
      if (part) chunks.push(part);
      continue;
    }
    if (current && current.length + 1 + sentence.length > maxChars) {
      flush();
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  flush();
  return chunks;
}

function requireOpenAIKey(config: OpenAIProviderConfig, overrideKey?: string): string {
  const key = (overrideKey?.trim() || config.apiKey?.trim() || '');
  if (!key) {
    throw new Error('OpenAI API key is missing. Set OPENAI_API_KEY, pass openai.apiKey, or configure ~/.leclicky/.env.');
  }
  return key;
}

export function isOpenAIReady(config: OpenAIProviderConfig, overrideKey?: string): boolean {
  if (config.mock) return false;
  return Boolean(overrideKey?.trim() || config.apiKey?.trim());
}

/**
 * Mints a short-lived OpenAI Realtime ephemeral client secret (`POST /v1/realtime/client_secrets`).
 * Supports both voice-guide WebRTC (`mode: 'voice'`) and hands-free camera AR (`mode: 'video'`).
 */
export async function mintRealtimeSession(
  config: OpenAIProviderConfig,
  req: RealtimeSessionRequest = {},
  fetchImpl: typeof fetch = fetch,
): Promise<RealtimeSessionResult> {
  if (config.mock) {
    throw new Error('OpenAI Realtime is in mock mode.');
  }
  const apiKey = requireOpenAIKey(config, req.apiKey);
  const mode = req.mode ?? 'voice';
  const model = resolveRealtimeModel(req.model, config.realtimeModel);
  const voice = req.voice?.trim() || config.voice;
  const speed = req.speed ?? config.speed;
  const lang = req.language ?? 'fr';
  const transcribePrompt = req.transcribePrompt ?? config.transcribePrompt;
  const outputModalities = req.outputModalities ?? (mode === 'video' ? ['text'] : ['audio']);

  const defaultTurnDetection =
    mode === 'video'
      ? { type: 'server_vad', silence_duration_ms: 600, create_response: false, interrupt_response: true }
      : null;

  const configured: RealtimeSessionRequest['turnDetection'] =
    req.turnDetection !== undefined ? req.turnDetection : defaultTurnDetection;
  let turnDetection: Record<string, unknown> | null = null;
  if (configured !== null || (req.turnDetection !== null &&
      (req.createResponse !== undefined || req.interruptResponse !== undefined))) {
    const { createResponse = req.createResponse, interruptResponse = req.interruptResponse, ...wire } = configured ?? {};
    // Preserve native VAD fields and the push-to-talk null override.
    turnDetection = { type: 'server_vad', ...wire };
    if (createResponse !== undefined) turnDetection.create_response = createResponse;
    if (interruptResponse !== undefined) turnDetection.interrupt_response = interruptResponse;
  }

  const transcription: Record<string, unknown> = {
    model: config.transcribeModel,
    language: lang,
  };
  if (transcribePrompt) transcription.prompt = transcribePrompt;

  const audioInput: Record<string, unknown> = {
    turn_detection: turnDetection,
    transcription,
  };
  if (mode === 'video') {
    audioInput.noise_reduction = { type: 'near_field' };
  }

  const audio: Record<string, unknown> = { input: audioInput };
  if (outputModalities.includes('audio')) {
    audio.output = { voice, speed };
  }

  const sessionPayload: Record<string, unknown> = {
    type: 'realtime',
    model,
    instructions:
      req.instructions ??
      'You are LeClicky, a concise voice and screen guide. Answer naturally and briefly.',
    output_modalities: outputModalities,
    tools: req.tools ?? [],
    tool_choice: 'auto',
    audio,
  };

  const res = await fetchImpl(`${config.baseUrl}/realtime/client_secrets`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      expires_after: { anchor: 'created_at', seconds: req.expiresInSeconds ?? 600 },
      session: sessionPayload,
    }),
  });

  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`OpenAI realtime client_secrets HTTP ${res.status}: ${detail}`);
  }

  const json = (await res.json()) as {
    value?: string;
    expires_at?: number;
    client_secret?: { value?: string; expires_at?: number };
  };
  const clientSecret = json.value ?? json.client_secret?.value;
  const expiresAtEpoch = json.expires_at ?? json.client_secret?.expires_at;
  if (!clientSecret) {
    throw new Error('OpenAI realtime client_secrets returned no secret.');
  }

  return {
    clientSecret,
    expiresAt: new Date((expiresAtEpoch ?? Date.now() / 1000 + 600) * 1000).toISOString(),
    model,
    voice,
    callsUrl: `${config.baseUrl}/realtime/calls`,
  };
}

export { mintRealtimeSession as createOpenAIRealtimeSession };

export interface SpeakResponseResult {
  response: Response;
  cache: 'hit' | 'miss' | 'disabled';
  model: string;
  voice: string;
  lang: SpeakLang;
}

/**
 * Streams `audio/mpeg` from OpenAI TTS with optional SHA-256 disk cache.
 * Returns a standard Web `Response` ready to return from Next.js App Router, Hono, or Node HTTP.
 */
export async function speakText(
  config: OpenAIProviderConfig,
  req: SpeakRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<SpeakResponseResult> {
  const model = req.model?.trim() || config.ttsModel;
  const voice = req.voice?.trim() || config.voice;
  const cleanText = plainForSpeech(req.text);
  const lang: SpeakLang = req.lang ?? detectSpeakLang(cleanText, 'fr');

  if (!cleanText) {
    return {
      response: new Response(JSON.stringify({ error: 'missing text' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
      cache: 'disabled',
      model,
      voice,
      lang,
    };
  }

  const mockResponse = (reason: string): SpeakResponseResult => ({
    response: new Response(JSON.stringify({ mock: true, reason }), {
      status: 503,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    }),
    cache: 'disabled',
    model,
    voice,
    lang,
  });

  if (!isOpenAIReady(config, req.apiKey)) {
    return mockResponse('provider');
  }

  const apiKey = requireOpenAIKey(config, req.apiKey);
  const instructions = req.instructions ?? DEFAULT_SPEAK_INSTRUCTIONS[lang];
  const useCache = req.useCache !== false && Boolean(config.ttsCacheDir);

  const audioHeaders = (cache: 'hit' | 'miss' | 'disabled') => ({
    'Content-Type': 'audio/mpeg',
    'Cache-Control': 'private, max-age=86400',
    'X-Voice-Model': model,
    'X-Voice-Voice': voice,
    'X-Voice-Cache': cache,
  });

  let cacheFile = '';
  if (useCache && config.ttsCacheDir) {
    const key = crypto
      .createHash('sha256')
      .update(`${model}|${voice}|${lang}|${instructions}|${cleanText}`)
      .digest('hex')
      .slice(0, 32);
    cacheFile = path.join(config.ttsCacheDir, `${key}.mp3`);
    if (fs.existsSync(cacheFile)) {
      return {
        response: new Response(fs.readFileSync(cacheFile), {
          status: 200,
          headers: audioHeaders('hit'),
        }),
        cache: 'hit',
        model,
        voice,
        lang,
      };
    }
  }

  const textChunks = splitSpeechChunks(cleanText, MAX_TTS_CHARS);
  if (textChunks.length > 1) {
    const buffers: Buffer[] = [];
    for (const part of textChunks) {
      let partRes: Response;
      try {
        partRes = await fetchImpl(`${config.baseUrl}/audio/speech`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            voice,
            input: part,
            instructions,
            response_format: 'mp3',
          }),
        });
      } catch {
        return mockResponse('network');
      }
      if (!partRes.ok) {
        return mockResponse(`http ${partRes.status}`);
      }
      buffers.push(Buffer.from(await partRes.arrayBuffer()));
    }
    const merged = Buffer.concat(buffers);
    if (useCache && cacheFile) {
      try {
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
        const tmp = `${cacheFile}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, merged);
        fs.renameSync(tmp, cacheFile);
      } catch {
        // Ignore cache write errors
      }
    }
    return {
      response: new Response(merged, {
        status: 200,
        headers: audioHeaders(useCache && cacheFile ? 'miss' : 'disabled'),
      }),
      cache: useCache && cacheFile ? 'miss' : 'disabled',
      model,
      voice,
      lang,
    };
  }

  let upstream: Response;
  try {
    upstream = await fetchImpl(`${config.baseUrl}/audio/speech`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        voice,
        input: textChunks[0] ?? cleanText,
        instructions,
        response_format: 'mp3',
      }),
    });
  } catch {
    return mockResponse('network');
  }

  if (!upstream.ok || !upstream.body) {
    return mockResponse(`http ${upstream.status}`);
  }

  if (!useCache || !cacheFile) {
    return {
      response: new Response(upstream.body, {
        status: 200,
        headers: audioHeaders('disabled'),
      }),
      cache: 'disabled',
      model,
      voice,
      lang,
    };
  }

  const chunks: Uint8Array[] = [];
  const reader = upstream.body.getReader();
  const cacheDir = path.dirname(cacheFile);
  const stream = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          ctrl.close();
          try {
            fs.mkdirSync(cacheDir, { recursive: true });
            const tmp = `${cacheFile}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, Buffer.concat(chunks));
            fs.renameSync(tmp, cacheFile);
          } catch {
            // cache write is best effort
          }
          return;
        }
        chunks.push(value);
        ctrl.enqueue(value);
      } catch (err) {
        ctrl.error(err);
      }
    },
    cancel() {
      void reader.cancel();
    },
  });

  return {
    response: new Response(stream, { status: 200, headers: audioHeaders('miss') }),
    cache: 'miss',
    model,
    voice,
    lang,
  };
}

/**
 * Transcribes an audio Blob using `POST /v1/audio/transcriptions`.
 */
export async function transcribeAudio(
  config: OpenAIProviderConfig,
  file: Blob,
  opts: { filename?: string; language?: SpeakLang; prompt?: string; apiKey?: string } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const apiKey = requireOpenAIKey(config, opts.apiKey);
  const form = new FormData();
  form.append('file', file, opts.filename ?? 'audio.webm');
  form.append('model', config.transcribeModel);
  if (opts.language) form.append('language', opts.language);
  const prompt = opts.prompt ?? config.transcribePrompt;
  if (prompt) form.append('prompt', prompt);

  const res = await fetchImpl(`${config.baseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`OpenAI transcriptions HTTP ${res.status}: ${detail}`);
  }
  const json = (await res.json()) as { text?: string };
  return String(json.text ?? '').trim();
}

/**
 * Runs a text / multimodal / web-search prompt via OpenAI Responses API (`POST /v1/responses`).
 */
export async function runOpenAIResponses(
  config: OpenAIProviderConfig,
  req: ModelRunRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<ModelRunResult> {
  const startedAt = Date.now();
  const apiKey = requireOpenAIKey(config, req.apiKey);
  const hasImages = Boolean(req.images && req.images.length > 0);
  const model = req.model?.trim() || (hasImages ? config.vlmModel : config.responsesModel);

  const contentParts: Array<Record<string, unknown>> = [{ type: 'input_text', text: req.prompt }];
  for (const img of req.images ?? []) {
    const url = img.dataUrl.startsWith('data:') ? img.dataUrl : `data:image/jpeg;base64,${img.dataUrl}`;
    contentParts.push({ type: 'input_image', image_url: url, detail: img.detail ?? 'auto' });
  }

  const body: Record<string, unknown> = {
    model,
    input: req.images && req.images.length > 0 ? [{ role: 'user', content: contentParts }] : req.prompt,
    max_output_tokens: req.maxOutputTokens ?? 1800,
  };
  if (/^(?:gpt-[56]|o[134])/i.test(model) && req.depth) {
    body.reasoning = { effort: req.depth === 'fast' ? 'low' : req.depth === 'balanced' ? 'medium' : 'high' };
  }
  if (req.jsonSchema) {
    const { name, schema, strict } = req.jsonSchema;
    body.text = { format: { type: 'json_schema', name, schema, strict: strict ?? true } };
  }
  if (req.store !== undefined) body.store = req.store;
  if (req.system) body.instructions = req.system;
  if (req.webSearch) body.tools = [{ type: 'web_search_preview' }];

  req.onStep?.({ id: 'openai-responses', label: `OpenAI (${model})`, status: 'running' });

  const res = await fetchImpl(`${config.baseUrl}/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: req.signal,
  });

  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 240);
    req.onStep?.({ id: 'openai-responses', label: `OpenAI (${model})`, status: 'error' });
    throw new Error(`OpenAI responses HTTP ${res.status}: ${detail}`);
  }

  const json = (await res.json()) as {
    output_text?: string;
    output?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }>;
  };

  const text =
    (typeof json.output_text === 'string' && json.output_text.trim()) ||
    (json.output ?? [])
      .filter((o) => o.type === 'message')
      .flatMap((o) => o.content ?? [])
      .map((c) => c.text ?? '')
      .join('')
      .trim();

  req.onStep?.({ id: 'openai-responses', label: `OpenAI (${model})`, status: 'done' });

  return {
    provider: 'openai',
    model,
    text,
    durationMs: Date.now() - startedAt,
  };
}

function resolveResponsesEndpoint(baseUrl?: string): string {
  const clean = (baseUrl?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
  if (clean.endsWith('/responses')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/responses`;
  return `${clean}/v1/responses`;
}

function resolveStreamReasoningEffort(
  model: string,
  requested?: StreamChatRequest['reasoningEffort'],
): 'none' | 'minimal' | 'low' | 'medium' | 'high' | undefined {
  if (!/^(?:gpt-[56]|o[134])/i.test(model)) {
    return undefined;
  }
  // gpt-5.4* and gpt-6* reject 'minimal' (HTTP 400) and support 'none' | 'low' | 'medium' | 'high'.
  if (/^(?:gpt-5\.4|gpt-6)/i.test(model)) {
    if (requested === 'minimal') return 'none';
    return requested ?? 'none';
  }
  return requested;
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function extractErrorMessage(payload: Record<string, unknown>, fallback: string): string {
  const resp = payload.response as Record<string, unknown> | undefined;
  const respErr = resp?.error as Record<string, unknown> | undefined;
  const topErr = payload.error as Record<string, unknown> | undefined;
  const code =
    (typeof respErr?.code === 'string' && respErr.code) ||
    (typeof topErr?.code === 'string' && topErr.code) ||
    (typeof payload.code === 'string' && payload.code) ||
    '';
  const msg =
    (typeof respErr?.message === 'string' && respErr.message) ||
    (typeof topErr?.message === 'string' && topErr.message) ||
    (typeof payload.message === 'string' && payload.message) ||
    fallback;
  return code ? `${msg} (${code})` : msg;
}

interface PendingFunctionCall {
  itemId?: string;
  callId: string;
  name: string;
  argumentsJson: string;
  emitted: boolean;
}

/**
 * Streams an OpenAI Responses API turn (`POST .../v1/responses` with `stream: true`)
 * with native function calling, multi-turn `input` items, `previous_response_id`,
 * robust SSE frame buffering across arbitrary UTF-8 chunk splits, and `AbortSignal` propagation.
 */
export async function streamOpenAIResponses(
  req: StreamChatRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<StreamChatResult> {
  const startedAt = performance.now();
  const apiKey = req.apiKey?.trim() || process.env.OPENAI_API_KEY?.trim() || '';
  if (!apiKey) {
    throw new Error('OpenAI API key is missing. Set OPENAI_API_KEY, pass apiKey, or configure ~/.leclicky/.env.');
  }

  if (req.signal?.aborted) {
    throw createAbortError(req.signal);
  }

  const endpoint = resolveResponsesEndpoint(req.baseUrl);
  const requestedModel = req.model?.trim() || DEFAULT_STREAM_CHAT_MODEL;

  const body: Record<string, unknown> = {
    model: requestedModel,
    stream: true,
    input: req.input,
  };
  if (req.instructions !== undefined && req.instructions.length > 0) {
    body.instructions = req.instructions;
  }
  if (req.previousResponseId) {
    body.previous_response_id = req.previousResponseId;
  }
  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools;
  }
  if (req.toolChoice !== undefined) {
    body.tool_choice = req.toolChoice;
  }
  if (req.parallelToolCalls !== undefined) {
    body.parallel_tool_calls = req.parallelToolCalls;
  }
  if (req.maxOutputTokens !== undefined) {
    body.max_output_tokens = req.maxOutputTokens;
  }
  if (req.store !== undefined) {
    body.store = req.store;
  }
  const effort = resolveStreamReasoningEffort(requestedModel, req.reasoningEffort);
  if (effort) {
    body.reasoning = { effort };
  }

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify(body),
    signal: req.signal,
  });

  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 400);
    throw new Error(`OpenAI responses stream HTTP ${res.status}: ${detail}`);
  }
  if (!res.body) {
    throw new Error('OpenAI responses stream returned an empty response body.');
  }

  let responseId: string | null = null;
  let resolvedModel = requestedModel;
  let text = '';
  let ttftMs: number | null = null;
  let usage: StreamChatUsage | undefined;
  const functionCalls: StreamChatFunctionCall[] = [];
  const pendingByKey = new Map<string, PendingFunctionCall>();
  const keyByOutputIndex = new Map<number, string>();

  const getOrCreatePending = (
    itemId?: string,
    outputIndex?: number,
  ): PendingFunctionCall => {
    const indexedKey = typeof outputIndex === 'number' ? keyByOutputIndex.get(outputIndex) : undefined;
    const key = itemId || indexedKey || (typeof outputIndex === 'number' ? `idx:${outputIndex}` : `anon:${pendingByKey.size}`);
    let entry = pendingByKey.get(key);
    if (!entry && indexedKey && itemId && indexedKey !== itemId) {
      entry = pendingByKey.get(indexedKey);
      if (entry) {
        pendingByKey.set(itemId, entry);
      }
    }
    if (!entry) {
      entry = { itemId, callId: '', name: '', argumentsJson: '', emitted: false };
      pendingByKey.set(key, entry);
    }
    if (itemId && !entry.itemId) {
      entry.itemId = itemId;
      pendingByKey.set(itemId, entry);
    }
    if (typeof outputIndex === 'number') {
      keyByOutputIndex.set(outputIndex, itemId || key);
    }
    return entry;
  };

  const emitFunctionCallIfReady = (entry: PendingFunctionCall): void => {
    if (entry.emitted) return;
    if (!entry.callId || !entry.name) return;
    entry.emitted = true;
    const fc: StreamChatFunctionCall = {
      callId: entry.callId,
      name: entry.name,
      argumentsJson: entry.argumentsJson,
    };
    functionCalls.push(fc);
    req.onEvent?.({
      type: 'function_call_done',
      callId: fc.callId,
      name: fc.name,
      argumentsJson: fc.argumentsJson,
    });
  };

  const handleFrame = (rawFrame: string): void => {
    const trimmed = rawFrame.trim();
    if (!trimmed) return;

    let eventName = '';
    const dataLines: string[] = [];
    for (const line of rawFrame.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line[5] === ' ' ? line.slice(6) : line.slice(5));
      }
    }
    if (dataLines.length === 0) return;

    const dataStr = dataLines.join('\n').trim();
    if (!dataStr || dataStr === '[DONE]') return;

    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(dataStr);
      if (!parsed || typeof parsed !== 'object') return;
      payload = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const eventType = typeof payload.type === 'string' ? payload.type : eventName;

    switch (eventType) {
      case 'response.created': {
        const resp = payload.response as Record<string, unknown> | undefined;
        const id =
          (typeof resp?.id === 'string' && resp.id) ||
          (typeof payload.id === 'string' && payload.id) ||
          '';
        const model = typeof resp?.model === 'string' && resp.model ? resp.model : undefined;
        if (model) resolvedModel = model;
        if (id) {
          responseId = id;
          req.onEvent?.({ type: 'response_created', responseId: id, model: resolvedModel });
        }
        break;
      }

      case 'response.output_text.delta': {
        const delta = typeof payload.delta === 'string' ? payload.delta : '';
        if (delta) {
          if (ttftMs === null) {
            ttftMs = Math.max(0, Math.round(performance.now() - startedAt));
          }
          text += delta;
          req.onEvent?.({ type: 'text_delta', delta });
        }
        break;
      }

      case 'response.output_item.added': {
        const item = payload.item as Record<string, unknown> | undefined;
        const outputIndex = typeof payload.output_index === 'number' ? payload.output_index : undefined;
        if (item?.type === 'function_call') {
          const itemId = typeof item.id === 'string' ? item.id : undefined;
          const entry = getOrCreatePending(itemId, outputIndex);
          if (typeof item.call_id === 'string' && item.call_id) entry.callId = item.call_id;
          else if (!entry.callId && itemId) entry.callId = itemId;
          if (typeof item.name === 'string' && item.name) entry.name = item.name;
          if (typeof item.arguments === 'string' && item.arguments) {
            entry.argumentsJson = item.arguments;
          }
        }
        break;
      }

      case 'response.function_call_arguments.delta': {
        const itemId = typeof payload.item_id === 'string' ? payload.item_id : undefined;
        const outputIndex = typeof payload.output_index === 'number' ? payload.output_index : undefined;
        const delta = typeof payload.delta === 'string' ? payload.delta : '';
        if (delta) {
          const entry = getOrCreatePending(itemId, outputIndex);
          entry.argumentsJson += delta;
        }
        break;
      }

      case 'response.function_call_arguments.done': {
        const itemId = typeof payload.item_id === 'string' ? payload.item_id : undefined;
        const outputIndex = typeof payload.output_index === 'number' ? payload.output_index : undefined;
        const entry = getOrCreatePending(itemId, outputIndex);
        if (typeof payload.call_id === 'string' && payload.call_id) entry.callId = payload.call_id;
        if (typeof payload.name === 'string' && payload.name) entry.name = payload.name;
        if (typeof payload.arguments === 'string') entry.argumentsJson = payload.arguments;
        emitFunctionCallIfReady(entry);
        break;
      }

      case 'response.output_item.done': {
        const item = payload.item as Record<string, unknown> | undefined;
        const outputIndex = typeof payload.output_index === 'number' ? payload.output_index : undefined;
        if (item?.type === 'function_call') {
          const itemId = typeof item.id === 'string' ? item.id : undefined;
          const entry = getOrCreatePending(itemId, outputIndex);
          if (typeof item.call_id === 'string' && item.call_id) entry.callId = item.call_id;
          else if (!entry.callId && itemId) entry.callId = itemId;
          if (typeof item.name === 'string' && item.name) entry.name = item.name;
          if (typeof item.arguments === 'string') entry.argumentsJson = item.arguments;
          emitFunctionCallIfReady(entry);
        }
        break;
      }

      case 'response.completed': {
        const resp = payload.response as Record<string, unknown> | undefined;
        if (typeof resp?.id === 'string' && resp.id) responseId = resp.id;
        if (typeof resp?.model === 'string' && resp.model) resolvedModel = resp.model;
        const rawUsage = resp?.usage as Record<string, unknown> | undefined;
        if (rawUsage && typeof rawUsage === 'object') {
          usage = {
            ...(typeof rawUsage.input_tokens === 'number' ? { inputTokens: rawUsage.input_tokens } : {}),
            ...(typeof rawUsage.output_tokens === 'number' ? { outputTokens: rawUsage.output_tokens } : {}),
            ...(typeof rawUsage.total_tokens === 'number' ? { totalTokens: rawUsage.total_tokens } : {}),
          };
        }
        // Fallback: ensure any function_call present in final response.output is emitted if missed earlier.
        if (Array.isArray(resp?.output)) {
          for (let i = 0; i < resp.output.length; i += 1) {
            const outItem = resp.output[i] as Record<string, unknown> | undefined;
            if (outItem?.type === 'function_call') {
              const itemId = typeof outItem.id === 'string' ? outItem.id : undefined;
              const entry = getOrCreatePending(itemId, i);
              if (typeof outItem.call_id === 'string' && outItem.call_id) entry.callId = outItem.call_id;
              else if (!entry.callId && itemId) entry.callId = itemId;
              if (typeof outItem.name === 'string' && outItem.name) entry.name = outItem.name;
              if (typeof outItem.arguments === 'string' && !entry.argumentsJson) {
                entry.argumentsJson = outItem.arguments;
              }
              emitFunctionCallIfReady(entry);
            }
          }
        }
        if (!text && typeof resp?.output_text === 'string' && resp.output_text) {
          text = resp.output_text;
        }
        break;
      }

      case 'response.failed': {
        throw new Error(`OpenAI response failed: ${extractErrorMessage(payload, 'Unknown failure')}`);
      }

      case 'error': {
        throw new Error(`OpenAI stream error: ${extractErrorMessage(payload, 'Unknown stream error')}`);
      }

      default:
        break;
    }
  };

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const onAbort = () => {
    void reader.cancel(req.signal?.reason).catch(() => {});
  };
  req.signal?.addEventListener('abort', onAbort, { once: true });

  const frameSep = /\r?\n\r?\n/;
  let streamFinished = false;

  try {
    while (true) {
      if (req.signal?.aborted) {
        throw createAbortError(req.signal);
      }
      const { done, value } = await reader.read();
      if (req.signal?.aborted) {
        throw createAbortError(req.signal);
      }
      if (done) {
        streamFinished = true;
        buffer += decoder.decode();
        if (buffer.trim()) {
          handleFrame(buffer);
        }
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let match = frameSep.exec(buffer);
      while (match) {
        const frame = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        handleFrame(frame);
        match = frameSep.exec(buffer);
      }
    }
  } finally {
    req.signal?.removeEventListener('abort', onAbort);
    if (!streamFinished) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }

  const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
  const result: StreamChatResult = {
    responseId,
    text,
    functionCalls,
    ...(usage ? { usage } : {}),
    latencyMs,
    ttftMs,
    model: resolvedModel,
  };
  const doneEvent: StreamChatDoneEvent = { type: 'done', ...result };
  req.onEvent?.(doneEvent);
  return result;
}
