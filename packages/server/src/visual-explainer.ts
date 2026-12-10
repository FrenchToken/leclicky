// Server-side System 2 Visual Explainer generator and strict validator.
// Enforces streamed 8 KiB request bounds, fixed constrained prompt, single-JSON extraction,
// 32 KiB artifact bounds, explicit prefer matching, and per-call abort/deadline control.

import {
  VISUAL_LIMITS,
  utf8ByteLength,
  validateVisualArtifact,
  validateVisualRequest,
  type VisualArtifact,
  type VisualBrief,
  type VisualRequest,
  type VisualResponse,
} from '@leclicky/core/visual';
import type { LeClickyRuntime } from './runtime.js';

export const DEFAULT_VISUAL_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_CONCURRENT_VISUALS = 4;

export const VISUAL_EXPLAINER_SYSTEM_PROMPT = `You are a visual whiteboard explainer artist (like the YouTube channel "Little Bit Better") and interactive diagram compiler. Return ONLY one valid JSON object matching the VisualArtifact schema — no markdown prose, no comments, no extra keys. Match the language of the brief (French when the brief is in French).

Choose the best kind (or match the requested prefer kind EXACTLY when prefer != "auto"; when prefer == "auto", strongly prefer "sketch" for explanations, comparisons, tables, and conceptual stories!):
1) {"kind":"sketch","spec":{"title":string,"subtitle"?:string,"layout":"story"|"table"|"split"|"canvas","beats"?:[{"id":safeId,"title":string,"caption"?:string,"icon"?:sketchIcon,"badge"?:string,"accent"?:"ink"|"blue"|"teal"|"amber"|"coral"|"violet","highlight"?:string,"arrowLabel"?:string}],"table"?:{"headers":[col1,col2,...],"rows":[{"id":safeId,"cells":[v1,v2,...],"badge"?:"check"|"cross"|"warn"|"star","highlight"?:boolean}]},"split"?:{"leftTitle":string,"leftIcon"?:sketchIcon,"leftPoints":[string,...],"rightTitle":string,"rightIcon"?:sketchIcon,"rightPoints":[string,...],"verdict"?:string},"callout"?:string,"footer"?:string}}
   sketchIcon values: "teacher"|"student"|"brain"|"spark"|"shuffle"|"scale"|"filter"|"chart"|"layers"|"chip"|"lock"|"clock"|"target"|"check"|"cross"|"warning"|"code"|"database"|"person"|"cycle"|"book"|"flask"|"rocket"|"eye".
   Factual accuracy: NEVER invert roles or columns in a table or story (double-check each cell matches its exact row & column — e.g. in knowledge distillation, the Student trains on the Teacher's aligned predictions, the Teacher is the frozen reference, and a shuffled control trains on mismatched Teacher predictions).
   Guidance: Make it vivid, concrete, memorable, and visual! Use "story" (3..5 beats with icons, punchy captions, highlight key phrases, arrowLabels) for mechanisms/pipelines; use "table" (2..4 cols, 3..6 rows + optional beats above) for comparisons/matrices; use "split" for before/after or real-vs-control contrasts!
   Bounds: <=8 beats, 2..5 table cols, <=10 rows, <=6 split points. Unique safe IDs (^[A-Za-z][A-Za-z0-9_-]{0,39}$).
2) {"kind":"flow","spec":{"title":string,"subtitle"?:string,"layout"?:"horizontal"|"vertical"|"radial","nodes":[{"id":safeId,"label":string,"sublabel"?:string,"badge"?:string,"accent"?:"blue"|"teal"|"ember"|"violet"|"live","group"?:string}],"edges":[{"from":nodeId,"to":nodeId,"label"?:string,"animated"?:boolean,"dashed"?:boolean}],"steps"?:[{"highlightNodes":[nodeId,...],"caption":string}],"caption"?:string}}
   Bounds: 1..24 nodes, 0..48 edges, 0..12 steps. All node IDs unique & match ^[A-Za-z][A-Za-z0-9_-]{0,39}$. Every edge from/to and step highlightNodes must reference existing node IDs.
3) {"kind":"3d","spec":{"title":string,"subtitle"?:string,"caption"?:string,"camera"?:{"yaw"?:number,"pitch"?:number,"zoom"?:number,"autoRotate"?:boolean},"presets"?:[{"label":string,"yaw":number,"pitch":number,"zoom"?:number}],"objects":[{"id":safeId,"kind":"box"|"cube"|"sphere"|"plane"|"cylinder"|"vector"|"grid"|"axes","pos":[x,y,z],"size"?:[w,h,d],"to"?:[x,y,z],"color"?:paletteOrHex6,"opacity"?:0..1,"label"?:string,"wireframe"?:boolean}]}}
   Bounds: 1..32 objects, 0..8 presets. Unique safe IDs. Colors: #RRGGBB or blue/teal/ember/violet/live/slate/amber/rose/emerald/cyan/indigo/white/black/gray.
4) {"kind":"sandbox","spec":{"title":string,"description":string,"controls":[{"kind":"range","id":safeId,"label":string,"min":number,"max":number,"step":positiveNumber,"initial":onGridNumber}|{"kind":"toggle","id":safeId,"label":string,"initial":boolean}],"marks":[{"kind":"point","id":safeId,"x":scalar,"y":scalar,"label":string}|{"kind":"line","id":safeId,"x1":scalar,"y1":scalar,"x2":scalar,"y2":scalar}|{"kind":"bar","id":safeId,"x":scalar,"y":scalar,"w":scalar,"h":scalar}],"steps":[{"caption":string,"highlightIds":[id,...]}]}}
   where scalar is a finite number in [0,1] OR {"control":controlId,"scale":number,"offset":number}.
   Bounds: 0..12 controls, 1..64 marks, 0..12 steps. Unique safe IDs across controls and marks. Never include HTML, JS, CSS, or URLs.

Total JSON must stay under 32 KiB. Output ONLY the single JSON object.`;

