// ContextRouter (docs/build/SEAMS.md): DOM mode when the guided Chrome page has focus, else screen mode.
import type { ContextMode, ContextSnapshot, DisplayInfo, GroundedTarget, NativeHostBridge, VisionGrounder } from '../shared/contracts';
import type { OverlayCaptureControl, TestSurfaceWindow } from './capture-sources';
import { DomGrounder } from './dom-grounder';
import { DomContextProvider } from './dom-provider';
import { electronDisplays, loadElectron, type ElectronMain } from './electron-loader';
import { createGuidedChrome, type GuidedChrome } from './guided-chrome';
import { ScreenContextProvider } from './screen-provider';

export interface ContextRouterDeps {
  home: string;
  testMode: boolean;
  native?: NativeHostBridge;
  getOverlayController(): OverlayCaptureControl;
  /** Optional overrides (tests, plain Node). Defaults: Electron screen API, Electron module, system Chrome. */
  displays?: () => DisplayInfo[];
  electron?: ElectronMain | null;
  chromePath?: string;
  chromeArgs?: string[];
  onDiagnostic?: (msg: string) => void;
}

export interface ContextRouter {
  mode(): Promise<ContextMode>;
  forceMode(m: ContextMode | 'auto'): void;
  capture(): Promise<ContextSnapshot>;
  domGrounder(): VisionGrounder | null;
  recheck(target: GroundedTarget, snapshot: ContextSnapshot): Promise<{ status: 'same' | 'translated' | 'moved' | 'gone'; target?: GroundedTarget }>;
  guidedChrome(): GuidedChrome;
  setTestSurface(win: TestSurfaceWindow | null): void;
  dispose(): Promise<void>;
}

class ContextRouterImpl implements ContextRouter {
  private forced: ContextMode | 'auto' = 'auto';
  private readonly chrome: GuidedChrome;
  private readonly dom: DomContextProvider;
  private readonly screen: ScreenContextProvider;
  private readonly grounder = new DomGrounder();

  constructor(deps: ContextRouterDeps) {
    const displays = deps.displays ?? electronDisplays;
    const electron = deps.electron !== undefined ? deps.electron : loadElectron();
    this.chrome = createGuidedChrome({ home: deps.home, chromePath: deps.chromePath, extraArgs: deps.chromeArgs });
    this.dom = new DomContextProvider({ chrome: this.chrome, native: deps.native, displays, onDiagnostic: deps.onDiagnostic });
    this.screen = new ScreenContextProvider({
      testMode: deps.testMode,
      native: deps.native,
      electron,
      displays,
      overlay: () => deps.getOverlayController(),
    });
  }

  async mode(): Promise<ContextMode> {
    if (this.forced !== 'auto') return this.forced;
    return (await this.dom.hasFocus()) ? 'dom' : 'screen';
  }

  forceMode(m: ContextMode | 'auto'): void {
    this.forced = m;
  }

  async capture(): Promise<ContextSnapshot> {
    return (await this.mode()) === 'dom' ? this.dom.capture() : this.screen.capture();
  }

  domGrounder(): VisionGrounder | null {
    return this.chrome.isOpen() ? this.grounder : null;
  }

  async recheck(target: GroundedTarget, snapshot: ContextSnapshot) {
    if (snapshot.mode !== 'dom' || !target.nodeRef) return { status: 'same' as const, target };
    return this.dom.recheck(target, snapshot);
  }

  guidedChrome(): GuidedChrome {
    return this.chrome;
  }

  setTestSurface(win: TestSurfaceWindow | null): void {
    this.screen.setTestSurface(win);
  }

  /** DOM provider (diagnostics: transform validity). */
  domProvider(): DomContextProvider {
    return this.dom;
  }

  screenProvider(): ScreenContextProvider {
    return this.screen;
  }

  async dispose(): Promise<void> {
    this.dom.dispose();
    if (this.chrome.isOpen() || this.chrome.pid()) await this.chrome.close();
  }
}

export function createContextRouter(deps: ContextRouterDeps): ContextRouter {
  return new ContextRouterImpl(deps);
}
