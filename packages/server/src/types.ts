export type ModelProviderId = 'antigravity' | 'openai' | 'local' | 'claude-code' | 'codex';
export type ModelDepth = 'fast' | 'balanced' | 'deep';
export type SpeakLang = 'fr' | 'en' | 'tr';

export interface OpenAIProviderConfig {
  /** Override API key for this app; falls back to env / ~/.leclicky/.env. */
  apiKey?: string;
  baseUrl: string;
  /** Default OpenAI Realtime model for voice/video WebRTC sessions. */
  realtimeModel: string;
  /** Default TTS model for POST /v1/audio/speech. */
  ttsModel: string;
  /** Default STT model for Realtime input transcription & /v1/audio/transcriptions. */
  transcribeModel: string;
  /** Default Responses API model for text/web-search tasks. */
  responsesModel: string;
  /** Default fast Responses API model for streaming interactive chat & tool calling. */
  streamChatModel?: string;
  /** Default GPT VLM model for image understanding and bounding-box grounding. */
  vlmModel: string;
  /** Default voice name (e.g. 'marin'). */
  voice: string;
  /** Default speaking speed (e.g. 0.95). */
  speed: number;
  /** Optional vocabulary prompt for transcription. */
  transcribePrompt?: string;
  /** Optional override for TTS cache directory (defaults to ~/.leclicky/cache/tts). */
  ttsCacheDir?: string;
  /** Force mock mode when true or VOICE_PROVIDER=mock. */
  mock?: boolean;
}

export interface AntigravityProviderConfig {
  /** Path to the `agy` CLI binary (defaults to ~/.local/bin/agy or PATH). */
  binary?: string;
  /** Model presets backed by the logged-in Antigravity account. */
  models: Record<ModelDepth, string>;
  /** Default timeout in seconds for a single run. */
  timeoutSec: number;
  /** Max output bytes before terminating. */
  maxOutputBytes: number;
  /** Enable strict no-tool sandbox by default. */
  sandboxed: boolean;
}

export interface LocalModelProviderConfig {
  /** Ollama HTTP endpoint (default http://127.0.0.1:11434). */
  ollamaBaseUrl: string;
  /** vLLM / llama.cpp / MLX OpenAI-compatible base URL (default http://127.0.0.1:8000/v1). */
  vllmBaseUrl: string;
  /** Optional API key for self-hosted OpenAI-compatible servers. */
  apiKey?: string;
  /** Default local open-source text/multimodal model name. */
  defaultModel: string;
  /** Default local open-source vision grounder model name. */
  defaultVisionModel: string;
  /** Preferred backend when both are reachable. */
  backend: 'auto' | 'ollama' | 'vllm';
}

export interface ClaudeCodeProviderConfig {
  /** Path to the `claude` CLI binary (defaults to ~/.local/bin/claude or PATH). */
  binary?: string;
  /** Default workspace directory when none is supplied per run. */
  defaultWorkspace?: string;
  /** Default timeout in milliseconds. */
  timeoutMs: number;
}

export interface CodexProviderConfig {
  /** Path to the `codex` CLI binary (defaults to PATH / ~/.local/bin / ~/.bun/bin). */
  binary?: string;
  /** Optional default Codex model override (e.g. 'o3', 'gpt-5.4'). */
  model?: string;
  /** Default workspace directory when none is supplied per run. */
  defaultWorkspace?: string;
  /** Sandbox policy: true -> read-only, false -> workspace-write (default true). */
  sandboxed: boolean;
  /** Default timeout in milliseconds. */
  timeoutMs: number;
}

export interface LeClickyServerConfig {
  /** Preferred provider when a caller specifies provider: 'auto' (or omits it). */
  defaultModelProvider: ModelProviderId | 'auto';
  /** Default language for voice & TTS. */
  defaultLanguage: SpeakLang;
  openai: OpenAIProviderConfig;
  antigravity: AntigravityProviderConfig;
  local: LocalModelProviderConfig;
  claudeCode: ClaudeCodeProviderConfig;
  codex: CodexProviderConfig;
}

export interface LeClickyServerOverrides {
  defaultModelProvider?: ModelProviderId | 'auto';
  defaultLanguage?: SpeakLang;
  /** Optional explicit shared config directory (defaults to ~/.leclicky). */
  configDir?: string;
  /** Optional custom fetch implementation (useful in tests). */
  fetchImpl?: typeof fetch;
  openai?: Partial<OpenAIProviderConfig>;
  antigravity?: Partial<Omit<AntigravityProviderConfig, 'models'>> & {
    models?: Partial<Record<ModelDepth, string>>;
  };
  local?: Partial<LocalModelProviderConfig>;
  claudeCode?: Partial<ClaudeCodeProviderConfig>;
  codex?: Partial<CodexProviderConfig>;
}

export interface ModelStepEvent {
  id: string;
  label: string;
  status: 'running' | 'done' | 'error';
  textDelta?: string;
}

export interface ModelImageInput {
  /** Either a data URL (`data:image/jpeg;base64,...`) or raw base64 string. */
  dataUrl: string;
  detail?: 'low' | 'high' | 'auto';
}

