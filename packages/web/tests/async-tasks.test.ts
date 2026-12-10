import { afterEach, expect, it, vi } from 'vitest';
import { AsyncTaskManager } from '../src/async-tasks';

afterEach(() => vi.unstubAllGlobals());

it.each(['done', 'error', 'cancelled', 'interrupted'])('delivers a followed replayed %s once and checks run scope', (type) => {
  const sources: FakeSource[] = [];
  class FakeSource extends EventTarget {
    readonly close = vi.fn();
    constructor(readonly url: string) { super(); sources.push(this); }
    emit(data: object) { this.dispatchEvent(new MessageEvent('run_event', { data: JSON.stringify(data) })); }
  }
  vi.stubGlobal('EventSource', FakeSource);
  const onTerminal = vi.fn();
  const manager = new AsyncTaskManager({
    personId: 'person-a', threadId: 'thread-a', runStreamUrl: (id) => '/stream/' + id, onTerminal,
  });
  const row = {
    runId: 'run-one', personId: 'person-a', threadId: 'thread-a',
    type, payload: { spokenSummary: 'Vérifié' }, createdAt: new Date().toISOString(),
  };
  manager.followRun('run-one', 'Vérifie ce fait');
  expect(sources[0]?.url).toBe('/stream/run-one');
  sources[0]?.emit({ ...row, personId: 'person-b' });
  sources[0]?.emit({ ...row, threadId: 'thread-b' });
  expect(onTerminal).not.toHaveBeenCalled();
  sources[0]?.emit({ ...row, replayed: true });
  sources[0]?.emit({ ...row, replayed: true });
  manager.followRun('run-one', 'Vérifie ce fait');
  expect(sources[0]?.close).toHaveBeenCalledOnce();
  expect(sources).toHaveLength(1);
  expect(onTerminal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    id: 'run-one', status: type === 'done' ? 'completed' : 'failed', replayed: true,
  }));

  manager.followRun('run-two', 'Vérifie cette autre donnée');
  sources[1]?.emit({ ...row, runId: 'run-two', type: 'done' });
  expect(onTerminal).toHaveBeenCalledWith(expect.objectContaining({ id: 'run-two', spokenSummary: 'Vérifié' }));
  manager.dispose();
});
