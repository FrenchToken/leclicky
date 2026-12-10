import type {
  ApprovedUtterance, JobEvent, JobStatus, MultimodalTier, PlaybackPolicy, RouterMetrics, ToolReceipt, TurnBinding,
} from '@leclicky/core/multimodal';
import { buildToolOutputEvents, type RealtimeClientEvent } from '@leclicky/core/openai-events';
import { attachRemoteAudio } from './video-turn.js';

type Args = Record<string, unknown>;
type Priority = NonNullable<ApprovedUtterance['priority']>;
const priorities: Priority[] = ['immediate', 'normal', 'background'];

export interface RouterToolResult {
  data?: Args;
  /** A host-verified sentence, never a Realtime audio or transcript delta. */
  spokenSummary?: string;
  clipId?: string;
}
export interface RouterToolContext {
  callId: string;
  binding: TurnBinding;
  signal: AbortSignal;
}
export interface BackgroundToolContext extends RouterToolContext {
  jobId: string;
  idempotencyKey: string;
}
export type RouterTool = {
  tier: 'realtime';
  run(args: Args, context: RouterToolContext): RouterToolResult | Promise<RouterToolResult>;
  timeoutMs?: number;
} | {
  tier: 'vlm' | 'deep';
  label?: string;
  deliverMode: 'speakDirectly' | 'injectAndRespond';
  acknowledgement?: Pick<ApprovedUtterance, 'text' | 'clipId'>;
  /** Resolve on backend admission. Supply completion, or report the terminal SSE/poll event via settleJob. */
  admit(args: Args, context: BackgroundToolContext):
    Promise<{ completion?: Promise<RouterToolResult> } | void>;
};
export interface MultimodalRouterOptions {
  playbackPolicy: PlaybackPolicy;
  /** Synchronously send on the current transport. Return false on transport refusal. */
  send(events: RealtimeClientEvent[]): void | boolean;
  binding?: TurnBinding;
  tools?: Readonly<Record<string, RouterTool>>;
  isSceneStillValid?(binding: TurnBinding): boolean;
  /** Resolve when the clip/sentence ends. The player must stop on signal.abort. */
  speakApproved?(utterance: ApprovedUtterance, signal: AbortSignal): Promise<void>;
  stopLocalPlayback?(): void;
  onPlaybackBlocked?(error: unknown): void;
  isPlaybackEcho?(event: Record<string, unknown>): boolean;
  onJobEvent?(event: JobEvent): void;
}
export type JobSettlement =
  | { status: 'completed'; result: RouterToolResult }
  | { status: 'failed'; error: string }
  | { status: 'cancelled' | 'stale' };

type Request = { event: RealtimeClientEvent; priority: Priority; retried: boolean };
type Slot = {
  state: 'reserved' | 'generating'; request?: Request; eventId?: string; responseId?: string;
  interrupted?: boolean; reconciling?: boolean;
};
type Job = {
  event: JobEvent; tool: Extract<RouterTool, { admit: unknown }>; controller: AbortController;
  settled: boolean;
};
type Delivery = {
  binding: TurnBinding; priority: Priority; job?: Job; run(): void; discard?(): void;
};

