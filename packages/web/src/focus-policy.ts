// Pure (DOM-free) decisions for focus_elements: block snapping, duplicate merging,
// renumbering, and redundant-label removal. The overlay engine feeds it plain data.

/** Selector of the "blocks" a non-interactive target snaps to (card, row, list item). */
export const FOCUS_BLOCK_SELECTOR =
  '[data-guide-card], [data-guide-block], .card, .med-row, li, tr, article, [class*="-card"], [class*="-tile"], [class*="-row"]';

/**
 * K1: class tokens that mark a real card or row. Covers the demo (`card`, `med-row`) and the
 * health app's prefixed classes (`dv3-card`, `dv3-tile`, `mz-card`, `mx-row`, `sx-row`, `fr-row`,
 * `dr-card`, `fr-next-card`), but not their parts (`dv3-card-title`, `fr-row-date`).
 */
export const FOCUS_BLOCK_CLASS_RE = /(^|\s)(card|row|[\w-]*-(card|tile|row))(\s|$)/;

/** True when a class attribute marks a card/row block. */
export function hasBlockClass(className: string | null | undefined): boolean {
  return FOCUS_BLOCK_CLASS_RE.test(className ?? '');
}

/** Selector of interactive targets that must never snap to their block. */
export const FOCUS_INTERACTIVE_SELECTOR =
  'button, a, input, select, textarea, [role="button"], [role="tab"]';

/** Max share of the viewport a block may cover to be a snap target. */
export const MAX_BLOCK_VIEWPORT_SHARE = 0.6;

export interface SnapNode {
  /** Matches FOCUS_INTERACTIVE_SELECTOR. */
  interactive: boolean;
  /** Matches FOCUS_BLOCK_SELECTOR. */
  block: boolean;
  width: number;
  height: number;
  /** K1: number of card/row blocks inside. 2+ makes a section; a single card stays a card at any size. */
  blocksInside?: number;
}

export interface SnapOptions {
  exact?: boolean;
  scope?: 'target' | 'card';
  /** Requested style is "circle" and the target is compact: keep it tight. */
  compactCircle?: boolean;
}

/**
 * Returns the index in `ancestors` (nearest first) of the block to frame instead of `target`,
 * or -1 to keep the target itself.
 */
export function chooseSnapIndex(
  target: SnapNode,
  ancestors: SnapNode[],
  viewport: { width: number; height: number },
  opts: SnapOptions = {},
): number {
  if (opts.scope !== 'card') return -1;
  if (target.block) return -1;
  const vpArea = Math.max(1, viewport.width * viewport.height);
  for (let i = 0; i < ancestors.length; i++) {
    const a = ancestors[i]!;
    // An interactive ancestor (e.g. span inside a button) is its own control: stop there,
    // unless that control is itself a card/row (K1: the health app's tiles and rows are links/buttons).
    if (!a.block) continue;
    // K1: a single card (a value's measurement card) is framed whole even when tall on a phone;
    // only a block that holds 2+ rows (a section) is too big.
    const tooBig =
      (a.blocksInside ?? 0) >= 2 &&
      (a.height > viewport.height * MAX_BLOCK_VIEWPORT_SHARE || a.width * a.height > vpArea * MAX_BLOCK_VIEWPORT_SHARE);
    // Nearest block decides: if it is too big, keep the tight target.
    return tooBig ? -1 : i;
  }
  return -1;
}

/** Lowercase, no accents, only digits and words ("78mmHg" -> ["78", "mmhg"]). */
export function normalizeTokens(raw: string): string[] {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/([0-9])([a-z])/g, '$1 $2')
    .replace(/([a-z])([0-9])/g, '$1 $2')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** True when the label only repeats text already visible in the framed block. */
export function isLabelRedundant(label: string, blockText: string): boolean {
  const labelTokens = normalizeTokens(label);
  if (labelTokens.length === 0) return true;
  const blockTokens = normalizeTokens(blockText);
  if (blockTokens.length === 0) return false;
  if (` ${blockTokens.join(' ')} `.includes(` ${labelTokens.join(' ')} `)) return true;
  const blockSet = new Set(blockTokens);
  const shared = labelTokens.filter((t) => blockSet.has(t)).length;
  return shared / labelTokens.length >= 0.6;
}

export interface PlannedFocusItem<K, C, S = unknown> {
  /** Identity of the resolved element (after snapping). */
  key: K;
  target: string;
  label?: string;
  color: C;
  style?: S;
  /** Visible text of the framed element, for label redundancy. */
  blockText: string;
}

export interface MergedFocusItem<K, C, S = unknown> {
  key: K;
  target: string;
  label?: string;
  color: C;
  style?: S;
  number?: number;
}

/**
 * Merges items that resolve to the same element (first color wins), drops redundant labels,
 * and numbers 1..n only when 2+ marks remain.
 */
