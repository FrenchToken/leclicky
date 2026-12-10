// WindowManager: every BrowserWindow of the app (SPEC §D.1, D6, D7).
//  - one click-through overlay per display (recreated when displays change),
//  - the HUD panel (non-activating, acceptFirstMouse, bottom-right, draggable by its grip),
//  - the hidden audio window (lazy; AudioRendererBridge for the OpenAI Realtime provider),
//  - onboarding (first run), "Type instead", and in test mode the test surface.
import { BrowserWindow, ipcMain, nativeImage, screen, session, type IpcMainEvent } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DisplayInfo, GlobalRect, HudModel, OverlayRenderMessage } from '../shared/contracts';
import { IPC, type HudAction, type HudExtras } from '../shared/ipc-channels';
import type { AudioRendererBridge, OverlayCaptureControl } from './seams';

export const OVERLAY_LEVEL = 'screen-saver' as const;
export const HUD_LEVEL = 'screen-saver' as const;
export const HUD_REST = { width: 132, height: 36 } as const;
export const HUD_EXPANDED = { width: 320, height: 88 } as const;
export const HUD_INSET = 16;

export interface WindowPaths { rendererDir: string; preload: string }

export interface WindowEvents {
  onHudAction(a: HudAction): void;
  onHudReady(): void;
  /** An overlay renderer (new or recreated) is listening: send it the current phase state. */
  onOverlayReady?(displayId: string): void;
  onMarkState(displayId: string, id: string, state: string): void;
  onOverlayGeometry(displayId: string, marks: Array<{ id: string; bbox: GlobalRect }> & unknown[]): void;
  /** Overlays destroyed (display removed or recreated): their marks are gone. */
  onOverlaysReset(displayIds: string[]): void;
  onTypeInstead(text: string): void;
  onOnboardingAction(msg: { action: string; permission?: string }): void;
  onOnboardingDemoTarget(rect: GlobalRect): void;
}

export interface OverlayEntry {
  displayId: string;
  display: DisplayInfo;
  win: BrowserWindow;
  ready: boolean;
  queue: OverlayRenderMessage[];
  ignoreMouseEvents: boolean;
  alwaysOnTopLevel: string;
  geometry: unknown[];
  createdAtMs: number;
}

export function toDisplayInfo(d: Electron.Display, primaryId: number): DisplayInfo {
  return { id: String(d.id), bounds: { ...d.bounds }, workArea: { ...d.workArea }, scaleFactor: d.scaleFactor, primary: d.id === primaryId };
}

export function currentDisplays(): DisplayInfo[] {
  const primary = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d) => toDisplayInfo(d, primary));
}

const sameRect = (a: GlobalRect, b: GlobalRect) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

const SCREEN_EVENTS = ['display-added', 'display-removed', 'display-metrics-changed'] as const;

export class WindowManager implements OverlayCaptureControl {
  readonly overlays = new Map<string, OverlayEntry>();
  hud: BrowserWindow | null = null;
  hudExpanded = false;
  private hudHover = false;
  private hudPinnedExpanded = false;
  private hudAnchor: { right: number; bottom: number } | null = null; // GlobalPt bottom-right corner
  private hudDragged = false;
  private dragOffset: { x: number; y: number } | null = null;
  private hudModel: HudModel | null = null;
  private hudExtras: HudExtras | null = null;
  private audioWin: BrowserWindow | null = null;
  private audioReady: Promise<void> | null = null;
  private readonly audioListeners = new Set<(msg: any) => void>();
  onboarding: BrowserWindow | null = null;
  typeInstead: BrowserWindow | null = null;
  testSurface: { win: BrowserWindow; fixture: string; bounds: GlobalRect } | null = null;
  private opacityWaiters = new Map<string, Array<{ value: number; resolve: () => void }>>();
  private hidden = false;
  private readonly ipcHandlers: Array<[string, (...a: any[]) => void]> = [];
  private readonly handleDisplaysChanged = () => this.onDisplaysChanged();
  private screenSubscribed = false;

  constructor(private readonly paths: WindowPaths, private readonly events: WindowEvents, private readonly devtools = false) {}

