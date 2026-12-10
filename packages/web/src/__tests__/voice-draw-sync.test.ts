// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TranscriptCueWatcher,
  VoiceDrawChoreographer,
  computeCueOffset,
  type ChoreographedBeat,
} from '../voice-draw-sync';
import {
  WEB_GUIDE_TOOLS,
  WebRealtimeGuide,
  ZERO_FILLER_PROMPT_RULE,
  buildGenericGuideInstructions,
  buildGuideInstructions,
} from '../realtime-guide';
import type { WebOverlayEngine } from '../overlay-engine';
import type { WebWhiteboard } from '../whiteboard';

interface SentEvent {
  type: string;
  item?: { type?: string; call_id?: string; output?: string };
  response?: Record<string, unknown>;
  [key: string]: unknown;
}

function makeFakeDataChannel() {
  const sent: SentEvent[] = [];
  const dc = {
    readyState: 'open' as RTCDataChannelState,
    onmessage: null as ((ev: MessageEvent) => void) | null,
    onclose: null as (() => void) | null,
    send(payload: string) {
      sent.push(JSON.parse(payload) as SentEvent);
    },
    close() {
      dc.readyState = 'closed';
    },
    receive(ev: Record<string, unknown>) {
      dc.onmessage?.({ data: JSON.stringify(ev) } as MessageEvent);
    },
  };
  return { dc, sent };
}

function makeStubOverlay(): WebOverlayEngine {
  return {
    beginTurn: vi.fn(),
    setDimmed: vi.fn(),
    pauseLinger: vi.fn(),
    startLinger: vi.fn(),
    finishInFlight: vi.fn(),
    setSpeechHint: vi.fn(),
    clear: vi.fn(),
    focus: vi.fn(async () => ({ ok: true, id: 'wm_focus_1' })),
    focusMany: vi.fn(async () => ({ ok: true, found: true, shown: [], missing: [] })),
  } as unknown as WebOverlayEngine;
}

function makeStubWhiteboard(): WebWhiteboard {
  return {
    clear: vi.fn(),
    close: vi.fn(),
    drawSketchBoard: vi.fn(() => 'wb_sketch_1'),
    apply: vi.fn(async () => ({ ok: true })),
  } as unknown as WebWhiteboard;
}

function mountTarget(id: string, rect: { left: number; top: number; width: number; height: number }): HTMLElement {
  const el = document.createElement('div');
  el.setAttribute('data-guide-id', id);
  el.textContent = id;
  el.getBoundingClientRect = () =>
    ({
      left: rect.left,
      top: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      width: rect.width,
      height: rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }) as DOMRect;
  document.body.appendChild(el);
  return el;
}

describe('computeCueOffset', () => {
  it('computes exact start/draw ratios from cueWord (accent and case insensitive)', () => {
    const res = computeCueOffset('Regardez la latence élevée sur le worker.', 'élevée');
    expect(res.charIndex).toBeGreaterThan(10);
    expect(res.startRatio).toBeGreaterThan(0.25);
    expect(res.startRatio).toBeLessThan(0.75);
    expect(res.drawRatio).toBeGreaterThan(0.18);
    expect(res.estimatedDurationMs).toBeGreaterThanOrEqual(900);
  });

  it('defaults to immediate drawing when cueWord is omitted or missing', () => {
    const omitted = computeCueOffset('Look at the error rate.');
    expect(omitted.charIndex).toBe(-1);
    expect(omitted.startRatio).toBeLessThan(0.1);
    expect(omitted.drawRatio).toBeGreaterThan(0.6);

    const absent = computeCueOffset('Look at the error rate.', 'nonexistent');
    expect(absent.charIndex).toBe(-1);
    expect(absent.startRatio).toBeLessThan(0.1);
  });
});

