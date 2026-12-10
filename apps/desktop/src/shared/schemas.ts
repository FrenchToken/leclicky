// zod schemas for data that crosses a trust boundary: IPC overlay commands, trajectory
// events, the Master Board export manifest (SPEC §J) and the config files (SPEC §H).
// Each schema is checked against its frozen contract type at compile time (see bottom).
import { z } from 'zod';
import type { OverlayCommand, TrajectoryEvent } from './contracts';

// ── Geometry ─────────────────────────────────────────────
const finite = z.number().finite();

export const GlobalPointSchema = z.object({ x: finite, y: finite });
export const GlobalRectSchema = z.object({
  x: finite,
  y: finite,
  width: finite.nonnegative(),
  height: finite.nonnegative(),
});
export const NormBoxSchema = z.object({
  x1: finite.min(0).max(1000),
  y1: finite.min(0).max(1000),
  x2: finite.min(0).max(1000),
  y2: finite.min(0).max(1000),
});
export const BboxConventionSchema = z.enum([
  'xyxy-norm1000',
  'xywh-norm1000',
  'yxyx-norm1000',
  'xyxy-abs-px',
  'xyxy-rel01',
]);

// ── Overlay commands (D10) ───────────────────────────────
// Strict objects: unknown keys (e.g. a free `color`) are rejected, not stripped (D10: no free colour).
const nonEmpty = z.string().min(1);

const overlayBase = {
  id: nonEmpty,
  turnEpoch: z.number().int().nonnegative(),
  frameId: nonEmpty,
  ink: z.enum(['tutor', 'user', 'marker']),
  precision: z.enum(['coarse', 'precise']),
  emphasis: z.enum(['normal', 'strong']).optional(),
  label: z.string().max(28).optional(),
  delayMs: finite.nonnegative().optional(),
  createdAtMs: finite,
  confidence: finite.min(0).max(1).optional(),
};

export const OverlayCommandSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...overlayBase, kind: z.literal('circle'), rect: GlobalRectSchema }),
  z.strictObject({ ...overlayBase, kind: z.literal('highlight'), rects: z.array(GlobalRectSchema).min(1) }),
  z.strictObject({ ...overlayBase, kind: z.literal('arrow'), from: GlobalPointSchema, to: GlobalPointSchema }),
  z.strictObject({ ...overlayBase, kind: z.literal('pointer'), at: GlobalPointSchema }),
  z.strictObject({ ...overlayBase, kind: z.literal('path'), points: z.array(GlobalPointSchema).min(2) }),
  z.strictObject({ ...overlayBase, kind: z.literal('label'), anchor: GlobalPointSchema, text: z.string().min(1).max(28) }),
  z.strictObject({ ...overlayBase, kind: z.literal('spotlight'), rect: GlobalRectSchema }),
  z.strictObject({
    kind: z.literal('clear'),
    id: nonEmpty,
    turnEpoch: z.number().int().nonnegative(),
    ids: z.array(nonEmpty).optional(),
    createdAtMs: finite,
  }),
]);

export const OverlayRenderMessageSchema = z.object({
  type: z.enum(['draw', 'clear', 'dim', 'undim', 'finish-drawing', 'linger-start', 'linger-pause', 'opacity']),
  displayOrigin: GlobalPointSchema,
  commands: z.array(OverlayCommandSchema).optional(),
  ids: z.array(nonEmpty).optional(),
  value: finite.optional(),
  reducedMotion: z.boolean().optional(),
});

// ── Trajectory events (D14) ──────────────────────────────
export const TrajectoryKindSchema = z.enum([
  'session_start',
  'context_snapshot',
  'user_utterance',
  'model_output',
  'tool_call',
  'grounding_result',
  'overlay_command',
  'barge_in',
  'latency',
  'feedback',
  'provider_swap',
  'session_end',
]);

export const TrajectoryEventSchema = z.object({
  schemaVersion: z.literal(1),
  sessionId: nonEmpty,
  seq: z.number().int().nonnegative(),
  tsMs: finite,
  epoch: z.number().int().nonnegative(),
  kind: TrajectoryKindSchema,
  payload: z.record(z.string(), z.unknown()),
  snapshotRef: z
    .object({
      snapshotId: nonEmpty,
      frameId: nonEmpty,
      imageSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
      mode: z.enum(['dom', 'screen']),
    })
    .optional(),
});

// ── Export manifest (SPEC §J, D15) ───────────────────────
export const MANIFEST_FILE_NAME = 'manifest.json';

