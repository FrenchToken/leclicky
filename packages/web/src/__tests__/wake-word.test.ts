import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WAKE_PHRASES,
  WakeWordListener,
  matchWakeWord,
  normalizeWakeTranscript,
  type SpeechRecognitionLike,
  type SpeechRecognitionResultEventLike,
} from '../wake-word';

function makeMockRecognitionCtor() {
  const instances: FakeRecognition[] = [];

  class FakeRecognition implements SpeechRecognitionLike {
    continuous = false;
    interimResults = false;
    lang = '';
    maxAlternatives = 1;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((ev: { error?: string; message?: string }) => void) | null = null;
    onresult: ((ev: SpeechRecognitionResultEventLike) => void) | null = null;

    startCalls = 0;
    stopCalls = 0;
    abortCalls = 0;
    started = false;

    constructor() {
      instances.push(this);
    }

    start(): void {
      this.startCalls += 1;
      this.started = true;
      this.onstart?.();
    }

    stop(): void {
      this.stopCalls += 1;
      this.started = false;
      this.onend?.();
    }

    abort(): void {
      this.abortCalls += 1;
      this.started = false;
    }

    emitResult(transcript: string, isFinal: boolean): void {
      this.onresult?.({
        resultIndex: 0,
        results: {
          length: 1,
          0: {
            isFinal,
            length: 1,
            0: { transcript, confidence: 0.95 },
          },
        },
      });
    }

    emitError(error: string, message?: string): void {
      this.onerror?.({ error, message });
    }

    emitEnd(): void {
      this.started = false;
      this.onend?.();
    }
  }

  return { Ctor: FakeRecognition, instances };
}

describe('matchWakeWord & normalizeWakeTranscript', () => {
  it('normalizes accents, case, and punctuation cleanly', () => {
    expect(normalizeWakeTranscript('Hé, Le-Cliqui !')).toBe('he le cliqui');
    expect(normalizeWakeTranscript('  OK   LeClicky... ')).toBe('ok leclicky');
  });

  it('matches EN and FR phonetic wake variants and extracts trailing inline command', () => {
    const cases: Array<[string, string]> = [
      ['Hey LeClicky, explain this chart', 'explain this chart'],
      ['hey le clicky show me the error rate', 'show me the error rate'],
      ['Hey Le Cliqui, montre-moi la latence P95 !', 'montre-moi la latence P95 !'],
      ['hey le cliky open deployments', 'open deployments'],
      ['OK LeClicky: summarize the retry queue', 'summarize the retry queue'],
      ['Salut LeClicky, explique ce graphique', 'explique ce graphique'],
      ['Dis LeClicky — pourquoi ce worker est dégradé ?', 'pourquoi ce worker est dégradé ?'],
      ['Hé LeClicky', ''],
      ['LeClicky', ''],
    ];

    for (const [input, expectedCommand] of cases) {
      const m = matchWakeWord(input);
      expect(m.matched, `expected match for "${input}"`).toBe(true);
      expect(m.phrase).toBeTruthy();
      expect(m.command).toBe(expectedCommand);
    }
  });

  it('does not false-trigger on unrelated conversation', () => {
    expect(matchWakeWord('Click the deploy button now')).toEqual({ matched: false, command: '' });
    expect(matchWakeWord('Hey team, let us check the metrics')).toEqual({ matched: false, command: '' });
    expect(matchWakeWord('')).toEqual({ matched: false, command: '' });
  });

  it('supports custom wake phrases', () => {
    const m = matchWakeWord('Yo Assistant, check logs', ['yo assistant']);
    expect(m).toEqual({ matched: true, phrase: 'yo assistant', command: 'check logs' });
    expect(DEFAULT_WAKE_PHRASES.length).toBeGreaterThan(5);
  });
});

