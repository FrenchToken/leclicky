import { spawn } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ClaudeCodeProviderConfig, ModelRunRequest, ModelRunResult } from '../types.js';

export function resolveClaudeBinary(configured?: string): string | null {
  const candidates = [
    configured?.trim(),
    path.join(os.homedir(), '.local', 'bin', 'claude'),
    '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude',
    ...(process.env.PATH ?? '')
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, 'claude')),
  ].filter((c): c is string => Boolean(c));

  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch {
      // try next
    }
  }
  return null;
}

export async function runClaudeCode(
  config: ClaudeCodeProviderConfig,
  req: ModelRunRequest,
  spawnChild: typeof spawn = spawn,
): Promise<ModelRunResult> {
  const startedAt = Date.now();
  const binary = resolveClaudeBinary(config.binary);
  if (!binary) {
    throw new Error('Claude Code CLI (`claude`) not found. Install Claude Code or set CLAUDE_BIN.');
  }

  const cwd = req.workspaceDir?.trim() || config.defaultWorkspace || process.cwd();
  const prompt = req.system ? `${req.system}\n\n${req.prompt}` : req.prompt;
  const args = ['-p', prompt, '--output-format', 'text'];
  if (req.model?.trim()) {
    args.push('--model', req.model.trim());
  }

  req.onStep?.({ id: 'claude-code', label: 'Claude Code', status: 'running' });

  return new Promise<ModelRunResult>((resolve, reject) => {
    const child = spawnChild(binary, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
      fn();
    };

    const onAbort = () => {
      child.kill('SIGTERM');
      finish(() => {
        req.onStep?.({ id: 'claude-code', label: 'Claude Code', status: 'error' });
        reject(req.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      });
    };

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(() => {
        req.onStep?.({ id: 'claude-code', label: 'Claude Code', status: 'error' });
        reject(new Error(`Claude Code timed out after ${Math.round(config.timeoutMs / 1000)}s`));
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
    child.once('error', (err) => {
      finish(() => {
        req.onStep?.({ id: 'claude-code', label: 'Claude Code', status: 'error' });
        reject(err);
      });
    });
    child.once('close', (code) => {
      finish(() => {
        if (code !== 0) {
          req.onStep?.({ id: 'claude-code', label: 'Claude Code', status: 'error' });
          reject(new Error(`Claude Code exited with code ${code}: ${stderr.trim().slice(0, 200)}`));
          return;
        }
        req.onStep?.({ id: 'claude-code', label: 'Claude Code', status: 'done' });
        resolve({
          provider: 'claude-code',
          model: req.model?.trim() || 'claude-code',
          text: stdout.trim(),
          durationMs: Date.now() - startedAt,
        });
      });
    });
  });
}
