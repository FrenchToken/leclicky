import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ConfigError,
  deepMerge,
  loadConfig,
  parseDotEnv,
  resolveHome,
  substituteDeep,
  substituteVars,
} from '../../../src/shared/config';

const REPO_CONFIG = path.resolve(__dirname, '../../../openclicky.config.json');

let root: string;
let homeDir: string;
let ocHome: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'oc-config-root-'));
  homeDir = mkdtempSync(path.join(os.tmpdir(), 'oc-config-home-'));
  ocHome = path.join(homeDir, 'oc');
  copyFileSync(REPO_CONFIG, path.join(root, 'openclicky.config.json'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(homeDir, { recursive: true, force: true });
});

const load = (env: Record<string, string> = {}) =>
  loadConfig({ root, homeDir, env: { OPENCLICKY_HOME: ocHome, ...env } });

describe('substitution', () => {
  it('handles ${VAR} and ${VAR:-default}', () => {
    const missing = new Set<string>();
    expect(substituteVars('${A}', { A: 'x' }, missing)).toBe('x');
    expect(substituteVars('${A:-d}', {}, missing)).toBe('d');
    expect(substituteVars('${A:-d}', { A: '' }, missing)).toBe('d'); // empty counts as unset
    expect(substituteVars('${A:-}', {}, missing)).toBe('');
    expect(substituteVars('pre-${A}-${B:-http://h:8000/v1}', { A: 'a' }, missing)).toBe('pre-a-http://h:8000/v1');
    expect(missing.size).toBe(0);
    expect(substituteVars('${NOPE}', {}, missing)).toBe('');
    expect([...missing]).toEqual(['NOPE']);
    expect(substituteVars('$NOT_A_VAR and ${', {}, missing)).toBe('$NOT_A_VAR and ${');
  });
  it('substitutes deep in objects and arrays, leaving other types', () => {
    expect(substituteDeep({ a: ['${X}', 1, true], b: { c: '${Y:-y}' }, n: null }, { X: 'x' })).toEqual({
      a: ['x', 1, true], b: { c: 'y' }, n: null,
    });
  });
  it('deep-merges objects, replaces arrays and scalars', () => {
    expect(deepMerge({ a: { b: 1, c: 2 }, l: [1, 2] }, { a: { c: 3 }, l: [9] })).toEqual({ a: { b: 1, c: 3 }, l: [9] });
  });
});

describe('.env parser', () => {
  it('parses quotes, comments, export prefix and inline comments', () => {
    const env = parseDotEnv(
      [
        '# comment',
        '',
        'OPENAI_API_KEY=sk-test-123',
        'export OPENCLICKY_PROFILE=mock-vllm',
        'QUOTED="hello # not a comment\\nline2"',
        "SINGLE='raw $value'",
        'INLINE=value # trailing comment',
        'EMPTY=',
        'not a line',
        '  SPACED  =  padded  ',
      ].join('\n'),
    );
    expect(env).toEqual({
      OPENAI_API_KEY: 'sk-test-123',
      OPENCLICKY_PROFILE: 'mock-vllm',
      QUOTED: 'hello # not a comment\nline2',
      SINGLE: 'raw $value',
      INLINE: 'value',
      EMPTY: '',
      SPACED: 'padded',
    });
  });
});

describe('OPENCLICKY_HOME', () => {
  it('defaults to ~/.openclicky and honours the override', () => {
    expect(resolveHome({}, '/Users/x')).toBe('/Users/x/.openclicky');
    expect(resolveHome({ OPENCLICKY_HOME: '/tmp/oc' }, '/Users/x')).toBe('/tmp/oc');
    expect(resolveHome({ OPENCLICKY_HOME: '~/alt' }, '/Users/x')).toBe('/Users/x/alt');
  });
});

