import { describe, expect, it } from 'vitest';
import type { ContextSnapshot, DomNodeBox, GroundedTarget } from '../../../src/shared/contracts';
import {
  classifyRecheck,
  diceSimilarity,
  DomGrounder,
  foldText,
  rankDomMatches,
  retarget,
} from '../../../src/context/dom-grounder';

let k = 0;
function node(text: string, interactive: boolean, rect = { x: 10 * ++k, y: 10, width: 80, height: 30 }, role = interactive ? 'button' : 'text'): DomNodeBox {
  return {
    nodeRef: `n${k}`, role, tag: interactive ? 'button' : 'p', text,
    cssRect: rect, globalRect: { ...rect }, normBox: { x1: rect.x, y1: rect.y, x2: rect.x + rect.width, y2: rect.y + rect.height }, interactive,
  };
}

function snapshot(nodes: DomNodeBox[], mode: 'dom' | 'screen' = 'dom'): ContextSnapshot {
  return {
    snapshotId: 's1', frameId: 'f1', capturedAtMs: 0, mode, overlayMarksVisible: 0,
    frame: { frameId: 'f1', displayId: '1', captureRectGlobalPt: { x: 0, y: 0, width: 1000, height: 1000 }, imageSizePx: { width: 1000, height: 1000 }, scaleFactor: 1 },
    domNodes: nodes,
  };
}

describe('text folding', () => {
  it('folds case, accents, quotes and whitespace', () => {
    expect(foldText('  Leçon   D’ÉTÉ ')).toBe("lecon d'ete");
    expect(diceSimilarity('Calculer', 'calculer')).toBe(1);
    expect(diceSimilarity('Calculer', 'Calculez')).toBeGreaterThan(0.7);
    expect(diceSimilarity('Calculer', 'Annuler')).toBeLessThan(0.5);
  });
});

describe('rankDomMatches', () => {
  it('ranks exact over case-insensitive over contains over fuzzy', () => {
    const fuzzy = node('Calculez', true);
    const contains = node('Cliquez sur Calculer pour voir', false);
    const ci = node('CALCULER', true);
    const exact = node('Calculer', true);
    const r = rankDomMatches('Calculer', [fuzzy, contains, ci, exact]);
    expect(r.map((m) => m.tier)).toEqual(['exact', 'case-insensitive', 'contains', 'fuzzy']);
    expect(r[0]!.node).toBe(exact);
    expect(r[0]!.confidence).toBeGreaterThan(r[3]!.confidence);
  });

  it('prefers an interactive element within the same tier', () => {
    const text = node('Calculer', false);
    const button = node('Calculer', true);
    expect(rankDomMatches('Calculer', [text, button])[0]!.node).toBe(button);
  });

  it('matches a node whose text is inside the hint ("le bouton Calculer")', () => {
    const button = node('Calculer', true);
    const other = node('Annuler', true);
    const r = rankDomMatches('le bouton Calculer', [other, button]);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ node: button, tier: 'contains' });
  });

  it('finds the formula block by a substring of its text, word-bounded', () => {
    const formula = node('softmax(z)_i = exp(z_i) / Σ_j exp(z_j)', false, { x: 0, y: 0, width: 400, height: 40 }, 'text');
    const para = node('On applique une normalisation exponentielle.', false);
    expect(rankDomMatches('softmax', [para, formula])[0]!.node).toBe(formula);
    expect(rankDomMatches('softmax(z)_i = exp(z_i) / Σ_j exp(z_j)', [para, formula])[0]!.tier).toBe('exact');
    expect(rankDomMatches('max', [formula])).toHaveLength(0); // not a word of the text
  });

  it('breaks ties by smaller area, then document order', () => {
    const big = node('OK', true, { x: 0, y: 0, width: 300, height: 100 });
    const small = node('OK', true, { x: 0, y: 200, width: 40, height: 20 });
    expect(rankDomMatches('OK', [big, small])[0]!.node).toBe(small);
  });

  it('returns nothing below the fuzzy threshold', () => {
    expect(rankDomMatches('Paramètres', [node('Calculer', true), node('Annuler', true)])).toEqual([]);
  });
});

