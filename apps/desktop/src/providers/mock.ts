// SimulatedUserMockProvider (SPEC §H, SEAMS.md).
// Implements both VoiceProvider and VisionGrounder with deterministic scenario playback,
// injectable clock for unit tests, real timers by default, barge-in cancellation, and
// sidecar-aware grounding with AbortSignal support.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  BboxConvention,
  GroundedTarget,
  GroundingRequest,
  GroundingResult,
  NormBox,
  VoiceCapabilities,
  VoiceEvent,
  VoiceProvider,
  VoiceSessionConfig,
  VisionGrounder,
} from '../shared/contracts';
import { normBoxToGlobalRect, validateNormBox } from '../shared/coords';
import { newId } from '../shared/ids';
import { createAbortError } from './errors';

// ── Clock abstraction (real timers by default, fake clock in unit tests) ──

export interface MockClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realClock: MockClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

// ── Scenario schema ──────────────────────────────────────────────

export interface SidecarGroundingRef {
  sidecar: string;
  key?: string;
  vlmDelayMs?: number;
  fallbackBox?: NormBox;
}

export interface DirectGroundingSpec extends NormBox {
  vlmDelayMs?: number;
}

export type GroundingSpec = DirectGroundingSpec | SidecarGroundingRef;

export type ScenarioStep =
  | { type: 'user_says'; text: string; durationMs?: number }
  | { type: 'assistant_says'; text: string; durationMs: number; itemId?: string }
  | { type: 'tool_call'; name: string; args: Record<string, unknown>; callId?: string }
  | { type: 'grounding'; map: Record<string, GroundingSpec>; vlmDelayMs?: number }
  | { type: 'barge_in'; afterMs: number; text: string; durationMs?: number }
  | { type: 'wait'; ms: number };

export interface MockScenario {
  name: string;
  description?: string;
  vlmDelayMs?: number;
  grounding?: Record<string, GroundingSpec>;
  steps: ScenarioStep[];
}

export interface InterruptRecord {
  itemId?: string;
  playedMs: number;
  tsMs: number;
}

export interface ToolOutputRecord {
  callId: string;
  output: Record<string, unknown>;
  tsMs: number;
}

export interface SimulatedUserMockProviderOptions {
  scenarioDir?: string;
  clock?: MockClock;
  scenario?: string | MockScenario;
}

/** Built-in short demo scenario used when no scenario has been loaded. */
export const BUILTIN_DEMO_SCENARIO: MockScenario = {
  name: 'builtin-demo',
  description: 'Short built-in demo scenario: circles a button and explains briefly.',
  vlmDelayMs: 20,
  grounding: {
    'demo button': { x1: 350, y1: 420, x2: 650, y2: 540 },
  },
  steps: [
    { type: 'user_says', text: 'Montre-moi le bouton de démonstration.' },
    { type: 'tool_call', name: 'circle', args: { target: 'demo button', label: 'Ici' } },
    { type: 'wait', ms: 40 },
    {
      type: 'assistant_says',
      text: 'Voici le bouton entouré au centre de l’écran.',
      durationMs: 250,
    },
  ],
};

function isSidecarRef(spec: GroundingSpec): spec is SidecarGroundingRef {
  return 'sidecar' in spec && typeof spec.sidecar === 'string';
}

interface ActiveSpeech {
  itemId: string;
  startedAtMs: number;
  timerHandle: unknown;
  resolve: () => void;
}

export class SimulatedUserMockProvider implements VoiceProvider, VisionGrounder {
  readonly id = 'mock';
  readonly bboxConvention: BboxConvention = 'xyxy-norm1000';
  readonly capabilities: VoiceCapabilities = {
    duplex: true,
    vad: 'local',
    toolCalls: true,
    audioIn: 'none',
    audioOut: 'none',
    truncation: true,
  };

  private readonly scenarioDir: string;
  private readonly clock: MockClock;
  private readonly listeners = new Set<(e: VoiceEvent) => void>();

  private scenario: MockScenario = BUILTIN_DEMO_SCENARIO;
  private groundingMap: Record<string, GroundingSpec> = { ...(BUILTIN_DEMO_SCENARIO.grounding ?? {}) };
  private vlmDelayMs: number = BUILTIN_DEMO_SCENARIO.vlmDelayMs ?? 0;

  private connected = false;
  private running = false;
  private runToken = 0;
  private activeSpeech: ActiveSpeech | null = null;
  private pendingTimers = new Set<unknown>();

  readonly interrupts: InterruptRecord[] = [];
  readonly toolOutputs: ToolOutputRecord[] = [];

