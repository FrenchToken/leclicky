// Drop-in LeClicky Web & iPhone PWA Voice Guide SDK.
// Zero Electron dependencies — ready to mount inside any Next.js / React / vanilla web app.

import type { VoiceMode } from '@leclicky/core/contracts';
import {
  AsyncTaskManager,
  type AsyncTaskKind,
  type AsyncTaskRecord,
  type AsyncTaskSource,
  type AsyncTaskStatus,
} from './async-tasks.js';
import { captureViewportJpeg, type CapturedScreenImage, type ScreenCaptureOptions } from './screen-capture.js';
import {
  captureDomSnapshot,
  clickableFor,
  extractCleanHtml,
  extractNavigationItems,
  findExactTextRange,
  formatCompactSnapshot,
  getTextLineRects,
  isPrivateOrSensitive,
  isNavigationChrome,
  NAVIGATION_CHROME_SELECTOR,
  resolveNavigationElement,
  resolveTargetElement,
  type ExactTextRangeMatch,
  type NavTargetSummary,
} from './dom-snapshot.js';
import {
  runDoSteps,
  waitForDomSettle,
  type DoStep,
  type DoStepsResult,
} from './do-steps.js';
import {
  FOCUS_COLOR_CYCLE,
  WebOverlayEngine,
  type ActiveMarkInfo,
  type FocusColor,
  type FocusItemSpec,
  type FocusStyle,
} from './overlay-engine.js';
import {
  WEB_GUIDE_TOOLS,
  ZERO_FILLER_PROMPT_RULE,
  WebRealtimeGuide,
  buildGuideInstructions,
  buildWebGuideSessionUpdateEvent,
  formatSnapshotForPrompt,
  type GuideConnectionState,
  type GuideLogEntry,
  type GuideMetrics,
  type WebRealtimeGuideOptions,
} from './realtime-guide.js';
import {
  DEFAULT_WAKE_PHRASES,
  WakeWordListener,
  matchWakeWord,
  normalizeWakeTranscript,
  type SpeechRecognitionCtor,
  type SpeechRecognitionLike,
  type SpeechRecognitionResultEventLike,
  type WakeWordMatch,
  type WakeWordOptions,
  type WakeWordState,
  type WakeWordTrigger,
} from './wake-word.js';
import {
  TranscriptCueWatcher,
  VoiceDrawChoreographer,
  computeCueOffset,
  type ChoreographedBeat,
  type ChoreographedDrawAction,
  type ChoreographerPlayOptions,
  type ChoreographerPlayResult,
  type CueOffsetResult,
  type PrefetchedAudioClip,
  type TranscriptCueItem,
  type TranscriptCueWatcherOptions,
  type VoiceDrawChoreographerOptions,
} from './voice-draw-sync.js';
import {
  collectSemanticDomTargets,
  lassoBounds,
  pointInPolygon,
  pointInRect,
  resolveSemanticBoxHits,
  resolveSemanticDomHits,
  type LassoPoint,
  type LassoRect,
  type SemanticLassoResult,
  type SemanticObsTarget,
} from './semantic-lasso.js';
import {
  WebWhiteboard,
  escapeHtml,
  sanitizeWhiteboardSvg,
  type WhiteboardBlock,
  type WhiteboardDiagramSpec,
  type WhiteboardGaugeSpec,
  type WhiteboardScheduleSpec,
  type WhiteboardStepsSpec,
} from './whiteboard.js';

export {
  captureDomSnapshot,
  clickableFor,
  formatCompactSnapshot,
  runDoSteps,
  waitForDomSettle,
  extractCleanHtml,
  getTextLineRects,
  isPrivateOrSensitive,
  extractNavigationItems,
  findExactTextRange,
  isNavigationChrome,
  NAVIGATION_CHROME_SELECTOR,
  resolveNavigationElement,
  resolveTargetElement,
  FOCUS_COLOR_CYCLE,
  WebOverlayEngine,
  WebWhiteboard,
  escapeHtml,
  sanitizeWhiteboardSvg,
  WebRealtimeGuide,
  WEB_GUIDE_TOOLS,
  ZERO_FILLER_PROMPT_RULE,
  buildGuideInstructions,
  buildWebGuideSessionUpdateEvent,
  formatSnapshotForPrompt,
  DEFAULT_WAKE_PHRASES,
  WakeWordListener,
  matchWakeWord,
  normalizeWakeTranscript,
  VoiceDrawChoreographer,
  TranscriptCueWatcher,
  computeCueOffset,
  AsyncTaskManager,
  captureViewportJpeg,
  collectSemanticDomTargets,
  lassoBounds,
  pointInPolygon,
  pointInRect,
  resolveSemanticBoxHits,
  resolveSemanticDomHits,
};
export type {
  LassoPoint,
  LassoRect,
  SemanticLassoResult,
  SemanticObsTarget,
  ExactTextRangeMatch,
  NavTargetSummary,
  DoStep,
  DoStepsResult,
  AsyncTaskKind,
  AsyncTaskRecord,
  AsyncTaskSource,
  AsyncTaskStatus,
  CapturedScreenImage,
  ScreenCaptureOptions,
  ActiveMarkInfo,
  FocusColor,
  FocusItemSpec,
  FocusStyle,
  GuideConnectionState,
  GuideLogEntry,
  GuideMetrics,
  WhiteboardBlock,
  WhiteboardDiagramSpec,
  WhiteboardGaugeSpec,
  WhiteboardScheduleSpec,
  WhiteboardStepsSpec,
  WakeWordMatch,
  WakeWordOptions,
  WakeWordState,
  WakeWordTrigger,
  SpeechRecognitionLike,
  SpeechRecognitionCtor,
  SpeechRecognitionResultEventLike,
  ChoreographedBeat,
  ChoreographedDrawAction,
  CueOffsetResult,
  TranscriptCueItem,
  TranscriptCueWatcherOptions,
  VoiceDrawChoreographerOptions,
  ChoreographerPlayOptions,
  ChoreographerPlayResult,
  PrefetchedAudioClip,
};

export interface MountWakeWordOptions extends WakeWordOptions {
  /** Automatically start wake-word listening on mount. Default: true when `wakeWord` is provided; set false to configure without auto-starting. */
  autoStart?: boolean;
  /** Optional custom wake handler. Return `true` to handle the trigger in the host app and skip default Realtime voice start. */
  handleWake?: (trigger: WakeWordTrigger) => boolean | void;
}

export interface MountWebGuideOptions {
  playbackPolicy?: WebRealtimeGuideOptions['playbackPolicy'];
  multimodal?: WebRealtimeGuideOptions['multimodal'];
  /** Backend endpoint returning { client_secret, model?, voice?, callsUrl? }. Default: '/api/realtime/session'. */
  sessionEndpoint?: string;
  /** Optional extra HTTP headers sent with POST sessionEndpoint (e.g. host CSRF header). */
  sessionHeaders?: Record<string, string>;
  /** Optional custom system-prompt builder overriding the default guide instructions. */
  instructionsBuilder?: WebRealtimeGuideOptions['instructionsBuilder'];
  adapter?: WebRealtimeGuideOptions['adapter'];
  onStateChange?: WebRealtimeGuideOptions['onStateChange'];
  onMicLevel?: WebRealtimeGuideOptions['onMicLevel'];
  /** Backend base endpoint for async Claude Code & Web Search tasks. Default: '/api/tasks'. */
  tasksEndpoint?: string;
  /** Optional same-origin POST endpoint for System 2 strong-model visual synthesis (e.g. '/api/leclicky/visual'). */
  visualEndpoint?: string;
  /** Whether to capture and send live JPEG screenshots alongside DOM/HTML. Default: true. */
  enableVisualCapture?: boolean;
  /** Initial voice mode ('toggle' = tap-to-talk immune to ambient noise, 'hands-free' = noise-filtered server_vad). Default: 'toggle'. */
  mode?: VoiceMode;
  /** OpenAI Realtime voice (e.g. 'marin', 'coral', 'alloy'). */
  voice?: string;
  /** Noise reduction mode for OpenAI Realtime input audio. Default: 'near_field'. */
  noiseReduction?: 'near_field' | 'far_field' | null;
  /** Current app route getter. */
  getRoute?: () => string;
  /** Callback invoked when the AI calls navigate({ tab }). */
  onNavigate?: (tab: string) => boolean | Promise<boolean>;
  /** K1-B: optional route resolver for settle wait. */
  resolveRoute?: (tab: string) => string | null;
  /** Optional post-navigation hook returning live host context right inside navigate/click_element. */
  onAfterNavigate?: WebRealtimeGuideOptions['onAfterNavigate'];
  /** Optional predicate to curate which session tools are registered with Realtime. */
  toolFilter?: WebRealtimeGuideOptions['toolFilter'];
  /** Strip legacy whiteboard tools when the host provides its own visual stage. */
  disableLegacyWhiteboardTools?: boolean;
  /** Callback invoked when the AI calls save_voice_note(...). */
  onSaveVoiceNote?: (note: { title: string; summary: string; category?: string }) => boolean | Promise<boolean>;
  /** Extra instructions appended to the French health guide prompt. */
  extraInstructions?: string;
  /** Optional listener for logs & metrics. */
  onLog?: (entry: GuideLogEntry) => void;
  onMetrics?: (metrics: GuideMetrics) => void;
  /** Bottom offset on mobile so the floating dock sits cleanly above a bottom tab bar. Default: 74. */
  mobileBottomOffsetPx?: number;
  /** K1: host tools, see WebRealtimeGuideOptions. */
  extraTools?: WebRealtimeGuideOptions['extraTools'];
  onExtraTool?: WebRealtimeGuideOptions['onExtraTool'];
  forceToolFor?: WebRealtimeGuideOptions['forceToolFor'];
  /** K1: the person whose shared memory the session route returns. */
  personId?: WebRealtimeGuideOptions['personId'];
  /** Hide the default floating bottom-right HUD so a host app can mount its own native Spotlight / sidebar trigger. */
  headlessDock?: boolean;
  /** Optional callback receiving live assistant/system captions so a custom host Spotlight bar can display them. */
  onCaption?: (text: string, tone: 'normal' | 'error') => void;
  /**
   * Structural zero-filler mode (Phase 1 text-only tool probe before speaking).
   * Default: true in mountWebGuide().
   */
  silentToolFirst?: boolean;
  /** Optional server TTS endpoint for VoiceDrawChoreographer (`explain_and_draw`). Default: '/api/voice/speak'. */
  speakEndpoint?: string | null;
  /** Optional: enable or configure browser SpeechRecognition wake-word standby mode. */
  wakeWord?: boolean | MountWakeWordOptions;
}

