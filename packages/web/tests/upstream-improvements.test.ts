import { describe, expect, it, vi } from 'vitest';
import {
  buildGenericGuideInstructions,
  isNavigationChrome,
  resolveTargetElement,
  WebRealtimeGuide,
} from '../src/index.js';

function makeFakeElement(opts: {
  id: string;
  tag: string;
  text: string;
  rect: { top: number; left: number; width: number; height: number };
  inChrome?: boolean;
}): Element {
  const { id, tag, text, rect, inChrome = false } = opts;
  return {
    id,
    tagName: tag.toUpperCase(),
    textContent: text,
    getAttribute: () => null,
    hasAttribute: () => false,
    querySelector: () => null,
    closest: (sel: string) => {
      if (inChrome && /nav|aside|sidebar|toc|page-outline/.test(sel)) return {} as Element;
      return null;
    },
    getBoundingClientRect: () => ({
      top: rect.top,
      left: rect.left,
      width: rect.width,
      height: rect.height,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }),
  } as unknown as Element;
}

describe('upstream generic LeClicky improvements', () => {
  it('resolveTargetElement prefers main article content over smaller sidebar/TOC chrome', () => {
    vi.stubGlobal('window', {
      innerWidth: 1440,
      innerHeight: 900,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });
    vi.stubGlobal('document', { getElementById: () => null });

    const toc = makeFakeElement({
      id: 'toc-item',
      tag: 'button',
      text: 'Formule de distillation',
      rect: { top: 40, left: 10, width: 120, height: 22 },
      inChrome: true,
    });
    const body = makeFakeElement({
      id: 'body-item',
      tag: 'p',
      text: 'Formule de distillation',
      rect: { top: 120, left: 260, width: 620, height: 48 },
      inChrome: false,
    });

    const root = {
      querySelector: () => null,
      querySelectorAll: () => [toc, body],
    } as unknown as ParentNode;

    expect(isNavigationChrome(toc)).toBe(true);
    expect(isNavigationChrome(body)).toBe(false);
    expect(resolveTargetElement('Formule de distillation', root)).toBe(body);
    vi.unstubAllGlobals();
  });

  it('resolveTargetElement still finds explicit nav links when no main content matches', () => {
    vi.stubGlobal('window', {
      innerWidth: 1440,
      innerHeight: 900,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    });
    vi.stubGlobal('document', { getElementById: () => null });

    const navInbox = makeFakeElement({
      id: 'nav-inbox',
      tag: 'a',
      text: 'Inbox',
      rect: { top: 80, left: 10, width: 140, height: 32 },
      inChrome: true,
    });
    const body = makeFakeElement({
      id: 'body-other',
      tag: 'p',
      text: 'Bienvenue',
      rect: { top: 120, left: 260, width: 400, height: 30 },
      inChrome: false,
    });
    const root = {
      querySelector: () => null,
      querySelectorAll: () => [navInbox, body],
    } as unknown as ParentNode;

    expect(resolveTargetElement('Inbox', root)).toBe(navInbox);
    vi.unstubAllGlobals();
  });

  it('buildGenericGuideInstructions enforces zero-filler and anti-TOC rules', () => {
    const prompt = buildGenericGuideInstructions();
    expect(prompt).toMatch(/ZÉRO FILLER/i);
    expect(prompt).toMatch(/table des matières/i);
  });

  it('updatePageContext sends silent conversation.item.create once and deduplicates identical content', () => {
    const sent: Array<Record<string, unknown>> = [];
    const guide = new WebRealtimeGuide({
      overlay: {} as never,
      whiteboard: {} as never,
    });
    (guide as unknown as { dc: { readyState: string; send: (s: string) => void } }).dc = {
      readyState: 'open',
      send: (raw: string) => sent.push(JSON.parse(raw)),
    };

    expect(guide.updatePageContext('# Titre\nContenu exact', 'page active')).toBe(true);
    expect(guide.updatePageContext('# Titre\nContenu exact', 'page active')).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe('conversation.item.create');
    expect(sent.filter((e) => e.type === 'response.create')).toHaveLength(0);
    expect(JSON.stringify(sent[0])).toContain('Contenu exact');
  });
});
