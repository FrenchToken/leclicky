// Config loader (SPEC §H). Main process only: it reads files and holds API keys.
//
// Layers, lowest to highest:
//   1. <root>/openclicky.config.json           (committed, no secrets)
//   2. <OPENCLICKY_HOME>/config.json           (user override, deep-merged; OPENCLICKY_HOME defaults to ~/.openclicky)
//   3. <root>/.env                             (tiny parser, no dotenv)
//   4. process environment                     (wins over .env)
//   5. OPENCLICKY_PROFILE / OPENCLICKY_VOICE_MODE (overrides `profile` / `voice.mode`)
// Strings may use ${VAR} or ${VAR:-default} (default when VAR is unset or empty).
// A profile whose providers miss a key or a required value is disabled with a reason; nothing throws
// for a missing key. If the chosen profile is disabled, the loader falls back to "mock-e2e".
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OpenClickyConfigSchema, type OpenClickyConfig, type ProfileConfig } from './schemas';

export type { OpenClickyConfig, ProfileConfig, ProviderConfig } from './schemas';

export const CONFIG_FILE_NAME = 'openclicky.config.json';
export const USER_CONFIG_FILE_NAME = 'config.json';
export const FALLBACK_PROFILE = 'mock-e2e';

export type EnvRecord = Readonly<Record<string, string | undefined>>;

// ── .env parser ────────────────────────────────────────────

/**
 * Parses KEY=VALUE lines. Supports `export ` prefix, `#` comments, blank lines,
 * single/double quoted values (double quotes understand \n \t \" \\), and inline ` #` comments
 * after unquoted values. Invalid lines are ignored.
 */
export function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!;
    let value = m[2]!;
    if (value.startsWith('"')) {
      const end = findClosingQuote(value, '"');
      value = (end > 0 ? value.slice(1, end) : value.slice(1)).replace(/\\([nrt"\\])/g, (_s, c: string) =>
        c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c,
      );
    } else if (value.startsWith("'")) {
      const end = value.indexOf("'", 1);
      value = end > 0 ? value.slice(1, end) : value.slice(1);
    } else {
      const hash = value.search(/\s#/);
      if (hash >= 0) value = value.slice(0, hash);
      value = value.trim();
    }
    out[key] = value;
  }
  return out;
}

function findClosingQuote(s: string, q: string): number {
  for (let i = 1; i < s.length; i++) {
    if (s[i] === '\\') { i++; continue; }
    if (s[i] === q) return i;
  }
  return -1;
}

// ── ${VAR} / ${VAR:-default} substitution ──────────────────

const VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(:-([^}]*))?\}/g;

/** Substitutes variables in one string; names that resolve to empty are pushed to `missing`. */
export function substituteVars(input: string, env: EnvRecord, missing?: Set<string>): string {
  return input.replace(VAR_RE, (_m, name: string, hasDefault: string | undefined, def: string | undefined) => {
    const v = env[name];
    if (v !== undefined && v !== '') return v;
    if (hasDefault !== undefined) return def ?? '';
    missing?.add(name);
    return '';
  });
}

/** Deep substitution over any JSON value. */
export function substituteDeep<T>(value: T, env: EnvRecord, missing?: Set<string>): T {
  if (typeof value === 'string') return substituteVars(value, env, missing) as T;
  if (Array.isArray(value)) return value.map((v) => substituteDeep(v, env, missing)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = substituteDeep(v, env, missing);
    return out as T;
  }
  return value;
}

/** Deep merge of plain objects; arrays and scalars in `over` replace `base`. */
export function deepMerge<T>(base: T, over: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(over)) return (over === undefined ? base : over) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in out ? deepMerge(out[k], v) : v;
  return out as T;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ── Profile capability (keys and required values) ──────────

export interface ProfileStatus {
  enabled: boolean;
  /** Human reason shown in the HUD when disabled, e.g. "OPENAI_API_KEY is not set". */
  reason?: string;
}