export class RequestTooLargeError extends Error {
  readonly code = 'payload_too_large';
  constructor(maxBytes: number) {
    super(`Request body exceeds ${maxBytes} bytes`);
  }
}

export class InvalidJsonBodyError extends Error {
  readonly code = 'invalid_json';
  constructor(message = 'Invalid JSON request body') {
    super(message);
  }
}

/**
 * Reads a Web Request body as UTF-8 while strictly enforcing `maxBytes` during streaming,
 * even when `Content-Length` is missing or forged.
 */
export async function readBoundedJsonBody(req: Request, maxBytes = VISUAL_LIMITS.maxRequestBytes): Promise<unknown> {
  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new RequestTooLargeError(maxBytes);
    }
  }

  const body = req.body;
  let text: string;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new RequestTooLargeError(maxBytes);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder('utf-8', { fatal: false }).decode(merged);
  } else {
    text = await req.text();
    if (utf8ByteLength(text) > maxBytes) {
      throw new RequestTooLargeError(maxBytes);
    }
  }

  if (!text.trim()) {
    throw new InvalidJsonBodyError('Empty JSON body');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new InvalidJsonBodyError('Malformed JSON body');
  }
}

/**
 * Extracts and parses exactly one JSON object from a model's text response.
 * Accepts raw JSON or a single ```json ... ``` fenced block; rejects prose with multiple objects.
 */
export function parseSingleJsonObject(rawText: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false, error: 'Empty model response' };

  let candidate = trimmed;
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenceMatch && fenceMatch[1]) {
    candidate = fenceMatch[1].trim();
  }

  if (utf8ByteLength(candidate) > VISUAL_LIMITS.maxArtifactBytes) {
    return { ok: false, error: `Model output exceeds ${VISUAL_LIMITS.maxArtifactBytes} bytes` };
  }

  if (!candidate.startsWith('{') || !candidate.endsWith('}')) {
    return { ok: false, error: 'Model output must be a single JSON object' };
  }

  try {
    const parsed = JSON.parse(candidate);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: 'Parsed JSON is not an object' };
    }
    return { ok: true, value: parsed };
  } catch (err) {
    return { ok: false, error: `Invalid JSON from model: ${(err as Error).message}` };
  }
}


const SKETCH_ICON_SET = new Set([
  'teacher', 'student', 'brain', 'spark', 'shuffle', 'scale', 'filter', 'chart',
  'layers', 'chip', 'lock', 'clock', 'target', 'check', 'cross', 'warning',
  'code', 'database', 'person', 'cycle', 'book', 'flask', 'rocket', 'eye',
]);
const SKETCH_ACCENT_SET = new Set(['ink', 'blue', 'teal', 'amber', 'coral', 'violet']);
const SKETCH_LAYOUT_SET = new Set(['story', 'table', 'split', 'canvas']);
const SKETCH_ROW_BADGE_SET = new Set(['check', 'cross', 'warn', 'star']);
const SAFE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

function clampStr(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  if (!t) return undefined;
  return t.length <= max ? t : t.slice(0, max - 1).trimEnd() + '…';
}

function coerceSafeId(v: unknown, fallback: string): string {
  if (typeof v === 'string') {
    const cleaned = v.trim().replace(/[^A-Za-z0-9_-]/g, '_');
    if (SAFE_ID_PATTERN.test(cleaned)) return cleaned;
  }
  return fallback;
}

/**
 * Lightly normalizes harmless LLM output quirks on sketch specs (null optional fields,
 * unmapped icon aliases, slightly over-long captions) so valid ideas never 502.
 */
