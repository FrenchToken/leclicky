import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export function parseEnvFile(filePath) {
  const out = {};
  if (!existsSync(filePath)) return out;
  const raw = readFileSync(filePath, 'utf8');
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
}

export function desktopKeys(root, env = process.env, home = homedir()) {
  const personal = parseEnvFile(path.join(env.LECLICKY_HOME?.trim() || path.join(home, '.leclicky'), '.env'));
  const project = parseEnvFile(path.join(root, '.env'));
  const value = name => (env[name] ?? project[name] ?? personal[name] ?? '').trim();
  return {openai: value('OPENAI_API_KEY'), anthropic: value('ANTHROPIC_API_KEY')};
}

export function requireRealtimeKey(root) {
  const key = desktopKeys(root).openai;
  if (!key) throw new Error('OpenAI Realtime requires OPENAI_API_KEY. Run ./start.sh --reconfigure. Create your key at https://platform.openai.com/api-keys.');
  return key;
}
