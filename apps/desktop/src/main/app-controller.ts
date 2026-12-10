// AppController: wires config → providers → context → orchestrator → windows (SPEC §D.1, SEAMS.md).
// Owns profile switching, export, the logger switch, onboarding, hotkeys and the HUD model.
import { app, dialog, nativeImage, shell, systemPreferences } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ContextSnapshot, ExportResult, GlobalRect, HudModel, MasterBoardBridge, OverlayCommand, PermissionState, TrajectoryLogger, VoiceMode } from '../shared/contracts';
import { loadConfig, type LoadedConfig } from '../shared/config';
import { rectsIntersect } from '../shared/coords';
import { newCommandId, newSessionId } from '../shared/ids';
import type { HudAction, HudExtras } from '../shared/ipc-channels';
import { createContextRouter, createNativeHostBridge, type ContextRouter } from '../context';
import { SessionRecord, createExporter, createMasterBoardBridge, createTrajectoryLogger } from '../export';
import { ProfileUnavailableError, createProviders, listProfiles, type ProviderDeps, type ProviderSet } from '../providers';
import { compositeLayers } from './composite';
import { HotkeyManager, type HotkeyAction } from './hotkeys';
import { Orchestrator } from './orchestrator';
import { OverlayDispatcher } from './overlay-dispatcher';
import { TOOL_SPECS, TUTOR_INSTRUCTIONS } from './tools';
import { WindowManager } from './window-manager';

export interface AppOptions {
  root: string;
  rendererDir: string;
  preload: string;
  testMode: boolean;
  devtools: boolean;
}

const FALLBACK_PROFILE = 'mock-e2e';
const TOAST_MS = 5000;
const ONBOARDING_FILE = 'onboarding.json';

function mapMediaStatus(s: string): PermissionState {
  if (s === 'granted') return 'granted';
  if (s === 'denied' || s === 'restricted') return 'denied';
  if (s === 'not-determined') return 'not-determined';
  return 'unavailable';
}

export class AppController {
  loaded: LoadedConfig | null = null;
  configError: string | undefined;
  sessionId = newSessionId();
  record!: SessionRecord;
  logger: TrajectoryLogger | null = null;
  windows!: WindowManager;
  dispatcher!: OverlayDispatcher;
  router: ContextRouter | null = null;
  orchestrator: Orchestrator | null = null;
  hotkeys: HotkeyManager | null = null;
  bridge: MasterBoardBridge | null = null;
  profileName = FALLBACK_PROFILE;
  private preferredVoiceMode: VoiceMode = 'toggle';
  private profileSwapChain: Promise<unknown> = Promise.resolve();
  private disabledProfile: HudExtras['disabledProfile'];
  private lastExport: HudModel['lastExport'];
  private toastUntil = 0;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private hudQueued = false;
  private permissionsCache: { at: number; value: HudModel['permissions'] } | null = null;
  private modePoll: ReturnType<typeof setInterval> | null = null;
  private scenarioRun: Promise<void> | null = null;
  scenarioError: string | null = null;
  holdLinger = false;
  private onboardingStep = 0;
  readonly appVersion: string;

  constructor(readonly opts: AppOptions) {
    // dist/ has no package.json, so app.getVersion() would return Electron's version.
    let v = app.getVersion();
    try { v = (JSON.parse(readFileSync(path.join(opts.root, 'package.json'), 'utf8')) as { version?: string }).version ?? v; } catch { /* keep */ }
    this.appVersion = v;
  }