export interface ModelRunRequest {
  prompt: string;
  system?: string;
  provider?: ModelProviderId | 'auto';
  depth?: ModelDepth;
  /** Explicit model ID override (e.g. 'gemini-4-neon-high', 'gpt-4.1-mini', 'qwen3:8b'). */
  model?: string;
  /** Optional per-call API key override (e.g. host app supplies its own key). */
  apiKey?: string;
  /** Optional conversation ID to resume (supported by Antigravity). */
  resumeConversationId?: string;
  /** Optional base64/data-URL images for multimodal models (OpenAI / Local VLM). */
  images?: ModelImageInput[];
  /** OpenAI Responses structured output and per-request storage controls. */
  jsonSchema?: { name: string; schema: Record<string, unknown>; strict?: boolean };
  store?: boolean;
  /** Enable OpenAI Responses web_search_preview when using provider='openai'. */
  webSearch?: boolean;
  /** Override workspace for claude-code provider. */
  workspaceDir?: string;
  /** Override strict sandbox flag for Antigravity (default true). */
  sandboxed?: boolean;
  /** Max output tokens (OpenAI / Local). */
  maxOutputTokens?: number;
  /** Abort signal for cancellation. */
  signal?: AbortSignal;
  /** Streaming step callback. */
  onStep?: (step: ModelStepEvent) => void;
}

export interface ModelRunResult {
  provider: ModelProviderId;
  model: string;
  text: string;
  conversationId?: string;
  durationMs: number;
}

export type LLMRequest = ModelRunRequest;

export interface OpenAIResponseTool {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
}

export type OpenAIResponseInputItem =
  | {
      role: 'user' | 'assistant' | 'system' | 'developer';
      content: string | Array<Record<string, unknown>>;
    }
  | {
      type: 'function_call';
      call_id: string;
      name: string;
      arguments: string;
    }
  | {
      type: 'function_call_output';
      call_id: string;
      output: string;
    };

export interface StreamChatFunctionCall {
  callId: string;
  name: string;
  argumentsJson: string;
}

export interface StreamChatUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface StreamChatDoneEvent {
  type: 'done';
  responseId: string | null;
  text: string;
  functionCalls: StreamChatFunctionCall[];
  usage?: StreamChatUsage;
  latencyMs: number;
  ttftMs: number | null;
  model: string;
}

export type StreamChatEvent =
  | { type: 'response_created'; responseId: string; model?: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'function_call_done'; callId: string; name: string; argumentsJson: string }
  | StreamChatDoneEvent;

export type StreamChatResult = Omit<StreamChatDoneEvent, 'type'>;

export interface StreamChatRequest {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  instructions?: string;
  input: string | OpenAIResponseInputItem[];
  previousResponseId?: string;
  tools?: OpenAIResponseTool[];
  toolChoice?: 'auto' | 'none' | 'required' | { type: 'function'; name: string };
  parallelToolCalls?: boolean;
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high';
  maxOutputTokens?: number;
  store?: boolean;
  signal?: AbortSignal;
  onEvent?: (ev: StreamChatEvent) => void;
}

export interface RealtimeSessionRequest {
  /** 'voice' for audio guide WebRTC, 'video' for hands-free camera AR guide. */
  mode?: 'voice' | 'video';
  instructions?: string;
  tools?: unknown[];
  /** Optional Realtime model override (e.g. 'gpt-realtime-2.1' default or 'gpt-realtime-2.1-mini'). */
  model?: string;
  voice?: string;
  speed?: number;
  language?: SpeakLang;
  transcribePrompt?: string;
  /** Override turn detection (null for push/toggle-to-talk, object for server_vad). */
  turnDetection?: null | (Record<string, unknown> & { createResponse?: boolean; interruptResponse?: boolean });
  createResponse?: boolean;
  interruptResponse?: boolean;
  /** Override output modalities (defaults to ['audio'] for voice, ['text'] for video). */
  outputModalities?: Array<'audio' | 'text'>;
  /** Optional per-call API key override. */
  apiKey?: string;
  /** Session TTL in seconds (default 600). */
  expiresInSeconds?: number;
}

export interface RealtimeSessionResult {
  clientSecret: string;
  expiresAt: string;
  model: string;
  voice: string;
  callsUrl: string;
}

export interface SpeakRequest {
  text: string;
  lang?: SpeakLang;
  voice?: string;
  model?: string;
  instructions?: string;
  apiKey?: string;
  /** Disable disk cache for this call when false. */
  useCache?: boolean;
}

export interface LocalModelWeight {
  name: string;
  backend: 'ollama' | 'vllm';
  sizeBytes?: number;
  modifiedAt?: string;
}

export interface ModelsStatusReport {
  defaultProvider: ModelProviderId | 'auto';
  resolvedDefaultProvider: ModelProviderId | null;
  openai: {
    ready: boolean;
    mock: boolean;
    hasApiKey: boolean;
    keySource: 'override' | 'env' | 'leclicky-config' | 'none';
    realtimeModel: string;
    ttsModel: string;
    transcribeModel: string;
    responsesModel: string;
    streamChatModel?: string;
    vlmModel: string;
    voice: string;
  };
  antigravity: {
    ready: boolean;
    binary: string | null;
    models: Record<ModelDepth, string>;
  };
  local: {
    ready: boolean;
    defaultModel: string;
    defaultVisionModel: string;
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
  };
  claudeCode: {
    ready: boolean;
    binary: string | null;
  };
  codex: {
    ready: boolean;
    binary: string | null;
    model?: string;
  };
}
