// Zero-dependency client-side wake-word recognition ("Hey LeClicky") for @leclicky/web.
// Uses browser SpeechRecognition / webkitSpeechRecognition (100% local/client-side while waiting,
// zero API calls until the wake phrase is detected).

export const DEFAULT_WAKE_PHRASES: readonly string[] = [
  'hey leclicky',
  'hey le clicky',
  'hey le cliqui',
  'hey le cliky',
  'hey le cliki',
  'he leclicky',
  'he le clicky',
  'he le cliqui',
  'he le cliky',
  'ok leclicky',
  'ok le clicky',
  'ok le cliqui',
  'ok le cliky',
  'salut leclicky',
  'salut le clicky',
  'salut le cliqui',
  'dis leclicky',
  'dis le clicky',
  'dis le cliqui',
  'leclicky',
  'le clicky',
  'le cliqui',
  'le cliky',
  'le cliki',
];

export interface WakeWordMatch {
  matched: boolean;
  phrase?: string;
  command: string;
}

export type WakeWordState = 'idle' | 'listening' | 'paused' | 'unsupported' | 'error';

export interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence?: number;
}

export interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

export interface SpeechRecognitionResultListLike {
  length: number;
  [index: number]: SpeechRecognitionResultLike | undefined;
}

export interface SpeechRecognitionResultEventLike {
  resultIndex?: number;
  results: SpeechRecognitionResultListLike;
}

export interface SpeechRecognitionErrorEventLike {
  error?: string;
  message?: string;
}

export interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives?: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onresult: ((ev: SpeechRecognitionResultEventLike) => void) | null;
  start(): void;
  stop(): void;
  abort?(): void;
}

export type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

export interface WakeWordTrigger extends WakeWordMatch {
  matched: true;
  phrase: string;
  transcript: string;
  isFinal: boolean;
}

export interface WakeWordOptions {
  /** Custom wake phrases. Defaults to EN/FR phonetic variants of "Hey LeClicky". */
  phrases?: readonly string[];
  /** BCP-47 recognition language (defaults to browser language or 'en-US'). */
  lang?: string;
  /** Minimum ms between consecutive wake triggers (prevents interim + final double-fire). Default: 1800. */
  cooldownMs?: number;
  /** Grace window in ms on an interim wake match to capture any trailing inline command. Default: 420. */
  interimGraceMs?: number;
  /** Automatically restart recognition after browser silence timeout while active. Default: true. */
  autoRestart?: boolean;
  /** Delay before auto-restart in ms. Default: 250. */
  restartDelayMs?: number;
  /** Optional SpeechRecognition constructor override (useful for tests or polyfills). */
  recognitionCtor?: SpeechRecognitionCtor;
  /** Fired whenever the wake phrase is heard (with optional trailing inline command). */
  onWake?: (trigger: WakeWordTrigger) => void;
  /** Fired on lifecycle state transitions. */
  onStateChange?: (state: WakeWordState, detail?: string) => void;
  /** Fired on non-benign recognition errors (e.g. 'not-allowed'). */
  onError?: (error: string) => void;
}

interface TokenSpan {
  raw: string;
  norm: string;
  phonetic: string;
  start: number;
  end: number;
}

/**
 * Strips accents/diacritics, normalizes apostrophes/punctuation, and lowercases a transcript
 * for reliable EN/FR wake-word comparison.
 */
