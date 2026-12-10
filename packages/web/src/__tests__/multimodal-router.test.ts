import { afterEach, expect, it, vi } from 'vitest';
import type { JobEvent, ToolReceipt, TurnBinding } from '@leclicky/core/multimodal';
import type { RealtimeClientEvent } from '@leclicky/core/openai-events';
import { MultimodalRouter, type BackgroundToolContext, type MultimodalRouterOptions, type RouterTool, type RouterToolResult } from '../multimodal-router.js';
import { fitTurnFrameForDataChannel } from '../video-ar.js';
import { primeAudioElement } from '../video-turn.js';

const binding: TurnBinding = { sessionGen: 1, turnGen: 2, subjectId: 'oak', threadId: 'first', frameId: 7 };
const create = { type: 'response.create' };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
function harness(opts: Partial<MultimodalRouterOptions> = {}) {
  const events: RealtimeClientEvent[] = [];
  const jobs: JobEvent[] = [];
  const result = deferred<RouterToolResult>();
  const admit = vi.fn(async (_args: object, _ctx: BackgroundToolContext) => ({ completion: result.promise }));
  const speak = vi.fn<NonNullable<MultimodalRouterOptions['speakApproved']>>(async () => {});
  const tools: Record<string, RouterTool> = {
    inspect: { tier: 'vlm', admit, deliverMode: 'injectAndRespond' },
    think: { tier: 'deep', admit, deliverMode: 'speakDirectly', acknowledgement: { text: 'Checking', clipId: 'wait' } },
    ...opts.tools,
  };
  const router = new MultimodalRouter({
    playbackPolicy: 'native', binding, onJobEvent: event => jobs.push(event),
    send: batch => { events.push(...batch); }, speakApproved: speak, ...opts, tools,
  });
  const call = (toolName = 'inspect', callId = 'c1') => router.dispatchToolCall({ callId, toolName, args: {} });
  const receive = (type: string, id: string) => router.handleRealtimeEvent({ type, response_id: id, response: { id } });
  const requests = () => events.filter(e => e.type === 'response.create');
  const items = (type: string) => events.filter(e => (e.item as { type?: string })?.type === type);
  const statuses = (job: ToolReceipt) => jobs.filter(e => e.jobId === job.jobId).map(e => e.status);
  return { router, events, jobs, call, receive, requests, items, statuses, result, admit, speak };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('reserves synchronously and delivers a result that beats response.created exactly once', async () => {
  vi.useFakeTimers();
  const h = harness();
  const receipt = await h.call();
  expect(h.router.responseState).toBe('reserved');
  await vi.advanceTimersByTimeAsync(0);
  h.result.resolve({ data: { count: 3 } });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.items('message')).toHaveLength(0);
  expect(h.requests()).toHaveLength(1);
  h.receive('response.created', 'r1');
  h.receive('response.done', 'unrelated');
  expect(h.router.responseState).toBe('generating');
  h.receive('response.done', 'r1');
  expect(h.requests()).toHaveLength(2);
  expect(h.items('message')).toHaveLength(1);
  expect(h.statuses(receipt)).toEqual(['queued', 'running', 'completed']);
  h.receive('response.done', 'r1');
  expect(h.router.responseState).toBe('reserved');
});

it('waits for native playback after generation and rechecks scene validity at delivery', async () => {
  vi.useFakeTimers();
  let scene = true;
  const h = harness({ isSceneStillValid: () => scene });
  const receipt = await h.call();
  await vi.advanceTimersByTimeAsync(0);
  h.receive('response.created', 'r');
  h.receive('output_audio_buffer.started', 'r');
  h.receive('response.done', 'r');
  h.router.settleJob(receipt.jobId!, { status: 'completed', result: { spokenSummary: 'Three' } });
  expect(h.items('message')).toHaveLength(0);
  expect(h.router.remoteAudioPlaying).toBe(true);
  scene = false;
  h.receive('output_audio_buffer.stopped', 'r');
  expect(h.statuses(receipt)).toEqual(['queued', 'running', 'stale']);
  expect(h.router.metrics.droppedStaleJobs).toBe(1);
  expect(h.items('message')).toHaveLength(0);
});

