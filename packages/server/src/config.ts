import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  LeClickyServerConfig,
  LeClickyServerOverrides,
  ModelProviderId,
  SpeakLang,
} from './types.js';

export interface ResolvedConfigMeta {
  configDir: string;
  openAIKeySource: 'override' | 'env' | 'leclicky-config' | 'none';
}

export interface LoadedServerConfig {
  config: LeClickyServerConfig;
  meta: ResolvedConfigMeta;
}

const DEFAULT_CONFIG_DIR = () => process.env.LECLICKY_HOME?.trim() || path.join(os.homedir(), '.leclicky');

function parseSimpleEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const out: Record<string, string> = {};
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key) out[key] = val;
    }
    return out;
  } catch {
    return {};
  }
}

function readJsonConfig(filePath: string): Partial<LeClickyServerOverrides> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed as Partial<LeClickyServerOverrides>;
  } catch {
    // ignore malformed optional config
  }
  return {};
}

function parseProvider(raw: unknown): ModelProviderId | 'auto' {
  if (
    raw === 'antigravity' ||
    raw === 'openai' ||
    raw === 'local' ||
    raw === 'claude-code' ||
    raw === 'codex' ||
    raw === 'auto'
  ) {
    return raw;
  }
  return 'auto';
}

function parseLang(raw: unknown): SpeakLang {
  if (raw === 'en' || raw === 'tr' || raw === 'fr') return raw;
  return 'fr';
}

