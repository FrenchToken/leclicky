// Opt-in TrajectoryLogger (SPEC §I, D14, SEAMS.md).
// Writes JSONL under <home>/trajectories/<YYYY-MM-DD>/<sessionId>/events.jsonl
// and deduplicated PNG snapshots under snapshots/<sha256>.png.

import { existsSync, mkdirSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { TrajectoryEvent, TrajectoryLogger } from '../shared/contracts';
import { sha256 } from '../shared/ids';
import { redactDeep } from './redact';

export interface TrajectoryLoggerOptions {
  enabled: boolean;
  redact: boolean;
  home: string;
  sessionId: string;
  /** Optional date override for deterministic tests (formatted YYYY-MM-DD in UTC). */
  date?: Date;
}

export interface ExtendedTrajectoryLogger extends TrajectoryLogger {
  readonly dir: string;
  readonly eventsPath: string;
  readonly snapshotsDir: string;
  /** Saves a PNG snapshot deduplicated by sha256 (when enabled) and returns its sha256 hex. */
  saveSnapshot(png: Buffer): string;
}

function formatDateFolder(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function createTrajectoryLogger(opts: TrajectoryLoggerOptions): ExtendedTrajectoryLogger {
  const dateFolder = formatDateFolder(opts.date ?? new Date());
  const dir = path.join(opts.home, 'trajectories', dateFolder, opts.sessionId);
  const eventsPath = path.join(dir, 'events.jsonl');
  const snapshotsDir = path.join(dir, 'snapshots');

  let dirReady = false;
  let snapshotsReady = false;
  let queue: Promise<void> = Promise.resolve();

  const enqueue = (task: () => Promise<void>): void => {
    queue = queue.then(task, task);
  };

  return {
    enabled: opts.enabled,
    dir,
    eventsPath,
    snapshotsDir,

    append(event: TrajectoryEvent): void {
      if (!opts.enabled) return;

      const sanitizedPayload = opts.redact ? redactDeep(event.payload) : event.payload;
      const out: TrajectoryEvent = {
        ...event,
        payload: sanitizedPayload,
      };
      const line = `${JSON.stringify(out)}\n`;

      enqueue(async () => {
        if (!dirReady) {
          await mkdir(dir, { recursive: true });
          dirReady = true;
        }
        await appendFile(eventsPath, line, 'utf8');
      });
    },

    saveSnapshot(png: Buffer): string {
      const hash = sha256(png);
      if (!opts.enabled) return hash;
      const buf = Buffer.from(png);
      const target = path.join(snapshotsDir, `${hash}.png`);

      enqueue(async () => {
        if (!snapshotsReady) {
          mkdirSync(snapshotsDir, { recursive: true });
          snapshotsReady = true;
        }
        if (!existsSync(target)) {
          await writeFile(target, buf);
        }
      });

      return hash;
    },

    async flush(): Promise<void> {
      await queue;
    },
  };
}