it('delivers after buffered playback even when started arrives after response.done', async () => {
  const h = harness();
  const receipt = await h.call();
  h.receive('response.created', 'r');
  h.router.handleRealtimeEvent({ type: 'response.done', response: { id: 'r', output: [{ content: [{ type: 'audio' }] }] } });
  h.router.settleJob(receipt.jobId!, { status: 'completed', result: { data: { value: 7 } } });
  h.receive('output_audio_buffer.started', 'r');
  h.receive('output_audio_buffer.stopped', 'other');
  expect(h.items('message')).toHaveLength(0);
  h.receive('output_audio_buffer.stopped', 'r');
  expect(h.items('message')).toHaveLength(1);
  expect(h.requests()).toHaveLength(2);
});

it('sends two local receipts within 10 ms each, before backend work and exactly once per call', async () => {
  const h = harness();
  const receipts: Promise<ToolReceipt>[] = [];
  for (const [tool, id] of [['inspect', 'a'], ['think', 'b']]) {
    const start = performance.now();
    const first = h.call(tool, id);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(10);
    expect(h.items('function_call_output').at(-1)?.item).toMatchObject({ call_id: id });
    expect(h.call(tool, id)).toBe(first);
    receipts.push(first);
  }
  expect(h.admit).not.toHaveBeenCalled();
  const outputs = h.items('function_call_output').map(e => JSON.parse((e.item as { output: string }).output));
  expect(outputs).toEqual(await Promise.all(receipts));
  expect(outputs.map(o => o.status)).toEqual(['queued', 'queued']);
  expect(outputs[0].jobId).not.toBe(outputs[1].jobId);
  expect(outputs[0].idempotencyKey).not.toBe(outputs[1].idempotencyKey);
  h.router.dispose();
});

it('deduplicates competing SSE and polling completions and injects one data note after verified speech', async () => {
  vi.useFakeTimers();
  const h = harness({ playbackPolicy: 'hostApproved' });
  const receipt = await h.call('think');
  await vi.advanceTimersByTimeAsync(0);
  h.router.onUserSpeechStart();
  h.router.settleJob(receipt.jobId!, { status: 'completed', result: { spokenSummary: 'Approved answer' } });
  h.result.resolve({ spokenSummary: 'Duplicate answer' });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.speak.mock.calls.map(([u]) => u.text)).toEqual(['Checking']);
  h.router.onUserSpeechEnd();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.speak.mock.calls.map(([u]) => u.text)).toEqual(['Checking', 'Approved answer']);
  expect(h.items('message')).toHaveLength(1);
  expect(JSON.stringify(h.items('message'))).toContain('Approved answer');
  expect(h.requests()).toHaveLength(0);
  expect(h.statuses(receipt)).toEqual(['queued', 'running', 'completed']);
});

it('reports failed admission without claiming running', async () => {
  vi.useFakeTimers();
  const h = harness();
  h.admit.mockRejectedValueOnce(new Error('Denied'));
  const receipt = await h.call();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.statuses(receipt)).toEqual(['queued', 'failed']);
  expect(h.jobs.at(-1)?.error).toBe('Denied');
  expect(h.router.metrics.activeJobs).toBe(0);
});

it('ignores playback echo, cancels matching generation for real speech, and preserves a deep job', async () => {
  vi.useFakeTimers();
  const stop = vi.fn();
  const h = harness({ stopLocalPlayback: stop, isPlaybackEcho: event => event.item_id === 'echo' });
  const receipt = await h.call('think');
  await vi.advanceTimersByTimeAsync(0);
  h.router.requestResponse(create);
  h.receive('response.created', 'r1');
  h.router.onLocalPlaybackStart();
  expect(h.router.handleRealtimeEvent({ type: 'input_audio_buffer.speech_started', item_id: 'echo' })).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  h.router.onUserSpeechStart();
  expect(stop).toHaveBeenCalledOnce();
  expect(h.events).toContainEqual({ type: 'response.cancel', response_id: 'r1' });
  expect(h.events).toContainEqual({ type: 'output_audio_buffer.clear' });
  expect(h.admit.mock.calls[0][1].signal.aborted).toBe(false);
  h.result.resolve({ spokenSummary: 'Still relevant' });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.receive('response.output_text.delta', 'r1')).toBe(false);
  h.receive('response.done', 'r1');
  expect(h.items('message')).toHaveLength(0);
  h.router.setBinding({ ...binding, turnGen: 3 });
  h.router.onUserSpeechEnd();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.speak.mock.calls.at(-1)?.[0].text).toBe('Still relevant');
  expect(h.statuses(receipt).at(-1)).toBe('completed');
});

