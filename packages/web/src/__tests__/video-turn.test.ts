import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canSendDataChannel, SentFrameRing, TurnGate, VideoResponseFence, type TurnPhotoResult } from '../video-turn.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const spec = { responseEvent: { type: 'response.create' } };
const frame = { id: 'frame', captured: true, sent: true };
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
function created(fence: VideoResponseFence, id: string) {
  return fence.accept({ type: 'response.created', response: { id, metadata: { video_turn: String(fence.activeTurnGen) } } });
}

describe('turn photo delivery', () => {
  it('starts the 800 ms acknowledgement cap after capture and reports missing receipt', async () => {
    const emitResponse = vi.fn();
    const gate = new TurnGate({ emitResponse, captureAndSendPhoto: async () => { await delay(1200); return frame; } });
    gate.triggerAndRespond('look', spec);
    await vi.advanceTimersByTimeAsync(1999);
    gate.onItemAdded('different');
    expect(emitResponse).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(emitResponse).toHaveBeenCalledExactlyOnceWith(spec, { hasPhoto: false, photoAcked: false, photoSent: true });
    gate.onItemAdded('frame');
    expect(emitResponse).toHaveBeenCalledTimes(1);
    expect(gate.getStats()).toMatchObject({ captured: 1, acked: 1, sent: 1 });
  });

  it('expires a stuck capture and ignores its subsequent success', async () => {
    const emitResponse = vi.fn();
    let signal: AbortSignal | undefined;
    const gate = new TurnGate({ captureDeadlineMs: 1250, emitResponse, captureAndSendPhoto: async s => {
      signal = s;
      await delay(1400);
      return { ...frame, acked: true };
    } });
    gate.triggerAndRespond('talk', spec);
    await vi.advanceTimersByTimeAsync(1249);
    expect(emitResponse).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(150);
    expect(emitResponse).toHaveBeenCalledExactlyOnceWith(spec, { hasPhoto: false, photoAcked: false, photoSent: false });
    expect(gate.stats.sent).toBe(0);
  });

  it('retries failed capture, accepts early receipt and ignores duplicates', async () => {
    const captureAndSendPhoto = vi.fn<() => Promise<TurnPhotoResult>>()
      .mockRejectedValueOnce(Error('camera not ready'))
      .mockImplementationOnce(async () => { await delay(10); return frame; });
    const emitResponse = vi.fn();
    const gate = new TurnGate({ captureAndSendPhoto, emitResponse });
    gate.beginTurn('text');
    await vi.advanceTimersByTimeAsync(0);
    gate.requestResponse(spec);
    gate.onItemAdded('frame');
    gate.requestResponse(spec);
    await vi.advanceTimersByTimeAsync(10);
    gate.onItemAdded('frame');
    expect(emitResponse).toHaveBeenCalledExactlyOnceWith(spec, { hasPhoto: true, photoAcked: true, photoSent: true });
    expect(gate.stats).toMatchObject({ trigger: 'text', totalAcked: 1, totalCaptured: 1 });
  });

  it('recaptures at the gate when the initial capture expired before a response was requested', async () => {
    const emitResponse = vi.fn();
    const captureAndSendPhoto = vi.fn<() => Promise<TurnPhotoResult>>()
      .mockImplementationOnce(async () => { await delay(400); return frame; })
      .mockResolvedValueOnce({ ...frame, acked: true });
    const gate = new TurnGate({ captureAndSendPhoto, emitResponse, captureDeadlineMs: 200 });
    gate.beginTurn('vad');
    await vi.advanceTimersByTimeAsync(201);
    gate.requestResponse(spec);
    await vi.advanceTimersByTimeAsync(200);
    expect(emitResponse).toHaveBeenCalledExactlyOnceWith(spec, { hasPhoto: true, photoAcked: true, photoSent: true });
    expect(gate.getStats().totalSent).toBe(1);
  });

  it('honors explicit receipt and resets an obsolete turn', async () => {
    const emitResponse = vi.fn();
    const gate = new TurnGate({ emitResponse, captureAndSendPhoto: async () => ({ ...frame, acked: true }) });
    gate.triggerAndRespond('start', spec);
    gate.reset();
    gate.triggerAndRespond('vad', spec);
    await vi.advanceTimersByTimeAsync(0);
    expect(emitResponse).toHaveBeenCalledExactlyOnceWith(spec, { hasPhoto: true, photoAcked: true, photoSent: true });
    expect(gate.currentTurnIndex).toBe(2);
  });
});