/** Providers that need no key and no config block. */
const BUILTIN_PROVIDERS = new Set(['mock', 'default']);

function providerRequirements(
  providerName: string,
  raw: Record<string, unknown> | undefined,
  resolved: Record<string, unknown> | undefined,
): { keys: string[]; vars: string[]; error?: string } {
  if (BUILTIN_PROVIDERS.has(providerName)) return { keys: [], vars: [] };
  if (!resolved) return { keys: [], vars: [], error: `provider "${providerName}" has no config block` };
  const keys: string[] = [];
  if (providerName === 'openai-realtime') keys.push('OPENAI_API_KEY');
  const api = resolved['api'];
  const baseUrl = typeof resolved['baseUrl'] === 'string' ? resolved['baseUrl'] : '';
  if (api === 'openai-chat' && /(^|\/\/)api\.openai\.com/.test(baseUrl)) keys.push('OPENAI_API_KEY');
  if (api === 'anthropic-messages') keys.push('ANTHROPIC_API_KEY');
  if (typeof resolved['apiKeyEnv'] === 'string') keys.push(resolved['apiKeyEnv']);
  // Variables without default used in model / baseUrl must be set.
  const vars = new Set<string>();
  for (const field of ['model', 'baseUrl']) {
    const v = raw?.[field];
    if (typeof v === 'string') substituteVars(v, {}, vars);
  }
  return { keys, vars: [...vars] };
}

export function evaluateProfile(
  profile: ProfileConfig,
  rawConfig: OpenClickyConfig,
  resolvedConfig: OpenClickyConfig,
  env: EnvRecord,
): ProfileStatus {
  const reasons: string[] = [];
  for (const slot of ['voice', 'grounder', 'planner'] as const) {
    const name = profile[slot];
    const req = providerRequirements(name, rawConfig.providers[name], resolvedConfig.providers[name]);
    if (req.error) reasons.push(req.error);
    for (const k of req.keys) if (!env[k]) reasons.push(`${k} is not set (needed by ${slot} "${name}")`);
    for (const v of req.vars) if (!env[v]) reasons.push(`${v} is not set (needed by ${slot} "${name}")`);
  }
  const unique = [...new Set(reasons)];
  return unique.length ? { enabled: false, reason: unique.join('; ') } : { enabled: true };
}

// ── Loader ───────────────────────────────────────────────────

export interface LoadConfigOptions {
  /** Folder holding openclicky.config.json and .env. Default: process.cwd(). */
  root?: string;
  /** Process environment. Default: process.env. */
  env?: EnvRecord;
  /** OS home folder (for the ~/.openclicky default). Default: os.homedir(). */
  homeDir?: string;
}

export interface LoadedConfig {
  /** Config after layering and ${VAR} substitution. */
  config: OpenClickyConfig;
  /** Name of the active profile (after OPENCLICKY_PROFILE and fallback). */
  profileName: string;
  profile: ProfileConfig;
  /** Profile requested before fallback (config or OPENCLICKY_PROFILE). */
  requestedProfile: string;
  /** Set when the requested profile was disabled or unknown and the loader fell back. */
  fallbackReason?: string;
  /** Status of every profile, for the HUD provider cycle. */
  profileStatus: Record<string, ProfileStatus>;
  /** OPENCLICKY_HOME (absolute). */
  home: string;
  /** Merged environment (.env < process env). Main process only: may contain keys. */
  env: EnvRecord;
  /** Files actually read, in order. */
  sources: string[];
  /** Variables referenced without default and not set. */
  missingVars: string[];
}

export class ConfigError extends Error {}

export function resolveHome(env: EnvRecord, homeDir: string = os.homedir()): string {
  const h = env['OPENCLICKY_HOME'];
  if (h) return path.resolve(h.startsWith('~') ? path.join(homeDir, h.slice(1)) : h);
  return path.join(homeDir, '.openclicky');
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new ConfigError(`cannot read ${file}: ${(e as Error).message}`);
  }
}