export function sanitizeVisualArtifactCandidate(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  if (obj.kind !== 'sketch' || typeof obj.spec !== 'object' || obj.spec === null || Array.isArray(obj.spec)) {
    return raw;
  }
  const sp = obj.spec as Record<string, unknown>;
  const out: Record<string, unknown> = {
    title: clampStr(sp.title, 140) ?? 'Tableau blanc',
    layout: typeof sp.layout === 'string' && SKETCH_LAYOUT_SET.has(sp.layout) ? sp.layout : 'story',
  };
  const subtitle = clampStr(sp.subtitle, 260);
  if (subtitle) out.subtitle = subtitle;
  const callout = clampStr(sp.callout, 320);
  if (callout) out.callout = callout;
  const footer = clampStr(sp.footer, 240);
  if (footer) out.footer = footer;

  if (Array.isArray(sp.beats) && sp.beats.length > 0) {
    const usedIds = new Set<string>();
    const beats: Record<string, unknown>[] = [];
    for (let i = 0; i < Math.min(sp.beats.length, VISUAL_LIMITS.maxSketchBeats); i++) {
      const b = sp.beats[i];
      if (typeof b !== 'object' || b === null || Array.isArray(b)) continue;
      const rec = b as Record<string, unknown>;
      let id = coerceSafeId(rec.id, `b${i + 1}`);
      while (usedIds.has(id)) id = `${id}_${i + 1}`.slice(0, 40);
      usedIds.add(id);
      const title = clampStr(rec.title, 120);
      if (!title) continue;
      const nb: Record<string, unknown> = { id, title };
      const caption = clampStr(rec.caption, 320);
      if (caption) nb.caption = caption;
      if (typeof rec.icon === 'string') {
        nb.icon = SKETCH_ICON_SET.has(rec.icon) ? rec.icon : 'spark';
      }
      const badge = clampStr(rec.badge, 48);
      if (badge) nb.badge = badge;
      if (typeof rec.accent === 'string') {
        nb.accent = SKETCH_ACCENT_SET.has(rec.accent) ? rec.accent : 'blue';
      }
      const highlight = clampStr(rec.highlight, 96);
      if (highlight) nb.highlight = highlight;
      const arrowLabel = clampStr(rec.arrowLabel, 96);
      if (arrowLabel) nb.arrowLabel = arrowLabel;
      beats.push(nb);
    }
    if (beats.length > 0) out.beats = beats;
  }

  if (typeof sp.table === 'object' && sp.table !== null && !Array.isArray(sp.table)) {
    const tbl = sp.table as Record<string, unknown>;
    if (Array.isArray(tbl.headers) && tbl.headers.length >= 2) {
      const headers = tbl.headers
        .slice(0, VISUAL_LIMITS.maxSketchCols)
        .map((h, i) => clampStr(h, 72) ?? `Col ${i + 1}`);
      const usedRows = new Set<string>();
      const rows: Record<string, unknown>[] = [];
      if (Array.isArray(tbl.rows)) {
        for (let i = 0; i < Math.min(tbl.rows.length, VISUAL_LIMITS.maxSketchRows); i++) {
          const r = tbl.rows[i];
          if (typeof r !== 'object' || r === null || Array.isArray(r)) continue;
          const rec = r as Record<string, unknown>;
          if (!Array.isArray(rec.cells)) continue;
          let id = coerceSafeId(rec.id, `r${i + 1}`);
          while (usedRows.has(id)) id = `${id}_${i + 1}`.slice(0, 40);
          usedRows.add(id);
          const rawCells = rec.cells as unknown[];
          const cells = headers.map((_, ci) => clampStr(rawCells[ci], 200) ?? '');
          const nr: Record<string, unknown> = { id, cells };
          if (typeof rec.badge === 'string' && SKETCH_ROW_BADGE_SET.has(rec.badge)) {
            nr.badge = rec.badge;
          }
          if (typeof rec.highlight === 'boolean') {
            nr.highlight = rec.highlight;
          }
          rows.push(nr);
        }
      }
      out.table = { headers, rows };
    }
  }

  if (typeof sp.split === 'object' && sp.split !== null && !Array.isArray(sp.split)) {
    const split = sp.split as Record<string, unknown>;
    const leftTitle = clampStr(split.leftTitle, 96);
    const rightTitle = clampStr(split.rightTitle, 96);
    const leftPoints = Array.isArray(split.leftPoints)
      ? split.leftPoints.slice(0, VISUAL_LIMITS.maxSketchSplitPoints).map((x) => clampStr(x, 220)).filter(Boolean)
      : [];
    const rightPoints = Array.isArray(split.rightPoints)
      ? split.rightPoints.slice(0, VISUAL_LIMITS.maxSketchSplitPoints).map((x) => clampStr(x, 220)).filter(Boolean)
      : [];
    if (leftTitle && rightTitle && leftPoints.length > 0 && rightPoints.length > 0) {
      const ns: Record<string, unknown> = { leftTitle, leftPoints, rightTitle, rightPoints };
      if (typeof split.leftIcon === 'string') {
        ns.leftIcon = SKETCH_ICON_SET.has(split.leftIcon) ? split.leftIcon : 'cross';
      }
      if (typeof split.rightIcon === 'string') {
        ns.rightIcon = SKETCH_ICON_SET.has(split.rightIcon) ? split.rightIcon : 'check';
      }
      const verdict = clampStr(split.verdict, 240);
      if (verdict) ns.verdict = verdict;
      out.split = ns;
    }
  }

  return { kind: 'sketch', spec: out };
}

