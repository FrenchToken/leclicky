import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, rmSync, copyFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
function fixture(t) {
  const home = mkdtempSync(path.join(tmpdir(), 'leclicky-setup-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const checkout = path.join(home, 'checkout');
  for (const file of ['scripts/setup.mjs','scripts/local-launch.mjs', ...['credentials.mjs','start.mjs','web-guide-server.mjs'].map(name => 'apps/desktop/scripts/' + name)]) {
    const target = path.join(checkout, file);
    mkdirSync(path.dirname(target), {recursive:true});
    copyFileSync(path.join(root, file), target);
  }
  symlinkSync(path.join(root, 'apps/desktop/node_modules'), path.join(checkout, 'apps/desktop/node_modules'), 'dir');
  const bin = path.join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'pnpm'), '#!/bin/sh\necho 10.14.0\n', {mode: 0o700});
  const env = { HOME: home, PATH: bin, LECLICKY_HOME: path.join(home, 'sdk'), OPENCLICKY_HOME: path.join(home, 'desktop') };
  function run(file, args, overrides = {}) {
    return spawnSync(process.execPath, [file, ...args], {cwd: checkout, env: {...env, ...overrides}, encoding:'utf8', input:''});
  }
  const setup = (...args) => run('scripts/setup.mjs', args);
  return {env, bin, run, setup, state: path.join(env.LECLICKY_HOME, 'setup.json'), envFile: path.join(env.LECLICKY_HOME, '.env')};
}

test('every public mode requires the Realtime key before saving or launching', t => {
  const f = fixture(t);
  for (const mode of ['openai', 'anthropic', 'local', 'demo']) {
    const result = f.setup('--mode', mode, '--no-launch');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /OPENAI_API_KEY/);
    assert.equal(existsSync(f.state), false);
  }
  for (const script of ['start.mjs','web-guide-server.mjs']) {
    const result = f.run('apps/desktop/scripts/' + script, []);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr,/OPENAI_API_KEY/);
  }
});

test('legacy keyless trial is incomplete; lost credentials invalidate saved readiness', t => {
  const f = fixture(t);
  mkdirSync(f.env.LECLICKY_HOME, {recursive:true});
  writeFileSync(f.state, JSON.stringify({version:1,mode:'trial'}));
  assert.equal(JSON.parse(f.setup('--check','--json').stdout).configured, false);
  const placeholder = 'test-value-only';
  const success = f.run('scripts/setup.mjs',['--mode','local','--no-launch'], {OPENAI_API_KEY:placeholder});
  assert.equal(success.status,0,success.stderr);
  assert.ok(!(success.stdout+success.stderr).includes(placeholder));
  assert.equal(JSON.parse(readFileSync(f.state)).desktopProfile,'mixed');
  assert.equal(statSync(f.state).mode & 0o777, 0o600);
  assert.equal(JSON.parse(f.setup('--check','--json').stdout).configured,false);
  const status = f.run('scripts/setup.mjs',['--check','--json'], {OPENAI_API_KEY:placeholder});
  assert.equal(JSON.parse(status.stdout).configured,true);
  const missingAnthropic = f.run('scripts/setup.mjs',['--mode','anthropic','--no-launch'], {OPENAI_API_KEY:placeholder});
  assert.notEqual(missingAnthropic.status,0);
  assert.match(missingAnthropic.stderr,/ANTHROPIC_API_KEY/);
  assert.equal(JSON.parse(readFileSync(f.state)).mode,'local');
});

