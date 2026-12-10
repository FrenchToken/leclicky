// MasterBoardExporter and validateBundle (SPEC §J, D15, SEAMS.md).
// Writes openclicky-session-<sessionId>/ via temp dir + atomic rename, zod-validated before commit.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { ExportResult, MasterBoardExporter } from '../shared/contracts';
import { sha256 } from '../shared/ids';
import {
  ExportManifestSchema,
  MANIFEST_FILE_NAME,
  TrajectoryEventSchema,
  type ExportFileEntry,
} from '../shared/schemas';
import { redactDeep, redactText } from './redact';
import type { SessionRecord, TranscriptEntry } from './session-record';

export interface ExporterOptions {
  home: string;
  appVersion: string;
  redact?: boolean;
}

export interface BundleValidationResult {
  valid: boolean;
  errors: string[];
}

function sanitizeFileStem(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9._-]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`Invalid capture frameId: "${id}"`);
  }
  return cleaned;
}

function renderTranscriptMarkdown(
  sessionId: string,
  startedAtIso: string,
  entries: readonly TranscriptEntry[],
  redact: boolean,
): string {
  const lines: string[] = [
    `# OpenClicky Session ${sessionId}`,
    '',
    `- Started: ${startedAtIso}`,
    `- Turns: ${entries.length}`,
    '',
  ];

  if (entries.length === 0) {
    lines.push('_No transcript recorded._', '');
  } else {
    for (const entry of entries) {
      const ts = new Date(entry.tsMs).toISOString();
      const speaker = entry.role === 'user' ? 'User' : 'Assistant';
      const body = redact ? redactText(entry.text) : entry.text;
      lines.push(`**[${ts}] ${speaker}:** ${body}`, '');
    }
  }
  return lines.join('\n');
}

function walkRelativeFiles(rootDir: string, rel = ''): string[] {
  const out: string[] = [];
  const current = rel ? path.join(rootDir, rel) : rootDir;
  for (const name of readdirSync(current)) {
    const relPath = rel ? `${rel}/${name}` : name;
    const fullPath = path.join(current, name);
    if (statSync(fullPath).isDirectory()) {
      out.push(...walkRelativeFiles(rootDir, relPath));
    } else {
      out.push(relPath);
    }
  }
  return out;
}

export async function validateBundle(dir: string): Promise<BundleValidationResult> {
  const errors: string[] = [];
  const bundleDir = path.resolve(dir);

  if (!existsSync(bundleDir) || !statSync(bundleDir).isDirectory()) {
    return { valid: false, errors: [`bundle directory not found: ${bundleDir}`] };
  }

  const manifestPath = path.join(bundleDir, MANIFEST_FILE_NAME);
  if (!existsSync(manifestPath)) {
    return { valid: false, errors: [`${MANIFEST_FILE_NAME} not found in ${bundleDir}`] };
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return {
      valid: false,
      errors: [`${MANIFEST_FILE_NAME} is not valid JSON: ${(err as Error).message}`],
    };
  }

  const parsed = ExportManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    errors.push(`manifest schema: ${parsed.error.message}`);
  }

  const files = parsed.success ? parsed.data.files : [];
  for (const entry of files) {
    const abs = path.resolve(bundleDir, entry.path);
    const relativeCheck = path.relative(bundleDir, abs);
    if (relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
      errors.push(`${entry.path}: resolves outside bundle directory`);
      continue;
    }
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      errors.push(`missing ${entry.path}`);
      continue;
    }
    const buf = readFileSync(abs);
    if (buf.length !== entry.bytes) {
      errors.push(`${entry.path}: ${buf.length} bytes, manifest says ${entry.bytes}`);
    }
    const actualHash = sha256(buf);
    if (actualHash !== entry.sha256) {
      errors.push(`${entry.path}: sha256 mismatch`);
    }

    if (entry.kind === 'events') {
      const text = buf.toString('utf8');
      const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
      for (let idx = 0; idx < lines.length; idx++) {
        try {
          const ev = JSON.parse(lines[idx]!);
          const evParsed = TrajectoryEventSchema.safeParse(ev);
          if (!evParsed.success) {
            errors.push(`${entry.path} line ${idx + 1}: ${evParsed.error.message}`);
          }
        } catch (err) {
          errors.push(`${entry.path} line ${idx + 1}: invalid JSON (${(err as Error).message})`);
        }
      }
    }
  }

  const listed = new Set(files.map((f) => f.path));
  for (const relPath of walkRelativeFiles(bundleDir)) {
    if (relPath !== MANIFEST_FILE_NAME && relPath !== 'sync-request.json' && !listed.has(relPath)) {
      errors.push(`unlisted file ${relPath}`);
    }
  }

  return { valid: errors.length === 0, errors };
}

