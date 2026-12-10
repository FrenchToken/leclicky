import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ContextSnapshot, VoiceEvent } from '../../../src/shared/contracts';
import {
  BUILTIN_DEMO_SCENARIO,
  SimulatedUserMockProvider,
  type MockClock,
  type MockScenario,
} from '../../../src/providers/mock';

interface ScheduledTask {
  id: number;
  at: number;
  fn: () => void;
}

class FakeClock implements MockClock {
  private currentMs = 1_000;
  private nextId = 1;
  private tasks: ScheduledTask[] = [];

  now(): number {
    return this.currentMs;
  }

  setTimeout(fn: () => void, ms: number): number {
    const id = this.nextId++;
    this.tasks.push({ id, at: this.currentMs + Math.max(0, ms), fn });
    this.tasks.sort((a, b) => a.at - b.at || a.id - b.id);
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.tasks = this.tasks.filter((t) => t.id !== handle);
  }

  async advance(ms: number): Promise<void> {
    const target = this.currentMs + ms;
    while (this.tasks.length > 0 && this.tasks[0]!.at <= target) {
      const next = this.tasks.shift()!;
      this.currentMs = next.at;
      next.fn();
      // Flush pending promise microtasks after each timer fires.
      for (let i = 0; i < 6; i++) await Promise.resolve();
    }
    this.currentMs = target;
    for (let i = 0; i < 6; i++) await Promise.resolve();
  }
}

function makeSnapshot(): ContextSnapshot {
  return {
    snapshotId: 'snap_1',
    frameId: 'frame_1',
    capturedAtMs: 1_000,
    mode: 'screen',
    overlayMarksVisible: 0,
    frame: {
      frameId: 'frame_1',
      displayId: 'disp_1',
      captureRectGlobalPt: { x: 100, y: 200, width: 1000, height: 500 },
      imageSizePx: { width: 2000, height: 1000 },
      scaleFactor: 2,
    },
  };
}

