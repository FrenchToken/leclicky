#!/usr/bin/env node
// Standalone HTTP (PC localhost) + HTTPS (iPhone LAN) viability server for src/web-guide/.
// Bundles src/demo/app.ts via esbuild and exposes:
//   - POST /api/realtime/session       (ephemeral OpenAI Realtime client_secret)
//   - POST /api/tasks/claude-code      (async background Tier 3 agent via @leclicky/server)
//   - POST /api/tasks/web-search       (async OpenAI Responses API web_search_preview)
//   - GET  /api/tasks/stream?sessionId (SSE real-time push for async tasks)
//   - GET  /api/tasks?sessionId        (task status polling fallback)
//   - GET  /api/workspace/files        (inspect files in agent workspace)

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { requireRealtimeKey } from './credentials.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(ROOT, '../..');
const SERVER_DIST = path.join(REPO_ROOT, 'packages/server/dist/index.js');
const DEMO_HTML_PATH = path.join(ROOT, 'src/demo/index.html');
const DEMO_ENTRY_PATH = path.join(ROOT, 'src/demo/app.ts');
const CLAUDE_WORKSPACE = process.env.HEYCLICKY_CLAUDE_WORKSPACE || path.join(ROOT, 'workspace/patient-dossier');

const HTTP_PORT = Number(process.env.WEB_GUIDE_HTTP_PORT || 4321);
const HTTPS_PORT = Number(process.env.WEB_GUIDE_HTTPS_PORT || 4322);
const REALTIME_MODEL = process.env.OPENAI_REALTIME_MODEL || 'gpt-realtime';
const DEFAULT_VOICE = process.env.OPENAI_REALTIME_VOICE || 'marin';
const WEB_SEARCH_MODEL = process.env.OPENAI_WEB_SEARCH_MODEL || 'gpt-4.1-mini';

const VALID_PROVIDERS = new Set(['auto', 'claude-code', 'codex', 'antigravity', 'openai', 'local']);

async function loadServerSdk() {
  if (fs.existsSync(SERVER_DIST)) {
    return import(pathToFileURL(SERVER_DIST).href);
  }
  return import('@leclicky/server');
}

// Simple per-IP sliding window rate limiter (max 30 / 60s).
const rateBuckets = new Map();
function allowRate(key, maxPerMin = 30) {
  const now = Date.now();
  const windowMs = 60_000;
  const bucket = (rateBuckets.get(key) || []).filter((ts) => now - ts < windowMs);
  if (bucket.length >= maxPerMin) {
    rateBuckets.set(key, bucket);
    return false;
  }
  bucket.push(now);
  rateBuckets.set(key, bucket);
  return true;
}

function getClientIp(req) {
  return String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'local')
    .split(',')[0]
    .trim();
}

const LECLICKY_HOME = process.env.LECLICKY_HOME?.trim() || path.join(os.homedir(), '.leclicky');
const OPENAI_API_KEY = requireRealtimeKey(ROOT);
fs.mkdirSync(CLAUDE_WORKSPACE, { recursive: true });
const LAN_IP = '127.0.0.1';

const { createLeClickyRuntime } = await loadServerSdk();
const runtime = createLeClickyRuntime({
  configDir: LECLICKY_HOME,
  openai: { apiKey: OPENAI_API_KEY },
  claudeCode: { defaultWorkspace: CLAUDE_WORKSPACE },
  codex: { defaultWorkspace: CLAUDE_WORKSPACE },
});

function ensureSelfSignedCert(lanIp) {
  const certDir = path.join(LECLICKY_HOME, 'demo-tls');
  fs.mkdirSync(certDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(certDir, 'key.pem');
  const certPath = path.join(certDir, 'cert.pem');
  const ipTagPath = path.join(certDir, 'ip.txt');

  const existingIp = fs.existsSync(ipTagPath) ? fs.readFileSync(ipTagPath, 'utf8').trim() : '';
  if (fs.existsSync(keyPath) && fs.existsSync(certPath) && existingIp === lanIp) {
    return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
  }

  const san = `DNS:localhost,IP:127.0.0.1${lanIp && lanIp !== '127.0.0.1' ? `,IP:${lanIp}` : ''}`;
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-sha256',
      '-days',
      '30',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-subj',
      '/CN=OpenClicky Web Guide Local',
      '-addext',
      `subjectAltName=${san}`,
    ],
    { stdio: 'ignore' },
  );
  fs.writeFileSync(ipTagPath, lanIp, 'utf8');
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}

