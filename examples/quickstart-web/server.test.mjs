import assert from 'node:assert/strict';
import test from 'node:test';
import { createQuickstartServer } from './server.mjs';

test('quickstart-web serves app, compiled SDK ESM modules, models status, and blocks path traversal', async (t) => {
  const server = createQuickstartServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  const htmlRes = await fetch(`${base}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /data-guide-id="metric-errors"/);
  assert.match(html, /data-guide-private/);
  assert.match(html, /id="camera-ar-section"/);
  assert.match(html, /id="btn-toggle-camera-ar"/);
  assert.match(html, /id="btn-demo-draw-speak"/);
  assert.match(html, /id="btn-wake-word"/);

  const appRes = await fetch(`${base}/app.js`);
  assert.equal(appRes.status, 200);
  const appJs = await appRes.text();
  assert.match(appJs, /mountWebGuide/);
  assert.match(appJs, /guide\.choreographer/);
  assert.doesNotMatch(appJs, /new\s+VoiceDrawChoreographer\s*\(/);
  assert.match(appJs, /WakeWordListener/);
  assert.match(appJs, /setWakeWordEnabled/);
  assert.doesNotMatch(appJs, /new\s+WakeWordListener\s*\(/);
  assert.match(appJs, /You are LeClicky/);
  assert.match(appJs, /VideoAR/);
  assert.match(appJs, /getUserMedia/);

  const webSdkRes = await fetch(`${base}/sdk/web/index.js`);
  assert.equal(webSdkRes.status, 200);
  assert.match(webSdkRes.headers.get('content-type') || '', /javascript/);

  const coreSdkRes = await fetch(`${base}/sdk/core/visual.js`);
  assert.equal(coreSdkRes.status, 200);

  const modelsRes = await fetch(`${base}/api/leclicky/models`);
  assert.equal(modelsRes.status, 200);
  const models = await modelsRes.json();
  assert.equal(typeof models.openai?.ready, 'boolean');
  assert.equal(typeof models.antigravity?.ready, 'boolean');
  assert.equal(typeof models.claudeCode?.ready, 'boolean');
  assert.equal(typeof models.codex?.ready, 'boolean');
  assert.equal(typeof models.local?.ready, 'boolean');

  const traversalRes = await fetch(`${base}/sdk/web/..%2F..%2Fpackage.json`);
  assert.equal(traversalRes.status, 403);
});

test('quickstart-web mounts /api/voice/speak (GET & POST), /api/tasks/claude-code, and /api/tasks/stream (SSE)', async (t) => {
  const runCalls = [];
  const speakCalls = [];
  const fakeRuntime = {
    config: {
      defaultModelProvider: 'codex',
      defaultLanguage: 'en',
    },
    realtime: {
      isReady: () => false,
      mintSession: async () => {
        throw new Error('not used');
      },
    },
    tts: {
      speak: async (req) => {
        speakCalls.push(req);
        if (!req.text || !req.text.trim()) {
          return {
            response: new Response(JSON.stringify({ error: 'missing text' }), {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }),
            cache: 'disabled',
            model: 'stub-tts',
            voice: 'marin',
            lang: 'en',
          };
        }
        return {
          response: new Response(Buffer.from('ID3-stub-mp3'), {
            status: 200,
            headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' },
          }),
          cache: 'miss',
          model: 'stub-tts',
          voice: 'marin',
          lang: req.lang || 'en',
        };
      },
    },
    models: {
      status: async () => ({
        defaultProvider: 'codex',
        resolvedDefaultProvider: 'codex',
        openai: { ready: false },
        antigravity: { ready: false },
        claudeCode: { ready: false },
        codex: { ready: true },
        local: { ready: false },
      }),
      run: async (req) => {
        runCalls.push(req);
        return {
          provider: req.provider || 'codex',
          model: 'codex-stub',
          text: `Analyzed via ${req.provider || 'codex'}: ${req.prompt}`,
          durationMs: 12,
        };
      },
    },
  };

  const server = createQuickstartServer({ runtime: fakeRuntime });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  // 1. /api/voice/speak GET & POST
  const emptySpeak = await fetch(`${base}/api/voice/speak`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '' }),
  });
  assert.equal(emptySpeak.status, 400);

  const postSpeak = await fetch(`${base}/api/voice/speak`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Error rate spiked to 0.42 percent.', lang: 'en' }),
  });
  assert.equal(postSpeak.status, 200);
  assert.match(postSpeak.headers.get('content-type') || '', /audio\/mpeg/);
  assert.equal(await postSpeak.text(), 'ID3-stub-mp3');

  const getSpeak = await fetch(`${base}/api/voice/speak?text=Hello+LeClicky&lang=en`);
  assert.equal(getSpeak.status, 200);
  assert.match(getSpeak.headers.get('content-type') || '', /audio\/mpeg/);
  assert.equal(speakCalls.length, 3);

  // 2. /api/tasks/claude-code validation
  const badTask = await fetch(`${base}/api/tasks/claude-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: 'sess_1', prompt: '   ' }),
  });
  assert.equal(badTask.status, 400);

  // 3. /api/tasks/stream SSE receives running -> completed task events from /api/tasks/claude-code
  const abort = new AbortController();
  const sseRes = await fetch(`${base}/api/tasks/stream?sessionId=sess_1`, { signal: abort.signal });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);

  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  const receivedTasks = [];

  const readUntilDone = (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      const frames = sseBuffer.split('\n\n');
      sseBuffer = frames.pop() || '';
      for (const frame of frames) {
        const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
        if (!dataLine) continue;
        const task = JSON.parse(dataLine.slice('data: '.length));
        receivedTasks.push(task);
        if (task.status === 'completed' || task.status === 'failed') {
          abort.abort();
          return;
        }
      }
    }
  })().catch((err) => {
    if (err?.name !== 'AbortError') throw err;
  });

  const startTask = await fetch(`${base}/api/tasks/claude-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: 'sess_1',
      prompt: 'Inspect queue-worker retries',
      screenContext: 'Overview tab',
    }),
  });
  assert.equal(startTask.status, 202);
  const started = await startTask.json();
  assert.equal(started.ok, true);
  assert.equal(started.task.kind, 'claude_code');

  await readUntilDone;

  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0].provider, 'codex');
  assert.equal(runCalls[0].prompt, 'Inspect queue-worker retries');
  assert.ok(receivedTasks.some((task) => task.id === started.task.id && task.status === 'completed'));
  const completed = receivedTasks.find((task) => task.id === started.task.id && task.status === 'completed');
  assert.match(completed.result, /Analyzed via codex: Inspect queue-worker retries/);

  // 4. Polling fallback GET /api/tasks?sessionId=sess_1
  const pollRes = await fetch(`${base}/api/tasks?sessionId=sess_1`);
  assert.equal(pollRes.status, 200);
  const polled = await pollRes.json();
  assert.equal(polled.ok, true);
  assert.equal(polled.tasks[0]?.status, 'completed');
});

test('quickstart-web blocks cross-origin and cross-site requests with 403 and zero provider calls', async (t) => {
  let providerCalls = 0;
  const fakeRuntime = {
    config: { defaultModelProvider: 'codex', defaultLanguage: 'en' },
    realtime: {
      isReady: () => true,
      mintSession: async () => {
        providerCalls++;
        return { client_secret: 'stub' };
      },
    },
    tts: {
      speak: async () => {
        providerCalls++;
        return { response: new Response('ok', { status: 200 }) };
      },
    },
    models: {
      status: async () => ({}),
      run: async () => {
        providerCalls++;
        return { provider: 'codex', model: 'stub', text: 'should not run', durationMs: 1 };
      },
    },
  };

  const server = createQuickstartServer({ runtime: fakeRuntime });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  const crossOriginTask = await fetch(`${base}/api/tasks/claude-code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example',
    },
    body: JSON.stringify({ prompt: 'exfiltrate' }),
  });
  assert.equal(crossOriginTask.status, 403);

  const crossSiteRun = await fetch(`${base}/api/leclicky/run`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Sec-Fetch-Site': 'cross-site',
    },
    body: JSON.stringify({ prompt: 'exfiltrate' }),
  });
  assert.equal(crossSiteRun.status, 403);

  const crossOriginSession = await fetch(`${base}/api/realtime/session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://evil.localhost:9999',
    },
    body: JSON.stringify({}),
  });
  assert.equal(crossOriginSession.status, 403);

  assert.equal(providerCalls, 0);
});
