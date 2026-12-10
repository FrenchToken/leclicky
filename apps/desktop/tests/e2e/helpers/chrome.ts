// The test's own CDP connection to the guided Chrome the app launched (same DevToolsActivePort),
// so element rects and clicks are measured independently of the app's DOM provider.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { CdpClient } from '../../../src/context/cdp-client';
import type { Rect } from './app';

export interface PageMetrics {
  dpr: number;
  vv: { offsetLeft: number; offsetTop: number; scale: number; width: number; height: number };
  outerWidth: number; outerHeight: number; innerWidth: number; innerHeight: number;
}

export class TestChrome {
  private constructor(readonly cdp: CdpClient, readonly sessionId: string, readonly targetId: string) {}

  static async attach(home: string, urlPart: string): Promise<TestChrome> {
    const lines = readFileSync(path.join(home, 'chrome-profile', 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
    const cdp = await CdpClient.connect(`ws://127.0.0.1:${lines[0]}${lines[1]}`);
    const { targetInfos } = await cdp.send<{ targetInfos: Array<{ targetId: string; type: string; url: string }> }>('Target.getTargets');
    const t = targetInfos.find((x) => x.type === 'page' && x.url.includes(urlPart));
    if (!t) throw new Error(`no page target with ${urlPart}: ${targetInfos.map((x) => x.url).join(', ')}`);
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: t.targetId, flatten: true });
    return new TestChrome(cdp, sessionId, t.targetId);
  }

  async eval<T>(expression: string): Promise<T> {
    const r = await this.cdp.send<{ result: { value: T }; exceptionDetails?: unknown }>('Runtime.evaluate', { expression, returnByValue: true }, this.sessionId);
    if (r.exceptionDetails) throw new Error(`evaluate failed: ${JSON.stringify(r.exceptionDetails)}`);
    return r.result.value;
  }

  rectOf(selector: string): Promise<Rect> {
    return this.eval<Rect>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
  }

  /** Text-content box of an element (Range over its contents): what DOM text nodes are grounded to. */
  textRectOf(selector: string): Promise<Rect> {
    return this.eval<Rect>(`(() => { const g = document.createRange(); g.selectNodeContents(document.querySelector(${JSON.stringify(selector)})); const r = g.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
  }

  metrics(): Promise<PageMetrics> {
    return this.eval<PageMetrics>(`(() => { const v = window.visualViewport; return {
      dpr: window.devicePixelRatio,
      vv: { offsetLeft: v.offsetLeft, offsetTop: v.offsetTop, scale: v.scale, width: v.width, height: v.height },
      outerWidth: window.outerWidth, outerHeight: window.outerHeight, innerWidth: window.innerWidth, innerHeight: window.innerHeight }; })()`);
  }

  async windowBounds(): Promise<Rect> {
    const r = await this.cdp.send<{ bounds: { left: number; top: number; width: number; height: number } }>('Browser.getWindowForTarget', { targetId: this.targetId });
    return { x: r.bounds.left, y: r.bounds.top, width: r.bounds.width, height: r.bounds.height };
  }

  async screenshot(): Promise<Buffer> {
    const r = await this.cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, this.sessionId);
    return Buffer.from(r.data, 'base64');
  }

  async click(css: { x: number; y: number }): Promise<void> {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'] as const) {
      await this.cdp.send('Input.dispatchMouseEvent', { type, x: css.x, y: css.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 }, this.sessionId);
    }
  }

  close(): void { this.cdp.close(); }
}

/**
 * Independent D3 formula transform (SPEC §D.3): pageZoom = dpr / scaleFactor,
 * border = (outerWidth − innerWidth × pageZoom)/2, chromeTop = outerHeight − innerHeight × pageZoom − border,
 * origin = window + (border, chromeTop); GlobalPt = origin + (css − vv.offset) × vv.scale × pageZoom.
 */
export function formulaTransform(m: PageMetrics, win: Rect, scaleFactor: number) {
  const zoom = m.dpr / scaleFactor;
  const border = (m.outerWidth - m.innerWidth * zoom) / 2;
  const chromeTop = m.outerHeight - m.innerHeight * zoom - border;
  const origin = { x: win.x + border, y: win.y + chromeTop };
  const k = m.vv.scale * zoom;
  return {
    zoom, origin, border, chromeTop,
    toGlobal: (r: Rect): Rect => ({ x: origin.x + (r.x - m.vv.offsetLeft) * k, y: origin.y + (r.y - m.vv.offsetTop) * k, width: r.width * k, height: r.height * k }),
    toCss: (p: { x: number; y: number }) => ({ x: (p.x - origin.x) / k + m.vv.offsetLeft, y: (p.y - origin.y) / k + m.vv.offsetTop }),
    viewportGlobal: (): Rect => ({ x: origin.x, y: origin.y, width: m.vv.width * k, height: m.vv.height * k }),
  };
}

/** Kills any Chrome left on this profile directory (safety net after app.close()). */
export function killGuidedChrome(home: string): string[] {
  const marker = path.join(home, 'chrome-profile');
  let pids: string[] = [];
  try { pids = execFileSync('pgrep', ['-f', marker], { encoding: 'utf8' }).trim().split('\n').filter(Boolean); } catch { return []; }
  for (const p of pids) { try { process.kill(Number(p), 'SIGKILL'); } catch { /* gone */ } }
  return pids;
}