describe('SimulatedUserMockProvider', () => {
  it('plays the built-in demo scenario deterministically with a fake clock', async () => {
    const clock = new FakeClock();
    const provider = new SimulatedUserMockProvider({ clock });
    const events: VoiceEvent[] = [];
    provider.onEvent((e) => events.push(e));

    await provider.connect({
      model: 'mock',
      instructions: 'test',
      mode: 'toggle',
      tools: [],
    });

    const runPromise = provider.run();
    // Before advancing, user_says + tool_call have emitted; wait(40) is pending.
    await clock.advance(39);
    expect(events.some((e) => e.type === 'assistant.audio_started')).toBe(false);

    await clock.advance(1);
    expect(events.some((e) => e.type === 'assistant.audio_started')).toBe(true);
    expect(events.some((e) => e.type === 'assistant.audio_done')).toBe(false);

    await clock.advance(250);
    await runPromise;

    const types = events.map((e) => e.type);
    expect(types).toEqual([
      'session.ready',
      'user.speech_started',
      'user.transcript',
      'user.speech_stopped',
      'assistant.tool_call',
      'assistant.audio_started',
      'assistant.text_delta',
      'assistant.audio_done',
      'assistant.response_done',
    ]);
    const done = events.find((e) => e.type === 'assistant.response_done');
    expect(done?.type === 'assistant.response_done' && done.status).toBe('completed');
    expect(provider.getScenario().name).toBe(BUILTIN_DEMO_SCENARIO.name);
  });

  it('cancels active speech on interrupt() and records playedMs without emitting audio_done', async () => {
    const clock = new FakeClock();
    const scenario: MockScenario = {
      name: 'interrupt-direct',
      steps: [{ type: 'assistant_says', text: 'Long explanation...', durationMs: 3000, itemId: 'item_long' }],
    };
    const provider = new SimulatedUserMockProvider({ clock, scenario });
    const events: VoiceEvent[] = [];
    provider.onEvent((e) => events.push(e));

    const runPromise = provider.run();
    await clock.advance(600);

    await provider.interrupt({ itemId: 'item_long', playedMs: 600 });
    await runPromise;

    // Advance well past original 3000 ms duration: no audio_done or completed should ever fire.
    await clock.advance(5000);

    expect(provider.interrupts).toHaveLength(1);
    expect(provider.interrupts[0]?.playedMs).toBe(600);
    expect(events.some((e) => e.type === 'assistant.audio_done')).toBe(false);
    const done = events.filter((e) => e.type === 'assistant.response_done');
    expect(done).toHaveLength(1);
    expect(done[0]?.type === 'assistant.response_done' && done[0].status).toBe('cancelled');
  });

  it('runs barge-in.json with 2000 ms grounding aborted at 600 ms', async () => {
    const clock = new FakeClock();
    const provider = new SimulatedUserMockProvider({
      clock,
      scenarioDir: path.resolve(process.cwd(), 'tests/fixtures/scenarios'),
    });
    const events: VoiceEvent[] = [];
    let groundingController: AbortController | null = null;
    let groundingPromise: Promise<unknown> | null = null;
    let speechStartedAt = 0;

    provider.onEvent((e) => {
      events.push(e);
      if (e.type === 'assistant.tool_call') {
        groundingController = new AbortController();
        groundingPromise = provider.ground(
          {
            jobId: 'job_1',
            epoch: 1,
            task: 'locate',
            prompt: String(e.args['target'] ?? 'gradient'),
            snapshot: makeSnapshot(),
          },
          groundingController.signal,
        );
      }
      if (e.type === 'assistant.audio_started') {
        speechStartedAt = e.tsMs;
      }
      if (e.type === 'user.speech_started' && groundingController && !groundingController.signal.aborted) {
        groundingController.abort();
        void provider.interrupt({ playedMs: e.tsMs - speechStartedAt });
      }
    });

    const runPromise = provider.run('barge-in');
    await clock.advance(600);

    // At 600 ms, barge-in fired and aborted the 2000 ms grounding job.
    expect(groundingController).not.toBeNull();
    expect(groundingController!.signal.aborted).toBe(true);
    await expect(groundingPromise!).rejects.toMatchObject({ name: 'AbortError' });

    // Finish the rest of the barge-in scenario.
    await clock.advance(2000);
    await runPromise;

    expect(provider.interrupts).toHaveLength(1);
    expect(provider.interrupts[0]?.playedMs).toBe(600);
    const cancelled = events.find(
      (e) => e.type === 'assistant.response_done' && e.status === 'cancelled',
    );
    expect(cancelled).toBeDefined();
  });

  it('loads dom-lesson.json and screen-diagram.json and resolves sidecar grounding boxes', async () => {
    const clock = new FakeClock();
    const scenarioDir = path.resolve(process.cwd(), 'tests/fixtures/scenarios');
    const provider = new SimulatedUserMockProvider({ clock, scenarioDir });

    const dom = provider.loadScenario('dom-lesson');
    expect(dom.name).toBe('dom-lesson');
    const toolCalls = dom.steps.filter((s) => s.type === 'tool_call');
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0]?.type === 'tool_call' && toolCalls[0].args['dom_text']).toBe('Calculer');
    expect(toolCalls[1]?.type === 'tool_call' && toolCalls[1].args['dom_text']).toBe('softmax(z)_i');

    // Verify sidecar loading with a temporary diagram.json sidecar file
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'openclicky-sidecar-'));
    try {
      const sidecarPath = path.join(tmp, 'diagram.json');
      writeFileSync(
        sidecarPath,
        JSON.stringify({ targets: { gradient: { x1: 200, y1: 100, x2: 500, y2: 400 } } }),
      );
      provider.loadScenario({
        name: 'sidecar-test',
        vlmDelayMs: 50,
        grounding: { gradient: { sidecar: sidecarPath, key: 'gradient' } },
        steps: [],
      });

      const controller = new AbortController();
      const promise = provider.ground(
        {
          jobId: 'job_sidecar',
          epoch: 1,
          task: 'locate',
          prompt: 'gradient',
          snapshot: makeSnapshot(),
        },
        controller.signal,
      );
      await clock.advance(50);
      const res = await promise;
      expect(res.targets).toHaveLength(1);
      expect(res.targets[0]?.normBox).toEqual({ x1: 200, y1: 100, x2: 500, y2: 400 });
      // captureRectGlobalPt = { x:100, y:200, width:1000, height:500 }
      expect(res.targets[0]?.globalRect).toEqual({ x: 300, y: 250, width: 300, height: 150 });
      expect(res.latencyMs).toBe(50);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // Also confirm screen-diagram.json parses cleanly and references diagram.json
    const screen = provider.loadScenario('screen-diagram');
    expect(screen.name).toBe('screen-diagram');
    expect(screen.grounding?.['gradient']).toMatchObject({
      sidecar: 'tests/fixtures/images/diagram.json',
      key: 'gradient',
    });
  });

  it('rejects immediately when ground() receives an already-aborted AbortSignal', async () => {
    const provider = new SimulatedUserMockProvider();
    const controller = new AbortController();
    controller.abort();
    await expect(
      provider.ground(
        { jobId: 'j1', epoch: 1, task: 'locate', prompt: 'demo button', snapshot: makeSnapshot() },
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