describe('WakeWordListener lifecycle', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports unsupported cleanly when SpeechRecognition is unavailable', () => {
    const listener = new WakeWordListener();
    expect(WakeWordListener.isSupported()).toBe(false);
    expect(listener.isSupported()).toBe(false);
    expect(listener.getState()).toBe('unsupported');
    expect(listener.start()).toBe(false);
  });

  it('starts with continuous + interimResults, triggers on wake phrase, and enforces cooldown', () => {
    vi.useFakeTimers();
    const { Ctor, instances } = makeMockRecognitionCtor();
    const wakes: Array<{ phrase: string; command: string; isFinal: boolean }> = [];

    const listener = new WakeWordListener({
      recognitionCtor: Ctor,
      lang: 'en-US',
      cooldownMs: 1500,
      interimGraceMs: 300,
      onWake: (t) => wakes.push({ phrase: t.phrase, command: t.command, isFinal: t.isFinal }),
    });

    expect(listener.isSupported()).toBe(true);
    expect(listener.start()).toBe(true);
    expect(listener.isListening()).toBe(true);
    expect(instances).toHaveLength(1);

    const rec = instances[0]!;
    expect(rec.continuous).toBe(true);
    expect(rec.interimResults).toBe(true);
    expect(rec.lang).toBe('en-US');

    // Interim arrives first without full command -> waits briefly, then final arrives with command!
    rec.emitResult('Hey LeClicky', false);
    expect(wakes).toHaveLength(0);

    rec.emitResult('Hey LeClicky, explain this chart', true);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.command).toBe('explain this chart');
    expect(wakes[0]?.isFinal).toBe(true);

    // Duplicate within cooldown is ignored
    rec.emitResult('Hey LeClicky, explain this chart', true);
    expect(wakes).toHaveLength(1);

    // After cooldown expires, a fresh wake triggers cleanly
    vi.advanceTimersByTime(1600);
    rec.emitResult('Salut LeClicky', true);
    expect(wakes).toHaveLength(2);
    expect(wakes[1]?.command).toBe('');
  });

  it('pauses and resumes cleanly so WebRTC microphone never collides with SpeechRecognition', () => {
    const { Ctor, instances } = makeMockRecognitionCtor();
    const wakes: string[] = [];

    const listener = new WakeWordListener({
      recognitionCtor: Ctor,
      onWake: (t) => wakes.push(t.command),
    });

    listener.start();
    expect(listener.getState()).toBe('listening');

    listener.pause();
    expect(listener.getState()).toBe('paused');
    expect(listener.isEnabled()).toBe(true);
    expect(instances[0]!.abortCalls).toBe(1);

    // Resuming spins up a clean SpeechRecognition instance
    expect(listener.resume()).toBe(true);
    expect(listener.getState()).toBe('listening');
    expect(instances).toHaveLength(2);

    instances[1]!.emitResult('Hey LeClicky, show errors', true);
    expect(wakes).toEqual(['show errors']);

    listener.stop();
    expect(listener.getState()).toBe('idle');
    expect(listener.isEnabled()).toBe(false);
  });

  it('auto-restarts on browser silence end, and stops permanently on not-allowed error', () => {
    vi.useFakeTimers();
    const { Ctor, instances } = makeMockRecognitionCtor();
    const errors: string[] = [];

    const listener = new WakeWordListener({
      recognitionCtor: Ctor,
      restartDelayMs: 200,
      onError: (e) => errors.push(e),
    });

    listener.start();
    expect(instances).toHaveLength(1);

    // Benign no-speech + onend triggers auto-restart
    instances[0]!.emitError('no-speech');
    expect(errors).toHaveLength(0);
    instances[0]!.emitEnd();
    vi.advanceTimersByTime(220);
    expect(instances).toHaveLength(2);
    expect(listener.getState()).toBe('listening');

    // Fatal permission denial disables auto-restart and reports error
    instances[1]!.emitError('not-allowed', 'Microphone denied');
    expect(errors).toEqual(['not-allowed']);
    expect(listener.getState()).toBe('error');
    expect(listener.isEnabled()).toBe(false);
  });
});
