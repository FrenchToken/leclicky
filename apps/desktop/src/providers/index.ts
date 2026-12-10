// Provider registry and capability gate (SPEC §H, D13, SEAMS.md).

import type { LoadedConfig, ProviderConfig } from '../shared/config';
import type {
  BboxConvention,
  DrawingPlanner,
  VisionGrounder,
  VoiceCapabilities,
  VoiceMode,
  VoiceProvider,
} from '../shared/contracts';
import { ProfileUnavailableError, ProviderError } from './errors';
import {
  BUILTIN_DEMO_SCENARIO,
  SimulatedUserMockProvider,
  realClock,
  type DirectGroundingSpec,
  type GroundingSpec,
  type InterruptRecord,
  type MockClock,
  type MockScenario,
  type ScenarioStep,
  type SidecarGroundingRef,
  type SimulatedUserMockProviderOptions,
  type ToolOutputRecord,
} from './mock';
import {
  RealtimeEventMapper,
  buildSendTextEvents,
  buildSessionUpdateEvent,
  buildSpeakAckEvent,
  buildStopTalkingEvents,
  buildToolOutputEvents,
  buildTurnDetection,
  buildWebRtcInterruptEvents,
  type AudioFromRendererMessage,
  type AudioToRendererMessage,
  type RealtimeClientEvent,
  type RealtimeServerEvent,
} from './openai/events';
import { OpenAIRealtimeProvider, type OpenAIRealtimeProviderOptions } from './openai/realtime';
import {
  DefaultDrawingPlanner,
  computeTargetPrecision,
  normBoxAreaFraction,
  type DefaultDrawingPlannerOptions,
} from './planner';
import {
  VLMGrounderProvider,
  parseStrictJsonObject,
  type PrepareVlmImageFn,
  type PreparedVlmImage,
  type VLMGrounderOptions,
  type VlmApiKind,
} from './vlm';
import {
  DEFAULT_VLLM_BASE_URL,
  DEFAULT_VLLM_GROUNDER_MODEL,
  DEFAULT_VLLM_OMNI_MODEL,
  OpenSourceVLLMProvider,
  VLLMOmniVoiceProvider,
  type OpenSourceVLLMProviderOptions,
  type VLLMOmniVoiceOptions,
} from './vllm';

export interface ProviderSet {
  voice: VoiceProvider;
  grounder: VisionGrounder;
  planner: DrawingPlanner;
  egress: 'mock' | 'local' | 'cloud';
  profile: string;
}

export interface AudioRendererBridge {
  send(msg: unknown): void;
  onMessage(cb: (msg: any) => void): () => void;
  ensureWindow(): Promise<void>;
}

export interface CapabilityRequirements {
  voiceMode?: VoiceMode;
  duplex?: boolean;
  toolCalls?: boolean;
  truncation?: boolean;
}

export interface ProviderDeps {
  config: LoadedConfig;
  audioBridge?: AudioRendererBridge;
  scenarioDir?: string;
  voiceMode?: VoiceMode;
  requiredCapabilities?: CapabilityRequirements;
  prepareVlmImage?: PrepareVlmImageFn;
  fetchImpl?: typeof fetch;
  clock?: MockClock;
}

// ── Declared capabilities table for capability gate (D13) ────────

const VOICE_CAPABILITIES: Record<string, VoiceCapabilities> = {
  mock: {
    duplex: true,
    vad: 'local',
    toolCalls: true,
    audioIn: 'none',
    audioOut: 'none',
    truncation: true,
  },
  'openai-realtime': {
    duplex: true,
    vad: 'server',
    toolCalls: true,
    audioIn: 'webrtc',
    audioOut: 'webrtc',
    truncation: true,
  },
  'vllm-omni': {
    duplex: false,
    vad: 'none',
    toolCalls: false,
    audioIn: 'none',
    audioOut: 'none',
    truncation: false,
  },
};

const KNOWN_GROUNDERS = new Set(['mock', 'vlm', 'anthropic-vlm', 'vllm']);
const KNOWN_PLANNERS = new Set(['default']);

