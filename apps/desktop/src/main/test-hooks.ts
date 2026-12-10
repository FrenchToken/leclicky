// Test hooks (SPEC §L.2), installed on globalThis.__openclicky only when OPENCLICKY_TEST=1.
// getState() is synchronous (the smoke test polls it); everything else may be async.
import { BrowserWindow, screen } from 'electron';
import type { OverlayCommand } from '../shared/contracts';
import type { AppController } from './app-controller';
import { currentDisplays } from './window-manager';

export function buildState(app: AppController) {
  const w = app.windows;
  const o = app.orchestrator;
  const d = app.dispatcher;
  const live = d?.liveMarks() ?? [];
  const hud = w?.hud && !w.hud.isDestroyed() ? w.hud : null;
  const snap = o?.lastSnapshot ?? null;
  return {
    testMode: app.opts.testMode,
    sessionId: app.sessionId,
    profile: app.loaded ? app.profileName : null,
    configSources: app.loaded?.sources ?? [],
    configError: app.configError ?? null,
    displays: currentDisplays(),
    overlays: [...(w?.overlays.values() ?? [])].map((e) => ({
      displayId: e.displayId,
      displayBounds: e.display.bounds,
      bounds: e.win.isDestroyed() ? null : e.win.getBounds(),
      ready: e.ready,
      transparent: true,
      ignoreMouseEvents: e.ignoreMouseEvents,
      focusable: e.win.isDestroyed() ? false : e.win.isFocusable(),
      alwaysOnTop: e.win.isDestroyed() ? false : e.win.isAlwaysOnTop(),
      alwaysOnTopLevel: e.alwaysOnTopLevel,
      visible: e.win.isDestroyed() ? false : e.win.isVisible(),
      focused: e.win.isDestroyed() ? false : e.win.isFocused(),
      /** Live commands routed to this overlay, with their GlobalPt geometry. */
      commands: live.filter((m) => m.displays.has(e.displayId)).map((m) => ({ ...m.cmd, state: m.state })),
      /** Rendered SVG geometry (GlobalPt) last pushed by the renderer. */
      geometry: e.geometry,
    })),
    hud: hud
      ? {
          model: app.hudModel(),
          extras: app.hudExtras(),
          bounds: hud.getBounds(),
          expanded: w.hudExpanded,
          type: 'panel',
          acceptFirstMouse: true,
          focusable: hud.isFocusable(),
          alwaysOnTop: hud.isAlwaysOnTop(),
          alwaysOnTopLevel: 'screen-saver',
          visible: hud.isVisible(),
          focused: hud.isFocused(),
        }
      : null,
    orchestrator: o
      ? {
          epoch: o.turnEpoch,
          phase: o.phase,
          pendingJobs: o.pendingJobs(),
          idle: o.isIdle(),
          interrupts: o.interrupts,
          toolCalls: o.toolCalls,
          cancelledJobs: o.cancelledJobs,
          drawLog: d.drawLog,
          pendingCommands: d.pendingCount(),
        }
      : null,
    marks: live.map((m) => ({ id: m.cmd.id, kind: m.cmd.kind, epoch: m.cmd.turnEpoch, precision: m.cmd.precision, state: m.state, displays: [...m.displays], renderedBBox: m.renderedBBox ?? null })),
    lastSnapshot: snap
      ? {
          snapshotId: snap.snapshotId,
          frameId: snap.frameId,
          mode: snap.mode,
          frame: snap.frame,
          hasImage: !!snap.imagePng,
          imageSha256: snap.imageSha256 ?? null,
          overlayMarksVisible: snap.overlayMarksVisible,
          url: snap.url ?? null,
          viewport: snap.viewport ?? null,
          originSource: snap.viewport?.originSource ?? null,
          originVerified: snap.viewport ? snap.viewport.verified : null,
          domNodeCount: snap.domNodes?.length ?? 0,
        }
      : null,
    trace: o?.trace.slice(-300) ?? [],
    testSurface: w?.testSurface ? { fixture: w.testSurface.fixture, bounds: w.testSurface.bounds } : null,
    guidedChromeOpen: app.router?.guidedChrome().isOpen() ?? false,
    scenarioRunning: app.scenarioRunning,
    scenarioError: app.scenarioError,
    hotkeys: { registered: app.hotkeys?.registered ?? [], failed: app.hotkeys?.failed ?? [] },
    hidden: w?.isHidden ?? false,
    windows: (w?.allWindows() ?? []).map((x) => ({ kind: x.kind, id: x.win.id, visible: x.win.isVisible(), focused: x.win.isFocused() })),
    focusedWindowId: BrowserWindow.getFocusedWindow()?.id ?? null,
    cursor: screen.getCursorScreenPoint(),
  };
}

export function installTestHooks(app: AppController): void {
  const hooks = {
    getState: () => buildState(app),
    runScenario: (name: string) => app.runScenario(name),
    async waitForIdle(timeoutMs = 15_000): Promise<boolean> {
      const until = Date.now() + timeoutMs;
      let stable = 0;
      while (Date.now() < until) {
        const o = app.orchestrator;
        const drawing = app.dispatcher.liveMarks().some((m) => m.state === 'drawing');
        if (o && !app.scenarioRunning && o.isIdle() && !drawing) {
          if (++stable >= 3) return true;
        } else stable = 0;
        await new Promise((r) => setTimeout(r, 40));
      }
      const o = app.orchestrator;
      throw new Error(`waitForIdle timed out after ${timeoutMs} ms (phase=${o?.phase}, jobs=${o?.pendingJobs()}, scenario=${app.scenarioRunning})`);
    },
    setProfile: (name: string) => app.setProfile(name),
    openGuidedChrome: (url: string) => app.openGuidedChrome(url),
    openTestSurface: (fixturePath: string) => app.openTestSurface(fixturePath),
    exportSession: () => app.exportSession(),
    async capture(kind: string): Promise<string> {
      return (await app.windows.capture(kind)).toString('base64');
    },
    getOverlayGeometry: () => app.windows.overlayGeometry(),
    // Extra drivers for integration specs.
    talk: () => app.orchestrator?.talk(),
    stop: () => app.orchestrator?.stop(),
    clear: () => app.orchestrator?.clearMarks(),
    sendText: (text: string) => app.orchestrator?.sendText(text),
    hudAction: (a: Parameters<AppController['onHudAction']>[0]) => app.onHudAction(a),
    drawRaw: (commands: OverlayCommand[]) => app.drawRaw(commands),
    /** Keep marks on screen (no linger fade) while a spec inspects them. */
    holdMarks(on: boolean): void {
      app.holdLinger = on;
      app.dispatcher.broadcast(on ? 'linger-pause' : 'linger-start');
    },
    mockProvider: () => {
      const v = app.orchestrator?.providers.voice as unknown as { interrupts?: unknown[]; toolOutputs?: unknown[] };
      return { interrupts: v?.interrupts ?? null, toolOutputs: v?.toolOutputs ?? null };
    },
  };
  (globalThis as unknown as { __openclicky: typeof hooks }).__openclicky = hooks;
}
