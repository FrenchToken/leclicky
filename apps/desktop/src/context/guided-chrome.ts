// Guided Chrome (SPEC §G.1, D4): a separate Chrome instance with its own profile, driven over CDP.
// A different --user-data-dir makes Chrome start a new browser process, so the user's normal Chrome is
// never touched. close() kills only the process this object started.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { GlobalRect } from '../shared/contracts';
import { CdpClient } from './cdp-client';
import { GuidedChromeError } from './errors';

export const MAC_CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export interface GuidedChromeOptions {
  /** OPENCLICKY_HOME; the profile lives in <home>/chrome-profile. */
  home: string;
  chromePath?: string;
  /** Extra Chrome flags (tests). */
  extraArgs?: string[];
  headless?: boolean;
  launchTimeoutMs?: number;
}

export interface GuidedChromeLaunchOptions {
  windowPosition?: { x: number; y: number };
  windowSize?: { width: number; height: number };
}

export interface GuidedChrome {
  open(url: string, opts?: GuidedChromeLaunchOptions): Promise<void>;
  close(): Promise<void>;
  isOpen(): boolean;
  cdp(): CdpClient;
  /** Flattened session id of the attached page. */
  sessionId(): string;
  targetId(): string;
  /** PID of the browser process we started (for the AX web-area lookup). */
  pid(): number | undefined;
  windowBounds(): Promise<GlobalRect>;
  /** Called when the guided Chrome goes away (user quit, crash, close()). */
  onClosed(cb: () => void): () => void;
}

export function resolveChromePath(explicit?: string): string | null {
  const candidates = [explicit, process.env.OPENCLICKY_CHROME_PATH, MAC_CHROME_PATH].filter((p): p is string => !!p);
  for (const p of candidates) if (existsSync(p)) return p;
  return null;
}

