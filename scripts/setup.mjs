#!/usr/bin/env node
import {availablePort, openWhenListening} from './local-launch.mjs';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

import { desktopKeys, parseEnvFile } from '../apps/desktop/scripts/credentials.mjs';
export { parseEnvFile };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DESKTOP_ROOT = path.join(ROOT, 'apps', 'desktop');

const LINKS = {
  node: 'https://nodejs.org/en/download',
  pnpm: 'https://pnpm.io/installation',
  claude: 'https://docs.anthropic.com/en/docs/claude-code/overview',
  codex: 'https://github.com/openai/codex',
  antigravity: 'https://antigravity.google',
  openaiKeys: 'https://platform.openai.com/api-keys',
  anthropicKeys: 'https://console.anthropic.com/settings/keys',
  ollama: 'https://ollama.com/download',
};

const MODES = {
  quickstart: {
    id: 'quickstart',
    label: 'Offline Web Quickstart (no OPENAI_API_KEY, no global pnpm) — DOM overlay, Camera AR & Draw-While-Speaking',
    desktopProfile: null,
    launch: 'quickstart',
  },
  demo: {
    id: 'demo',
    label: 'Browser demo on loopback — OpenAI GPT Realtime voice + DOM overlay + background agent',
    desktopProfile: 'openai',
    launch: 'demo',
  },
  openai: {
    id: 'openai',
    label: 'Desktop overlay — OpenAI GPT Realtime voice + OpenAI vision (needs OPENAI_API_KEY)',
    desktopProfile: 'openai',
    launch: 'desktop',
  },
  anthropic: {
    id: 'anthropic',
    label: 'Desktop overlay — OpenAI GPT Realtime voice + Anthropic vision (needs OPENAI_API_KEY + ANTHROPIC_API_KEY)',
    desktopProfile: 'anthropic',
    launch: 'desktop',
  },
  local: {
    id: 'local',
    label: 'Desktop overlay — OpenAI GPT Realtime voice + local Ollama/vLLM vision endpoint',
    desktopProfile: 'mixed',
    launch: 'desktop',
  },
};

const BACKGROUND_AGENTS = {
  auto: {
    id: 'auto',
    label: 'Auto (Antigravity -> OpenAI -> Local Ollama/vLLM -> Claude Code -> Codex)',
  },
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code CLI (`claude` — local login, no extra API key)',
  },
  codex: {
    id: 'codex',
    label: 'Codex CLI (`codex` — local login, no extra API key)',
  },
  antigravity: {
    id: 'antigravity',
    label: 'Antigravity CLI (`agy` — local login, no extra API key)',
  },
  openai: {
    id: 'openai',
    label: 'OpenAI Responses API (reuses OPENAI_API_KEY)',
  },
  local: {
    id: 'local',
    label: 'Local Ollama / vLLM (100% local open-source weights)',
  },
};

export function resolveConfigPaths(env = process.env, homeDir = os.homedir()) {
  const leclickyHome = env.LECLICKY_HOME?.trim()
    ? path.resolve(env.LECLICKY_HOME.trim())
    : path.join(homeDir, '.leclicky');
  const openclickyHome = env.OPENCLICKY_HOME?.trim()
    ? path.resolve(env.OPENCLICKY_HOME.trim())
    : path.join(homeDir, '.openclicky');
  return {
    leclickyHome,
    openclickyHome,
    envFile: path.join(leclickyHome, '.env'),
    setupFile: path.join(leclickyHome, 'setup.json'),
    desktopConfigFile: path.join(openclickyHome, 'config.json'),
  };
}

function serializeEnvValue(value) {
  const safe = String(value).replace(/[\r\n]/g, '');
  if (/^[A-Za-z0-9_./:@+-]+$/.test(safe)) return safe;
  return `"${safe.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function writeEnvFile(filePath, updates) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existing = parseEnvFile(filePath);
  const merged = { ...existing };
  for (const [k, v] of Object.entries(updates)) {
    if (v === undefined) continue;
    if (v === '') delete merged[k];
    else merged[k] = v;
  }
  const lines = ['# LeClicky local configuration (mode 0600 — keep private, never commit)'];
  for (const [k, v] of Object.entries(merged)) {
    lines.push(`${k}=${serializeEnvValue(v)}`);
  }
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${lines.join('\n')}\n`, { flag: 'wx', mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, filePath);
    chmodSync(filePath, 0o600);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function writeJsonSecure(filePath, data) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, filePath);
    chmodSync(filePath, 0o600);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function runProbe(cmd, args, env = process.env) {
  try {
    return spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000, env });
  } catch (error) {
    return { status: null, stdout: '', stderr: '', error };
  }
}

