import type { PlaybackPolicy } from '@leclicky/core/multimodal';
import type { RealtimeClientEvent } from '@leclicky/core/openai-events';

export const TURN_PHOTO_ACK_CAP_MS = 800;
export type TurnTrigger = 'start' | 'vad' | 'talk' | 'look' | 'text';
export type TurnPhotoResult = {
  id: string | null;
  captured: boolean;
  sent: boolean;
  acked?: boolean;
  capMs?: number;
};

export type TurnStats = {
  turnIndex: number;
  trigger: TurnTrigger;
  captured: number;
  sent: number;
  acked: number;
  totalCaptured: number;
  totalSent: number;
  totalAcked: number;
};

export type ResponseSpec = {
  beforeResponseEvents?: RealtimeClientEvent[];
  responseEvent: RealtimeClientEvent;
};

export type TurnGateDeps = {
  /** Check the signal immediately before sending a captured frame. */
  captureAndSendPhoto: (signal?: AbortSignal) => Promise<TurnPhotoResult>;
  emitResponse: (spec: ResponseSpec, opts: { hasPhoto: boolean; photoAcked: boolean; photoSent: boolean }) => void;
  onStats?: (stats: TurnStats) => void;
  capMs?: number;
  /** Time allowed for capture, encoding and sending, per attempt. Default 2500 ms. */
  captureDeadlineMs?: number;
};

class PhotoTurn {
  captureController?: AbortController;
  readonly earlyAcks = new Set<string>();
  photoId: string | null = null;
  capturePending = false;
  attempts = 0;
  captured = 0;
  sent = 0;
  acked = 0;
  ackCapMs: number;
  spec: ResponseSpec | null = null;
  responded = false;
  timer?: ReturnType<typeof setTimeout>;

  constructor(readonly index: number, readonly trigger: TurnTrigger, capMs: number) {
    this.ackCapMs = capMs;
  }
}

export class TurnGate {
  private turn: PhotoTurn | null = null;
  private sequence = 0;
  private totalCaptured = 0;
  private totalSent = 0;
  private totalAcked = 0;

  constructor(private readonly deps: TurnGateDeps) {}

  get currentTurnIndex(): number { return this.sequence; }

  get stats(): TurnStats { return this.getStats(); }

  getStats(): TurnStats {
    const t = this.turn;
    return {
      turnIndex: this.sequence, trigger: t?.trigger ?? 'start',
      captured: t?.captured ?? 0, sent: t?.sent ?? 0, acked: t?.acked ?? 0,
      totalCaptured: this.totalCaptured, totalSent: this.totalSent, totalAcked: this.totalAcked,
    };
  }

  beginTurn(trigger: TurnTrigger): number {
    this.reset();
    const turn = new PhotoTurn(++this.sequence, trigger, this.deps.capMs ?? TURN_PHOTO_ACK_CAP_MS);
    this.turn = turn;
    this.deps.onStats?.(this.stats);
    void this.capture(turn);
    return turn.index;
  }

  onItemAdded(itemId: string | undefined): void {
    const t = this.turn;
    if (!t || !itemId || t.acked) return;
    if (itemId === t.photoId) {
      this.acknowledge(t);
      this.deps.onStats?.(this.stats);
      this.advance(t);
    } else if (t.capturePending) {
      t.earlyAcks.add(itemId);
    }
  }

  requestResponse(spec: ResponseSpec, fallbackTrigger: TurnTrigger = 'vad'): void {
    if (!this.turn || this.turn.responded) this.beginTurn(fallbackTrigger);
    const t = this.turn!;
    if (t.spec) return;
    t.spec = spec;
    this.advance(t);
  }

  triggerAndRespond(trigger: TurnTrigger, spec: ResponseSpec): void {
    this.beginTurn(trigger);
    this.requestResponse(spec, trigger);
  }

  reset(): void {
    if (!this.turn) return;
    clearTimeout(this.turn.timer);
    this.turn.captureController?.abort();
    this.turn = null;
  }

  private acknowledge(t: PhotoTurn): void {
    t.acked++;
    this.totalAcked++;
  }

  private async capture(t: PhotoTurn): Promise<void> {
    t.attempts++;
    t.capturePending = true;
    const controller = new AbortController();
    t.captureController = controller;
    t.timer = setTimeout(() => {
      controller.abort();
      t.capturePending = false;
      t.earlyAcks.clear();
      if (t.spec) this.respond(t);
    }, this.deps.captureDeadlineMs ?? 2500);
    let result: TurnPhotoResult | undefined;
    try {
      result = await this.deps.captureAndSendPhoto(controller.signal);
    } catch { /* A failed capture can be retried once at the gate. */ }
    if (this.turn !== t || controller.signal.aborted) return;
    clearTimeout(t.timer);
    t.timer = undefined;
    t.capturePending = false;
    if (result?.captured) {
      t.captured++;
      this.totalCaptured++;
    }
    if (result?.sent && result.id) {
      t.sent++;
      this.totalSent++;
      t.photoId = result.id;
      t.ackCapMs = result.capMs ?? t.ackCapMs;
      if (result.acked || t.earlyAcks.has(result.id)) this.acknowledge(t);
    }
    t.earlyAcks.clear();
    this.deps.onStats?.(this.stats);
    this.advance(t);
  }

