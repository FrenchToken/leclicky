// Minimal Chrome DevTools Protocol client over Node's global WebSocket (SPEC §C: no Playwright at runtime).
// One browser-level connection; page sessions are flattened (Target.attachToTarget {flatten:true}),
// so every call carries an optional `sessionId`.
import { CdpClosedError, CdpProtocolError, CdpTimeoutError } from './errors';

export const DEFAULT_CDP_TIMEOUT_MS = 10_000;

type Listener = (params: any, sessionId?: string) => void;

interface Pending {
  method: string;
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: string };
  sessionId?: string;
}

export interface CdpConnectOptions {
  /** Time to open the socket. */
  connectTimeoutMs?: number;
  /** Default per-call timeout. */
  callTimeoutMs?: number;
}

export class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly closeListeners = new Set<(reason: string) => void>();
  private closedReason: string | null = null;

  private constructor(private readonly ws: WebSocket, private readonly callTimeoutMs: number) {
    ws.addEventListener('message', (ev: MessageEvent) => this.onMessage(ev.data));
    ws.addEventListener('close', (ev: CloseEvent) => this.onClosed(`socket closed (${ev.code}${ev.reason ? ` ${ev.reason}` : ''})`));
    ws.addEventListener('error', () => this.onClosed('socket error'));
  }

  static connect(wsUrl: string, opts: CdpConnectOptions = {}): Promise<CdpClient> {
    const connectTimeoutMs = opts.connectTimeoutMs ?? 5_000;
    const callTimeoutMs = opts.callTimeoutMs ?? DEFAULT_CDP_TIMEOUT_MS;
    if (typeof WebSocket !== 'function') return Promise.reject(new CdpClosedError('global WebSocket is not available in this runtime'));
    return new Promise((resolve, reject) => {
      let settled = false;
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch (e) {
        reject(new CdpClosedError(`cannot open ${wsUrl}: ${(e as Error).message}`));
        return;
      }
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        reject(new CdpTimeoutError('connect', connectTimeoutMs));
      }, connectTimeoutMs);
      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(new CdpClient(ws, callTimeoutMs));
      });
      const fail = (why: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new CdpClosedError(`cannot open ${wsUrl}: ${why}`));
      };
      ws.addEventListener('error', () => fail('socket error'));
      ws.addEventListener('close', (ev: CloseEvent) => fail(`closed (${ev.code})`));
    });
  }

  get isClosed(): boolean {
    return this.closedReason !== null;
  }

  send<T = any>(method: string, params?: object, sessionId?: string, opts: { timeoutMs?: number } = {}): Promise<T> {
    if (this.closedReason !== null) return Promise.reject(new CdpClosedError(this.closedReason));
    const id = this.nextId++;
    const timeoutMs = opts.timeoutMs ?? this.callTimeoutMs;
    const msg: CdpMessage = { id, method, params: params ?? {} };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpTimeoutError(method, timeoutMs));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(msg));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new CdpClosedError(`send failed: ${(e as Error).message}`));
      }
    });
  }

  /** Subscribes to a CDP event by method name. The callback gets (params, sessionId). */
  on(event: string, cb: Listener): () => void {
    let set = this.listeners.get(event);
    if (!set) { set = new Set(); this.listeners.set(event, set); }
    set.add(cb);
    return () => { set!.delete(cb); };
  }

  /** Resolves with the first matching event, or rejects on timeout. */
  waitFor<T = any>(event: string, opts: { sessionId?: string; timeoutMs?: number; predicate?: (p: T) => boolean } = {}): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? this.callTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const off = this.on(event, (p: T, sid?: string) => {
        if (opts.sessionId && sid !== opts.sessionId) return;
        if (opts.predicate && !opts.predicate(p)) return;
        clearTimeout(timer); off(); offClose(); resolve(p);
      });
      const offClose = this.onClose((r) => { clearTimeout(timer); off(); reject(new CdpClosedError(r)); });
      const timer = setTimeout(() => { off(); offClose(); reject(new CdpTimeoutError(event, timeoutMs)); }, timeoutMs);
    });
  }

  onClose(cb: (reason: string) => void): () => void {
    this.closeListeners.add(cb);
    return () => { this.closeListeners.delete(cb); };
  }

  close(): void {
    try { this.ws.close(); } catch { /* ignore */ }
    this.onClosed('closed by client');
  }

  private onMessage(data: unknown): void {
    let msg: CdpMessage;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer).toString('utf8')) as CdpMessage;
    } catch {
      return; // not JSON: ignore
    }
    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new CdpProtocolError(p.method, msg.error.code, msg.error.message, msg.error.data));
      else p.resolve(msg.result ?? {});
      return;
    }
    if (msg.method) {
      const set = this.listeners.get(msg.method);
      if (!set) return;
      for (const cb of [...set]) {
        try { cb(msg.params ?? {}, msg.sessionId); } catch { /* a listener error never breaks the socket */ }
      }
    }
  }

  private onClosed(reason: string): void {
    if (this.closedReason !== null) return;
    this.closedReason = reason;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new CdpClosedError(reason));
      this.pending.delete(id);
    }
    for (const cb of [...this.closeListeners]) {
      try { cb(reason); } catch { /* ignore */ }
    }
  }
}