function resolveUserCli(cmd, env = process.env, homeDir = os.homedir()) {
  const probe = runProbe(cmd, ['--version'], env);
  if (probe.status === 0) return { bin: cmd, probe };
  for (const dir of [path.join(homeDir, '.local', 'bin'), path.join(homeDir, '.bun', 'bin')]) {
    const candidate = path.join(dir, cmd);
    if (!existsSync(candidate)) continue;
    const hit = runProbe(candidate, ['--version'], env);
    if (hit.status === 0) return { bin: candidate, probe: hit };
  }
  return { bin: null, probe };
}

export function detectEnvironment(env = process.env, homeDir = os.homedir()) {
  const paths = resolveConfigPaths(env, homeDir);
  const keys = desktopKeys(DESKTOP_ROOT, env, homeDir);
  const savedEnv = parseEnvFile(paths.envFile);
  const setupState = readJsonSafe(paths.setupFile);
  const desktopConfig = readJsonSafe(paths.desktopConfigFile);

  const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
  const pnpmProbe = runProbe('pnpm', ['--version'], env);

  const claudeCli = resolveUserCli('claude', env, homeDir);
  let claudeLoggedIn = false;
  if (claudeCli.bin) {
    const auth = runProbe(claudeCli.bin, ['auth', 'status', '--json'], env);
    if (auth.status === 0) {
      try {
        const parsed = JSON.parse(auth.stdout || '{}');
        claudeLoggedIn = Boolean(parsed.loggedIn);
      } catch {
        claudeLoggedIn = /"loggedIn"\s*:\s*true/i.test(auth.stdout || '');
      }
    }
  }

  const codexCli = resolveUserCli('codex', env, homeDir);
  let codexLoggedIn = false;
  if (codexCli.bin) {
    const auth = runProbe(codexCli.bin, ['login', 'status'], env);
    const combined = `${auth.stdout || ''}\n${auth.stderr || ''}`;
    codexLoggedIn = auth.status === 0 && /logged in/i.test(combined) && !/not logged in/i.test(combined);
  }

  const agyCli = resolveUserCli('agy', env, homeDir);
  const antigravityVersion = agyCli.bin
    ? (agyCli.probe.stdout || agyCli.probe.stderr || '').trim().split(/\r?\n/)[0] || null
    : null;

  const ollamaProbe = runProbe('ollama', ['--version'], env);

  const hasOpenAiKey = Boolean(keys.openai);
  const hasAnthropicKey = Boolean(keys.anthropic);
  const rawAgent = env.LECLICKY_MODEL_PROVIDER?.trim() || savedEnv.LECLICKY_MODEL_PROVIDER || setupState.backgroundAgent || 'auto';
  const backgroundAgent = Object.hasOwn(BACKGROUND_AGENTS, rawAgent) ? rawAgent : 'auto';

  return {
    nodeVersion: process.versions.node,
    nodeOk: nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 12),
    pnpmInstalled: pnpmProbe.status === 0,
    pnpmVersion: pnpmProbe.status === 0 ? (pnpmProbe.stdout || '').trim() : null,
    claudeInstalled: Boolean(claudeCli.bin),
    claudeBin: claudeCli.bin,
    claudeLoggedIn,
    codexInstalled: Boolean(codexCli.bin),
    codexBin: codexCli.bin,
    codexLoggedIn,
    antigravityInstalled: Boolean(agyCli.bin),
    antigravityBin: agyCli.bin,
    antigravityVersion,
    ollamaInstalled: ollamaProbe.status === 0,
    hasOpenAiKey,
    hasAnthropicKey,
    backgroundAgent,
    configured: Boolean(hasOpenAiKey && setupState.version === 2 && Object.hasOwn(MODES, setupState.mode)
      && MODES[setupState.mode].desktopProfile !== null
      && desktopConfig.profile === MODES[setupState.mode].desktopProfile
      && (setupState.mode !== 'anthropic' || hasAnthropicKey)),
    savedMode: setupState.mode ?? null,
    savedProfile: desktopConfig.profile ?? null,
    paths,
  };
}