  // ── lifecycle ───────────────────────────────────────────
  start(): void {
    try {
      this.loaded = loadConfig({ root: this.opts.root });
      if (!this.loaded.env.OPENAI_API_KEY?.trim() || (!this.opts.testMode && this.loaded.profile.voice !== 'openai-realtime')) {
        const message = 'Run ./start.sh --reconfigure to set up OpenAI Realtime and an API key from https://platform.openai.com/api-keys.';
        dialog.showErrorBox('LeClicky setup required', message);
        app.exit(1);
        return;
      }
      this.preferredVoiceMode = this.loaded.config.voice?.mode ?? 'toggle';
      if (this.loaded.fallbackReason) {
        console.warn(`[openclicky] ${this.loaded.fallbackReason}; using "${this.loaded.profileName}"`);
        this.disabledProfile = { name: this.loaded.requestedProfile, reason: this.loaded.fallbackReason };
      }
    } catch (e) {
      this.configError = (e as Error).message;
      console.error(`[openclicky] config: ${this.configError}`);
    }

    this.windows = new WindowManager(
      { rendererDir: this.opts.rendererDir, preload: this.opts.preload },
      {
        onHudAction: (a) => void this.onHudAction(a),
        onHudReady: () => this.pushHud(),
        onOverlayReady: (id) => {
          const phase = this.orchestrator?.phase ?? 'idle';
          const d = this.windows.overlays.get(id)?.display;
          if (!d || phase === 'idle' || phase === 'error') return;
          const origin = { x: d.bounds.x, y: d.bounds.y };
          this.windows.sendOverlay(id, { type: 'linger-pause', displayOrigin: origin });
          if (phase === 'listening') this.windows.sendOverlay(id, { type: 'dim', displayOrigin: origin });
        },
        onMarkState: (d, id, s) => this.dispatcher.markState(d, id, s),
        onOverlayGeometry: (_d, marks) => this.dispatcher.setRenderedGeometry(marks as Array<{ id: string; bbox: GlobalRect }>),
        onOverlaysReset: (ids) => { for (const id of ids) this.dispatcher.forgetDisplay(id); },
        onTypeInstead: (text) => void this.orchestrator?.sendText(text),
        onOnboardingAction: (m) => void this.onOnboardingAction(m),
        onOnboardingDemoTarget: (r) => this.drawOnboardingDemo(r),
      },
      this.opts.devtools,
    );
    this.dispatcher = new OverlayDispatcher({
      displays: () => this.windows.displays(),
      send: (id, msg) => {
        if (this.holdLinger && msg.type === 'linger-start') return;
        this.windows.sendOverlay(id, msg);
      },
      onChange: () => this.pushHud(),
    });
    this.windows.liveMarkBoxes = () => this.dispatcher.liveMarkBoxes();
    this.windows.start();

    if (!this.loaded) {
      this.pushHud();
      return;
    }
    const home = this.loaded.home;
    const cfg = this.loaded.config;
    this.record = new SessionRecord(this.sessionId, { startedAtMs: Date.now(), profile: this.loaded.profileName });
    this.logger = createTrajectoryLogger({ enabled: cfg.logger.enabled, redact: cfg.logger.redact, home, sessionId: this.sessionId });
    this.bridge = createMasterBoardBridge({ enabled: cfg.masterBoard.syncEnabled, baseUrl: cfg.masterBoard.baseUrl, home });
    const native = createNativeHostBridge({});
    this.router = createContextRouter({
      home,
      testMode: this.opts.testMode,
      native,
      getOverlayController: () => this.windows,
      onDiagnostic: (msg) => console.log(`[openclicky/context] ${msg}`),
    });

    const set = this.initialProviders();
    this.orchestrator = new Orchestrator({
      providers: set,
      context: this.router,
      dispatcher: this.dispatcher,
      record: this.record,
      logger: this.logger,
      sessionId: this.sessionId,
      onView: () => this.pushHud(),
      keyframe: (snap, ids) => this.keyframe(snap, ids),
    });
    this.record.setProfile(set.profile, this.profileProviders(set.profile));
    this.orchestrator.log('session_start', {
      appVersion: this.appVersion,
      profile: set.profile,
      providers: this.profileProviders(set.profile),
      voiceMode: this.effectiveVoiceMode(set),
      platform: process.platform,
      displays: this.windows.displays() as unknown as Record<string, unknown>[],
      testMode: this.opts.testMode,
    });
    void this.connectVoice(set);

    this.hotkeys = new HotkeyManager((a) => void this.onHotkey(a));
    this.hotkeys.registerAll();

    this.modePoll = setInterval(() => void this.pollContextMode(), 2000);
    if (!this.opts.testMode && !existsSync(path.join(home, ONBOARDING_FILE))) this.openOnboarding();
    this.pushHud();
  }

