// Tiny RFC 6455 text-frame server on node:http upgrade, for CdpClient tests. Not a general WS server.
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { Duplex } from 'node:stream';

export interface FakeWsServer {
  url: string;
  /** Messages received from the client (parsed JSON). */
  received: any[];
  /** Pushes a JSON message to every connected client. */
  push(msg: unknown): void;
  /** Closes client sockets (simulates the browser dying). */
  dropClients(): void;
  close(): Promise<void>;
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeText(payload: string): Buffer {
  const data = Buffer.from(payload, 'utf8');
  const len = data.length;
  let header: Buffer;
  if (len < 126) header = Buffer.from([0x81, len]);
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, data]);
}

/** Parses complete client frames from `buf`; returns [texts, rest, closeSeen]. */
function decodeFrames(buf: Buffer): [string[], Buffer, boolean] {
  const out: string[] = [];
  let off = 0;
  let closed = false;
  while (buf.length - off >= 2) {
    const b0 = buf[off]!, b1 = buf[off + 1]!;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let p = off + 2;
    if (len === 126) { if (buf.length < p + 2) break; len = buf.readUInt16BE(p); p += 2; }
    else if (len === 127) { if (buf.length < p + 8) break; len = Number(buf.readBigUInt64BE(p)); p += 8; }
    const maskLen = masked ? 4 : 0;
    if (buf.length < p + maskLen + len) break;
    const mask = masked ? buf.subarray(p, p + 4) : null;
    p += maskLen;
    const payload = Buffer.from(buf.subarray(p, p + len));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!;
    if (opcode === 0x1) out.push(payload.toString('utf8'));
    if (opcode === 0x8) closed = true;
    off = p + len;
  }
  return [out, buf.subarray(off), closed];
}

/**
 * `handler` gets each client message and returns the reply object(s) to send (or undefined for no reply).
 */
export async function startFakeWsServer(handler: (msg: any) => unknown | unknown[] | undefined): Promise<FakeWsServer> {
  const sockets = new Set<Duplex>();
  const received: any[] = [];
  const server: Server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') { socket.destroy(); return; }
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    let pending: Buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      const [texts, rest, closeSeen] = decodeFrames(pending);
      pending = rest;
      for (const t of texts) {
        const msg = JSON.parse(t);
        received.push(msg);
        const reply = handler(msg);
        const replies = reply === undefined ? [] : Array.isArray(reply) ? reply : [reply];
        for (const r of replies) socket.write(encodeText(JSON.stringify(r)));
      }
      if (closeSeen) { socket.end(Buffer.from([0x88, 0x00])); sockets.delete(socket); }
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `ws://127.0.0.1:${port}/devtools/browser/fake`,
    received,
    push(msg) { for (const s of sockets) s.write(encodeText(JSON.stringify(msg))); },
    dropClients() { for (const s of sockets) s.destroy(); sockets.clear(); },
    close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}
