import { describe, expect, it } from 'vitest';
import { newId, newSessionId, sha256 } from '../../../src/shared/ids';
import { ALL_IPC_CHANNELS, isIpcChannel, IPC } from '../../../src/shared/ipc-channels';
import { hashString, mulberry32, seededRandom } from '../../../src/shared/seeded-random';

describe('ids', () => {
  it('sha256 matches the standard vector', () => {
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256(Buffer.from('abc'))).toBe(sha256('abc'));
  });
  it('makes prefixed unique ids and sortable session ids', () => {
    const a = newId('cmd');
    expect(a).toMatch(/^cmd_[0-9a-f]{12}$/);
    expect(newId('cmd')).not.toBe(a);
    expect(newSessionId(new Date(2026, 10, 27, 17, 5, 9))).toMatch(/^20261127-170509-[0-9a-f]{6}$/);
  });
});

describe('seeded random', () => {
  it('is deterministic per seed and differs across seeds', () => {
    const a = seededRandom('cmd_1');
    const b = seededRandom('cmd_1');
    const c = seededRandom('cmd_2');
    const sa = [a.next(), a.next(), a.next()];
    expect([b.next(), b.next(), b.next()]).toEqual(sa);
    expect([c.next(), c.next(), c.next()]).not.toEqual(sa);
  });
  it('stays in range', () => {
    const r = seededRandom('range');
    for (let i = 0; i < 1000; i++) {
      const v = r.next();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
      const j = r.jitter(-8, 4);
      expect(j).toBeGreaterThanOrEqual(-12);
      expect(j).toBeLessThan(-4);
      const n = r.int(1, 3);
      expect([1, 2, 3]).toContain(n);
    }
  });
  it('hash and mulberry32 are stable (golden values)', () => {
    expect(hashString('')).toBe(0x811c9dc5);
    expect(hashString('a')).toBe(0xe40c292c);
    expect(mulberry32(0)()).toBeCloseTo(0.26642920868471265, 15);
  });
});

describe('IPC channels', () => {
  it('has unique names and an allow-list', () => {
    expect(new Set(ALL_IPC_CHANNELS).size).toBe(ALL_IPC_CHANNELS.length);
    expect(isIpcChannel(IPC.overlay.render)).toBe(true);
    expect(isIpcChannel(IPC.voice.fromAudio)).toBe(true);
    expect(isIpcChannel('fs:read')).toBe(false);
  });
});
