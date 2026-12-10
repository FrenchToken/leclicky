import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ContextSnapshot,
  DisplayInfo,
  DrawingIntent,
  DrawingPlanner,
  GroundedTarget,
  GroundingRequest,
  GroundingResult,
  OverlayCommand,
  OverlayRenderMessage,
  TrajectoryEvent,
  VisionGrounder,
  VoiceEvent,
  VoiceProvider,
} from '../../../src/shared/contracts';
import { normBoxToGlobalRect } from '../../../src/shared/coords';
import { ScreenUnavailableError, StaleFrameError } from '../../../src/context/errors';
import { Orchestrator, THINKING_ACK_MS } from '../../../src/main/orchestrator';
import { OverlayDispatcher } from '../../../src/main/overlay-dispatcher';
import type { ContextPort, SessionRecordPort } from '../../../src/main/seams';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('until: timeout');
    await sleep(5);
  }
}

// D3 fixtures: primary 3440×1440, secondary 1920×1080 at x = −1920.
const DISPLAYS: DisplayInfo[] = [
  { id: 'primary', bounds: { x: 0, y: 0, width: 3440, height: 1440 }, workArea: { x: 0, y: 25, width: 3440, height: 1415 }, scaleFactor: 1, primary: true },
  { id: 'left', bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, primary: false },
];

class FakeVoice implements VoiceProvider {
  readonly id = 'fake-voice';
  readonly capabilities = { duplex: true, vad: 'local', toolCalls: true, audioIn: 'none', audioOut: 'none', truncation: true } as const;
  listeners = new Set<(e: VoiceEvent) => void>();
  interrupts: Array<{ itemId?: string; playedMs: number }> = [];
  toolOutputs: Array<{ callId: string; output: Record<string, unknown>; triggerResponse?: boolean }> = [];
  acks: string[] = [];
  calls: string[] = [];
  async connect() {}
  async disconnect() {}
  async startTalking() { this.calls.push('startTalking'); }
  async stopTalking() { this.calls.push('stopTalking'); }
  async sendToolOutput(callId: string, output: Record<string, unknown>, opts?: { triggerResponse?: boolean }) {
    this.toolOutputs.push({ callId, output, triggerResponse: opts?.triggerResponse });
  }
  async sendText(t: string) { this.calls.push(`sendText:${t}`); }
  async interrupt(p: { itemId?: string; playedMs: number }) { this.interrupts.push(p); }
  async speakAck(text: string) { this.acks.push(text); }
  onEvent(l: (e: VoiceEvent) => void) { this.listeners.add(l); return () => this.listeners.delete(l); }
  emit(e: VoiceEvent) { for (const l of this.listeners) l(e); }
}

/** Grounder returning a fixed NormBox per prompt after `delayMs`, honouring the AbortSignal. */
class FakeGrounder implements VisionGrounder {
  readonly id = 'fake-grounder';
  readonly bboxConvention = 'xyxy-norm1000' as const;
  aborted = 0;
  constructor(public boxes: Record<string, { x1: number; y1: number; x2: number; y2: number }>, public delayMs = 5) {}
  ground(req: GroundingRequest, signal: AbortSignal): Promise<GroundingResult> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        const box = this.boxes[req.prompt];
        const targets: GroundedTarget[] = box
          ? [{ label: req.prompt, normBox: box, globalRect: normBoxToGlobalRect(box, req.snapshot.frame), source: 'vision' }]
          : [];
        resolve({ jobId: req.jobId, targets, latencyMs: this.delayMs, providerId: this.id, model: 'fake', answerText: req.task === 'reason' ? 'an answer' : undefined });
      }, this.delayMs);
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        this.aborted++;
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      }, { once: true });
    });
  }
}

