// Screen-only image sources (SPEC §G.2, D5).
//  native-helper    ScreenCaptureKit with our windows excluded (no hiding needed).
//  desktop-capturer Electron desktopCapturer; overlay opacity 0 → ack → capture → restore → pixel check.
//  test-surface     tier A window captured with capturePage(); same hide + pixel check.
import type { CaptureSource, CoordinateFrame, DisplayInfo, GlobalRect, NativeHostBridge } from '../shared/contracts';
import { displayForRect } from '../shared/coords';
import { newFrameId } from '../shared/ids';
import { pngSize } from './dom-mapping';
import type { ElectronMain } from './electron-loader';
import { ScreenUnavailableError, StaleFrameError } from './errors';
import { inkPixelsInFrame } from './pixel-check';

export interface OverlayCaptureControl {
  setOpacityAndWait(value: 0 | 1): Promise<void>;
  liveMarkBoxes(): GlobalRect[];
}

export interface TestSurfaceWindow {
  capture(): Promise<{ png: Buffer; boundsGlobalPt: GlobalRect }>;
}

type Shot = { png: Buffer; frame: CoordinateFrame };

/**
 * D5 sequence: hide the overlay (wait for the renderer ack), capture, restore, then check the pixels
 * inside every live mark. One retry; then StaleFrameError (grounding returns `stale`).
 */
export async function captureWithOverlayHidden(
  sourceId: CaptureSource['id'],
  control: OverlayCaptureControl,
  grab: () => Promise<Shot>,
  maxAttempts = 2,
): Promise<Shot> {
  let lastCount = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const marks = control.liveMarkBoxes();
    await control.setOpacityAndWait(0);
    let shot: Shot;
    try {
      shot = await grab();
    } finally {
      await control.setOpacityAndWait(1);
    }
    lastCount = inkPixelsInFrame(shot.png, shot.frame, marks);
    if (lastCount === 0) return shot;
  }
  throw new StaleFrameError(sourceId, lastCount);
}

export class NativeHelperSource implements CaptureSource {
  readonly id = 'native-helper' as const;
  constructor(private readonly bridge: NativeHostBridge, private readonly defaultDisplay: () => string) {}

  async capture(displayId?: string): Promise<Shot> {
    const r = await this.bridge.captureDisplay(displayId ?? this.defaultDisplay(), true);
    if (r.status !== 'ok') throw new ScreenUnavailableError(`native helper capture unavailable: ${r.reason}`);
    return r.value;
  }
}

export class DesktopCapturerSource implements CaptureSource {
  readonly id = 'desktop-capturer' as const;
  constructor(
    private readonly electron: ElectronMain,
    private readonly displays: () => DisplayInfo[],
    private readonly defaultDisplay: () => string,
    private readonly overlay: () => OverlayCaptureControl,
  ) {}

  permission(): string {
    try { return this.electron.systemPreferences.getMediaAccessStatus('screen'); } catch { return 'unknown'; }
  }

  async capture(displayId?: string): Promise<Shot> {
    const status = this.permission();
    if (status !== 'granted') {
      // Without Screen Recording, desktopCapturer returns the wallpaper only: never ground on it.
      throw new ScreenUnavailableError(`Screen Recording permission is ${status}`, 'screen');
    }
    const id = displayId ?? this.defaultDisplay();
    const display = this.displays().find((d) => d.id === id);
    if (!display) throw new ScreenUnavailableError(`display ${id} not found`);
    return captureWithOverlayHidden(this.id, this.overlay(), async () => {
      const sources = await this.electron.desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: {
          width: Math.round(display.bounds.width * display.scaleFactor),
          height: Math.round(display.bounds.height * display.scaleFactor),
        },
      });
      const src = sources.find((s) => s.display_id === id) ?? (sources.length === 1 ? sources[0] : undefined);
      if (!src) throw new ScreenUnavailableError(`desktopCapturer has no source for display ${id}`);
      const png = src.thumbnail.toPNG();
      return {
        png,
        frame: {
          frameId: newFrameId(),
          displayId: id,
          captureRectGlobalPt: { ...display.bounds },
          imageSizePx: pngSize(png),
          scaleFactor: display.scaleFactor,
        },
      };
    });
  }
}

export class TestSurfaceSource implements CaptureSource {
  readonly id = 'test-surface' as const;
  constructor(
    private readonly surface: () => TestSurfaceWindow | null,
    private readonly displays: () => DisplayInfo[],
    private readonly overlay: () => OverlayCaptureControl,
  ) {}

  hasSurface(): boolean {
    return this.surface() !== null;
  }

  async capture(_displayId?: string): Promise<Shot> {
    const win = this.surface();
    if (!win) throw new ScreenUnavailableError('no test surface window is set');
    return captureWithOverlayHidden(this.id, this.overlay(), async () => {
      const { png, boundsGlobalPt } = await win.capture();
      const size = pngSize(png);
      const displays = this.displays();
      const display = displays.length ? displayForRect(boundsGlobalPt, displays) : undefined;
      return {
        png,
        frame: {
          frameId: newFrameId(),
          displayId: display?.id ?? 'test-surface',
          captureRectGlobalPt: { ...boundsGlobalPt },
          imageSizePx: size,
          scaleFactor: display?.scaleFactor ?? (boundsGlobalPt.width > 0 ? size.width / boundsGlobalPt.width : 1),
        },
      };
    });
  }
}