  constructor(opts: SimulatedUserMockProviderOptions = {}) {
    this.scenarioDir = opts.scenarioDir ?? path.resolve(process.cwd(), 'tests/fixtures/scenarios');
    this.clock = opts.clock ?? realClock;
    if (opts.scenario) {
      this.loadScenario(opts.scenario);
    }
  }

  onEvent(listener: (e: VoiceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getScenario(): MockScenario {
    return this.scenario;
  }

  loadScenario(nameOrScenario: string | MockScenario): MockScenario {
    let loaded: MockScenario;
    if (typeof nameOrScenario === 'string') {
      const filePath = this.resolveScenarioPath(nameOrScenario);
      const text = readFileSync(filePath, 'utf8');
      loaded = JSON.parse(text) as MockScenario;
    } else {
      loaded = nameOrScenario;
    }
    this.scenario = loaded;
    this.groundingMap = { ...(loaded.grounding ?? {}) };
    this.vlmDelayMs = loaded.vlmDelayMs ?? 0;
    return loaded;
  }

  async connect(_config: VoiceSessionConfig): Promise<void> {
    this.connected = true;
    this.emit({ type: 'session.ready', tsMs: this.clock.now() });
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.cancelAllTimers();
    this.running = false;
    this.runToken++;
  }

  async startTalking(): Promise<void> {
    this.emit({ type: 'user.speech_started', tsMs: this.clock.now() });
    if (this.activeSpeech) {
      const playedMs = Math.max(0, this.clock.now() - this.activeSpeech.startedAtMs);
      await this.interrupt({ itemId: this.activeSpeech.itemId, playedMs });
    }
  }

  async stopTalking(): Promise<void> {
    this.emit({ type: 'user.speech_stopped', tsMs: this.clock.now() });
    if (!this.running) {
      // Trigger scenario playback asynchronously (skipping the initial speech_started/stopped pair
      // if the first step is user_says, emitting its transcript and running subsequent steps).
      void this.runAfterUserStop();
    }
  }

  async sendToolOutput(callId: string, output: Record<string, unknown>): Promise<void> {
    this.toolOutputs.push({ callId, output, tsMs: this.clock.now() });
  }

  async sendText(text: string): Promise<void> {
    this.emit({ type: 'user.transcript', text, final: true, tsMs: this.clock.now() });
    const itemId = newId('item');
    this.emit({ type: 'assistant.audio_started', itemId, tsMs: this.clock.now() });
    this.emit({
      type: 'assistant.text_delta',
      itemId,
      delta: `Reçu : ${text}`,
      tsMs: this.clock.now(),
    });
    await this.playSpeechWait(itemId, 150);
  }

  async interrupt(p: { itemId?: string; playedMs: number }): Promise<void> {
    const targetItemId = p.itemId ?? this.activeSpeech?.itemId;
    this.interrupts.push({
      itemId: targetItemId,
      playedMs: p.playedMs,
      tsMs: this.clock.now(),
    });

    const speech = this.activeSpeech;
    if (!speech) return;
    if (p.itemId && p.itemId !== speech.itemId) return;

    this.clearTrackedTimeout(speech.timerHandle);
    this.activeSpeech = null;
    this.emit({
      type: 'assistant.response_done',
      itemId: speech.itemId,
      status: 'cancelled',
      tsMs: this.clock.now(),
    });
    speech.resolve();
  }

  /** Plays the given scenario (or the currently loaded scenario / built-in demo). */
  async run(scenario?: string | MockScenario): Promise<void> {
    if (scenario !== undefined) {
      this.loadScenario(scenario);
    }
    this.cancelAllTimers();
    const token = ++this.runToken;
    this.running = true;

    try {
      await this.executeSteps(this.scenario.steps, token);
    } finally {
      if (this.runToken === token) {
        this.running = false;
      }
    }
  }

  async ground(req: GroundingRequest, signal: AbortSignal): Promise<GroundingResult> {
    if (signal.aborted) {
      throw createAbortError('Grounding aborted before start');
    }

    const startedAt = this.clock.now();
    const match = this.findGroundingSpec(req.prompt, req.domText);
    const delayMs = match?.spec.vlmDelayMs ?? this.vlmDelayMs;

    if (delayMs > 0) {
      await this.sleepAbortable(delayMs, signal);
    }

    if (signal.aborted) {
      throw createAbortError('Grounding aborted');
    }

    const targets: GroundedTarget[] = [];
    if (match) {
      const box = this.resolveGroundingBox(match.spec, match.key);
      if (box) {
        const validation = validateNormBox(box);
        if (validation.ok) {
          targets.push({
            label: match.key,
            normBox: validation.box,
            globalRect: normBoxToGlobalRect(validation.box, req.snapshot.frame),
            source: 'mock',
            confidence: 0.99,
          });
        }
      }
    }

    const result: GroundingResult = {
      jobId: req.jobId,
      targets,
      latencyMs: Math.max(0, this.clock.now() - startedAt),
      providerId: this.id,
      model: 'mock-grounder',
      ...(req.task === 'reason' ? { answerText: `Mock reasoning for: ${req.prompt}` } : {}),
    };
    return result;
  }

  // ── Internal scenario execution ────────────────────────────────

  private async runAfterUserStop(): Promise<void> {
    const token = ++this.runToken;
    this.running = true;
    try {
      const steps = [...this.scenario.steps];
      if (steps[0]?.type === 'user_says') {
        this.emit({
          type: 'user.transcript',
          text: steps[0].text,
          final: true,
          tsMs: this.clock.now(),
        });
        steps.shift();
      }
      await this.executeSteps(steps, token);
    } finally {
      if (this.runToken === token) {
        this.running = false;
      }
    }
  }

  private async executeSteps(steps: ScenarioStep[], token: number): Promise<void> {
    for (let i = 0; i < steps.length; i++) {
      if (this.runToken !== token) return;
      const step = steps[i]!;

      switch (step.type) {
        case 'grounding': {
          Object.assign(this.groundingMap, step.map);
          if (step.vlmDelayMs !== undefined) {
            this.vlmDelayMs = step.vlmDelayMs;
          }
          break;
        }

        case 'wait': {
          if (step.ms > 0) await this.sleep(step.ms, token);
          break;
        }

        case 'user_says': {
          this.emit({ type: 'user.speech_started', tsMs: this.clock.now() });
          if (step.durationMs && step.durationMs > 0) {
            await this.sleep(step.durationMs, token);
            if (this.runToken !== token) return;
          }
          this.emit({ type: 'user.transcript', text: step.text, final: true, tsMs: this.clock.now() });
          this.emit({ type: 'user.speech_stopped', tsMs: this.clock.now() });
          break;
        }

        case 'tool_call': {
          this.emit({
            type: 'assistant.tool_call',
            callId: step.callId ?? newId('call'),
            name: step.name,
            args: step.args,
            tsMs: this.clock.now(),
          });
          break;
        }

        case 'assistant_says': {
          const next = steps[i + 1];
          const itemId = step.itemId ?? newId('item');
          this.emit({ type: 'assistant.audio_started', itemId, tsMs: this.clock.now() });
          this.emit({ type: 'assistant.text_delta', itemId, delta: step.text, tsMs: this.clock.now() });

          if (next && next.type === 'barge_in') {
            // Start the assistant speech timer, then fire barge_in at next.afterMs while speaking.
            const speechPromise = this.playSpeechWait(itemId, step.durationMs);
            await this.sleep(next.afterMs, token);
            if (this.runToken !== token) return;

            this.emit({ type: 'user.speech_started', tsMs: this.clock.now() });
            // Give an attached orchestrator a microtask turn to invoke interrupt().
            await Promise.resolve();
            if (this.runToken !== token) return;

            if (this.activeSpeech && this.activeSpeech.itemId === itemId) {
              const playedMs = Math.max(0, this.clock.now() - this.activeSpeech.startedAtMs);
              await this.interrupt({ itemId, playedMs });
            }
            await speechPromise;

            if (next.durationMs && next.durationMs > 0) {
              await this.sleep(next.durationMs, token);
              if (this.runToken !== token) return;
            }
            this.emit({ type: 'user.transcript', text: next.text, final: true, tsMs: this.clock.now() });
            this.emit({ type: 'user.speech_stopped', tsMs: this.clock.now() });
            i++; // consumed the paired barge_in step
          } else {
            await this.playSpeechWait(itemId, step.durationMs);
          }
          break;
        }

        case 'barge_in': {
          // Standalone barge_in (not immediately preceded by assistant_says).
          if (step.afterMs > 0) {
            await this.sleep(step.afterMs, token);
            if (this.runToken !== token) return;
          }
          this.emit({ type: 'user.speech_started', tsMs: this.clock.now() });
          await Promise.resolve();
          if (this.activeSpeech) {
            const playedMs = Math.max(0, this.clock.now() - this.activeSpeech.startedAtMs);
            await this.interrupt({ itemId: this.activeSpeech.itemId, playedMs });
          }
          if (step.durationMs && step.durationMs > 0) {
            await this.sleep(step.durationMs, token);
            if (this.runToken !== token) return;
          }
          this.emit({ type: 'user.transcript', text: step.text, final: true, tsMs: this.clock.now() });
          this.emit({ type: 'user.speech_stopped', tsMs: this.clock.now() });
          break;
        }
      }
    }
  }

  private playSpeechWait(itemId: string, durationMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const startedAtMs = this.clock.now();
      const handle = this.setTrackedTimeout(() => {
        if (this.activeSpeech?.itemId === itemId) {
          this.activeSpeech = null;
          const now = this.clock.now();
          this.emit({ type: 'assistant.audio_done', itemId, tsMs: now });
          this.emit({ type: 'assistant.response_done', itemId, status: 'completed', tsMs: now });
        }
        resolve();
      }, Math.max(0, durationMs));

      this.activeSpeech = {
        itemId,
        startedAtMs,
        timerHandle: handle,
        resolve,
      };
    });
  }