describe('DomGrounder', () => {
  it('grounds dom_text to the best node with source dom and nodeRef', async () => {
    const b = node('Calculer', true, { x: 100, y: 200, width: 80, height: 40 });
    const g = new DomGrounder();
    const res = await g.ground({ jobId: 'j', epoch: 1, task: 'locate', prompt: 'le bouton', domText: 'Calculer', snapshot: snapshot([node('Leçon', false), b]) }, new AbortController().signal);
    expect(res.providerId).toBe('dom');
    expect(res.targets).toEqual([{ label: 'Calculer', normBox: b.normBox, globalRect: b.globalRect, source: 'dom', nodeRef: b.nodeRef, confidence: 0.99 }]);
  });

  it('returns no target on a screen snapshot or without a match, and honours abort', async () => {
    const g = new DomGrounder();
    const nodes = [node('Calculer', true)];
    expect((await g.ground({ jobId: 'j', epoch: 1, task: 'locate', prompt: 'x', domText: 'Calculer', snapshot: snapshot(nodes, 'screen') }, new AbortController().signal)).targets).toEqual([]);
    expect((await g.ground({ jobId: 'j', epoch: 1, task: 'locate', prompt: 'x', domText: 'Zzz', snapshot: snapshot(nodes) }, new AbortController().signal)).targets).toEqual([]);
    const ac = new AbortController();
    ac.abort();
    await expect(g.ground({ jobId: 'j', epoch: 1, task: 'locate', prompt: 'x', snapshot: snapshot(nodes) }, ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('classifyRecheck (D4 pre-draw recheck)', () => {
  const oldCss = { x: 200, y: 300, width: 80, height: 40 };
  // zoom 1.25, origin (100, 137)
  const toGlobal = (r: typeof oldCss) => ({ x: 100 + r.x * 1.25, y: 137 + r.y * 1.25, width: r.width * 1.25, height: r.height * 1.25 });
  const oldGlobal = toGlobal(oldCss);

  it('same when nothing moved (or ≤ 2 pt)', () => {
    expect(classifyRecheck({ oldCss, oldGlobal, newCss: oldCss, newGlobal: oldGlobal, scrollDelta: { x: 0, y: 0 }, transformChanged: false })).toBe('same');
    const nudged = { ...oldCss, x: oldCss.x + 1.5 }; // 1.875 pt
    expect(classifyRecheck({ oldCss, oldGlobal, newCss: nudged, newGlobal: toGlobal(nudged), scrollDelta: { x: 0, y: 0 }, transformChanged: false })).toBe('same');
  });

  it('translated when the move equals the window scroll delta', () => {
    const newCss = { ...oldCss, y: oldCss.y - 120 };
    expect(classifyRecheck({ oldCss, oldGlobal, newCss, newGlobal: toGlobal(newCss), scrollDelta: { x: 0, y: 120 }, transformChanged: false })).toBe('translated');
  });

  it('moved when the element moved without a matching scroll, or the transform changed', () => {
    const newCss = { ...oldCss, x: oldCss.x + 40 };
    expect(classifyRecheck({ oldCss, oldGlobal, newCss, newGlobal: toGlobal(newCss), scrollDelta: { x: 0, y: 0 }, transformChanged: false })).toBe('moved');
    const scrolledAndShifted = { ...oldCss, y: oldCss.y - 120, x: oldCss.x + 10 };
    expect(classifyRecheck({ oldCss, oldGlobal, newCss: scrolledAndShifted, newGlobal: toGlobal(scrolledAndShifted), scrollDelta: { x: 0, y: 120 }, transformChanged: false })).toBe('moved');
    const scrolled = { ...oldCss, y: oldCss.y - 120 };
    expect(classifyRecheck({ oldCss, oldGlobal, newCss: scrolled, newGlobal: toGlobal(scrolled), scrollDelta: { x: 0, y: 120 }, transformChanged: true })).toBe('moved');
  });

  it('gone when the element is missing', () => {
    expect(classifyRecheck({ oldCss, oldGlobal, newCss: null, newGlobal: null, scrollDelta: { x: 0, y: 0 }, transformChanged: false })).toBe('gone');
  });

  it('retarget moves the global rect and re-expresses the normBox in the snapshot frame', () => {
    const t: GroundedTarget = { label: 'Calculer', normBox: { x1: 0, y1: 0, x2: 1, y2: 1 }, globalRect: oldGlobal, source: 'dom', nodeRef: 'n1' };
    const r = retarget(t, { x: 100, y: 200, width: 100, height: 50 }, snapshot([]));
    expect(r.globalRect).toEqual({ x: 100, y: 200, width: 100, height: 50 });
    expect(r.normBox).toEqual({ x1: 100, y1: 200, x2: 200, y2: 250 });
    expect(r.nodeRef).toBe('n1');
  });
});
