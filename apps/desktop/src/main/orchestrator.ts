// Orchestrator (SPEC §D.2, D8, D9). Owns turns and turnEpoch, handles VoiceEvents, runs tool calls
// (capture → DOM fast path or VisionGrounder → planner → pre-draw recheck → dispatcher → tool output),
// and records everything into the SessionRecord (+ logger when enabled).
// No Electron import: unit-tested with fake providers, context and dispatcher.
import type {
  ContextMode,
  ContextSnapshot,
  DrawAction,
  DrawingIntent,
  GroundedTarget,
  GroundingRequest,
  GroundingResult,
  HudModel,
  OverlayCommand,
  OverlayDrawCommand,
  TrajectoryEvent,
  TrajectoryKind,
  TrajectoryLogger,
  VoiceEvent,
} from '../shared/contracts';
import { newJobId } from '../shared/ids';
import { overlayMessagesForPhase, type HudPhase } from '../overlay/policy';
import type { OverlayDispatcher } from './overlay-dispatcher';
import type { ContextPort, ProviderSetPort, SessionRecordPort } from './seams';
import { TOOL_ACTIONS } from './tools';

export const THINKING_ACK_MS = 1200;
/** If a committed user turn gets no assistant event at all, return to idle after this. */
export const RESPONSE_TIMEOUT_MS = 15_000;
const TAIL_MAX = 80;
const SPOKEN_ACK_TEXT = 'Looking closely…';

export type ToolOutput =
  | { ok: true; drawn: string[]; precision: 'precise' | 'coarse'; note?: string; answer?: string }
  | { ok: false; reason: 'not_found' | 'stale' | 'cancelled'; note?: string };

export interface OrchestratorView {
  phase: HudPhase;
  epoch: number;
  contextMode: ContextMode | 'none';
  contextDetail?: string;
  originUnverified: boolean;
  thinkingSlow: boolean;
  transcriptTail?: string;
  error?: HudModel['error'];
}

export interface InterruptRecord { atMs: number; itemId?: string; playedMs: number; epochBefore: number; epochAfter: number; cause: string }
export interface ToolCallRecord {
  callId: string; name: string; epoch: number; startedAtMs: number; endedAtMs?: number;
  output?: ToolOutput; snapshotId?: string; frameId?: string; mode?: ContextMode; commandIds?: string[];
}
export interface TraceEntry { tsMs: number; epoch: number; kind: TrajectoryKind; payload: Record<string, unknown> }

export interface OrchestratorDeps {
  providers: ProviderSetPort;
  context: ContextPort;
  dispatcher: OverlayDispatcher;
  record: SessionRecordPort;
  logger?: TrajectoryLogger | null;
  sessionId: string;
  /** Pushed on every change of the view (HUD). */
  onView?(view: OrchestratorView): void;
  /** Called after a turn's marks are drawn, to store an annotated keyframe (frame + marks). */
  keyframe?(snapshot: ContextSnapshot, commandIds: string[]): Promise<void>;
  /** SessionRecord forwards to the logger itself → set false to avoid double logging. */
  forwardToLogger?: boolean;
}

interface Job { callId: string; name: string; epoch: number; startedAtMs: number }

class CancelledError extends Error {
  constructor() { super('cancelled'); this.name = 'CancelledError'; }
}

const isAbort = (e: unknown): boolean =>
  e instanceof CancelledError || (e instanceof Error && (e.name === 'AbortError' || /abort/i.test(e.message)));

const errorCode = (e: unknown): string | undefined =>
  e instanceof Error && 'code' in e && typeof (e as { code: unknown }).code === 'string'
    ? (e as { code: string }).code
    : undefined;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const tail = (s: string): string => (s.length <= TAIL_MAX ? s : `…${s.slice(-(TAIL_MAX - 1))}`);

