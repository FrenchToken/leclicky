import { afterEach, describe, expect, it } from 'vitest';
import { CdpClient } from '../../../src/context/cdp-client';
import { CdpClosedError, CdpProtocolError, CdpTimeoutError } from '../../../src/context/errors';
import { startFakeWsServer, type FakeWsServer } from './fake-ws-server';

let server: FakeWsServer | null = null;
let client: CdpClient | null = null;

afterEach(async () => {
  client?.close();
  client = null;
  await server?.close();
  server = null;
});

describe('CdpClient', () => {
  it('sends a call with id, method, params and sessionId, and resolves with the result', async () => {
    server = await startFakeWsServer((m) => ({ id: m.id, result: { echo: m.method, sid: m.sessionId ?? null } }));
    client = await CdpClient.connect(server.url);
    const r = await client.send<{ echo: string; sid: string | null }>('Runtime.evaluate', { expression: '1' }, 'S1');
    expect(r).toEqual({ echo: 'Runtime.evaluate', sid: 'S1' });
    expect(server.received[0]).toMatchObject({ method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'S1' });
    const r2 = await client.send<{ sid: string | null }>('Browser.getVersion');
    expect(r2.sid).toBeNull();
    expect(server.received[1].id).toBeGreaterThan(server.received[0].id);
  });

  it('matches out-of-order replies by id', async () => {
    const held: any[] = [];
    server = await startFakeWsServer((m) => {
      held.push(m);
      if (held.length < 2) return undefined;
      return held.reverse().map((h) => ({ id: h.id, result: { method: h.method } }));
    });
    client = await CdpClient.connect(server.url);
    const [a, b] = await Promise.all([client.send('A.one'), client.send('B.two')]);
    expect(a).toEqual({ method: 'A.one' });
    expect(b).toEqual({ method: 'B.two' });
  });

  it('rejects with CdpProtocolError on a protocol error', async () => {
    server = await startFakeWsServer((m) => ({ id: m.id, error: { code: -32601, message: "'Nope.method' wasn't found" } }));
    client = await CdpClient.connect(server.url);
    const err = await client.send('Nope.method').catch((e) => e);
    expect(err).toBeInstanceOf(CdpProtocolError);
    expect(err.code).toBe('cdp_protocol');
    expect(err.protocolCode).toBe(-32601);
  });

  it('times out with CdpTimeoutError when no reply arrives', async () => {
    server = await startFakeWsServer(() => undefined);
    client = await CdpClient.connect(server.url);
    const err = await client.send('Slow.call', {}, undefined, { timeoutMs: 60 }).catch((e) => e);
    expect(err).toBeInstanceOf(CdpTimeoutError);
    expect(err.method).toBe('Slow.call');
  });

  it('delivers events to listeners with their sessionId, and unsubscribes', async () => {
    server = await startFakeWsServer(() => undefined);
    client = await CdpClient.connect(server.url);
    const seen: Array<[any, string | undefined]> = [];
    const off = client.on('Page.loadEventFired', (p, sid) => seen.push([p, sid]));
    const waited = client.waitFor('Page.loadEventFired', { sessionId: 'S2', timeoutMs: 1000 });
    server.push({ method: 'Page.loadEventFired', params: { timestamp: 1 }, sessionId: 'S1' });
    server.push({ method: 'Page.loadEventFired', params: { timestamp: 2 }, sessionId: 'S2' });
    expect(await waited).toEqual({ timestamp: 2 });
    off();
    server.push({ method: 'Page.loadEventFired', params: { timestamp: 3 } });
    await new Promise((r) => setTimeout(r, 30));
    expect(seen).toEqual([[{ timestamp: 1 }, 'S1'], [{ timestamp: 2 }, 'S2']]);
  });

  it('rejects pending calls with CdpClosedError when the socket drops, and refuses later calls', async () => {
    server = await startFakeWsServer(() => undefined);
    client = await CdpClient.connect(server.url);
    let closedReason = '';
    client.onClose((r) => { closedReason = r; });
    const pending = client.send('Never.answered', {}, undefined, { timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 20));
    server.dropClients();
    expect(await pending.catch((e) => e)).toBeInstanceOf(CdpClosedError);
    expect(closedReason).not.toBe('');
    expect(client.isClosed).toBe(true);
    expect(await client.send('After.close').catch((e) => e)).toBeInstanceOf(CdpClosedError);
  });

  it('fails to connect with a typed error when nothing listens', async () => {
    const err = await CdpClient.connect('ws://127.0.0.1:9/devtools/browser/none', { connectTimeoutMs: 2000 }).catch((e) => e);
    expect(err).toBeInstanceOf(CdpClosedError);
  });
});
