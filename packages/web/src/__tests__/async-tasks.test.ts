import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AsyncTaskManager, type RunTerminalSnapshot } from '../async-tasks.js';

const scope = { personId: 'p', threadId: 't' };
class Source extends EventTarget {
  static streams: Source[] = [];
  close = vi.fn();
  constructor() { super(); Source.streams.push(this); }
  send(data: object) {
    this.dispatchEvent(new MessageEvent('run_event', { data: JSON.stringify({
      ...scope, runId: 'r', createdAt: new Date().toISOString(), ...data,
    }) }));
  }
}
beforeEach(() => {
  vi.useFakeTimers();
  Source.streams = [];
  vi.stubGlobal('EventSource', Source);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
function manager() {
  const onTerminal = vi.fn();
  const tasks = new AsyncTaskManager({ ...scope, runStreamUrl: id => '/runs/' + id, onTerminal });
  return { tasks, onTerminal };
}
function pendingRead() {
  let complete!: (snap: RunTerminalSnapshot) => void;
  let signal!: AbortSignal;
  const readTerminal = vi.fn((_id: string, s?: AbortSignal) => {
    signal = s!;
    return new Promise<RunTerminalSnapshot>(res => { complete = res; });
  });
  return { readTerminal, finish: (snap: RunTerminalSnapshot) => complete(snap), aborted: () => signal.aborted };
}

it.each([true, false])('delivers once when replay and readTerminal race (SSE wins = %s)', async sseWins => {
  const { tasks, onTerminal } = manager();
  const pending = pendingRead();
  tasks.followRun('r', 'inspect', { readTerminal: pending.readTerminal });
  const source = Source.streams[0];
  source.dispatchEvent(new Event('error'));
  expect(source.close).not.toHaveBeenCalled();
  expect(pending.readTerminal).toHaveBeenCalledOnce();
  const replay = () => source.send({ type: 'done', replayed: true, payload: { spokenSummary: 'SSE' } });
  if (sseWins) replay();
  pending.finish({ status: 'completed', spokenSummary: 'poll', text: 'full result', ...scope });
  await vi.advanceTimersByTimeAsync(0);
  replay();
  tasks.followRun('r', 'again');
  expect(Source.streams).toHaveLength(1);
  expect(onTerminal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(
    sseWins ? { spokenSummary: 'SSE', replayed: true } : { spokenSummary: 'poll', result: 'full result' },
  ));
  expect(source.close).toHaveBeenCalledOnce();
  expect(pending.aborted()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('recovers after a stall, ignores wrong scope and retries after a failed read', async () => {
  const { tasks, onTerminal } = manager();
  const readTerminal = vi.fn()
    .mockResolvedValueOnce({ status: 'completed', personId: 'other' })
    .mockResolvedValueOnce({ status: 'failed', threadId: 'other' })
    .mockRejectedValueOnce(Error('offline'))
    .mockResolvedValueOnce({ status: 'failed', error: 'run failed', ...scope });
  tasks.followRun('r', 'inspect', { readTerminal, pollIntervalMs: 200 });
  await vi.advanceTimersByTimeAsync(7000);
  Source.streams[0].send({ type: 'progress' });
  await vi.advanceTimersByTimeAsync(7999);
  expect(readTerminal).not.toHaveBeenCalled();
  Source.streams[0].send({ type: 'done', threadId: 'other' });
  await vi.advanceTimersByTimeAsync(401);
  expect(readTerminal).toHaveBeenCalledTimes(3);
  expect(onTerminal).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(onTerminal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'failed', error: 'run failed' }));
  expect(vi.getTimerCount()).toBe(0);
});

it('returns to SSE after reconnect and only polls again after a fresh stall', async () => {
  const { tasks, onTerminal } = manager();
  const pending = pendingRead();
  tasks.followRun('r', 'inspect', { readTerminal: pending.readTerminal });
  const source = Source.streams[0];
  source.dispatchEvent(new Event('error'));
  source.send({ type: 'progress' });
  expect(pending.aborted()).toBe(true);
  pending.finish({ status: 'failed' });
  for (let i = 0; i < 20; i++) {
    await vi.advanceTimersByTimeAsync(7000);
    source.send({ type: 'progress' });
  }
  expect(pending.readTerminal).toHaveBeenCalledOnce();
  expect(source.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(8000);
  expect(pending.readTerminal).toHaveBeenCalledTimes(2);
  source.send({ type: 'done' });
  expect(onTerminal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'completed' }));
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['abort', 'timeout', 'unsubscribe', 'dispose'])('cleans up pending polling and SSE on %s', async mode => {
  const { tasks, onTerminal } = manager();
  const external = new AbortController();
  const pending = pendingRead();
  const stop = tasks.followRun('r', 'inspect', { ...pending, signal: external.signal, timeoutMs: 100 });
  const stream = Source.streams[0];
  stream.dispatchEvent(new Event('error'));
  stream.dispatchEvent(new Event('error'));
  expect(pending.readTerminal).toHaveBeenCalledOnce();
  if (mode === 'abort') external.abort();
  if (mode === 'timeout') await vi.advanceTimersByTimeAsync(100);
  if (mode === 'unsubscribe') stop();
  if (mode === 'dispose') tasks.dispose();
  expect(stream.close).toHaveBeenCalledOnce();
  expect(pending.aborted()).toBe(true);
  pending.finish({ status: 'completed' });
  stream.send({ type: 'done' });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onTerminal).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  if (mode !== 'dispose') {
    tasks.followRun('r', 'retry');
    expect(Source.streams).toHaveLength(2);
  }
  tasks.dispose();
});

it('polls without EventSource and bounds recovery even without an explicit timeout', async () => {
  vi.stubGlobal('EventSource', undefined);
  const { tasks, onTerminal } = manager();
  const pending = pendingRead();
  tasks.followRun('r', 'inspect', { readTerminal: pending.readTerminal });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(pending.aborted()).toBe(true);
  pending.finish({ status: 'completed' });
  await vi.advanceTimersByTimeAsync(0);
  expect(onTerminal).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
