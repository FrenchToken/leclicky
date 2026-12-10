// Every IPC channel name between main and the renderers. Browser-safe (no imports).
// Direction: M→R = main sends (webContents.send), R→M = renderer sends (ipcRenderer.send),
// invoke = renderer calls ipcRenderer.invoke and main answers with ipcMain.handle.
// Workers may add channels here; never rename one that is in use.

export const IPC = {
  overlay: {
    /** M→R: OverlayRenderMessage (draw, clear, dim, undim, finish-drawing, linger-*, opacity). */
    render: 'overlay:render',
    /** R→M: overlay renderer loaded and listening ({ displayId }). */
    ready: 'overlay:ready',
    /** R→M: ack after an `opacity` message was applied (D5: opacity 0 → ack → capture). */
    opacityAck: 'overlay:opacity-ack',
    /** R→M: a mark finished or faded ({ id, state }), for marksVisible and the logger. */
    markState: 'overlay:mark-state',
    /** invoke (main → renderer via executeJavaScript or R→M reply): live SVG geometry per mark. */
    geometry: 'overlay:geometry',
  },
  hud: {
    /** M→R: HudModel (pushed by main only, D7). */
    model: 'hud:model',
    /** R→M: HudAction (button clicks in the pill). */
    action: 'hud:action',
    /** R→M: HUD renderer ready. */
    ready: 'hud:ready',
    /** R→M: request expand / collapse ({ expanded: boolean }). */
    setExpanded: 'hud:set-expanded',
    /** M→R: toast ({ text, path? }) e.g. after export. */
    toast: 'hud:toast',
    /** M→R: HudExtras (fields outside the frozen HudModel: origin note, disabled profiles, hotkey failures…). */
    extras: 'hud:extras',
    /** R→M: drag by the grip ({ phase: 'start' | 'move' | 'end', screenX, screenY }). */
    drag: 'hud:drag',
  },
  voice: {
    /** M→R (audio renderer): control messages (connect with ephemeral secret, start/stop, interrupt, tool output, text). */
    toAudio: 'voice:to-audio',
    /** R→M (audio renderer): VoiceEvent relayed from the oai-events data channel, plus mic level. */
    fromAudio: 'voice:from-audio',
    /** R→M: audio renderer ready. */
    audioReady: 'voice:audio-ready',
  },
  typeInstead: {
    /** R→M: { text } typed by the user instead of speaking. */
    submit: 'type-instead:submit',
    /** R→M: close the window. */
    close: 'type-instead:close',
  },
  onboarding: {
    /** M→R: onboarding state (step, permissions). */
    state: 'onboarding:state',
    /** R→M: { action: 'next' | 'open-settings' | 'skip' | 'done', permission? }. */
    action: 'onboarding:action',
    /** R→M: the demo button's rect in window CSS px ({ x, y, width, height }), so main can circle it. */
    demoTarget: 'onboarding:demo-target',
  },
  testSurface: {
    /** M→R: { fixture: string (file URL or path) } image to show. */
    show: 'test-surface:show',
    /** R→M: image loaded ({ width, height }). */
    ready: 'test-surface:ready',
  },
  test: {
    /** invoke: renderer-side state dump for the test hooks (OPENCLICKY_TEST=1 only). */
    rendererState: 'test:renderer-state',
  },
} as const;

type Leaves<T> = T extends string ? T : { [K in keyof T]: Leaves<T[K]> }[keyof T];
export type IpcChannel = Leaves<typeof IPC>;

/** Flat list, used by the preload allow-list. */
export const ALL_IPC_CHANNELS: readonly IpcChannel[] = Object.values(IPC).flatMap(
  (group) => Object.values(group) as IpcChannel[],
);

export function isIpcChannel(name: string): name is IpcChannel {
  return (ALL_IPC_CHANNELS as readonly string[]).includes(name);
}

/** HUD → main actions (F.2 buttons and menu). */
export type HudAction =
  | { type: 'talk' }
  | { type: 'clear' }
  | { type: 'next-provider' }
  | { type: 'export' }
  | { type: 'type-instead' }
  | { type: 'open-guided-chrome'; url?: string }
  | { type: 'set-context-mode'; mode: 'dom' | 'screen' | 'auto' }
  | { type: 'set-voice-mode'; mode: 'toggle' | 'hands-free' }
  | { type: 'toggle-logger' }
  | { type: 'reveal-export'; path: string }
  | { type: 'stop' }
  | { type: 'toggle-visibility' }
  | { type: 'set-profile'; name: string };

/** HUD view data outside the frozen HudModel (sent on IPC.hud.extras). */
export interface HudExtras {
  /** DOM mode viewport origin came from the formula only (D4): show "origin unverified". */
  originUnverified: boolean;
  /** Short context detail, e.g. "localhost" or "diagram.png". */
  contextDetail?: string;
  /** Thinking for more than 1.2 s: show "Looking closely…". */
  thinkingSlow: boolean;
  /** Profiles with their availability (Provider button cycles the available ones). */
  profiles: Array<{ name: string; available: boolean; reason?: string }>;
  /** Profile requested but unavailable, with the reason (shown disabled). */
  disabledProfile?: { name: string; reason: string };
  /** Global shortcuts that failed to register. */
  hotkeyFailures: string[];
  /** Mic level 0..1 while listening (audio renderer), when known. */
  micLevel?: number;
  /** Overlay + HUD hidden by ⌃⌥O. */
  hidden: boolean;
}