export function mergeFocusItems<K, C, S = unknown>(
  items: Array<PlannedFocusItem<K, C, S>>,
): Array<MergedFocusItem<K, C, S>> {
  const out: Array<MergedFocusItem<K, C, S>> = [];
  const byKey = new Map<K, MergedFocusItem<K, C, S>>();
  for (const item of items) {
    const label =
      item.label && item.label.trim() && !isLabelRedundant(item.label, item.blockText) ? item.label.trim() : undefined;
    const existing = byKey.get(item.key);
    if (existing) {
      if (!existing.label && label) existing.label = label;
      continue;
    }
    const merged: MergedFocusItem<K, C, S> = {
      key: item.key,
      target: item.target,
      label,
      color: item.color,
      style: item.style,
    };
    byKey.set(item.key, merged);
    out.push(merged);
  }
  if (out.length >= 2) out.forEach((m, i) => (m.number = i + 1));
  return out;
}

// ---------- K1: never frame a section or a page; frame the row the person means ----------

/** A frame taller than this share of the viewport is a section, not a row. */
export const MAX_FRAME_HEIGHT_SHARE = 0.45;
/** A frame this wide (share of the content width) with a large height is a page container. */
export const MAX_FRAME_WIDTH_SHARE = 0.95;
/** « Large height » for the width rule. */
export const WIDE_FRAME_HEIGHT_SHARE = 0.25;

/** True when a box is a section or page container (too big to frame). A box that holds fewer than
 *  2 rows or cards (`blocksInside`) is one card: never too big. */
export function isTooBigToFrame(
  box: { width: number; height: number; blocksInside?: number },
  viewport: { width: number; height: number },
  contentWidth = viewport.width,
): boolean {
  if (box.blocksInside !== undefined && box.blocksInside < 2) return false;
  if (box.height > viewport.height * MAX_FRAME_HEIGHT_SHARE) return true;
  return box.width > Math.max(1, contentWidth) * MAX_FRAME_WIDTH_SHARE && box.height > viewport.height * WIDE_FRAME_HEIGHT_SHARE;
}

/** Words that never pick a row (French and English filler, tool words, ids). */
const STOP_WORDS = new Set(
  (
    'avec dans pour sur sous chez mais donc alors quoi quel quelle quels quelles comment combien pourquoi quand depuis ' +
    'est sont suis etait ete avoir etre fait faire peux peut veux voudrais pourrais montre montrer montres ouvre ouvrir entoure ' +
    'entourer cadre cadrer affiche afficher regarde regarder voir vois dis dire parle parler moi mon mes ton tes son ses notre ' +
    'votre leur cette ceci cela celui celle les des une aux ici page section liste carte ligne bloc ecran truc chose ' +
    'qu est quoi cest tout tous toute toutes encore aussi juste bien tres plus moins oui non merci bonjour stp please ' +
    'the and for with show what where this that card row section list page item block'
  ).split(' '),
);

/** The words of a target or a sentence that can pick a row: no filler, no short words (digits kept). */
export function meaningfulWords(raw: string): string[] {
  const out: string[] = [];
  for (const t of normalizeTokens(raw.replace(/([a-z])([A-Z])/g, '$1 $2'))) {
    if (STOP_WORDS.has(t)) continue;
    if (t.length < (/^\d+$/.test(t) ? 3 : 4)) continue;
    if (/^(el|ref|oc)$/.test(t)) continue;
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

export interface RowCandidate {
  text: string;
  width: number;
  height: number;
  blocksInside?: number;
}

/** A word matches a row token when equal, or when one starts the other (« poignet » ~ « poignets »), 4+ letters. */
function wordHits(words: string[], text: string): number {
  const tokens = normalizeTokens(text);
  let n = 0;
  for (const w of words) {
    if (tokens.some((t) => t === w || (w.length >= 4 && t.length >= 4 && (t.startsWith(w) || w.startsWith(t))))) n++;
  }
  return n;
}

/**
 * K1: inside a container too big to frame, the row or card to frame instead: the one that matches the most
 * words (target words first, then the person's last sentence), the smallest on ties. -1 when none matches.
 */
export function pickRowInside(
  candidates: RowCandidate[],
  wordSets: string[][],
  viewport: { width: number; height: number },
  contentWidth = viewport.width,
): number {
  for (const words of wordSets) {
    if (!words.length) continue;
    let best = -1;
    let bestHits = 0;
    let bestArea = Infinity;
    candidates.forEach((c, i) => {
      if (c.width <= 0 || c.height <= 0 || isTooBigToFrame(c, viewport, contentWidth)) return;
      const hits = wordHits(words, c.text);
      if (!hits) return;
      const area = c.width * c.height;
      if (hits > bestHits || (hits === bestHits && area < bestArea)) {
        best = i;
        bestHits = hits;
        bestArea = area;
      }
    });
    if (best >= 0) return best;
  }
  return -1;
}