export interface MountedWebGuide {
  overlay: WebOverlayEngine;
  whiteboard: WebWhiteboard;
  guide: WebRealtimeGuide;
  choreographer: VoiceDrawChoreographer;
  wakeWord: WakeWordListener | null;
  setWakeWordEnabled: (enabled: boolean) => boolean;
  runTool: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  doSteps: (args: { goal?: string; steps: DoStep[] }) => Promise<DoStepsResult>;
  notifyRouteChange: (route?: string) => void;
  updatePageContext: (contextText: string, label?: string) => boolean;
  toggleVoice: () => void;
  startVoice: () => void;
  stopVoice: () => void;
  sendText: (text: string) => void;
  getState: () => GuideConnectionState;
  setHidden: (hidden: boolean) => void;
  setDockHidden: (hidden: boolean) => void;
  destroy: () => void;
}

const HUD_STYLE_ID = 'openclicky-web-hud-styles';

function ensureHudStyles(mobileBottomPx: number): void {
  if (typeof document === 'undefined' || document.getElementById(HUD_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = HUD_STYLE_ID;
  style.textContent = `
    .oc-hud-root {
      position: fixed;
      right: 20px;
      bottom: 20px;
      z-index: 9995;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      transition: right 280ms cubic-bezier(0.22, 1, 0.36, 1);
      pointer-events: none;
    }
    .oc-hud-root > * {
      pointer-events: auto;
    }
    @media (min-width: 768px) {
      .oc-hud-root.wb-open {
        right: calc(min(440px, 42vw) + 20px);
      }
    }
    @media (max-width: 767px) {
      .oc-hud-root {
        left: 12px;
        right: 12px;
        bottom: calc(${mobileBottomPx}px + env(safe-area-inset-bottom, 0px));
        align-items: stretch;
        transition: bottom 240ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .oc-hud-root.wb-open {
        bottom: calc(12px + env(safe-area-inset-bottom, 0px));
      }
    }

    .oc-hud-caption {
      max-width: min(390px, calc(100vw - 28px));
      background: rgba(20, 22, 26, 0.92);
      color: #FFFFFF;
      font-size: 14px;
      line-height: 1.45;
      padding: 10px 14px;
      border-radius: 14px;
      box-shadow: 0 8px 24px rgba(15, 23, 42, 0.24);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
      display: none;
    }
    .oc-hud-caption.is-visible {
      display: block;
    }
    .oc-hud-caption[data-tone="error"] {
      background: #991B1B;
    }

    .oc-hud-mode-chip {
      align-self: flex-end;
      border: 1px solid #E5E0D8;
      background: rgba(255, 255, 255, 0.94);
      color: #44403C;
      font-size: 12px;
      font-weight: 600;
      padding: 5px 11px;
      border-radius: 999px;
      box-shadow: 0 4px 12px rgba(28, 25, 23, 0.08);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      cursor: pointer;
      display: none;
      align-items: center;
      gap: 6px;
      -webkit-tap-highlight-color: transparent;
    }
    .oc-hud-mode-chip.is-visible {
      display: inline-flex;
    }
    .oc-hud-mode-chip strong {
      color: #E8590C;
    }

    .oc-hud-task-chip {
      align-self: flex-end;
      display: none;
      align-items: center;
      gap: 8px;
      max-width: min(380px, calc(100vw - 28px));
      padding: 6px 12px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.90);
      color: #F8FAFC;
      font-size: 12.5px;
      font-weight: 600;
      box-shadow: 0 6px 20px rgba(15, 23, 42, 0.22);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
    }
    .oc-hud-task-chip.is-visible {
      display: inline-flex;
    }
    .oc-hud-task-dot {
      width: 8px;
      height: 8px;
      border-radius: 999px;
      background: #F97316;
      flex: 0 0 auto;
      animation: ocTaskPulse 1.1s ease-in-out infinite;
    }
    .oc-hud-task-chip[data-kind="web_search"] .oc-hud-task-dot {
      background: #14B8A6;
    }
    .oc-hud-task-chip[data-status="completed"] .oc-hud-task-dot {
      background: #22C55E;
      animation: none;
    }
    .oc-hud-task-chip[data-status="failed"] .oc-hud-task-dot {
      background: #EF4444;
      animation: none;
    }
    @keyframes ocTaskPulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.4; transform: scale(0.75); }
    }

    .oc-hud-drawer {
      width: min(360px, calc(100vw - 24px));
      background: #FFFFFF;
      border: 1px solid #E5E0D8;
      border-radius: 18px;
      padding: 14px;
      box-shadow: 0 12px 32px rgba(28, 25, 23, 0.16);
      display: none;
      flex-direction: column;
      gap: 11px;
    }
    .oc-hud-drawer.is-open {
      display: flex;
    }
    @media (max-width: 767px) {
      .oc-hud-drawer {
        width: 100%;
      }
    }

    .oc-hud-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .oc-hud-mode-group {
      display: inline-flex;
      background: #F4F1EA;
      border-radius: 999px;
      padding: 3px;
      gap: 2px;
    }
    .oc-hud-mode-btn {
      border: none;
      background: transparent;
      color: #57534E;
      font-size: 12.5px;
      font-weight: 600;
      padding: 6px 10px;
      border-radius: 999px;
      cursor: pointer;
    }
    .oc-hud-mode-btn.is-active {
      background: #FFFFFF;
      color: #1C1917;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
    }

    .oc-hud-metrics {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 11.5px;
      color: #57534E;
    }
    .oc-hud-metric-pill {
      background: #F5F2EB;
      border: 1px solid #E7E2D8;
      border-radius: 999px;
      padding: 3px 8px;
    }

    .oc-hud-form {
      display: flex;
      gap: 8px;
    }
    .oc-hud-input {
      flex: 1 1 auto;
      min-width: 0;
      border: 1px solid #D6D0C4;
      border-radius: 12px;
      padding: 10px 12px;
      font-size: 15px;
      color: #1C1917;
      background: #FAF8F4;
      outline: none;
    }
    .oc-hud-input:focus {
      border-color: #E8590C;
      background: #FFFFFF;
    }
    .oc-hud-send {
      border: none;
      background: #1C1917;
      color: #FFFFFF;
      font-size: 14px;
      font-weight: 600;
      border-radius: 12px;
      padding: 0 14px;
      cursor: pointer;
      min-height: 42px;
    }

    .oc-hud-bar {
      display: flex;
      align-items: center;
      gap: 8px;
      background: rgba(255, 255, 255, 0.96);
      border: 1px solid #E5E0D8;
      border-radius: 999px;
      padding: 6px 7px;
      box-shadow: 0 10px 28px rgba(28, 25, 23, 0.16);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
    }
    @media (max-width: 767px) {
      .oc-hud-bar {
        justify-content: space-between;
        padding: 7px 8px;
      }
    }

    .oc-hud-talk {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 9px;
      border: none;
      background: #E8590C;
      color: #FFFFFF;
      font-size: 15px;
      font-weight: 700;
      border-radius: 999px;
      padding: 0 18px;
      min-height: 46px;
      cursor: pointer;
      transition: transform 120ms ease, background 150ms ease, box-shadow 150ms ease;
      -webkit-tap-highlight-color: transparent;
      flex: 1 1 auto;
      white-space: nowrap;
    }
    .oc-hud-talk:active {
      transform: scale(0.97);
    }
    .oc-hud-talk[data-state="listening"] {
      background: #0F766E;
      box-shadow: 0 0 0 4px rgba(15, 118, 110, 0.18);
    }
    .oc-hud-talk[data-state="speaking"] {
      background: #C2410C;
      box-shadow: 0 0 0 4px rgba(232, 89, 12, 0.22);
    }
    .oc-hud-talk[data-state="thinking"],
    .oc-hud-talk[data-state="connecting"] {
      background: #44403C;
    }
    .oc-hud-talk[data-state="idle"] {
      background: #1C1917;
    }
    .oc-hud-talk[data-state="disconnected"][data-wake="listening"] {
      border-color: #0F766E;
      box-shadow: 0 0 0 3px rgba(15, 118, 110, 0.16);
    }
    .oc-hud-talk[data-state="disconnected"][data-wake="listening"] .oc-hud-pulse {
      background: #0F766E;
      animation: ocTaskPulse 1.6s ease-in-out infinite;
    }

    .oc-hud-pulse {
      width: 10px;
      height: 10px;
      border-radius: 999px;
      background: #FFFFFF;
      flex: 0 0 auto;
      transition: transform 80ms linear;
    }

    .oc-hud-icon-btn {
      position: relative;
      border: 1px solid #E5E0D8;
      background: #FAF8F4;
      color: #292524;
      border-radius: 999px;
      min-width: 44px;
      min-height: 44px;
      padding: 0 12px;
      font-size: 13.5px;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      cursor: pointer;
      -webkit-tap-highlight-color: transparent;
      flex: 0 0 auto;
    }
    .oc-hud-icon-btn:hover {
      background: #F1EDE4;
    }
    .oc-hud-icon-btn.is-active {
      border-color: #E8590C;
      color: #C2410C;
      background: #FFF4EC;
    }
    .oc-hud-stop-btn {
      background: #FEE2E2;
      border-color: #FECACA;
      color: #991B1B;
      display: none;
    }
    .oc-hud-stop-btn.is-visible {
      display: inline-flex;
    }

    /* K1 (Carnet, 16:20): on a phone the bar is one round talk button; « ⋯ » opens a bottom sheet with
       the other actions. The host sets --oc-mobile-bottom so it sits above the chat input and the nav. */
    .oc-hud-sheet-only { display: none !important; }
    .oc-hud-phone-icon, .oc-hud-phone-caption, .oc-hud-phone-label, .oc-hud-video-btn { display: none; }
    @media (max-width: 767px) {
      .oc-hud-root {
        left: auto;
        right: 12px;
        bottom: calc(var(--oc-mobile-bottom, ${mobileBottomPx}px) + env(safe-area-inset-bottom, 0px));
        align-items: flex-end;
        max-width: calc(100vw - 24px);
      }
      .oc-hud-root.wb-open { bottom: calc(var(--oc-mobile-bottom, ${mobileBottomPx}px) + env(safe-area-inset-bottom, 0px)); }
      .oc-hud-bar {
        position: relative;
        background: transparent;
        border: none;
        box-shadow: none;
        padding: 0;
        backdrop-filter: none;
        -webkit-backdrop-filter: none;
      }
      .oc-hud-talk {
        width: 56px;
        height: 56px;
        min-height: 56px;
        padding: 0;
        flex: 0 0 auto;
        border-radius: 999px;
        box-shadow: 0 10px 24px rgba(28, 25, 23, 0.22);
      }
      .oc-hud-talk > span:not(.oc-hud-pulse) {
        position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap;
      }
      .oc-hud-pulse { width: 14px; height: 14px; }
      .oc-hud-bar > .oc-hud-icon-btn { display: none; }
      .oc-hud-bar > .oc-hud-more-btn {
        display: inline-flex;
        position: absolute;
        top: -10px;
        left: -10px;
        min-width: 32px;
        min-height: 32px;
        width: 32px;
        height: 32px;
        padding: 0;
        font-size: 16px;
        box-shadow: 0 4px 12px rgba(28, 25, 23, 0.18);
        background: #FFFFFF;
      }
      .oc-hud-mode-chip { display: none !important; }
      .oc-hud-caption { max-width: min(300px, calc(100vw - 96px)); }
      .oc-hud-drawer.is-open {
        position: fixed;
        left: 0;
        right: 0;
        bottom: 0;
        max-width: none;
        width: auto;
        border-radius: 20px 20px 0 0;
        padding: 16px 16px calc(16px + env(safe-area-inset-bottom, 0px));
        box-shadow: 0 -12px 32px rgba(28, 25, 23, 0.2);
        z-index: 9996;
      }
      .oc-hud-drawer .oc-hud-sheet-only { display: inline-flex !important; }
      .oc-hud-drawer .oc-hud-row { flex-wrap: wrap; gap: 8px; }
      .oc-hud-drawer .oc-hud-metrics { display: none; }
      /* K1 minimal phone: one round button, state drawn on it, one short caption, a two-action sheet. */
      .oc-hud-drawer .oc-hud-mode-group,
      .oc-hud-drawer .oc-hud-row > .oc-wb-btn:not(.oc-hud-phone-action) { display: none !important; }
      .oc-hud-drawer .oc-hud-form { display: none; }
      .oc-hud-drawer.is-writing .oc-hud-form { display: flex; }
      .oc-hud-task-chip { display: none !important; }
      .oc-hud-caption:not([data-tone="error"]) { display: none !important; }
      .oc-hud-talk > .oc-hud-pulse { display: none; }
      .oc-hud-phone-icon { display: inline-flex !important; align-items: center; justify-content: center; gap: 3px; }
      .oc-hud-phone-icon > * { display: none; }
      .oc-hud-talk[data-state="disconnected"] .oc-ph-mic,
      .oc-hud-talk[data-state="idle"] .oc-ph-mic,
      .oc-hud-talk[data-state="error"] .oc-ph-mic,
      .oc-hud-talk[data-state="connecting"] .oc-ph-mic,
      .oc-hud-talk[data-state="listening"] .oc-ph-mic { display: block; }
      .oc-hud-talk[data-state="thinking"] .oc-ph-dot,
      .oc-hud-talk[data-state="speaking"] .oc-ph-bar { display: block; }
      .oc-ph-dot { width: 6px; height: 6px; border-radius: 999px; background: currentColor; animation: oc-ph-dot 1s infinite ease-in-out; }
      .oc-ph-dot:nth-child(3) { animation-delay: 0.15s; }
      .oc-ph-dot:nth-child(4) { animation-delay: 0.3s; }
      .oc-ph-bar { width: 4px; height: 16px; border-radius: 2px; background: currentColor; animation: oc-ph-bar 0.8s infinite ease-in-out; }
      .oc-ph-bar:nth-child(6) { animation-delay: 0.2s; }
      .oc-ph-bar:nth-child(7) { animation-delay: 0.4s; }
      .oc-hud-talk[data-state="listening"] { animation: oc-ph-ring 1.4s infinite; }
      /* K1 (17:20, parents): two big buttons side by side, « Parler » and « Vidéo », above the chat input. */
      .oc-hud-root { left: 12px; right: 12px; align-items: stretch; }
      .oc-hud-bar { display: flex; gap: 12px; width: 100%; }
      .oc-hud-bar > .oc-hud-talk, .oc-hud-bar > .oc-hud-video-btn {
        flex: 1 1 0; width: auto; height: 64px !important; min-height: 64px !important; border-radius: 999px;
        font-size: 20px; font-weight: 700; gap: 10px; display: inline-flex; align-items: center; justify-content: center;
      }
      .oc-hud-bar > .oc-hud-video-btn {
        background: #1C1917; color: #FFFFFF; border: none; box-shadow: 0 10px 24px rgba(28, 25, 23, 0.22); cursor: pointer;
      }
      .oc-hud-phone-label { display: inline !important; font-size: 20px; font-weight: 700; }
      .oc-hud-bar > .oc-hud-more-btn { top: -14px; left: -6px; width: 28px; height: 28px; min-width: 28px; min-height: 28px; font-size: 14px; }
      .oc-hud-phone-caption {
        position: absolute; left: 0; bottom: calc(100% + 8px); white-space: nowrap;
        background: rgba(20, 22, 26, 0.88); color: #FFFFFF; font-size: 13px;
        padding: 5px 10px; border-radius: 999px; pointer-events: none;
      }
      .oc-hud-phone-caption { display: block; }
      .oc-hud-phone-caption:empty { display: none; }
    }
    @keyframes oc-ph-dot { 0%, 80%, 100% { opacity: 0.3; transform: translateY(0); } 40% { opacity: 1; transform: translateY(-3px); } }
    @keyframes oc-ph-bar { 0%, 100% { transform: scaleY(0.35); } 50% { transform: scaleY(1); } }
    @keyframes oc-ph-ring { 0% { box-shadow: 0 0 0 0 rgba(232, 89, 12, 0.55); } 100% { box-shadow: 0 0 0 16px rgba(232, 89, 12, 0); } }

    /* K1 (18:40, desktop calm dock): one « Parler » pill and a round « ⋯ ». The state shows on the pill,
       « Arrêter » only while live, one short bubble at most, a task is a dot on the pill. Phone is unchanged. */
    .oc-hud-menu, .oc-hud-talk-task { display: none; }
    @media (min-width: 768px) {
      .oc-hud-root { gap: 8px; transition: right 280ms cubic-bezier(0.22, 1, 0.36, 1), bottom 180ms ease; }
      .oc-hud-mode-chip, .oc-hud-task-chip, .oc-hud-metrics, .oc-hud-mode-group, .oc-hud-row { display: none !important; }
      .oc-hud-bar > .oc-hud-icon-btn:not(.oc-hud-more-btn):not(.oc-hud-stop-btn) { display: none; }
      .oc-hud-bar {
        gap: 6px; padding: 5px; background: rgba(255, 255, 255, 0.97);
        border: 1px solid #ECE7DF; box-shadow: 0 6px 20px rgba(28, 25, 23, 0.10);
      }
      .oc-hud-talk {
        min-height: 40px; padding: 0 16px; gap: 8px; font-size: 14.5px; font-weight: 600;
        background: #FFFFFF; color: #1C1917; border: 1px solid #E5E0D8; box-shadow: none;
      }
      .oc-hud-talk:hover { background: #FAF8F4; }
      .oc-hud-talk[data-state="idle"], .oc-hud-talk[data-state="disconnected"], .oc-hud-talk[data-state="error"] {
        background: #FFFFFF; color: #1C1917;
      }
      .oc-hud-talk[data-state="listening"], .oc-hud-talk[data-state="speaking"],
      .oc-hud-talk[data-state="thinking"], .oc-hud-talk[data-state="connecting"] {
        background: #E8590C; color: #FFFFFF; border-color: #E8590C; box-shadow: 0 0 0 3px rgba(232, 89, 12, 0.16);
      }
      .oc-hud-pulse { width: 8px; height: 8px; background: #E8590C; }
      .oc-hud-talk[data-state="listening"] .oc-hud-pulse,
      .oc-hud-talk[data-state="speaking"] .oc-hud-pulse { background: #FFFFFF; animation: ocTaskPulse 1.1s ease-in-out infinite; }
      .oc-hud-talk[data-state="thinking"] .oc-hud-pulse,
      .oc-hud-talk[data-state="connecting"] .oc-hud-pulse { background: #FFFFFF; animation: ocTaskPulse 0.7s ease-in-out infinite; }
      .oc-hud-talk-task {
        position: absolute; top: -2px; right: -2px; width: 10px; height: 10px; border-radius: 999px;
        background: #F97316; border: 2px solid #FFFFFF; animation: ocTaskPulse 1.1s ease-in-out infinite;
      }
      .oc-hud-talk-task.is-visible { display: block; }
      .oc-hud-talk-task[data-kind="web_search"] { background: #14B8A6; }
      .oc-hud-talk-task[data-status="completed"] { background: #22C55E; animation: none; }
      .oc-hud-talk-task[data-status="failed"] { background: #EF4444; animation: none; }
      .oc-hud-icon-btn { min-width: 40px; min-height: 40px; background: #FFFFFF; border-color: #E5E0D8; color: #57534E; }
      .oc-hud-more-btn { width: 40px; padding: 0; font-size: 18px; line-height: 1; }
      .oc-hud-stop-btn { background: #FFFFFF; border-color: #E5E0D8; color: #57534E; font-size: 13.5px; padding: 0 12px; }
      .oc-hud-stop-btn:hover { background: #FEF2F2; color: #991B1B; }
      .oc-hud-caption {
        max-width: 320px; font-size: 13.5px; padding: 8px 12px; border-radius: 12px;
        background: rgba(255, 255, 255, 0.98); color: #292524; border: 1px solid #ECE7DF;
        box-shadow: 0 6px 18px rgba(28, 25, 23, 0.10);
        overflow: hidden;
      }
      .oc-hud-caption.is-visible { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }
      .oc-hud-caption[data-tone="error"] { background: #FEF2F2; color: #991B1B; border-color: #FECACA; }
      .oc-hud-drawer { width: 380px; padding: 10px; border-radius: 14px; box-shadow: 0 8px 24px rgba(28, 25, 23, 0.12); }
      .oc-hud-menu {
        flex-direction: column; min-width: 230px; padding: 6px; background: #FFFFFF;
        border: 1px solid #ECE7DF; border-radius: 14px; box-shadow: 0 8px 24px rgba(28, 25, 23, 0.12);
      }
      .oc-hud-menu.is-open { display: flex; }
      .oc-hud-menu-item {
        display: flex; align-items: center; justify-content: space-between; gap: 12px;
        border: none; background: transparent; color: #292524; font-size: 14px; font-weight: 500;
        text-align: left; padding: 9px 10px; border-radius: 9px; cursor: pointer; font-family: inherit;
      }
      .oc-hud-menu-item:hover { background: #F6F3EE; }
      .oc-hud-menu-item[hidden] { display: none; }
      .oc-hud-switch {
        position: relative; width: 30px; height: 18px; border-radius: 999px; background: #D6D3D1; flex: 0 0 auto;
        transition: background 150ms ease;
      }
      .oc-hud-switch::after {
        content: ""; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 999px;
        background: #FFFFFF; transition: transform 150ms ease;
      }
      .oc-hud-menu-item[aria-checked="true"] .oc-hud-switch { background: #E8590C; }
      .oc-hud-menu-item[aria-checked="true"] .oc-hud-switch::after { transform: translateX(12px); }
    }

    /* Native Dark Mode support for any host app using data-theme="dark" or .dark */
    :root[data-theme="dark"] .oc-hud-bar,
    html.dark .oc-hud-bar {
      background: var(--oc-glass, rgba(24, 26, 32, 0.94));
      border-color: var(--oc-border, rgba(235, 240, 255, 0.15));
      box-shadow: var(--oc-shadow, 0 8px 28px rgba(0, 0, 0, 0.45));
      color: var(--oc-text, #f0eee9);
    }
    :root[data-theme="dark"] .oc-hud-talk,
    html.dark .oc-hud-talk {
      background: var(--oc-surface, #262a33);
      color: var(--oc-text, #f0eee9);
      border-color: var(--oc-border-soft, rgba(235, 240, 255, 0.1));
    }
    :root[data-theme="dark"] .oc-hud-talk:hover,
    html.dark .oc-hud-talk:hover {
      background: var(--oc-hover, #2f3440);
    }
    :root[data-theme="dark"] .oc-hud-talk[data-state="listening"],
    :root[data-theme="dark"] .oc-hud-talk[data-state="speaking"],
    html.dark .oc-hud-talk[data-state="listening"],
    html.dark .oc-hud-talk[data-state="speaking"] {
      background: var(--oc-accent, #1264d4);
      color: #ffffff;
      border-color: transparent;
      box-shadow: 0 0 0 3px var(--oc-accent-ring, rgba(58, 146, 255, 0.32));
    }
    :root[data-theme="dark"] .oc-hud-talk[data-state="thinking"],
    :root[data-theme="dark"] .oc-hud-talk[data-state="connecting"],
    html.dark .oc-hud-talk[data-state="thinking"],
    html.dark .oc-hud-talk[data-state="connecting"] {
      background: var(--oc-surface, #262a33);
      color: var(--oc-text, #f0eee9);
      border-color: var(--oc-accent, #2175e8);
    }
    :root[data-theme="dark"] .oc-hud-pulse,
    html.dark .oc-hud-pulse {
      background: var(--oc-accent, #2175e8);
    }
    :root[data-theme="dark"] .oc-hud-icon-btn,
    :root[data-theme="dark"] .oc-hud-stop-btn,
    html.dark .oc-hud-icon-btn,
    html.dark .oc-hud-stop-btn {
      background: transparent;
      border-color: transparent;
      color: var(--oc-text-muted, #aea9a0);
    }
    :root[data-theme="dark"] .oc-hud-icon-btn:hover,
    html.dark .oc-hud-icon-btn:hover {
      background: rgba(235, 240, 255, 0.08);
      color: var(--oc-text, #f0eee9);
    }
    :root[data-theme="dark"] .oc-hud-stop-btn:hover,
    html.dark .oc-hud-stop-btn:hover {
      background: rgba(242, 100, 100, 0.16);
      color: #ff9494;
    }
    :root[data-theme="dark"] .oc-hud-caption,
    :root[data-theme="dark"] .oc-hud-menu,
    :root[data-theme="dark"] .oc-hud-drawer,
    html.dark .oc-hud-caption,
    html.dark .oc-hud-menu,
    html.dark .oc-hud-drawer {
      background: var(--oc-surface-solid, #1c1e23);
      color: var(--oc-text, #f0eee9);
      border-color: var(--oc-border, rgba(235, 240, 255, 0.15));
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
    }
    :root[data-theme="dark"] .oc-hud-menu-item,
    html.dark .oc-hud-menu-item {
      color: var(--oc-text, #f0eee9);
    }
    :root[data-theme="dark"] .oc-hud-menu-item:hover,
    html.dark .oc-hud-menu-item:hover {
      background: rgba(235, 240, 255, 0.07);
    }
    :root[data-theme="dark"] .oc-hud-input,
    html.dark .oc-hud-input {
      background: #141518;
      color: #f0eee9;
      border-color: rgba(235, 240, 255, 0.15);
    }
  `;
  document.head.appendChild(style);
}

export function mountWebGuide(options: MountWebGuideOptions = {}): MountedWebGuide {
  ensureHudStyles(options.mobileBottomOffsetPx ?? 74);

  const hudRoot = document.createElement('div');
  hudRoot.className = 'oc-hud-root';
  hudRoot.setAttribute('data-openclicky-ui', 'hud');

  const overlay = new WebOverlayEngine(document.body, options.adapter?.resolveTarget);
  const whiteboard = new WebWhiteboard({
    container: document.body,
    onStateChange: (isOpen) => {
      hudRoot.classList.toggle('wb-open', isOpen);
      wbBtn.classList.toggle('is-active', isOpen);
      setTimeout(() => overlay.reposition(), 290);
    },
  });

  // Caption bubble
  const captionEl = document.createElement('div');
  captionEl.className = 'oc-hud-caption';
  let captionTimer: ReturnType<typeof setTimeout> | null = null;
  const isDesktop = () => typeof window !== 'undefined' && window.matchMedia('(min-width: 768px)').matches;
  const showCaption = (text: string, tone: 'normal' | 'error' = 'normal', durationMs = 7000) => {
    options.onCaption?.(text, tone);
    if (captionTimer) clearTimeout(captionTimer);
    if (isDesktop()) durationMs = Math.min(durationMs, 4000);
    captionEl.textContent = text;
    captionEl.setAttribute('data-tone', tone);
    captionEl.classList.add('is-visible');
    captionTimer = setTimeout(() => {
      captionEl.classList.remove('is-visible');
    }, durationMs);
  };

  // Quick 1-tap voice mode switch chip visible above the bar while connected
  const modeChip = document.createElement('button');
  modeChip.type = 'button';
  modeChip.className = 'oc-hud-mode-chip';
  modeChip.setAttribute('aria-label', 'Changer le mode micro (Appuyer ou Mains libres)');

  // Expandable keyboard / mode / telemetry drawer
  const drawer = document.createElement('div');
  drawer.className = 'oc-hud-drawer';

  const topRow = document.createElement('div');
  topRow.className = 'oc-hud-row';

  const modeGroup = document.createElement('div');
  modeGroup.className = 'oc-hud-mode-group';
  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'oc-hud-mode-btn';
  toggleBtn.textContent = 'Appuyer (anti-bruit)';
  const handsFreeBtn = document.createElement('button');
  handsFreeBtn.type = 'button';
  handsFreeBtn.className = 'oc-hud-mode-btn';
  handsFreeBtn.textContent = 'Mains libres';
  modeGroup.append(toggleBtn, handsFreeBtn);

  const clearMarksBtn = document.createElement('button');
  clearMarksBtn.type = 'button';
  clearMarksBtn.className = 'oc-wb-btn';
  clearMarksBtn.textContent = 'Effacer traits';
  clearMarksBtn.addEventListener('click', () => {
    guide.getChoreographer().clear();
    overlay.clear();
  });

  // K1: phone sheet actions (the bar keeps only the round talk button and « ⋯ »).
  const sheetWbBtn = document.createElement('button');
  sheetWbBtn.type = 'button';
  sheetWbBtn.className = 'oc-wb-btn oc-hud-sheet-only';
  sheetWbBtn.textContent = 'Page blanche';
  sheetWbBtn.addEventListener('click', () => {
    drawer.classList.remove('is-open');
    moreBtn.classList.remove('is-active');
    whiteboard.toggle();
  });
  const sheetStopBtn = document.createElement('button');
  sheetStopBtn.type = 'button';
  sheetStopBtn.className = 'oc-wb-btn oc-hud-sheet-only oc-hud-phone-action';
  sheetStopBtn.textContent = 'Arrêter';
  sheetStopBtn.addEventListener('click', () => {
    drawer.classList.remove('is-open');
    moreBtn.classList.remove('is-active');
    stopBtn.click();
  });
  const sheetCloseBtn = document.createElement('button');
  sheetCloseBtn.type = 'button';
  sheetCloseBtn.className = 'oc-wb-btn oc-hud-sheet-only';
  sheetCloseBtn.textContent = 'Fermer';
  sheetCloseBtn.addEventListener('click', () => {
    drawer.classList.remove('is-open');
    moreBtn.classList.remove('is-active');
  });

  const sheetWriteBtn = document.createElement('button');
  sheetWriteBtn.type = 'button';
  sheetWriteBtn.className = 'oc-wb-btn oc-hud-sheet-only oc-hud-phone-action';
  sheetWriteBtn.textContent = 'Écrire au lieu de parler';
  sheetWriteBtn.addEventListener('click', () => {
    drawer.classList.add('is-writing');
    input.focus();
  });

  topRow.append(modeGroup, clearMarksBtn, sheetWbBtn, sheetWriteBtn, sheetStopBtn, sheetCloseBtn);

  const metricsEl = document.createElement('div');
  metricsEl.className = 'oc-hud-metrics';
  metricsEl.innerHTML = `<span class="oc-hud-metric-pill">Prêt (PC & iPhone)</span>`;

  const form = document.createElement('form');
  form.className = 'oc-hud-form';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'oc-hud-input';
  input.placeholder = 'Ou écrivez une question au guide…';
  input.setAttribute('autocomplete', 'off');
  const sendBtn = document.createElement('button');
  sendBtn.type = 'submit';
  sendBtn.className = 'oc-hud-send';
  sendBtn.textContent = 'Envoyer';
  form.append(input, sendBtn);

  drawer.append(topRow, metricsEl, form);

  // Floating pill bar
  const bar = document.createElement('div');
  bar.className = 'oc-hud-bar';

  const talkBtn = document.createElement('button');
  talkBtn.type = 'button';
  talkBtn.className = 'oc-hud-talk';
  talkBtn.setAttribute('data-state', 'disconnected');
  const pulseDot = document.createElement('span');
  pulseDot.className = 'oc-hud-pulse';
  const talkLabel = document.createElement('span');
  talkLabel.textContent = 'Parler';
  const talkTaskDot = document.createElement('i');
  talkTaskDot.className = 'oc-hud-talk-task';
  talkTaskDot.setAttribute('aria-hidden', 'true');
  // K1 phone: the state is drawn on the button (mic, dots, bars) and one short caption sits beside it.
  const phoneIcon = document.createElement('i');
  phoneIcon.className = 'oc-hud-phone-icon';
  phoneIcon.setAttribute('aria-hidden', 'true');
  phoneIcon.innerHTML =
    '<svg class="oc-ph-mic" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>' +
    '<i class="oc-ph-dot"></i><i class="oc-ph-dot"></i><i class="oc-ph-dot"></i>' +
    '<i class="oc-ph-bar"></i><i class="oc-ph-bar"></i><i class="oc-ph-bar"></i>';
  const phoneLabel = document.createElement('b');
  phoneLabel.className = 'oc-hud-phone-label';
  phoneLabel.textContent = 'Parler';
  talkBtn.append(pulseDot, phoneIcon, phoneLabel, talkLabel, talkTaskDot);
  const videoBtn = document.createElement('button');
  videoBtn.type = 'button';
  videoBtn.className = 'oc-hud-video-btn';
  videoBtn.textContent = 'Vidéo';
  videoBtn.setAttribute('aria-label', 'Ouvrir la vidéo');
  videoBtn.setAttribute('data-guide-id', 'guide-video');
  videoBtn.setAttribute('data-anchor', 'guide-video');
  talkBtn.setAttribute('data-guide-id', 'guide-parler');
  talkBtn.setAttribute('data-anchor', 'guide-parler');
  videoBtn.addEventListener('click', () => {
    const p = options.personId ? `?p=${encodeURIComponent(String(options.personId))}` : '';
    window.location.assign(`/video${p}`);
  });
  const phoneCaption = document.createElement('span');
  phoneCaption.className = 'oc-hud-phone-caption';

  const stopBtn = document.createElement('button');
  stopBtn.type = 'button';
  stopBtn.className = 'oc-hud-icon-btn oc-hud-stop-btn';
  stopBtn.setAttribute('aria-label', 'Arrêter le guide');
  stopBtn.textContent = 'Arrêter';

  const wbBtn = document.createElement('button');
  wbBtn.type = 'button';
  wbBtn.className = 'oc-hud-icon-btn';
  wbBtn.setAttribute('aria-label', 'Ouvrir ou fermer la Page blanche');
  wbBtn.textContent = 'Page blanche';
  wbBtn.addEventListener('click', () => whiteboard.toggle());

  const moreBtn = document.createElement('button');
  moreBtn.type = 'button';
  moreBtn.className = 'oc-hud-icon-btn oc-hud-more-btn';
  const isPhone = typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches;
  moreBtn.setAttribute('aria-label', 'Clavier et réglages du guide');
  moreBtn.textContent = isPhone ? '⋯' : '⌨';
  if (isPhone) moreBtn.setAttribute('aria-label', 'Autres actions du guide');
  moreBtn.title = isPhone ? 'Autres actions du guide' : 'Clavier et réglages du guide';
  if (!isPhone) {
    moreBtn.textContent = '⋯';
    moreBtn.setAttribute('aria-label', 'Autres actions du guide');
    moreBtn.title = 'Autres actions';
  }
  moreBtn.setAttribute('aria-haspopup', 'menu');

  // K1 desktop menu: write, whiteboard, hands-free toggle, stop.
  const menu = document.createElement('div');
  menu.className = 'oc-hud-menu';
  menu.setAttribute('role', 'menu');
  const menuItem = (label: string, onClick: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'oc-hud-menu-item';
    b.setAttribute('role', 'menuitem');
    const t = document.createElement('span');
    t.textContent = label;
    b.append(t);
    b.addEventListener('click', onClick);
    menu.append(b);
    return b;
  };
  const closeMenu = () => {
    menu.classList.remove('is-open');
    moreBtn.classList.remove('is-active');
    moreBtn.setAttribute('aria-expanded', 'false');
  };
  menuItem('Écrire au lieu de parler', () => {
    closeMenu();
    drawer.classList.add('is-open', 'is-writing');
    input.focus();
  });
  menuItem('Page blanche', () => {
    closeMenu();
    whiteboard.toggle();
  });
  const handsFreeItem = menuItem('Mode mains libres', () => {
    const next: VoiceMode = guide.getMode() === 'toggle' ? 'hands-free' : 'toggle';
    guide.setMode(next);
    updateModeUi(next);
  });
  handsFreeItem.setAttribute('role', 'menuitemcheckbox');
  const handsFreeSwitch = document.createElement('i');
  handsFreeSwitch.className = 'oc-hud-switch';
  handsFreeSwitch.setAttribute('aria-hidden', 'true');
  handsFreeItem.append(handsFreeSwitch);
  const wakeWordItem = menuItem('Wake word (optionnel)', () => {
    const nextEnabled = !(wakeWordListener?.isEnabled() ?? false);
    setWakeWordEnabled(nextEnabled);
  });
  wakeWordItem.setAttribute('role', 'menuitemcheckbox');
  wakeWordItem.setAttribute('aria-checked', 'false');
  const wakeWordSwitch = document.createElement('i');
  wakeWordSwitch.className = 'oc-hud-switch';
  wakeWordSwitch.setAttribute('aria-hidden', 'true');
  wakeWordItem.append(wakeWordSwitch);
  const initialWakeOpts: MountWakeWordOptions =
    typeof options.wakeWord === 'object' && options.wakeWord !== null ? options.wakeWord : {};
  if (!WakeWordListener.isSupported(initialWakeOpts.recognitionCtor)) {
    wakeWordItem.hidden = true;
  }
  const menuStopItem = menuItem('Arrêter', () => {
    closeMenu();
    guide.disconnect();
  });
  menuStopItem.hidden = true;
  document.addEventListener('pointerdown', (e) => {
    if (!menu.classList.contains('is-open')) return;
    const t = e.target as Node | null;
    if (t && (menu.contains(t) || moreBtn.contains(t))) return;
    closeMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeMenu();
      if (isDesktop()) drawer.classList.remove('is-open', 'is-writing');
    }
  });

  moreBtn.addEventListener('click', () => {
    if (isDesktop()) {
      if (drawer.classList.contains('is-open')) {
        drawer.classList.remove('is-open', 'is-writing');
        closeMenu();
        return;
      }
      const open = menu.classList.toggle('is-open');
      moreBtn.classList.toggle('is-active', open);
      moreBtn.setAttribute('aria-expanded', String(open));
      return;
    }
    const opened = drawer.classList.toggle('is-open');
    if (!opened) drawer.classList.remove('is-writing');
    moreBtn.classList.toggle('is-active', opened);
    if (opened && !isPhone) input.focus();
  });

  const taskChip = document.createElement('div');
  taskChip.className = 'oc-hud-task-chip';
  const taskDot = document.createElement('span');
  taskDot.className = 'oc-hud-task-dot';
  const taskText = document.createElement('span');
  taskChip.append(taskDot, taskText);
  let taskChipHideTimer: ReturnType<typeof setTimeout> | null = null;
  const setTaskDot = (kind: string | null, status = '', tip = '') => {
    talkTaskDot.classList.toggle('is-visible', kind !== null);
    if (kind === null) {
      talkBtn.removeAttribute('title');
      return;
    }
    talkTaskDot.setAttribute('data-kind', kind);
    talkTaskDot.setAttribute('data-status', status);
    talkBtn.title = tip;
  };

  bar.append(talkBtn, videoBtn, stopBtn, wbBtn, moreBtn, phoneCaption);
  hudRoot.append(captionEl, taskChip, modeChip, drawer, menu, bar);
  document.body.appendChild(hudRoot);

  let wakeWordListener: WakeWordListener | null = null;
  const syncDisconnectedTalkLabel = () => {
    const wakeListening = wakeWordListener?.getState() === 'listening';
    talkBtn.setAttribute('data-wake', wakeListening ? 'listening' : 'off');
    if (guide.getState() === 'disconnected') {
      talkLabel.textContent = wakeListening ? 'Écoute…' : 'Parler';
    }
    wakeWordItem.setAttribute('aria-checked', String(Boolean(wakeWordListener?.isEnabled())));
  };

  const ensureWakeWordListener = (): WakeWordListener => {
    if (wakeWordListener) return wakeWordListener;
    wakeWordListener = new WakeWordListener({
      ...initialWakeOpts,
      onStateChange: (wState, detail) => {
        initialWakeOpts.onStateChange?.(wState, detail);
        syncDisconnectedTalkLabel();
      },
      onWake: (trigger) => {
        initialWakeOpts.onWake?.(trigger);
        if (initialWakeOpts.handleWake?.(trigger) === true) {
          return;
        }
        wakeWordListener?.pause();
        if (trigger.command) {
          showCaption(`LeClicky · « ${trigger.command} »`, 'normal', 4000);
          void guide.sendText(trigger.command);
        } else {
          showCaption('LeClicky — je t’écoute…', 'normal', 3000);
          guide.resumeAudioPlayback();
          const st = guide.getState();
          if (st === 'disconnected' || st === 'error') {
            void guide.connect({ autoStartTalking: guide.getMode() === 'toggle' });
          } else if (guide.getMode() === 'toggle' && st !== 'listening') {
            guide.startTalking();
          }
        }
      },
    });
    return wakeWordListener;
  };

  const setWakeWordEnabled = (enabled: boolean): boolean => {
    if (!enabled) {
      wakeWordListener?.stop();
      syncDisconnectedTalkLabel();
      return false;
    }
    const listener = ensureWakeWordListener();
    if (!listener.isSupported()) {
      syncDisconnectedTalkLabel();
      return false;
    }
    const started = listener.start();
    const st = guide.getState();
    if (started && st !== 'disconnected' && st !== 'error') {
      listener.pause();
    }
    syncDisconnectedTalkLabel();
    return started;
  };

  const guide = new WebRealtimeGuide({
    overlay,
    whiteboard,
    adapter: options.adapter,
    playbackPolicy: options.playbackPolicy,
    multimodal: options.multimodal,
    sessionEndpoint: options.sessionEndpoint,
    sessionHeaders: options.sessionHeaders,
    instructionsBuilder: options.instructionsBuilder,
    tasksEndpoint: options.tasksEndpoint,
    visualEndpoint: options.visualEndpoint,
    enableVisualCapture: options.enableVisualCapture,
    silentToolFirst: options.silentToolFirst ?? true,
    speakEndpoint: options.speakEndpoint,
    mode: options.mode ?? 'toggle',
    voice: options.voice,
    noiseReduction: options.noiseReduction,
    getRoute: options.getRoute,
    onNavigate: options.onNavigate,
    resolveRoute: options.resolveRoute,
    onAfterNavigate: options.onAfterNavigate,
    toolFilter: options.toolFilter,
    disableLegacyWhiteboardTools: options.disableLegacyWhiteboardTools,
    onSaveVoiceNote: options.onSaveVoiceNote,
    extraInstructions: options.extraInstructions,
    extraTools: options.extraTools,
    onExtraTool: options.onExtraTool,
    forceToolFor: options.forceToolFor,
    personId: options.personId,
    onStateChange: (state, detail) => {
      options.onStateChange?.(state, detail);
      talkBtn.setAttribute('data-state', state);
      phoneCaption.textContent =
        state === 'listening' ? 'Je t’écoute' : state === 'thinking' ? 'Je regarde…' : state === 'speaking' ? 'Je réponds…' : state === 'connecting' ? 'Connexion…' : '';
      const connected = state !== 'disconnected' && state !== 'error';
      stopBtn.classList.toggle('is-visible', connected);
      menuStopItem.hidden = !connected;
      modeChip.classList.toggle('is-visible', connected && state !== 'connecting');

      // Prevent SpeechRecognition from colliding with WebRTC microphone while session is live
      if (wakeWordListener?.isEnabled()) {
        if (connected) {
          wakeWordListener.pause();
        } else {
          wakeWordListener.resume();
        }
      }

      if (state === 'disconnected') {
        talkLabel.textContent = wakeWordListener?.getState() === 'listening' ? 'Écoute…' : 'Parler';
      } else if (state === 'connecting') {
        talkLabel.textContent = 'Connexion…';
      } else if (state === 'listening') {
        talkLabel.textContent = 'Je t’écoute…';
      } else if (state === 'thinking') {
        talkLabel.textContent = 'Je réfléchis…';
      } else if (state === 'speaking') {
        talkLabel.textContent = 'Je parle…';
      } else if (state === 'idle') {
        talkLabel.textContent = 'Parler';
      } else if (state === 'error') {
        talkLabel.textContent = 'Réessayer le micro';
        if (detail) showCaption(detail, 'error', 9000);
      }
    },
    onLog: (entry) => {
      options.onLog?.(entry);
      if (entry.role === 'assistant') {
        showCaption(entry.text, 'normal', 9000);
      } else if (
        entry.role === 'system' &&
        (entry.text.includes('Audio bloqué') || entry.text.includes('Réseau instable') || entry.text.includes('rétablie'))
      ) {
        showCaption(entry.text, 'normal', 5000);
      }
    },
    onMetrics: (m) => {
      options.onMetrics?.(m);
      const pills: string[] = [];
      if (typeof m.connectMs === 'number') pills.push(`WebRTC ${m.connectMs} ms`);
      if (typeof m.lastFirstAudioMs === 'number') pills.push(`1er audio ${m.lastFirstAudioMs} ms`);
      if (m.lastToolName && typeof m.lastToolMs === 'number') pills.push(`${m.lastToolName} ${m.lastToolMs} ms`);
      if (typeof m.lastImageBytes === 'number') pills.push(`Vision ${Math.round(m.lastImageBytes / 1024)} Ko`);
      pills.push(m.isMobileViewport ? 'Vue iPhone' : 'Vue PC');
      metricsEl.innerHTML = pills.map((p) => `<span class="oc-hud-metric-pill">${escapeHtml(p)}</span>`).join('');
    },
    onTasksChange: (tasks) => {
      if (taskChipHideTimer) {
        clearTimeout(taskChipHideTimer);
        taskChipHideTimer = null;
      }
      const running = tasks.filter((t) => t.status === 'running' || t.status === 'queued');
      if (running.length > 0) {
        const cur = running[0]!;
        const prefix = cur.kind === 'claude_code' ? 'Claude Code' : 'Recherche web';
        const extra = running.length > 1 ? ` (+${running.length - 1})` : '';
        taskChip.setAttribute('data-kind', cur.kind);
        taskChip.setAttribute('data-status', 'running');
        taskText.textContent = `${prefix} en cours${extra} : ${cur.title.slice(0, 38)}`;
        taskChip.classList.add('is-visible');
        setTaskDot(cur.kind, 'running', `${prefix} en cours${extra} : ${cur.title.slice(0, 60)}`);
        return;
      }
      const latest = tasks[0];
      if (latest && Date.now() - latest.updatedAt < 6000) {
        const prefix = latest.kind === 'claude_code' ? 'Claude Code' : 'Recherche web';
        taskChip.setAttribute('data-kind', latest.kind);
        taskChip.setAttribute('data-status', latest.status);
        taskText.textContent =
          latest.status === 'completed'
            ? `✓ ${prefix} terminé`
            : `⚠ ${prefix} en échec`;
        taskChip.classList.add('is-visible');
        setTaskDot(latest.kind, latest.status, latest.status === 'completed' ? `${prefix} terminé` : `${prefix} en échec`);
        taskChipHideTimer = setTimeout(() => {
          taskChip.classList.remove('is-visible');
          setTaskDot(null);
        }, 4000);
      } else {
        taskChip.classList.remove('is-visible');
        setTaskDot(null);
      }
    },
    onMicLevel: (level) => {
      options.onMicLevel?.(level);
      const scale = 1 + Math.min(0.65, level * 0.9);
      pulseDot.style.transform = `scale(${scale.toFixed(2)})`;
    },
  });

  // Sync mode switcher buttons & floating quick chip
  const updateModeUi = (mode: VoiceMode) => {
    handsFreeBtn.classList.toggle('is-active', mode === 'hands-free');
    toggleBtn.classList.toggle('is-active', mode === 'toggle');
    handsFreeItem.setAttribute('aria-checked', String(mode === 'hands-free'));
    modeChip.innerHTML =
      mode === 'toggle'
        ? `Micro : <strong>Appuyer (anti-bruit)</strong> · Passer en mains libres`
        : `Micro : <strong>Mains libres</strong> · Passer en Appuyer`;
  };
  updateModeUi(guide.getMode());

  handsFreeBtn.addEventListener('click', () => {
    guide.setMode('hands-free');
    updateModeUi('hands-free');
    showCaption('Mode Mains libres activé (filtre anti-bruit + anti-écho).', 'normal', 3200);
  });
  toggleBtn.addEventListener('click', () => {
    guide.setMode('toggle');
    updateModeUi('toggle');
    showCaption('Mode Appuyer activé — le bruit ambiant ne coupe plus la voix.', 'normal', 3200);
  });
  modeChip.addEventListener('click', () => {
    const next: VoiceMode = guide.getMode() === 'toggle' ? 'hands-free' : 'toggle';
    guide.setMode(next);
    updateModeUi(next);
    showCaption(
      next === 'toggle'
        ? 'Mode Appuyer activé — idéal en salle bruyante.'
        : 'Mode Mains libres activé (anti-bruit + anti-écho).',
      'normal',
      3200,
    );
  });

  const triggerToggleVoice = () => {
    guide.resumeAudioPlayback();
    const st = guide.getState();
    if (st === 'disconnected' || st === 'error') {
      void guide.connect({ autoStartTalking: guide.getMode() === 'toggle' });
      return;
    }
    if (st === 'connecting') return;

    if (guide.getMode() === 'toggle') {
      if (st === 'listening') {
        guide.stopTalking();
      } else {
        guide.startTalking();
      }
    } else {
      if (st === 'speaking' || st === 'thinking') {
        guide.interrupt();
        showCaption('Interrompu — je t’écoute.', 'normal', 2500);
      } else {
        guide.disconnect();
      }
    }
  };

  // Primary talk button (direct click handler for iOS Safari getUserMedia / audio unlock!)
  talkBtn.addEventListener('click', () => {
    guide.resumeAudioPlayback();
    const st = guide.getState();
    if (st === 'disconnected' || st === 'error') {
      void guide.connect({ autoStartTalking: guide.getMode() === 'toggle' });
      return;
    }
    if (st === 'connecting') return;

    if (guide.getMode() === 'toggle') {
      if (st === 'listening') {
        guide.stopTalking();
      } else {
        guide.startTalking();
      }
    } else {
      if (st === 'speaking' || st === 'thinking') {
        guide.interrupt();
        showCaption('Interrompu — je vous écoute.', 'normal', 2500);
      } else {
        showCaption('Mains libres actif (anti-bruit) — parlez, ou passez en mode Appuyer.', 'normal', 3200);
      }
    }
  });

  stopBtn.addEventListener('click', () => {
    guide.disconnect();
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const txt = input.value.trim();
    if (!txt) return;
    input.value = '';
    void guide.sendText(txt);
  });

  // K1 desktop: keep the dock 12 px above the chat composer; bottom right with 20 px margins otherwise.
  let placeRaf = 0;
  const placeDock = () => {
    placeRaf = 0;
    if (!isDesktop()) {
      hudRoot.style.removeProperty('bottom');
      return;
    }
    const composer = document.querySelector<HTMLElement>('[data-anchor="chat-composer"]');
    const r = composer?.getBoundingClientRect();
    const visible = r && r.width > 0 && r.height > 0 && r.top < window.innerHeight && r.bottom > 0;
    const bottom = visible ? Math.max(20, Math.round(window.innerHeight - r.top + 12)) : 20;
    hudRoot.style.bottom = `${bottom}px`;
  };
  const schedulePlace = () => {
    if (!placeRaf) placeRaf = requestAnimationFrame(placeDock);
  };
  window.addEventListener('resize', schedulePlace);
  window.addEventListener('scroll', schedulePlace, true);
  const placeObserver = typeof MutationObserver !== 'undefined' ? new MutationObserver(schedulePlace) : null;
  placeObserver?.observe(document.body, { childList: true, subtree: true });
  const placeTimer = setInterval(schedulePlace, 1000);
  placeDock();

  const setHidden = (hidden: boolean) => {
    hudRoot.hidden = hidden;
    hudRoot.style.display = hidden ? 'none' : '';
    if (hidden) {
      closeMenu();
      drawer.classList.remove('is-open', 'is-writing');
      moreBtn.classList.remove('is-active');
      whiteboard.close();
      guide.getChoreographer().clear();
      overlay.clear();
      if (guide.getState() !== 'disconnected') {
        guide.disconnect();
      }
    } else {
      schedulePlace();
    }
  };

  if (options.headlessDock) {
    hudRoot.hidden = true;
    hudRoot.style.display = 'none';
  }

  const autoStartWake =
    options.wakeWord === true ||
    (typeof options.wakeWord === 'object' && options.wakeWord !== null && options.wakeWord.autoStart !== false);
  if (autoStartWake) {
    setWakeWordEnabled(true);
  }

  return {
    overlay,
    whiteboard,
    guide,
    choreographer: guide.getChoreographer(),
    get wakeWord() {
      return wakeWordListener;
    },
    setWakeWordEnabled,
    runTool: (name, args) => guide.invokeTool(name, args),
    doSteps: (args) => guide.doSteps(args),
    notifyRouteChange: (route?: string) => {
      guide.getChoreographer().clear();
      overlay.clear();
      guide.notifyRouteChange(route);
    },
    updatePageContext: (contextText: string, label?: string) => guide.updatePageContext(contextText, label),
    toggleVoice: triggerToggleVoice,
    startVoice: () => {
      guide.resumeAudioPlayback();
      const st = guide.getState();
      if (st === 'disconnected' || st === 'error') {
        void guide.connect({ autoStartTalking: guide.getMode() === 'toggle' });
      } else if (guide.getMode() === 'toggle' && st !== 'listening') {
        guide.startTalking();
      }
    },
    stopVoice: () => {
      guide.disconnect();
    },
    sendText: (text: string) => {
      const clean = text.trim();
      if (clean) void guide.sendText(clean);
    },
    getState: () => guide.getState(),
    setHidden,
    setDockHidden: (hidden) => { hudRoot.style.display = hidden ? 'none' : ''; },
    destroy: () => {
      if (captionTimer) clearTimeout(captionTimer);
      if (taskChipHideTimer) clearTimeout(taskChipHideTimer);
      if (placeRaf) cancelAnimationFrame(placeRaf);
      clearInterval(placeTimer);
      placeObserver?.disconnect();
      window.removeEventListener('resize', schedulePlace);
      window.removeEventListener('scroll', schedulePlace, true);
      wakeWordListener?.destroy();
      wakeWordListener = null;
      guide.destroy();
      whiteboard.destroy();
      overlay.destroy();
      hudRoot.remove();
    },
  };
}

// LeClicky SDK top-level convenience exports
export * from './adapter.js';
export { RealtimeCropChannel } from './crop-channel.js';
export type { AsyncTaskManagerOptions, FollowRunOptions, RunTerminalSnapshot } from './async-tasks.js';
export { UserDraw, polygonHitsRect, selectionBounds } from './user-draw.js';
export * from './video-turn.js';
export {
  VideoAR, VideoSceneFence, computeSceneDelta, estimateSceneShift, sampleVideoKeyframes, captureTurnPhoto,
  fitTurnFrameForDataChannel, normalizeVideoPoint, projectVideoPoint, readVideoMarks, videoContentRect,
  type VideoAROptions, type VideoMark, type VideoMarkAccent, type SceneFrame, type KeyframeSamplerOptions,
  type KeyframeSamplerStats, type TurnPhotoOptions, type TurnPhotoCapture,
} from './video-ar.js';
export {
  DEFAULT_TRACK_WIDTH,
  DEFAULT_TRACK_HEIGHT,
  DEFAULT_PATCH_SIZE,
  MultiObjectTracker,
  rgbaToTrackingFrame,
  downsampleLuma,
  readTrackingFrame,
  type TrackingFrame,
  type TrackTargetInput,
  type ObjectTrackerOptions,
  type TrackedObjectState,
} from './object-tracker.js';
export { encodeCanvasJpeg } from './screen-capture.js';
export {
  allowsDirectGuideResponse,
  conversationalReply,
  playVerifiedText,
  stopVerifiedSpeech,
  type VerifiedSpeechOptions,
  primeVerifiedAudio,
  rdvReviewAction,
  VERIFICATION_UNAVAILABLE,
  NOT_FOUND_IN_RECORD,
  splitSpeechChunks,
} from './speech.js';

export { buildGenericGuideInstructions } from './realtime-guide.js';

export {
  escapeFlowXml,
  layoutAnimatedFlow,
  renderAnimatedFlowSvg,
  mountAnimatedFlow,
  type AnimatedFlowAccent,
  type AnimatedFlowLayout,
  type AnimatedFlowNode,
  type AnimatedFlowEdge,
  type AnimatedFlowStep,
  type AnimatedFlowSpec,
  type LayoutNode,
  type LayoutEdge,
  type LayoutGroup,
  type AnimatedFlowLayoutResult,
  type AnimatedFlowRenderOptions,
  type AnimatedFlowController,
} from './animated-diagram.js';
export {
  rotatePoint3D,
  projectPoint3D,
  buildBoxFaces,
  sortFacesByDepth,
  renderScene3DToSvg,
  mountInteractiveScene3D,
  type Vec3,
  type Scene3DObjectKind,
  type Scene3DCamera,
  type Scene3DPreset,
  type Scene3DObject,
  type Scene3DSpec,
  type ProjectionOptions,
  type ProjectedPoint3D,
  type Face3D,
  type BoxFaceOptions,
  type Scene3DSvgOptions,
  type Scene3DCameraState,
  type Scene3DController,
} from './scene-3d.js';
export {
  VisualDirector,
  isSameOriginEndpoint,
  formatVisualSnapshotForContext,
  type VisualDirectorOptions,
  type VisualDirectorSessionState,
  type VisualInvalidationReason,
  type RequestVisualAck,
  type RequestVisualError,
} from './visual-director.js';
export {
  VISUAL_DIRECTOR_TOOLS,
  VISUAL_DIRECTOR_TOOL_NAMES,
  parseVisualBriefToolArgs,
  parseVisualControlToolArgs,
} from './visual-tools.js';
export {
  SANDBOX_CSP,
  buildSandboxSrcdoc,
  mountInteractiveSandbox,
  type SandboxTheme,
  type SandboxController,
  type SandboxMountOptions,
} from './sandbox.js';
export {
  escapeSketchXml,
  sketchLinePath,
  sketchRectPath,
  sketchArrowPath,
  renderDoodleIcon,
  renderSketchBoardSvg,
  mountSketchBoard,
  type SketchAccent,
  type SketchBeat,
  type SketchBoardSpec,
  type SketchIcon,
  type SketchLayout,
  type SketchTableRow,
  type SketchRenderOptions,
  type SketchBoardController,
} from './sketch-board.js';
export * from './multimodal-router.js';
