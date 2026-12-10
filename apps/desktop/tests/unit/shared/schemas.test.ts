import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { OverlayCommand, TrajectoryEvent } from '../../../src/shared/contracts';
import {
  ExportManifestSchema,
  OpenClickyConfigSchema,
  OverlayCommandSchema,
  OverlayRenderMessageSchema,
  TrajectoryEventSchema,
} from '../../../src/shared/schemas';

const base = { turnEpoch: 2, frameId: 'frame_1', ink: 'tutor', precision: 'precise', createdAtMs: 1000 } as const;
const SHA = 'a'.repeat(64);

const validCommands: OverlayCommand[] = [
  { ...base, id: 'c1', kind: 'circle', rect: { x: -100, y: -50, width: 80, height: 30 }, label: 'Calculer', emphasis: 'strong' },
  { ...base, id: 'c2', kind: 'highlight', rects: [{ x: 0, y: 0, width: 200, height: 18 }, { x: 0, y: 20, width: 120, height: 18 }], ink: 'marker' },
  { ...base, id: 'c3', kind: 'arrow', from: { x: 0, y: 0 }, to: { x: 100, y: 100 }, delayMs: 200 },
  { ...base, id: 'c4', kind: 'pointer', at: { x: 10.5, y: -3 }, precision: 'coarse' },
  { ...base, id: 'c5', kind: 'path', points: [{ x: 0, y: 0 }, { x: 4, y: 4 }, { x: 8, y: 2 }], ink: 'user' },
  { ...base, id: 'c6', kind: 'label', anchor: { x: 50, y: 50 }, text: 'softmax' },
  { ...base, id: 'c7', kind: 'spotlight', rect: { x: 0, y: 0, width: 10, height: 10 }, confidence: 0.7 },
  { kind: 'clear', id: 'c8', turnEpoch: 3, createdAtMs: 2000 },
  { kind: 'clear', id: 'c9', turnEpoch: 3, ids: ['c1', 'c2'], createdAtMs: 2001 },
];

describe('OverlayCommandSchema', () => {
  for (const cmd of validCommands) {
    it(`accepts ${cmd.kind} (${cmd.id})`, () => {
      expect(OverlayCommandSchema.parse(cmd)).toEqual(cmd);
    });
  }

  const invalid: Array<[string, unknown]> = [
    ['unknown kind', { ...base, id: 'x', kind: 'scribble', rect: { x: 0, y: 0, width: 1, height: 1 } }],
    ['missing frameId', { turnEpoch: 1, ink: 'tutor', precision: 'precise', createdAtMs: 0, id: 'x', kind: 'pointer', at: { x: 0, y: 0 } }],
    ['free colour (D10)', { ...base, id: 'x', kind: 'pointer', at: { x: 0, y: 0 }, color: '#ff0000' }],
    ['bad ink', { ...base, id: 'x', kind: 'pointer', at: { x: 0, y: 0 }, ink: 'red' }],
    ['NaN coordinate', { ...base, id: 'x', kind: 'pointer', at: { x: Number.NaN, y: 0 } }],
    ['negative width', { ...base, id: 'x', kind: 'circle', rect: { x: 0, y: 0, width: -1, height: 5 } }],
    ['label text > 28 chars', { ...base, id: 'x', kind: 'label', anchor: { x: 0, y: 0 }, text: 'x'.repeat(29) }],
    ['empty highlight', { ...base, id: 'x', kind: 'highlight', rects: [] }],
    ['clear with geometry', { kind: 'clear', id: 'x', turnEpoch: 1, createdAtMs: 0, rect: { x: 0, y: 0, width: 1, height: 1 } }],
    ['negative epoch', { ...base, id: 'x', kind: 'pointer', at: { x: 0, y: 0 }, turnEpoch: -1 }],
  ];
  for (const [name, value] of invalid) {
    it(`rejects ${name}`, () => {
      expect(OverlayCommandSchema.safeParse(value).success).toBe(false);
    });
  }

  it('validates render messages', () => {
    expect(OverlayRenderMessageSchema.safeParse({ type: 'draw', displayOrigin: { x: -1920, y: 0 }, commands: validCommands }).success).toBe(true);
    expect(OverlayRenderMessageSchema.safeParse({ type: 'opacity', displayOrigin: { x: 0, y: 0 }, value: 0 }).success).toBe(true);
    expect(OverlayRenderMessageSchema.safeParse({ type: 'explode', displayOrigin: { x: 0, y: 0 } }).success).toBe(false);
  });
});