function parseArgs(argv) {
  const opts = {
    reconfigure: false,
    noLaunch: false,
    check: false,
    json: false,
    mode: null,
    agent: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--reconfigure' || a === '--setup') opts.reconfigure = true;
    else if (a === '--quickstart') opts.mode = 'quickstart';
    else if (a === '--no-launch') opts.noLaunch = true;
    else if (a === '--check') opts.check = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (a.startsWith('--mode=')) opts.mode = a.slice('--mode='.length);
    else if (a === '--agent' && argv[i + 1]) opts.agent = argv[++i];
    else if (a.startsWith('--agent=')) opts.agent = a.slice('--agent='.length);
    else {
      throw new Error(`Unknown option: ${a}\nRun "./install.sh --help" to see valid options.`);
    }
  }
  if (opts.mode && !Object.hasOwn(MODES, opts.mode)) {
    throw new Error(`Unknown mode "${opts.mode}". Valid modes: ${Object.keys(MODES).join(', ')}.`);
  }
  if (opts.agent && !Object.hasOwn(BACKGROUND_AGENTS, opts.agent)) {
    throw new Error(`Unknown agent "${opts.agent}". Valid agents: ${Object.keys(BACKGROUND_AGENTS).join(', ')}.`);
  }
  return opts;
}

function createPrompter() {
  if (!process.stdin.isTTY) {
    let lines = null;
    let idx = 0;
    const ensureLines = () => {
      if (lines === null) {
        const raw = readFileSync(0, 'utf8');
        lines = raw.split(/\r?\n/);
      }
    };
    return {
      async ask(question) {
        ensureLines();
        process.stdout.write(question);
        const val = idx < lines.length ? lines[idx++] : '';
        process.stdout.write('\n');
        return val.trim();
      },
      async secret(label) {
        ensureLines();
        process.stdout.write(`${label} (hidden): \n`);
        const val = idx < lines.length ? lines[idx++] : '';
        return val.trim();
      },
      pause() {},
      resume() {},
      close() {},
    };
  }

  let rl = null;
  let ac = null;
  let cancelled = false;
  const ensureRl = () => {
    if (!rl) {
      ac = new AbortController();
      rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.on('SIGINT', () => {
        cancelled = true;
        process.stdout.write('\n');
        ac?.abort();
        rl?.close();
        rl = null;
      });
    }
    return rl;
  };
  const closeRl = () => {
    if (rl) {
      rl.close();
      rl = null;
    }
    ac = null;
  };

  return {
    async ask(question) {
      if (cancelled) throw new Error('Setup cancelled.');
      try {
        const iface = ensureRl();
        return (await iface.question(question, { signal: ac.signal })).trim();
      } catch (err) {
        if (cancelled || err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || err?.code === 'ERR_USE_AFTER_CLOSE') {
          throw new Error('Setup cancelled.');
        }
        throw err;
      }
    },
    async secret(label, mayKeep = false) {
      if (cancelled) throw new Error('Setup cancelled.');
      closeRl();
      return new Promise((resolve, reject) => {
        const stdin = process.stdin;
        const stdout = process.stdout;
        let value = '';
        const wasRaw = stdin.isRaw;
        stdin.setRawMode(true);
        stdin.resume();
        stdout.write(`${label} (${mayKeep ? "hidden; Enter keeps the existing key" : "hidden, required"}): `);

        const cleanup = () => {
          stdin.removeListener('data', onData);
          stdin.setRawMode(Boolean(wasRaw));
          stdin.pause();
        };

        const onData = (buf) => {
          const str = buf.toString('utf8');
          for (const ch of str) {
            if (ch === '\u0003') {
              cleanup();
              stdout.write('\n');
              reject(new Error('Setup cancelled.'));
              return;
            }
            if (ch === '\r' || ch === '\n') {
              cleanup();
              stdout.write('\n');
              resolve(value.trim());
              return;
            }
            if (ch === '\u007f' || ch === '\b') {
              if (value.length > 0) {
                value = value.slice(0, -1);
                stdout.write('\b \b');
              }
              continue;
            }
            if (ch >= ' ') {
              value += ch;
              stdout.write('*');
            }
          }
        };
        stdin.on('data', onData);
      });
    },
    pause() { closeRl(); },
    resume() {},
    close() { closeRl(); },
  };
}