async function buildBundle() {
  const result = await esbuild.build({
    entryPoints: [DEMO_ENTRY_PATH],
    bundle: true,
    format: 'esm',
    target: ['es2020', 'safari15'],
    sourcemap: 'inline',
    write: false,
  });
  return result.outputFiles[0].text;
}

let cachedBundle = await buildBundle();
const cachedHtml = fs.readFileSync(DEMO_HTML_PATH, 'utf8');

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
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

// ---------- Async Task Hub (Claude Code + Web Search) + SSE ----------

const tasksById = new Map();
const sseClientsBySession = new Map();
let taskSeq = 0;

function listWorkspaceSnapshot() {
  const out = new Map();
  try {
    for (const name of fs.readdirSync(CLAUDE_WORKSPACE)) {
      if (name.startsWith('.')) continue;
      const full = path.join(CLAUDE_WORKSPACE, name);
      const st = fs.statSync(full);
      if (st.isFile()) out.set(name, st.mtimeMs);
    }
  } catch {
    // ignore
  }
  return out;
}

function broadcastTask(task) {
  const clients = sseClientsBySession.get(task.sessionId);
  if (!clients || clients.size === 0) return;
  const payload = `event: task\ndata: ${JSON.stringify(task)}\n\n`;
  for (const res of [...clients]) {
    try {
      res.write(payload);
    } catch {
      clients.delete(res);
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
  const configuredAgent = runtime.config.defaultModelProvider;
  const task = {
    id: `${kind === 'claude_code' ? 'cc' : 'ws'}_${now.toString(36)}_${taskSeq}`,
    sessionId,
    kind,
    status: 'running',
    title,
    input,
    progress:
      kind === 'claude_code'
        ? configuredAgent === 'auto'
          ? 'Agent de fond en cours d’analyse…'
          : `Agent (${configuredAgent}) en cours d’analyse…`
        : 'Recherche sur internet en cours…',
    createdAt: now,
    updatedAt: now,
  };
  tasksById.set(task.id, task);

  // Prune old tasks beyond 200 to keep memory bounded
  if (tasksById.size > 200) {
    const oldest = [...tasksById.values()].sort((a, b) => a.createdAt - b.createdAt).slice(0, 50);
    for (const old of oldest) tasksById.delete(old.id);
  }

  broadcastTask(task);
  return task;
}

async function runBackgroundAgent(task, prompt, screenContext, requestedProvider) {
  const beforeFiles = listWorkspaceSnapshot();
  const systemPrompt = [
    'Tu es l’agent de fond connecté au guide vocal LeClicky.',
    `Tu travailles dans le dossier : ${CLAUDE_WORKSPACE}.`,
    'Tu peux lire et créer/modifier des fichiers Markdown dans ce dossier si demandé.',
    'Réponds en français clair, direct et structuré (max ~1200 caractères) pour que LeClicky puisse résumer ta réponse à voix haute et éventuellement l’afficher sur la Page blanche.',
    screenContext ? `\n--- ÉCRAN ACTUEL DE L'UTILISATEUR ---\n${String(screenContext).slice(0, 2200)}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const provider =
    requestedProvider && requestedProvider !== 'auto'
      ? requestedProvider
      : runtime.config.defaultModelProvider === 'auto'
        ? undefined
        : runtime.config.defaultModelProvider;

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error('L’agent de fond a dépassé le délai de 90 secondes.'));
  }, 90_000);
  timer.unref();

  try {
    const res = await runtime.models.run({
      prompt,
      system: systemPrompt,
      provider,
      workspaceDir: CLAUDE_WORKSPACE,
      signal: controller.signal,
    });
    clearTimeout(timer);

    const afterFiles = listWorkspaceSnapshot();
    const filesTouched = [];
    for (const [name, mtime] of afterFiles.entries()) {
      if (!beforeFiles.has(name) || beforeFiles.get(name) !== mtime) {
        filesTouched.push(name);
      }
    }

    const cleanOut = String(res.text || '').trim();
    if (cleanOut) {
      updateTask(task, {
        status: 'completed',
        progress: `Terminé (${res.provider})`,
        provider: res.provider,
        model: res.model,
        result: cleanOut.slice(0, 3500),
        filesTouched,
        durationMs: Date.now() - task.createdAt,
      });
    } else {
      updateTask(task, {
        status: 'failed',
        provider: res.provider,
        error: `Réponse vide de l'agent (${res.provider}).`,
        durationMs: Date.now() - task.createdAt,
      });
    }
  } catch (err) {
    clearTimeout(timer);
    const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 400);
    updateTask(task, {
      status: 'failed',
      error: errMsg,
      durationMs: Date.now() - task.createdAt,
    });
  }
}