export class Orchestrator {
  private p: ProviderSetPort;
  private unsubscribe: (() => void) | null = null;
  private epoch = 0;
  private phaseNow: HudPhase = 'idle';
  private userTurnOpen = false;
  /** False after barge-in until the user finishes the new turn; rejects late events from the cancelled response (D9). */
  private acceptAssistant = true;
  private awaitingResponse = false;
  private awaitTimer: ReturnType<typeof setTimeout> | null = null;
  private audio: { itemId: string; startedAtMs: number } | null = null;
  private lastItemId: string | undefined;
  private responseActive = false;
  private error: HudModel['error'] | undefined;
  private readonly controllers = new Map<number, AbortController>();
  private readonly jobs = new Set<Job>();
  private readonly keyframes = new Set<Promise<void>>();
  private thinkingTimer: ReturnType<typeof setTimeout> | null = null;
  private thinkingSlow = false;
  private contextMode: ContextMode | 'none' = 'none';
  private contextDetail: string | undefined;
  private originUnverified = false;
  private transcriptTail: string | undefined;
  private readonly assistantText = new Map<string, string>();
  private seq = 0;
  private disposed = false;

  // Test-hook records.
  readonly interrupts: InterruptRecord[] = [];
  readonly toolCalls: ToolCallRecord[] = [];
  readonly cancelledJobs: Array<{ callId: string; name: string; epoch: number; atMs: number; note: string }> = [];
  readonly trace: TraceEntry[] = [];
  lastSnapshot: ContextSnapshot | null = null;

  constructor(private readonly deps: OrchestratorDeps) {
    this.p = deps.providers;
    this.subscribe();
  }

  // ── public API ──────────────────────────────────────────
  get turnEpoch(): number { return this.epoch; }
  get phase(): HudPhase { return this.phaseNow; }
  get providers(): ProviderSetPort { return this.p; }
  pendingJobs(): number { return this.jobs.size; }

  view(): OrchestratorView {
    return {
      phase: this.phaseNow,
      epoch: this.epoch,
      contextMode: this.contextMode,
      contextDetail: this.contextDetail,
      originUnverified: this.originUnverified,
      thinkingSlow: this.thinkingSlow,
      transcriptTail: this.transcriptTail,
      error: this.error,
    };
  }

  /** True when nothing is in flight: idle phase, no job, no delayed command, no keyframe pending. */
  isIdle(): boolean {
    return (
      (this.phaseNow === 'idle' || this.phaseNow === 'error') &&
      this.jobs.size === 0 &&
      this.deps.dispatcher.pendingCount() === 0 &&
      this.keyframes.size === 0
    );
  }

  /** Waits for every pending annotated keyframe (before export). */
  async settleKeyframes(): Promise<void> {
    while (this.keyframes.size) await Promise.allSettled([...this.keyframes]);
  }

  /** ⌃⌥Space / Talk: toggle. Press to talk (barging in if needed), press again to send. */
  async talk(): Promise<void> {
    if (this.userTurnOpen) {
      this.closeUserTurn();
      await this.safe('stopTalking', () => this.p.voice.stopTalking());
      return;
    }
    this.openUserTurn('talk-key');
    await this.safe('startTalking', () => this.p.voice.startTalking());
  }

  /** ⌃⌥Esc: barge-in without speaking; everything stops and marks linger out. */
  async stop(): Promise<void> {
    const busy = this.phaseNow === 'speaking' || this.phaseNow === 'thinking' || this.userTurnOpen;
    if (busy) this.bargeIn('stop-key');
    this.userTurnOpen = false;
    this.setAwaiting(false);
    this.audio = null;
    this.responseActive = false;
    this.recompute();
  }

  clearMarks(): void {
    this.deps.dispatcher.clear();
    this.log('overlay_command', { kind: 'clear', source: 'user' });
  }

  /** "Type instead": a typed user turn. */
  async sendText(text: string): Promise<void> {
    const t = text.trim();
    if (!t) return;
    this.openUserTurn('typed');
    this.acceptAssistant = true;
    this.userTurnOpen = false;
    this.onUserText(t);
    this.setAwaiting(true);
    this.recompute();
    await this.safe('sendText', () => this.p.voice.sendText(t));
  }

  /** Swap providers at runtime (profile change). In-flight work of the old providers is cancelled. */
  setProviders(next: ProviderSetPort): void {
    const prev = this.p;
    if (this.jobs.size || this.audio || this.responseActive) this.bargeIn('provider-swap', false);
    this.unsubscribe?.();
    this.p = next;
    this.acceptAssistant = true;
    this.userTurnOpen = false;
    this.setAwaiting(false);
    this.audio = null;
    this.responseActive = false;
    this.error = undefined;
    this.subscribe();
    this.log('provider_swap', {
      from: { profile: prev.profile, voice: prev.voice.id, grounder: prev.grounder.id, planner: prev.planner.id },
      to: { profile: next.profile, voice: next.voice.id, grounder: next.grounder.id, planner: next.planner.id },
    });
    this.recompute();
  }

