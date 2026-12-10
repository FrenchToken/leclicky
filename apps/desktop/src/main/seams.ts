// Structural views of the Worker B / C seams (docs/build/SEAMS.md) that the main process uses.
// The real modules (src/providers, src/context, src/export) satisfy these by shape; the orchestrator
// depends only on these, so its unit tests need no B/C code.
import type {
  ContextMode,
  ContextSnapshot,
  DrawingPlanner,
  GlobalRect,
  GroundedTarget,
  TrajectoryEvent,
  VisionGrounder,
  VoiceProvider,
} from '../shared/contracts';

/** Implemented by Worker A (window manager), used by Worker C's capture sources (D5). */
export interface OverlayCaptureControl {
  setOpacityAndWait(value: 0 | 1): Promise<void>;
  liveMarkBoxes(): GlobalRect[];
}

/** Implemented by Worker A (hidden audio window), used by Worker B's OpenAIRealtimeProvider. */
export interface AudioRendererBridge {
  send(msg: unknown): void;
  onMessage(cb: (msg: any) => void): () => void;
  ensureWindow(): Promise<void>;
}

export interface RecheckResult {
  status: 'same' | 'translated' | 'moved' | 'gone';
  target?: GroundedTarget;
}

/** The part of Worker C's ContextRouter the orchestrator needs. */
export interface ContextPort {
  mode(): Promise<ContextMode>;
  capture(): Promise<ContextSnapshot>;
  domGrounder(): VisionGrounder | null;
  recheck(target: GroundedTarget, snapshot: ContextSnapshot): Promise<RecheckResult>;
}

/** The part of Worker B's SessionRecord the orchestrator needs. */
export interface SessionRecordPort {
  /** Returns the full event (with seq) when the record assigns it. */
  append(e: Omit<TrajectoryEvent, 'seq' | 'schemaVersion' | 'sessionId'>): TrajectoryEvent | void;
  addCapture(frameId: string, png: Buffer): void;
  addTranscript(role: 'user' | 'assistant', text: string, tsMs: number): void;
}

export interface ProviderSetPort {
  voice: VoiceProvider;
  grounder: VisionGrounder;
  planner: DrawingPlanner;
  egress: 'mock' | 'local' | 'cloud';
  profile: string;
}
