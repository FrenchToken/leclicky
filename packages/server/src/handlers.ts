import type { LeClickyRuntime } from './runtime.js';
import {
  DEFAULT_MAX_CONCURRENT_VISUALS,
  DEFAULT_VISUAL_TIMEOUT_MS,
  InvalidJsonBodyError,
  RequestTooLargeError,
  generateVisualExplainer,
  isJsonContentType,
  readBoundedJsonBody,
  validateVisualRequest,
} from './visual-explainer.js';
import type {
  ModelDepth,
  ModelImageInput,
  ModelRunRequest,
  ModelProviderId,
  RealtimeSessionRequest,
  SpeakLang,
} from './types.js';

export type AuthorizeFn<TContext = unknown> = (
  req: Request,
  body: Record<string, unknown>,
) => Promise<{ allowed: true; context?: TContext } | { allowed: false; status: number; error: string }> |
  { allowed: true; context?: TContext } |
  { allowed: false; status: number; error: string };

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

export interface RealtimeHandlerOptions<TContext = unknown> {
  mode?: 'voice' | 'video';
  authorize?: AuthorizeFn<TContext>;
  /** Dynamically build session options & extra JSON response fields (e.g. memoryBrief). */
  resolveSession?: (
    req: Request,
    body: Record<string, unknown>,
    context?: TContext,
  ) => Promise<{ session?: RealtimeSessionRequest; extra?: Record<string, unknown> }> |
    { session?: RealtimeSessionRequest; extra?: Record<string, unknown> };
}

/**
 * Drop-in POST handler for `/api/web-guide/session` or `/api/video/session`.
 * Works natively in Next.js App Router (`export const POST = createRealtimeSessionHandler(runtime, ...)`).
 */