test('detects Claude Code, Codex, and Antigravity CLIs and persists --agent selection', t => {
  const f = fixture(t);
  writeFileSync(
    path.join(f.bin, 'claude'),
    '#!/bin/sh\nif [ "$1" = "auth" ]; then echo \'{"loggedIn":true}\'; else echo "2.1.0"; fi\n',
    { mode: 0o700 },
  );
  writeFileSync(
    path.join(f.bin, 'codex'),
    '#!/bin/sh\nif [ "$1" = "login" ]; then echo "Logged in using ChatGPT"; else echo "codex-cli 0.173.0"; fi\n',
    { mode: 0o700 },
  );
  writeFileSync(
    path.join(f.bin, 'agy'),
    '#!/bin/sh\necho "1.5.27"\n',
    { mode: 0o700 },
  );

  const checkJson = f.setup('--check', '--json');
  assert.equal(checkJson.status, 0, checkJson.stderr);
  const parsed = JSON.parse(checkJson.stdout);
  assert.equal(parsed.claudeInstalled, true);
  assert.equal(parsed.claudeLoggedIn, true);
  assert.equal(parsed.codexInstalled, true);
  assert.equal(parsed.codexLoggedIn, true);
  assert.equal(parsed.antigravityInstalled, true);
  assert.equal(parsed.antigravityVersion, '1.5.27');
  assert.equal(parsed.backgroundAgent, 'auto');

  const checkText = f.setup('--check');
  assert.equal(checkText.status, 0, checkText.stderr);
  assert.match(checkText.stdout, /LeClicky — Just Talk/);
  assert.doesNotMatch(checkText.stdout, new RegExp('Hey\\s+(?:Le)?Clicky', 'i'));
  assert.match(checkText.stdout, /Tier 1 — Voice \(Realtime, <300ms\): OpenAI GPT Realtime \(OPENAI_API_KEY\)/);
  assert.match(checkText.stdout, /Tier 2 — Vision \(VLM, ~1-2s\): OpenAI VLM/);
  assert.match(checkText.stdout, /Tier 3 — Deep \/ Coding Agents \(async background\): Claude Code, Codex, Antigravity, OpenAI Responses, or Local Ollama\/vLLM/);
  assert.match(checkText.stdout, /Claude Code\s*: installed & logged in/);
  assert.match(checkText.stdout, /Codex CLI\s*: installed & logged in/);
  assert.match(checkText.stdout, /Antigravity\s*: installed \(1\.5\.27\)/);

  const invalidAgent = f.setup('--mode', 'demo', '--agent', 'unknown-cli', '--no-launch');
  assert.notEqual(invalidAgent.status, 0);
  assert.match(invalidAgent.stderr, /Unknown agent/);

  const saved = f.run(
    'scripts/setup.mjs',
    ['--mode', 'demo', '--agent', 'codex', '--no-launch'],
    { OPENAI_API_KEY: 'test-value-only' },
  );
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(saved.stdout, /3-Tier Architecture:/);
  assert.match(saved.stdout, /Tier 1 — Voice \(Realtime, <300ms\): OpenAI GPT Realtime/);
  assert.match(saved.stdout, /Tier 2 — Vision \(VLM, ~1-2s\): OpenAI VLM/);
  assert.match(saved.stdout, /Tier 3 — Deep \/ Coding Agents \(async background\): Codex CLI/);
  assert.equal(JSON.parse(readFileSync(f.state, 'utf8')).backgroundAgent, 'codex');
  assert.match(readFileSync(f.envFile, 'utf8'), /LECLICKY_MODEL_PROVIDER=codex/);
  assert.equal(statSync(f.envFile).mode & 0o777, 0o600);

  const afterCheck = JSON.parse(f.run('scripts/setup.mjs', ['--check', '--json'], { OPENAI_API_KEY: 'test-value-only' }).stdout);
  assert.equal(afterCheck.backgroundAgent, 'codex');
  assert.equal(afterCheck.configured, true);
  assert.match(saved.stdout, /@leclicky\/server, Browser Demo, and Web Quickstart/);
  assert.match(saved.stdout, /pnpm run setup/);
  assert.doesNotMatch(saved.stdout, /\bpnpm setup\b/);
});

test('--quickstart and --mode quickstart work with zero OPENAI_API_KEY and zero global pnpm', t => {
  const f = fixture(t);
  // Remove fake pnpm from PATH to simulate a Node-only user without global pnpm
  rmSync(path.join(f.bin, 'pnpm'));

  for (const args of [['--quickstart', '--no-launch'], ['--mode', 'quickstart', '--no-launch']]) {
    const res = f.setup(...args);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Offline Web Quickstart ready/);
    assert.match(res.stdout, /node examples\/quickstart-web\/server\.mjs/);
    assert.match(res.stdout, /@leclicky\/server, Browser Demo, and Web Quickstart/);
  }
});

