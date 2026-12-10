export type MultimodalTier = 'realtime' | 'vlm' | 'deep';
export type PlaybackPolicy = 'native' | 'hostApproved';

export interface TurnBinding {
  sessionGen: number;
  turnGen: number;
  subjectId?: string;
  threadId?: string;
  frameId?: string | number;
  sceneSignature?: Uint8Array;
}

export interface ToolReceipt {
  status: 'queued' | 'running' | 'completed' | 'failed' | 'rejected';
  tier: MultimodalTier;
  jobId?: string;
  idempotencyKey?: string;
  spokenAck?: string;
  data?: Record<string, unknown>;
  error?: string;
}

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'stale';

export interface JobEvent<T = unknown> {
  jobId: string;
  callId?: string;
  toolName: string;
  tier: MultimodalTier;
  status: JobStatus;
  label?: string;
  binding: TurnBinding;
  startedAt: number;
  updatedAt: number;
  durationMs?: number;
  result?: T;
  spokenSummary?: string;
  error?: string;
  idempotencyKey?: string;
}

export interface ApprovedUtterance {
  id?: string;
  text: string;
  clipId?: string;
  priority?: 'immediate' | 'normal' | 'background';
  binding: TurnBinding;
  source?: string;
  allowInterrupt?: boolean;
}

export interface RouterMetrics {
  tier1ReceiptMs?: number;
  firstAudioMs?: number;
  activeJobs: number;
  droppedStaleJobs: number;
  responseRetries: number;
}