describe('speech interruptions and asynchronous work', () => {
  it('keeps a 13-second verifier alive across breaths, empty and failed transcriptions, and response.done', async () => {
    const fence = new VideoResponseFence();
    const signal = fence.signal;
    const release = fence.beginWork();
    const deliver = vi.fn();
    const verified = delay(13_000).then(async () => {
      if (await fence.waitForProvisionalResolution(signal)) deliver();
      release();
    });
    expect(created(fence, 'first')).toBe(true);
    expect(fence.accept({ type: 'response.done', response: { id: 'first' } })).toBe(true);
    fence.finish();
    expect(fence.isBusy).toBe(true);
    fence.beginProvisionalSpeech('breath');
    expect(fence.commitSpeech('breath', '  …  ').committed).toBe(false);
    fence.beginProvisionalSpeech('failure');
    fence.cancelProvisionalSpeech('failure');
    await vi.advanceTimersByTimeAsync(12_900);
    fence.beginProvisionalSpeech('last');
    await vi.advanceTimersByTimeAsync(100);
    expect(deliver).not.toHaveBeenCalled();
    expect(signal.aborted).toBe(false);
    fence.commitSpeech('last', ' ');
    await verified;
    expect(deliver).toHaveBeenCalledOnce();
    expect(fence.isBusy).toBe(false);
  });

  it('suppresses held work on substantive Unicode speech, ignoring duplicate finals and late response.done', async () => {
    const fence = new VideoResponseFence();
    expect(created(fence, 'old')).toBe(true);
    const signal = fence.signal;
    fence.beginProvisionalSpeech('speech');
    const waiting = fence.waitForProvisionalResolution(signal);
    expect(fence.commitSpeech('speech', ' Ça ? ')).toEqual({ committed: true, supersededPrevious: true });
    expect(await waiting).toBe(false);
    expect(signal.aborted).toBe(true);
    expect(created(fence, 'new')).toBe(true);
    expect(fence.commitSpeech('speech', 'Ça ?').committed).toBe(false);
    fence.beginProvisionalSpeech('speech');
    expect(fence.hasProvisionalSpeech()).toBe(false);
    expect(fence.accept({ type: 'response.done', response: { id: 'old' } })).toBe(false);
    expect(fence.activeResponseId).toBe('new');
    expect(fence.tag({ ...spec.responseEvent, response: { metadata: { source: 'camera' } } })).toMatchObject({
      response: { metadata: { video_turn: '1', source: 'camera' } },
    });
  });

  it('waits for all candidates, releases on expiry, and supports independent waiter cancellation', async () => {
    const fence = new VideoResponseFence();
    const onExpire = vi.fn();
    fence.beginProvisionalSpeech('a', { expireMs: 20, onExpire });
    fence.beginProvisionalSpeech('b');
    const other = new AbortController();
    const cancelled = fence.waitForProvisionalResolution(other.signal);
    const deliver = vi.fn();
    const waiting = fence.waitForProvisionalResolution().then(deliver);
    other.abort();
    expect(await cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(onExpire).toHaveBeenCalledWith('a');
    expect(deliver).not.toHaveBeenCalled();
    fence.cancelProvisionalSpeech('b');
    await waiting;
    expect(deliver).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('accepts a late substantive final after provisional expiry only in its original generation', async () => {
    const fence = new VideoResponseFence();
    fence.beginProvisionalSpeech('slow', { expireMs: 1 });
    fence.beginProvisionalSpeech('stale', { expireMs: 1 });
    await vi.advanceTimersByTimeAsync(1);
    expect(fence.hasProvisionalSpeech()).toBe(false);
    expect(fence.commitSpeech('slow', '五').committed).toBe(true);
    expect(fence.commitSpeech('stale', 'old final').committed).toBe(false);
    expect(fence.activeTurnGen).toBe(1);
  });

  it('clears or replaces watchdogs and keeps work busy through playback', async () => {
    const fence = new VideoResponseFence();
    const timeout = vi.fn();
    fence.armResponseWatchdog(10, timeout);
    fence.armResponseWatchdog(20, timeout);
    await vi.advanceTimersByTimeAsync(10);
    expect(timeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    expect(timeout).toHaveBeenCalledOnce();
    const done = fence.beginWork();
    fence.beginWork();
    fence.armResponseWatchdog(10, timeout);
    fence.finish();
    done();
    done();
    expect(fence.activeWorkCount).toBe(1);
    fence.endWork();
    expect(fence.isBusy).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('evicts only successful sends and checks channel state and bytes at send time', () => {
  const ring = new SentFrameRing(2);
  const dc = { readyState: 'open' as RTCDataChannelState, bufferedAmount: 60 };
  const send = (id: string, bytes: number) => {
    if (canSendDataChannel(dc, bytes, 100)) return ring.recordSent(id);
  };
  expect(send('a', 40)).toBeNull();
  expect(send('buffer-full', 41)).toBeUndefined();
  expect(ring.nextEvictionId()).toBeNull();
  expect(send('b', 1)).toBeNull();
  expect(ring.nextEvictionId()).toBe('a');
  dc.readyState = 'closing';
  expect(send('closed', 1)).toBeUndefined();
  expect(ring.nextEvictionId()).toBe('a');
  dc.readyState = 'open';
  expect(send('b', 1)).toBeNull();
  expect(send('c', 1)).toBe('a');
  expect(send('d', 1)).toBe('b');
  expect(canSendDataChannel(null, 0)).toBe(false);
  expect(canSendDataChannel(dc, -1)).toBe(false);
});
