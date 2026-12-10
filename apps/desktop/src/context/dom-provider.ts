// DomContextProvider (SPEC §G.1, D4): screenshot + one Runtime.evaluate on the guided Chrome page.
import type {
  ContextProvider,
  ContextSnapshot,
  DisplayInfo,
  GlobalRect,
  GroundedTarget,
  NativeHostBridge,
  ViewportMapping,
} from '../shared/contracts';
import { cssRectToGlobal } from '../shared/coords';
import { newFrameId, newSnapshotId, sha256 } from '../shared/ids';
import { classifyRecheck, retarget, type RecheckStatus } from './dom-grounder';
import {
  buildDomFrame,
  buildDomNodes,
  buildViewportMapping,
  geometrySignature,
  parseNodeRef,
  pickDisplay,
  pngSize,
} from './dom-mapping';
import {
  captureExpression,
  GEOMETRY_EXPRESSION,
  HAS_FOCUS_EXPRESSION,
  recheckExpression,
  type PageCapture,
  type PageGeometry,
  type PageRecheck,
} from './dom-page-script';
import { DomUnavailableError } from './errors';
import type { GuidedChrome } from './guided-chrome';

interface SnapshotRecord {
  key: string;
  scrollX: number;
  scrollY: number;
  signature: string;
  mapping: ViewportMapping;
  cssByRef: Map<string, GlobalRect>;
}

export interface DomContextProviderOptions {
  chrome: GuidedChrome;
  native?: NativeHostBridge;
  displays: () => DisplayInfo[];
  now?: () => number;
  /** Called with a reason when AX was offered but rejected, or when the transform is invalidated. */
  onDiagnostic?: (msg: string) => void;
}

export interface RecheckResult { status: RecheckStatus; target?: GroundedTarget }

const MAX_RECORDS = 16;

export class DomContextProvider implements ContextProvider {
  readonly id = 'dom-cdp';
  readonly mode = 'dom' as const;
  private readonly records = new Map<string, SnapshotRecord>();
  private lastSignature: string | null = null;
  private transformValid = false;
  private unsubResize: (() => void) | null = null;
  private now: () => number;

  constructor(private readonly opts: DomContextProviderOptions) {
    this.now = opts.now ?? Date.now;
  }

  async isAvailable(): Promise<boolean> {
    return this.opts.chrome.isOpen();
  }

  /** False after a viewport geometry change until the next capture recomputes the transform (D4). */
  isTransformValid(): boolean {
    return this.transformValid;
  }

  async hasFocus(timeoutMs = 400): Promise<boolean> {
    if (!this.opts.chrome.isOpen()) return false;
    try {
      const r = await this.opts.chrome.cdp().send<{ result: { value?: boolean } }>(
        'Runtime.evaluate', { expression: HAS_FOCUS_EXPRESSION, returnByValue: true }, this.opts.chrome.sessionId(), { timeoutMs },
      );
      return r.result.value === true;
    } catch {
      return false;
    }
  }

  async capture(opts: { includeImage?: boolean } = {}): Promise<ContextSnapshot> {
    const includeImage = opts.includeImage ?? true;
    const chrome = this.opts.chrome;
    if (!chrome.isOpen()) throw new DomUnavailableError('guided Chrome is not open');
    this.watchResize();
    const cdp = chrome.cdp();
    const sid = chrome.sessionId();
    const snapshotId = newSnapshotId();
    const key = snapshotId;

    let page: PageCapture | null = null;
    let png: Buffer | undefined;
    let windowBounds: GlobalRect | null = null;
    // Geometry must not change between the evaluate and the screenshot: retry once if it does.
    for (let attempt = 0; attempt < 2; attempt++) {
      [page, windowBounds] = await Promise.all([
        this.evaluate<PageCapture>(captureExpression(key)),
        chrome.windowBounds(),
      ]);
      if (includeImage) {
        const shot = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sid);
        png = Buffer.from(shot.data, 'base64');
        const after = await this.evaluate<PageGeometry>(GEOMETRY_EXPRESSION);
        if (geometrySignature(after) === geometrySignature(page) && after.scrollX === page.scrollX && after.scrollY === page.scrollY) break;
      } else break;
    }
    if (!page || !windowBounds) throw new DomUnavailableError('DOM capture returned nothing');

    const display = pickDisplay(windowBounds, this.opts.displays(), page.dpr);
    const axWebArea = await this.axWebArea();
    const { mapping, axRejected } = buildViewportMapping({ geometry: page, windowBounds, display, axWebArea, nowMs: this.now() });
    if (axRejected) this.opts.onDiagnostic?.(axRejected);
    const frame = buildDomFrame({
      frameId: newFrameId(),
      display,
      mapping,
      geometry: page,
      imageSizePx: png ? pngSize(png) : undefined,
    });
    const domNodes = buildDomNodes(page.nodes, mapping, frame);
    const signature = geometrySignature(page, windowBounds);
    this.lastSignature = signature;
    this.transformValid = true;
    this.remember(snapshotId, {
      key,
      scrollX: page.scrollX,
      scrollY: page.scrollY,
      signature,
      mapping,
      cssByRef: new Map(domNodes.map((n) => [n.nodeRef, n.cssRect])),
    });