function printStatus(info) {
  console.log('\nLeClicky — Just Talk. It Sees, Draws Live, and Acts (3-Tier Architecture)');
  console.log('─'.repeat(64));
  console.log(`Node.js          : v${info.nodeVersion} ${info.nodeOk ? '(OK)' : `(requires >= 22.12 — ${LINKS.node})`}`);
  console.log(`pnpm             : ${info.pnpmInstalled ? `${info.pnpmVersion} (OK)` : `missing (${LINKS.pnpm})`}`);
  console.log('');
  console.log('Tier 1 — Voice (Realtime, <300ms): OpenAI GPT Realtime (OPENAI_API_KEY)');
  console.log(`  OpenAI API key : ${info.hasOpenAiKey ? 'configured (hidden)' : `missing (required — ${LINKS.openaiKeys})`}`);
  console.log('  Note           : OpenAI GPT Realtime uses API billing (separate from ChatGPT / Claude subscriptions).');
  console.log('');
  console.log('Tier 2 — Vision (VLM, ~1-2s): OpenAI VLM (same OPENAI_API_KEY; desktop also supports Anthropic or Local VLM) — powers Camera AR & no-DOM desktop');
  console.log(`  OpenAI VLM     : ${info.hasOpenAiKey ? 'ready (reuses OPENAI_API_KEY)' : 'needs OPENAI_API_KEY'}`);
  console.log(`  Anthropic key  : ${info.hasAnthropicKey ? 'configured (hidden)' : 'not set (optional — only needed for Desktop Anthropic vision)'}`);
  console.log('');
  console.log('Tier 3 — Deep / Coding Agents (async background): Claude Code, Codex, Antigravity, OpenAI Responses, or Local Ollama/vLLM');
  console.log('  Scope          : configures @leclicky/server, Browser Demo, and Web Quickstart (native Electron desktop overlay uses desktop profile: openai / anthropic / local).');
  console.log(
    `  Claude Code    : ${
      info.claudeInstalled
        ? info.claudeLoggedIn
          ? 'installed & logged in (ready)'
          : 'installed, not logged in (run "claude auth login")'
        : `not installed (optional — ${LINKS.claude})`
    }`,
  );
  console.log(
    `  Codex CLI      : ${
      info.codexInstalled
        ? info.codexLoggedIn
          ? 'installed & logged in (ready)'
          : 'installed, not logged in (run "codex login")'
        : `not installed (optional — ${LINKS.codex})`
    }`,
  );
  console.log(
    `  Antigravity    : ${
      info.antigravityInstalled
        ? `installed${info.antigravityVersion ? ` (${info.antigravityVersion})` : ''} (ready)`
        : `not installed (optional — ${LINKS.antigravity})`
    }`,
  );
  console.log(
    `  Ollama         : ${info.ollamaInstalled ? 'installed (local open-source models)' : `not installed (optional — ${LINKS.ollama})`}`,
  );
  console.log('');
  console.log(`Saved setup      : ${info.configured ? `${info.savedMode} (profile: ${info.savedProfile ?? 'mock-e2e'})` : 'not configured yet'}`);
  console.log(`Tier 3 default   : ${info.backgroundAgent}`);
  console.log(`Config folder    : ${info.paths.leclickyHome}`);
  console.log('');
}