function copyBinding(binding: TurnBinding): TurnBinding {
  return { ...binding, sceneSignature: binding.sceneSignature?.slice() };
}
function sameScope(a: TurnBinding, b: TurnBinding): boolean {
  return a.sessionGen === b.sessionGen && a.subjectId === b.subjectId && a.threadId === b.threadId;
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

/** One router per ordered Realtime transport. Disable VAD create_response when using this scheduler. */
export class MultimodalRouter {
  private slot?: Slot;
  private requests = new Map<Priority, Request>();
  private deliveries: Delivery[] = [];
  private outputs = new Set<string>();
  private calls = new Map<string, Promise<ToolReceipt>>();
  private jobs = new Map<string, Job>();
  private retired = new Set<string>();
  private finished = new Set<string>();
  private turn = new AbortController();
  private binding: TurnBinding;
  private remote?: { id?: string };
  private audioEnded = new Set<string>();
  private local = false;
  private playback?: { controller: AbortController; job?: Job; isResult: boolean };
  private detachRemote?: () => void;
  private echoItems = new Set<string>();
  private remoteElement: HTMLAudioElement | null = null;
  private speaking = false;
  private disposed = false;
  private draining = false;
  private sequence = 0;
  private audioRequestedAt?: number;
  private counters: RouterMetrics = { activeJobs: 0, droppedStaleJobs: 0, responseRetries: 0 };

  constructor(private readonly opts: MultimodalRouterOptions) {
    this.binding = copyBinding(opts.binding ?? { sessionGen: 0, turnGen: 0 });
  }

  get currentBinding(): TurnBinding { return copyBinding(this.binding); }
  get metrics(): RouterMetrics { return { ...this.counters, activeJobs: this.jobs.size }; }
  get responseState(): 'idle' | 'reserved' | 'generating' { return this.slot?.state ?? 'idle'; }
  get remoteAudioPlaying(): boolean { return !!this.remote; }
  get localAudioPlaying(): boolean { return this.local || !!this.playback; }
  get playbackPolicy(): PlaybackPolicy { return this.opts.playbackPolicy; }

  applyRemoteTrack(stream: MediaStream, audioEl: HTMLAudioElement | null): void {
    this.detachRemote?.();
    this.remoteElement = audioEl;
    this.detachRemote = attachRemoteAudio(stream, audioEl, this.disposed ? 'hostApproved' : this.playbackPolicy, this.opts.onPlaybackBlocked);
  }

  requestResponse(event: RealtimeClientEvent, opts: { priority?: Priority } = {}): boolean {
    if (this.disposed || event.type !== 'response.create') return false;
    const priority = opts.priority ?? 'normal';
    this.requests.set(priority, { event, priority, retried: false });
    this.flush();
    return true;
  }

  private send(events: RealtimeClientEvent[]): boolean {
    if (this.disposed) return false;
    try { return this.opts.send(events) !== false; } catch { return false; }
  }

  private get blocked(): boolean {
    return this.disposed || !!this.slot || this.speaking || this.localAudioPlaying ||
      (this.playbackPolicy === 'native' && this.remoteAudioPlaying);
  }

  private flush(): void {
    if (this.draining || this.blocked) return;
    this.draining = true;
    try {
      while (!this.blocked) {
        const priority = priorities.find(p => this.deliveries.some(d => d.priority === p) || this.requests.has(p));
        if (!priority) break;
        const index = this.deliveries.findIndex(d => d.priority === priority);
        if (index >= 0) {
          const [delivery] = this.deliveries.splice(index, 1);
          if (this.valid(delivery.binding, delivery.job?.tool.tier)) delivery.run();
          else {
            delivery.discard?.();
            if (delivery.job) this.finish(delivery.job, 'stale');
          }
          continue;
        }
        const request = this.requests.get(priority)!;
        this.requests.delete(priority);
        const eventId = 'lc_response_' + ++this.sequence;
        const slot: Slot = { state: 'reserved', request, eventId };
        this.slot = slot; // A synchronous callback or fast job must already see the reservation.
        if (request.retried) this.counters.responseRetries++;
        this.audioRequestedAt = performance.now();
        const event: RealtimeClientEvent = { ...request.event, event_id: eventId };
        if (this.playbackPolicy === 'hostApproved') {
          event.response = { ...event.response as object, output_modalities: ['text'] };
        }
        if (!this.send([event]) && this.slot === slot) this.slot = undefined;
      }
    } finally { this.draining = false; }
  }

  /** Returns false for discarded events. Hosts must also discard those before updating their UI. */
  handleRealtimeEvent(event: Record<string, unknown>, options: { waitForAudioCommit?: boolean } = {}): boolean {
    if (this.disposed) return false;
    const response = event.response as { id?: string; output?: { content?: { type?: string }[] }[] } | undefined;
    const id = typeof event.response_id === 'string' ? event.response_id : response?.id;
    const slot = this.slot;
    const itemId = typeof event.item_id === 'string' ? event.item_id : undefined;
    if (itemId && this.echoItems.has(itemId)) return false;
    switch (event.type) {
      case 'error': {
        const error = event.error as { code?: string; event_id?: string; response_id?: string; message?: string } | undefined;
        if (!slot || !error || (error.event_id && error.event_id !== slot.eventId)) return true;
        if (error.code === 'conversation_already_has_active_response') {
          if (slot.reconciling) return false;
          const request = slot.request;
          if (request && !request.retried && !slot.interrupted && !this.requests.has(request.priority)) {
            this.requests.set(request.priority, { ...request, retried: true });
          }
          // The rejected create owns no remote slot. Wait for the server's active response to finish.
          const activeId = error.response_id ?? error.message?.match(/\b(resp_[\w-]+)/)?.[1] ?? slot.responseId;
          if (activeId && this.finished.has(activeId)) {
            this.slot = undefined;
            this.flush();
          } else {
            this.slot = { state: 'generating', reconciling: true, interrupted: slot.interrupted, responseId: activeId };
          }
          return false;
        }
        if (error.event_id && slot.state === 'reserved') { this.slot = undefined; this.flush(); }
        return true;
      }
      case 'response.created':
        if (!id || this.retired.has(id) || this.finished.has(id) || (slot?.responseId && slot.responseId !== id)) return false;
        this.slot = { ...slot, state: 'generating', responseId: id };
        if (slot?.interrupted) this.retired.add(id);
        return !slot?.interrupted;
      case 'response.done': {
        if (!id || this.finished.has(id)) return false;
        this.finished.add(id);
        if (!slot || (slot.responseId !== id && !(slot.reconciling && !slot.responseId))) return false;
        this.slot = undefined;
        // A short response can finish generating before WebRTC starts playing its buffered audio.
        if (this.playbackPolicy === 'native' && !slot.interrupted && !this.audioEnded.has(id) &&
            response?.output?.some(item => item.content?.some(part => part.type === 'audio' || part.type === 'output_audio'))) {
          this.remote = { id };
        }
        this.flush();
        return !slot.interrupted;
      }
      case 'output_audio_buffer.started':
        if (this.playbackPolicy === 'hostApproved' || slot?.interrupted || (id && (this.retired.has(id) || this.audioEnded.has(id)))) return false;
        this.remote = { id: id ?? slot?.responseId };
        if (this.remoteElement) this.remoteElement.muted = false;
        this.recordFirstAudio();
        return true;
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        if (this.playbackPolicy === 'hostApproved' || (id && this.retired.has(id))) return false;
        const endedId = id ?? this.remote?.id ?? slot?.responseId;
        if (endedId) this.audioEnded.add(endedId);
        if (id && this.remote?.id && this.remote.id !== id) return false;
        this.remote = undefined;
        this.flush();
        return true;
      case 'input_audio_buffer.speech_started':
        if (this.opts.isPlaybackEcho?.(event)) {
          if (itemId) this.echoItems.add(itemId);
          return false;
        }
        this.onUserSpeechStart();
        return true;
      case 'input_audio_buffer.speech_stopped':
        if (!options.waitForAudioCommit) this.onUserSpeechEnd();
        return true;
      default:
        if (this.playbackPolicy === 'hostApproved' && /^response\.(output_)?audio\./.test(String(event.type))) return false;
        if (!String(event.type).startsWith('response.')) return true;
        return !slot?.interrupted && !(id && (this.retired.has(id) || this.finished.has(id)));
    }
  }

  private recordFirstAudio(): void {
    if (this.audioRequestedAt === undefined) return;
    this.counters.firstAudioMs = performance.now() - this.audioRequestedAt;
    this.audioRequestedAt = undefined;
  }
  onLocalPlaybackStart(): void { this.local = true; this.recordFirstAudio(); }
  onLocalPlaybackEnd(): void { this.local = false; this.flush(); }

  onUserSpeechStart(opts: { playbackEcho?: boolean } = {}): void {
    if (this.disposed || opts.playbackEcho || this.speaking) return;
    this.speaking = true;
    this.deliveries = this.deliveries.filter(item => {
      if (item.job) return true;
      item.discard?.();
      return false;
    });
    this.interrupt();
  }
  onUserSpeechEnd(): void { this.speaking = false; this.flush(); }

  onExplicitInterrupt(): void {
    this.speaking = false;
    const pending = this.deliveries;
    this.deliveries = [];
    for (const { job, discard } of pending) {
      discard?.();
      if (job?.settled) this.finish(job, 'cancelled');
    }
    this.interrupt();
  }

  private interrupt(): void {
    this.requests.clear();
    this.turn.abort();
    this.turn = new AbortController();
    const slot = this.slot;
    const events: RealtimeClientEvent[] = [];
    if (slot && !slot.interrupted) {
      slot.interrupted = true;
      if (slot.responseId) this.retired.add(slot.responseId);
      events.push({ type: 'response.cancel', ...(slot.responseId && { response_id: slot.responseId }) });
    }
    if (this.remote?.id) this.retired.add(this.remote.id);
    if (this.remote || slot) {
      if (this.remoteElement) this.remoteElement.muted = true;
      events.push({ type: 'output_audio_buffer.clear' });
    }
    this.remote = undefined;
    this.stopPlayback();
    if (events.length) this.send(events);
  }

  private stopPlayback(): void {
    const playback = this.playback;
    this.playback = undefined;
    playback?.controller.abort();
    if (playback?.isResult && playback.job) this.finish(playback.job, 'cancelled');
    if (this.local || playback) this.opts.stopLocalPlayback?.();
    this.local = false;
  }

  setBinding(next: TurnBinding): void {
    if (!sameScope(next, this.binding)) {
      this.binding = copyBinding(next);
      this.invalidate();
    } else {
      this.binding = copyBinding(next);
      for (const job of this.jobs.values()) {
        if (!this.valid(job.event.binding, job.tool.tier)) this.finish(job, 'stale');
      }
    }
  }
  onSubjectChange(subjectId?: string): void {
    this.setBinding({ ...this.binding, subjectId, frameId: undefined, sceneSignature: undefined });
  }
  private invalidate(): void {
    this.speaking = false;
    for (const item of this.deliveries) item.discard?.();
    this.deliveries = [];
    for (const job of this.jobs.values()) this.finish(job, 'stale');
    this.interrupt();
  }
  private valid(binding: TurnBinding, tier?: MultimodalTier): boolean {
    if (this.disposed || !sameScope(binding, this.binding)) return false;
    if (tier !== 'vlm') return true;
    if (this.opts.isSceneStillValid) {
      try { return this.opts.isSceneStillValid(binding); } catch { return false; }
    }
    if (binding.frameId !== undefined && binding.frameId !== this.binding.frameId) return false;
    const signature = binding.sceneSignature;
    const current = this.binding.sceneSignature;
    return !signature || (!!current && signature.length === current.length && signature.every((value, i) => value === current[i]));
  }
  dispose(): void {
    if (this.disposed) return;
    this.invalidate();
    this.disposed = true;
    this.slot = undefined;
    this.detachRemote?.();
    this.remoteElement = null;
    this.calls.clear();
  }

  speakApproved(utterance: ApprovedUtterance): Promise<boolean> {
    if (!this.valid(utterance.binding) || !this.opts.speakApproved) return Promise.resolve(false);
    const approved = { ...utterance, binding: copyBinding(utterance.binding) };
    this.audioRequestedAt ??= performance.now();
    return new Promise(resolve => {
      this.deliveries.push({ binding: approved.binding, priority: approved.priority ?? 'normal',
        run: () => { void this.play(approved).then(resolve); }, discard: () => resolve(false) });
      this.flush();
    });
  }

  private async play(utterance: ApprovedUtterance, job?: Job, onEnd?: () => void): Promise<boolean> {
    const controller = new AbortController();
    this.playback = { controller, job, isResult: !!onEnd };
    try {
      if (!this.opts.speakApproved) throw new Error('No approved player configured');
      await this.opts.speakApproved(utterance, controller.signal);
      if (controller.signal.aborted) return false;
      onEnd?.();
      return true;
    } catch (error) {
      if (!controller.signal.aborted) {
        if (job && onEnd) this.finish(job, 'failed', { error: message(error) });
        this.opts.onPlaybackBlocked?.(error);
      }
      return false;
    } finally {
      if (this.playback?.controller === controller) {
        this.playback = undefined;
        this.flush();
      }
    }
  }

  /** Shared output ledger for hosts migrating existing synchronous tools. */
  sendToolOutput(callId: string, data: Args): boolean {
    if (this.disposed || this.outputs.has(callId)) return false;
    const events = buildToolOutputEvents(callId, data, false);
    this.outputs.add(callId);
    return this.send(events);
  }

  dispatchToolCall(call: { callId: string; toolName: string; args: Args; binding?: TurnBinding }): Promise<ToolReceipt> {
    const { callId, toolName, args } = call;
    if (this.disposed) return Promise.resolve({ status: 'rejected', tier: 'realtime', error: 'Router disposed' });
    const existing = this.calls.get(callId);
    if (existing) return existing;
    const binding = copyBinding(call.binding ?? this.binding);
    const tools = this.opts.tools ?? {};
    const tool = Object.hasOwn(tools, toolName) ? tools[toolName] : undefined;
    let resolve!: (receipt: ToolReceipt) => void;
    const promise = new Promise<ToolReceipt>(r => { resolve = r; });
    this.calls.set(callId, promise); // Before any host hook, including synchronous send.
    const receipt = (output: ToolReceipt) => {
      const sent = this.sendToolOutput(callId, { ...output });
      resolve(sent ? output : { ...output, status: 'failed', error: 'Receipt transport unavailable' });
      return sent;
    };
    if (!tool || !this.valid(binding, tool.tier) || !callId) {
      receipt({ status: 'rejected', tier: tool?.tier ?? 'realtime', error: 'Unknown tool or invalid binding' });
    } else if (tool.tier === 'realtime') {
      void this.quick(tool, args, { callId, binding, signal: this.turn.signal }, receipt);
    } else {
      const jobId = crypto.randomUUID();
      const idempotencyKey = JSON.stringify([binding.sessionGen, binding.threadId, binding.subjectId, callId]);
      const now = Date.now();
      const event: JobEvent = { jobId, idempotencyKey, callId, toolName, tier: tool.tier, status: 'queued',
        label: tool.label, binding, startedAt: now, updatedAt: now };
      const job: Job = { event, tool, controller: new AbortController(), settled: false };
      this.jobs.set(jobId, job);
      if (!receipt({ status: 'queued', tier: tool.tier, jobId, idempotencyKey })) {
        this.finish(job, 'failed', { error: 'Receipt transport unavailable' });
        return promise;
      }
      this.opts.onJobEvent?.({ ...event });
      if (tool.acknowledgement && this.opts.speakApproved) {
        const ack = { ...tool.acknowledgement, binding, priority: 'immediate' as const };
        // In verified-only mode the remote generator is silent. A local ack can play during its tool call.
        if (this.playbackPolicy === 'hostApproved' && !this.speaking && !this.localAudioPlaying) {
          void this.play(ack, job);
        } else {
          this.deliveries.push({ binding, priority: 'immediate', job, run: () => { void this.play(ack, job); } });
          this.flush();
        }
      } else this.requestResponse({ type: 'response.create' }, { priority: 'background' });
      // Backend setup (even synchronous work before its first await) is off the receipt path.
      setTimeout(() => { void this.admit(job, args, { callId, binding, jobId, idempotencyKey, signal: job.controller.signal }); }, 0);
    }
    return promise;
  }

  private async quick(tool: Extract<RouterTool, { run: unknown }>, args: Args, ctx: RouterToolContext,
    receipt: (output: ToolReceipt) => boolean): Promise<void> {
    const start = performance.now();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, ctx.signal]);
    const timer = setTimeout(() => controller.abort(new Error('Quick tool timed out')), tool.timeoutMs ?? 250);
    let rejectAbort!: (error: unknown) => void;
    const abort = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const aborted = () => rejectAbort(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    try {
      const result = await Promise.race([tool.run(args, { ...ctx, signal }), abort]);
      signal.throwIfAborted();
      if (receipt({ status: 'completed', tier: 'realtime', data: result.data, spokenAck: result.spokenSummary })) {
        if (result.spokenSummary && this.opts.speakApproved) this.speakApproved({ binding: ctx.binding, text: result.spokenSummary, clipId: result.clipId });
        else this.requestResponse({ type: 'response.create' });
      }
    } catch (error) {
      if (receipt({ status: 'failed', tier: 'realtime', error: message(error) }) && !ctx.signal.aborted) {
        this.requestResponse({ type: 'response.create' });
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
      this.counters.tier1ReceiptMs = performance.now() - start;
    }
  }

  private async admit(job: Job, args: Args, context: BackgroundToolContext): Promise<void> {
    if (job.controller.signal.aborted || job.settled) return;
    try {
      const admitted = await job.tool.admit(args, context);
      // A stream may already have supplied the terminal event during admission.
      if (!job.settled && !job.controller.signal.aborted) {
        job.event = { ...job.event, status: 'running', updatedAt: Date.now() };
        this.opts.onJobEvent?.({ ...job.event });
      }
      if (admitted?.completion) this.settleJob(context.jobId, { status: 'completed', result: await admitted.completion });
    } catch (error) { this.settleJob(context.jobId, { status: 'failed', error: message(error) }); }
  }

  /** First terminal source wins. Check binding again at the actual delivery boundary. */
  settleJob(jobId: string, outcome: JobSettlement): void {
    const job = this.jobs.get(jobId);
    if (!job || job.settled) return;
    job.settled = true;
    if (!this.valid(job.event.binding, job.tool.tier)) { this.finish(job, 'stale'); return; }
    if (outcome.status !== 'completed') {
      this.finish(job, outcome.status, outcome.status === 'failed' ? { error: outcome.error } : {});
      return;
    }
    this.deliveries.push({ binding: job.event.binding, job, priority: 'background', run: () => this.deliver(job, outcome.result) });
    this.flush();
  }

  private deliver(job: Job, result: RouterToolResult): void {
    const { binding, toolName, jobId } = job.event;
    const direct = job.tool.deliverMode === 'speakDirectly';
    const complete = () => {
      if (!this.jobs.has(jobId)) return;
      if (!this.valid(binding, job.tool.tier)) { this.finish(job, 'stale'); return; }
      let summary: string;
      try { summary = (result.spokenSummary ?? JSON.stringify(result.data ?? {})).slice(0, 2048); }
      catch { this.finish(job, 'failed', { error: 'Tool result must be JSON serializable' }); return; }
      const note = JSON.stringify({ source: 'application', toolName, jobId, spoken: direct, summary });
      if (!this.send([{ type: 'conversation.item.create', item: { type: 'message', role: 'user',
        content: [{ type: 'input_text', text: note }] } }])) {
        this.finish(job, 'failed', { error: 'Result transport unavailable' });
        return;
      }
      this.finish(job, 'completed', { result: result.data, spokenSummary: result.spokenSummary });
      if (!direct && this.valid(binding, job.tool.tier)) this.requestResponse({ type: 'response.create' }, { priority: 'background' });
    };
    if (!direct) { complete(); return; }
    if (!result.spokenSummary) { this.finish(job, 'failed', { error: 'Missing approved sentence' }); return; }
    this.play({ binding, text: result.spokenSummary, clipId: result.clipId, priority: 'background', source: toolName }, job, complete);
  }

  cancelJob(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    this.finish(job, 'cancelled');
    this.flush();
  }

  private finish(job: Job, status: JobStatus, extra: Partial<JobEvent> = {}): void {
    if (!this.jobs.delete(job.event.jobId)) return;
    job.settled = true;
    job.controller.abort();
    if ((status === 'stale' || status === 'cancelled') && this.playback?.job === job) this.stopPlayback();
    this.deliveries = this.deliveries.filter(d => d.job !== job);
    if (status === 'stale') this.counters.droppedStaleJobs++;
    const updatedAt = Date.now();
    this.opts.onJobEvent?.({ ...job.event, ...extra, status, updatedAt, durationMs: updatedAt - job.event.startedAt });
  }
}