describe('TranscriptCueWatcher (live Realtime stream sync)', () => {
  it('fires queued visual marks mid-sentence across split transcript deltas', () => {
    const triggered: string[] = [];
    const watcher = new TranscriptCueWatcher({
      onTrigger: (item) => triggered.push(item.id ?? item.cueWord ?? ''),
    });

    watcher.enqueueMany([
      { id: 'c1', cueWord: 'error rate', draw: { kind: 'circle', target: 'metric-errors' } },
      { id: 'c2', cueWord: 'worker', draw: { kind: 'arrow', from: 'metric-errors', to: 'svc-worker' } },
      { id: 'c3', cueWord: 'canary', draw: { kind: 'underline', target: 'tab-deployments' } },
    ]);

    expect(watcher.feedDelta('Look at the err')).toHaveLength(0);
    expect(watcher.feedDelta('or rate spike on screen')).toHaveLength(1);
    expect(triggered).toEqual(['c1']);

    expect(watcher.feedDelta(' — it connects to the queue-work')).toHaveLength(0);
    expect(watcher.feedDelta('er service.')).toHaveLength(1);
    expect(triggered).toEqual(['c1', 'c2']);
    expect(watcher.pendingCount()).toBe(1);

    // Flush remaining when audio finishes even if paraphrased
    const flushed = watcher.flushRemaining();
    expect(flushed).toHaveLength(1);
    expect(triggered).toEqual(['c1', 'c2', 'c3']);
    expect(watcher.pendingCount()).toBe(0);
  });
});