export function normalizeWakeTranscript(input: string): string {
  return String(input ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`\-_.,;:!?()[\]{}"«»/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Light EN/FR phonetic canonicalization for STT drift ("cliqui" / "cliky" / "clicky"). */
function phoneticToken(normWord: string): string {
  return normWord
    .replace(/qu/g, 'k')
    .replace(/ck/g, 'k')
    .replace(/c(?=[eiy]|$)/g, 's')
    .replace(/c/g, 'k')
    .replace(/y/g, 'i')
    .replace(/ph/g, 'f')
    .replace(/(.)\1+/g, '$1');
}

function tokenizeWithSpans(raw: string): TokenSpan[] {
  const spans: TokenSpan[] = [];
  const re = /[\p{L}\p{N}]+/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const tokenRaw = m[0];
    const norm = tokenRaw
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    if (!norm) continue;
    spans.push({
      raw: tokenRaw,
      norm,
      phonetic: phoneticToken(norm),
      start: m.index,
      end: m.index + tokenRaw.length,
    });
  }
  return spans;
}

function cleanTrailingCommand(rawRest: string): string {
  return rawRest
    .replace(/^[\s,;:!?.—–\-'"»)\]]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

interface PreparedPhrase {
  original: string;
  tokens: string[];
  phoneticTokens: string[];
  joined: string;
  phoneticJoined: string;
}

function preparePhrases(phrases: readonly string[]): PreparedPhrase[] {
  const seen = new Set<string>();
  const prepared: PreparedPhrase[] = [];
  for (const raw of phrases) {
    const norm = normalizeWakeTranscript(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    const tokens = norm.split(' ').filter(Boolean);
    if (tokens.length === 0) continue;
    const phoneticTokens = tokens.map(phoneticToken);
    const joined = tokens.join('');
    prepared.push({
      original: raw.trim(),
      tokens,
      phoneticTokens,
      joined,
      phoneticJoined: phoneticToken(joined),
    });
  }
  // Prefer longer multi-word phrases first so "hey le clicky" wins over "le clicky" or "leclicky"
  prepared.sort((a, b) => {
    if (b.tokens.length !== a.tokens.length) return b.tokens.length - a.tokens.length;
    return b.joined.length - a.joined.length;
  });
  return prepared;
}

/**
 * Pure wake-word matcher with EN/FR phonetic tolerance and trailing inline command extraction.
 * Example: `"Hey LeClicky, explain this chart"` -> `{ matched: true, phrase: "hey leclicky", command: "explain this chart" }`.
 */
export function matchWakeWord(
  transcript: string,
  phrases: readonly string[] = DEFAULT_WAKE_PHRASES,
): WakeWordMatch {
  const raw = String(transcript ?? '').trim();
  if (!raw) return { matched: false, command: '' };

  const spans = tokenizeWithSpans(raw);
  if (spans.length === 0) return { matched: false, command: '' };

  const prepared = preparePhrases(phrases);
  let bestMatch: { phrase: string; startIdx: number; endSpanIdx: number; score: number } | null = null;

  for (const p of prepared) {
    // 1. Direct token-sequence match (exact normalized or phonetic)
    const len = p.tokens.length;
    for (let i = 0; i <= spans.length - len; i++) {
      let exact = true;
      let phonetic = true;
      for (let k = 0; k < len; k++) {
        if (spans[i + k]!.norm !== p.tokens[k]) exact = false;
        if (spans[i + k]!.phonetic !== p.phoneticTokens[k]) phonetic = false;
        if (!exact && !phonetic) break;
      }
      if (exact || phonetic) {
        const endSpanIdx = i + len - 1;
        const score = (exact ? 1000 : 500) + len * 100 + p.joined.length - i * 10;
        if (!bestMatch || score > bestMatch.score) {
          bestMatch = { phrase: p.original, startIdx: i, endSpanIdx, score };
        }
        break;
      }
    }

    // 2. Joined-window match (handles STT splitting/merging spaces: "hey leclicky" vs "hey le clicky" vs "heyleclicky")
    for (let i = 0; i < spans.length; i++) {
      let accNorm = '';
      let accPhonetic = '';
      const maxSpan = Math.min(spans.length, i + Math.max(4, p.tokens.length + 2));
      for (let j = i; j < maxSpan; j++) {
        accNorm += spans[j]!.norm;
        accPhonetic += spans[j]!.phonetic;
        const isExactJoined = accNorm === p.joined;
        const isPhoneticJoined = accPhonetic === p.phoneticJoined || phoneticToken(accNorm) === p.phoneticJoined;
        if (isExactJoined || isPhoneticJoined) {
          const spanCount = j - i + 1;
          const score = (isExactJoined ? 900 : 450) + spanCount * 95 + p.joined.length - i * 10;
          if (!bestMatch || score > bestMatch.score) {
            bestMatch = { phrase: p.original, startIdx: i, endSpanIdx: j, score };
          }
          break;
        }
        if (accNorm.length > p.joined.length + 4) break;
      }
    }
  }

  if (!bestMatch) return { matched: false, command: '' };

  const endCharOffset = spans[bestMatch.endSpanIdx]!.end;
  const command = cleanTrailingCommand(raw.slice(endCharOffset));
  return {
    matched: true,
    phrase: bestMatch.phrase,
    command,
  };
}

function resolveSpeechRecognitionCtor(override?: SpeechRecognitionCtor): SpeechRecognitionCtor | null {
  if (override) return override;
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

const BENIGN_ERRORS = new Set(['no-speech', 'aborted']);
const FATAL_ERRORS = new Set(['not-allowed', 'service-not-allowed', 'audio-capture']);

/**
 * Hands-free local wake-word listener using browser SpeechRecognition.
 * Designed to pause automatically while a WebRTC Realtime session owns the microphone,
 * and resume seamlessly once the session disconnects.
 */
export class WakeWordListener {
  private readonly phrases: readonly string[];
  private readonly lang: string;
  private readonly cooldownMs: number;
  private readonly interimGraceMs: number;
  private readonly autoRestart: boolean;
  private readonly restartDelayMs: number;
  private readonly recognitionCtor: SpeechRecognitionCtor | null;

  private recognition: SpeechRecognitionLike | null = null;
  private state: WakeWordState = 'idle';
  private enabled = false;
  private paused = false;
  private destroyed = false;
  private lastWakeAt = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private interimTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingInterim: WakeWordTrigger | null = null;

  constructor(private readonly opts: WakeWordOptions = {}) {
    this.phrases = opts.phrases && opts.phrases.length > 0 ? opts.phrases : DEFAULT_WAKE_PHRASES;
    this.lang =
      opts.lang ??
      (typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en-US');
    this.cooldownMs = opts.cooldownMs ?? 1800;
    this.interimGraceMs = opts.interimGraceMs ?? 420;
    this.autoRestart = opts.autoRestart ?? true;
    this.restartDelayMs = opts.restartDelayMs ?? 250;
    this.recognitionCtor = resolveSpeechRecognitionCtor(opts.recognitionCtor);
    if (!this.recognitionCtor) {
      this.state = 'unsupported';
    }
  }

  static isSupported(ctor?: SpeechRecognitionCtor): boolean {
    return resolveSpeechRecognitionCtor(ctor) !== null;
  }

  isSupported(): boolean {
    return this.recognitionCtor !== null;
  }

  getState(): WakeWordState {
    return this.state;
  }

  isEnabled(): boolean {
    return this.enabled && !this.destroyed;
  }

  isListening(): boolean {
    return this.state === 'listening';
  }

  private setState(next: WakeWordState, detail?: string): void {
    if (this.state === next && !detail) return;
    this.state = next;
    this.opts.onStateChange?.(next, detail);
  }

  private clearTimers(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.interimTimer !== null) {
      clearTimeout(this.interimTimer);
      this.interimTimer = null;
    }
    this.pendingInterim = null;
  }

  private teardownRecognition(): void {
    const rec = this.recognition;
    this.recognition = null;
    if (!rec) return;
    rec.onstart = null;
    rec.onend = null;
    rec.onerror = null;
    rec.onresult = null;
    try {
      if (typeof rec.abort === 'function') rec.abort();
      else rec.stop();
    } catch {
      // Ignore already-stopped recognition errors
    }
  }

  private fireWake(trigger: WakeWordTrigger): void {
    if (this.destroyed || !this.enabled || this.paused) return;
    const now = Date.now();
    if (this.lastWakeAt > 0 && now - this.lastWakeAt < this.cooldownMs) return;
    this.lastWakeAt = now;
    if (this.interimTimer !== null) {
      clearTimeout(this.interimTimer);
      this.interimTimer = null;
    }
    this.pendingInterim = null;
    this.opts.onWake?.(trigger);
  }

  private handleResult(ev: SpeechRecognitionResultEventLike): void {
    if (this.destroyed || !this.enabled || this.paused) return;
    const results = ev.results;
    if (!results || typeof results.length !== 'number') return;

    const startIndex = Math.max(0, ev.resultIndex ?? 0);
    for (let i = startIndex; i < results.length; i++) {
      const result = results[i];
      if (!result || result.length === 0) continue;
      const isFinal = Boolean(result.isFinal);

      for (let altIdx = 0; altIdx < result.length; altIdx++) {
        const alt = result[altIdx];
        const transcript = (alt?.transcript ?? '').trim();
        if (!transcript) continue;

        const match = matchWakeWord(transcript, this.phrases);
        if (!match.matched || !match.phrase) continue;

        const trigger: WakeWordTrigger = {
          matched: true,
          phrase: match.phrase,
          command: match.command,
          transcript,
          isFinal,
        };

        if (isFinal || this.interimGraceMs <= 0) {
          this.fireWake(trigger);
        } else {
          this.pendingInterim = trigger;
          if (this.interimTimer === null) {
            this.interimTimer = setTimeout(() => {
              this.interimTimer = null;
              const latest = this.pendingInterim;
              this.pendingInterim = null;
              if (latest) this.fireWake(latest);
            }, this.interimGraceMs);
          }
        }
        return;
      }
    }
  }

  private startRecognition(): boolean {
    if (this.destroyed || !this.enabled || this.paused) return false;
    if (!this.recognitionCtor) {
      this.setState('unsupported', 'SpeechRecognition API is not supported in this browser.');
      return false;
    }

    this.teardownRecognition();

    const rec = new this.recognitionCtor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = this.lang;
    rec.maxAlternatives = 3;

    rec.onstart = () => {
      if (this.recognition !== rec || this.destroyed || !this.enabled || this.paused) return;
      this.setState('listening');
    };

    rec.onresult = (ev) => {
      if (this.recognition !== rec) return;
      this.handleResult(ev);
    };

    rec.onerror = (ev) => {
      if (this.recognition !== rec) return;
      const code = ev?.error || 'unknown';
      if (BENIGN_ERRORS.has(code)) return;
      if (FATAL_ERRORS.has(code)) {
        this.enabled = false;
        this.clearTimers();
        this.teardownRecognition();
        this.setState('error', ev?.message || code);
        this.opts.onError?.(code);
        return;
      }
      this.opts.onError?.(code);
    };

    rec.onend = () => {
      if (this.recognition !== rec) return;
      this.recognition = null;
      if (this.destroyed || !this.enabled || this.paused) return;
      if (this.autoRestart) {
        if (this.restartTimer !== null) clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          if (!this.destroyed && this.enabled && !this.paused) {
            this.startRecognition();
          }
        }, this.restartDelayMs);
      } else {
        this.setState('idle');
      }
    };

    this.recognition = rec;
    try {
      rec.start();
      if (this.state !== 'listening') {
        this.setState('listening');
      }
      return true;
    } catch (err) {
      this.teardownRecognition();
      const msg = err instanceof Error ? err.message : String(err);
      this.setState('error', msg);
      this.opts.onError?.(msg);
      return false;
    }
  }

  /** Starts client-side wake-word listening. Returns false if SpeechRecognition is unsupported. */
  start(): boolean {
    if (this.destroyed) return false;
    if (!this.recognitionCtor) {
      this.setState('unsupported', 'SpeechRecognition API is not supported in this browser.');
      return false;
    }
    this.enabled = true;
    this.paused = false;
    if (this.recognition && this.state === 'listening') return true;
    return this.startRecognition();
  }

  /** Temporarily releases the microphone (e.g. while a WebRTC Realtime session is live). */
  pause(): void {
    if (this.destroyed || !this.enabled || this.paused) return;
    this.paused = true;
    this.clearTimers();
    this.teardownRecognition();
    this.setState('paused');
  }

  /** Resumes wake-word listening after a pause(). */
  resume(): boolean {
    if (this.destroyed || !this.enabled) return false;
    if (!this.paused && this.state === 'listening') return true;
    this.paused = false;
    return this.startRecognition();
  }

  /** Completely stops wake-word listening and disables auto-restart. */
  stop(): void {
    if (this.destroyed) return;
    this.enabled = false;
    this.paused = false;
    this.clearTimers();
    this.teardownRecognition();
    if (this.recognitionCtor) {
      this.setState('idle');
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.stop();
    this.destroyed = true;
  }
}
