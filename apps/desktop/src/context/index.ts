// Public surface of the context layer (docs/build/SEAMS.md § Worker C exports).
export { CdpClient, DEFAULT_CDP_TIMEOUT_MS } from './cdp-client';
export type { CdpConnectOptions } from './cdp-client';
export { createContextRouter } from './router';
export type { ContextRouter, ContextRouterDeps } from './router';
export type { OverlayCaptureControl, TestSurfaceWindow } from './capture-sources';
export { captureWithOverlayHidden, DesktopCapturerSource, NativeHelperSource, TestSurfaceSource } from './capture-sources';
export { createNativeHostBridge, resolveHelperPath, unavailableBridge } from './native-bridge';
export type { DisposableNativeHostBridge } from './native-bridge';
export { createGuidedChrome, GuidedChromeImpl, MAC_CHROME_PATH, resolveChromePath } from './guided-chrome';
export type { GuidedChrome, GuidedChromeLaunchOptions, GuidedChromeOptions } from './guided-chrome';
export { DomContextProvider } from './dom-provider';
export { ScreenContextProvider } from './screen-provider';
export { DomGrounder, classifyRecheck, rankDomMatches, foldText, normalizeText, diceSimilarity } from './dom-grounder';
export type { DomMatch, MatchTier, RecheckStatus } from './dom-grounder';
export { buildViewportMapping, buildDomFrame, buildDomNodes, geometrySignature, pngSize } from './dom-mapping';
export { INK_COLOURS, INK_DELTA_E, countInkPixels, inkPixelsInFrame, markBoxesToImagePx } from './pixel-check';
export {
  ContextError,
  CdpClosedError,
  CdpProtocolError,
  CdpTimeoutError,
  DomUnavailableError,
  GuidedChromeError,
  ScreenUnavailableError,
  StaleFrameError,
} from './errors';
