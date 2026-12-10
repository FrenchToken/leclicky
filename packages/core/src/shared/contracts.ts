// OpenClicky V1 contracts — copied verbatim from docs/SPEC.md §E.
// These names and fields are frozen (D1–D17). Workers import them; nobody redefines them.
// To change a contract, change docs/debate/round-3-convergence.md and SPEC §E first.
/// <reference types="node" />

// ── Geometry ─────────────────────────────────────────────
export interface GlobalPoint { x: number; y: number }                       // GlobalPt
export interface GlobalRect { x: number; y: number; width: number; height: number }
export interface NormBox { x1: number; y1: number; x2: number; y2: number } // Norm1000
export interface NormPoint { x: number; y: number }
export type BboxConvention = 'xyxy-norm1000' | 'xywh-norm1000' | 'yxyx-norm1000' | 'xyxy-abs-px' | 'xyxy-rel01';

export interface DisplayInfo { id: string; bounds: GlobalRect; workArea: GlobalRect; scaleFactor: number; primary: boolean }

export interface CoordinateFrame {
  frameId: string;
  displayId: string;
  captureRectGlobalPt: GlobalRect;      // what the image covers, in GlobalPt
  imageSizePx: { width: number; height: number };
  scaleFactor: number;                  // informational; never multiplies Norm1000
}

export interface ViewportMapping {
  originGlobalPt: GlobalPoint;
  originSource: 'ax' | 'fiducial' | 'formula';
  pageZoom: number;                     // DIP per CSS px (per axis if measured)
  pageZoomY?: number;
  visualViewport: { offsetLeft: number; offsetTop: number; scale: number };
  computedAtMs: number;
  verified: boolean;                    // true only with ax or fiducial
}

// ── Context ──────────────────────────────────────────────
export type ContextMode = 'dom' | 'screen';

export interface DomNodeBox {
  nodeRef: string;                      // stable within a snapshot (e.g. "n12")
  role: string; tag: string; text: string;  // text ≤ 120 chars, redacted
  cssRect: GlobalRect;                  // in CssPx (same shape)
  globalRect: GlobalRect; normBox: NormBox; interactive: boolean;
}

export interface ContextSnapshot {
  snapshotId: string; frameId: string; capturedAtMs: number; mode: ContextMode;
  frame: CoordinateFrame;
  imagePng?: Buffer;                    // never sent to a renderer; never logged unless logger on
  imageSha256?: string;
  overlayMarksVisible: 0;               // D5: model frames never contain our marks
  app?: { name: string; bundleId?: string; windowTitle?: string };
  url?: string; title?: string;
  viewport?: ViewportMapping;           // DOM mode only
  domNodes?: DomNodeBox[];              // DOM mode only, interactive + text nodes, capped at 400
  axSummary?: Array<{ role: string; title?: string; globalRect?: GlobalRect }>;
}

export interface ContextProvider {
  readonly id: string;
  readonly mode: ContextMode;
  isAvailable(): Promise<boolean>;
  capture(opts?: { includeImage?: boolean }): Promise<ContextSnapshot>;
}

export interface CaptureSource {           // screen-only image sources
  readonly id: 'desktop-capturer' | 'native-helper' | 'test-surface';
  capture(displayId?: string): Promise<{ png: Buffer; frame: CoordinateFrame }>;
}

// ── Grounding ────────────────────────────────────────────
export interface GroundingRequest {
  jobId: string; epoch: number; task: 'locate' | 'reason';
  prompt: string;                       // natural-language target or question
  domText?: string;                     // exact visible text hint from the model
  snapshot: ContextSnapshot;
}
export interface GroundedTarget {
  label: string; normBox: NormBox; globalRect: GlobalRect;
  source: 'dom' | 'vision' | 'ax' | 'mock'; nodeRef?: string; confidence?: number;
}
export interface GroundingResult {
  jobId: string; targets: GroundedTarget[]; answerText?: string;
  rawModelOutput?: string; latencyMs: number; providerId: string; model: string;
}
export interface VisionGrounder {
  readonly id: string;
  readonly bboxConvention: BboxConvention;
  ground(req: GroundingRequest, signal: AbortSignal): Promise<GroundingResult>;
}

