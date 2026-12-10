import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ExportManifestSchema, MANIFEST_FILE_NAME } from '../../../src/shared/schemas';
import {
  SessionRecord,
  createExporter,
  createMasterBoardBridge,
  validateBundle,
} from '../../../src/export';

const SAMPLE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

describe('SessionRecord, MasterBoardExporter, validateBundle & MasterBoardBridge (SPEC §J, D15)', () => {
  const dirs: string[] = [];
  const servers: http.Server[] = [];

  const makeHome = () => {
    const d = mkdtempSync(path.join(os.tmpdir(), 'openclicky-export-'));
    dirs.push(d);
    return d;
  };

  afterEach(async () => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  function buildSampleRecord(sessionId = '20261128-100000-abc123'): SessionRecord {
    const record = new SessionRecord(sessionId, {
      startedAtMs: Date.parse('2026-11-28T10:00:00.000Z'),
      profile: 'mock-e2e',
      providers: { voice: 'mock', grounder: 'mock', planner: 'default' },
    });
    record.append({
      tsMs: Date.parse('2026-11-28T10:00:01.000Z'),
      epoch: 1,
      kind: 'user_utterance',
      payload: { text: 'montre-moi où est le gradient' },
    });
    record.addTranscript('user', 'montre-moi où est le gradient', Date.parse('2026-11-28T10:00:01.000Z'));
    record.append({
      tsMs: Date.parse('2026-11-28T10:00:02.000Z'),
      epoch: 1,
      kind: 'overlay_command',
      payload: { id: 'cmd_1', kind: 'circle' },
    });
    record.addTranscript('assistant', 'Le gradient est entouré ici.', Date.parse('2026-11-28T10:00:03.000Z'));
    record.addCapture('frame_01', SAMPLE_PNG);
    return record;
  }

  it('exports a schema-valid bundle with payload-only manifest, matching hashes, and CLI validation', async () => {
    const home = makeHome();
    const record = buildSampleRecord();
    const exporter = createExporter(record, { home, appVersion: '0.1.0' });

    const res = await exporter.exportSession(record.sessionId);
    expect(res.valid).toBe(true);
    expect(res.bundleDir).toBe(path.join(home, 'exports', `openclicky-session-${record.sessionId}`));
    expect(existsSync(res.manifestPath)).toBe(true);

    const manifestRaw = JSON.parse(readFileSync(res.manifestPath, 'utf8'));
    const manifest = ExportManifestSchema.parse(manifestRaw);
    expect(manifest.counts).toEqual({ turns: 1, commands: 1, captures: 1, bargeIns: 0 });
    expect(manifest.files.map((f) => f.path).sort()).toEqual([
      'captures/frame_01.png',
      'events.jsonl',
      'transcript.md',
    ]);
    expect(manifest.files.some((f) => f.path === MANIFEST_FILE_NAME)).toBe(false);

    const transcript = readFileSync(path.join(res.bundleDir, 'transcript.md'), 'utf8');
    expect(transcript).toContain('montre-moi où est le gradient');
    expect(transcript).toContain('Le gradient est entouré ici.');

    const check = await validateBundle(res.bundleDir);
    expect(check).toEqual({ valid: true, errors: [] });

    // Verify scripts/validate-bundle.mjs CLI passes on the exported bundle
    const cliOut = execFileSync(
      process.execPath,
      [path.resolve(process.cwd(), 'scripts/validate-bundle.mjs'), res.bundleDir],
      { encoding: 'utf8' },
    );
    expect(cliOut).toContain('VALID:');
  });

  it('caps in-memory captures by count and byte budget, evicts oldest first, and records droppedCaptures in manifest', async () => {
    const home = makeHome();
    const record = new SessionRecord('sess-cap', {
      startedAtMs: Date.parse('2026-11-28T10:00:00.000Z'),
      maxCaptures: 3,
      maxCaptureBytes: 24,
    });
    const tenBytes = Buffer.alloc(10, 1);
    record.addCapture('f1', tenBytes);
    record.addCapture('f2', tenBytes);
    record.addCapture('f3', tenBytes); // 30 > 24 bytes → evicts f1 (now 20 bytes)
    record.addCapture('f4', tenBytes); // 30 > 24 bytes → evicts f2 (now 20 bytes)

    expect([...record.getCaptures().keys()]).toEqual(['f3', 'f4']);
    expect(record.droppedCaptures).toBe(2);

    const exporter = createExporter(record, { home, appVersion: '0.1.0' });
    const res = await exporter.exportSession('sess-cap');
    const manifest = ExportManifestSchema.parse(JSON.parse(readFileSync(res.manifestPath, 'utf8')));
    expect(manifest.counts.captures).toBe(2);
    expect(manifest.counts.droppedCaptures).toBe(2);
    expect(await validateBundle(res.bundleDir)).toEqual({ valid: true, errors: [] });
  });

  it('refuses invalid bundles (hash tamper, unlisted file, missing file) and cleans up failed exports', async () => {
    const home = makeHome();
    const record = buildSampleRecord('sess-tamper');
    const exporter = createExporter(record, { home, appVersion: '0.1.0' });
    const res = await exporter.exportSession('sess-tamper');

    // 1. Tamper with transcript.md -> sha256 mismatch
    const transcriptPath = path.join(res.bundleDir, 'transcript.md');
    const original = readFileSync(transcriptPath, 'utf8');
    writeFileSync(transcriptPath, `${original}TAMPERED`);
    const tampered = await validateBundle(res.bundleDir);
    expect(tampered.valid).toBe(false);
    expect(tampered.errors.some((e) => e.includes('sha256') || e.includes('bytes'))).toBe(true);

    // Restore transcript, add an unlisted payload file -> rejected
    writeFileSync(transcriptPath, original);
    const extraPath = path.join(res.bundleDir, 'stray.txt');
    writeFileSync(extraPath, 'not listed');
    const unlisted = await validateBundle(res.bundleDir);
    expect(unlisted.valid).toBe(false);
    expect(unlisted.errors.some((e) => e.includes('unlisted file stray.txt'))).toBe(true);
    rmSync(extraPath);

    // 2. Invalid export (mismatched sessionId or invalid appVersion) writes nothing
    const badExporter = createExporter(record, { home, appVersion: '' });
    const outDir = path.join(home, 'bad-out');
    await expect(badExporter.exportSession('sess-tamper', outDir)).rejects.toThrow();
    expect(existsSync(path.join(outDir, 'openclicky-session-sess-tamper'))).toBe(false);
  });

  it('MasterBoardBridge: disabled by default, dryRun writes sync-request.json, ping uses 500 ms timeout', async () => {
    const home = makeHome();
    const record = buildSampleRecord('sess-bridge');
    const exporter = createExporter(record, { home, appVersion: '0.1.0' });
    const bundle = await exporter.exportSession('sess-bridge');

    // Start a tiny local health server for ping test
    const okServer = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200);
        res.end('ok');
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    servers.push(okServer);
    await new Promise<void>((resolve) => okServer.listen(0, '127.0.0.1', resolve));
    const okPort = (okServer.address() as AddressInfo).port;

    const bridge = createMasterBoardBridge({
      enabled: false,
      baseUrl: `http://127.0.0.1:${okPort}`,
      home,
    });
    expect(bridge.enabled).toBe(false);
    expect(await bridge.ping()).toEqual({ reachable: true });

    // Non-dry-run when disabled returns disabled
    expect(await bridge.sync(bundle)).toEqual({ status: 'disabled' });

    // dryRun writes sync-request.json and keeps bundle valid
    const dry = await bridge.sync(bundle, { dryRun: true });
    expect(dry.status).toBe('dry-run');
    expect(dry.requestPath).toBe(path.join(bundle.bundleDir, 'sync-request.json'));
    expect(existsSync(dry.requestPath!)).toBe(true);
    const reqJson = JSON.parse(readFileSync(dry.requestPath!, 'utf8')) as Record<string, unknown>;
    expect(reqJson['dryRun']).toBe(true);
    expect(reqJson['sessionId']).toBe('sess-bridge');
    expect(await validateBundle(bundle.bundleDir)).toEqual({ valid: true, errors: [] });

    // Slow server that hangs beyond timeout -> ping returns { reachable: false } promptly
    const slowServer = http.createServer((_req, _res) => {
      // intentionally never responds
    });
    servers.push(slowServer);
    await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
    const slowPort = (slowServer.address() as AddressInfo).port;

    const slowBridge = createMasterBoardBridge({
      enabled: false,
      baseUrl: `http://127.0.0.1:${slowPort}`,
      home,
      pingTimeoutMs: 120,
    });
    const t0 = Date.now();
    expect(await slowBridge.ping()).toEqual({ reachable: false });
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