function checkCapabilities(
  voiceName: string,
  voiceMode?: VoiceMode,
  req?: CapabilityRequirements,
): string | undefined {
  const caps = VOICE_CAPABILITIES[voiceName];
  if (!caps) return `unknown voice provider "${voiceName}"`;

  const effectiveMode = req?.voiceMode ?? voiceMode;
  if (effectiveMode === 'hands-free' && caps.vad === 'none') {
    return `voice provider "${voiceName}" does not support hands-free mode (vad is "none")`;
  }
  if (req?.duplex && !caps.duplex) {
    return `voice provider "${voiceName}" does not support full duplex`;
  }
  if (req?.toolCalls && !caps.toolCalls) {
    return `voice provider "${voiceName}" does not support tool calls`;
  }
  if (req?.truncation && !caps.truncation) {
    return `voice provider "${voiceName}" does not support truncation`;
  }
  return undefined;
}

function checkProfileAvailability(
  profileName: string,
  deps: ProviderDeps,
  requireRuntimeDeps: boolean,
): { available: true } | { available: false; reason: string } {
  const { config } = deps;
  const profile = config.config.profiles[profileName];
  if (!profile) {
    return { available: false, reason: `profile "${profileName}" is not defined` };
  }

  const reasons: string[] = [];

  const status = config.profileStatus[profileName];
  if (status && !status.enabled) {
    reasons.push(status.reason ?? `profile "${profileName}" is disabled`);
  }

  const capReason = checkCapabilities(profile.voice, deps.voiceMode, deps.requiredCapabilities);
  if (capReason) reasons.push(capReason);

  if (!KNOWN_GROUNDERS.has(profile.grounder)) {
    reasons.push(`unknown grounder provider "${profile.grounder}"`);
  }
  if (!KNOWN_PLANNERS.has(profile.planner)) {
    reasons.push(`unknown planner provider "${profile.planner}"`);
  }

  if (requireRuntimeDeps && profile.voice === 'openai-realtime' && !deps.audioBridge) {
    reasons.push('AudioRendererBridge is required for "openai-realtime"');
  }

  if (reasons.length > 0) {
    return { available: false, reason: reasons.join('; ') };
  }
  return { available: true };
}

function resolveApiKey(
  providerBlock: ProviderConfig | undefined,
  env: LoadedConfig['env'],
  defaultEnvName?: string,
): string | undefined {
  const customEnv = typeof providerBlock?.['apiKeyEnv'] === 'string' ? providerBlock['apiKeyEnv'] : undefined;
  if (customEnv && env[customEnv]) return env[customEnv];
  if (defaultEnvName && env[defaultEnvName]) return env[defaultEnvName];
  return undefined;
}

export function listProfiles(
  deps: ProviderDeps,
): Array<{ name: string; available: boolean; reason?: string }> {
  return Object.keys(deps.config.config.profiles).map((name) => {
    const check = checkProfileAvailability(name, deps, false);
    return check.available ? { name, available: true } : { name, available: false, reason: check.reason };
  });
}

