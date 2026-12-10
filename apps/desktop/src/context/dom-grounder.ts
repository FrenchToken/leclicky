// DomGrounder (SPEC §G.1 step 4) and the pre-draw recheck rule (D4, §G.1 step 5). Pure where possible.
import type {
  ContextSnapshot,
  DomNodeBox,
  GlobalRect,
  GroundedTarget,
  GroundingRequest,
  GroundingResult,
  VisionGrounder,
} from '../shared/contracts';
import { globalRectToNormBox } from '../shared/coords';
import { abortError } from './errors';

// ── Text matching ──────────────────────────────────────────

export type MatchTier = 'exact' | 'case-insensitive' | 'contains' | 'fuzzy';
const TIER_RANK: Record<MatchTier, number> = { exact: 4, 'case-insensitive': 3, contains: 2, fuzzy: 1 };
const TIER_CONFIDENCE: Record<MatchTier, number> = { exact: 0.99, 'case-insensitive': 0.95, contains: 0.85, fuzzy: 0.7 };

/** Fuzzy similarity needed with a dom_text hint, and with only a natural-language prompt. */
export const FUZZY_MIN_WITH_HINT = 0.6;
export const FUZZY_MIN_PROMPT_ONLY = 0.75;

export interface DomMatch {
  node: DomNodeBox;
  tier: MatchTier;
  /** 0..1 inside the tier (coverage or similarity). */
  quality: number;
  confidence: number;
}