// ── Overlay commands (D10) ───────────────────────────────
export type Ink = 'tutor' | 'user' | 'marker';
export type Precision = 'coarse' | 'precise';
interface OverlayBase {
  id: string; turnEpoch: number; frameId: string;
  ink: Ink; precision: Precision; emphasis?: 'normal' | 'strong';
  label?: string; delayMs?: number; createdAtMs: number;
  confidence?: number;                  // logger only, never changes the look
}
export type OverlayCommand =
  | (OverlayBase & { kind: 'circle'; rect: GlobalRect })
  | (OverlayBase & { kind: 'highlight'; rects: GlobalRect[] })
  | (OverlayBase & { kind: 'arrow'; from: GlobalPoint; to: GlobalPoint })
  | (OverlayBase & { kind: 'pointer'; at: GlobalPoint })
  | (OverlayBase & { kind: 'path'; points: GlobalPoint[] })
  | (OverlayBase & { kind: 'label'; anchor: GlobalPoint; text: string })
  | (OverlayBase & { kind: 'spotlight'; rect: GlobalRect })          // reserved: V1 renders as highlight
  | { kind: 'clear'; id: string; turnEpoch: number; ids?: string[]; createdAtMs: number };

// What main sends to one overlay window (already split per display)
export interface OverlayRenderMessage {
  type: 'draw' | 'clear' | 'dim' | 'undim' | 'finish-drawing' | 'linger-start' | 'linger-pause' | 'opacity';
  displayOrigin: GlobalPoint;           // subtract to get OverlayLocal
  commands?: OverlayCommand[]; ids?: string[]; value?: number; reducedMotion?: boolean;
}

// ── Planner ──────────────────────────────────────────────
export type DrawAction = 'point_at' | 'circle' | 'highlight' | 'draw_arrow' | 'add_label' | 'freehand' | 'clear_marks';
export interface DrawingIntent {
  epoch: number; action: DrawAction; targets: GroundedTarget[];
  label?: string; text?: string; emphasis?: 'normal' | 'strong';
}
export interface DrawingPlanner {
  readonly id: string;
  plan(intent: DrawingIntent, snapshot: ContextSnapshot): OverlayCommand[];
}

// ── Voice ────────────────────────────────────────────────
export type VoiceMode = 'toggle' | 'hands-free';
export interface VoiceCapabilities {
  duplex: boolean; vad: 'server' | 'local' | 'none'; toolCalls: boolean;
  audioIn: 'webrtc' | 'pcm16-24k' | 'pcm16-16k' | 'none'; audioOut: 'webrtc' | 'pcm16-24k' | 'none';
  truncation: boolean;
}
export interface ToolSpec { name: string; description: string; parameters: Record<string, unknown> }
export interface VoiceSessionConfig { model: string; voice?: string; instructions: string; mode: VoiceMode; tools: ToolSpec[] }

export type VoiceEvent =
  | { type: 'session.ready'; tsMs: number }
  | { type: 'user.speech_started'; tsMs: number }
  | { type: 'user.speech_stopped'; tsMs: number }
  | { type: 'user.transcript'; text: string; final: boolean; tsMs: number }
  | { type: 'assistant.audio_started'; itemId: string; tsMs: number }
  | { type: 'assistant.text_delta'; itemId: string; delta: string; tsMs: number }
  | { type: 'assistant.tool_call'; callId: string; name: string; args: Record<string, unknown>; tsMs: number }
  | { type: 'assistant.audio_done'; itemId: string; tsMs: number }       // playback drained → speaking→idle
  | { type: 'assistant.response_done'; itemId: string; status: 'completed' | 'cancelled'; tsMs: number }
  | { type: 'error'; code: string; message: string; recoverable: boolean; tsMs: number };