export function createExporter(record: SessionRecord, opts: ExporterOptions): MasterBoardExporter {
  const redact = opts.redact ?? false;

  return {
    async exportSession(sessionId: string, outDir?: string): Promise<ExportResult> {
      if (!sessionId || sessionId !== record.sessionId) {
        throw new Error(
          `exportSession: sessionId "${sessionId}" does not match record "${record.sessionId}"`,
        );
      }
      if (/[/\\]|\.\./.test(sessionId)) {
        throw new Error(`exportSession: unsafe sessionId "${sessionId}"`);
      }

      const parentDir = path.resolve(outDir ?? path.join(opts.home, 'exports'));
      mkdirSync(parentDir, { recursive: true });

      const finalDir = path.join(parentDir, `openclicky-session-${sessionId}`);
      const tmpDir = mkdtempSync(path.join(parentDir, '.openclicky-export-tmp-'));

      try {
        const startedAtIso = new Date(record.startedAtMs).toISOString();
        const endedAtIso = new Date(Math.max(record.startedAtMs, record.endedAtMs)).toISOString();

        const files: ExportFileEntry[] = [];

        const writePayload = (relPath: string, data: Buffer | string, kind: ExportFileEntry['kind']) => {
          const abs = path.join(tmpDir, relPath);
          mkdirSync(path.dirname(abs), { recursive: true });
          const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
          writeFileSync(abs, buf);
          files.push({
            path: relPath,
            sha256: sha256(buf),
            bytes: buf.length,
            kind,
          });
        };

        // 1. transcript.md
        const transcriptMd = renderTranscriptMarkdown(
          record.sessionId,
          startedAtIso,
          record.getTranscript(),
          redact,
        );
        writePayload('transcript.md', transcriptMd, 'transcript');

        // 2. events.jsonl
        const eventLines: string[] = [];
        for (const ev of record.getEvents()) {
          const outEv = redact ? { ...ev, payload: redactDeep(ev.payload) } : ev;
          const validated = TrajectoryEventSchema.safeParse(outEv);
          if (!validated.success) {
            throw new Error(`Invalid trajectory event seq=${ev.seq}: ${validated.error.message}`);
          }
          eventLines.push(JSON.stringify(validated.data));
        }
        const eventsText = eventLines.length > 0 ? `${eventLines.join('\n')}\n` : '';
        writePayload('events.jsonl', eventsText, 'events');

        // 3. captures/<frameId>.png
        for (const [frameId, png] of record.getCaptures()) {
          const stem = sanitizeFileStem(frameId);
          writePayload(`captures/${stem}.png`, png, 'capture');
        }

        // 4. Build & zod-validate manifest (payload files only — never manifest.json itself)
        const manifestCandidate = {
          schemaVersion: 1 as const,
          app: { name: 'OpenClicky', version: opts.appVersion },
          sessionId: record.sessionId,
          startedAt: startedAtIso,
          endedAt: endedAtIso,
          profile: record.profile,
          providers: record.providers,
          counts: record.counts(),
          files,
        };

        const parsedManifest = ExportManifestSchema.safeParse(manifestCandidate);
        if (!parsedManifest.success) {
          throw new Error(`Invalid export manifest: ${parsedManifest.error.message}`);
        }

        const manifestPathTmp = path.join(tmpDir, MANIFEST_FILE_NAME);
        writeFileSync(manifestPathTmp, `${JSON.stringify(parsedManifest.data, null, 2)}\n`, 'utf8');

        // 5. Re-verify bundle integrity before atomic rename
        const check = await validateBundle(tmpDir);
        if (!check.valid) {
          throw new Error(`Export bundle failed self-validation: ${check.errors.join('; ')}`);
        }

        if (existsSync(finalDir)) {
          rmSync(finalDir, { recursive: true, force: true });
        }
        renameSync(tmpDir, finalDir);

        return {
          bundleDir: finalDir,
          manifestPath: path.join(finalDir, MANIFEST_FILE_NAME),
          sessionId: record.sessionId,
          fileCount: parsedManifest.data.files.length,
          valid: true,
        };
      } catch (err) {
        rmSync(tmpDir, { recursive: true, force: true });
        throw err;
      }
    },
  };
}