  private advance(t: PhotoTurn): void {
    if (this.turn !== t || !t.spec || t.responded || t.capturePending) return;
    if (t.photoId && !t.acked) {
      t.timer ??= setTimeout(() => this.respond(t), t.ackCapMs);
    } else if (!t.photoId && t.attempts < 2) {
      void this.capture(t);
    } else {
      this.respond(t);
    }
  }

  private respond(t: PhotoTurn): void {
    if (this.turn !== t || !t.spec || t.responded) return;
    clearTimeout(t.timer);
    t.responded = true;
    this.deps.emitResponse(t.spec, { hasPhoto: t.acked > 0, photoAcked: t.acked > 0, photoSent: t.sent > 0 });
  }
}

/** Record a frame only after send succeeds. Delete the ID returned by recordSent. */
export class SentFrameRing {
  private readonly ids: string[] = [];

  constructor(readonly keepCount = 3) {
    if (!Number.isSafeInteger(keepCount) || keepCount < 1) throw new RangeError('keepCount must be positive');
  }

  /** Preview the next eviction without changing retention. */
  nextEvictionId(): string | null {
    return this.ids.length === this.keepCount ? this.ids[0] : null;
  }

  recordSent(id: string): string | null {
    if (!id || this.ids.includes(id)) return null;
    this.ids.push(id);
    return this.ids.length > this.keepCount ? this.ids.shift()! : null;
  }
}

export function canSendDataChannel(
  dc: Pick<RTCDataChannel, 'readyState' | 'bufferedAmount'> | null | undefined,
  byteLength: number, maxBufferedBytes = 1_048_576,
): boolean {
  return dc?.readyState === 'open' && Number.isSafeInteger(byteLength) && byteLength >= 0 &&
    dc.bufferedAmount + byteLength <= maxBufferedBytes;
}

export class VideoResponseFence {
  activeResponseId: string | null = null;
  readonly retiredResponseIds = new Set<string>();
  activeTurnGen = 0;
  private turn = new AbortController();
  private readonly candidates = new Map<string, ReturnType<typeof setTimeout>>();
  // A final consumes its item. A timed-out candidate can still receive a genuine final in the same turn.
  private readonly speechGenerations = new Map<string, number>();
  private readonly waiters = new Set<(deliver: boolean) => void>();
  private watchdog?: ReturnType<typeof setTimeout>;
  private readonly work = new Set<symbol>();

  get signal(): AbortSignal { return this.turn.signal; }
  get activeWorkCount(): number { return this.work.size; }
  get isBusy(): boolean {
    return this.activeResponseId !== null || this.work.size > 0 || this.watchdog !== undefined || this.hasProvisionalSpeech();
  }

  /** The returned release function is idempotent and safe across turn rotations. */
  beginWork(): () => void {
    const token = Symbol();
    this.work.add(token);
    return () => { this.work.delete(token); };
  }

  endWork(): void {
    const token = this.work.values().next().value;
    if (token) this.work.delete(token);
  }

  beginProvisionalSpeech(itemId: string, opts: { expireMs?: number; onExpire?: (itemId: string) => void } = {}): void {
    if (!itemId || this.speechGenerations.has(itemId)) return;
    this.speechGenerations.set(itemId, this.activeTurnGen);
    this.candidates.set(itemId, setTimeout(() => {
      this.candidates.delete(itemId);
      if (!this.hasProvisionalSpeech()) this.releaseWaiters(true);
      opts.onExpire?.(itemId);
    }, opts.expireMs ?? 8000));
  }

  commitSpeech(itemId: string, transcript: string): { committed: boolean; supersededPrevious: boolean } {
    const generation = this.speechGenerations.get(itemId);
    if (!itemId || (generation !== undefined && generation !== this.activeTurnGen)) {
      return { committed: false, supersededPrevious: false };
    }
    if (!/[\p{L}\p{N}]/u.test(transcript.trim())) {
      this.cancelProvisionalSpeech(itemId);
      return { committed: false, supersededPrevious: false };
    }
    const supersededPrevious = this.activeResponseId !== null || this.work.size > 0 || this.watchdog !== undefined;
    this.resolveCandidate(itemId);
    this.rotate();
    return { committed: true, supersededPrevious };
  }

  cancelProvisionalSpeech(itemId?: string): void {
    if (itemId !== undefined) this.resolveCandidate(itemId);
    else for (const id of this.candidates.keys()) this.resolveCandidate(id);
    if (!this.hasProvisionalSpeech()) this.releaseWaiters(true);
  }

  private resolveCandidate(id: string): void {
    this.speechGenerations.set(id, -1);
    clearTimeout(this.candidates.get(id));
    this.candidates.delete(id);
  }

  hasProvisionalSpeech(): boolean { return this.candidates.size > 0; }

