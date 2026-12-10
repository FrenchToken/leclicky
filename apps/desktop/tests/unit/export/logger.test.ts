import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TrajectoryEvent } from '../../../src/shared/contracts';
import { createTrajectoryLogger, redactText } from '../../../src/export';

describe('TrajectoryLogger & redaction (SPEC §I, D14)', () => {
  const dirs: string[] = [];

  const makeHome = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'openclicky-logger-'));
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('redacts emails, sk- keys, Bearer tokens, and 13–19 digit numbers', () => {
    const input =
      'Mail alice.smith@example.com with sk-proj-abc123456789, header Bearer eyJhbGciOiJIUzI1NiJ9.payload, card 4532015112830366 and 4532-0151-1283-0366, keep 12345';
    const out = redactText(input);

    expect(out).not.toContain('alice.smith@example.com');
    expect(out).not.toContain('sk-proj-abc123456789');
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9.payload');
    expect(out).not.toContain('4532015112830366');
    expect(out).not.toContain('4532-0151-1283-0366');
    expect(out).toContain('[REDACTED_EMAIL]');
    expect(out).toContain('[REDACTED_KEY]');
    expect(out).toContain('Bearer [REDACTED_TOKEN]');
    expect(out).toContain('[REDACTED_NUMBER]');
    expect(out).toContain('keep 12345');
  });

  it('writes nothing to disk when disabled (default off)', async () => {
    const home = makeHome();
    const logger = createTrajectoryLogger({
      enabled: false,
      redact: true,
      home,
      sessionId: 'sess_off',
      date: new Date('2026-11-28T10:00:00Z'),
    });

    const event: TrajectoryEvent = {
      schemaVersion: 1,
      sessionId: 'sess_off',
      seq: 0,
      tsMs: 1_764_324_000_000,
      epoch: 1,
      kind: 'user_utterance',
      payload: { text: 'hello' },
    };
    logger.append(event);
    const hash = logger.saveSnapshot(Buffer.from('fake-png'));
    await logger.flush();

    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(logger.dir)).toBe(false);
  });

  it('writes redacted JSONL and sha256-deduplicated snapshots when enabled', async () => {
    const home = makeHome();
    const logger = createTrajectoryLogger({
      enabled: true,
      redact: true,
      home,
      sessionId: 'sess_on',
      date: new Date('2026-11-28T10:00:00Z'),
    });

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const h1 = logger.saveSnapshot(png);
    const h2 = logger.saveSnapshot(png);
    expect(h1).toBe(h2);

    const tsMs = 1_764_324_000_123;
    logger.append({
      schemaVersion: 1,
      sessionId: 'sess_on',
      seq: 0,
      tsMs,
      epoch: 1,
      kind: 'user_utterance',
      payload: {
        text: 'Contact bob@test.org key sk-secretkey999999 token Bearer abcdefgh12345678 num 1234567890123456',
      },
      snapshotRef: {
        snapshotId: 'snap_1',
        frameId: 'frame_1',
        imageSha256: h1,
        mode: 'screen',
      },
    });

    await logger.flush();

    expect(logger.eventsPath).toBe(
      path.join(home, 'trajectories', '2026-11-28', 'sess_on', 'events.jsonl'),
    );
    expect(existsSync(logger.eventsPath)).toBe(true);

    const lines = readFileSync(logger.eventsPath, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as TrajectoryEvent;
    // Numeric tsMs and imageSha256 remain intact
    expect(parsed.tsMs).toBe(tsMs);
    expect(parsed.snapshotRef?.imageSha256).toBe(h1);
    const loggedText = String(parsed.payload['text']);
    expect(loggedText).not.toContain('bob@test.org');
    expect(loggedText).not.toContain('sk-secretkey999999');
    expect(loggedText).not.toContain('abcdefgh12345678');
    expect(loggedText).not.toContain('1234567890123456');

    const snaps = readdirSync(logger.snapshotsDir);
    expect(snaps).toEqual([`${h1}.png`]);
  });
});