  setLogger(logger: TrajectoryLogger | null): void {
    this.deps.logger = logger;
  }

  /** Reports a provider-level failure (e.g. connect failed) as an HUD error. */
  reportError(code: string, message: string): void {
    this.error = { code, message };
    this.log('model_output', { error: { code, message } });
    this.recompute();
  }

  setContextInfo(mode: ContextMode | 'none', detail?: string): void {
    if (mode === this.contextMode && detail === this.contextDetail) return;
    this.contextMode = mode;
    this.contextDetail = detail;
    this.emitView();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    for (const c of this.controllers.values()) c.abort();
    this.controllers.clear();
    if (this.thinkingTimer) clearTimeout(this.thinkingTimer);
    if (this.awaitTimer) clearTimeout(this.awaitTimer);
  }

  /** Recording helper shared with the app (export, swaps…). */
  log(kind: TrajectoryKind, payload: Record<string, unknown>, snapshot?: ContextSnapshot): void {
    const tsMs = Date.now();
    const e = {
      tsMs,
      epoch: this.epoch,
      kind,
      payload,
      ...(snapshot
        ? { snapshotRef: { snapshotId: snapshot.snapshotId, frameId: snapshot.frameId, imageSha256: snapshot.imageSha256, mode: snapshot.mode } }
        : {}),
    };
    let full: TrajectoryEvent | void = undefined;
    try { full = this.deps.record.append(e); } catch (err) { console.warn('[openclicky] record.append failed', err); }
    const logger = this.deps.logger;
    if (logger?.enabled && this.deps.forwardToLogger !== false) {
      try {
        if (snapshot?.imagePng && kind === 'context_snapshot') (logger as { saveSnapshot?: (png: Buffer) => string }).saveSnapshot?.(snapshot.imagePng);
        logger.append(full ?? { schemaVersion: 1, sessionId: this.deps.sessionId, seq: this.seq++, ...e });
      } catch { /* the logger never breaks a turn */ }
    }
    this.trace.push({ tsMs, epoch: this.epoch, kind, payload });
    if (this.trace.length > 1000) this.trace.shift();
  }

  // ── voice events ────────────────────────────────────────
  private subscribe(): void {
    const voice = this.p.voice;
    this.unsubscribe = voice.onEvent((e) => {
      if (this.disposed || voice !== this.p.voice) return;
      try { this.onVoiceEvent(e); } catch (err) { console.error('[openclicky] voice event handler', err); }
    });
  }

  private onVoiceEvent(e: VoiceEvent): void {
    switch (e.type) {
      case 'session.ready':
        break;
      case 'user.speech_started':
        this.openUserTurn('speech');
        break;
      case 'user.speech_stopped':
        if (this.userTurnOpen) this.closeUserTurn();
        break;
      case 'user.transcript':
        if (e.final) this.onUserText(e.text);
        else this.setTail(`You: ${e.text}`);
        break;
      case 'assistant.audio_started':
        if (!this.acceptAssistant) break;
        this.setAwaiting(false);
        this.responseActive = true;
        this.audio = { itemId: e.itemId, startedAtMs: Date.now() };
        this.lastItemId = e.itemId;
        break;
      case 'assistant.text_delta': {
        if (!this.acceptAssistant) break;
        this.setAwaiting(false);
        this.responseActive = true;
        this.lastItemId = e.itemId;
        const t = (this.assistantText.get(e.itemId) ?? '') + e.delta;
        this.assistantText.set(e.itemId, t);
        this.setTail(t);
        break;
      }
      case 'assistant.tool_call':
        if (!this.acceptAssistant) {
          // D9: late tool call from a cancelled response arriving after barge-in.
          // Reject it without drawing and reply with cancelled output + no response.create.
          const voice = this.p.voice;
          const note = 'late tool call after barge-in';
          const output: ToolOutput = { ok: false, reason: 'cancelled', note };
          this.cancelledJobs.push({ callId: e.callId, name: e.name, epoch: this.epoch, atMs: Date.now(), note });
          this.log('grounding_result', { callId: e.callId, status: 'cancelled', note });
          void this.safe('sendToolOutput', () =>
            voice.sendToolOutput(e.callId, output as unknown as Record<string, unknown>, { triggerResponse: false }),
          );
          break;
        }
        this.setAwaiting(false);
        this.responseActive = true;
        void this.handleToolCall(e.callId, e.name, e.args ?? {});
        break;
      case 'assistant.audio_done':
        if (this.audio && this.audio.itemId === e.itemId) this.audio = null;
        else if (this.audio && !e.itemId) this.audio = null;
        this.flushAssistantText(e.itemId, e.tsMs);
        break;
      case 'assistant.response_done':
        this.responseActive = false;
        this.setAwaiting(false);
        if (e.status === 'cancelled' && this.audio?.itemId === e.itemId) this.audio = null;
        this.flushAssistantText(e.itemId, e.tsMs, e.status);
        break;
      case 'error':
        this.error = { code: e.code, message: e.message };
        this.log('model_output', { error: { code: e.code, message: e.message, recoverable: e.recoverable } });
        if (!e.recoverable) { this.audio = null; this.responseActive = false; this.setAwaiting(false); }
        break;
    }
    this.recompute();
  }

