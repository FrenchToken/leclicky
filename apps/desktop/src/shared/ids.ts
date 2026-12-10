// Identifiers and hashing. `sha256` uses node:crypto: import this file from main/tests only,
// never from a renderer bundle (renderers use seeded-random.ts for hashing).
import { createHash, randomUUID } from 'node:crypto';

/** Short random id with a readable prefix, e.g. newId('cmd') → "cmd_3f9a2b1c4d5e". */
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/** Session id sortable by start time: "20261127-171502-3f9a2b". */
export function newSessionId(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${stamp}-${randomUUID().replace(/-/g, '').slice(0, 6)}`;
}

export const newFrameId = (): string => newId('frame');
export const newSnapshotId = (): string => newId('snap');
export const newCommandId = (): string => newId('cmd');
export const newJobId = (): string => newId('job');

/** Lowercase hex SHA-256 of a buffer or UTF-8 string. */
export function sha256(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}