it('holds an interrupted reservation until late creation and cancellation finish', () => {
  const h = harness();
  h.router.requestResponse(create);
  h.router.onUserSpeechStart();
  h.router.requestResponse(create);
  h.router.onUserSpeechEnd();
  expect(h.receive('response.created', 'late')).toBe(false);
  expect(h.receive('output_audio_buffer.started', 'late')).toBe(false);
  expect(h.requests()).toHaveLength(1);
  h.receive('response.done', 'late');
  expect(h.requests()).toHaveLength(2);
});

it('reconciles an active-response error with its server ID before a single bounded retry', () => {
  const h = harness();
  h.router.requestResponse(create);
  const conflict = (id: string) => h.router.handleRealtimeEvent({ type: 'error', error: {
    code: 'conversation_already_has_active_response', event_id: h.requests().at(-1)?.event_id, response_id: id,
  } });
  conflict('existing');
  conflict('existing');
  h.receive('response.done', 'different');
  expect(h.requests()).toHaveLength(1);
  h.receive('response.done', 'existing');
  expect(h.requests()).toHaveLength(2);
  conflict('another');
  h.receive('response.done', 'another');
  expect(h.requests()).toHaveLength(2);
  expect(h.router.metrics.responseRetries).toBe(1);
  expect(h.router.responseState).toBe('idle');
});

it('coalesces requests by priority while generation, local playback or user speech blocks', () => {
  const h = harness();
  h.router.onUserSpeechStart();
  for (const [priority, tag] of [['normal', 'old'], ['normal', 'new'], ['immediate', 'first']] as const) {
    h.router.requestResponse({ ...create, tag }, { priority });
  }
  h.router.onLocalPlaybackStart();
  h.router.onUserSpeechEnd();
  expect(h.requests()).toHaveLength(0);
  h.router.onLocalPlaybackEnd();
  expect(h.requests().map(e => e.tag)).toEqual(['first']);
  h.receive('response.created', 'a');
  h.receive('response.done', 'a');
  expect(h.requests().map(e => e.tag)).toEqual(['first', 'new']);
});

it.each(['subject', 'session', 'thread', 'dispose'])('invalidates both tiers and pending utterances on %s change', async kind => {
  vi.useFakeTimers();
  const h = harness();
  const a = await h.call('inspect', 'a');
  const b = await h.call('think', 'b');
  h.router.speakApproved({ text: 'Old subject', binding });
  await vi.advanceTimersByTimeAsync(0);
  if (kind === 'subject') h.router.onSubjectChange('elm');
  else if (kind === 'dispose') h.router.dispose();
  else h.router.setBinding(kind === 'session' ? { ...binding, sessionGen: 2 } : { ...binding, threadId: 'new' });
  expect(h.admit.mock.calls.map(call => call[1].signal.aborted)).toEqual([true, true]);
  h.result.resolve({ spokenSummary: 'Stale' });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.statuses(a).at(-1)).toBe('stale');
  expect(h.statuses(b).at(-1)).toBe('stale');
  expect(h.speak).not.toHaveBeenCalled();
  expect(h.items('message')).toHaveLength(0);
});

it('cancels a completed but deferred direct answer by job ID', async () => {
  vi.useFakeTimers();
  const h = harness();
  const receipt = await h.call('think');
  await vi.advanceTimersByTimeAsync(0);
  h.router.onUserSpeechStart();
  h.result.resolve({ spokenSummary: 'Cancelled' });
  await vi.advanceTimersByTimeAsync(0);
  h.router.cancelJob(receipt.jobId!);
  h.router.onUserSpeechEnd();
  expect(h.statuses(receipt).at(-1)).toBe('cancelled');
  expect(h.speak).toHaveBeenCalledTimes(1);
  expect(h.items('message')).toHaveLength(0);
});