export function readDevToolsActivePort(userDataDir: string): { port: number; browserPath: string } | null {
  const file = path.join(userDataDir, 'DevToolsActivePort');
  if (!existsSync(file)) return null;
  const lines = readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const port = Number(lines[0]);
  if (!Number.isInteger(port) || port <= 0 || !lines[1]) return null;
  return { port, browserPath: lines[1] };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class GuidedChromeImpl implements GuidedChrome {
  private child: ChildProcess | null = null;
  private client: CdpClient | null = null;
  private session: string | null = null;
  private target: string | null = null;
  private readonly closedListeners = new Set<() => void>();
  private opening: Promise<void> | null = null;

  constructor(private readonly opts: GuidedChromeOptions) {}

  get userDataDir(): string {
    return path.join(this.opts.home, 'chrome-profile');
  }

  isOpen(): boolean {
    return !!this.client && !this.client.isClosed && !!this.session;
  }

  cdp(): CdpClient {
    if (!this.client || this.client.isClosed) throw new GuidedChromeError('chrome_not_open', 'guided Chrome is not open');
    return this.client;
  }

  sessionId(): string {
    if (!this.session) throw new GuidedChromeError('chrome_not_open', 'guided Chrome has no attached page');
    return this.session;
  }

  targetId(): string {
    if (!this.target) throw new GuidedChromeError('chrome_not_open', 'guided Chrome has no attached page');
    return this.target;
  }

  pid(): number | undefined {
    return this.child?.pid;
  }

  onClosed(cb: () => void): () => void {
    this.closedListeners.add(cb);
    return () => { this.closedListeners.delete(cb); };
  }

  async open(url: string, launch: GuidedChromeLaunchOptions = {}): Promise<void> {
    if (this.opening) await this.opening.catch(() => undefined);
    if (!this.isOpen()) {
      this.opening = this.launch(url, launch);
      try { await this.opening; } finally { this.opening = null; }
      return;
    }
    await this.navigate(url);
  }

  async windowBounds(): Promise<GlobalRect> {
    const r = await this.cdp().send<{ windowId: number; bounds: { left?: number; top?: number; width?: number; height?: number } }>(
      'Browser.getWindowForTarget',
      { targetId: this.targetId() },
    );
    const b = r.bounds;
    return { x: b.left ?? 0, y: b.top ?? 0, width: b.width ?? 0, height: b.height ?? 0 };
  }

  async close(): Promise<void> {
    const child = this.child;
    const client = this.client;
    if (client && !client.isClosed) {
      await client.send('Browser.close', {}, undefined, { timeoutMs: 2_000 }).catch(() => undefined);
      client.close();
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((r) => child.once('exit', () => r()));
      const t1 = sleep(2_500).then(() => 'timeout' as const);
      if ((await Promise.race([exited.then(() => 'exit' as const), t1])) === 'timeout') {
        child.kill('SIGTERM');
        if ((await Promise.race([exited.then(() => 'exit' as const), sleep(2_000).then(() => 'timeout' as const)])) === 'timeout') {
          child.kill('SIGKILL');
          await Promise.race([exited, sleep(1_000)]);
        }
      }
    }
    this.reset();
  }

  // ── internals ───────────────────────────────────────────

  private async launch(url: string, launch: GuidedChromeLaunchOptions): Promise<void> {
    const chromePath = resolveChromePath(this.opts.chromePath);
    if (!chromePath) throw new GuidedChromeError('chrome_missing', 'Google Chrome not found (set OPENCLICKY_CHROME_PATH)');
    const dir = this.userDataDir;
    mkdirSync(dir, { recursive: true });
    rmSync(path.join(dir, 'DevToolsActivePort'), { force: true });

    const args = [
      `--user-data-dir=${dir}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=ChromeWhatsNewUI',
      ...(launch.windowPosition ? [`--window-position=${Math.round(launch.windowPosition.x)},${Math.round(launch.windowPosition.y)}`] : []),
      ...(launch.windowSize ? [`--window-size=${Math.round(launch.windowSize.width)},${Math.round(launch.windowSize.height)}`] : []),
      ...(this.opts.headless ? ['--headless=new'] : []),
      ...(this.opts.extraArgs ?? []),
      url,
    ];
    const child = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: false });
    this.child = child;
    let stderrTail = '';
    child.stderr?.on('data', (d: Buffer) => { stderrTail = (stderrTail + d.toString('utf8')).slice(-2_000); });
    let exitInfo: string | null = null;
    child.once('exit', (code, signal) => {
      exitInfo = `exit ${code ?? ''}${signal ? ` ${signal}` : ''}`;
      if (this.child === child) this.handleGone();
    });
    child.once('error', (e) => { exitInfo = `spawn error: ${e.message}`; });

    const deadline = Date.now() + (this.opts.launchTimeoutMs ?? 20_000);
    let port: { port: number; browserPath: string } | null = null;
    while (Date.now() < deadline) {
      port = readDevToolsActivePort(dir);
      if (port) break;
      if (exitInfo) {
        const locked = existsSync(path.join(dir, 'SingletonLock'));
        this.reset();
        throw new GuidedChromeError(
          locked ? 'chrome_profile_locked' : 'chrome_launch',
          locked
            ? `guided Chrome profile ${dir} is in use by another Chrome process (${exitInfo})`
            : `guided Chrome exited before DevTools was ready (${exitInfo}): ${stderrTail.trim().slice(-300)}`,
        );
      }
      await sleep(50);
    }
    if (!port) {
      child.kill('SIGKILL');
      this.reset();
      throw new GuidedChromeError('chrome_launch', 'guided Chrome did not write DevToolsActivePort in time');
    }

    try {
      const client = await CdpClient.connect(`ws://127.0.0.1:${port.port}${port.browserPath}`);
      this.client = client;
      client.onClose(() => { if (this.client === client) this.handleGone(); });
      client.on('Target.detachedFromTarget', (p: { sessionId?: string }) => {
        if (p.sessionId && p.sessionId === this.session) { this.session = null; this.target = null; void this.reattach(); }
      });

      await this.attachToPage(url);
      await this.waitForLoad(url).catch(() => undefined);
    } catch (err) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
      this.reset();
      throw err;
    }
  }

  private async attachToPage(preferUrl?: string): Promise<void> {
    const client = this.cdp();
    let targetId: string | undefined;
    const deadline = Date.now() + 5_000;
    while (!targetId && Date.now() < deadline) {
      const { targetInfos } = await client.send<{ targetInfos: Array<{ targetId: string; type: string; url: string }> }>('Target.getTargets');
      const pages = targetInfos.filter((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
      targetId = (preferUrl ? pages.find((p) => p.url === preferUrl) : undefined)?.targetId ?? pages[0]?.targetId;
      if (!targetId) await sleep(100);
    }
    if (!targetId) {
      const created = await client.send<{ targetId: string }>('Target.createTarget', { url: preferUrl ?? 'about:blank' });
      targetId = created.targetId;
    }
    const { sessionId } = await client.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    this.target = targetId;
    this.session = sessionId;
    await client.send('Page.enable', {}, sessionId);
    await client.send('Runtime.enable', {}, sessionId);
  }

  private async reattach(): Promise<void> {
    if (!this.client || this.client.isClosed) return;
    try { await this.attachToPage(); } catch { /* no page left: stays closed for DOM mode */ }
  }

  private async navigate(url: string): Promise<void> {
    const client = this.cdp();
    const sessionId = this.sessionId();
    const loaded = client.waitFor('Page.loadEventFired', { sessionId, timeoutMs: 15_000 }).catch(() => undefined);
    const r = await client.send<{ errorText?: string }>('Page.navigate', { url }, sessionId);
    if (r.errorText) throw new GuidedChromeError('chrome_launch', `navigation to ${url} failed: ${r.errorText}`);
    await loaded;
    await client.send('Page.bringToFront', {}, sessionId).catch(() => undefined);
  }

  private async waitForLoad(url: string): Promise<void> {
    const client = this.cdp();
    const sessionId = this.sessionId();
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const r = await client.send<{ result: { value?: string } }>(
        'Runtime.evaluate',
        { expression: 'document.readyState + "|" + location.href', returnByValue: true },
        sessionId,
      );
      const [state, href] = String(r.result.value ?? '').split('|');
      if (state === 'complete' && (url === 'about:blank' || href !== 'about:blank')) return;
      await sleep(50);
    }
  }

  private handleGone(): void {
    const wasOpen = this.client !== null || this.child !== null;
    this.reset();
    if (wasOpen) for (const cb of [...this.closedListeners]) { try { cb(); } catch { /* ignore */ } }
  }

  private reset(): void {
    if (this.client && !this.client.isClosed) this.client.close();
    this.client = null;
    this.session = null;
    this.target = null;
    this.child = null;
  }
}

export function createGuidedChrome(opts: GuidedChromeOptions): GuidedChrome {
  return new GuidedChromeImpl(opts);
}
