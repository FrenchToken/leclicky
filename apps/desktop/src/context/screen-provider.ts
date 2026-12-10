// ScreenContextProvider (SPEC §G.2, D5): picks a CaptureSource and builds a screen-mode snapshot.
// Priority: test surface in test mode → native helper (if screen permission) → desktopCapturer (if granted)
// → test surface outside test mode → ScreenUnavailableError (permission fallback, never a wallpaper frame).
import type { CaptureSource, ContextProvider, ContextSnapshot, DisplayInfo, NativeHostBridge } from '../shared/contracts';
import { displayForPoint } from '../shared/coords';
import { newSnapshotId, sha256 } from '../shared/ids';
import { DesktopCapturerSource, NativeHelperSource, TestSurfaceSource, type OverlayCaptureControl, type TestSurfaceWindow } from './capture-sources';
import { electronCursorPoint, type ElectronMain } from './electron-loader';
import { ScreenUnavailableError } from './errors';

export interface ScreenContextProviderOptions {
  testMode: boolean;
  native?: NativeHostBridge;
  electron?: ElectronMain | null;
  displays: () => DisplayInfo[];
  overlay: () => OverlayCaptureControl;
  /** Display to capture when none is given: the one under the cursor, else the primary. */
  targetDisplay?: () => string | undefined;
  now?: () => number;
}

export class ScreenContextProvider implements ContextProvider {
  readonly id = 'screen';
  readonly mode = 'screen' as const;
  private surface: TestSurfaceWindow | null = null;
  private readonly testSurface: TestSurfaceSource;
  private readonly helper?: NativeHelperSource;
  private readonly desktop?: DesktopCapturerSource;
  /** Id of the source used by the last capture (HUD, logger). */
  lastSourceId: CaptureSource['id'] | null = null;

  constructor(private readonly opts: ScreenContextProviderOptions) {
    this.testSurface = new TestSurfaceSource(() => this.surface, opts.displays, opts.overlay);
    if (opts.native) this.helper = new NativeHelperSource(opts.native, () => this.defaultDisplayId());
    if (opts.electron) this.desktop = new DesktopCapturerSource(opts.electron, opts.displays, () => this.defaultDisplayId(), opts.overlay);
  }

  setTestSurface(win: TestSurfaceWindow | null): void {
    this.surface = win;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.pickSource().catch(() => null)) !== null;
  }

  async capture(_opts: { includeImage?: boolean } = {}): Promise<ContextSnapshot> {
    const source = await this.pickSource();
    let shot;
    try {
      shot = await source.capture();
    } catch (e) {
      // Helper refused at capture time (permission revoked, timeout): fall back once to the Electron path.
      if (source.id === 'native-helper' && e instanceof ScreenUnavailableError) {
        const fallback = await this.pickSource({ skipHelper: true });
        shot = await fallback.capture();
        this.lastSourceId = fallback.id;
      } else throw e;
    }
    this.lastSourceId ??= source.id;
    const now = (this.opts.now ?? Date.now)();
    const snapshot: ContextSnapshot = {
      snapshotId: newSnapshotId(),
      frameId: shot.frame.frameId,
      capturedAtMs: now,
      mode: 'screen',
      frame: shot.frame,
      imagePng: shot.png,
      imageSha256: sha256(shot.png),
      overlayMarksVisible: 0,
    };
    if (this.lastSourceId === 'test-surface') snapshot.app = { name: 'OpenClicky test surface' };
    else await this.addNativeContext(snapshot);
    return snapshot;
  }

  /** Throws ScreenUnavailableError with the reason the user must act on. */
  async pickSource(opts: { skipHelper?: boolean } = {}): Promise<CaptureSource> {
    this.lastSourceId = null;
    if (this.opts.testMode && this.surface) return this.choose(this.testSurface);
    const native = this.opts.native;
    if (!opts.skipHelper && this.helper && native?.available()) {
      const p = await native.permissions();
      if (p.status === 'ok' && p.value.screen === 'granted') return this.choose(this.helper);
    }
    if (this.desktop && this.desktop.permission() === 'granted') return this.choose(this.desktop);
    if (this.surface) return this.choose(this.testSurface);
    if (this.desktop) throw new ScreenUnavailableError(`Screen Recording permission is ${this.desktop.permission()}`, 'screen');
    throw new ScreenUnavailableError('no screen capture source (not in Electron, no helper, no test surface)');
  }

  private choose(s: CaptureSource): CaptureSource {
    this.lastSourceId = s.id;
    return s;
  }

  private defaultDisplayId(): string {
    const explicit = this.opts.targetDisplay?.();
    if (explicit) return explicit;
    const displays = this.opts.displays();
    const cursor = electronCursorPoint();
    const d = (cursor && displayForPoint(cursor, displays)) || displays.find((x) => x.primary) || displays[0];
    return d?.id ?? '0';
  }

  private async addNativeContext(snapshot: ContextSnapshot): Promise<void> {
    const native = this.opts.native;
    if (!native?.available()) return;
    const [app, ax] = await Promise.all([native.frontmostApp().catch(() => null), native.axSummary().catch(() => null)]);
    if (app?.status === 'ok') snapshot.app = { name: app.value.name, bundleId: app.value.bundleId };
    if (ax?.status === 'ok') snapshot.axSummary = ax.value;
  }
}