describe('TrajectoryEventSchema', () => {
  const ev: TrajectoryEvent = {
    schemaVersion: 1, sessionId: 's1', seq: 0, tsMs: 1, epoch: 0, kind: 'context_snapshot',
    payload: { overlayMarksVisible: 0 },
    snapshotRef: { snapshotId: 'snap_1', frameId: 'frame_1', imageSha256: SHA, mode: 'screen' },
  };
  it('accepts a valid event', () => {
    expect(TrajectoryEventSchema.parse(ev)).toEqual(ev);
  });
  it('rejects wrong version, kind, seq and sha', () => {
    expect(TrajectoryEventSchema.safeParse({ ...ev, schemaVersion: 2 }).success).toBe(false);
    expect(TrajectoryEventSchema.safeParse({ ...ev, kind: 'telemetry' }).success).toBe(false);
    expect(TrajectoryEventSchema.safeParse({ ...ev, seq: 1.5 }).success).toBe(false);
    expect(TrajectoryEventSchema.safeParse({ ...ev, snapshotRef: { ...ev.snapshotRef!, imageSha256: 'xyz' } }).success).toBe(false);
  });
});

describe('ExportManifestSchema', () => {
  const manifest = {
    schemaVersion: 1,
    app: { name: 'openclicky', version: '0.1.0' },
    sessionId: '20261127-171502-abc123',
    startedAt: '2026-11-27T17:15:02.000Z',
    endedAt: '2026-11-27T18:20:00.000+01:00',
    profile: 'mock-e2e',
    providers: { voice: 'mock', grounder: 'mock', planner: 'default' },
    counts: { turns: 2, commands: 3, captures: 1, bargeIns: 1 },
    files: [
      { path: 'transcript.md', sha256: SHA, bytes: 120, kind: 'transcript' },
      { path: 'events.jsonl', sha256: SHA, bytes: 900, kind: 'events' },
      { path: 'captures/frame_1.png', sha256: SHA, bytes: 4096, kind: 'capture' },
    ],
  };
  it('accepts a valid manifest', () => {
    expect(ExportManifestSchema.safeParse(manifest).success).toBe(true);
  });
  const bad: Array<[string, unknown]> = [
    ['manifest listing itself (D15)', { ...manifest, files: [...manifest.files, { path: 'manifest.json', sha256: SHA, bytes: 1, kind: 'events' }] }],
    ['path escaping the bundle', { ...manifest, files: [{ path: '../x.md', sha256: SHA, bytes: 1, kind: 'transcript' }], counts: { ...manifest.counts, captures: 0 } }],
    ['absolute path', { ...manifest, files: [{ path: '/etc/passwd', sha256: SHA, bytes: 1, kind: 'transcript' }], counts: { ...manifest.counts, captures: 0 } }],
    ['bad sha256', { ...manifest, files: [{ ...manifest.files[0], sha256: 'ABC' }, ...manifest.files.slice(1)] }],
    ['duplicate path', { ...manifest, files: [...manifest.files, manifest.files[0]] }],
    ['capture count mismatch', { ...manifest, counts: { ...manifest.counts, captures: 2 } }],
    ['ended before started', { ...manifest, endedAt: '2026-11-27T10:00:00.000Z' }],
    ['not a datetime', { ...manifest, startedAt: 'yesterday' }],
    ['schemaVersion 2', { ...manifest, schemaVersion: 2 }],
  ];
  for (const [name, value] of bad) {
    it(`rejects ${name}`, () => {
      expect(ExportManifestSchema.safeParse(value).success).toBe(false);
    });
  }
});

describe('OpenClickyConfigSchema', () => {
  const repo = JSON.parse(readFileSync(path.resolve(__dirname, '../../../openclicky.config.json'), 'utf8'));
  it('accepts the committed config', () => {
    expect(OpenClickyConfigSchema.safeParse(repo).success).toBe(true);
  });
  it('rejects an unknown default profile, a bad egress and a bad bbox convention', () => {
    expect(OpenClickyConfigSchema.safeParse({ ...repo, profile: 'nope' }).success).toBe(false);
    expect(OpenClickyConfigSchema.safeParse({ ...repo, profiles: { ...repo.profiles, x: { ...repo.profiles['mock-e2e'], egress: 'moon' } } }).success).toBe(false);
    expect(OpenClickyConfigSchema.safeParse({ ...repo, providers: { ...repo.providers, vllm: { ...repo.providers.vllm, bboxConvention: 'xy' } } }).success).toBe(false);
  });
});
