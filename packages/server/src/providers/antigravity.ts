import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type {
  AntigravityProviderConfig,
  ModelDepth,
  ModelRunRequest,
  ModelRunResult,
} from '../types.js';

const KILL_GRACE_MS = 750;

const STRICT_SANDBOX_SETTINGS = JSON.stringify({
  agentMode: '',
  toolPermission: 'strict',
  allowNonWorkspaceAccess: false,
  historySize: 0,
  permissions: {
    allow: [],
    ask: [],
    deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'],
  },
});

interface AntigravityStreamEvent {
  event?: string;
  conversation_id?: string;
  step_update?: {
    step_index?: number;
    step_type?: string;
    state?: string;
    text_delta?: string;
  };
  result?: {
    conversation_id?: string;
    status?: string;
    response?: string;
  };
}

/**
 * Resolves the local Antigravity CLI binary (`agy`), which authenticates with the
 * user's logged-in Antigravity account (Gemini models without a separate API key).
 */
export function resolveAntigravityBinary(configured?: string): string | null {
  const defaultBin = path.join(os.homedir(), '.local', 'bin', 'agy');
  const preferred = configured?.trim() || defaultBin;
  const candidates = [
    ...(preferred.includes('/') ? [preferred] : []),
    ...(process.env.PATH ?? '')
      .split(path.delimiter)
      .filter(Boolean)
      .flatMap((dir) => [
        path.join(dir, preferred.includes('/') ? 'agy' : preferred),
        path.join(dir, 'agy'),
      ]),
  ];

  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function resolveAntigravityModel(
  config: AntigravityProviderConfig,
  depth: ModelDepth = 'fast',
  explicitModel?: string,
): string {
  if (explicitModel?.trim()) return explicitModel.trim();
  return config.models[depth] ?? config.models.fast;
}

/**
 * Runs a prompt through the local Antigravity (`agy`) CLI using the user's
 * Antigravity account (Gemini 4 Neon: `gemini-4-neon-medium`, `gemini-4-neon-high`).
 */
export async function runAntigravity(
  config: AntigravityProviderConfig,
  req: ModelRunRequest,
  spawnChild: typeof spawn = spawn,
): Promise<ModelRunResult> {
  const startedAt = Date.now();
  const binary = resolveAntigravityBinary(config.binary);
  if (!binary) {
    throw new Error(
      'Antigravity CLI (`agy`) not found. Install/sign in to Antigravity or set ANTIGRAVITY_BIN.',
    );
  }

  const depth = req.depth ?? 'fast';
  const model = resolveAntigravityModel(config, depth, req.model);
  const sandboxed = req.sandboxed ?? config.sandboxed;
  const fullPrompt = req.system ? `${req.system}\n\n${req.prompt}` : req.prompt;

  const cwd = await mkdtemp(path.join(os.tmpdir(), 'leclicky-agy-'));
  const cleanup = () => {
    void rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  };

  const args = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
    '--model',
    model,
    '--print-timeout',
    `${config.timeoutSec}s`,
    ...(sandboxed ? ['--sandbox', '--settings', STRICT_SANDBOX_SETTINGS] : []),
    ...(req.resumeConversationId ? ['--resume', req.resumeConversationId] : []),
  ];

  return new Promise<ModelRunResult>((resolve, reject) => {
    let child: ChildProcessByStdio<Writable, Readable, Readable>;
    try {
      child = spawnChild(binary, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      cleanup();
      reject(error);
      return;
    }

    let conversationId: string | undefined;
    let resultEvent: AntigravityStreamEvent['result'];
    let streamedResponse = '';
    let bytes = 0;
    let stopped = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let stderrTail = '';

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });

    function stop(reason: unknown) {
      if (stopped) return;
      stopped = true;
      clearTimeout(timeoutTimer);
      lines.close();
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      killTimer.unref();
      cleanup();
      reject(reason);
    }

    const onAbort = () => stop(req.signal?.reason ?? new DOMException('Aborted', 'AbortError'));

    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > config.maxOutputBytes) {
        stop(new Error('Antigravity output exceeded size limit'));
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1024);
    });

    lines.on('line', (line) => {
      if (stopped) return;
      let event: AntigravityStreamEvent;
      try {
        event = JSON.parse(line) as AntigravityStreamEvent;
      } catch {
        return;
      }

      if (event.event === 'init' && event.conversation_id) {
        conversationId = event.conversation_id;
      }
      if (event.event === 'step_update' && event.step_update) {
        const step = event.step_update;
        if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
          streamedResponse += step.text_delta;
        }
        if (
          Number.isSafeInteger(step.step_index) &&
          (step.state === 'ACTIVE' || step.state === 'DONE')
        ) {
          req.onStep?.({
            id: `antigravity-${step.step_index}`,
            label: step.step_type === 'agent_response' ? 'Gemini response' : 'Antigravity reasoning',
            status: step.state === 'DONE' ? 'done' : 'running',
            textDelta: typeof step.text_delta === 'string' ? step.text_delta : undefined,
          });
        }
      }
      if (event.event === 'result' && event.result) {
        resultEvent = event.result;
      }
    });

    child.once('error', () => stop(new Error('Could not start Antigravity CLI')));

    child.once('close', (code) => {
      clearTimeout(killTimer);
      clearTimeout(timeoutTimer);
      req.signal?.removeEventListener('abort', onAbort);
      lines.close();
      cleanup();
      if (stopped) return;

      if (code !== 0 || resultEvent?.status !== 'SUCCESS') {
        const detail = stderrTail.trim().replace(/\s+/g, ' ').slice(0, 200);
        reject(
          new Error(
            `Antigravity failed (code=${code}, status=${resultEvent?.status ?? 'none'}${detail ? `, stderr=${detail}` : ''})`,
          ),
        );
        return;
      }

      const id = resultEvent.conversation_id ?? conversationId;
      const text =
        typeof resultEvent.response === 'string' && resultEvent.response.trim()
          ? resultEvent.response.trim()
          : streamedResponse.trim();

      resolve({
        provider: 'antigravity',
        model,
        text,
        conversationId: typeof id === 'string' && /^[\w-]{1,128}$/.test(id) ? id : undefined,
        durationMs: Date.now() - startedAt,
      });
    });

    timeoutTimer = setTimeout(
      () => stop(new Error(`Antigravity timed out after ${config.timeoutSec}s`)),
      (config.timeoutSec + 5) * 1000,
    );
    timeoutTimer.unref();

    if (req.signal) {
      req.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdin.on('error', () => stop(new Error('Failed writing prompt to Antigravity stdin')));

    if (req.signal?.aborted) {
      onAbort();
    } else {
      child.stdin.end(
        JSON.stringify({ event: 'user', message: { role: 'user', content: fullPrompt } }) + '\n',
      );
    }
  });
}