async function runWebSearchBackground(task, query, context) {
  if (!OPENAI_API_KEY) {
    updateTask(task, {
      status: 'failed',
      error: 'OPENAI_API_KEY manquante pour la recherche internet.',
      durationMs: Date.now() - task.createdAt,
    });
    return;
  }

  try {
    const inputText = [
      'Effectue une recherche internet à jour et réponds en français clair, factuel et concis (4 à 6 lignes max, facile à résumer à l’oral).',
      'Privilégie les sources officielles/fiables (Ameli, Vidal, HAS, sites de référence).',
      context ? `Contexte écran/patient : ${String(context).slice(0, 600)}` : '',
      `Question à rechercher : ${query}`,
    ]
      .filter(Boolean)
      .join('\n');

    const upstream = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: WEB_SEARCH_MODEL,
        tools: [{ type: 'web_search_preview' }],
        input: inputText,
      }),
    });

    const json = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      const msg = json?.error?.message || `HTTP ${upstream.status}`;
      updateTask(task, {
        status: 'failed',
        error: `Recherche web indisponible : ${msg}`,
        durationMs: Date.now() - task.createdAt,
      });
      return;
    }

    const outputs = Array.isArray(json.output) ? json.output : [];
    const textParts = [];
    const sources = [];
    const seenUrls = new Set();

    for (const item of outputs) {
      if (item?.type !== 'message' || !Array.isArray(item.content)) continue;
      for (const c of item.content) {
        if (c?.type === 'output_text' && typeof c.text === 'string') {
          textParts.push(c.text.trim());
          if (Array.isArray(c.annotations)) {
            for (const ann of c.annotations) {
              if (ann?.url && !seenUrls.has(ann.url)) {
                seenUrls.add(ann.url);
                sources.push({
                  title: typeof ann.title === 'string' && ann.title ? ann.title : ann.url,
                  url: ann.url,
                });
              }
            }
          }
        }
      }
    }

    const answer = textParts.join('\n').trim() || 'Aucun résultat exploitable trouvé.';
    updateTask(task, {
      status: 'completed',
      progress: 'Recherche terminée',
      result: answer.slice(0, 3000),
      sources: sources.slice(0, 5),
      durationMs: Date.now() - task.createdAt,
    });
  } catch (err) {
    updateTask(task, {
      status: 'failed',
      error: `Erreur réseau recherche web : ${err instanceof Error ? err.message : String(err)}`,
      durationMs: Date.now() - task.createdAt,
    });
  }
}

async function handleRealtimeSession(req, res) {
  const clientIp = getClientIp(req);
  if (!allowRate(`session:${clientIp}`, 25)) {
    return sendJson(res, 429, { error: 'Trop de connexions vocales rapprochées — réessayez dans une minute.' });
  }

  if (!OPENAI_API_KEY) {
    return sendJson(res, 500, { error: 'OPENAI_API_KEY manquante dans .env' });
  }
  const body = await readJsonBody(req);
  const voice = typeof body.voice === 'string' && body.voice ? body.voice : DEFAULT_VOICE;

  try {
    const upstream = await fetch('https://api.openai.com/v1/realtime/client_secrets', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        session: {
          type: 'realtime',
          model: REALTIME_MODEL,
          audio: {
            output: { voice },
          },
        },
      }),
    });

    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => '');
      return sendJson(res, upstream.status, {
        error: `OpenAI client_secrets HTTP ${upstream.status}: ${detail.slice(0, 200)}`,
      });
    }

    const json = await upstream.json();
    const secret =
      (typeof json?.value === 'string' && json.value) ||
      (typeof json?.client_secret?.value === 'string' && json.client_secret.value) ||
      '';

    if (!secret) {
      return sendJson(res, 502, { error: 'Clé éphémère absente de la réponse OpenAI' });
    }

    return sendJson(res, 200, {
      client_secret: secret,
      model: REALTIME_MODEL,
      voice,
      callsUrl: 'https://api.openai.com/v1/realtime/calls',
    });
  } catch (err) {
    return sendJson(res, 502, { error: `Erreur réseau OpenAI: ${err instanceof Error ? err.message : String(err)}` });
  }
}