function trimOrUndefined(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Resolves LeClicky server configuration with clean precedence:
 *   1. Host app overrides passed to `createLeClickyRuntime(overrides)`
 *   2. Host app environment variables (`process.env`)
 *   3. Shared personal config (`~/.leclicky/config.json` & `~/.leclicky/.env`)
 *   4. Built-in first-class defaults (OpenAI Realtime + TTS, Antigravity Gemini, Local Ollama/vLLM, Claude Code)
 */
export function resolveServerConfig(overrides: LeClickyServerOverrides = {}): LoadedServerConfig {
  const configDir = overrides.configDir?.trim() || DEFAULT_CONFIG_DIR();
  const sharedJson = readJsonConfig(path.join(configDir, 'config.json'));
  const sharedEnv = parseSimpleEnvFile(path.join(configDir, '.env'));

  const envVal = (key: string): string | undefined =>
    trimOrUndefined(process.env[key]) ?? trimOrUndefined(sharedEnv[key]);

  // OpenAI key resolution with explicit provenance tracking.
  const overrideKey = trimOrUndefined(overrides.openai?.apiKey);
  const envKey = trimOrUndefined(process.env.OPENAI_API_KEY);
  const sharedKey = trimOrUndefined(sharedJson.openai?.apiKey) ?? trimOrUndefined(sharedEnv.OPENAI_API_KEY);
  const openAIApiKey = overrideKey ?? envKey ?? sharedKey;
  const openAIKeySource: ResolvedConfigMeta['openAIKeySource'] = overrideKey
    ? 'override'
    : envKey
      ? 'env'
      : sharedKey
        ? 'leclicky-config'
        : 'none';

  const voiceProviderEnv = envVal('VOICE_PROVIDER');
  const openAIMock =
    overrides.openai?.mock ??
    sharedJson.openai?.mock ??
    (voiceProviderEnv === 'mock');

  const speedRaw =
    overrides.openai?.speed ??
    sharedJson.openai?.speed ??
    Number(envVal('OPENAI_REALTIME_SPEED') ?? '0.95');

  const config: LeClickyServerConfig = {
    defaultModelProvider: parseProvider(
      overrides.defaultModelProvider ??
        envVal('LECLICKY_MODEL_PROVIDER') ??
        sharedJson.defaultModelProvider ??
        'auto',
    ),
    defaultLanguage: parseLang(
      overrides.defaultLanguage ??
        envVal('LECLICKY_LANGUAGE') ??
        sharedJson.defaultLanguage ??
        'fr',
    ),
    openai: {
      apiKey: openAIApiKey,
      baseUrl: (
        overrides.openai?.baseUrl ??
        envVal('OPENAI_BASE_URL') ??
        sharedJson.openai?.baseUrl ??
        'https://api.openai.com/v1'
      ).replace(/\/$/, ''),
      realtimeModel:
        overrides.openai?.realtimeModel ??
        envVal('OPENAI_REALTIME_MODEL') ??
        sharedJson.openai?.realtimeModel ??
        'gpt-realtime-2.1',
      ttsModel:
        overrides.openai?.ttsModel ??
        envVal('OPENAI_TTS_MODEL') ??
        sharedJson.openai?.ttsModel ??
        'gpt-4o-mini-tts-2025-12-15',
      transcribeModel:
        overrides.openai?.transcribeModel ??
        envVal('OPENAI_TRANSCRIBE_MODEL') ??
        sharedJson.openai?.transcribeModel ??
        'gpt-transcribe',
      responsesModel:
        overrides.openai?.responsesModel ??
        envVal('OPENAI_EXPLAIN_MODEL') ??
        envVal('OPENAI_WEB_SEARCH_MODEL') ??
        sharedJson.openai?.responsesModel ??
        'gpt-6.2-sol',
      streamChatModel:
        overrides.openai?.streamChatModel ??
        envVal('OPENAI_STREAM_CHAT_MODEL') ??
        sharedJson.openai?.streamChatModel ??
        'gpt-6-luna',
      vlmModel:
        overrides.openai?.vlmModel ??
        envVal('OPENAI_VLM_MODEL') ??
        sharedJson.openai?.vlmModel ??
        'gpt-6.2-sol',
      voice:
        overrides.openai?.voice ??
        envVal('OPENAI_TTS_VOICE') ??
        envVal('OPENAI_REALTIME_VOICE') ??
        sharedJson.openai?.voice ??
        'marin',
      speed: Number.isFinite(speedRaw) && speedRaw > 0 ? speedRaw : 0.95,
      transcribePrompt:
        overrides.openai?.transcribePrompt ??
        sharedJson.openai?.transcribePrompt,
      ttsCacheDir:
        overrides.openai?.ttsCacheDir ??
        envVal('LECLICKY_TTS_CACHE_DIR') ??
        sharedJson.openai?.ttsCacheDir ??
        path.join(configDir, 'cache', 'tts'),
      mock: openAIMock,
    },
    antigravity: {
      binary:
        overrides.antigravity?.binary ??
        envVal('ANTIGRAVITY_BIN') ??
        sharedJson.antigravity?.binary,
      models: {
        fast:
          overrides.antigravity?.models?.fast ??
          envVal('ANTIGRAVITY_MODEL_FAST') ??
          sharedJson.antigravity?.models?.fast ??
          'gemini-4-neon-medium',
        balanced:
          overrides.antigravity?.models?.balanced ??
          envVal('ANTIGRAVITY_MODEL_BALANCED') ??
          envVal('ANTIGRAVITY_MODEL_CLINICAL') ??
          sharedJson.antigravity?.models?.balanced ??
          'gemini-4-neon-medium',
        deep:
          overrides.antigravity?.models?.deep ??
          envVal('ANTIGRAVITY_MODEL_DEEP') ??
          sharedJson.antigravity?.models?.deep ??
          'gemini-4-neon-high',
      },
      timeoutSec:
        overrides.antigravity?.timeoutSec ??
        sharedJson.antigravity?.timeoutSec ??
        120,
      maxOutputBytes:
        overrides.antigravity?.maxOutputBytes ??
        sharedJson.antigravity?.maxOutputBytes ??
        1024 * 1024,
      sandboxed:
        overrides.antigravity?.sandboxed ??
        sharedJson.antigravity?.sandboxed ??
        true,
    },
    local: {
      ollamaBaseUrl: (
        overrides.local?.ollamaBaseUrl ??
        envVal('OLLAMA_BASE_URL') ??
        sharedJson.local?.ollamaBaseUrl ??
        'http://127.0.0.1:11434'
      ).replace(/\/$/, ''),
      vllmBaseUrl: (
        overrides.local?.vllmBaseUrl ??
        envVal('VLLM_BASE_URL') ??
        sharedJson.local?.vllmBaseUrl ??
        'http://127.0.0.1:8000/v1'
      ).replace(/\/$/, ''),
      apiKey:
        overrides.local?.apiKey ??
        envVal('VLLM_API_KEY') ??
        sharedJson.local?.apiKey,
      defaultModel:
        overrides.local?.defaultModel ??
        envVal('LECLICKY_LOCAL_MODEL') ??
        sharedJson.local?.defaultModel ??
        'qwen3:8b',
      defaultVisionModel:
        overrides.local?.defaultVisionModel ??
        envVal('LECLICKY_LOCAL_VISION_MODEL') ??
        sharedJson.local?.defaultVisionModel ??
        'Qwen/Qwen3-VL-8B-Instruct',
      backend:
        overrides.local?.backend ??
        sharedJson.local?.backend ??
        'auto',
    },
    claudeCode: {
      binary:
        overrides.claudeCode?.binary ??
        envVal('CLAUDE_BIN') ??
        sharedJson.claudeCode?.binary,
      defaultWorkspace:
        overrides.claudeCode?.defaultWorkspace ??
        envVal('LECLICKY_CLAUDE_WORKSPACE') ??
        sharedJson.claudeCode?.defaultWorkspace,
      timeoutMs:
        overrides.claudeCode?.timeoutMs ??
        sharedJson.claudeCode?.timeoutMs ??
        180_000,
    },
    codex: {
      binary:
        overrides.codex?.binary ??
        envVal('CODEX_BIN') ??
        sharedJson.codex?.binary,
      model:
        overrides.codex?.model ??
        envVal('CODEX_MODEL') ??
        sharedJson.codex?.model,
      defaultWorkspace:
        overrides.codex?.defaultWorkspace ??
        envVal('LECLICKY_CODEX_WORKSPACE') ??
        sharedJson.codex?.defaultWorkspace,
      sandboxed:
        overrides.codex?.sandboxed ??
        sharedJson.codex?.sandboxed ??
        true,
      timeoutMs:
        overrides.codex?.timeoutMs ??
        sharedJson.codex?.timeoutMs ??
        180_000,
    },
  };

  return {
    config,
    meta: { configDir, openAIKeySource },
  };
}