    const snapshot: ContextSnapshot = {
      snapshotId,
      frameId: frame.frameId,
      capturedAtMs: this.now(),
      mode: 'dom',
      frame,
      overlayMarksVisible: 0,
      app: { name: 'Google Chrome (guided)', bundleId: 'com.google.Chrome', windowTitle: page.title },
      url: page.url,
      title: page.title,
      viewport: mapping,
      domNodes,
    };
    if (png) { snapshot.imagePng = png; snapshot.imageSha256 = sha256(png); }
    return snapshot;
  }

  /** Pre-draw recheck (D4): re-query the node by ref, recompute the transform if the geometry changed. */
  async recheck(target: GroundedTarget, snapshot: ContextSnapshot): Promise<RecheckResult> {
    if (!target.nodeRef) return { status: 'same', target };
    const rec = this.records.get(snapshot.snapshotId);
    const index = parseNodeRef(target.nodeRef);
    const oldCss = rec?.cssByRef.get(target.nodeRef);
    if (!rec || index === null || !oldCss || !this.opts.chrome.isOpen()) return { status: 'gone' };
    let now: PageRecheck;
    let windowBounds: GlobalRect;
    try {
      [now, windowBounds] = await Promise.all([this.evaluate<PageRecheck>(recheckExpression(rec.key, index)), this.opts.chrome.windowBounds()]);
    } catch {
      return { status: 'gone' };
    }
    if (!now.found || now.w === undefined || now.h === undefined || now.x === undefined || now.y === undefined) return { status: 'gone' };
    const signature = geometrySignature(now, windowBounds);
    const transformChanged = signature !== rec.signature;
    let mapping = rec.mapping;
    if (transformChanged) {
      this.transformValid = false;
      this.opts.onDiagnostic?.('viewport geometry changed since capture; transform recomputed');
      const display = pickDisplay(windowBounds, this.opts.displays(), now.dpr);
      mapping = buildViewportMapping({ geometry: now, windowBounds, display, axWebArea: await this.axWebArea(), nowMs: this.now() }).mapping;
    }
    const newCss: GlobalRect = { x: now.x, y: now.y, width: now.w, height: now.h };
    const newGlobal = cssRectToGlobal(newCss, mapping);
    const status = classifyRecheck({
      oldCss,
      oldGlobal: target.globalRect,
      newCss,
      newGlobal,
      scrollDelta: { x: now.scrollX - rec.scrollX, y: now.scrollY - rec.scrollY },
      transformChanged,
    });
    if (status === 'same') return { status, target };
    return { status, target: retarget(target, newGlobal, snapshot) };
  }

  dispose(): void {
    this.unsubResize?.();
    this.unsubResize = null;
    this.records.clear();
  }

  // ── internals ───────────────────────────────────────────

  private async evaluate<T>(expression: string): Promise<T> {
    const chrome = this.opts.chrome;
    const r = await chrome.cdp().send<{ result: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
      'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: false }, chrome.sessionId(),
    );
    if (r.exceptionDetails) {
      throw new DomUnavailableError(`page evaluate failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'unknown'}`);
    }
    if (r.result.value === undefined) throw new DomUnavailableError('page evaluate returned no value');
    return r.result.value;
  }

  private async axWebArea(): Promise<GlobalRect | undefined> {
    const native = this.opts.native;
    const pid = this.opts.chrome.pid();
    if (!native || !native.available() || !pid) return undefined;
    const r = await native.axWebAreaFrame(pid).catch(() => null);
    return r && r.status === 'ok' ? r.value : undefined;
  }

  private watchResize(): void {
    if (this.unsubResize) return;
    const cdp = this.opts.chrome.cdp();
    const offResize = cdp.on('Page.frameResized', () => { this.transformValid = false; });
    const offVv = cdp.on('Page.frameNavigated', () => { this.transformValid = false; });
    const offClosed = this.opts.chrome.onClosed(() => { this.transformValid = false; this.unsubResize?.(); this.unsubResize = null; });
    this.unsubResize = () => { offResize(); offVv(); offClosed(); };
  }

  private remember(id: string, rec: SnapshotRecord): void {
    this.records.set(id, rec);
    while (this.records.size > MAX_RECORDS) this.records.delete(this.records.keys().next().value!);
  }

  /** Last geometry signature (tests). */
  get signature(): string | null {
    return this.lastSignature;
  }
}
