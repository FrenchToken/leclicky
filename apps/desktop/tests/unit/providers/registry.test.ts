import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../../src/shared/config';
import {
  DefaultDrawingPlanner,
  OpenAIRealtimeProvider,
  OpenSourceVLLMProvider,
  ProfileUnavailableError,
  SimulatedUserMockProvider,
  VLLMOmniVoiceProvider,
  VLMGrounderProvider,
  createProviders,
  listProfiles,
  type AudioRendererBridge,
} from '../../../src/providers';

// Isolated root containing only openclicky.config.json (no developer .env).
const isolatedRoot = mkdtempSync(path.join(os.tmpdir(), 'openclicky-reg-test-'));
copyFileSync(
  path.resolve(process.cwd(), 'openclicky.config.json'),
  path.join(isolatedRoot, 'openclicky.config.json'),
);
afterAll(() => {
  rmSync(isolatedRoot, { recursive: true, force: true });
});

function makeDummyBridge(): AudioRendererBridge {
  return {
    send: () => undefined,
    onMessage: () => () => undefined,
    ensureWindow: async () => undefined,
  };
}

describe('Provider registry & capability gate (D13)', () => {
  it('lists profiles with availability reasons when keys are absent', () => {
    const config = loadConfig({ root: isolatedRoot, env: {} });
    const profiles = listProfiles({ config });
    const byName = Object.fromEntries(profiles.map((p) => [p.name, p]));

    expect(byName['mock-e2e']?.available).toBe(true);
    expect(byName['mock-vllm']?.available).toBe(true);
    expect(byName['local-vllm']?.available).toBe(true);
    expect(byName['openai']?.available).toBe(false);
    expect(byName['openai']?.reason).toContain('OPENAI_API_KEY');
    expect(byName['anthropic']?.available).toBe(false);
    expect(byName['anthropic']?.reason).toContain('ANTHROPIC_API_KEY');
    expect(byName['mixed']?.available).toBe(false);
  });

  it('enforces capability gate: hands-free rejects vllm-omni (vad=none)', () => {
    const config = loadConfig({ root: isolatedRoot, env: {} });
    const profiles = listProfiles({ config, voiceMode: 'hands-free' });
    const localVllm = profiles.find((p) => p.name === 'local-vllm');
    expect(localVllm?.available).toBe(false);
    expect(localVllm?.reason).toContain('hands-free');

    expect(() => createProviders('local-vllm', { config, voiceMode: 'hands-free' })).toThrow(
      ProfileUnavailableError,
    );
  });

  it('shares one SimulatedUserMockProvider instance for mock-e2e voice and grounder', () => {
    const config = loadConfig({ root: isolatedRoot, env: {} });
    const set = createProviders('mock-e2e', { config });

    expect(set.profile).toBe('mock-e2e');
    expect(set.egress).toBe('mock');
    expect(set.voice).toBeInstanceOf(SimulatedUserMockProvider);
    expect(set.grounder).toBe(set.voice);
    expect(set.planner).toBeInstanceOf(DefaultDrawingPlanner);
  });

  it('swaps grounder cleanly in mock-vllm and local-vllm profiles', () => {
    const config = loadConfig({ root: isolatedRoot, env: {} });
    const mockVllm = createProviders('mock-vllm', { config });
    expect(mockVllm.voice).toBeInstanceOf(SimulatedUserMockProvider);
    expect(mockVllm.grounder).toBeInstanceOf(OpenSourceVLLMProvider);
    expect(mockVllm.egress).toBe('local');

    const localVllm = createProviders('local-vllm', { config });
    expect(localVllm.voice).toBeInstanceOf(VLLMOmniVoiceProvider);
    expect(localVllm.voice.capabilities.duplex).toBe(false);
    expect(localVllm.grounder).toBeInstanceOf(OpenSourceVLLMProvider);
  });

  it('throws ProfileUnavailableError when openai or anthropic profile lacks key or audioBridge', () => {
    const noKeyConfig = loadConfig({ root: isolatedRoot, env: {} });
    expect(() => createProviders('openai', { config: noKeyConfig })).toThrow(ProfileUnavailableError);
    expect(() => createProviders('anthropic', { config: noKeyConfig })).toThrow(ProfileUnavailableError);

    const withKeyConfig = loadConfig({
      root: isolatedRoot,
      env: {
        OPENAI_API_KEY: 'test-value',
        ANTHROPIC_API_KEY: 'test-value',
        OPENCLICKY_VLM_MODEL: 'gpt-4o',
      },
    });
    expect(() => createProviders('openai', { config: withKeyConfig })).toThrow(ProfileUnavailableError);

    const set = createProviders('openai', {
      config: withKeyConfig,
      audioBridge: makeDummyBridge(),
    });
    expect(set.voice).toBeInstanceOf(OpenAIRealtimeProvider);
    expect(set.grounder).toBeInstanceOf(VLMGrounderProvider);
    expect(set.egress).toBe('cloud');

    const ant = createProviders('anthropic', {
      config: withKeyConfig,
      audioBridge: makeDummyBridge(),
    });
    expect(ant.voice).toBeInstanceOf(OpenAIRealtimeProvider);
    expect(ant.grounder).toBeInstanceOf(VLMGrounderProvider);
    expect(ant.grounder.id).toBe('anthropic-vlm');
    expect(ant.grounder.bboxConvention).toBe('xyxy-abs-px');
    expect(ant.egress).toBe('cloud');
  });

  it('throws ProfileUnavailableError for unknown profile names', () => {
    const config = loadConfig({ root: isolatedRoot, env: {} });
    expect(() => createProviders('does-not-exist', { config })).toThrow(ProfileUnavailableError);
  });
});