export function loadConfig(opts: LoadConfigOptions = {}): LoadedConfig {
  const root = opts.root ?? process.cwd();
  const procEnv = opts.env ?? process.env;
  const sources: string[] = [];

  const homeDir = opts.homeDir ?? os.homedir();
  const shouldLoadSharedEnv =
    opts.env === undefined || opts.homeDir !== undefined || Boolean(procEnv['LECLICKY_HOME']?.trim());
  const leclickyHome = procEnv['LECLICKY_HOME']?.trim() || path.join(homeDir, '.leclicky');
  const sharedEnvPath = path.join(leclickyHome, '.env');
  let sharedEnv: Record<string, string> = {};
  if (shouldLoadSharedEnv && existsSync(sharedEnvPath)) {
    sharedEnv = parseDotEnv(readFileSync(sharedEnvPath, 'utf8'));
    sources.push(sharedEnvPath);
  }

  // .env next (lower precedence than the process env), so OPENCLICKY_HOME may come from it.
  const dotEnvPath = path.join(root, '.env');
  let dotEnv: Record<string, string> = {};
  if (existsSync(dotEnvPath)) {
    dotEnv = parseDotEnv(readFileSync(dotEnvPath, 'utf8'));
    sources.push(dotEnvPath);
  }
  const env: Record<string, string | undefined> = { ...sharedEnv, ...dotEnv };
  for (const [k, v] of Object.entries(procEnv)) if (v !== undefined) env[k] = v;

  const home = resolveHome(env, homeDir);

  const repoPath = path.join(root, CONFIG_FILE_NAME);
  if (!existsSync(repoPath)) throw new ConfigError(`missing ${repoPath}`);
  let merged = readJson(repoPath);
  sources.unshift(repoPath);
  const userPath = path.join(home, USER_CONFIG_FILE_NAME);
  if (existsSync(userPath)) {
    merged = deepMerge(merged, readJson(userPath));
    sources.push(userPath);
  }

  const rawParsed = OpenClickyConfigSchema.safeParse(merged);
  if (!rawParsed.success) throw new ConfigError(`invalid config: ${rawParsed.error.message}`);
  const raw = rawParsed.data;

  const missing = new Set<string>();
  const resolved = substituteDeep(raw, env, missing);

  const envVoiceMode = env['OPENCLICKY_VOICE_MODE'];
  const voiceMode =
    envVoiceMode === 'hands-free' || envVoiceMode === 'toggle'
      ? envVoiceMode
      : resolved.voice?.mode ?? 'toggle';

  const profileStatus: Record<string, ProfileStatus> = {};
  for (const [name, p] of Object.entries(resolved.profiles)) profileStatus[name] = evaluateProfile(p, raw, resolved, env);

  const requestedProfile = env['OPENCLICKY_PROFILE'] || resolved.profile;
  let profileName = requestedProfile;
  let fallbackReason: string | undefined;
  if (!(requestedProfile in resolved.profiles)) {
    fallbackReason = `profile "${requestedProfile}" is not defined`;
  } else if (!profileStatus[requestedProfile]!.enabled) {
    fallbackReason = `profile "${requestedProfile}" is disabled: ${profileStatus[requestedProfile]!.reason}`;
  }
  if (fallbackReason) {
    if (FALLBACK_PROFILE in resolved.profiles && profileStatus[FALLBACK_PROFILE]!.enabled) profileName = FALLBACK_PROFILE;
    else {
      const firstEnabled = Object.keys(profileStatus).find((n) => profileStatus[n]!.enabled);
      if (!firstEnabled) throw new ConfigError(`no enabled profile (${fallbackReason})`);
      profileName = firstEnabled;
    }
  }

  return {
    config: { ...resolved, profile: profileName, voice: { mode: voiceMode } },
    profileName,
    profile: resolved.profiles[profileName]!,
    requestedProfile,
    fallbackReason,
    profileStatus,
    home,
    env,
    sources,
    missingVars: [...missing].sort(),
  };
}