  waitForProvisionalResolution(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (!this.hasProvisionalSpeech()) return Promise.resolve(true);
    return new Promise(resolve => {
      const finish = (deliver: boolean) => {
        this.waiters.delete(finish);
        signal?.removeEventListener('abort', abort);
        resolve(deliver);
      };
      const abort = () => finish(false);
      this.waiters.add(finish);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  private releaseWaiters(deliver: boolean): void {
    for (const finish of this.waiters) finish(deliver);
  }

  armResponseWatchdog(ms: number, onTimeout: () => void): void {
    this.clearResponseWatchdog();
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined;
      onTimeout();
    }, ms);
  }

  clearResponseWatchdog(): void {
    clearTimeout(this.watchdog);
    this.watchdog = undefined;
  }

  rotate(): void {
    this.finish();
    for (const id of this.candidates.keys()) this.resolveCandidate(id);
    this.releaseWaiters(false);
    this.turn.abort();
    this.turn = new AbortController();
    this.activeTurnGen++;
  }

  tag(event: RealtimeClientEvent): RealtimeClientEvent {
    const response = event.response as { metadata?: object } | undefined;
    return { ...event, response: { ...response, metadata: { ...response?.metadata, video_turn: String(this.activeTurnGen) } } };
  }

  accept(event: Record<string, unknown>): boolean {
    const response = event.response as { id?: string; metadata?: { video_turn?: string } } | undefined;
    const item = event.item as { response_id?: string } | undefined;
    const id = event.response_id ?? response?.id ?? item?.response_id;
    const generation = response?.metadata?.video_turn;
    if (typeof id === 'string' && this.retiredResponseIds.has(id)) return false;
    if (event.type === 'response.created') {
      if (typeof id !== 'string') return false;
      if (generation !== String(this.activeTurnGen) || (this.activeResponseId && this.activeResponseId !== id)) {
        this.retire(id);
        return false;
      }
      this.activeResponseId = id;
      return true;
    }
    if (generation !== undefined && generation !== String(this.activeTurnGen)) return false;
    if (typeof id === 'string') return id === this.activeResponseId;
    const type = String(event.type);
    return !type.startsWith('response.') && !type.startsWith('output_audio_buffer.');
  }

  finish(): void {
    if (this.activeResponseId) this.retire(this.activeResponseId);
    this.activeResponseId = null;
    this.clearResponseWatchdog();
  }

  private retire(id: string): void {
    this.retiredResponseIds.add(id);
    if (this.retiredResponseIds.size > 64) this.retiredResponseIds.delete(this.retiredResponseIds.values().next().value!);
  }
}

/** Call inside the tap handler, before awaiting getUserMedia or a session token. */
export function primeAudioElement(audioEl: HTMLAudioElement): void {
  audioEl.setAttribute('playsinline', '');
  audioEl.setAttribute('webkit-playsinline', '');
  audioEl.autoplay = true;
  audioEl.muted = false;
  audioEl.volume = 1;
  if (typeof document !== 'undefined' && document.body && !audioEl.isConnected && typeof Node !== 'undefined' && audioEl instanceof Node) {
    if (audioEl.style) audioEl.style.display = 'none';
    if (typeof document.body.appendChild === 'function') document.body.appendChild(audioEl);
    else document.body.append?.(audioEl);
  }
  const silence = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
  if (audioEl.srcObject || (audioEl.src && audioEl.src !== silence)) return;
  audioEl.src = silence;
  const release = () => {
    if (audioEl.src === silence && !audioEl.srcObject) {
      audioEl.pause();
    }
  };
  try { void audioEl.play().then(release, release); } catch { release(); }
}

/** A remote track can arrive even in a session configured for text output. */
export function attachRemoteAudio(
  stream: MediaStream, audioEl: HTMLAudioElement | null, policy: PlaybackPolicy,
  onBlocked?: (err: unknown) => void,
): () => void {
  const tracks = stream.getAudioTracks();
  if (policy === 'hostApproved') {
    for (const track of tracks) track.enabled = false;
    if (audioEl) {
      audioEl.muted = true;
      audioEl.volume = 0;
      audioEl.autoplay = false;
      audioEl.pause();
      audioEl.srcObject = null;
      audioEl.removeAttribute('src');
    }
    return () => {};
  }
  if (!audioEl) return () => {};
  audioEl.setAttribute('playsinline', '');
  audioEl.setAttribute('webkit-playsinline', '');
  audioEl.removeAttribute('src');
  audioEl.autoplay = true;
  audioEl.muted = false;
  audioEl.volume = 1;
  for (const track of tracks) track.enabled = true;
  audioEl.srcObject = stream;
  const blocked = (error: unknown) => {
    if (audioEl.srcObject === stream) onBlocked?.(error);
  };
  try { void audioEl.play().catch(blocked); } catch (error) { blocked(error); }
  return () => {
    if (audioEl.srcObject !== stream) return;
    audioEl.pause();
    audioEl.srcObject = null;
  };
}