/** NFKC, unified quotes/dashes, collapsed whitespace. */
export function normalizeText(s: string): string {
  return s
    .normalize('NFKC')
    .replace(/[‘’‛′]/g, "'")
    .replace(/[“”‟″]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Case- and accent-insensitive form. */
export function foldText(s: string): string {
  return normalizeText(s).normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  const t = ` ${s} `;
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** Sørensen–Dice coefficient on character bigrams of folded strings (0..1). */
export function diceSimilarity(a: string, b: string): number {
  const fa = foldText(a), fb = foldText(b);
  if (!fa || !fb) return 0;
  if (fa === fb) return 1;
  const ba = bigrams(fa), bb = bigrams(fb);
  let inter = 0, na = 0, nb = 0;
  for (const v of ba.values()) na += v;
  for (const v of bb.values()) nb += v;
  for (const [g, v] of ba) inter += Math.min(v, bb.get(g) ?? 0);
  return (2 * inter) / (na + nb);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `needle` appears in `hay` at word boundaries (folded). */
function containsWord(hay: string, needle: string): boolean {
  if (!needle) return false;
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(needle)}($|[^\\p{L}\\p{N}])`, 'u').test(hay);
}

function classify(query: string, node: DomNodeBox, fuzzyMin: number): Omit<DomMatch, 'node' | 'confidence'> | null {
  const q = normalizeText(query);
  const t = normalizeText(node.text);
  if (!q || !t) return null;
  if (q === t) return { tier: 'exact', quality: 1 };
  const fq = foldText(q), ft = foldText(t);
  if (fq === ft) return { tier: 'case-insensitive', quality: 1 };
  // Node text inside the query ("le bouton Calculer" ⊃ "Calculer") or query inside the node text.
  if (fq.length >= 2 && containsWord(ft, fq)) return { tier: 'contains', quality: fq.length / ft.length };
  if (ft.length >= 3 && ft.length / fq.length >= 0.3 && containsWord(fq, ft)) return { tier: 'contains', quality: ft.length / fq.length };
  const sim = diceSimilarity(q, t);
  if (sim >= fuzzyMin) return { tier: 'fuzzy', quality: sim };
  return null;
}

const area = (r: GlobalRect) => Math.max(0, r.width) * Math.max(0, r.height);

/**
 * Ranks DOM nodes for a text query: tier first (exact → case-insensitive → contains → fuzzy),
 * then interactive before non-interactive, then quality, then smaller area, then document order.
 */
export function rankDomMatches(query: string, nodes: readonly DomNodeBox[], opts: { fuzzyMin?: number } = {}): DomMatch[] {
  const fuzzyMin = opts.fuzzyMin ?? FUZZY_MIN_WITH_HINT;
  const out: Array<DomMatch & { order: number }> = [];
  nodes.forEach((node, order) => {
    const c = classify(query, node, fuzzyMin);
    if (!c) return;
    const confidence = c.tier === 'fuzzy' ? Math.round(TIER_CONFIDENCE.fuzzy * c.quality * 100) / 100
      : c.tier === 'contains' ? Math.round((0.6 + 0.25 * c.quality) * 100) / 100
      : TIER_CONFIDENCE[c.tier];
    out.push({ node, ...c, confidence, order });
  });
  out.sort((a, b) =>
    TIER_RANK[b.tier] - TIER_RANK[a.tier]
    || Number(b.node.interactive) - Number(a.node.interactive)
    || b.quality - a.quality
    || area(a.node.globalRect) - area(b.node.globalRect)
    || a.order - b.order);
  return out.map(({ order: _o, ...m }) => m);
}

export function matchToTarget(m: DomMatch, label?: string): GroundedTarget {
  return {
    label: label ?? m.node.text,
    normBox: { ...m.node.normBox },
    globalRect: { ...m.node.globalRect },
    source: 'dom',
    nodeRef: m.node.nodeRef,
    confidence: m.confidence,
  };
}

export class DomGrounder implements VisionGrounder {
  readonly id = 'dom';
  readonly bboxConvention = 'xyxy-norm1000' as const;

  async ground(req: GroundingRequest, signal: AbortSignal): Promise<GroundingResult> {
    const t0 = performance.now();
    if (signal.aborted) throw abortError();
    const nodes = req.snapshot.domNodes ?? [];
    const hint = req.domText?.trim();
    const query = hint || req.prompt;
    const ranked = req.snapshot.mode === 'dom'
      ? rankDomMatches(query, nodes, { fuzzyMin: hint ? FUZZY_MIN_WITH_HINT : FUZZY_MIN_PROMPT_ONLY })
      : [];
    if (signal.aborted) throw abortError();
    const best = ranked[0];
    return {
      jobId: req.jobId,
      targets: best ? [matchToTarget(best)] : [],
      rawModelOutput: best ? JSON.stringify({ tier: best.tier, nodeRef: best.node.nodeRef, candidates: ranked.length }) : undefined,
      latencyMs: Math.round((performance.now() - t0) * 100) / 100,
      providerId: this.id,
      model: 'dom-text-matcher',
    };
  }
}

// ── Recheck rule ───────────────────────────────────────────

export type RecheckStatus = 'same' | 'translated' | 'moved' | 'gone';
export const RECHECK_MOVE_TOLERANCE_PT = 2;
/** CSS px tolerance when testing whether a move equals the scroll delta. */
export const SCROLL_MATCH_TOLERANCE_CSS = 0.5;

export interface RecheckInput {
  oldCss: GlobalRect;
  oldGlobal: GlobalRect;
  /** null when the element is gone. */
  newCss: GlobalRect | null;
  /** newCss mapped with the current (possibly recomputed) transform. */
  newGlobal: GlobalRect | null;
  /** window scroll now − window scroll at capture, in CSS px. */
  scrollDelta: { x: number; y: number };
  /** True when the CSS→GlobalPt transform changed (resize, zoom, DevTools dock). */
  transformChanged: boolean;
}

function maxEdgeDelta(a: GlobalRect, b: GlobalRect): number {
  return Math.max(
    Math.abs(a.x - b.x), Math.abs(a.y - b.y),
    Math.abs(a.x + a.width - (b.x + b.width)), Math.abs(a.y + a.height - (b.y + b.height)),
  );
}

/**
 * D4: known scroll delta → translated exactly; any other move > 2 pt → moved (planner draws coarse);
 * missing → gone; otherwise same.
 */
export function classifyRecheck(i: RecheckInput): RecheckStatus {
  if (!i.newCss || !i.newGlobal) return 'gone';
  const moved = maxEdgeDelta(i.oldGlobal, i.newGlobal);
  if (moved <= RECHECK_MOVE_TOLERANCE_PT) return 'same';
  const scrolled = i.scrollDelta.x !== 0 || i.scrollDelta.y !== 0;
  if (!i.transformChanged && scrolled) {
    const expected: GlobalRect = {
      x: i.oldCss.x - i.scrollDelta.x, y: i.oldCss.y - i.scrollDelta.y, width: i.oldCss.width, height: i.oldCss.height,
    };
    if (maxEdgeDelta(expected, i.newCss) <= SCROLL_MATCH_TOLERANCE_CSS) return 'translated';
  }
  return 'moved';
}

/** Applies a recheck result to a target (normBox re-expressed in the original snapshot frame). */
export function retarget(target: GroundedTarget, newGlobal: GlobalRect, snapshot: ContextSnapshot): GroundedTarget {
  return { ...target, globalRect: { ...newGlobal }, normBox: globalRectToNormBox(newGlobal, snapshot.frame) };
}
