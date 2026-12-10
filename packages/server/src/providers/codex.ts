import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CodexProviderConfig, ModelRunRequest, ModelRunResult } from '../types.js';

function isExecutableFile(candidate: string): string | null {
  try {
    accessSync(candidate, constants.X_OK);
    if (statSync(candidate).isFile()) return realpathSync(candidate);
  } catch {
    // ignore
  }
  return null;
}

/**
 * Resolves the local OpenAI Codex CLI binary (`codex`).
 * When an explicit path is configured, only that path is checked.
 */
export function resolveCodexBinary(configured?: string): string | null {
  const trimmed = configured?.trim();
  if (trimmed) {
    if (trimmed.includes('/') || trimmed.includes('\\')) {
      return isExecutableFile(trimmed);
    }
    const fromPath = (process.env.PATH ?? '')
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, trimmed));
    for (const candidate of fromPath) {
      const hit = isExecutableFile(candidate);
      if (hit) return hit;
    }
    return null;
  }

  const candidates = [
    ...(process.env.PATH ?? '')
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, 'codex')),
    path.join(os.homedir(), '.local', 'bin', 'codex'),
    path.join(os.homedir(), '.bun', 'bin', 'codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
  ];

  for (const candidate of candidates) {
    const hit = isExecutableFile(candidate);
    if (hit) return hit;
  }
  return null;
}

/**
 * Runs a prompt non-interactively through the local OpenAI Codex CLI (`codex exec`).
 */
export async function runCodex(
  config: CodexProviderConfig,
  req: ModelRunRequest,
  spawnChild: typeof spawn = spawn,
): Promise<ModelRunResult> {
  const startedAt = Date.now();
  const binary = resolveCodexBinary(config.binary);
  if (!binary) {
    throw new Error('Codex CLI (`codex`) not found. Install Codex CLI or set CODEX_BIN.');
  }

  const cwd = req.workspaceDir?.trim() || config.defaultWorkspace || process.cwd();
  const sandboxed = req.sandboxed ?? config.sandboxed;
  const model = req.model?.trim() || config.model?.trim();
  const prompt = req.system ? `${req.system}\n\n${req.prompt}` : req.prompt;

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'leclicky-codex-'));
  const lastMessagePath = path.join(tmpDir, 'last-message.txt');
  const cleanup = () => {
    void rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  };

  const args = [
    'exec',
    '--skip-git-repo-check',
    '--ephemeral',
    '--color',
    'never',
    '--sandbox',
    sandboxed ? 'read-only' : 'workspace-write',
    '-o',
    lastMessagePath,
  ];
  if (model) {
    args.push('--model', model);
  }
  if (cwd) {
    args.push('-C', cwd);
  }
  args.push('-');

  req.onStep?.({ id: 'codex', label: 'Codex', status: 'running' });

  return new Promise<ModelRunResult>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnChild(binary, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      cleanup();
      req.onStep?.({ id: 'codex', label: 'Codex', status: 'error' });
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
      try {
        fn();
      } finally {
        cleanup();
      }
    };

    const onAbort = () => {
      child.kill('SIGTERM');
      finish(() => {
        req.onStep?.({ id: 'codex', label: 'Codex', status: 'error' });
        reject(req.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      });
    };

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(() => {
        req.onStep?.({ id: 'codex', label: 'Codex', status: 'error' });
        reject(new Error(`Codex timed out after ${Math.round(config.timeoutMs / 1000)}s`));
      });
    }, config.timeoutMs);
    timer.unref();

    req.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-1024);
    });
    child.stdin?.on('error', () => {
      // Ignore EPIPE when child exits early; close handler reports the status.
    });
    child.once('error', (err) => {
      finish(() => {
        req.onStep?.({ id: 'codex', label: 'Codex', status: 'error' });
        reject(err);
      });
    });
    child.once('close', (code) => {
      finish(() => {
        if (code !== 0) {
          req.onStep?.({ id: 'codex', label: 'Codex', status: 'error' });
          reject(new Error(`Codex exited with code ${code}: ${stderr.trim().slice(0, 200)}`));
          return;
        }
        let text = '';
        if (existsSync(lastMessagePath)) {
          try {
            text = readFileSync(lastMessagePath, 'utf8').trim();
          } catch {
            text = '';
          }
        }
        if (!text) text = stdout.trim();

        req.onStep?.({ id: 'codex', label: 'Codex', status: 'done' });
        resolve({
          provider: 'codex',
          model: model || 'codex',
          text,
          durationMs: Date.now() - startedAt,
        });
      });
    });

    if (req.signal?.aborted) {
      onAbort();
    } else {
      child.stdin?.end(`${prompt}\n`);
    }
  });
}