let idn = 0;
const planner: DrawingPlanner = {
  id: 'fake-planner',
  plan(intent: DrawingIntent): OverlayCommand[] {
    const t = intent.targets[0]!;
    const base = { id: `cmd${++idn}`, turnEpoch: intent.epoch, frameId: 'f', ink: 'tutor' as const, precision: 'precise' as const, createdAtMs: Date.now() };
    if (intent.action === 'highlight') return [{ ...base, kind: 'highlight', rects: [t.globalRect] }];
    if (intent.action === 'point_at') return [{ ...base, kind: 'pointer', at: { x: t.globalRect.x, y: t.globalRect.y } }];
    return [{ ...base, kind: 'circle', rect: t.globalRect, label: intent.label }];
  },
};

function snapshot(frameRect = { x: -1920, y: 0, width: 5360, height: 1440 }, mode: 'screen' | 'dom' = 'screen'): ContextSnapshot {
  return {
    snapshotId: 'snap1', frameId: 'frame1', capturedAtMs: Date.now(), mode, overlayMarksVisible: 0,
    frame: { frameId: 'frame1', displayId: 'primary', captureRectGlobalPt: frameRect, imageSizePx: { width: frameRect.width, height: frameRect.height }, scaleFactor: 1 },
  };
}

interface Harness {
  orch: Orchestrator; voice: FakeVoice; grounder: FakeGrounder; dispatcher: OverlayDispatcher;
  sent: Array<{ displayId: string; msg: OverlayRenderMessage }>; events: Array<Omit<TrajectoryEvent, 'seq' | 'schemaVersion' | 'sessionId'>>;
  context: ContextPort & { captures: number };
}

const harnesses: Harness[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const h of harnesses.splice(0)) { h.orch.dispose(); h.dispatcher.dispose(); }
});

function setup(opts: { delayMs?: number; ctx?: Partial<ContextPort>; snap?: ContextSnapshot } = {}): Harness {
  const voice = new FakeVoice();
  // Norm boxes over the 5360-wide frame starting at x = −1920: x 100..150 → GlobalPt −1384..−1116 (left display),
  // x 500..560 → 760..1081.6 (primary), x 340..380 → −97.6..116.8 (crosses the display edge at x = 0).
  const grounder = new FakeGrounder({
    left: { x1: 100, y1: 100, x2: 150, y2: 150 },
    right: { x1: 500, y1: 100, x2: 560, y2: 150 },
    edge: { x1: 340, y1: 100, x2: 380, y2: 150 },
  }, opts.delayMs ?? 5);
  const sent: Harness['sent'] = [];
  const dispatcher = new OverlayDispatcher({ displays: () => DISPLAYS, send: (displayId, msg) => sent.push({ displayId, msg }) });
  const events: Harness['events'] = [];
  const record: SessionRecordPort = { append: (e) => { events.push(e); }, addCapture: () => {}, addTranscript: () => {} };
  const context = {
    captures: 0,
    async mode() { return 'screen' as const; },
    async capture() { context.captures++; return opts.snap ?? snapshot(); },
    domGrounder: () => null,
    async recheck(t: GroundedTarget) { return { status: 'same' as const, target: t }; },
    ...opts.ctx,
  };
  const orch = new Orchestrator({
    providers: { voice, grounder, planner, egress: 'mock', profile: 'test' },
    context, dispatcher, record, sessionId: 's1',
  });
  const h = { orch, voice, grounder, dispatcher, sent, events, context };
  harnesses.push(h);
  return h;
}

const t = () => Date.now();

