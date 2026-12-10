// NativeHostBridge (D2): optional Swift helper over stdio, one JSON object per line.
// Request  {"id":1,"cmd":"axWebAreaFrame","args":{"pid":123}}
// Response {"id":1,"ok":true,"value":{...}}  |  {"id":1,"ok":false,"reason":"..."}
// Every call returns {status:'unavailable', reason} when the binary is missing, the process died,
// the call timed out, or the helper reports a missing permission.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { CoordinateFrame, GlobalRect, Native, NativeHostBridge, PermissionState } from '../shared/contracts';

export const HELPER_RELATIVE_PATH = path.join('native', 'helper', 'bin', 'openclicky-helper');
const CALL_TIMEOUT_MS = 5_000;
const CAPTURE_TIMEOUT_MS = 10_000;

type AxItem = { role: string; title?: string; globalRect?: GlobalRect };

export interface DisposableNativeHostBridge extends NativeHostBridge {
  dispose(): void;
}

export function unavailableBridge(reason: string): DisposableNativeHostBridge {
  const no = async <T>(): Promise<Native<T>> => ({ status: 'unavailable', reason });
  return {
    available: () => false,
    axWebAreaFrame: no,
    axSummary: no,
    frontmostApp: no,
    captureDisplay: no,
    permissions: no,
    dispose: () => undefined,
  };
}

/** Candidate helper paths: explicit, env, next to the bundle (dist/..), the working directory. */
export function resolveHelperPath(explicit?: string): string | null {
  if (explicit) return existsSync(explicit) ? explicit : null;
  const roots: string[] = [];
  if (typeof __dirname !== 'undefined') roots.push(path.resolve(__dirname, '..'));
  roots.push(process.cwd());
  const candidates = [process.env.OPENCLICKY_HELPER_PATH, ...roots.map((r) => path.join(r, HELPER_RELATIVE_PATH))]
    .filter((p): p is string => !!p);
  for (const p of candidates) if (existsSync(p)) return p;
  return null;
}

interface PendingCall { resolve: (v: Native<any>) => void; timer: ReturnType<typeof setTimeout> }

class HelperProcessBridge implements DisposableNativeHostBridge {
  private child: ChildProcess | null = null;
  private dead: string | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private buffer = '';

  constructor(private readonly helperPath: string, private readonly excludePid: number) {}

  available(): boolean {
    return this.dead === null && existsSync(this.helperPath);
  }

  axWebAreaFrame(pid: number): Promise<Native<GlobalRect>> {
    return this.call('axWebAreaFrame', { pid });
  }

  axSummary(): Promise<Native<AxItem[]>> {
    return this.call('axSummary', {});
  }

  frontmostApp(): Promise<Native<{ name: string; bundleId: string; pid: number }>> {
    return this.call('frontmostApp', {});
  }

  async captureDisplay(displayId: string, _excludeOwnWindows: true): Promise<Native<{ png: Buffer; frame: CoordinateFrame }>> {
    const r = await this.call<{ pngBase64: string; frame: CoordinateFrame }>(
      'captureDisplay', { displayId, excludePid: this.excludePid }, CAPTURE_TIMEOUT_MS,
    );
    if (r.status !== 'ok') return r;
    return { status: 'ok', value: { png: Buffer.from(r.value.pngBase64, 'base64'), frame: r.value.frame } };
  }

  permissions(): Promise<Native<{ screen: PermissionState; accessibility: PermissionState }>> {
    return this.call('permissions', {});
  }

  dispose(): void {
    this.fail('disposed');
    if (this.child && this.child.exitCode === null) this.child.kill();
    this.child = null;
  }

  private ensureChild(): ChildProcess | null {
    if (this.dead) return null;
    if (this.child) return this.child;
    let child: ChildProcess;
    try {
      child = spawn(this.helperPath, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (e) {
      this.fail(`helper spawn failed: ${(e as Error).message}`);
      return null;
    }
    this.child = child;
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => this.onData(chunk));
    child.once('error', (e) => this.fail(`helper error: ${e.message}`));
    child.once('exit', (code, signal) => this.fail(`helper exited (${code ?? signal ?? 'unknown'})`));
    child.stdin!.on('error', () => undefined);
    return child;
  }

  private call<T>(cmd: string, args: Record<string, unknown>, timeoutMs = CALL_TIMEOUT_MS): Promise<Native<T>> {
    const child = this.ensureChild();
    if (!child || !child.stdin) return Promise.resolve({ status: 'unavailable', reason: this.dead ?? 'helper not running' });
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ status: 'unavailable', reason: `helper ${cmd} timed out after ${timeoutMs} ms` });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      child.stdin!.write(`${JSON.stringify({ id, cmd, args })}\n`);
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: { id?: number; ok?: boolean; value?: unknown; reason?: string };
      try { msg = JSON.parse(line); } catch { continue; }
      if (typeof msg.id !== 'number') continue;
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      p.resolve(msg.ok ? { status: 'ok', value: msg.value } : { status: 'unavailable', reason: msg.reason ?? 'helper refused' });
    }
  }

  private fail(reason: string): void {
    if (!this.dead) this.dead = reason;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ status: 'unavailable', reason });
      this.pending.delete(id);
    }
  }
}

/** Returns an always-unavailable bridge when the helper binary is missing. */
export function createNativeHostBridge(opts: { helperPath?: string; excludePid?: number } = {}): DisposableNativeHostBridge {
  const p = resolveHelperPath(opts.helperPath);
  if (!p) return unavailableBridge(`native helper not found (${opts.helperPath ?? HELPER_RELATIVE_PATH}); run native/helper/build.sh`);
  return new HelperProcessBridge(p, opts.excludePid ?? process.pid);
}