  async shutdown(): Promise<void> {
    if (this.modePoll) clearInterval(this.modePoll);
    this.hotkeys?.dispose();
    try {
      this.orchestrator?.log('session_end', { reason: 'quit' });
      await this.logger?.flush();
    } catch { /* quitting */ }
    try { await this.orchestrator?.providers.voice.disconnect(); } catch { /* quitting */ }
    this.orchestrator?.dispose();
    try { await this.router?.dispose(); } catch { /* quitting */ }
    this.dispatcher?.dispose();
  }

  // ── providers and profiles ──────────────────────────────
  private effectiveVoiceMode(set?: { voice: { capabilities: { vad: 'server' | 'local' | 'none' } } }): VoiceMode {
    const voice = set?.voice ?? this.orchestrator?.providers.voice;
    if (this.preferredVoiceMode === 'hands-free' && voice && voice.capabilities.vad !== 'none') {
      return 'hands-free';
    }
    return 'toggle';
  }

  private prepareVlmImage(png: Buffer, sizePx: { width: number; height: number }): { data: Buffer; mediaType: 'image/png' | 'image/jpeg'; sizePx: { width: number; height: number } } {
    const MAX_EDGE = 1366;
    const maxDim = Math.max(sizePx.width, sizePx.height);
    if (maxDim <= MAX_EDGE) return { data: png, mediaType: 'image/png', sizePx };
    try {
      const scale = MAX_EDGE / maxDim;
      const targetW = Math.max(1, Math.round(sizePx.width * scale));
      const targetH = Math.max(1, Math.round(sizePx.height * scale));
      const resized = nativeImage.createFromBuffer(png).resize({ width: targetW, height: targetH, quality: 'good' });
      const actual = resized.getSize();
      if (actual.width > 0 && actual.height > 0) {
        return { data: resized.toJPEG(85), mediaType: 'image/jpeg', sizePx: actual };
      }
    } catch { /* fall back to original PNG */ }
    return { data: png, mediaType: 'image/png', sizePx };
  }

  private providerDeps(): ProviderDeps {
    return {
      config: this.loaded!,
      audioBridge: this.windows.audioBridge,
      scenarioDir: path.join(this.opts.root, 'tests/fixtures/scenarios'),
      voiceMode: this.preferredVoiceMode,
      prepareVlmImage: (png, sizePx) => this.prepareVlmImage(png, sizePx),
    };
  }

  private profileProviders(name: string): { voice: string; grounder: string; planner: string } {
    const p = this.loaded?.config.profiles[name];
    return { voice: p?.voice ?? 'none', grounder: p?.grounder ?? 'none', planner: p?.planner ?? 'none' };
  }

  private initialProviders(): ProviderSet {
    const wanted = this.loaded!.profileName;
    try {
      const set = createProviders(wanted, this.providerDeps());
      this.profileName = wanted;
      return set;
    } catch (e) {
      const reason = e instanceof ProfileUnavailableError ? e.reason : (e as Error).message;
      console.warn(`[openclicky] profile "${wanted}" unavailable: ${reason}; falling back to ${FALLBACK_PROFILE}`);
      this.disabledProfile = { name: wanted, reason };
      this.profileName = FALLBACK_PROFILE;
      return createProviders(FALLBACK_PROFILE, this.providerDeps());
    }
  }