describe('VoiceDrawChoreographer', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    mountTarget('metric-errors', { left: 40, top: 60, width: 140, height: 60 });
    mountTarget('svc-worker', { left: 40, top: 240, width: 320, height: 40 });
    mountTarget('tab-deployments', { left: 260, top: 20, width: 120, height: 32 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('prefetches beat i+1 audio while beat i plays and draws circle + arrow + sketch_beat in lockstep', async () => {
    const fetchCalls: string[] = [];
    const createdAudios: Array<{
      src: string;
      duration: number;
      currentTime: number;
      paused: boolean;
      play: () => Promise<void>;
      pause: () => void;
      onplaying: (() => void) | null;
      onended: (() => void) | null;
      onerror: (() => void) | null;
    }> = [];

    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
      fetchCalls.push(body.text ?? '');
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ url: `https://example.test/tts/${fetchCalls.length}.mp3` }),
      } as unknown as Response;
    });

    const whiteboard = makeStubWhiteboard();
    const overlay = makeStubOverlay();

    const choreographer = new VoiceDrawChoreographer({
      overlay,
      whiteboard,
      speakEndpoint: '/api/voice/speak',
      fetchImpl: mockFetch,
      fallbackTimeScale: 0.02,
      createAudio: () => {
        const fakeAudio = {
          src: '',
          duration: 2.0,
          currentTime: 0,
          paused: true,
          onplaying: null as (() => void) | null,
          onended: null as (() => void) | null,
          onerror: null as (() => void) | null,
          play() {
            fakeAudio.paused = false;
            queueMicrotask(() => {
              fakeAudio.onplaying?.();
              fakeAudio.currentTime = 1.2;
              setTimeout(() => {
                fakeAudio.currentTime = 2.0;
                fakeAudio.onended?.();
              }, 8);
            });
            return Promise.resolve();
          },
          pause() {
            fakeAudio.paused = true;
          },
        };
        createdAudios.push(fakeAudio);
        return fakeAudio as unknown as HTMLAudioElement;
      },
    });

    const beats: ChoreographedBeat[] = [
      {
        say: 'First, look at the error rate spike.',
        cueWord: 'error rate',
        draw: { kind: 'circle', target: 'metric-errors', label: '0.42%', color: 'ember' },
      },
      {
        say: 'It connects directly to queue-worker.',
        cueWord: 'connects',
        draw: { kind: 'arrow', from: 'metric-errors', to: 'svc-worker', label: 'Root cause', color: 'ember' },
      },
      {
        say: 'Here is step one on the whiteboard.',
        draw: { kind: 'sketch_beat', title: 'Inspect Retry Queue', subtitle: 'eu-west worker', icon: 'warning', badge: '1' },
      },
      {
        say: 'And step two adds the canary check.',
        draw: { kind: 'sketch_beat', title: 'Check Canary', icon: 'rocket', badge: '2' },
      },
    ];

    const res = await choreographer.play(beats, { title: 'Incident Walkthrough' });
    expect(res.completed).toBe(true);
    expect(res.aborted).toBe(false);
    expect(res.spoken).toBe(true);
    expect(res.spokenBeats).toBe(4);
    expect(res.beatsCompleted).toBe(4);
    expect(fetchCalls).toHaveLength(4);
    expect(createdAudios).toHaveLength(4);
    // Circle + cross-element arrow rendered on SVG stage
    expect(choreographer.getActiveMarkCount()).toBe(2);
    // First sketch_beat drew SketchBoard, second appended via addBeat
    expect(whiteboard.drawSketchBoard).toHaveBeenCalledTimes(1);
    expect(whiteboard.apply).toHaveBeenCalledTimes(1);

    choreographer.destroy();
  });

  it('supports instant <50ms barge-in stop() while keeping already-drawn marks visible', async () => {
    let audioPaused = false;
    const mockFetch = vi.fn(async () => ({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ url: 'https://example.test/long.mp3' }),
    })) as unknown as typeof fetch;

    const choreographer = new VoiceDrawChoreographer({
      speakEndpoint: '/api/voice/speak',
      fetchImpl: mockFetch,
      createAudio: () =>
        ({
          src: '',
          duration: 10,
          currentTime: 0,
          paused: false,
          onplaying: null as (() => void) | null,
          onended: null as (() => void) | null,
          onerror: null as (() => void) | null,
          play() {
            queueMicrotask(() => this.onplaying?.());
            return Promise.resolve();
          },
          pause() {
            audioPaused = true;
          },
        }) as unknown as HTMLAudioElement,
    });

    const playPromise = choreographer.play([
      {
        say: 'Beat one never finishes naturally.',
        draw: { kind: 'circle', target: 'metric-errors', color: 'ember' },
      },
      {
        say: 'Beat two should never start.',
        draw: { kind: 'underline', target: 'svc-worker', color: 'amber' },
      },
    ]);

    await new Promise((r) => setTimeout(r, 10));
    expect(choreographer.isPlaying()).toBe(true);
    expect(choreographer.getActiveMarkCount()).toBe(1);

    const tStop = performance.now();
    choreographer.stop();
    const res = await playPromise;
    const stopMs = performance.now() - tStop;

    expect(stopMs).toBeLessThan(50);
    expect(res.aborted).toBe(true);
    expect(res.completed).toBe(false);
    expect(audioPaused).toBe(true);
    // Already-drawn mark stays visible after barge-in stop!
    expect(choreographer.getActiveMarkCount()).toBe(1);

    choreographer.destroy();
  });

  it('uses speechSynthesis onboundary fallback when server TTS is disabled', async () => {
    const utterances: Array<{
      text: string;
      lang: string;
      onstart: (() => void) | null;
      onboundary: ((ev: SpeechSynthesisEvent) => void) | null;
      onend: (() => void) | null;
      onerror: (() => void) | null;
    }> = [];

    class FakeUtterance {
      lang = '';
      onstart: (() => void) | null = null;
      onboundary: ((ev: SpeechSynthesisEvent) => void) | null = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public readonly text: string) {
        utterances.push(this);
      }
    }

    const cancelSpy = vi.fn();
    Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: FakeUtterance, configurable: true });
    Object.defineProperty(window, 'speechSynthesis', {
      value: {
        speak: (u: FakeUtterance) => {
          setTimeout(() => {
            u.onstart?.();
            u.onboundary?.({ charIndex: 12 } as SpeechSynthesisEvent);
            setTimeout(() => u.onend?.(), 10);
          }, 5);
        },
        cancel: cancelSpy,
      },
      configurable: true,
    });

    const choreographer = new VoiceDrawChoreographer({
      speakEndpoint: null,
      preferSpeechSynthesis: true,
      fallbackTimeScale: 0.02,
    });

    const res = await choreographer.play([
      {
        say: 'Look at the error rate right here.',
        cueWord: 'error rate',
        draw: { kind: 'circle', target: 'metric-errors', color: 'teal' },
      },
    ]);

    expect(res.completed).toBe(true);
    expect(res.spoken).toBe(true);
    expect(res.spokenBeats).toBe(1);
    expect(utterances).toHaveLength(1);
    expect(choreographer.getActiveMarkCount()).toBe(1);
    choreographer.destroy();
  });

  it('returns spoken: false and spokenBeats: 0 when audio playback fails and falls back to silent timer', async () => {
    // Ensure speechSynthesis is unavailable in this test
    Object.defineProperty(window, 'speechSynthesis', { value: undefined, configurable: true });
    Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: undefined, configurable: true });

    const failingFetch = vi.fn(async () => ({
      ok: false,
      status: 503,
      headers: { get: () => 'application/json' },
    })) as unknown as typeof fetch;

    const choreographer = new VoiceDrawChoreographer({
      speakEndpoint: '/api/voice/speak',
      fetchImpl: failingFetch,
      fallbackTimeScale: 0.01,
    });

    const res = await choreographer.play([
      {
        say: 'Error rate spiked to 0.42 percent.',
        cueWord: 'Error rate',
        draw: { kind: 'circle', target: 'metric-errors', color: 'ember' },
      },
      {
        say: 'It connects to queue-worker.',
        cueWord: 'connects',
        draw: { kind: 'arrow', from: 'metric-errors', to: 'svc-worker', color: 'ember' },
      },
    ]);

    expect(res.completed).toBe(true);
    expect(res.aborted).toBe(false);
    expect(res.beatsCompleted).toBe(2);
    expect(res.spoken).toBe(false);
    expect(res.spokenBeats).toBe(0);
    expect(choreographer.getActiveMarkCount()).toBe(2);
    choreographer.destroy();
  });
});