describe('Orchestrator: tool call → command flow', () => {
  it('captures, grounds, plans, draws and returns the tool output', async () => {
    const h = setup();
    h.voice.emit({ type: 'user.speech_started', tsMs: t() });
    expect(h.orch.phase).toBe('listening');
    expect(h.orch.turnEpoch).toBe(1);
    h.voice.emit({ type: 'user.transcript', text: 'circle it', final: true, tsMs: t() });
    h.voice.emit({ type: 'user.speech_stopped', tsMs: t() });
    expect(h.orch.phase).toBe('thinking');
    h.voice.emit({ type: 'assistant.tool_call', callId: 'c1', name: 'circle', args: { target: 'right', label: 'here' }, tsMs: t() });
    await until(() => h.voice.toolOutputs.length === 1);
    const out = h.voice.toolOutputs[0]!;
    expect(out.callId).toBe('c1');
    expect(out.triggerResponse).toBe(true);
    expect(out.output).toMatchObject({ ok: true, precision: 'precise' });
    const drawn = (out.output as { drawn: string[] }).drawn;
    expect(drawn).toHaveLength(1);
    const draws = h.sent.filter((s) => s.msg.type === 'draw');
    expect(draws).toHaveLength(1);
    expect(draws[0]!.displayId).toBe('primary');
    expect(draws[0]!.msg.displayOrigin).toEqual({ x: 0, y: 0 });
    const cmd = draws[0]!.msg.commands![0]! as Extract<OverlayCommand, { kind: 'circle' }>;
    expect(cmd.turnEpoch).toBe(1);
    expect(cmd.rect.x).toBeCloseTo(760);
    expect(cmd.label).toBe('here');
    const kinds = h.events.map((e) => e.kind);
    for (const k of ['user_utterance', 'tool_call', 'context_snapshot', 'grounding_result', 'overlay_command'] as const) expect(kinds).toContain(k);
    expect(h.events.find((e) => e.kind === 'context_snapshot')!.payload['overlayMarksVisible']).toBe(0);
  });

  it('triggers response.create only once when two tool calls run in parallel in the same epoch', async () => {
    const h = setup({ delayMs: 25 });
    h.voice.emit({ type: 'assistant.tool_call', callId: 'p1', name: 'circle', args: { target: 'left' }, tsMs: t() });
    h.voice.emit({ type: 'assistant.tool_call', callId: 'p2', name: 'circle', args: { target: 'right' }, tsMs: t() });
    await until(() => h.voice.toolOutputs.length === 2);
    expect(h.voice.toolOutputs[0]!.triggerResponse).toBe(false);
    expect(h.voice.toolOutputs[1]!.triggerResponse).toBe(true);
  });

  it('returns not_found when the grounder finds nothing, and draws nothing', async () => {
    const h = setup();
    h.voice.emit({ type: 'assistant.tool_call', callId: 'c2', name: 'point_at', args: { target: 'nowhere' }, tsMs: t() });
    await until(() => h.voice.toolOutputs.length === 1);
    expect(h.voice.toolOutputs[0]!.output).toMatchObject({ ok: false, reason: 'not_found' });
    expect(h.sent.filter((s) => s.msg.type === 'draw')).toHaveLength(0);
  });

  it('maps StaleFrameError to reason stale and ScreenUnavailableError(screen) to screen_permission HUD error', async () => {
    const h1 = setup({
      ctx: {
        async capture() { throw new StaleFrameError('desktop-capturer', 12); },
      },
    });
    h1.voice.emit({ type: 'assistant.tool_call', callId: 'st1', name: 'circle', args: { target: 'right' }, tsMs: t() });
    await until(() => h1.voice.toolOutputs.length === 1);
    expect(h1.voice.toolOutputs[0]!.output).toMatchObject({ ok: false, reason: 'stale' });
    expect(h1.orch.view().error).toBeUndefined();

    const h2 = setup({
      ctx: {
        async capture() { throw new ScreenUnavailableError('Screen Recording permission denied', 'screen'); },
      },
    });
    h2.voice.emit({ type: 'assistant.tool_call', callId: 'perm1', name: 'circle', args: { target: 'right' }, tsMs: t() });
    await until(() => h2.voice.toolOutputs.length === 1);
    expect(h2.voice.toolOutputs[0]!.output).toMatchObject({ ok: false, reason: 'stale' });
    expect(h2.orch.view().error).toMatchObject({ code: 'screen_permission' });
  });

  it('look_closer returns the answer text without drawing', async () => {
    const h = setup();
    h.voice.emit({ type: 'assistant.tool_call', callId: 'c3', name: 'look_closer', args: { question: 'what is this?' }, tsMs: t() });
    await until(() => h.voice.toolOutputs.length === 1);
    expect(h.voice.toolOutputs[0]!.output).toMatchObject({ ok: true, answer: 'an answer', drawn: [] });
  });

  it('uses the DOM fast path in DOM mode and downgrades a moved target to coarse', async () => {
    const domTarget: GroundedTarget = { label: 'Calculer', normBox: { x1: 500, y1: 100, x2: 560, y2: 150 }, globalRect: { x: 800, y: 200, width: 120, height: 40 }, source: 'dom', nodeRef: 'n1' };
    const domGrounder: VisionGrounder = {
      id: 'dom', bboxConvention: 'xyxy-norm1000',
      async ground(req) { return { jobId: req.jobId, targets: [domTarget], latencyMs: 1, providerId: 'dom', model: 'dom' }; },
    };
    const h = setup({
      snap: snapshot(undefined, 'dom'),
      ctx: {
        domGrounder: () => domGrounder,
        async recheck(tg) { return { status: 'moved', target: { ...tg, globalRect: { ...tg.globalRect, y: 260 } } }; },
      },
    });
    h.voice.emit({ type: 'assistant.tool_call', callId: 'c4', name: 'circle', args: { target: 'button', dom_text: 'Calculer' }, tsMs: t() });
    await until(() => h.voice.toolOutputs.length === 1);
    expect(h.grounder.aborted).toBe(0);
    expect(h.voice.toolOutputs[0]!.output).toMatchObject({ ok: true, precision: 'coarse' });
    const cmd = h.sent.find((s) => s.msg.type === 'draw')!.msg.commands![0]! as Extract<OverlayCommand, { kind: 'circle' }>;
    expect(cmd.rect.y).toBe(260);
    expect(cmd.precision).toBe('coarse');
  });

  it('returns stale when the DOM element is gone at recheck', async () => {
    const domGrounder: VisionGrounder = {
      id: 'dom', bboxConvention: 'xyxy-norm1000',
      async ground(req) { return { jobId: req.jobId, targets: [{ label: 'x', normBox: { x1: 1, y1: 1, x2: 2, y2: 2 }, globalRect: { x: 1, y: 1, width: 1, height: 1 }, source: 'dom', nodeRef: 'n2' }], latencyMs: 1, providerId: 'dom', model: 'dom' }; },
    };
    const h = setup({ snap: snapshot(undefined, 'dom'), ctx: { domGrounder: () => domGrounder, async recheck() { return { status: 'gone' }; } } });
    h.voice.emit({ type: 'assistant.tool_call', callId: 'c5', name: 'circle', args: { target: 'x' }, tsMs: t() });
    await until(() => h.voice.toolOutputs.length === 1);
    expect(h.voice.toolOutputs[0]!.output).toMatchObject({ ok: false, reason: 'stale' });
  });
});