describe('loadConfig', () => {
  it('defaults to the Realtime profile when its key is present', () => {
    const c = load({ OPENAI_API_KEY: 'synthetic-only' });
    expect(c.profileName).toBe('openai');
    expect(c.profile).toEqual({ voice: 'openai-realtime', grounder: 'vlm', planner: 'default', egress: 'cloud' });
    expect(c.config.voice).toEqual({ mode: 'toggle' });
    expect(c.fallbackReason).toBeUndefined();
    expect(c.home).toBe(ocHome);
    expect(c.config.providers['vllm']!.baseUrl).toBe('http://127.0.0.1:8000/v1');
    expect(c.config.providers['vllm']!.model).toBe('Qwen/Qwen3-VL-8B-Instruct');
    expect(c.config.providers['vllm-omni']!.model).toBe('Qwen/Qwen3-Omni-30B-A3B-Instruct');
    expect(c.config.providers['vlm']!.model).toBe('gpt-4o');
    expect(c.missingVars).toEqual([]);
    expect(c.sources).toEqual([path.join(root, 'openclicky.config.json')]);
  });

  it('supports opt-in hands-free voice mode via user config or OPENCLICKY_VOICE_MODE', () => {
    mkdirSync(ocHome, { recursive: true });
    writeFileSync(path.join(ocHome, 'config.json'), JSON.stringify({ voice: { mode: 'hands-free' } }));
    expect(load().config.voice).toEqual({ mode: 'hands-free' });
    expect(load({ OPENCLICKY_VOICE_MODE: 'toggle' }).config.voice).toEqual({ mode: 'toggle' });
  });

  it('substitutes env values over defaults', () => {
    const c = load({ OPENCLICKY_VLLM_BASE_URL: 'http://127.0.0.1:9999/v1', OPENCLICKY_VLLM_MODEL: 'my/model' });
    expect(c.config.providers['vllm']!.baseUrl).toBe('http://127.0.0.1:9999/v1');
    expect(c.config.providers['vllm-omni']!.baseUrl).toBe('http://127.0.0.1:9999/v1');
    expect(c.config.providers['vllm']!.model).toBe('my/model');
  });

  it('OPENCLICKY_PROFILE overrides the profile', () => {
    const c = load({ OPENCLICKY_PROFILE: 'mock-vllm' });
    expect(c.profileName).toBe('mock-vllm');
    expect(c.config.profile).toBe('mock-vllm');
    expect(c.profile.grounder).toBe('vllm');
    expect(c.profile.egress).toBe('local');
  });

  it('disables a cloud profile with a reason when the key is missing, and falls back to mock-e2e', () => {
    const c = load({ OPENCLICKY_PROFILE: 'openai' });
    expect(c.requestedProfile).toBe('openai');
    expect(c.profileName).toBe('mock-e2e');
    expect(c.profileStatus['openai']!.enabled).toBe(false);
    expect(c.profileStatus['openai']!.reason).toContain('OPENAI_API_KEY is not set');
    expect(c.profileStatus['mixed']).toEqual({
      enabled: false, reason: 'OPENAI_API_KEY is not set (needed by voice "openai-realtime")',
    });
    expect(c.profileStatus['local-vllm']).toEqual({ enabled: true });
    expect(c.profileStatus['mock-vllm']).toEqual({ enabled: true });
    expect(c.fallbackReason).toMatch(/profile "openai" is disabled: .*OPENAI_API_KEY/);
  });

  it('enables the cloud profile once the key and model are set', () => {
    const c = load({ OPENCLICKY_PROFILE: 'openai', OPENAI_API_KEY: 'sk-test', OPENCLICKY_VLM_MODEL: 'gpt-vision' });
    expect(c.profileName).toBe('openai');
    expect(c.profileStatus['openai']).toEqual({ enabled: true });
    expect(c.config.providers['vlm']!.model).toBe('gpt-vision');
  });

  it('reads .env, with the process env winning', () => {
    writeFileSync(path.join(root, '.env'), 'OPENAI_API_KEY=sk-from-dotenv\nOPENCLICKY_VLM_MODEL=from-dotenv\nOPENCLICKY_PROFILE=openai\n');
    const c = load({ OPENCLICKY_VLM_MODEL: 'from-process' });
    expect(c.profileName).toBe('openai');
    expect(c.env['OPENAI_API_KEY']).toBe('sk-from-dotenv');
    expect(c.config.providers['vlm']!.model).toBe('from-process');
    expect(c.sources).toContain(path.join(root, '.env'));
  });

  it('deep-merges the user config from OPENCLICKY_HOME', () => {
    mkdirSync(ocHome, { recursive: true });
    writeFileSync(path.join(ocHome, 'config.json'), JSON.stringify({ profile: 'mock-vllm', logger: { enabled: true } }));
    const c = load();
    expect(c.profileName).toBe('mock-vllm');
    expect(c.config.logger).toEqual({ enabled: true, redact: true });
    expect(c.sources).toContain(path.join(ocHome, 'config.json'));
  });

  it('falls back when the requested profile does not exist', () => {
    const c = load({ OPENCLICKY_PROFILE: 'nope' });
    expect(c.profileName).toBe('mock-e2e');
    expect(c.fallbackReason).toBe('profile "nope" is not defined');
  });

  it('throws ConfigError on a missing or invalid config file', () => {
    rmSync(path.join(root, 'openclicky.config.json'));
    expect(() => load()).toThrow(ConfigError);
    writeFileSync(path.join(root, 'openclicky.config.json'), JSON.stringify({ profile: 'x', profiles: {} }));
    expect(() => load()).toThrow(ConfigError);
  });
});
