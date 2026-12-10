// SessionRecord (D15, SEAMS.md).
// Always kept in memory so Export works even when the on-disk trajectory logger is off.
// Captures are capped in count and total bytes (oldest evicted first) so long sessions stay bounded.

import type { TrajectoryEvent } from '../shared/contracts';

export const DEFAULT_MAX_CAPTURES = 50;
export const DEFAULT_MAX_CAPTURE_BYTES = 64 * 1024 * 1024; // 64 MiB

export interface SessionRecordMeta {
  startedAtMs?: number;
  profile?: string;
  providers?: { voice: string; grounder: string; planner: string };
  maxCaptures?: number;
  maxCaptureBytes?: number;
}

export interface TranscriptEntry {
  role: 'user' | 'assistant';
  text: string;
  tsMs: number;
}

export interface SessionCounts {
  turns: number;
  commands: number;
  captures: number;
  bargeIns: number;
  droppedCaptures?: number;
}

export class SessionRecord {
  readonly sessionId: string;
  readonly startedAtMs: number;
  private _endedAtMs: number;
  private _profile: string;
  private _providers: { voice: string; grounder: string; planner: string };
  private readonly maxCaptures: number;
  private readonly maxCaptureBytes: number;

  private nextSeq = 0;
  private readonly events: TrajectoryEvent[] = [];
  private readonly captures = new Map<string, Buffer>();
  private captureBytes = 0;
  private _droppedCaptures = 0;
  private readonly transcript: TranscriptEntry[] = [];

  constructor(sessionId: string, meta: SessionRecordMeta = {}) {
    this.sessionId = sessionId;
    this.startedAtMs = meta.startedAtMs ?? Date.now();
    this._endedAtMs = this.startedAtMs;
    this._profile = meta.profile ?? 'mock-e2e';
    this._providers = meta.providers
      ? { ...meta.providers }
      : { voice: 'mock', grounder: 'mock', planner: 'default' };
    this.maxCaptures = meta.maxCaptures ?? DEFAULT_MAX_CAPTURES;
    this.maxCaptureBytes = meta.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE_BYTES;
  }

  get endedAtMs(): number {
    return this._endedAtMs;
  }

  get profile(): string {
    return this._profile;
  }

  get providers(): { voice: string; grounder: string; planner: string } {
    return { ...this._providers };
  }

  get droppedCaptures(): number {
    return this._droppedCaptures;
  }

  setProfile(profile: string, providers?: { voice: string; grounder: string; planner: string }): void {
    this._profile = profile;
    if (providers) this._providers = { ...providers };
  }

  append(e: Omit<TrajectoryEvent, 'seq' | 'schemaVersion' | 'sessionId'>): TrajectoryEvent {
    const full: TrajectoryEvent = {
      schemaVersion: 1,
      sessionId: this.sessionId,
      seq: this.nextSeq++,
      tsMs: e.tsMs,
      epoch: e.epoch,
      kind: e.kind,
      payload: e.payload,
      ...(e.snapshotRef ? { snapshotRef: { ...e.snapshotRef } } : {}),
    };
    this.events.push(full);
    if (e.tsMs > this._endedAtMs) this._endedAtMs = e.tsMs;
    return full;
  }

  addCapture(frameId: string, png: Buffer): void {
    const copy = Buffer.from(png);
    const existing = this.captures.get(frameId);
    if (existing) {
      this.captureBytes -= existing.length;
      this.captures.delete(frameId);
    }
    this.captures.set(frameId, copy);
    this.captureBytes += copy.length;
    while (
      this.captures.size > 1 &&
      (this.captures.size > this.maxCaptures || this.captureBytes > this.maxCaptureBytes)
    ) {
      const oldestKey = this.captures.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.captures.get(oldestKey);
      if (oldest) this.captureBytes -= oldest.length;
      this.captures.delete(oldestKey);
      this._droppedCaptures++;
    }
  }

  addTranscript(role: 'user' | 'assistant', text: string, tsMs: number): void {
    this.transcript.push({ role, text, tsMs });
    if (tsMs > this._endedAtMs) this._endedAtMs = tsMs;
  }

  getEvents(): readonly TrajectoryEvent[] {
    return this.events;
  }

  getCaptures(): ReadonlyMap<string, Buffer> {
    return this.captures;
  }

  getTranscript(): readonly TranscriptEntry[] {
    return this.transcript;
  }

  counts(): SessionCounts {
    let turns = 0;
    let commands = 0;
    let bargeIns = 0;
    for (const ev of this.events) {
      if (ev.kind === 'user_utterance') turns++;
      else if (ev.kind === 'overlay_command') commands++;
      else if (ev.kind === 'barge_in') bargeIns++;
    }
    if (turns === 0) {
      turns = this.transcript.filter((t) => t.role === 'user').length;
    }
    return {
      turns,
      commands,
      captures: this.captures.size,
      bargeIns,
      ...(this._droppedCaptures > 0 ? { droppedCaptures: this._droppedCaptures } : {}),
    };
  }
}
