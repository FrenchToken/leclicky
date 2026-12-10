// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from 'vitest';
import { findExactTextRange } from '../src/dom-snapshot.js';

function stubRect(el: Element, rect: { top: number; left?: number; width?: number; height?: number }) {
  const top = rect.top;
  const left = rect.left ?? 40;
  const width = rect.width ?? 320;
  const height = rect.height ?? 24;
  const domRect = {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
  el.getBoundingClientRect = () => domRect;
  return domRect;
}

describe('findExactTextRange (viewport-first, word-boundary, zero false circles)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    // JSDOM Range.prototype.getClientRects is empty by default; patch cleanly from ancestor rect
    Range.prototype.getClientRects = function () {
      const node = this.startContainer;
      const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
      const r = el?.getBoundingClientRect();
      return (r ? [r] : []) as unknown as DOMRectList;
    };
  });

  it('prefers the occurrence currently visible in the viewport over an identical occurrence far off-screen', () => {
    const far = document.createElement('p');
    far.id = 'far-p';
    far.textContent = 'Le reranker hybride améliore le rappel.';
    stubRect(far, { top: 2800 });

    const visible = document.createElement('p');
    visible.id = 'vis-p';
    visible.textContent = 'Dans cette étape, le reranker hybride filtre les faux positifs.';
    stubRect(visible, { top: 320 });

    document.body.append(far, visible);
    const hit = findExactTextRange('reranker hybride', { roots: [document.body] });
    expect(hit).not.toBeNull();
    expect(hit?.anchorEl.id).toBe('vis-p');
    expect(hit?.inViewport).toBe(true);
    expect(hit?.confidence).toBe('exact');
  });

  it('rejects accidental mid-word substring matches for short tokens (e.g. "rap" inside "paraphe")', () => {
    const wrong = document.createElement('p');
    wrong.textContent = 'Un paraphe rapide sur le contrat.';
    stubRect(wrong, { top: 120 });
    document.body.append(wrong);

    const hit = findExactTextRange('rap', { roots: [document.body] });
    expect(hit).toBeNull();
  });

  it('refuses loose stopword overlap instead of circling an unrelated paragraph', () => {
    const unrelated = document.createElement('p');
    unrelated.textContent = 'Dans cette architecture avec le système pour les données de production.';
    stubRect(unrelated, { top: 240 });
    document.body.append(unrelated);

    const hit = findExactTextRange('dans cette architecture quantization int8 calibration', { roots: [document.body] });
    expect(hit).toBeNull();
  });

  it('matches high-confidence distinctive multi-token phrases (>= 85% distinctive tokens)', () => {
    const target = document.createElement('p');
    target.id = 'hit-p';
    target.textContent = 'La calibration quantization int8 réduit la latence de 40%.';
    stubRect(target, { top: 200 });
    document.body.append(target);

    const hit = findExactTextRange('calibration quantization int8', { roots: [document.body] });
    expect(hit).not.toBeNull();
    expect(hit?.anchorEl.id).toBe('hit-p');
  });

  it('rejects pure stopwords and fabricated 3-char tokens (e.g. "de", "le", "OpenAI zzz Realtime")', () => {
    const p = document.createElement('p');
    p.textContent = 'Le pont OpenAI Realtime de production fonctionne.';
    stubRect(p, { top: 220 });
    document.body.append(p);

    expect(findExactTextRange('de', { roots: [document.body] })).toBeNull();
    expect(findExactTextRange('le', { roots: [document.body] })).toBeNull();
    expect(findExactTextRange('a', { roots: [document.body] })).toBeNull();
    expect(findExactTextRange('OpenAI zzz Realtime', { roots: [document.body] })).toBeNull();
  });
});