export function createProviders(profile: string, deps: ProviderDeps): ProviderSet {
  const check = checkProfileAvailability(profile, deps, true);
  if (!check.available) {
    throw new ProfileUnavailableError(profile, check.reason);
  }

  const loaded = deps.config;
  const profileCfg = loaded.config.profiles[profile]!;
  const providerBlocks = loaded.config.providers;

  // Share a single SimulatedUserMockProvider instance when both voice and grounder are 'mock'
  // so loadScenario()/run() and ground() see the exact same loaded scenario and grounding map.
  let sharedMock: SimulatedUserMockProvider | undefined;
  const getMock = (): SimulatedUserMockProvider => {
    if (!sharedMock) {
      sharedMock = new SimulatedUserMockProvider({
        scenarioDir: deps.scenarioDir,
        clock: deps.clock,
      });
    }
    return sharedMock;
  };

  let voice: VoiceProvider;
  switch (profileCfg.voice) {
    case 'mock':
      voice = getMock();
      break;
    case 'openai-realtime': {
      const block = providerBlocks['openai-realtime'];
      const apiKey = resolveApiKey(block, loaded.env, 'OPENAI_API_KEY') ?? '';
      voice = new OpenAIRealtimeProvider({
        apiKey,
        baseUrl: block?.baseUrl,
        model: block?.model,
        voice: block?.voice,
        bridge: deps.audioBridge!,
        fetchImpl: deps.fetchImpl,
      });
      break;
    }
    case 'vllm-omni': {
      const block = providerBlocks['vllm-omni'];
      const apiKey = resolveApiKey(block, loaded.env);
      voice = new VLLMOmniVoiceProvider({
        baseUrl: block?.baseUrl || DEFAULT_VLLM_BASE_URL,
        model: block?.model || DEFAULT_VLLM_OMNI_MODEL,
        apiKey,
        fetchImpl: deps.fetchImpl,
      });
      break;
    }
    default:
      throw new ProfileUnavailableError(profile, `unknown voice provider "${profileCfg.voice}"`);
  }

  let grounder: VisionGrounder;
  switch (profileCfg.grounder) {
    case 'mock':
      grounder = getMock();
      break;
    case 'vlm':
    case 'anthropic-vlm': {
      const block = providerBlocks[profileCfg.grounder];
      const defaultApi: VlmApiKind = profileCfg.grounder === 'anthropic-vlm' ? 'anthropic-messages' : 'openai-chat';
      const api: VlmApiKind = block?.api ?? defaultApi;
      const defaultKeyEnv = api === 'anthropic-messages' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY';
      const apiKey = resolveApiKey(block, loaded.env, defaultKeyEnv);
      grounder = new VLMGrounderProvider({
        id: profileCfg.grounder,
        api,
        baseUrl:
          block?.baseUrl ||
          (api === 'anthropic-messages' ? 'https://api.anthropic.com/v1' : 'https://api.openai.com/v1'),
        model: block?.model || '',
        apiKey,
        bboxConvention: block?.bboxConvention as BboxConvention | undefined,
        prepareImage: deps.prepareVlmImage,
        fetchImpl: deps.fetchImpl,
      });
      break;
    }
    case 'vllm': {
      const block = providerBlocks['vllm'];
      const apiKey = resolveApiKey(block, loaded.env);
      grounder = new OpenSourceVLLMProvider({
        baseUrl: block?.baseUrl || DEFAULT_VLLM_BASE_URL,
        model: block?.model || DEFAULT_VLLM_GROUNDER_MODEL,
        apiKey,
        bboxConvention: block?.bboxConvention as BboxConvention | undefined,
        fetchImpl: deps.fetchImpl,
      });
      break;
    }
    default:
      throw new ProfileUnavailableError(profile, `unknown grounder provider "${profileCfg.grounder}"`);
  }

  let planner: DrawingPlanner;
  switch (profileCfg.planner) {
    case 'default':
      planner = new DefaultDrawingPlanner();
      break;
    default:
      throw new ProfileUnavailableError(profile, `unknown planner provider "${profileCfg.planner}"`);
  }

  return {
    voice,
    grounder,
    planner,
    egress: profileCfg.egress,
    profile,
  };
}

export {
  BUILTIN_DEMO_SCENARIO,
  DEFAULT_VLLM_BASE_URL,
  DEFAULT_VLLM_GROUNDER_MODEL,
  DEFAULT_VLLM_OMNI_MODEL,
  DefaultDrawingPlanner,
  OpenAIRealtimeProvider,
  OpenSourceVLLMProvider,
  ProfileUnavailableError,
  ProviderError,
  RealtimeEventMapper,
  SimulatedUserMockProvider,
  VLMGrounderProvider,
  VLLMOmniVoiceProvider,
  buildSendTextEvents,
  buildSessionUpdateEvent,
  buildSpeakAckEvent,
  buildStopTalkingEvents,
  buildToolOutputEvents,
  buildTurnDetection,
  buildWebRtcInterruptEvents,
  computeTargetPrecision,
  normBoxAreaFraction,
  parseStrictJsonObject,
  realClock,
};
export type {
  AudioFromRendererMessage,
  AudioToRendererMessage,
  DefaultDrawingPlannerOptions,
  DirectGroundingSpec,
  GroundingSpec,
  InterruptRecord,
  MockClock,
  MockScenario,
  OpenAIRealtimeProviderOptions,
  OpenSourceVLLMProviderOptions,
  PrepareVlmImageFn,
  PreparedVlmImage,
  RealtimeClientEvent,
  RealtimeServerEvent,
  ScenarioStep,
  SidecarGroundingRef,
  SimulatedUserMockProviderOptions,
  ToolOutputRecord,
  VLMGrounderOptions,
  VLLMOmniVoiceOptions,
  VlmApiKind,
};