  private onUserText(text: string): void {
    this.log('user_utterance', { text });
    try { this.deps.record.addTranscript('user', text, Date.now()); } catch { /* ignore */ }
    this.setTail(`You: ${text}`);
  }

  private flushAssistantText(itemId: string, tsMs: number, status?: string): void {
    const keys = this.assistantText.has(itemId) ? [itemId] : status !== undefined ? [...this.assistantText.keys()] : [];
    for (const key of keys) {
      const text = this.assistantText.get(key);
      if (text === undefined) continue;
      this.assistantText.delete(key);
      if (!text.trim()) continue;
      this.log('model_output', { itemId: key, text, ...(status ? { status } : {}) });
      try { this.deps.record.addTranscript('assistant', text, tsMs || Date.now()); } catch { /* ignore */ }
    }
  }

  // ── turns and barge-in (D9) ─────────────────────────────
  private openUserTurn(cause: string): void {
    if (this.userTurnOpen) return;
    const interrupting = this.phaseNow === 'speaking' || this.phaseNow === 'thinking';
    if (interrupting) this.bargeIn(cause);
    else {
      this.epoch++;
      this.pruneControllers();
    }
    this.userTurnOpen = true;
    this.error = undefined;
    this.setAwaiting(false);
    this.recompute();
  }

  private closeUserTurn(): void {
    this.acceptAssistant = true;
    this.userTurnOpen = false;
    this.setAwaiting(true);
    this.recompute();
  }

  /**
   * D9 barge-in: turnEpoch++, interrupt the voice with the played ms, abort in-flight grounding,
   * drop unstarted overlay commands, and make any mid draw-on mark finish within 120 ms.
   */
  private bargeIn(cause: string, interruptVoice = true): void {
    const before = this.epoch;
    const playedMs = this.audio ? Math.max(0, Date.now() - this.audio.startedAtMs) : 0;
    const itemId = this.audio?.itemId ?? this.lastItemId;
    this.epoch++;
    this.acceptAssistant = false;
    for (const [ep, c] of this.controllers) {
      if (ep < this.epoch) { c.abort(); this.controllers.delete(ep); }
    }
    const dropped = this.deps.dispatcher.dropPending(this.epoch);
    this.deps.dispatcher.finishDrawing();
    this.audio = null;
    this.responseActive = false;
    const rec: InterruptRecord = { atMs: Date.now(), itemId, playedMs, epochBefore: before, epochAfter: this.epoch, cause };
    this.interrupts.push(rec);
    this.log('barge_in', { cause, itemId, playedMs, epochBefore: before, epochAfter: this.epoch, droppedCommands: dropped, abortedJobs: [...this.jobs].filter((j) => j.epoch < this.epoch).map((j) => j.callId) });
    if (interruptVoice) void this.safe('interrupt', () => this.p.voice.interrupt({ itemId, playedMs }));
  }

  private pruneControllers(): void {
    for (const ep of this.controllers.keys()) {
      if (ep < this.epoch && ![...this.jobs].some((j) => j.epoch === ep)) {
        this.controllers.delete(ep);
      }
    }
  }