  // ── setup ───────────────────────────────────────────────
  start(): void {
    this.on(IPC.overlay.ready, (e, p: { displayId?: string }) => {
      const entry = this.entryFor(e, p?.displayId);
      if (!entry) return;
      entry.ready = true;
      for (const m of entry.queue.splice(0)) entry.win.webContents.send(IPC.overlay.render, m);
      this.events.onOverlayReady?.(entry.displayId);
    });
    this.on(IPC.overlay.opacityAck, (_e, p: { displayId: string; value: number }) => {
      const list = this.opacityWaiters.get(p.displayId);
      if (!list) return;
      for (const w of list.filter((w) => w.value === p.value)) w.resolve();
      this.opacityWaiters.set(p.displayId, list.filter((w) => w.value !== p.value));
    });
    this.on(IPC.overlay.markState, (e, p: { displayId: string; id: string; state: string }) => {
      const entry = this.entryFor(e, p?.displayId);
      if (entry) this.events.onMarkState(entry.displayId, p.id, p.state);
    });
    this.on(IPC.overlay.geometry, (e, p: { displayId: string; marks: any[] }) => {
      const entry = this.entryFor(e, p?.displayId);
      if (!entry) return;
      entry.geometry = p.marks ?? [];
      this.events.onOverlayGeometry(entry.displayId, entry.geometry as any);
    });
    this.on(IPC.hud.ready, (e) => {
      if (this.hudModel) e.sender.send(IPC.hud.model, this.hudModel);
      if (this.hudExtras) e.sender.send(IPC.hud.extras, this.hudExtras);
      this.events.onHudReady();
    });
    this.on(IPC.hud.action, (_e, a: HudAction) => this.events.onHudAction(a));
    this.on(IPC.hud.setExpanded, (_e, p: { expanded: boolean }) => {
      this.hudHover = !!p?.expanded;
      this.layoutHud();
    });
    this.on(IPC.hud.drag, (_e, p: { phase: 'start' | 'move' | 'end' }) => this.dragHud(p?.phase));
    this.on(IPC.voice.fromAudio, (e, msg) => {
      if (this.audioWin && e.sender === this.audioWin.webContents) for (const l of this.audioListeners) l(msg);
    });
    this.on(IPC.typeInstead.submit, (_e, p: { text: string }) => {
      if (p?.text) this.events.onTypeInstead(String(p.text));
      this.typeInstead?.close();
    });
    this.on(IPC.typeInstead.close, () => this.typeInstead?.close());
    this.on(IPC.onboarding.action, (_e, p) => this.events.onOnboardingAction(p ?? { action: 'next' }));
    this.on(IPC.onboarding.demoTarget, (_e, r: GlobalRect) => {
      if (!this.onboarding || !r) return;
      const cb = this.onboarding.getContentBounds();
      this.events.onOnboardingDemoTarget({ x: cb.x + r.x, y: cb.y + r.y, width: r.width, height: r.height });
    });

    // Microphone only for the hidden audio window.
    session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
      cb(permission === 'media' && !!this.audioWin && wc === this.audioWin.webContents);
    });

    this.syncOverlays();
    this.hud = this.createHud();
    for (const ev of SCREEN_EVENTS) {
      screen.on(ev as 'display-added', this.handleDisplaysChanged);
    }
    this.screenSubscribed = true;
  }

  dispose(): void {
    if (this.screenSubscribed) {
      for (const ev of SCREEN_EVENTS) {
        screen.removeListener(ev as 'display-added', this.handleDisplaysChanged);
      }
      this.screenSubscribed = false;
    }
    for (const [ch, fn] of this.ipcHandlers) ipcMain.removeListener(ch, fn);
    this.ipcHandlers.length = 0;
    for (const o of this.overlays.values()) if (!o.win.isDestroyed()) o.win.destroy();
    for (const w of [this.hud, this.audioWin, this.onboarding, this.typeInstead, this.testSurface?.win]) if (w && !w.isDestroyed()) w.destroy();
  }

  private on(channel: string, fn: (e: IpcMainEvent, payload: any) => void): void {
    ipcMain.on(channel, fn);
    this.ipcHandlers.push([channel, fn]);
  }

  private entryFor(e: IpcMainEvent, displayId?: string): OverlayEntry | undefined {
    for (const o of this.overlays.values()) if (!o.win.isDestroyed() && o.win.webContents === e.sender) return o;
    return displayId ? this.overlays.get(displayId) : undefined;
  }

  private webPrefs(extra: Electron.WebPreferences = {}): Electron.WebPreferences {
    return { preload: this.paths.preload, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, ...extra };
  }

  private load(win: BrowserWindow, page: string, query: Record<string, string>): void {
    void win.loadFile(path.join(this.paths.rendererDir, page), { query }).catch((err) => console.error(`[openclicky] load ${page}`, err));
  }

  // ── overlays (D6) ───────────────────────────────────────
  displays(): DisplayInfo[] {
    return [...this.overlays.values()].map((o) => o.display);
  }

  private createOverlay(d: DisplayInfo): OverlayEntry {
    const win = new BrowserWindow({
      ...d.bounds,
      ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      focusable: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      enableLargerThanScreen: true,
      roundedCorners: false,
      webPreferences: this.webPrefs(),
    });
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, OVERLAY_LEVEL);
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.setBounds(d.bounds);
    const entry: OverlayEntry = {
      displayId: d.id, display: d, win, ready: false, queue: [], ignoreMouseEvents: true,
      alwaysOnTopLevel: OVERLAY_LEVEL, geometry: [], createdAtMs: Date.now(),
    };
    this.load(win, 'overlay.html', { kind: 'overlay', displayId: d.id });
    win.once('ready-to-show', () => {
      win.setBounds(d.bounds);
      if (!this.hidden) win.showInactive();
    });
    win.webContents.on('render-process-gone', () => {
      // D.1: a renderer crash clears its marks; main stays up.
      console.error(`[openclicky] overlay ${d.id} renderer gone; recreating`);
      this.recreateOverlay(d.id);
    });
    win.on('closed', () => {
      if (this.overlays.get(d.id)?.win === win) this.overlays.delete(d.id);
    });
    return entry;
  }

  private recreateOverlay(displayId: string): void {
    const old = this.overlays.get(displayId);
    if (!old) return;
    this.overlays.delete(displayId);
    if (!old.win.isDestroyed()) old.win.destroy();
    this.events.onOverlaysReset([displayId]);
    this.overlays.set(displayId, this.createOverlay(old.display));
  }

  syncOverlays(): string[] {
    const displays = currentDisplays();
    const reset: string[] = [];
    const ids = new Set(displays.map((d) => d.id));
    for (const [id, entry] of this.overlays) {
      if (!ids.has(id)) {
        this.overlays.delete(id);
        if (!entry.win.isDestroyed()) entry.win.destroy();
        reset.push(id);
      }
    }
    for (const d of displays) {
      const existing = this.overlays.get(d.id);
      if (existing) {
        const changed = !sameRect(existing.display.bounds, d.bounds) || existing.display.scaleFactor !== d.scaleFactor;
        existing.display = d; // work area / primary flag may change without a rebuild
        if (changed) {
          this.overlays.delete(d.id);
          if (!existing.win.isDestroyed()) existing.win.destroy();
          reset.push(d.id);
          this.overlays.set(d.id, this.createOverlay(d));
        }
      } else {
        this.overlays.set(d.id, this.createOverlay(d));
      }
    }
    if (reset.length) this.events.onOverlaysReset(reset);
    return reset;
  }

  private onDisplaysChanged(): void {
    this.syncOverlays();
    if (!this.hudDragged) this.hudAnchor = null;
    this.layoutHud();
  }

  sendOverlay(displayId: string, msg: OverlayRenderMessage): void {
    const entry = this.overlays.get(displayId);
    if (!entry || entry.win.isDestroyed()) return;
    if (!entry.ready) { entry.queue.push(msg); return; }
    entry.win.webContents.send(IPC.overlay.render, msg);
  }

  // OverlayCaptureControl (D5) ─ opacity → renderer ack
  liveMarkBoxes: () => GlobalRect[] = () => [];

  async setOpacityAndWait(value: 0 | 1): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const o of this.overlays.values()) {
      if (o.win.isDestroyed() || !o.ready) continue;
      waits.push(new Promise<void>((resolve) => {
        const list = this.opacityWaiters.get(o.displayId) ?? [];
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        list.push({ value, resolve: finish });
        this.opacityWaiters.set(o.displayId, list);
        setTimeout(finish, 600);
      }));
      o.win.webContents.send(IPC.overlay.render, { type: 'opacity', value, displayOrigin: { x: o.display.bounds.x, y: o.display.bounds.y } } satisfies OverlayRenderMessage);
    }
    await Promise.all(waits);
  }

  async captureOverlay(displayId: string): Promise<{ png: Buffer; rectGlobalPt: GlobalRect } | null> {
    const o = this.overlays.get(displayId);
    if (!o || o.win.isDestroyed()) return null;
    const img = await o.win.webContents.capturePage();
    return { png: img.toPNG(), rectGlobalPt: { ...o.display.bounds } };
  }

  /** Fresh live geometry from every overlay renderer (executeJavaScript in its main world). */
  async overlayGeometry(): Promise<Record<string, unknown[]>> {
    const out: Record<string, unknown[]> = {};
    for (const o of this.overlays.values()) {
      if (o.win.isDestroyed() || !o.ready) { out[o.displayId] = []; continue; }
      try {
        out[o.displayId] = (await o.win.webContents.executeJavaScript('window.__openclickyOverlay ? window.__openclickyOverlay.geometry() : []', true)) as unknown[];
      } catch {
        out[o.displayId] = o.geometry;
      }
    }
    return out;
  }

  // ── HUD (D7) ────────────────────────────────────────────
  private defaultAnchor(): { right: number; bottom: number } {
    const wa = screen.getPrimaryDisplay().workArea;
    return { right: wa.x + wa.width - HUD_INSET, bottom: wa.y + wa.height - HUD_INSET };
  }

  hudBounds(): GlobalRect {
    const size = this.hudExpanded ? HUD_EXPANDED : HUD_REST;
    const a = this.hudAnchor ?? this.defaultAnchor();
    return { x: Math.round(a.right - size.width), y: Math.round(a.bottom - size.height), ...size };
  }

  private createHud(): BrowserWindow {
    const win = new BrowserWindow({
      ...this.hudBounds(),
      type: 'panel',
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      focusable: false,
      acceptFirstMouse: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      roundedCorners: false,
      webPreferences: this.webPrefs(),
    });
    win.setAlwaysOnTop(true, HUD_LEVEL, 1);
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    this.load(win, 'hud.html', { kind: 'hud' });
    win.once('ready-to-show', () => { if (!this.hidden) win.showInactive(); });
    win.webContents.on('render-process-gone', () => {
      console.error('[openclicky] HUD renderer gone; recreating');
      if (!win.isDestroyed()) win.destroy();
      this.hud = this.createHud();
    });
    if (this.devtools) win.webContents.openDevTools({ mode: 'detach', activate: false });
    win.on('closed', () => { if (this.hud === win) this.hud = null; });
    return win;
  }

  setHud(model: HudModel, extras: HudExtras, toastActive: boolean): void {
    this.hudModel = model;
    this.hudExtras = extras;
    this.hudPinnedExpanded = model.phase !== 'idle' || toastActive;
    if (this.hud && !this.hud.isDestroyed()) {
      this.hud.webContents.send(IPC.hud.model, model);
      this.hud.webContents.send(IPC.hud.extras, extras);
    }
    this.layoutHud();
  }

  toast(text: string, pathToReveal?: string): void {
    if (this.hud && !this.hud.isDestroyed()) this.hud.webContents.send(IPC.hud.toast, { text, path: pathToReveal });
  }

  private layoutHud(): void {
    const expanded = this.hudHover || this.hudPinnedExpanded;
    if (!this.hud || this.hud.isDestroyed()) return;
    if (expanded === this.hudExpanded && !this.dragOffset) {
      // Keep the anchor in sync with display changes.
      const want = this.hudBounds();
      if (!sameRect(this.hud.getBounds(), want)) this.hud.setBounds(want);
      return;
    }
    this.hudExpanded = expanded;
    this.hud.setBounds(this.hudBounds());
  }

  private dragHud(phase: 'start' | 'move' | 'end' | undefined): void {
    if (!this.hud || this.hud.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    const b = this.hud.getBounds();
    if (phase === 'start') {
      this.dragOffset = { x: cursor.x - b.x, y: cursor.y - b.y };
      return;
    }
    if (!this.dragOffset) return;
    const x = cursor.x - this.dragOffset.x;
    const y = cursor.y - this.dragOffset.y;
    this.hud.setPosition(Math.round(x), Math.round(y));
    this.hudAnchor = { right: x + b.width, bottom: y + b.height };
    this.hudDragged = true;
    if (phase === 'end') this.dragOffset = null;
  }

  // ── hide / show (⌃⌥O) ──────────────────────────────────
  get isHidden(): boolean { return this.hidden; }
  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    const wins = [...[...this.overlays.values()].map((o) => o.win), this.hud];
    for (const w of wins) {
      if (!w || w.isDestroyed()) continue;
      if (hidden) w.hide();
      else w.showInactive();
    }
  }

  // ── hidden audio window (AudioRendererBridge) ──────────
  readonly audioBridge: AudioRendererBridge = {
    send: (msg) => {
      if (this.audioWin && !this.audioWin.isDestroyed()) this.audioWin.webContents.send(IPC.voice.toAudio, msg);
    },
    onMessage: (cb) => {
      this.audioListeners.add(cb);
      return () => this.audioListeners.delete(cb);
    },
    ensureWindow: () => this.ensureAudioWindow(),
  };

  private ensureAudioWindow(): Promise<void> {
    if (this.audioWin && !this.audioWin.isDestroyed() && this.audioReady) return this.audioReady;
    const win = new BrowserWindow({
      show: false,
      width: 200,
      height: 100,
      focusable: false,
      skipTaskbar: true,
      webPreferences: this.webPrefs({ autoplayPolicy: 'no-user-gesture-required' }),
    });
    this.audioWin = win;
    this.audioReady = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('audio window did not report ready within 10 s')), 10_000);
      const onReady = (e: IpcMainEvent) => {
        if (e.sender !== win.webContents) return;
        clearTimeout(timer);
        ipcMain.removeListener(IPC.voice.audioReady, onReady);
        resolve();
      };
      ipcMain.on(IPC.voice.audioReady, onReady);
    });
    this.load(win, 'audio.html', { kind: 'audio' });
    win.on('closed', () => {
      if (this.audioWin === win) { this.audioWin = null; this.audioReady = null; }
    });
    if (this.devtools) win.webContents.openDevTools({ mode: 'detach', activate: false });
    return this.audioReady;
  }

  // ── onboarding (F.4) ───────────────────────────────────
  openOnboarding(): BrowserWindow {
    if (this.onboarding && !this.onboarding.isDestroyed()) { this.onboarding.focus(); return this.onboarding; }
    const win = new BrowserWindow({
      width: 600,
      height: 460,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      title: 'Welcome to LeClicky',
      titleBarStyle: 'hiddenInset',
      backgroundColor: '#F7F5F2',
      show: false,
      webPreferences: this.webPrefs(),
    });
    this.load(win, 'onboarding.html', { kind: 'onboarding' });
    win.once('ready-to-show', () => win.show());
    win.on('closed', () => { if (this.onboarding === win) this.onboarding = null; });
    this.onboarding = win;
    return win;
  }

  sendOnboarding(state: unknown): void {
    if (this.onboarding && !this.onboarding.isDestroyed()) this.onboarding.webContents.send(IPC.onboarding.state, state);
  }

  // ── Type instead (D7) ──────────────────────────────────
  openTypeInstead(): void {
    if (this.typeInstead && !this.typeInstead.isDestroyed()) { this.typeInstead.show(); this.typeInstead.focus(); return; }
    const hb = this.hudBounds();
    const width = 420, height = 64;
    const win = new BrowserWindow({
      width,
      height,
      x: Math.round(hb.x + hb.width - width),
      y: Math.round(hb.y - height - 12),
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      webPreferences: this.webPrefs(),
    });
    this.load(win, 'type-instead.html', { kind: 'type-instead' });
    win.once('ready-to-show', () => { win.show(); win.focus(); });
    win.on('blur', () => { if (!win.isDestroyed()) win.close(); });
    win.on('closed', () => { if (this.typeInstead === win) this.typeInstead = null; });
    this.typeInstead = win;
  }

  // ── test surface (tier A screen-only source, D5) ───────
  async openTestSurface(fixturePath: string): Promise<{ bounds: GlobalRect; capture(): Promise<{ png: Buffer; boundsGlobalPt: GlobalRect }> }> {
    const abs = path.resolve(fixturePath);
    const size = nativeImage.createFromPath(abs).getSize();
    if (!size.width || !size.height) throw new Error(`test surface: cannot read image ${abs}`);
    const wa = screen.getPrimaryDisplay().workArea;
    const maxW = wa.width - 120, maxH = wa.height - 120;
    const k = Math.min(1, maxW / size.width, maxH / size.height);
    const bounds: GlobalRect = { x: wa.x + 60, y: wa.y + 60, width: Math.round(size.width * k), height: Math.round(size.height * k) };
    if (this.testSurface && !this.testSurface.win.isDestroyed()) this.testSurface.win.destroy();
    const win = new BrowserWindow({
      ...bounds,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: false,
      roundedCorners: false,
      backgroundColor: '#FFFFFF',
      show: false,
      webPreferences: this.webPrefs({ zoomFactor: 1 }),
    });
    const ready = new Promise<void>((resolve) => {
      const onReady = (e: IpcMainEvent) => {
        if (e.sender !== win.webContents) return;
        ipcMain.removeListener(IPC.testSurface.ready, onReady);
        resolve();
      };
      ipcMain.on(IPC.testSurface.ready, onReady);
      setTimeout(resolve, 5000);
    });
    win.webContents.once('did-finish-load', () => win.webContents.send(IPC.testSurface.show, { fixture: pathToFileURL(abs).href }));
    this.load(win, 'test-surface.html', { kind: 'test-surface' });
    await ready;
    win.setBounds(bounds);
    win.showInactive();
    // Let the first paint land before anyone captures it.
    await new Promise((r) => setTimeout(r, 150));
    const entry = { win, fixture: abs, bounds: win.getContentBounds() };
    this.testSurface = entry;
    win.on('closed', () => { if (this.testSurface?.win === win) this.testSurface = null; });
    return {
      bounds: entry.bounds,
      capture: async () => {
        if (win.isDestroyed()) throw new Error('test surface closed');
        const img = await win.webContents.capturePage();
        return { png: img.toPNG(), boundsGlobalPt: win.getContentBounds() };
      },
    };
  }

  // ── captures for test hooks ────────────────────────────
  async capture(kind: string): Promise<Buffer> {
    let win: BrowserWindow | null | undefined;
    if (kind === 'hud') win = this.hud;
    else if (kind === 'test-surface') win = this.testSurface?.win;
    else if (kind.startsWith('overlay:')) win = this.overlays.get(kind.slice('overlay:'.length))?.win;
    else if (kind === 'overlay') win = [...this.overlays.values()].find((o) => o.display.primary)?.win;
    if (!win || win.isDestroyed()) throw new Error(`capture: no window for "${kind}"`);
    return (await win.webContents.capturePage()).toPNG();
  }

  allWindows(): Array<{ kind: string; win: BrowserWindow }> {
    const out: Array<{ kind: string; win: BrowserWindow }> = [];
    for (const o of this.overlays.values()) out.push({ kind: `overlay:${o.displayId}`, win: o.win });
    if (this.hud) out.push({ kind: 'hud', win: this.hud });
    if (this.audioWin) out.push({ kind: 'audio', win: this.audioWin });
    if (this.onboarding) out.push({ kind: 'onboarding', win: this.onboarding });
    if (this.typeInstead) out.push({ kind: 'type-instead', win: this.typeInstead });
    if (this.testSurface) out.push({ kind: 'test-surface', win: this.testSurface.win });
    return out.filter((w) => !w.win.isDestroyed());
  }
}
