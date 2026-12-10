import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { playVerifiedText, primeVerifiedAudio, resetTtsCooldown, stopVerifiedSpeech } from '../speech.js';

class FakeAudio {
  static latest: FakeAudio;
  constructor() { FakeAudio.latest = this; }
  isConnected = false;
  paused = true;
  muted = false;
  volume = 1;
  dataset = {};
  style = {};
  src = '';
  setAttribute = vi.fn();
  removeAttribute = vi.fn();
  play = vi.fn<() => Promise<void>>(() => new Promise(() => {}));
  pause = vi.fn();
  load = vi.fn();
  onplaying?: () => void;
  onended?: () => void;
  onerror?: () => void;
}
class Utterance {
  onstart?: () => void;
  onend?: () => void;
  onerror?: (event: { error: string }) => void;
  constructor(readonly text: string) {}
}
const synth = { speak: vi.fn<(u: Utterance) => void>(), cancel: vi.fn() };
const hooks = () => ({ onStart: vi.fn(), onEnd: vi.fn(), onBlocked: vi.fn(), onEchoGuardChange: vi.fn() });
beforeEach(() => {
  vi.useFakeTimers();
  resetTtsCooldown();
  synth.speak.mockReset();
  synth.cancel.mockClear();
  vi.stubGlobal('HTMLAudioElement', FakeAudio);
  vi.stubGlobal('document', { createElement: () => new FakeAudio(), body: { appendChild: vi.fn() } });
  vi.stubGlobal('window', { speechSynthesis: synth, SpeechSynthesisUtterance: Utterance });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ url: '/opaque/audio' })));
});
afterEach(() => { stopVerifiedSpeech(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('displays first, starts on audible server playback and releases after the configured tail', async () => {
  const events = hooks();
  const display = vi.fn();
  const play = playVerifiedText('Exact words.', new AbortController().signal, display, { ...events, echoGuardTailMs: 120 });
  expect(display).toHaveBeenCalledExactlyOnceWith('Exact words.');
  await vi.advanceTimersByTimeAsync(0);
  expect(events.onStart).not.toHaveBeenCalled();
  FakeAudio.latest.onplaying?.();
  FakeAudio.latest.onplaying?.();
  expect(events.onStart).toHaveBeenCalledOnce();
  expect(events.onEchoGuardChange.mock.calls).toEqual([[true]]);
  FakeAudio.latest.onended?.();
  await play;
  expect(events.onEnd).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(119);
  expect(events.onEchoGuardChange.mock.calls).toEqual([[true]]);
  await vi.advanceTimersByTimeAsync(1);
  expect(events.onEchoGuardChange.mock.calls).toEqual([[true], [false]]);
  expect(events.onBlocked).not.toHaveBeenCalled();
});

it('reports a rejected play, preserves the display and tracks actual synthesis playback', async () => {
  const events = hooks();
  const display = vi.fn();
  const text = 'Read this once.';
  const play = playVerifiedText(text, new AbortController().signal, display, events);
  const refusal = new DOMException('Gesture required', 'NotAllowedError');
  FakeAudio.latest.play.mockRejectedValueOnce(refusal);
  await vi.advanceTimersByTimeAsync(0);
  expect(events.onBlocked).toHaveBeenCalledExactlyOnceWith(refusal);
  expect(display).toHaveBeenCalledExactlyOnceWith(text);
  expect(events.onStart).not.toHaveBeenCalled();
  const utterance = synth.speak.mock.calls[0][0];
  expect(utterance.text).toBe(text);
  utterance.onstart?.();
  expect(events.onStart).toHaveBeenCalledOnce();
  utterance.onend?.();
  await play;
  expect(events.onEnd).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(349);
  expect(events.onEchoGuardChange.mock.calls).toEqual([[true]]);
  await vi.advanceTimersByTimeAsync(1);
  expect(events.onEchoGuardChange.mock.calls).toEqual([[true], [false]]);
});

it('reports synthesis refusal without starting the guard or losing text', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })));
  const events = hooks();
  const display = vi.fn();
  const play = playVerifiedText('Visible.', new AbortController().signal, display, events);
  await vi.advanceTimersByTimeAsync(0);
  synth.speak.mock.calls[0][0].onerror?.({ error: 'not-allowed' });
  await play;
  expect(events.onBlocked).toHaveBeenCalledExactlyOnceWith('not-allowed');
  expect(display).toHaveBeenCalledExactlyOnceWith('Visible.');
  expect(events.onStart).not.toHaveBeenCalled();
  expect(events.onEnd).not.toHaveBeenCalled();
  expect(events.onEchoGuardChange).not.toHaveBeenCalled();
});