  private setAwaiting(on: boolean): void {
    this.awaitingResponse = on;
    if (this.awaitTimer) { clearTimeout(this.awaitTimer); this.awaitTimer = null; }
    if (on) {
      this.awaitTimer = setTimeout(() => {
        this.awaitTimer = null;
        this.awaitingResponse = false;
        this.recompute();
      }, RESPONSE_TIMEOUT_MS);
    }
  }

  private computePhase(): HudPhase {
    if (this.userTurnOpen) return 'listening';
    if (this.audio) return 'speaking';
    if (this.jobs.size || this.responseActive || this.awaitingResponse) return 'thinking';
    if (this.error) return 'error';
    return 'idle';
  }

  private recompute(): void {
    const next = this.computePhase();
    const prev = this.phaseNow;
    if (next !== prev) {
      this.phaseNow = next;
      for (const type of overlayMessagesForPhase(prev, next)) this.deps.dispatcher.broadcast(type);
      if (next === 'thinking') {
        this.thinkingSlow = false;
        if (this.thinkingTimer) clearTimeout(this.thinkingTimer);
        this.thinkingTimer = setTimeout(() => {
          this.thinkingTimer = null;
          if (this.phaseNow !== 'thinking' || this.disposed) return;
          // D8: one short spoken ack when thinking lasts > 1.2 s (plus HUD indicator).
          this.thinkingSlow = true;
          let spoken = false;
          if (this.acceptAssistant && !this.audio && !this.responseActive && typeof this.p.voice.speakAck === 'function') {
            spoken = true;
            void this.p.voice.speakAck(SPOKEN_ACK_TEXT).catch(() => undefined);
          }
          this.log('latency', { stage: 'thinking', overMs: THINKING_ACK_MS, ack: spoken ? 'voice+hud' : 'hud' });
          this.emitView();
        }, THINKING_ACK_MS);
      } else {
        this.thinkingSlow = false;
        if (this.thinkingTimer) { clearTimeout(this.thinkingTimer); this.thinkingTimer = null; }
      }
    }
    this.emitView();
  }

  private emitView(): void {
    this.deps.onView?.(this.view());
  }

  private setTail(s: string): void {
    this.transcriptTail = tail(s.replace(/\s+/g, ' ').trim());
  }

  private controllerFor(epoch: number): AbortController {
    let c = this.controllers.get(epoch);
    if (!c) { c = new AbortController(); this.controllers.set(epoch, c); }
    return c;
  }

