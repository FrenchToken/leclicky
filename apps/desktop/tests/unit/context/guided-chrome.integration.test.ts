// Integration: real guided Chrome (headed) on tests/fixtures/pages/lesson.html.
// Skipped with a message when Chrome is not installed. Uses its own temporary OPENCLICKY_HOME,
// so it never touches the user's Chrome profile, and closes only the Chrome it started.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cssToGlobal, globalToCss, rectCenter } from '../../../src/shared/coords';
import { DomGrounder } from '../../../src/context/dom-grounder';
import { DomContextProvider } from '../../../src/context/dom-provider';
import { createGuidedChrome, resolveChromePath, type GuidedChrome } from '../../../src/context/guided-chrome';
import { pngSize } from '../../../src/context/dom-mapping';
import type { ContextSnapshot } from '../../../src/shared/contracts';

const chromePath = resolveChromePath();
if (!chromePath) console.warn('[guided-chrome integration] SKIPPED: Google Chrome not found (set OPENCLICKY_CHROME_PATH)');

describe.skipIf(!chromePath)('GuidedChrome + DomContextProvider (real Chrome)', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'openclicky-it-'));
  const lessonUrl = pathToFileURL(path.resolve('tests/fixtures/pages/lesson.html')).href;
  let chrome: GuidedChrome;
  let provider: DomContextProvider;
  let snap: ContextSnapshot;

  beforeAll(async () => {
    chrome = createGuidedChrome({ home });
    await chrome.open(lessonUrl, { windowPosition: { x: 80, y: 80 }, windowSize: { width: 1000, height: 900 } });
    provider = new DomContextProvider({ chrome, displays: () => [] });
    snap = await provider.capture();
  }, 40_000);

  afterAll(async () => {
    provider?.dispose();
    await chrome?.close();
    expect(chrome.isOpen()).toBe(false);
    rmSync(home, { recursive: true, force: true });
  }, 20_000);

  it('captures a DOM snapshot with a screenshot and finds the "Calculer" button', async () => {
    expect(snap.mode).toBe('dom');
    expect(snap.overlayMarksVisible).toBe(0);
    expect(snap.title).toContain('Des scores aux probabilités');
    expect(snap.imagePng && pngSize(snap.imagePng).width).toBeGreaterThan(0);
    expect(snap.frame.imageSizePx).toEqual(pngSize(snap.imagePng!));
    expect(snap.viewport).toMatchObject({ originSource: 'formula', verified: false });
    expect(snap.domNodes!.length).toBeGreaterThan(5);
    expect(snap.domNodes!.length).toBeLessThanOrEqual(400);

    const res = await new DomGrounder().ground(
      { jobId: 'it', epoch: 1, task: 'locate', prompt: 'entoure le bouton Calculer', domText: 'Calculer', snapshot: snap },
      new AbortController().signal,
    );
    const t = res.targets[0]!;
    expect(t).toMatchObject({ label: 'Calculer', source: 'dom' });
    const node = snap.domNodes!.find((n) => n.nodeRef === t.nodeRef)!;
    expect(node).toMatchObject({ role: 'button', tag: 'button', interactive: true });
    // globalRect is the CSS rect mapped by D3.
    const p = cssToGlobal({ x: node.cssRect.x, y: node.cssRect.y }, snap.viewport!);
    expect(t.globalRect.x).toBeCloseTo(p.x, 6);
    expect(t.globalRect.y).toBeCloseTo(p.y, 6);
    // The window is where we asked (GlobalPt), and the viewport origin sits below the toolbar.
    const wb = await chrome.windowBounds();
    expect(snap.viewport!.originGlobalPt.y).toBeGreaterThan(wb.y);
    expect(snap.frame.captureRectGlobalPt.x).toBeCloseTo(snap.viewport!.originGlobalPt.x, 6);
  });

  it('finds the softmax formula block', async () => {
    const res = await new DomGrounder().ground(
      { jobId: 'it2', epoch: 1, task: 'locate', prompt: 'la formule', domText: 'softmax(z)_i = exp(z_i) / Σ_j exp(z_j)', snapshot: snap },
      new AbortController().signal,
    );
    expect(res.targets[0]).toMatchObject({ source: 'dom', label: 'softmax(z)_i = exp(z_i) / Σ_j exp(z_j)' });
  });

  it('coordinate routing: a CDP click at the inverse-mapped centre increments the counter', async () => {
    const button = snap.domNodes!.find((n) => n.text === 'Calculer')!;
    const css = globalToCss(rectCenter(button.globalRect), snap.viewport!);
    const cdp = chrome.cdp();
    const sid = chrome.sessionId();
    for (const type of ['mousePressed', 'mouseReleased'] as const) {
      await cdp.send('Input.dispatchMouseEvent', { type, x: css.x, y: css.y, button: 'left', clickCount: 1 }, sid);
    }
    const r = await cdp.send<{ result: { value: string } }>('Runtime.evaluate', { expression: 'document.getElementById("count").textContent', returnByValue: true }, sid);
    expect(r.result.value).toBe('1');
  });

  it('recheck: same when nothing moved, translated after a scroll, gone after removal', async () => {
    const cdp = chrome.cdp();
    const sid = chrome.sessionId();
    // Make the page scrollable without moving the button.
    await cdp.send('Runtime.evaluate', { expression: 'document.body.style.paddingBottom = "2000px"' }, sid);
    const fresh = await provider.capture();
    const button = fresh.domNodes!.find((n) => n.text === 'Calculer')!;
    const target = { label: 'Calculer', normBox: button.normBox, globalRect: button.globalRect, source: 'dom' as const, nodeRef: button.nodeRef };
    expect((await provider.recheck(target, fresh)).status).toBe('same');

    await cdp.send('Runtime.evaluate', { expression: 'window.scrollTo(0, 60); window.scrollY' }, sid);
    const scrolled = await provider.recheck(target, fresh);
    expect(scrolled.status).toBe('translated');
    expect(scrolled.target!.globalRect.y).toBeCloseTo(button.globalRect.y - 60 * fresh.viewport!.pageZoom, 3);

    await cdp.send('Runtime.evaluate', { expression: 'document.getElementById("calc").remove()' }, sid);
    expect((await provider.recheck(target, fresh)).status).toBe('gone');
  });
});