describe('Orchestrator: barge-in (D9) and spoken ack (D8)', () => {
  it('increments the epoch, interrupts with played ms, aborts grounding, never draws old epoch and never requests response.create', async () => {
    const h = setup({ delayMs: 200 });
    h.voice.emit({ type: 'user.speech_started', tsMs: t() });
    h.voice.emit({ type: 'user.speech_stopped', tsMs: t() });
    h.voice.emit({ type: 'assistant.tool_call', callId: 'old', name: 'circle', args: { target: 'right' }, tsMs: t() });
    h.voice.emit({ type: 'assistant.audio_started', itemId: 'item1', tsMs: t() });
    expect(h.orch.phase).toBe('speaking');
    const epochBefore = h.orch.turnEpoch;
    await sleep(60);
    h.voice.emit({ type: 'user.speech_started', tsMs: t() }); // barge-in
    expect(h.orch.turnEpoch).toBe(epochBefore + 1);
    expect(h.orch.phase).toBe('listening');
    expect(h.voice.interrupts).toHaveLength(1);
    expect(h.voice.interrupts[0]!.itemId).toBe('item1');
    expect(h.voice.interrupts[0]!.playedMs).toBeGreaterThanOrEqual(50);
    await until(() => h.voice.toolOutputs.length === 1);
    expect(h.voice.toolOutputs[0]!.output).toMatchObject({ ok: false, reason: 'cancelled', note: 'delegation cancelled' });
    expect(h.voice.toolOutputs[0]!.triggerResponse).toBe(false);
    expect(h.grounder.aborted).toBe(1);
    await sleep(250);
    expect(h.sent.filter((s) => s.msg.type === 'draw')).toHaveLength(0);
    expect(h.dispatcher.drawLog.filter((d) => d.epoch === epochBefore)).toHaveLength(0);
    const types = h.sent.map((s) => s.msg.type);
    expect(types).toContain('finish-drawing');
    expect(types).toContain('dim');
    expect(h.events.find((e) => e.kind === 'barge_in')!.payload).toMatchObject({ epochBefore, epochAfter: epochBefore + 1, itemId: 'item1' });
  });

  it('rejects late tool calls, audio and text arriving after barge-in until the user closes their turn', async () => {
    const h = setup();
    h.voice.emit({ type: 'user.speech_started', tsMs: t() });
    h.voice.emit({ type: 'user.speech_stopped', tsMs: t() });
    h.voice.emit({ type: 'assistant.audio_started', itemId: 'old_audio', tsMs: t() });
    h.voice.emit({ type: 'user.speech_started', tsMs: t() }); // barge-in

    // Late events from the cancelled response arrive on the wire while user is still speaking.
    h.voice.emit({ type: 'assistant.audio_started', itemId: 'late_audio', tsMs: t() });
    h.voice.emit({ type: 'assistant.text_delta', itemId: 'late_audio', delta: 'stale words', tsMs: t() });
    h.voice.emit({ type: 'assistant.tool_call', callId: 'late_call', name: 'circle', args: { target: 'right' }, tsMs: t() });

    await until(() => h.voice.toolOutputs.length === 1);
    expect(h.voice.toolOutputs[0]).toMatchObject({
      callId: 'late_call',
      output: { ok: false, reason: 'cancelled' },
      triggerResponse: false,
    });
    expect(h.orch.phase).toBe('listening');
    expect(h.sent.filter((s) => s.msg.type === 'draw')).toHaveLength(0);

    // Once the user finishes speaking, new assistant tool calls are accepted normally.
    h.voice.emit({ type: 'user.speech_stopped', tsMs: t() });
    h.voice.emit({ type: 'assistant.tool_call', callId: 'fresh_call', name: 'circle', args: { target: 'right' }, tsMs: t() });
    await until(() => h.voice.toolOutputs.length === 2);
    expect(h.voice.toolOutputs[1]).toMatchObject({
      callId: 'fresh_call',
      output: { ok: true },
      triggerResponse: true,
    });
    expect(h.sent.filter((s) => s.msg.type === 'draw')).toHaveLength(1);
  });

  it('never sends a cancelled tool output to a newly swapped voice provider', async () => {
    const h = setup({ delayMs: 200 });
    h.voice.emit({ type: 'assistant.tool_call', callId: 'pre_swap', name: 'circle', args: { target: 'right' }, tsMs: t() });
    await sleep(20);
    const nextVoice = new FakeVoice();
    h.orch.setProviders({ voice: nextVoice, grounder: h.grounder, planner, egress: 'mock', profile: 'next' });
    await sleep(80);
    expect(nextVoice.toolOutputs).toHaveLength(0);
    expect(h.voice.toolOutputs).toHaveLength(0);
  });

  it('issues a spoken ack when thinking lasts longer than 1.2 s (D8)', async () => {
    vi.useFakeTimers();
    const h = setup({ delayMs: 5000 });
    h.voice.emit({ type: 'user.speech_started', tsMs: t() });
    h.voice.emit({ type: 'user.speech_stopped', tsMs: t() });
    expect(h.orch.phase).toBe('thinking');
    await vi.advanceTimersByTimeAsync(THINKING_ACK_MS + 10);
    expect(h.orch.view().thinkingSlow).toBe(true);
    expect(h.voice.acks).toEqual(['Looking closely…']);
    expect(h.events.find((e) => e.kind === 'latency' && e.payload['stage'] === 'thinking')?.payload['ack']).toBe('voice+hud');
  });

  it('drops delayed (unstarted) commands of the old epoch', async () => {
    const h = setup();
    const delayed: OverlayCommand = { kind: 'pointer', id: 'late', turnEpoch: 0, frameId: 'f', ink: 'tutor', precision: 'precise', at: { x: 10, y: 10 }, delayMs: 80, createdAtMs: t() };
    h.dispatcher.draw([delayed]);
    expect(h.dispatcher.pendingCount()).toBe(1);
    h.voice.emit({ type: 'assistant.audio_started', itemId: 'i', tsMs: t() });
    h.voice.emit({ type: 'user.speech_started', tsMs: t() });
    expect(h.dispatcher.pendingCount()).toBe(0);
    await sleep(120);
    expect(h.sent.filter((s) => s.msg.type === 'draw')).toHaveLength(0);
  });

  it('linger starts on entry into idle, pauses while listening', async () => {
    const h = setup();
    h.voice.emit({ type: 'user.speech_started', tsMs: t() });
    h.voice.emit({ type: 'user.speech_stopped', tsMs: t() });
    h.voice.emit({ type: 'assistant.audio_started', itemId: 'a', tsMs: t() });
    h.voice.emit({ type: 'assistant.audio_done', itemId: 'a', tsMs: t() });
    h.voice.emit({ type: 'assistant.response_done', itemId: 'a', status: 'completed', tsMs: t() });
    expect(h.orch.phase).toBe('idle');
    const types = h.sent.map((s) => s.msg.type);
    expect(types.indexOf('dim')).toBeLessThan(types.indexOf('undim'));
    expect(types[types.length - 1]).toBe('linger-start');
  });

  it('toggle talk: first press starts, second press sends', async () => {
    const h = setup();
    await h.orch.talk();
    expect(h.orch.phase).toBe('listening');
    await h.orch.talk();
    expect(h.voice.calls).toEqual(['startTalking', 'stopTalking']);
    expect(h.orch.phase).toBe('thinking');
  });
});

describe('Orchestrator + dispatcher: routing across displays (§G.3)', () => {
  it('routes by geometry: left display, primary, and both for a mark crossing the edge', async () => {
    const h = setup();
    for (const [i, target] of ['left', 'right'].entries()) {
      h.voice.emit({ type: 'assistant.tool_call', callId: `r${i}`, name: 'circle', args: { target }, tsMs: t() });
      await until(() => h.voice.toolOutputs.length === i + 1);
    }
    h.voice.emit({ type: 'assistant.tool_call', callId: 'r2', name: 'circle', args: { target: 'edge' }, tsMs: t() });
    await until(() => h.voice.toolOutputs.length === 3);
    const draws = h.sent.filter((s) => s.msg.type === 'draw');
    expect(draws.map((d) => d.displayId).slice(0, 2)).toEqual(['left', 'primary']);
    expect(draws.map((d) => d.displayId).slice(2).sort()).toEqual(['left', 'primary']);
    // each overlay gets its own origin
    expect(draws[0]!.msg.displayOrigin).toEqual({ x: -1920, y: 0 });
    expect(draws[1]!.msg.displayOrigin).toEqual({ x: 0, y: 0 });
  });
});