async function handleStartClaudeCode(req, res) {
  const clientIp = getClientIp(req);
  if (!allowRate(`claude:${clientIp}`, 20)) {
    return sendJson(res, 429, { error: 'Trop de tâches Claude Code rapprochées — patiente une minute.' });
  }
  const body = await readJsonBody(req);
  const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : 'default';
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  const screenContext = typeof body.screenContext === 'string' ? body.screenContext : '';
  const requestedProvider =
    typeof body.provider === 'string' && VALID_PROVIDERS.has(body.provider.trim())
      ? body.provider.trim()
      : undefined;
  if (!prompt) {
    return sendJson(res, 400, { error: 'Le champ prompt est requis.' });
  }

  const task = createTask({
    sessionId,
    kind: 'claude_code',
    title: prompt.slice(0, 64),
    input: prompt,
  });

  // Fire-and-forget asynchronously — HTTP 202 returns in < 5 ms!
  setImmediate(() => {
    void runBackgroundAgent(task, prompt, screenContext, requestedProvider);
  });
  return sendJson(res, 202, { ok: true, task });
}

async function handleStartWebSearch(req, res) {
  const clientIp = getClientIp(req);
  if (!allowRate(`search:${clientIp}`, 30)) {
    return sendJson(res, 429, { error: 'Trop de recherches rapprochées — patiente une minute.' });
  }
  const body = await readJsonBody(req);
  const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : 'default';
  const query = typeof body.query === 'string' ? body.query.trim() : '';
  const context = typeof body.context === 'string' ? body.context : '';
  if (!query) {
    return sendJson(res, 400, { error: 'Le champ query est requis.' });
  }

  const task = createTask({
    sessionId,
    kind: 'web_search',
    title: query.slice(0, 64),
    input: query,
  });

  // Fire-and-forget asynchronously — HTTP 202 returns in < 5 ms!
  setImmediate(() => {
    void runWebSearchBackground(task, query, context);
  });
  return sendJson(res, 202, { ok: true, task });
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

  // Send existing tasks for this session immediately on connect
  for (const t of tasksById.values()) {
    if (t.sessionId === sessionId) {
      res.write(`event: task\ndata: ${JSON.stringify(t)}\n\n`);
    }
  }

  const keepalive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(keepalive);
    }
  }, 15_000);

  req.on('close', () => {
    clearInterval(keepalive);
    set.delete(res);
    if (set.size === 0) sseClientsBySession.delete(sessionId);
  });
}

async function requestHandler(req, res) {
  const host = req.headers.host;
  const scheme = req.socket.encrypted ? 'https' : 'http';
  const port = req.socket.encrypted ? HTTPS_PORT : HTTP_PORT;
  if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(host) ||
      (req.headers.origin && req.headers.origin !== `${scheme}://${host}`) ||
      req.headers['sec-fetch-site'] === 'cross-site') {
    return sendJson(res, 403, {error: 'Local requests only'});
  }
  const url = new URL(req.url || '/', 'http://localhost');

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(cachedHtml);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/bundle.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(cachedBundle);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      hasOpenAiKey: Boolean(OPENAI_API_KEY),
      backgroundAgent: runtime.config.defaultModelProvider,
      claudeWorkspace: CLAUDE_WORKSPACE,
      model: REALTIME_MODEL,
      lanIp: LAN_IP,
      httpUrl: `http://localhost:${HTTP_PORT}`,
      httpsUrl: `https://${LAN_IP}:${HTTPS_PORT}`,
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/realtime/session') {
    return handleRealtimeSession(req, res);
  }

  if (req.method === 'POST' && url.pathname === '/api/tasks/claude-code') {
    return handleStartClaudeCode(req, res);
  }

  if (req.method === 'POST' && url.pathname === '/api/tasks/web-search') {
    return handleStartWebSearch(req, res);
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

  if (req.method === 'GET' && url.pathname === '/api/workspace/files') {
    const files = [...listWorkspaceSnapshot().keys()].sort();
    return sendJson(res, 200, { ok: true, workspace: CLAUDE_WORKSPACE, files });
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

const httpServer = http.createServer((req, res) => {
  void requestHandler(req, res);
});

const tlsOpts = ensureSelfSignedCert(LAN_IP);
const httpsServer = https.createServer(tlsOpts, (req, res) => {
  void requestHandler(req, res);
});

httpServer.listen(HTTP_PORT, LAN_IP, () => {
  console.log(`[web-guide] PC HTTP  : http://localhost:${HTTP_PORT}`);
});

httpsServer.listen(HTTPS_PORT, LAN_IP, () => {
  console.log(`[web-guide] iPhone HTTPS: https://${LAN_IP}:${HTTPS_PORT}`);
  console.log(`[web-guide] OpenAI key  : ${OPENAI_API_KEY ? 'configured' : 'MISSING'}`);
  console.log(`[web-guide] Tier 3 agent: ${runtime.config.defaultModelProvider} (workspace: ${CLAUDE_WORKSPACE})`);
});