function agentStatusBadge(id, info) {
  if (id === 'claude-code') {
    if (info.claudeInstalled && info.claudeLoggedIn) return ' [ready]';
    if (info.claudeInstalled) return ' [installed, login needed]';
    return ' [not installed]';
  }
  if (id === 'codex') {
    if (info.codexInstalled && info.codexLoggedIn) return ' [ready]';
    if (info.codexInstalled) return ' [installed, login needed]';
    return ' [not installed]';
  }
  if (id === 'antigravity') {
    return info.antigravityInstalled ? ' [ready]' : ' [not installed]';
  }
  if (id === 'openai') {
    return info.hasOpenAiKey ? ' [ready]' : ' [uses OPENAI_API_KEY]';
  }
  if (id === 'local') {
    return info.ollamaInstalled ? ' [ollama detected]' : ' [local Ollama/vLLM]';
  }
  return '';
}

async function runWizard(info, opts) {
  const { paths } = info;
  const existingEnv = parseEnvFile(paths.envFile);
  const existingDesktopConfig = readJsonSafe(paths.desktopConfigFile);
  const rl = createPrompter();

  try {
    printStatus(info);

    let mode = opts.mode;
    if (!mode) {
      console.log('Choose how to run LeClicky:');
      const order = ['openai', 'demo', 'quickstart', 'anthropic', 'local'];
      order.forEach((id, idx) => {
        const current = info.savedMode === id ? ' [current]' : '';
        console.log(`  ${idx + 1}. ${MODES[id].label}${current}`);
      });
      const defaultIdx = Math.max(1, order.indexOf(info.savedMode) + 1);
      const answer = await rl.ask(`\nSelect [1-${order.length}] (default ${defaultIdx}): `);
      const chosenIdx = answer ? Number(answer) : defaultIdx;
      if (!Number.isInteger(chosenIdx) || chosenIdx < 1 || chosenIdx > order.length) {
        throw new Error(`Invalid selection "${answer}". Enter a number between 1 and ${order.length}.`);
      }
      mode = order[chosenIdx - 1];
    }

    if (mode === 'quickstart') {
      const backgroundAgent = opts.agent || info.backgroundAgent || 'auto';
      if (opts.agent) {
        writeEnvFile(paths.envFile, { LECLICKY_MODEL_PROVIDER: backgroundAgent });
      }
      console.log('\nOffline Web Quickstart ready (zero OPENAI_API_KEY, zero global pnpm required).');
      console.log('  Run anytime    : node examples/quickstart-web/server.mjs (or ./install.sh --quickstart)');
      console.log(`  Tier 3 default : ${BACKGROUND_AGENTS[backgroundAgent].label}`);
      console.log('  Tier 3 scope   : @leclicky/server, Browser Demo, and Web Quickstart (native Electron desktop overlay uses desktop profile: openai / anthropic / local).');
      console.log('  Realtime voice : add OPENAI_API_KEY anytime with ./install.sh --reconfigure (or pnpm run setup).');
      return { mode: 'quickstart', launch: 'quickstart', desktopProfile: null, backgroundAgent };
    }

    const modeDef = MODES[mode];
    const envUpdates = {};
    const desktopProfile = modeDef.desktopProfile;
    async function requireCredential(name, present, url, reason) {
      if (present) {
        if (opts.mode || !process.stdin.isTTY) return 'ok';
        const replace = (await rl.ask(`Replace stored ${name}? [y/N]: `)).toLowerCase();
        if (replace !== 'y' && replace !== 'yes') return 'ok';
      }
      console.log(`${name}: ${reason}`);
      console.log(`Create your key at ${url}.`);
      if (opts.mode && !process.stdin.isTTY) throw new Error(`Set ${name} or run ./install.sh interactively.`);
      const value = (await rl.secret(name, present)).trim();
      if (!value) {
        if (present) return 'ok';
        if (name === 'OPENAI_API_KEY') {
          console.log('\nWhy Realtime voice needs OPENAI_API_KEY:');
          console.log('  OpenAI GPT Realtime WebRTC uses OpenAI API billing (separate from ChatGPT / Claude subscriptions).');
          console.log('  You can still try LeClicky immediately with zero API key using the offline Web Quickstart');
          console.log('  (DOM overlay, 30 fps Camera AR, Draw-While-Speaking, Wake Word): node examples/quickstart-web/server.mjs');
          const tryOffline = (await rl.ask('\nLaunch the offline Web Quickstart right now instead? [Y/n]: ')).toLowerCase();
          if (tryOffline === '' || tryOffline === 'y' || tryOffline === 'yes') {
            return 'quickstart';
          }
        }
        throw new Error(`${name} is required. No settings were saved.`);
      }
      envUpdates[name] = value;
      return 'ok';
    }
    const openAiCredStatus = await requireCredential(
      'OPENAI_API_KEY',
      info.hasOpenAiKey,
      LINKS.openaiKeys,
      'required for OpenAI GPT Realtime voice (uses OpenAI API billing; separate from ChatGPT/Claude subscriptions).',
    );
    if (openAiCredStatus === 'quickstart') {
      console.log('\nSwitching to Offline Web Quickstart (no settings were saved; run ./install.sh --reconfigure anytime to add OPENAI_API_KEY).');
      return { mode: 'quickstart', launch: 'quickstart', desktopProfile: null, backgroundAgent: opts.agent || info.backgroundAgent || 'auto' };
    }

    if (mode === 'openai' || mode === 'demo') {
      const currentVlm = existingEnv.OPENCLICKY_VLM_MODEL || process.env.OPENCLICKY_VLM_MODEL || 'gpt-4o';
      if (opts.reconfigure && !opts.mode) {
        const vlm = await rl.ask(`  OpenAI vision model (default ${currentVlm}): `);
        envUpdates.OPENCLICKY_VLM_MODEL = vlm || currentVlm;
      } else {
        envUpdates.OPENCLICKY_VLM_MODEL = currentVlm;
      }
    } else if (mode === 'anthropic') {
      console.log('\nOpenAI voice + Anthropic vision profile:');
      console.log(`  • OpenAI API key (Realtime voice): ${LINKS.openaiKeys}`);
      console.log(`  • Anthropic API key (Vision):      ${LINKS.anthropicKeys}`);
      console.log('    (ChatGPT and Claude subscriptions do not cover API billing.)');
      await requireCredential(
        'ANTHROPIC_API_KEY',
        info.hasAnthropicKey,
        LINKS.anthropicKeys,
        'required for Anthropic desktop screen vision.',
      );
    } else if (mode === 'local') {
      console.log('\nLocal vision endpoint with OpenAI Realtime voice:');
      const currentUrl = existingEnv.OPENCLICKY_VLLM_BASE_URL || 'http://127.0.0.1:8000/v1';
      const currentModel = existingEnv.OPENCLICKY_VLLM_MODEL || 'Qwen/Qwen3-VL-8B-Instruct';
      if (!opts.mode) {
        const url = await rl.ask(`  Local OpenAI-compatible base URL (default ${currentUrl}): `);
        const model = await rl.ask(`  Local vision model name (default ${currentModel}): `);
        envUpdates.OPENCLICKY_VLLM_BASE_URL = url || currentUrl;
        envUpdates.OPENCLICKY_VLLM_MODEL = model || currentModel;
      } else {
        envUpdates.OPENCLICKY_VLLM_BASE_URL = currentUrl;
        envUpdates.OPENCLICKY_VLLM_MODEL = currentModel;
      }
    }

    let backgroundAgent = opts.agent || info.backgroundAgent || 'auto';
    if (!opts.agent && process.stdin.isTTY && !opts.mode) {
      console.log('\nChoose default Tier 3 deep / coding agent (async background — CLI agents need no extra API key):');
      console.log('  Applies to @leclicky/server, Browser Demo, and Web Quickstart (native Electron desktop uses desktop profile: openai/anthropic/local).');
      const agentOrder = ['auto', 'claude-code', 'codex', 'antigravity', 'openai', 'local'];
      agentOrder.forEach((id, idx) => {
        const current = backgroundAgent === id ? ' [current]' : '';
        console.log(`  ${idx + 1}. ${BACKGROUND_AGENTS[id].label}${agentStatusBadge(id, info)}${current}`);
      });
      const defaultAgentIdx = Math.max(1, agentOrder.indexOf(backgroundAgent) + 1);
      const answer = await rl.ask(`\nSelect background agent [1-${agentOrder.length}] (default ${defaultAgentIdx}): `);
      const chosenIdx = answer ? Number(answer) : defaultAgentIdx;
      if (!Number.isInteger(chosenIdx) || chosenIdx < 1 || chosenIdx > agentOrder.length) {
        throw new Error(`Invalid selection "${answer}". Enter a number between 1 and ${agentOrder.length}.`);
      }
      backgroundAgent = agentOrder[chosenIdx - 1];

      if (backgroundAgent === 'claude-code' && info.claudeInstalled && !info.claudeLoggedIn) {
        const loginChoice = (await rl.ask('  Claude Code CLI is not logged in. Run "claude auth login" now? [y/N]: ')).toLowerCase();
        if (loginChoice === 'y' || loginChoice === 'yes') {
          rl.pause();
          spawnSync(info.claudeBin || 'claude', ['auth', 'login'], { stdio: 'inherit' });
          rl.resume();
        }
      } else if (backgroundAgent === 'codex' && info.codexInstalled && !info.codexLoggedIn) {
        const loginChoice = (await rl.ask('  Codex CLI is not logged in. Run "codex login" now? [y/N]: ')).toLowerCase();
        if (loginChoice === 'y' || loginChoice === 'yes') {
          rl.pause();
          spawnSync(info.codexBin || 'codex', ['login'], { stdio: 'inherit' });
          rl.resume();
        }
      } else if (backgroundAgent === 'antigravity' && !info.antigravityInstalled) {
        console.log(`  Antigravity CLI (\`agy\`) was not detected. Install/sign in at ${LINKS.antigravity}`);
      }
    }
    envUpdates.LECLICKY_MODEL_PROVIDER = backgroundAgent;

    if (Object.keys(envUpdates).length > 0) {
      writeEnvFile(paths.envFile, envUpdates);
    }

    const nextDesktopConfig = { ...existingDesktopConfig, profile: desktopProfile };
    writeJsonSecure(paths.desktopConfigFile, nextDesktopConfig);
    writeJsonSecure(paths.setupFile, {
      version: 2,
      mode,
      launch: modeDef.launch,
      desktopProfile,
      backgroundAgent,
      updatedAt: new Date().toISOString(),
    });

    const tier2Summary = mode === 'anthropic'
      ? 'Anthropic VLM (ANTHROPIC_API_KEY) — powers Camera AR & no-DOM desktop'
      : mode === 'local'
        ? `Local VLM (${envUpdates.OPENCLICKY_VLLM_MODEL || 'Qwen/Qwen3-VL-8B-Instruct'}) — powers Camera AR & no-DOM desktop`
        : 'OpenAI VLM (same OPENAI_API_KEY; desktop also supports Anthropic or Local VLM) — powers Camera AR & no-DOM desktop';

    console.log(`\nSaved LeClicky configuration (${mode} -> profile "${desktopProfile}", Tier 3 agent "${backgroundAgent}").`);
    console.log('3-Tier Architecture:');
    console.log('  Tier 1 — Voice (Realtime, <300ms): OpenAI GPT Realtime (OPENAI_API_KEY)');
    console.log(`  Tier 2 — Vision (VLM, ~1-2s): ${tier2Summary}`);
    console.log(`  Tier 3 — Deep / Coding Agents (async background): ${BACKGROUND_AGENTS[backgroundAgent].label}`);
    console.log('  Tier 3 scope — configures @leclicky/server, Browser Demo, and Web Quickstart (native Electron desktop overlay uses desktop profile: openai / anthropic / local).');
    console.log('Reopen setup anytime with: ./install.sh --reconfigure (or pnpm run setup)');
    return { mode, launch: modeDef.launch, desktopProfile, backgroundAgent };
  } finally {
    rl.close();
  }
}