export interface VoiceProvider {
  readonly id: string;
  readonly capabilities: VoiceCapabilities;
  connect(config: VoiceSessionConfig): Promise<void>;
  disconnect(): Promise<void>;
  startTalking(): Promise<void>;          // toggle on (PTT start)
  stopTalking(): Promise<void>;           // toggle off → commit the user turn
  sendToolOutput(callId: string, output: Record<string, unknown>, opts?: { triggerResponse?: boolean }): Promise<void>;
  sendText(text: string): Promise<void>;  // "Type instead"
  interrupt(p: { itemId?: string; playedMs: number }): Promise<void>;
  speakAck?(text: string): Promise<void>; // D8: optional short out-of-band spoken ack when thinking > 1.2 s
  onEvent(listener: (e: VoiceEvent) => void): () => void;
}

// ── HUD (D7) ─────────────────────────────────────────────
export interface HudModel {
  phase: 'idle' | 'listening' | 'thinking' | 'speaking' | 'error';
  voiceMode: VoiceMode; contextMode: ContextMode | 'none';
  egress: 'mock' | 'local' | 'cloud';   // where pixels and audio go
  profile: string; providers: { voice: string; grounder: string; planner: string };
  hotkey: 'toggle' | 'hold'; loggerOn: boolean; marksVisible: number;
  permissions: { screen: PermissionState; accessibility: PermissionState; microphone: PermissionState };
  lastExport?: { path: string; atMs: number }; error?: { code: string; message: string };
  transcriptTail?: string;              // last user/assistant line, ≤ 80 chars
}
export type PermissionState = 'granted' | 'denied' | 'not-determined' | 'unavailable';

// ── Session, logger, export (D14, D15) ───────────────────
export type TrajectoryKind =
  | 'session_start' | 'context_snapshot' | 'user_utterance' | 'model_output' | 'tool_call'
  | 'grounding_result' | 'overlay_command' | 'barge_in' | 'latency' | 'feedback' | 'provider_swap' | 'session_end';
export interface TrajectoryEvent {
  schemaVersion: 1; sessionId: string; seq: number; tsMs: number; epoch: number;
  kind: TrajectoryKind; payload: Record<string, unknown>;
  snapshotRef?: { snapshotId: string; frameId: string; imageSha256?: string; mode: ContextMode };
}
export interface TrajectoryLogger { readonly enabled: boolean; append(e: TrajectoryEvent): void; flush(): Promise<void> }

export interface ExportResult { bundleDir: string; manifestPath: string; sessionId: string; fileCount: number; valid: true }
export interface MasterBoardExporter { exportSession(sessionId: string, outDir?: string): Promise<ExportResult> }
export interface MasterBoardBridge {   // V2 live sync; V1: disabled, dryRun writes the request it would send
  readonly enabled: boolean;
  ping(): Promise<{ reachable: boolean }>;
  sync(bundle: ExportResult, opts?: { dryRun?: boolean }): Promise<{ status: 'disabled' | 'dry-run' | 'sent'; requestPath?: string }>;
}

// ── Native bridge (D2) ───────────────────────────────────
export type Native<T> = { status: 'ok'; value: T } | { status: 'unavailable'; reason: string };
export interface NativeHostBridge {
  available(): boolean;
  axWebAreaFrame(pid: number): Promise<Native<GlobalRect>>;
  axSummary(): Promise<Native<Array<{ role: string; title?: string; globalRect?: GlobalRect }>>>;
  frontmostApp(): Promise<Native<{ name: string; bundleId: string; pid: number }>>;
  captureDisplay(displayId: string, excludeOwnWindows: true): Promise<Native<{ png: Buffer; frame: CoordinateFrame }>>;
  permissions(): Promise<Native<{ screen: PermissionState; accessibility: PermissionState }>>;
}

// ── Derived helpers (not part of the frozen list; pure aliases of the types above) ──
export type OverlayClearCommand = Extract<OverlayCommand, { kind: 'clear' }>;
export type OverlayDrawCommand = Exclude<OverlayCommand, { kind: 'clear' }>;
export type OverlayCommandKind = OverlayCommand['kind'];
export type OverlayRenderMessageType = OverlayRenderMessage['type'];
export type VoiceEventType = VoiceEvent['type'];
