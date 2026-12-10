#!/usr/bin/env node
// Minimal self-contained LeClicky web server.
// Demonstrates wiring @leclicky/server (createLeClickyRuntime + drop-in handlers)
// with @leclicky/web (mountWebGuide, data-guide-id, data-guide-private, updatePageContext).
//
// Run from repo root after `pnpm build:sdk`:
//   node examples/quickstart-web/server.mjs
//   (or: pnpm start:quickstart)

import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const SERVER_DIST = path.join(REPO_ROOT, 'packages/server/dist/index.js');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'packages/web/dist');
const CORE_DIST_DIR = path.join(REPO_ROOT, 'packages/core/dist');

async function loadServerSdk() {
  if (existsSync(SERVER_DIST)) {
    return import(pathToFileURL(SERVER_DIST).href);
  }
  return import('@leclicky/server');
}

const {
  createLeClickyRuntime,
  createModelsStatusHandler,
  createRealtimeSessionHandler,
  createRunModelHandler,
  createSpeakHandler,
} = await loadServerSdk();

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 4390);
const VALID_PROVIDERS = new Set(['auto', 'claude-code', 'codex', 'antigravity', 'openai', 'local']);

const runtime = createLeClickyRuntime({
  defaultLanguage: 'en',
});

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function sendStaticFile(res, baseDir, relPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad request');
    return;
  }
  const cleanRel = decoded.replace(/^\/+/, '');
  const resolved = path.resolve(baseDir, cleanRel);
  const rootWithSep = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
  if (resolved !== baseDir && !resolved.startsWith(rootWithSep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(resolved);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  res.end(readFileSync(resolved));
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

async function toWebRequest(req) {
  const host = req.headers.host || `${HOST}:${PORT}`;
  const url = `http://${host}${req.url || '/'}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else if (v !== undefined) {
      headers.set(k, v);
    }
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    return new Request(url, { method: req.method, headers });
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return new Request(url, {
    method: req.method,
    headers,
    body: chunks.length ? Buffer.concat(chunks) : undefined,
  });
}

async function writeWebResponse(res, webRes) {
  const outHeaders = {};
  webRes.headers.forEach((value, key) => {
    outHeaders[key] = value;
  });
  res.writeHead(webRes.status, outHeaders);
  if (!webRes.body) {
    res.end();
    return;
  }
  Readable.fromWeb(webRes.body).pipe(res);
}

export function createQuickstartServer(opts = {}) {
  const activeRuntime = opts.runtime ?? runtime;

  const realtimeHandler = createRealtimeSessionHandler(activeRuntime, {
    mode: 'voice',
    resolveSession: (_req, body) => ({
      session: {
        voice: typeof body.voice === 'string' && body.voice ? body.voice : undefined,
        language: 'en',
      },
    }),
  });
  const speakHandler = createSpeakHandler(activeRuntime);
  const modelsStatusHandler = createModelsStatusHandler(activeRuntime);
  const runModelHandler = createRunModelHandler(activeRuntime, {
    defaultSystem: 'You are a concise engineering assistant inside a web app. Answer in 2-4 plain sentences.',
  });

  // Async background task hub + SSE stream (/api/tasks/claude-code, /api/tasks/web-search, /api/tasks/stream, /api/tasks)
  const tasksById = new Map();
  const sseClientsBySession = new Map();
  const activeIntervals = new Set();
  let taskSeq = 0;

  function broadcastTask(task) {
    const clients = sseClientsBySession.get(task.sessionId);
    if (!clients || clients.size === 0) return;
    const payload = `event: task\ndata: ${JSON.stringify(task)}\n\n`;
    for (const clientRes of [...clients]) {
      try {
        clientRes.write(payload);
      } catch {
        clients.delete(clientRes);
      }
    }
  }

  function updateTask(task, patch) {
    Object.assign(task, patch, { updatedAt: Date.now() });
    broadcastTask(task);
    return task;
  }

  function createTask({ sessionId, kind, title, input }) {
    taskSeq += 1;
    const now = Date.now();
    const defaultAgent = activeRuntime.config?.defaultModelProvider ?? 'auto';
    const task = {
      id: `${kind === 'claude_code' ? 'cc' : 'ws'}_${now.toString(36)}_${taskSeq}`,
      sessionId,
      kind,
      status: 'running',
      title,
      input,
      progress:
        kind === 'claude_code'
          ? defaultAgent === 'auto'
            ? 'Running background agent…'
            : `Running ${defaultAgent}…`
          : 'Searching the web…',
      createdAt: now,
      updatedAt: now,
    };
    tasksById.set(task.id, task);
    if (tasksById.size > 200) {
      const oldest = [...tasksById.values()].sort((a, b) => a.createdAt - b.createdAt).slice(0, 50);
      for (const old of oldest) tasksById.delete(old.id);
    }
    broadcastTask(task);
    return task;
  }

  async function runBackgroundTask(task, prompt, screenContext, requestedProvider) {
    const system = [
      'You are a concise background engineering agent connected to the LeClicky voice guide.',
      'Answer in 2-4 clear sentences so the voice guide can summarize your answer aloud.',
      screenContext ? `\n--- CURRENT SCREEN ---\n${String(screenContext).slice(0, 2200)}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const defaultProvider = activeRuntime.config?.defaultModelProvider ?? 'auto';
    const provider =
      requestedProvider && requestedProvider !== 'auto'
        ? requestedProvider
        : defaultProvider === 'auto'
          ? undefined
          : defaultProvider;

    try {
      const result = await activeRuntime.models.run({
        prompt,
        system,
        provider,
      });
      const text = String(result.text || '').trim();
      if (text) {
        updateTask(task, {
          status: 'completed',
          progress: `Done (${result.provider})`,
          provider: result.provider,
          model: result.model,
          result: text.slice(0, 3500),
          spokenSummary: text.slice(0, 500),
          durationMs: Date.now() - task.createdAt,
        });
      } else {
        updateTask(task, {
          status: 'failed',
          provider: result.provider,
          error: `Empty response from ${result.provider}.`,
          durationMs: Date.now() - task.createdAt,
        });
      }
    } catch (err) {
      updateTask(task, {
        status: 'failed',
        error: (err instanceof Error ? err.message : String(err)).slice(0, 400),
        durationMs: Date.now() - task.createdAt,
      });
    }
  }

  async function runWebSearchTask(task, query, context) {
    const system = [
      'Run a concise, factual web search and summarize the answer in 3-5 plain sentences suitable for voice playback.',
      context ? `Screen context: ${String(context).slice(0, 600)}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    try {
      const result = await activeRuntime.models.run({
        prompt: query,
        system,
        provider: 'openai',
        webSearch: true,
      });
      const text = String(result.text || '').trim() || 'No results found.';
      updateTask(task, {
        status: 'completed',
        progress: 'Search complete',
        provider: result.provider,
        model: result.model,
        result: text.slice(0, 3000),
        spokenSummary: text.slice(0, 500),
        durationMs: Date.now() - task.createdAt,
      });
    } catch (err) {
      updateTask(task, {
        status: 'failed',
        error: (err instanceof Error ? err.message : String(err)).slice(0, 400),
        durationMs: Date.now() - task.createdAt,
      });
    }
  }

  function handleTaskStream(req, res, sessionId) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    let set = sseClientsBySession.get(sessionId);
    if (!set) {
      set = new Set();
      sseClientsBySession.set(sessionId, set);
    }
    set.add(res);

    for (const task of tasksById.values()) {
      if (task.sessionId === sessionId) {
        res.write(`event: task\ndata: ${JSON.stringify(task)}\n\n`);
      }
    }

    const keepalive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepalive);
        activeIntervals.delete(keepalive);
      }
    }, 15_000);
    keepalive.unref();
    activeIntervals.add(keepalive);

    req.on('close', () => {
      clearInterval(keepalive);
      activeIntervals.delete(keepalive);
      set.delete(res);
      if (set.size === 0) sseClientsBySession.delete(sessionId);
    });
  }

  const server = http.createServer(async (req, res) => {
    const host = req.headers.host || '';
    const addr = server.address();
    const activePort = addr && typeof addr === 'object' ? addr.port : PORT;
    const allowedHosts = new Set([
      `localhost:${activePort}`,
      `127.0.0.1:${activePort}`,
      `[::1]:${activePort}`,
    ]);
    const origin = req.headers.origin;
    if (
      !allowedHosts.has(host) ||
      (origin && origin !== `http://${host}`) ||
      req.headers['sec-fetch-site'] === 'cross-site'
    ) {
      return sendJson(res, 403, { error: 'Local requests only' });
    }

    const url = new URL(req.url || '/', `http://${host}`);

    // Drop-in @leclicky/server Web API endpoints
    if (req.method === 'POST' && url.pathname === '/api/realtime/session') {
      return writeWebResponse(res, await realtimeHandler(await toWebRequest(req)));
    }
    if (req.method === 'GET' && url.pathname === '/api/voice/speak') {
      return writeWebResponse(res, await speakHandler.GET(await toWebRequest(req)));
    }
    if (req.method === 'POST' && url.pathname === '/api/voice/speak') {
      return writeWebResponse(res, await speakHandler.POST(await toWebRequest(req)));
    }
    if (req.method === 'GET' && url.pathname === '/api/leclicky/models') {
      return writeWebResponse(res, await modelsStatusHandler(await toWebRequest(req)));
    }
    if (req.method === 'POST' && url.pathname === '/api/leclicky/run') {
      return writeWebResponse(res, await runModelHandler(await toWebRequest(req)));
    }

    // Async background tasks + SSE stream for voice tools (ask_claude_code / web_search)
    if (req.method === 'POST' && url.pathname === '/api/tasks/claude-code') {
      const body = await readJsonBody(req);
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : 'default';
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const screenContext = typeof body.screenContext === 'string' ? body.screenContext : '';
      const requestedProvider =
        typeof body.provider === 'string' && VALID_PROVIDERS.has(body.provider.trim())
          ? body.provider.trim()
          : undefined;
      if (!prompt) {
        return sendJson(res, 400, { error: 'prompt is required' });
      }
      const task = createTask({
        sessionId,
        kind: 'claude_code',
        title: prompt.slice(0, 64),
        input: prompt,
      });
      setImmediate(() => {
        void runBackgroundTask(task, prompt, screenContext, requestedProvider);
      });
      return sendJson(res, 202, { ok: true, task });
    }
    if (req.method === 'POST' && url.pathname === '/api/tasks/web-search') {
      const body = await readJsonBody(req);
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : 'default';
      const query = typeof body.query === 'string' ? body.query.trim() : '';
      const context = typeof body.context === 'string' ? body.context : '';
      if (!query) {
        return sendJson(res, 400, { error: 'query is required' });
      }
      const task = createTask({
        sessionId,
        kind: 'web_search',
        title: query.slice(0, 64),
        input: query,
      });
      setImmediate(() => {
        void runWebSearchTask(task, query, context);
      });
      return sendJson(res, 202, { ok: true, task });
    }
    if (req.method === 'GET' && url.pathname === '/api/tasks/stream') {
      const sessionId = url.searchParams.get('sessionId') || 'default';
      return handleTaskStream(req, res, sessionId);
    }
    if (req.method === 'GET' && url.pathname === '/api/tasks') {
      const sessionId = url.searchParams.get('sessionId') || 'default';
      const list = [...tasksById.values()]
        .filter((t) => t.sessionId === sessionId)
        .sort((a, b) => b.createdAt - a.createdAt);
      return sendJson(res, 200, { ok: true, tasks: list });
    }

    // Static app files
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return sendStaticFile(res, __dirname, 'index.html');
    }
    if (req.method === 'GET' && url.pathname === '/app.js') {
      return sendStaticFile(res, __dirname, 'app.js');
    }

    // Compiled ESM browser SDK modules (@leclicky/web + @leclicky/core)
    if (req.method === 'GET' && url.pathname.startsWith('/sdk/web/')) {
      return sendStaticFile(res, WEB_DIST_DIR, url.pathname.slice('/sdk/web/'.length));
    }
    if (req.method === 'GET' && url.pathname.startsWith('/sdk/core/')) {
      return sendStaticFile(res, CORE_DIST_DIR, url.pathname.slice('/sdk/core/'.length));
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  server.on('close', () => {
    for (const timer of activeIntervals) clearInterval(timer);
    activeIntervals.clear();
    for (const clients of sseClientsBySession.values()) {
      for (const clientRes of clients) {
        try {
          clientRes.end();
        } catch {
          // ignore
        }
      }
    }
    sseClientsBySession.clear();
  });

  return server;
}

const isEntrypoint =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  if (!existsSync(SERVER_DIST) || !existsSync(path.join(WEB_DIST_DIR, 'index.js'))) {
    console.error('Build the SDK first from the repo root: pnpm build:sdk');
    process.exit(1);
  }
  const server = createQuickstartServer();
  server.listen(PORT, HOST, async () => {
    const status = await runtime.models.status();
    console.log(`\nLeClicky Quickstart Web -> http://${HOST}:${PORT}`);
    console.log(`  Tier 1/2 (OpenAI Realtime + VLM): ${status.openai.ready ? 'READY' : 'missing OPENAI_API_KEY (offline overlay & Camera AR preview still work)'}`);
    console.log(`  Tier 3 (Deep / Coding Agent)    : ${status.defaultProvider} (resolved -> ${status.resolvedDefaultProvider ?? 'none'})`);
    console.log('');
  });
}