it('returns structured quick output or a tight timeout, and speaks a verified sentence directly', async () => {
  vi.useFakeTimers();
  const slow = deferred<RouterToolResult>();
  const h = harness({ tools: {
    count: { tier: 'realtime', run: () => ({ data: { count: 3 }, spokenSummary: 'Three' }) },
    slow: { tier: 'realtime', run: () => slow.promise, timeoutMs: 8 },
  } });
  expect(await h.call('count')).toMatchObject({ tier: 'realtime', status: 'completed', data: { count: 3 } });
  expect(h.speak.mock.calls[0][0].text).toBe('Three');
  expect(h.requests()).toHaveLength(0);
  const receipt = h.call('slow', 'two');
  await vi.advanceTimersByTimeAsync(8);
  expect(await receipt).toMatchObject({ status: 'failed', error: 'Quick tool timed out' });
  slow.resolve({ spokenSummary: 'Too late' });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.items('function_call_output')).toHaveLength(2);
  expect(h.speak).toHaveBeenCalledTimes(1);
});

function media() {
  const track = { enabled: true };
  const stream = { getAudioTracks: () => [track] } as unknown as MediaStream;
  const el = { srcObject: stream as MediaStream | null, src: '', muted: false, volume: 1, autoplay: true,
    pause: vi.fn(), play: vi.fn(async () => {}), setAttribute: vi.fn(), removeAttribute: vi.fn() };
  return { el, audio: el as unknown as HTMLAudioElement, stream, track };
}
it('keeps unexpected remote tracks and raw audio events completely off the hostApproved speaker', () => {
  const h = harness({ playbackPolicy: 'hostApproved' });
  const { el, audio, stream, track } = media();
  h.router.applyRemoteTrack(stream, audio);
  for (const type of ['output_audio_buffer.started', 'response.output_audio.delta', 'response.audio.delta']) {
    expect(h.router.handleRealtimeEvent({ type, response_id: 'surprise', delta: 'AQIDBA==' })).toBe(false);
  }
  expect(track.enabled).toBe(false);
  expect(el.muted).toBe(true);
  expect(el.volume).toBe(0);
  expect(el.srcObject).toBeNull();
  expect(el.play).not.toHaveBeenCalled();
  expect(h.speak).not.toHaveBeenCalled();
  expect(h.router.remoteAudioPlaying).toBe(false);
});

it('primes native audio on tap, reports blocked autoplay and detaches the sink on disposal', async () => {
  const blocked = vi.fn();
  const h = harness({ onPlaybackBlocked: blocked });
  const { el, audio, stream } = media();
  el.srcObject = null;
  primeAudioElement(audio);
  expect(el.play).toHaveBeenCalledOnce();
  const error = new DOMException('Gesture required', 'NotAllowedError');
  el.play.mockRejectedValueOnce(error);
  h.router.applyRemoteTrack(stream, audio);
  await Promise.resolve();
  expect(blocked).toHaveBeenCalledWith(error);
  expect(el.srcObject).toBe(stream);
  expect(el.muted).toBe(false);
  expect(el.pause).not.toHaveBeenCalled();
  h.router.dispose();
  expect(el.srcObject).toBeNull();
});

it('fits the entire wrapped UTF-8 event, starting at 768px q0.72, and checks current channel capacity', async () => {
  const attempts: Array<[number, number]> = [];
  class Canvas {
    ownerDocument = { createElement: () => new Canvas() };
    width = 1280;
    height = 720;
    getContext() { return { drawImage() {} }; }
    toBlob(done: (blob: Blob) => void, type: string, quality: number) {
      attempts.push([this.width, quality]);
      done(new Blob([new Uint8Array(Math.floor(this.width * (50 + quality * 6)))], { type }));
    }
  }
  vi.stubGlobal('FileReader', class {
    result = ''; onload = () => {};
    readAsDataURL(blob: Blob) { this.result = 'data:image/jpeg;base64,' + 'A'.repeat(4 * Math.ceil(blob.size / 3)); this.onload(); }
  });
  const wrapEvent = (image: string) => ({ tag: 'é'.repeat(3000), image });
  const canvas = new Canvas() as unknown as HTMLCanvasElement;
  const frame = await fitTurnFrameForDataChannel(canvas, { wrapEvent });
  expect(attempts[0]).toEqual([768, 0.72]);
  expect(attempts[1][0]).toBe(768);
  expect(frame!.width).toBeLessThan(768);
  expect(frame!.height).toBe(Math.round(720 * frame!.width / 1280));
  expect(frame!.bytes).toBe(Buffer.byteLength(JSON.stringify(wrapEvent(frame!.dataUrl))));
  expect(frame!.bytes).toBeLessThanOrEqual(56_000);
  expect(await fitTurnFrameForDataChannel(canvas, { maxEventBytes: 10 })).toBeNull();
  expect(await fitTurnFrameForDataChannel(canvas, { channel: { readyState: 'open', bufferedAmount: 1_048_576 } })).toBeNull();
});