export function buildVisualBriefPrompt(brief: VisualBrief): string {
  return JSON.stringify(
    {
      task: 'Generate one VisualArtifact JSON object for this brief.',
      brief: {
        title: brief.title,
        firstFact: brief.firstFact,
        goal: brief.goal,
        prefer: brief.prefer,
      },
    },
    null,
    2,
  );
}

export interface GenerateVisualOptions {
  provider: 'antigravity' | 'openai' | 'local';
  fallbackProvider?: 'antigravity' | 'openai' | 'local';
  depth?: 'fast' | 'balanced' | 'deep';
  model?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type GenerateVisualOutcome =
  | { ok: true; response: VisualResponse }
  | { ok: false; status: 502 | 504; code: 'timeout' | 'provider_error' | 'invalid_output'; detail: string };

export async function generateVisualExplainer(
  runtime: LeClickyRuntime,
  request: VisualRequest,
  opts: GenerateVisualOptions,
): Promise<GenerateVisualOutcome> {
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_VISUAL_TIMEOUT_MS;

  const deadlineController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    deadlineController.abort(new Error('Visual generation deadline exceeded'));
  }, timeoutMs);

  const combinedSignal = opts.signal
    ? AbortSignal.any([opts.signal, deadlineController.signal])
    : deadlineController.signal;

  const runOnce = async (provider: 'antigravity' | 'openai' | 'local') =>
    runtime.models.run({
      prompt: buildVisualBriefPrompt(request.brief),
      system: VISUAL_EXPLAINER_SYSTEM_PROMPT,
      provider,
      depth: opts.depth ?? 'fast',
      model: provider === opts.provider ? opts.model : undefined,
      maxOutputTokens: 2400,
      sandboxed: true,
      webSearch: false,
      signal: combinedSignal,
    });

  const parseAndValidate = (text: string) => {
    const parsed = parseSingleJsonObject(text);
    if (!parsed.ok) return { ok: false as const, error: parsed.error };
    const candidate = sanitizeVisualArtifactCandidate(parsed.value);
    const validated = validateVisualArtifact(candidate, request.brief.prefer);
    if (!validated.ok) return { ok: false as const, error: validated.error };
    return { ok: true as const, value: validated.value };
  };

  try {
    const canFallback = Boolean(
      opts.fallbackProvider &&
      opts.fallbackProvider !== opts.provider &&
      !timedOut &&
      !combinedSignal.aborted,
    );

    let runResult;
    let usedFallback = false;
    try {
      runResult = await runOnce(opts.provider);
    } catch (primaryErr) {
      if (canFallback && !timedOut && !combinedSignal.aborted) {
        usedFallback = true;
        runResult = await runOnce(opts.fallbackProvider!);
      } else {
        throw primaryErr;
      }
    }

    if (timedOut) {
      return { ok: false, status: 504, code: 'timeout', detail: 'Visual generation timed out' };
    }

    let checked = parseAndValidate(runResult.text);
    if (!checked.ok && !usedFallback && canFallback && !timedOut && !combinedSignal.aborted) {
      usedFallback = true;
      const retryResult = await runOnce(opts.fallbackProvider!);
      if (timedOut) {
        return { ok: false, status: 504, code: 'timeout', detail: 'Visual generation timed out' };
      }
      checked = parseAndValidate(retryResult.text);
    }

    if (!checked.ok) {
      return { ok: false, status: 502, code: 'invalid_output', detail: checked.error };
    }

    const response: VisualResponse = {
      version: 1,
      requestId: request.requestId,
      generation: request.generation,
      artifact: checked.value,
    };
    return { ok: true, response };
  } catch (err) {
    if (timedOut || deadlineController.signal.aborted) {
      return { ok: false, status: 504, code: 'timeout', detail: 'Visual generation timed out' };
    }
    return {
      ok: false,
      status: 502,
      code: 'provider_error',
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function isJsonContentType(req: Request): boolean {
  const ct = req.headers.get('content-type');
  if (!ct) return false;
  const mediaType = ct.split(';')[0]?.trim().toLowerCase();
  return mediaType === 'application/json';
}

export { validateVisualRequest, type VisualArtifact };