async function launchMode(launch) {
  const env = {...process.env};
  if (launch === 'quickstart') {
    const quickstartScript = path.join(ROOT, 'examples', 'quickstart-web', 'server.mjs');
    const port = await availablePort(env.PORT || 4390, Boolean(env.PORT));
    env.PORT = String(port);
    console.log(`\nStarting LeClicky Offline Web Quickstart (http://127.0.0.1:${port})...`);
    const child = spawn(process.execPath, [quickstartScript], { cwd: ROOT, stdio: 'inherit', env });
    void openWhenListening(child, Number(env.PORT));
    for (const sig of ['SIGINT', 'SIGTERM']) {
      process.on(sig, () => child.kill(sig));
    }
    child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
    return;
  }
  if (launch === "demo") {
    const http = await availablePort(env.WEB_GUIDE_HTTP_PORT || 4321, Boolean(env.WEB_GUIDE_HTTP_PORT));
    env.WEB_GUIDE_HTTP_PORT = String(http);
    env.WEB_GUIDE_HTTPS_PORT = String(await availablePort(env.WEB_GUIDE_HTTPS_PORT || 4322, Boolean(env.WEB_GUIDE_HTTPS_PORT), [http]));
  }
  const script = launch === 'demo' ? 'start:demo' : 'start:desktop';
  console.log(`\nStarting LeClicky (${script})...`);
  const child = spawn('pnpm', [script], { cwd: ROOT, stdio: 'inherit', env });
  if (launch === "demo") void openWhenListening(child, Number(env.WEB_GUIDE_HTTP_PORT));
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => child.kill(sig));
  }
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`LeClicky — Just Talk. It Sees, Draws Live, and Acts (MIT)
Usage: ./install.sh [options]

Options:
  --quickstart      Launch Offline Web Quickstart (alias for --mode quickstart; no API key or global pnpm required)
  --reconfigure     Reopen the guided setup wizard (preserves existing keys)
  --mode <name>     Choose mode non-interactively: ${Object.keys(MODES).join(', ')}
  --agent <name>    Set default Tier 3 agent for @leclicky/server, Browser Demo & Web Quickstart: ${Object.keys(BACKGROUND_AGENTS).join(', ')}
  --no-launch       Save/verify configuration without launching the app
  --check           Inspect prerequisites and saved setup without changing files
  --json            Print --check output as JSON
  --help            Show this help
`);
    return;
  }

  const info = detectEnvironment();
  if (opts.check) {
    if (opts.json) {
      console.log(JSON.stringify({
        nodeVersion: info.nodeVersion,
        nodeOk: info.nodeOk,
        pnpmInstalled: info.pnpmInstalled,
        pnpmVersion: info.pnpmVersion,
        claudeInstalled: info.claudeInstalled,
        claudeLoggedIn: info.claudeLoggedIn,
        codexInstalled: info.codexInstalled,
        codexLoggedIn: info.codexLoggedIn,
        antigravityInstalled: info.antigravityInstalled,
        antigravityVersion: info.antigravityVersion,
        ollamaInstalled: info.ollamaInstalled,
        hasOpenAiKey: info.hasOpenAiKey,
        hasAnthropicKey: info.hasAnthropicKey,
        backgroundAgent: info.backgroundAgent,
        configured: info.configured,
        savedMode: info.savedMode,
        savedProfile: info.savedProfile,
      }, null, 2));
    } else {
      printStatus(info);
    }
    return;
  }

  if (!info.nodeOk) {
    console.error(`Node.js 22.12+ is required (found v${info.nodeVersion}). Download: ${LINKS.node}`);
    process.exit(1);
  }

  let selected;
  if (!info.configured || opts.reconfigure || opts.mode || opts.agent) {
    selected = await runWizard(info, opts);
  } else {
    const modeDef = MODES[info.savedMode];
    selected = { mode: modeDef.id, launch: modeDef.launch, desktopProfile: info.savedProfile ?? modeDef.desktopProfile };
    console.log(`Using saved LeClicky setup: ${selected.mode} (profile: ${selected.desktopProfile}, Tier 3 agent: ${info.backgroundAgent}).`);
    console.log('To change settings, run: ./install.sh --reconfigure');
  }

  if (selected.launch !== 'quickstart' && !info.pnpmInstalled) {
    console.error(`pnpm is required for "${selected.mode}" mode. Run "./install.sh" or try offline quickstart with "node scripts/setup.mjs --quickstart" (${LINKS.pnpm}).`);
    process.exit(1);
  }

  if (!opts.noLaunch) {
    await launchMode(selected.launch);
  }
}

const isEntrypoint = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === 'Setup cancelled.') {
      console.error('Setup cancelled. No changes were saved.');
      process.exit(130);
    }
    console.error(`Setup error: ${msg}`);
    process.exit(1);
  });
}