  private sleep(ms: number, token: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.setTrackedTimeout(() => {
        if (this.runToken === token) resolve();
        else resolve();
      }, Math.max(0, ms));
    });
  }

  private sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(createAbortError('Grounding aborted'));
        return;
      }

      const onAbort = () => {
        this.clearTrackedTimeout(handle);
        reject(createAbortError('Grounding aborted'));
      };

      const handle = this.setTrackedTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);

      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private setTrackedTimeout(fn: () => void, ms: number): unknown {
    let handle: unknown;
    handle = this.clock.setTimeout(() => {
      this.pendingTimers.delete(handle);
      fn();
    }, ms);
    this.pendingTimers.add(handle);
    return handle;
  }

  private clearTrackedTimeout(handle: unknown): void {
    this.pendingTimers.delete(handle);
    this.clock.clearTimeout(handle);
  }

  private cancelAllTimers(): void {
    for (const h of this.pendingTimers) {
      this.clock.clearTimeout(h);
    }
    this.pendingTimers.clear();
    if (this.activeSpeech) {
      const r = this.activeSpeech.resolve;
      this.activeSpeech = null;
      r();
    }
  }

  // ── Grounding & sidecar resolution ─────────────────────────────

  private resolveScenarioPath(name: string): string {
    if (existsSync(name)) return name;
    const withExt = name.endsWith('.json') ? name : `${name}.json`;
    const inDir = path.join(this.scenarioDir, withExt);
    if (existsSync(inDir)) return inDir;
    throw new Error(`Mock scenario not found: "${name}" (checked ${inDir})`);
  }

  private findGroundingSpec(prompt: string, domText?: string): { key: string; spec: GroundingSpec } | undefined {
    const entries = Object.entries(this.groundingMap);
    if (entries.length === 0) return undefined;

    const candidates = [prompt, domText].filter((s): s is string => typeof s === 'string' && s.length > 0);
    for (const cand of candidates) {
      if (cand in this.groundingMap) return { key: cand, spec: this.groundingMap[cand]! };
      const lower = cand.toLowerCase();
      const exactCi = entries.find(([k]) => k.toLowerCase() === lower);
      if (exactCi) return { key: exactCi[0], spec: exactCi[1] };
      const substr = entries.find(
        ([k]) => lower.includes(k.toLowerCase()) || k.toLowerCase().includes(lower),
      );
      if (substr) return { key: substr[0], spec: substr[1] };
    }
    return undefined;
  }

  private resolveGroundingBox(spec: GroundingSpec, targetKey: string): NormBox | null {
    if (!isSidecarRef(spec)) {
      return { x1: spec.x1, y1: spec.y1, x2: spec.x2, y2: spec.y2 };
    }

    const sidecarKey = spec.key ?? targetKey;
    const candidatePaths = [
      path.isAbsolute(spec.sidecar) ? spec.sidecar : path.resolve(process.cwd(), spec.sidecar),
      path.resolve(this.scenarioDir, spec.sidecar),
      path.resolve(this.scenarioDir, '..', spec.sidecar),
      path.resolve(this.scenarioDir, '../..', spec.sidecar),
    ];

    for (const p of candidatePaths) {
      if (!existsSync(p)) continue;
      try {
        const data = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
        const targetsObj = (data['targets'] as Record<string, unknown> | undefined) ?? data;
        const entry = targetsObj[sidecarKey];
        if (entry && typeof entry === 'object') {
          const b = entry as Record<string, unknown>;
          if (
            typeof b['x1'] === 'number' &&
            typeof b['y1'] === 'number' &&
            typeof b['x2'] === 'number' &&
            typeof b['y2'] === 'number'
          ) {
            return { x1: b['x1'], y1: b['y1'], x2: b['x2'], y2: b['y2'] };
          }
        }
      } catch {
        // try next candidate or fallback
      }
    }

    return spec.fallbackBox ?? null;
  }

  private emit(event: VoiceEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