test('interactive wizard without OPENAI_API_KEY explains why and offers offline Web Quickstart', t => {
  const f = fixture(t);
  rmSync(path.join(f.bin, 'pnpm'));

  // Select option 2 (demo), leave OPENAI_API_KEY blank, accept offline quickstart ('y')
  const accepted = spawnSync(process.execPath, ['scripts/setup.mjs', '--no-launch'], {
    cwd: path.dirname(f.env.LECLICKY_HOME) + '/checkout',
    env: f.env,
    encoding: 'utf8',
    input: '2\n\ny\n',
  });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /Why Realtime voice needs OPENAI_API_KEY/);
  assert.match(accepted.stdout, /node examples\/quickstart-web\/server\.mjs/);
  assert.match(accepted.stdout, /Switching to Offline Web Quickstart/);
  assert.equal(existsSync(f.state), false);

  // Select option 2 (demo), leave OPENAI_API_KEY blank, decline offline quickstart ('n')
  const declined = spawnSync(process.execPath, ['scripts/setup.mjs', '--no-launch'], {
    cwd: path.dirname(f.env.LECLICKY_HOME) + '/checkout',
    env: f.env,
    encoding: 'utf8',
    input: '2\n\nn\n',
  });
  assert.notEqual(declined.status, 0);
  assert.match(declined.stderr, /OPENAI_API_KEY is required/);
});

test('browser demo server routes /api/tasks/claude-code through @leclicky/server using saved --agent codex', async (t) => {
  const { spawn } = await import('node:child_process');
  const { availablePort } = await import('./local-launch.mjs');

  const home = mkdtempSync(path.join(tmpdir(), 'leclicky-demo-agent-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const bin = path.join(home, 'bin');
  const sdkHome = path.join(home, 'sdk');
  const workspace = path.join(home, 'workspace');
  mkdirSync(bin, { recursive: true });
  mkdirSync(sdkHome, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  // Fake codex CLI that records execution and writes to -o <file>
  writeFileSync(
    path.join(bin, 'codex'),
    `#!/bin/sh
OUT=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then OUT="$2"; shift 2; continue; fi
  shift
done
cat >/dev/null
if [ -n "$OUT" ]; then printf 'codex-stub-answer' > "$OUT"; fi
printf 'codex-stub-answer\\n'
`,
    { mode: 0o700 },
  );
  // Fake claude CLI that must NEVER be invoked when --agent codex is saved
  writeFileSync(
    path.join(bin, 'claude'),
    '#!/bin/sh\necho "ERROR: claude should not have been spawned" >&2\nexit 99\n',
    { mode: 0o700 },
  );
  writeFileSync(path.join(sdkHome, '.env'), 'LECLICKY_MODEL_PROVIDER=codex\n', { mode: 0o600 });

  const httpPort = await availablePort(14321);
  const httpsPort = await availablePort(httpPort + 1, false, [httpPort]);

  const child = spawn(process.execPath, [path.join(root, 'apps/desktop/scripts/web-guide-server.mjs')], {
    cwd: root,
    env: {
      ...process.env,
      HOME: home,
      PATH: `${bin}:${process.env.PATH || '/usr/bin:/bin'}`,
      LECLICKY_HOME: sdkHome,
      HEYCLICKY_CLAUDE_WORKSPACE: workspace,
      OPENAI_API_KEY: 'test-value-only',
      WEB_GUIDE_HTTP_PORT: String(httpPort),
      WEB_GUIDE_HTTPS_PORT: String(httpsPort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
  });

  const base = `http://127.0.0.1:${httpPort}`;
  let healthy = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) {
        const h = await r.json();
        assert.equal(h.backgroundAgent, 'codex');
        healthy = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(healthy, `web-guide-server failed to start: ${stderr}`);

  const startRes = await fetch(`${base}/api/tasks/claude-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: 'sess_codex', prompt: 'Summarize worker status' }),
  });
  assert.equal(startRes.status, 202);
  const started = await startRes.json();
  assert.equal(started.ok, true);

  let finalTask = null;
  for (let i = 0; i < 40; i++) {
    const listRes = await fetch(`${base}/api/tasks?sessionId=sess_codex`);
    const list = await listRes.json();
    const hit = list.tasks.find((item) => item.id === started.task.id);
    if (hit && (hit.status === 'completed' || hit.status === 'failed')) {
      finalTask = hit;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(finalTask, 'background task did not finish in time');
  assert.equal(finalTask.status, 'completed', `unexpected failure: ${finalTask.error}`);
  assert.equal(finalTask.provider, 'codex');
  assert.match(finalTask.result, /codex-stub-answer/);
});