it.each(['abort audio', 'stop audio', 'abort synth', 'stop synth', 'abort tail', 'stop tail'])(
  'releases the guard immediately on %s', async mode => {
    if (mode.endsWith('synth')) vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })));
    const external = new AbortController();
    const events = hooks();
    const play = playVerifiedText('Listen.', external.signal, undefined, events);
    await vi.advanceTimersByTimeAsync(0);
    if (mode.endsWith('synth')) synth.speak.mock.calls[0][0].onstart?.();
    else FakeAudio.latest.onplaying?.();
    if (mode.endsWith('tail')) { FakeAudio.latest.onended?.(); await play; }
    if (mode.startsWith('abort')) external.abort();
    else stopVerifiedSpeech();
    expect(events.onEchoGuardChange.mock.calls).toEqual([[true], [false]]);
    expect(events.onEnd).toHaveBeenCalledOnce();
    if (mode.endsWith('audio')) expect(FakeAudio.latest.pause).toHaveBeenCalledOnce();
    if (mode.endsWith('synth')) expect(synth.cancel).toHaveBeenCalledOnce();
    await play;
    expect(vi.getTimerCount()).toBe(0);
    expect(events.onBlocked).not.toHaveBeenCalled();
  },
);

it('supersedes pending playback and ignores a late refusal after abort', async () => {
  const old = hooks();
  const oldPlay = playVerifiedText('old', new AbortController().signal, undefined, old);
  let reject!: (err: Error) => void;
  FakeAudio.latest.play.mockImplementationOnce(() => new Promise((_res, rej) => { reject = rej; }));
  await vi.advanceTimersByTimeAsync(0);
  const current = hooks();
  const play = playVerifiedText('current', new AbortController().signal, undefined, current);
  reject(Error('obsolete'));
  await vi.advanceTimersByTimeAsync(0);
  FakeAudio.latest.onplaying?.();
  FakeAudio.latest.onended?.();
  await Promise.all([oldPlay, play]);
  expect(old.onBlocked).not.toHaveBeenCalled();
  expect(old.onEchoGuardChange).not.toHaveBeenCalled();
  expect(current.onStart).toHaveBeenCalledOnce();
});

it('primes <audio> unmuted with SILENT_WAV attached to body, never strips src/load, and warms speechSynthesis with a space', async () => {
  const appendChild = vi.fn((node: FakeAudio) => { node.isConnected = true; });
  const audio = new FakeAudio();
  audio.play.mockResolvedValueOnce(undefined);
  vi.stubGlobal('document', { createElement: () => audio, body: { appendChild } });

  primeVerifiedAudio();
  await vi.advanceTimersByTimeAsync(0);

  expect(appendChild).toHaveBeenCalledWith(audio);
  expect(audio.muted).toBe(false);
  expect(audio.volume).toBe(1);
  expect(audio.src).toContain('data:audio/wav;base64,');
  expect(audio.play).toHaveBeenCalledOnce();
  expect(audio.pause).toHaveBeenCalledOnce();
  expect(audio.removeAttribute).not.toHaveBeenCalled();
  expect(audio.load).not.toHaveBeenCalled();
  expect(synth.speak).toHaveBeenCalledOnce();
  expect(synth.speak.mock.calls[0][0]).toMatchObject({ text: ' ', lang: 'fr-FR', volume: 0 });
});

it('marks TTS cooldown on audio.onerror so the next utterance falls back immediately to browser speech', async () => {
  const fetchSpy = vi.fn(async () => Response.json({ url: '/opaque/broken' }));
  vi.stubGlobal('fetch', fetchSpy);
  const events1 = hooks();
  const play1 = playVerifiedText('Première phrase.', new AbortController().signal, undefined, events1);
  await vi.advanceTimersByTimeAsync(0);
  FakeAudio.latest.onerror?.();
  await vi.advanceTimersByTimeAsync(0);
  const u1 = synth.speak.mock.calls[0][0];
  u1.onstart?.();
  u1.onend?.();
  await play1;

  // Second sentence during cooldown should skip /api/voice/speak completely
  const events2 = hooks();
  const play2 = playVerifiedText('Deuxième phrase.', new AbortController().signal, undefined, events2);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchSpy).toHaveBeenCalledOnce();
  const u2 = synth.speak.mock.calls[1][0];
  expect(u2.text).toBe('Deuxième phrase.');
  u2.onstart?.();
  u2.onend?.();
  await play2;
});