  private async connectVoice(set: ProviderSet): Promise<void> {
    const name = this.loaded!.config.profiles[set.profile]?.voice ?? 'mock';
    const block = this.loaded!.config.providers[name];
    const mode = this.effectiveVoiceMode(set);
    try {
      await set.voice.connect({
        model: block?.model ?? name,
        voice: typeof block?.voice === 'string' ? block.voice : undefined,
        instructions: TUTOR_INSTRUCTIONS,
        mode,
        tools: TOOL_SPECS,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[openclicky] voice connect failed: ${message}`);
      this.orchestrator?.reportError('voice_connect', message);
    }
  }

  profiles(): Array<{ name: string; available: boolean; reason?: string }> {
    if (!this.loaded) return [];
    try {
      return listProfiles(this.providerDeps()).filter(p =>
        this.opts.testMode || this.loaded?.config.profiles[p.name]?.voice === 'openai-realtime');
    } catch { return []; }
  }

  private enqueueSwap<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.profileSwapChain.then(fn, fn);
    this.profileSwapChain = run.catch(() => undefined);
    return run;
  }

  setProfile(name: string): Promise<{ ok: boolean; profile: string; reason?: string }> {
    return this.enqueueSwap(() => this.applyProfile(name));
  }

  private async applyProfile(name: string): Promise<{ ok: boolean; profile: string; reason?: string }> {
    if (!this.loaded || !this.orchestrator) return { ok: false, profile: this.profileName, reason: 'not started' };
    if (!this.opts.testMode && this.loaded.config.profiles[name]?.voice !== 'openai-realtime') {
      return { ok: false, profile: this.profileName, reason: 'Choose a profile with OpenAI Realtime voice.' };
    }
    let set: ProviderSet;
    try {
      set = createProviders(name, this.providerDeps());
    } catch (e) {
      const reason = e instanceof ProfileUnavailableError ? e.reason : (e as Error).message;
      this.disabledProfile = { name, reason };
      this.toast(`${name} unavailable — ${reason}`);
      this.pushHud();
      return { ok: false, profile: this.profileName, reason };
    }
    const old = this.orchestrator.providers;
    try { await old.voice.disconnect(); } catch { /* old provider */ }
    this.orchestrator.setProviders(set);
    this.profileName = name;
    this.disabledProfile = undefined;
    this.record.setProfile(name, this.profileProviders(name));
    await this.connectVoice(set);
    this.toast(`Profile: ${name}`);
    this.pushHud();
    return { ok: true, profile: name };
  }

  setVoiceMode(mode: VoiceMode): Promise<{ ok: boolean; mode: VoiceMode; reason?: string }> {
    return this.enqueueSwap(() => this.applyVoiceMode(mode));
  }

  private async applyVoiceMode(mode: VoiceMode): Promise<{ ok: boolean; mode: VoiceMode; reason?: string }> {
    if (!this.loaded || !this.orchestrator) return { ok: false, mode: this.effectiveVoiceMode(), reason: 'not started' };
    const current = this.orchestrator.providers;
    if (mode === 'hands-free' && current.voice.capabilities.vad === 'none') {
      const reason = `voice provider "${current.voice.id}" does not support hands-free mode (vad is "none")`;
      this.toast(`Hands-free unavailable — ${reason}`);
      this.pushHud();
      return { ok: false, mode: this.effectiveVoiceMode(), reason };
    }
    this.preferredVoiceMode = mode;
    const set = this.orchestrator.providers as ProviderSet;
    try { await set.voice.disconnect(); } catch { /* reconnecting */ }
    await this.connectVoice(set);
    this.toast(`Voice: ${mode}`);
    this.pushHud();
    return { ok: true, mode: this.effectiveVoiceMode(set) };
  }

  async nextProfile(): Promise<void> {
    const list = this.profiles();
    if (!list.length) return;
    const i = list.findIndex((p) => p.name === this.profileName);
    for (let k = 1; k <= list.length; k++) {
      const p = list[(i + k) % list.length]!;
      if (p.available) {
        if (p.name !== this.profileName) await this.setProfile(p.name);
        return;
      }
    }
  }

  setLoggerEnabled(on: boolean): void {
    if (!this.loaded || !this.orchestrator) return;
    void this.logger?.flush();
    this.logger = createTrajectoryLogger({ enabled: on, redact: this.loaded.config.logger.redact, home: this.loaded.home, sessionId: this.sessionId });
    this.orchestrator.setLogger(this.logger);
    this.pushHud();
  }

  // ── actions ─────────────────────────────────────────────
  private async onHotkey(a: HotkeyAction): Promise<void> {
    switch (a) {
      case 'talk': return this.orchestrator?.talk();
      case 'stop': return this.orchestrator?.stop();
      case 'clear': this.orchestrator?.clearMarks(); return;
      case 'toggle-visibility': this.windows.setHidden(!this.windows.isHidden); this.pushHud(); return;
      case 'export': await this.exportSession().catch((e) => this.toast(`Export failed — ${(e as Error).message}`)); return;
      case 'next-profile': return this.nextProfile();
    }
  }

  async onHudAction(a: HudAction): Promise<void> {
    switch (a.type) {
      case 'talk': return this.orchestrator?.talk();
      case 'stop': return this.orchestrator?.stop();
      case 'clear': this.orchestrator?.clearMarks(); return;
      case 'next-provider': return this.nextProfile();
      case 'set-profile': await this.setProfile(a.name); return;
      case 'set-voice-mode': await this.setVoiceMode(a.mode); return;
      case 'export': await this.exportSession().catch((e) => this.toast(`Export failed — ${(e as Error).message}`)); return;
      case 'type-instead': this.windows.openTypeInstead(); return;
      case 'open-guided-chrome': await this.openGuidedChrome(a.url ?? 'about:blank').catch((e) => this.toast(`Chrome — ${(e as Error).message}`)); return;
      case 'set-context-mode': this.router?.forceMode(a.mode); void this.pollContextMode(); return;
      case 'toggle-logger': this.setLoggerEnabled(!this.logger?.enabled); return;
      case 'reveal-export': shell.showItemInFolder(a.path); return;
      case 'toggle-visibility': this.windows.setHidden(!this.windows.isHidden); this.pushHud(); return;
    }
  }

  async exportSession(): Promise<ExportResult> {
    if (!this.loaded || !this.orchestrator) throw new Error('app not started');
    await this.orchestrator.settleKeyframes();
    const exporter = createExporter(this.record, { home: this.loaded.home, appVersion: this.appVersion, redact: this.loaded.config.logger.redact });
    const res = await exporter.exportSession(this.sessionId);
    this.lastExport = { path: res.bundleDir, atMs: Date.now() };
    const n = this.record.counts().captures;
    this.toast(`Session exported — ${n} capture${n === 1 ? '' : 's'}`, res.bundleDir);
    void this.bridge?.sync(res).catch(() => undefined); // V1: disabled, nothing leaves the Mac
    this.pushHud();
    return res;
  }

  async openGuidedChrome(url: string): Promise<{ open: boolean; url: string }> {
    if (!this.router) throw new Error('context router not ready');
    await this.router.guidedChrome().open(url);
    await this.pollContextMode();
    return { open: this.router.guidedChrome().isOpen(), url };
  }

  async openTestSurface(fixturePath: string): Promise<{ bounds: GlobalRect }> {
    const abs = path.isAbsolute(fixturePath) ? fixturePath : path.join(this.opts.root, fixturePath);
    const surface = await this.windows.openTestSurface(abs);
    this.router?.setTestSurface({ capture: surface.capture });
    this.orchestrator?.setContextInfo('screen', path.basename(abs));
    return { bounds: surface.bounds };
  }

  runScenario(name: string): { started: boolean; name: string } {
    const voice = this.orchestrator?.providers.voice as unknown as { run?: (s: string) => Promise<void> } | undefined;
    if (!voice || typeof voice.run !== 'function') throw new Error(`runScenario needs a mock voice provider (profile "${this.profileName}")`);
    this.scenarioError = null;
    const run = voice.run(name).catch((e) => { this.scenarioError = (e as Error).message; });
    this.scenarioRun = run;
    void run.finally(() => { if (this.scenarioRun === run) this.scenarioRun = null; });
    return { started: true, name };
  }

  get scenarioRunning(): boolean { return this.scenarioRun !== null; }

  // ── keyframes (D15: frame + marks composited) ──────────
  private async keyframe(snapshot: ContextSnapshot, ids: string[]): Promise<void> {
    if (!snapshot.imagePng) return;
    await this.dispatcher.waitDrawn(ids, 2500);
    await new Promise((r) => setTimeout(r, 50)); // one more paint
    const rect = snapshot.frame.captureRectGlobalPt;
    const layers: Array<{ png: Buffer; rectGlobalPt: GlobalRect }> = [];
    for (const d of this.windows.displays()) {
      if (!rectsIntersect(d.bounds, rect)) continue;
      const cap = await this.windows.captureOverlay(d.id).catch(() => null);
      if (cap) layers.push(cap);
    }
    const png = layers.length ? compositeLayers(snapshot.imagePng, rect, layers) : snapshot.imagePng;
    this.record.addCapture(snapshot.frameId, png);
  }

  // ── context mode (HUD) ─────────────────────────────────
  private async pollContextMode(): Promise<void> {
    if (!this.router || !this.orchestrator) return;
    try {
      const mode = await this.router.mode();
      const view = this.orchestrator.view();
      const chromeOpen = this.router.guidedChrome().isOpen();
      const detail = mode === 'dom' ? view.contextDetail : this.windows.testSurface ? path.basename(this.windows.testSurface.fixture) : undefined;
      if (mode === 'dom' || chromeOpen || this.windows.testSurface || view.contextMode !== 'none') this.orchestrator.setContextInfo(mode, detail ?? view.contextDetail);
      else this.orchestrator.setContextInfo('screen', undefined);
    } catch { /* CDP hiccup: keep the last mode */ }
  }

  // ── HUD ────────────────────────────────────────────────
  private permissions(): HudModel['permissions'] {
    const now = Date.now();
    if (this.permissionsCache && now - this.permissionsCache.at < 5000) return this.permissionsCache.value;
    let value: HudModel['permissions'];
    if (process.platform !== 'darwin') value = { screen: 'unavailable', accessibility: 'unavailable', microphone: 'unavailable' };
    else {
      value = {
        screen: mapMediaStatus(systemPreferences.getMediaAccessStatus('screen')),
        microphone: mapMediaStatus(systemPreferences.getMediaAccessStatus('microphone')),
        accessibility: systemPreferences.isTrustedAccessibilityClient(false) ? 'granted' : 'denied',
      };
    }
    this.permissionsCache = { at: now, value };
    return value;
  }

  hudModel(): HudModel {
    const v = this.orchestrator?.view();
    const p = this.loaded?.config.profiles[this.profileName];
    const hotkeyFailed = this.hotkeys?.failed ?? [];
    const error = this.configError
      ? { code: 'config', message: this.configError }
      : v?.error ?? (hotkeyFailed.length ? { code: 'hotkeys', message: `Shortcuts unavailable: ${hotkeyFailed.join(', ')}` } : undefined);
    return {
      phase: this.configError ? 'error' : v?.phase ?? 'idle',
      voiceMode: this.effectiveVoiceMode(),
      contextMode: v?.contextMode ?? 'none',
      egress: p?.egress ?? 'mock',
      profile: this.loaded ? this.profileName : 'none',
      providers: this.profileProviders(this.profileName),
      hotkey: 'toggle',
      loggerOn: this.logger?.enabled ?? false,
      marksVisible: this.dispatcher?.liveCount() ?? 0,
      permissions: this.permissions(),
      ...(this.lastExport ? { lastExport: this.lastExport } : {}),
      ...(error ? { error } : {}),
      ...(v?.transcriptTail ? { transcriptTail: v.transcriptTail } : {}),
    };
  }

  hudExtras(): HudExtras {
    const v = this.orchestrator?.view();
    return {
      originUnverified: v?.originUnverified ?? false,
      contextDetail: v?.contextDetail,
      thinkingSlow: v?.thinkingSlow ?? false,
      profiles: this.profiles(),
      disabledProfile: this.disabledProfile,
      hotkeyFailures: this.hotkeys?.failed ?? [],
      hidden: this.windows?.isHidden ?? false,
    };
  }

  pushHud(): void {
    if (this.hudQueued) return;
    this.hudQueued = true;
    setImmediate(() => {
      this.hudQueued = false;
      if (!this.windows) return;
      this.windows.setHud(this.hudModel(), this.hudExtras(), Date.now() < this.toastUntil);
    });
  }

  toast(text: string, revealPath?: string): void {
    this.toastUntil = Date.now() + TOAST_MS;
    this.windows.toast(text, revealPath);
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.pushHud(), TOAST_MS + 20);
    this.pushHud();
  }

  // ── onboarding (F.4) ───────────────────────────────────
  openOnboarding(): void {
    this.onboardingStep = 0;
    this.windows.openOnboarding().webContents.once('did-finish-load', () => this.sendOnboardingState());
  }

  private sendOnboardingState(): void {
    this.permissionsCache = null;
    this.windows.sendOnboarding({ step: this.onboardingStep, permissions: this.permissions() });
  }

  private async onOnboardingAction(m: { action: string; permission?: string }): Promise<void> {
    const pane: Record<string, string> = {
      screen: 'Privacy_ScreenCapture',
      accessibility: 'Privacy_Accessibility',
      microphone: 'Privacy_Microphone',
    };
    switch (m.action) {
      case 'next': this.onboardingStep++; break;
      case 'back': this.onboardingStep = Math.max(0, this.onboardingStep - 1); break;
      case 'request':
        if (m.permission === 'microphone') await systemPreferences.askForMediaAccess('microphone').catch(() => false);
        if (m.permission === 'accessibility') systemPreferences.isTrustedAccessibilityClient(true);
        break;
      case 'open-settings':
        if (m.permission && pane[m.permission]) await shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane[m.permission]}`);
        break;
      case 'refresh': break;
      case 'skip':
      case 'done':
        this.markOnboardingDone(m.action);
        this.windows.onboarding?.close();
        return;
    }
    this.sendOnboardingState();
  }

  private markOnboardingDone(how: string): void {
    if (!this.loaded) return;
    try {
      mkdirSync(this.loaded.home, { recursive: true });
      writeFileSync(path.join(this.loaded.home, ONBOARDING_FILE), JSON.stringify({ done: true, how, atMs: Date.now(), version: this.appVersion }, null, 2));
    } catch (err) {
      console.warn('[openclicky] cannot write onboarding state', err);
    }
  }

  /** F.4 mock demo: the app circles the demo page's button on its own. */
  private drawOnboardingDemo(rect: GlobalRect): void {
    const epoch = this.orchestrator?.turnEpoch ?? 0;
    const cmd: OverlayCommand = {
      kind: 'circle', id: newCommandId(), turnEpoch: epoch, frameId: 'onboarding', ink: 'tutor', precision: 'precise',
      rect, label: 'Like this', createdAtMs: Date.now(),
    };
    this.dispatcher.draw([cmd]);
  }

  /** Test hook: draw raw commands (overlay visual checks). */
  drawRaw(commands: OverlayCommand[]): string[] {
    return this.dispatcher.draw(commands);
  }
}