it('delivers a result that completes during native playback as soon as playback stops', async () => {
  const h = harness();
  const receipt = await h.call();
  h.receive('response.created', 'r');
  h.receive('output_audio_buffer.started', 'r');
  h.receive('response.done', 'r');
  h.router.settleJob(receipt.jobId!, { status: 'completed', result: { spokenSummary: 'Seven' } });
  expect(h.items('message')).toHaveLength(0);
  h.receive('output_audio_buffer.stopped', 'r');
  expect(h.items('message')).toHaveLength(1);
  expect(h.requests()).toHaveLength(2);
});

it('interrupts a pending ack without losing the deep result that arrived during it', async () => {
  const ack = deferred<void>();
  const h = harness({ playbackPolicy: 'hostApproved' });
  h.speak.mockImplementationOnce((_u, signal) => {
    signal.addEventListener('abort', () => ack.resolve(), { once: true });
    return ack.promise;
  });
  h.router.requestResponse(create);
  h.receive('response.created', 'r');
  const receipt = await h.call('think');
  expect(h.speak.mock.calls[0][0].clipId).toBe('wait');
  h.router.settleJob(receipt.jobId!, { status: 'completed', result: { spokenSummary: 'Ready' } });
  h.router.onUserSpeechStart();
  await ack.promise;
  h.receive('response.done', 'r');
  expect(h.router.metrics.activeJobs).toBe(1);
  h.router.onUserSpeechEnd();
  await Promise.resolve();
  expect(h.speak.mock.calls.map(([utterance]) => utterance.text)).toEqual(['Checking', 'Ready']);
  expect(h.statuses(receipt).at(-1)).toBe('completed');
});

it('the web guide schedules registered tools and ignores all events belonging to playback echo', async () => {
  const { WebRealtimeGuide } = await import('../realtime-guide.js');
  const { overlay, whiteboard } = {
    overlay: { setDimmed() {}, beginTurn() {} } as unknown as import('../overlay-engine.js').WebOverlayEngine,
    whiteboard: {} as import('../whiteboard.js').WebWhiteboard,
  };
  const events: RealtimeClientEvent[] = [];
  const run = vi.fn(() => ({ spokenSummary: 'Four', data: { count: 4 } }));
  const speak = vi.fn(async () => {});
  const guide = new WebRealtimeGuide({ overlay, whiteboard, mode: 'hands-free', playbackPolicy: 'hostApproved',
    multimodal: { tools: { count: { tier: 'realtime', run } }, speakApproved: speak, isPlaybackEcho: e => e.item_id === 'echo' } });
  const dc = { readyState: 'open' as const, send: (raw: string) => events.push(JSON.parse(raw)),
    onmessage: null as ((ev: MessageEvent) => void) | null };
  guide.attachDataChannel(dc);
  const send = (event: object) => dc.onmessage!(new MessageEvent('message', { data: JSON.stringify(event) }));
  for (const type of ['input_audio_buffer.speech_started', 'input_audio_buffer.speech_stopped', 'input_audio_buffer.committed']) {
    send({ type, item_id: 'echo' });
  }
  expect(events).toHaveLength(0);
  guide.multimodalRouter.requestResponse(create);
  send({ type: 'response.created', response: { id: 'r' } });
  const tool = { type: 'response.function_call_arguments.done', response_id: 'r', call_id: 'c', name: 'count', arguments: '{}' };
  send(tool);
  send(tool);
  expect(run).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(events.some(e => e.item)).toBe(true));
  expect(speak).not.toHaveBeenCalled();
  send({ type: 'response.done', response: { id: 'r' } });
  expect(speak).toHaveBeenCalledOnce();
  expect(events.filter(e => e.type === 'response.create')).toHaveLength(1);
  expect(events.filter(e => (e.item as { type: string })?.type === 'function_call_output')).toHaveLength(1);
  guide.disconnect();
});