  private async safe(what: string, fn: () => Promise<void>): Promise<void> {
    try { await fn(); } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[openclicky] voice.${what} failed: ${message}`);
      this.error = { code: `voice_${what}`, message };
      this.recompute();
    }
  }

  // ── tool calls ──────────────────────────────────────────
  private async handleToolCall(callId: string, name: string, args: Record<string, unknown>): Promise<void> {
    const voice = this.p.voice;
    const job: Job = { callId, name, epoch: this.epoch, startedAtMs: Date.now() };
    const rec: ToolCallRecord = { callId, name, epoch: job.epoch, startedAtMs: job.startedAtMs };
    this.toolCalls.push(rec);
    if (this.toolCalls.length > 200) this.toolCalls.shift();
    this.jobs.add(job);
    this.log('tool_call', { callId, name, args });
    this.recompute();
    let output: ToolOutput;
    try {
      output = await this.runTool(job, name, args, rec);
    } catch (err) {
      const code = errorCode(err);
      if (isAbort(err) || job.epoch !== this.epoch) {
        const note = 'delegation cancelled';
        this.cancelledJobs.push({ callId, name, epoch: job.epoch, atMs: Date.now(), note });
        this.log('grounding_result', { callId, status: 'cancelled', note });
        output = { ok: false, reason: 'cancelled', note };
      } else if (code === 'stale') {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[openclicky] tool ${name} stale frame: ${message}`);
        output = { ok: false, reason: 'stale', note: message.slice(0, 200) };
      } else if (code === 'screen_permission') {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[openclicky] tool ${name} missing screen permission: ${message}`);
        this.reportError('screen_permission', message.slice(0, 200));
        output = { ok: false, reason: 'stale', note: message.slice(0, 200) };
      } else {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[openclicky] tool ${name} failed: ${message}`);
        output = { ok: false, reason: 'not_found', note: message.slice(0, 200) };
      }
    }
    rec.output = output;
    rec.endedAtMs = Date.now();
    this.jobs.delete(job);
    this.pruneControllers();
    this.log('latency', { stage: 'tool_call', callId, name, ms: rec.endedAtMs - job.startedAtMs, ok: output.ok });
    // Only send back to the voice that issued the call, and only request response.create when
    // this job's epoch is still current, assistant output is still accepted, and no sibling job
    // from the same epoch is still running.
    if (!this.disposed && voice === this.p.voice) {
      const sameEpochPending = [...this.jobs].some((j) => j.epoch === job.epoch);
      const triggerResponse =
        job.epoch === this.epoch &&
        this.acceptAssistant &&
        !sameEpochPending &&
        (output.ok || output.reason !== 'cancelled');
      await this.safe('sendToolOutput', () =>
        voice.sendToolOutput(callId, output as unknown as Record<string, unknown>, { triggerResponse }),
      );
    }
    this.recompute();
  }

  private check(job: Job): void {
    if (job.epoch !== this.epoch || this.disposed) throw new CancelledError();
  }

  private async runTool(job: Job, name: string, args: Record<string, unknown>, rec: ToolCallRecord): Promise<ToolOutput> {
    const action = TOOL_ACTIONS[name];
    if (!action) return { ok: false, reason: 'not_found', note: `unknown tool ${name}` };
    if (action === 'clear_marks') {
      this.deps.dispatcher.clear();
      this.log('overlay_command', { kind: 'clear', callId: job.callId });
      return { ok: true, drawn: [], precision: 'precise', note: 'cleared' };
    }
    const signal = this.controllerFor(job.epoch).signal;
    const snapshot = await this.capture(job, rec);

    if (action === 'look_closer') {
      const question = str(args['question']) ?? 'What is on the screen?';
      const res = await this.ground(this.p.grounder, { jobId: newJobId(), epoch: job.epoch, task: 'reason', prompt: question, snapshot }, signal, job);
      return { ok: true, drawn: [], precision: 'precise', answer: res.answerText ?? '' };
    }

    // Targets per action.
    const wanted: Array<{ prompt: string; domText?: string }> = [];
    if (action === 'draw_arrow') {
      const from = str(args['from_target']), to = str(args['to_target']);
      if (!from || !to) return { ok: false, reason: 'not_found', note: 'from_target and to_target are required' };
      wanted.push({ prompt: from }, { prompt: to });
    } else {
      const target = str(args['target']) ?? str(args['dom_text']);
      if (!target) return { ok: false, reason: 'not_found', note: 'target is required' };
      wanted.push({ prompt: target, domText: str(args['dom_text']) });
    }
    const targets: GroundedTarget[] = [];
    for (const w of wanted) {
      const found = await this.locate(w.prompt, w.domText, snapshot, signal, job);
      if (!found.target) {
        const detail = found.answerText ? ` (${found.answerText.slice(0, 180)})` : '';
        return { ok: false, reason: 'not_found', note: `could not find "${w.prompt}"${detail}` };
      }
      targets.push(found.target);
    }

    const intent: DrawingIntent = {
      epoch: job.epoch,
      action: action as DrawAction,
      targets,
      label: str(args['label']),
      text: str(args['text']),
      emphasis: args['emphasis'] === 'strong' ? 'strong' : undefined,
    };
    let commands = this.plan(intent, snapshot);
    if (!commands.length) return { ok: false, reason: 'not_found', note: 'planner returned no command' };

    // Pre-draw recheck for DOM targets (D4).
    let coarse = false;
    let changed = false;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i]!;
      if (t.source !== 'dom') continue;
      const r = await this.context.recheck(t, snapshot);
      this.check(job);
      if (r.status === 'gone') return { ok: false, reason: 'stale', note: `"${t.label}" is no longer on the page` };
      if (r.status === 'translated' && r.target) { targets[i] = r.target; changed = true; }
      if (r.status === 'moved') { if (r.target) { targets[i] = r.target; changed = true; } coarse = true; }
    }
    if (changed) commands = this.plan({ ...intent, targets }, snapshot);
    if (coarse) commands = commands.map((c) => (c.kind === 'clear' ? c : { ...c, precision: 'coarse' as const }));
    this.check(job);

    const ids = this.deps.dispatcher.draw(commands);
    rec.commandIds = ids;
    for (const c of commands) this.log('overlay_command', { callId: job.callId, command: c as unknown as Record<string, unknown> }, snapshot);
    const draws = commands.filter((c): c is OverlayDrawCommand => c.kind !== 'clear');
    if (this.deps.keyframe && draws.length) {
      const p = this.deps.keyframe(snapshot, draws.map((c) => c.id)).catch((err) => console.warn('[openclicky] keyframe failed', err));
      this.keyframes.add(p);
      void p.finally(() => { this.keyframes.delete(p); this.emitView(); });
    }
    const precision = draws.some((c) => c.precision === 'coarse') ? 'coarse' : 'precise';
    const note = snapshot.mode === 'dom' && snapshot.viewport && !snapshot.viewport.verified ? 'origin unverified' : undefined;
    return { ok: true, drawn: ids, precision, ...(note ? { note } : {}) };
  }

  private get context(): ContextPort { return this.deps.context; }

  private async capture(job: Job, rec: ToolCallRecord): Promise<ContextSnapshot> {
    const snapshot = await this.context.capture();
    this.check(job);
    this.lastSnapshot = snapshot;
    rec.snapshotId = snapshot.snapshotId;
    rec.frameId = snapshot.frameId;
    rec.mode = snapshot.mode;
    this.contextMode = snapshot.mode;
    this.contextDetail = snapshot.url ? hostOf(snapshot.url) : snapshot.app?.name ?? snapshot.title;
    this.originUnverified = snapshot.mode === 'dom' && !!snapshot.viewport && snapshot.viewport.verified === false;
    this.log('context_snapshot', {
      mode: snapshot.mode,
      frame: snapshot.frame as unknown as Record<string, unknown>,
      overlayMarksVisible: snapshot.overlayMarksVisible,
      url: snapshot.url,
      title: snapshot.title,
      domNodes: snapshot.domNodes?.length ?? 0,
      ...(snapshot.viewport ? { originSource: snapshot.viewport.originSource, originVerified: snapshot.viewport.verified } : {}),
    }, snapshot);
    this.emitView();
    return snapshot;
  }

  private async locate(prompt: string, domText: string | undefined, snapshot: ContextSnapshot, signal: AbortSignal, job: Job): Promise<{ target: GroundedTarget | null; answerText?: string }> {
    const req: GroundingRequest = { jobId: newJobId(), epoch: job.epoch, task: 'locate', prompt, domText, snapshot };
    if (snapshot.mode === 'dom') {
      const dom = this.context.domGrounder();
      if (dom) {
        try {
          const r = await this.ground(dom, req, signal, job);
          if (r.targets.length) return { target: r.targets[0]!, answerText: r.answerText };
        } catch (err) {
          if (isAbort(err) || job.epoch !== this.epoch) throw err;
          console.warn('[openclicky] DOM grounder failed, falling back to vision', err);
        }
      }
    }
    const r = await this.ground(this.p.grounder, { ...req, jobId: newJobId() }, signal, job);
    return { target: r.targets[0] ?? null, answerText: r.answerText };
  }

  private async ground(
    grounder: { id: string; ground(req: GroundingRequest, signal: AbortSignal): Promise<GroundingResult> },
    req: GroundingRequest,
    signal: AbortSignal,
    job: Job,
  ): Promise<GroundingResult> {
    if (signal.aborted) throw new CancelledError();
    const res = await grounder.ground(req, signal);
    this.check(job);
    this.log('grounding_result', {
      callId: job.callId,
      jobId: req.jobId,
      task: req.task,
      prompt: req.prompt,
      domText: req.domText,
      providerId: res.providerId,
      model: res.model,
      latencyMs: res.latencyMs,
      targets: res.targets as unknown as Record<string, unknown>[],
      answerText: res.answerText,
      rawModelOutput: res.rawModelOutput,
    }, req.snapshot);
    return res;
  }

  private plan(intent: DrawingIntent, snapshot: ContextSnapshot): OverlayCommand[] {
    return this.p.planner.plan(intent, snapshot);
  }
}

function hostOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (u.protocol === 'file:') return u.pathname.split('/').pop() || 'file';
    return u.host || u.protocol.replace(':', '');
  } catch {
    return undefined;
  }
}
