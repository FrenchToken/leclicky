import type {
  LocalModelProviderConfig,
  LocalModelWeight,
  ModelRunRequest,
  ModelRunResult,
} from '../types.js';

export interface LocalRuntimeCheck {
  ready: boolean;
  ollama: {
    baseUrl: string;
    reachable: boolean;
    models: LocalModelWeight[];
  };
  vllm: {
    baseUrl: string;
    reachable: boolean;
    models: LocalModelWeight[];
  };
}

export interface EnsureLocalModelResult {
  ready: boolean;
  backend: 'ollama' | 'vllm' | 'none';
  model: string;
  pulled: boolean;
  message: string;
}

async function fetchJsonWithTimeout<T>(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; data: T | null }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, { method: 'GET', headers, signal: ac.signal });
    if (!res.ok) return { ok: false, data: null };
    const data = (await res.json()) as T;
    return { ok: true, data };
  } catch {
    return { ok: false, data: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Checks locally running open-source model servers (Ollama + vLLM / llama.cpp / MLX)
 * and lists all currently loaded / available model weights.
 */
export async function checkLocalRuntime(
  config: LocalModelProviderConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<LocalRuntimeCheck> {
  const vllmHeaders: Record<string, string> = {};
  if (config.apiKey) vllmHeaders.Authorization = `Bearer ${config.apiKey}`;

  const [ollamaRes, vllmRes] = await Promise.all([
    fetchJsonWithTimeout<{ models?: Array<{ name?: string; size?: number; modified_at?: string }> }>(
      `${config.ollamaBaseUrl}/api/tags`,
      {},
      1500,
      fetchImpl,
    ),
    fetchJsonWithTimeout<{ data?: Array<{ id?: string }> }>(
      `${config.vllmBaseUrl}/models`,
      vllmHeaders,
      1500,
      fetchImpl,
    ),
  ]);

  const ollamaModels: LocalModelWeight[] = (ollamaRes.data?.models ?? [])
    .filter((m): m is { name: string; size?: number; modified_at?: string } => typeof m.name === 'string')
    .map((m) => ({
      name: m.name,
      backend: 'ollama',
      sizeBytes: typeof m.size === 'number' ? m.size : undefined,
      modifiedAt: typeof m.modified_at === 'string' ? m.modified_at : undefined,
    }));

  const vllmModels: LocalModelWeight[] = (vllmRes.data?.data ?? [])
    .filter((m): m is { id: string } => typeof m.id === 'string')
    .map((m) => ({
      name: m.id,
      backend: 'vllm',
    }));

  return {
    ready: ollamaModels.length > 0 || vllmModels.length > 0,
    ollama: {
      baseUrl: config.ollamaBaseUrl,
      reachable: ollamaRes.ok,
      models: ollamaModels,
    },
    vllm: {
      baseUrl: config.vllmBaseUrl,
      reachable: vllmRes.ok,
      models: vllmModels,
    },
  };
}

function modelMatches(loadedName: string, requested: string): boolean {
  if (loadedName === requested) return true;
  // Ollama often appends `:latest` when no tag was specified.
  if (!requested.includes(':') && loadedName === `${requested}:latest`) return true;
  return false;
}

/**
 * Ensures an open-source model's weights are loaded locally.
 * - If already present in Ollama or vLLM, returns immediately (`ready: true, pulled: false`).
 * - If missing and `pullIfMissing: true` with Ollama reachable, downloads weights via `POST /api/pull`.
 */
export async function ensureLocalModel(
  config: LocalModelProviderConfig,
  model?: string,
  opts: {
    pullIfMissing?: boolean;
    onProgress?: (status: string, completed?: number, total?: number) => void;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<EnsureLocalModelResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const targetModel = model?.trim() || config.defaultModel;
  const status = await checkLocalRuntime(config, fetchImpl);

  if (status.vllm.models.some((m) => modelMatches(m.name, targetModel))) {
    return {
      ready: true,
      backend: 'vllm',
      model: targetModel,
      pulled: false,
      message: `Model "${targetModel}" is loaded on vLLM (${config.vllmBaseUrl}).`,
    };
  }

  if (status.ollama.models.some((m) => modelMatches(m.name, targetModel))) {
    return {
      ready: true,
      backend: 'ollama',
      model: targetModel,
      pulled: false,
      message: `Model "${targetModel}" weights are already loaded in Ollama (${config.ollamaBaseUrl}).`,
    };
  }

  if (!status.ollama.reachable) {
    return {
      ready: false,
      backend: 'none',
      model: targetModel,
      pulled: false,
      message: `No local model server reachable with "${targetModel}". Start Ollama (ollama serve) or vLLM (${config.vllmBaseUrl}).`,
    };
  }

  if (!opts.pullIfMissing) {
    return {
      ready: false,
      backend: 'ollama',
      model: targetModel,
      pulled: false,
      message: `Ollama is running, but weights for "${targetModel}" are not loaded yet. Run: ollama pull ${targetModel}`,
    };
  }

  opts.onProgress?.(`Pulling ${targetModel} via Ollama...`);
  const res = await fetchImpl(`${config.ollamaBaseUrl}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: targetModel, stream: true }),
  });

  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    return {
      ready: false,
      backend: 'ollama',
      model: targetModel,
      pulled: false,
      message: `Ollama pull failed (HTTP ${res.status}): ${detail}`,
    };
  }

  if (res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const ev = JSON.parse(trimmed) as { status?: string; completed?: number; total?: number; error?: string };
          if (ev.error) {
            return {
              ready: false,
              backend: 'ollama',
              model: targetModel,
              pulled: false,
              message: `Ollama pull error: ${ev.error}`,
            };
          }
          if (ev.status) opts.onProgress?.(ev.status, ev.completed, ev.total);
        } catch {
          // ignore partial chunks
        }
      }
    }
  }

  return {
    ready: true,
    backend: 'ollama',
    model: targetModel,
    pulled: true,
    message: `Downloaded and loaded "${targetModel}" weights in Ollama.`,
  };
}

/**
 * Runs a text or multimodal prompt against a local OpenAI-compatible open-source runtime
 * (Ollama `/v1/chat/completions` or vLLM / llama.cpp / MLX `/v1/chat/completions`).
 */
export async function runLocalModel(
  config: LocalModelProviderConfig,
  req: ModelRunRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<ModelRunResult> {
  const startedAt = Date.now();
  const hasImages = Boolean(req.images && req.images.length > 0);
  const requestedModel = req.model?.trim() || (hasImages ? config.defaultVisionModel : config.defaultModel);

  const runtime = await checkLocalRuntime(config, fetchImpl);

  let endpoint = '';
  let resolvedModel = requestedModel;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };

  const pickOllama = () => {
    endpoint = `${config.ollamaBaseUrl}/v1/chat/completions`;
    if (!runtime.ollama.models.some((m) => modelMatches(m.name, requestedModel)) && runtime.ollama.models[0]) {
      resolvedModel = runtime.ollama.models[0].name;
    }
  };

  const pickVllm = () => {
    endpoint = `${config.vllmBaseUrl}/chat/completions`;
    if (config.apiKey || req.apiKey) {
      headers.Authorization = `Bearer ${req.apiKey || config.apiKey}`;
    }
    if (!runtime.vllm.models.some((m) => modelMatches(m.name, requestedModel)) && runtime.vllm.models[0]) {
      resolvedModel = runtime.vllm.models[0].name;
    }
  };

  if (config.backend === 'vllm') {
    if (!runtime.vllm.reachable) {
      throw new Error(`Local vLLM server unreachable at ${config.vllmBaseUrl}.`);
    }
    pickVllm();
  } else if (config.backend === 'ollama') {
    if (!runtime.ollama.reachable || runtime.ollama.models.length === 0) {
      throw new Error(
        `No local Ollama weights loaded at ${config.ollamaBaseUrl}. Run: ollama pull ${requestedModel}`,
      );
    }
    pickOllama();
  } else {
    // auto: prefer whichever backend actually has the requested model loaded
    if (runtime.vllm.models.some((m) => modelMatches(m.name, requestedModel))) {
      pickVllm();
    } else if (runtime.ollama.models.some((m) => modelMatches(m.name, requestedModel))) {
      pickOllama();
    } else if (runtime.ollama.models.length > 0) {
      pickOllama();
    } else if (runtime.vllm.models.length > 0) {
      pickVllm();
    } else {
      throw new Error(
        `No open-source model weights loaded locally (checked Ollama ${config.ollamaBaseUrl} and vLLM ${config.vllmBaseUrl}). Run: ollama pull ${requestedModel}`,
      );
    }
  }

  const messages: Array<{ role: string; content: unknown }> = [];
  if (req.system) {
    messages.push({ role: 'system', content: req.system });
  }

  if (hasImages && req.images) {
    const parts: Array<Record<string, unknown>> = [{ type: 'text', text: req.prompt }];
    for (const img of req.images) {
      const url = img.dataUrl.startsWith('data:') ? img.dataUrl : `data:image/jpeg;base64,${img.dataUrl}`;
      parts.push({ type: 'image_url', image_url: { url } });
    }
    messages.push({ role: 'user', content: parts });
  } else {
    messages.push({ role: 'user', content: req.prompt });
  }

  req.onStep?.({ id: 'local-model', label: `Local (${resolvedModel})`, status: 'running' });

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: resolvedModel,
      messages,
      max_tokens: req.maxOutputTokens ?? 1200,
    }),
    signal: req.signal,
  });

  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 240);
    req.onStep?.({ id: 'local-model', label: `Local (${resolvedModel})`, status: 'error' });
    throw new Error(`Local model HTTP ${res.status} (${resolvedModel}): ${detail}`);
  }

  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
  };

  const content = json.choices?.[0]?.message?.content;
  const text =
    typeof content === 'string'
      ? content.trim()
      : Array.isArray(content)
        ? content.map((p) => p.text ?? '').join('').trim()
        : '';

  req.onStep?.({ id: 'local-model', label: `Local (${resolvedModel})`, status: 'done' });

  return {
    provider: 'local',
    model: resolvedModel,
    text,
    durationMs: Date.now() - startedAt,
  };
}