describe('Structural Zero-Filler & explain_and_draw integration in WebRealtimeGuide', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('enforces strict ZERO FILLER rules and LeClicky branding in both guide prompts', () => {
    const generic = buildGenericGuideInstructions();
    const clinical = buildGuideInstructions();
    expect(ZERO_FILLER_PROMPT_RULE).toContain('ZÉRO FILLER');
    expect(generic).toContain('LeClicky');
    expect(generic).toContain('ZÉRO FILLER');
    expect(generic).toContain('explain_and_draw');
    expect(generic).not.toMatch(/Hey\s*(?:Le)?Clicky/i);
    expect(clinical).toContain('LeClicky');
    expect(clinical).toContain('ZÉRO FILLER');
    expect(clinical).not.toMatch(/Hey\s*(?:Le)?Clicky/i);
    expect(WEB_GUIDE_TOOLS.some((t) => t.name === 'explain_and_draw')).toBe(true);
  });

  it('silentToolFirst sends Phase 1 with output_modalities:["text"] and Phase 2 audio only after grounded tools', async () => {
    vi.useFakeTimers();
    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: makeStubWhiteboard(),
      mode: 'hands-free',
      silentToolFirst: true,
      enableVisualCapture: false,
      onExtraTool: async () => ({ ok: true, value: '0.42%' }),
    });

    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);

    // User finishes speaking -> hands-free committed triggers Phase 1 text-only probe!
    dc.receive({ type: 'input_audio_buffer.speech_started', item_id: 'u1' });
    dc.receive({ type: 'input_audio_buffer.committed', item_id: 'u1' });

    const phase1 = sent.find((e) => e.type === 'response.create');
    expect(phase1).toBeTruthy();
    expect(phase1?.response?.output_modalities).toEqual(['text']);

    // Model calls tool silently during Phase 1 (zero audio possible!)
    dc.receive({ type: 'response.created', response: { id: 'resp_p1' } });
    dc.receive({
      type: 'response.function_call_arguments.done',
      call_id: 'call_z1',
      name: 'inspect_metrics',
      arguments: '{}',
    });
    dc.receive({ type: 'response.done', response: { id: 'resp_p1', status: 'completed' } });
    await vi.advanceTimersByTimeAsync(0);

    // Phase 2 audio response is triggered cleanly after tool output
    const creates = sent.filter((e) => e.type === 'response.create');
    expect(creates).toHaveLength(2);
    expect(creates[1]?.response?.output_modalities).toBeUndefined();
    expect(creates[1]?.response?.tool_choice).toBe('auto');
  });

  it('silentToolFirst speaks grounded direct answer via Phase 2 audio when Phase 1 needs no tools', async () => {
    vi.useFakeTimers();
    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: makeStubWhiteboard(),
      mode: 'hands-free',
      silentToolFirst: true,
      enableVisualCapture: false,
    });

    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);

    dc.receive({ type: 'input_audio_buffer.speech_started', item_id: 'u2' });
    dc.receive({ type: 'input_audio_buffer.committed', item_id: 'u2' });

    dc.receive({ type: 'response.created', response: { id: 'resp_direct' } });
    dc.receive({ type: 'response.output_text.delta', delta: 'Error rate is 0.42 percent.' });
    dc.receive({ type: 'response.done', response: { id: 'resp_direct', status: 'completed' } });
    await vi.advanceTimersByTimeAsync(0);

    const creates = sent.filter((e) => e.type === 'response.create');
    expect(creates).toHaveLength(2);
    expect(creates[0]?.response?.output_modalities).toEqual(['text']);
    expect(creates[1]?.response?.conversation).toBe('none');
    expect(creates[1]?.response?.output_modalities).toEqual(['audio']);
    expect(creates[1]?.response?.tool_choice).toBe('none');
  });

  it('filler-audio guard clears remote audio buffer immediately if a tool call arrives mid-preamble', async () => {
    vi.useFakeTimers();
    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: makeStubWhiteboard(),
      silentToolFirst: false,
      enableVisualCapture: false,
      onExtraTool: async () => ({ ok: true }),
    });

    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);

    dc.receive({ type: 'response.created', response: { id: 'resp_filler' } });
    dc.receive({ type: 'output_audio_buffer.started' });
    dc.receive({ type: 'response.output_audio_transcript.delta', delta: 'Hey vas-y je vais te faire ça...' });
    dc.receive({
      type: 'response.function_call_arguments.done',
      call_id: 'call_guard',
      name: 'read_page',
      arguments: '{}',
    });
    await vi.advanceTimersByTimeAsync(0);

    // Filler preamble audio is immediately killed via output_audio_buffer.clear!
    expect(sent.some((e) => e.type === 'output_audio_buffer.clear')).toBe(true);
  });

  it('executes explain_and_draw without emitting duplicate Realtime continuation when audio plays and stops on barge-in', async () => {
    mountTarget('metric-errors', { left: 40, top: 60, width: 140, height: 60 });
    const mockFetch = vi.fn(async () => ({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ url: 'https://example.test/tts/beat1.mp3' }),
    })) as unknown as typeof fetch;

    const choreographer = new VoiceDrawChoreographer({
      speakEndpoint: '/api/voice/speak',
      fetchImpl: mockFetch,
      fallbackTimeScale: 0.01,
      createAudio: () =>
        ({
          src: '',
          duration: 1.0,
          currentTime: 0,
          paused: true,
          onplaying: null as (() => void) | null,
          onended: null as (() => void) | null,
          onerror: null as (() => void) | null,
          play() {
            this.paused = false;
            queueMicrotask(() => {
              this.onplaying?.();
              setTimeout(() => {
                this.currentTime = 1.0;
                this.onended?.();
              }, 5);
            });
            return Promise.resolve();
          },
          pause() {
            this.paused = true;
          },
        }) as unknown as HTMLAudioElement,
    });
    const stopSpy = vi.spyOn(choreographer, 'stop');

    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: makeStubWhiteboard(),
      choreographer,
      enableVisualCapture: false,
    });

    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);

    dc.receive({ type: 'response.created', response: { id: 'resp_ed' } });
    dc.receive({
      type: 'response.function_call_arguments.done',
      call_id: 'call_ed',
      name: 'explain_and_draw',
      arguments: JSON.stringify({
        beats: [
          {
            say: 'Look at the error rate spike.',
            cueWord: 'error rate',
            draw: { kind: 'circle', target: 'metric-errors', color: 'ember' },
          },
        ],
      }),
    });
    dc.receive({ type: 'response.done', response: { id: 'resp_ed', status: 'completed' } });

    await new Promise((r) => setTimeout(r, 80));

    const toolOutput = sent.find((e) => e.item?.call_id === 'call_ed');
    expect(toolOutput).toBeTruthy();
    const parsedOut = JSON.parse(toolOutput!.item!.output!) as Record<string, unknown>;
    expect(parsedOut.ok).toBe(true);
    expect(parsedOut.spoken).toBe(true);
    expect(parsedOut.spokenBeats).toBe(1);
    expect(parsedOut.beatsCompleted).toBe(1);
    // No duplicate Realtime spoken continuation emitted when choreographer genuinely spoke!
    expect(sent.filter((e) => e.type === 'response.create')).toHaveLength(0);

    // Barge-in stops choreographer immediately
    dc.receive({ type: 'input_audio_buffer.speech_started', item_id: 'u_barge' });
    expect(stopSpy).toHaveBeenCalled();

    guide.destroy();
  });

  it('allows Realtime spoken follow-up when explain_and_draw falls back to silent timer (spoken: false)', async () => {
    Object.defineProperty(window, 'speechSynthesis', { value: undefined, configurable: true });
    Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: undefined, configurable: true });
    mountTarget('metric-errors', { left: 40, top: 60, width: 140, height: 60 });

    const choreographer = new VoiceDrawChoreographer({
      speakEndpoint: null,
      preferSpeechSynthesis: false,
      fallbackTimeScale: 0.01,
    });

    const guide = new WebRealtimeGuide({
      overlay: makeStubOverlay(),
      whiteboard: makeStubWhiteboard(),
      choreographer,
      enableVisualCapture: false,
    });

    const { dc, sent } = makeFakeDataChannel();
    guide.attachDataChannel(dc);

    dc.receive({ type: 'response.created', response: { id: 'resp_silent' } });
    dc.receive({
      type: 'response.function_call_arguments.done',
      call_id: 'call_silent',
      name: 'explain_and_draw',
      arguments: JSON.stringify({
        beats: [
          {
            say: 'Look at the error rate spike.',
            cueWord: 'error rate',
            draw: { kind: 'circle', target: 'metric-errors', color: 'ember' },
          },
        ],
      }),
    });
    dc.receive({ type: 'response.done', response: { id: 'resp_silent', status: 'completed' } });

    await vi.waitFor(
      () => {
        expect(sent.find((e) => e.item?.call_id === 'call_silent')).toBeTruthy();
      },
      { timeout: 1000, interval: 10 },
    );

    const toolOutput = sent.find((e) => e.item?.call_id === 'call_silent');
    expect(toolOutput).toBeTruthy();
    const parsedOut = JSON.parse(toolOutput!.item!.output!) as Record<string, unknown>;
    expect(parsedOut.ok).toBe(true);
    expect(parsedOut.spoken).toBe(false);
    expect(parsedOut.spokenBeats).toBe(0);
    expect(parsedOut.beatsCompleted).toBe(1);
    // Realtime MUST be triggered to speak so the user never gets dead silence!
    expect(sent.filter((e) => e.type === 'response.create')).toHaveLength(1);

    guide.destroy();
  });

  it('clears choreographed circles and arrows on clear_drawings, clear_marks, and route change', async () => {
    mountTarget('metric-errors', { left: 40, top: 60, width: 140, height: 60 });
    mountTarget('svc-worker', { left: 40, top: 240, width: 320, height: 40 });
    const overlay = makeStubOverlay();
    const choreographer = new VoiceDrawChoreographer({
      overlay,
      speakEndpoint: null,
      preferSpeechSynthesis: false,
      fallbackTimeScale: 0.01,
    });

    const guide = new WebRealtimeGuide({
      overlay,
      whiteboard: makeStubWhiteboard(),
      choreographer,
      enableVisualCapture: false,
    });

    await choreographer.play([
      {
        say: 'Error rate spike.',
        draw: { kind: 'circle', target: 'metric-errors', color: 'ember' },
      },
      {
        say: 'Points to queue-worker.',
        draw: { kind: 'arrow', from: 'metric-errors', to: 'svc-worker', color: 'ember' },
      },
    ]);
    expect(choreographer.getActiveMarkCount()).toBe(2);

    // clear_drawings removes all choreographed circles & arrows
    const resDrawings = await guide.invokeTool('clear_drawings');
    expect(resDrawings.ok).toBe(true);
    expect(choreographer.getActiveMarkCount()).toBe(0);

    // Draw again -> clear_marks removes choreographed marks
    await choreographer.executeDrawAction({ kind: 'circle', target: 'metric-errors', color: 'teal' }, { durationMs: 0 });
    expect(choreographer.getActiveMarkCount()).toBe(1);
    const resMarks = await guide.invokeTool('clear_marks');
    expect(resMarks.ok).toBe(true);
    expect(choreographer.getActiveMarkCount()).toBe(0);

    // Draw again -> notifyRouteChange removes choreographed marks
    await choreographer.executeDrawAction({ kind: 'arrow', from: 'metric-errors', to: 'svc-worker', color: 'amber' }, { durationMs: 0 });
    expect(choreographer.getActiveMarkCount()).toBe(1);
    guide.notifyRouteChange('/deployments');
    expect(choreographer.getActiveMarkCount()).toBe(0);

    guide.destroy();
  });
});