export function createRealtimeSessionHandler<TContext = unknown>(
  runtime: LeClickyRuntime,
  opts: RealtimeHandlerOptions<TContext> = {},
) {
  return async function POST(req: Request): Promise<Response> {
    const body = ((await req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    let context: TContext | undefined;
    if (opts.authorize) {
      const auth = await opts.authorize(req, body);
      if (!auth.allowed) return jsonResponse({ error: auth.error }, auth.status);
      context = auth.context;
    }

    const resolved = opts.resolveSession ? await opts.resolveSession(req, body, context) : {};
    const extra = resolved.extra ?? {};

    if (!runtime.realtime.isReady(resolved.session?.apiKey)) {
      return jsonResponse(
        { error: 'Realtime voice unavailable (mock mode or missing OPENAI_API_KEY).', mock: true, ...extra },
        503,
      );
    }

    try {
      const session = await runtime.realtime.mintSession({
        mode: opts.mode ?? 'voice',
        ...resolved.session,
      });
      return jsonResponse({
        mock: false,
        client_secret: session.clientSecret,
        clientSecret: session.clientSecret,
        expiresAt: session.expiresAt,
        model: session.model,
        voice: session.voice,
        callsUrl: session.callsUrl,
        ...extra,
      });
    } catch (err) {
      console.warn('[leclicky/server] realtime session mint failed:', (err as Error).message);
      return jsonResponse({ error: 'Failed to start realtime voice session.', ...extra }, 502);
    }
  };
}

export interface SpeakHandlerOptions {
  voice?: string;
  model?: string;
  instructions?: string;
  useCache?: boolean;
  authorize?: AuthorizeFn;
}

/**
 * Drop-in GET + POST handler for `/api/voice/speak` (iOS Safari `<audio playsinline>` streaming + disk cache).
 */
export function createSpeakHandler(runtime: LeClickyRuntime, opts: SpeakHandlerOptions = {}) {
  async function handle(req: Request, rawText: unknown, rawLang: unknown): Promise<Response> {
    if (opts.authorize) {
      const auth = await opts.authorize(req, { text: rawText, lang: rawLang });
      if (!auth.allowed) return jsonResponse({ error: auth.error }, auth.status);
    }
    const text = typeof rawText === 'string' ? rawText : '';
    const lang: SpeakLang | undefined =
      rawLang === 'fr' || rawLang === 'en' || rawLang === 'tr' ? rawLang : undefined;
    const result = await runtime.tts.speak({
      text,
      lang,
      voice: opts.voice,
      model: opts.model,
      instructions: opts.instructions,
      useCache: opts.useCache,
    });
    return result.response;
  }

  return {
    async GET(req: Request): Promise<Response> {
      const url = new URL(req.url);
      return handle(req, url.searchParams.get('text'), url.searchParams.get('lang'));
    },
    async POST(req: Request): Promise<Response> {
      const body = (await req.json().catch(() => null)) as { text?: unknown; lang?: unknown } | null;
      return handle(req, body?.text, body?.lang);
    },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isModelImage(value: unknown): value is ModelImageInput {
  return isObject(value) && typeof value.dataUrl === 'string' &&
    (value.detail === undefined || value.detail === 'low' || value.detail === 'high' || value.detail === 'auto');
}

function isOutputSchema(value: unknown): value is NonNullable<ModelRunRequest['jsonSchema']> {
  return isObject(value) && typeof value.name === 'string' && isObject(value.schema) &&
    (value.strict === undefined || typeof value.strict === 'boolean');
}

/**
 * Drop-in POST handler for `/api/leclicky/run` — exposes the unified model router
 * (Antigravity Gemini / OpenAI / Local Ollama & vLLM / Claude Code / Codex).
 */
export function createRunModelHandler(
  runtime: LeClickyRuntime,
  opts: { authorize?: AuthorizeFn; defaultSystem?: string } = {},
) {
  return async function POST(req: Request): Promise<Response> {
    const body = ((await req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (opts.authorize) {
      const auth = await opts.authorize(req, body);
      if (!auth.allowed) return jsonResponse({ error: auth.error }, auth.status);
    }

    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) return jsonResponse({ error: 'prompt is required' }, 400);

    const { images, jsonSchema, store } = body;
    if (images !== undefined && !(Array.isArray(images) && images.every(isModelImage))) {
      return jsonResponse({ error: 'images must contain dataUrl and optional detail' }, 400);
    }
    if (jsonSchema !== undefined && !isOutputSchema(jsonSchema)) {
      return jsonResponse({ error: 'jsonSchema must contain name, schema and optional boolean strict' }, 400);
    }
    if (store !== undefined && typeof store !== 'boolean') return jsonResponse({ error: 'store must be boolean' }, 400);

    const provider =
      body.provider === 'antigravity' ||
      body.provider === 'openai' ||
      body.provider === 'local' ||
      body.provider === 'claude-code' ||
      body.provider === 'codex' ||
      body.provider === 'auto'
        ? (body.provider as ModelProviderId | 'auto')
        : 'auto';

    const depth: ModelDepth =
      body.depth === 'balanced' || body.depth === 'deep' ? body.depth : 'fast';

    try {
      const result = await runtime.models.run({
        prompt,
        system: typeof body.system === 'string' ? body.system : opts.defaultSystem,
        provider,
        depth,
        model: typeof body.model === 'string' ? body.model : undefined,
        webSearch: Boolean(body.webSearch),
        images,
        jsonSchema,
        store,
        signal: req.signal,
      });
      return jsonResponse(result, 200);
    } catch (err) {
      return jsonResponse({ error: (err as Error).message }, 502);
    }
  };
}

/**
 * Drop-in GET handler for `/api/leclicky/models` — reports readiness of all internal
 * LeClicky providers (OpenAI Realtime/TTS, Antigravity Gemini, Local Ollama/vLLM weights, Claude Code, Codex).
 */
export function createModelsStatusHandler(
  runtime: LeClickyRuntime,
  opts: { authorize?: AuthorizeFn } = {},
) {
  return async function GET(req: Request): Promise<Response> {
    if (opts.authorize) {
      const auth = await opts.authorize(req, {});
      if (!auth.allowed) return jsonResponse({ error: auth.error }, auth.status);
    }
    const status = await runtime.models.status();
    return jsonResponse(status, 200);
  };
}

export interface VisualHandlerOptions<TContext = unknown> {
  authorize?: AuthorizeFn<TContext>;
  provider: 'antigravity' | 'openai' | 'local';
  fallbackProvider?: 'antigravity' | 'openai' | 'local';
  depth?: 'fast' | 'balanced' | 'deep';
  model?: string;
  timeoutMs?: number;
  maxConcurrent?: number;
}

function visualJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * Drop-in POST handler for `/api/leclicky/visual` (System 2 strong-model visual explainer).
 * Enforces authorization before body parsing, media type, 8 KiB streamed body cap,
 * concurrency cap, fixed constrained prompt, 32 KiB artifact validation, and no-store responses.
 */
export function createVisualExplainerHandler<TContext = unknown>(
  runtime: LeClickyRuntime,
  options: VisualHandlerOptions<TContext>,
) {
  let inFlight = 0;
  const maxConcurrent =
    typeof options.maxConcurrent === 'number' && options.maxConcurrent >= 1
      ? Math.floor(options.maxConcurrent)
      : DEFAULT_MAX_CONCURRENT_VISUALS;

  return async function POST(req: Request): Promise<Response> {
    if (options.authorize) {
      const auth = await options.authorize(req, {});
      if (!auth.allowed) {
        return visualJsonResponse({ error: { code: 'unauthorized', message: auth.error } }, auth.status);
      }
    }

    if (!isJsonContentType(req)) {
      return visualJsonResponse({ error: { code: 'unsupported_media_type' } }, 415);
    }

    let rawBody: unknown;
    try {
      rawBody = await readBoundedJsonBody(req);
    } catch (err) {
      if (err instanceof RequestTooLargeError) {
        return visualJsonResponse({ error: { code: 'payload_too_large' } }, 413);
      }
      if (err instanceof InvalidJsonBodyError) {
        return visualJsonResponse({ error: { code: 'invalid_input' } }, 400);
      }
      return visualJsonResponse({ error: { code: 'invalid_input' } }, 400);
    }

    const validated = validateVisualRequest(rawBody);
    if (!validated.ok) {
      return visualJsonResponse({ error: { code: 'invalid_input' } }, 400);
    }

    if (inFlight >= maxConcurrent) {
      return visualJsonResponse({ error: { code: 'busy' } }, 429);
    }

    inFlight += 1;
    try {
      const outcome = await generateVisualExplainer(runtime, validated.value, {
        provider: options.provider,
        fallbackProvider: options.fallbackProvider,
        depth: options.depth,
        model: options.model,
        timeoutMs: options.timeoutMs ?? DEFAULT_VISUAL_TIMEOUT_MS,
        signal: req.signal,
      });

      if (!outcome.ok) {
        return visualJsonResponse({ error: { code: outcome.code, ...(outcome.detail ? { detail: outcome.detail } : {}) } }, outcome.status);
      }
      return visualJsonResponse(outcome.response, 200);
    } finally {
      inFlight = Math.max(0, inFlight - 1);
    }
  };
}