const relativeBundlePath = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith('/') && !p.includes('\\') && !p.split('/').includes('..'), {
    message: 'path must be relative to the bundle and stay inside it',
  })
  .refine((p) => p !== MANIFEST_FILE_NAME, { message: 'manifest.files lists payload files only' });

export const ExportFileEntrySchema = z.object({
  path: relativeBundlePath,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().nonnegative(),
  kind: z.enum(['transcript', 'events', 'capture']),
});

export const ExportManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    app: z.object({ name: nonEmpty, version: nonEmpty }),
    sessionId: nonEmpty,
    startedAt: z.iso.datetime({ offset: true }),
    endedAt: z.iso.datetime({ offset: true }),
    profile: nonEmpty,
    providers: z.object({ voice: nonEmpty, grounder: nonEmpty, planner: nonEmpty }),
    counts: z.object({
      turns: z.number().int().nonnegative(),
      commands: z.number().int().nonnegative(),
      captures: z.number().int().nonnegative(),
      bargeIns: z.number().int().nonnegative(),
      droppedCaptures: z.number().int().nonnegative().optional(),
    }),
    files: z.array(ExportFileEntrySchema),
  })
  .superRefine((m, ctx) => {
    const seen = new Set<string>();
    for (const f of m.files) {
      if (seen.has(f.path)) ctx.addIssue({ code: 'custom', message: `duplicate file ${f.path}`, path: ['files'] });
      seen.add(f.path);
    }
    if (Date.parse(m.endedAt) < Date.parse(m.startedAt)) {
      ctx.addIssue({ code: 'custom', message: 'endedAt is before startedAt', path: ['endedAt'] });
    }
    const captures = m.files.filter((f) => f.kind === 'capture').length;
    if (captures !== m.counts.captures) {
      ctx.addIssue({ code: 'custom', message: `counts.captures=${m.counts.captures} but ${captures} capture files`, path: ['counts', 'captures'] });
    }
  });
export type ExportManifest = z.infer<typeof ExportManifestSchema>;
export type ExportFileEntry = z.infer<typeof ExportFileEntrySchema>;

// ── Config (SPEC §H) ─────────────────────────────────────
export const EgressSchema = z.enum(['mock', 'local', 'cloud']);
export const VoiceModeSchema = z.enum(['toggle', 'hands-free']);

export const ProfileConfigSchema = z.object({
  voice: nonEmpty,
  grounder: nonEmpty,
  planner: nonEmpty,
  egress: EgressSchema,
});

/** Provider blocks are open: each provider reads its own keys. Known keys are typed. */
export const ProviderConfigSchema = z
  .object({
    api: z.enum(['openai-chat', 'anthropic-messages']).optional(),
    baseUrl: z.string().optional(),
    model: z.string().optional(),
    voice: z.string().optional(),
    bboxConvention: BboxConventionSchema.optional(),
  })
  .catchall(z.unknown());

export const OpenClickyConfigSchema = z
  .object({
    profile: nonEmpty,
    voice: z.object({ mode: VoiceModeSchema }).optional(),
    profiles: z.record(z.string(), ProfileConfigSchema),
    providers: z.record(z.string(), ProviderConfigSchema),
    logger: z.object({ enabled: z.boolean(), redact: z.boolean() }),
    masterBoard: z.object({ syncEnabled: z.boolean(), baseUrl: z.string() }),
  })
  .superRefine((c, ctx) => {
    if (!(c.profile in c.profiles)) {
      ctx.addIssue({ code: 'custom', message: `profile "${c.profile}" is not in profiles`, path: ['profile'] });
    }
  });
export type ProfileConfig = z.infer<typeof ProfileConfigSchema>;
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;
export type OpenClickyConfig = z.infer<typeof OpenClickyConfigSchema>;

// ── Compile-time checks: schemas match the frozen contracts ──
type Assignable<A, B> = [A] extends [B] ? true : false;
const assertTrue = <T extends true>(_v?: T): void => undefined;
// Every valid schema output is a contract value, and every contract value fits the schema's shape.
assertTrue<Assignable<z.infer<typeof OverlayCommandSchema>, OverlayCommand>>();
assertTrue<Assignable<OverlayCommand, z.input<typeof OverlayCommandSchema>>>();
assertTrue<Assignable<z.infer<typeof TrajectoryEventSchema>, TrajectoryEvent>>();
assertTrue<Assignable<TrajectoryEvent, z.input<typeof TrajectoryEventSchema>>>();
