// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  captureDomSnapshot,
  extractNavigationItems,
  formatCompactSnapshot,
  resolveNavigationElement,
  resolveTargetElement,
} from '../src/dom-snapshot.js';
import { WebRealtimeGuide, formatSnapshotForPrompt } from '../src/realtime-guide.js';
import type { WebOverlayEngine } from '../src/overlay-engine.js';
import type { WebWhiteboard } from '../src/whiteboard.js';

function mockVisibleRect(el: Element, rect: Partial<DOMRect> = {}) {
  const full = {
    x: rect.x ?? 10,
    y: rect.y ?? 20,
    left: rect.x ?? 10,
    top: rect.y ?? 20,
    width: rect.width ?? 160,
    height: rect.height ?? 32,
    right: (rect.x ?? 10) + (rect.width ?? 160),
    bottom: (rect.y ?? 20) + (rect.height ?? 32),
    toJSON: () => ({}),
  };
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => full,
  });
}

describe('Global LeClicky navigation discovery & sidebar clicking', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <aside class="sidebar" aria-label="Navigation">
        <div class="nav-entry" data-nav-page="today">
          <a href="/" class="nav__item"><span class="nav__label">Aujourd’hui</span></a>
        </div>
        <div class="nav-entry" data-nav-page="workBoard">
          <a href="/work-board" class="nav__item"><span class="nav__label">Work</span></a>
          <button type="button" aria-haspopup="menu" aria-label="Actions Work">...</button>
        </div>
        <div class="nav-entry" data-nav-page="inbox">
          <a href="/inbox" class="nav__item is-current" aria-current="page">
            <span class="nav__label">Inbox</span>
            <span class="nav__badge">12</span>
          </a>
        </div>
        <div class="nav-entry" data-nav-page="agents">
          <a href="/agents" class="nav__item" title="Agents"><span class="nav__label"></span></a>
        </div>
      </aside>
      <main>
        <div class="page-outline__rail"><a href="#sec-1">Work</a></div>
        <h1>Article</h1>
        <p id="body-work">Work is discussed in this paragraph.</p>
      </main>
    `;
    for (const el of Array.from(document.querySelectorAll('*'))) {
      mockVisibleRect(el);
    }
  });

  it('extractNavigationItems discovers sidebar links, strips badges, skips TOC & menu buttons, and reads icon titles', () => {
    const items = extractNavigationItems();
    const labels = items.map((i) => i.label);
    expect(labels).toEqual(['Aujourd’hui', 'Work', 'Inbox', 'Agents']);
    expect(items.find((i) => i.label === 'Work')?.href).toBe('/work-board');
    expect(items.find((i) => i.label === 'Inbox')?.current).toBe(true);
    expect(items.find((i) => i.label === 'Agents')?.href).toBe('/agents');
  });

  it('resolveNavigationElement hits sidebar link without chrome penalty while default resolveTargetElement keeps article preference', () => {
    const navWork = resolveNavigationElement('Work');
    expect(navWork?.getAttribute('href')).toBe('/work-board');

    const navByPath = resolveNavigationElement('/work-board');
    expect(navByPath?.getAttribute('href')).toBe('/work-board');

    const navByDataPage = resolveNavigationElement('workBoard');
    expect(navByDataPage?.getAttribute('href')).toBe('/work-board');

    // Content targeting still avoids sidebar because of chromePenalty
    const contentTarget = resolveTargetElement('Work');
    expect(contentTarget?.closest('main')).not.toBeNull();

    // Explicit preferNavigation hits sidebar
    const explicitNav = resolveTargetElement('Work', document, { preferNavigation: true });
    expect(explicitNav?.getAttribute('href')).toBe('/work-board');
  });

  it('includes Navigation map in both formatSnapshotForPrompt and formatCompactSnapshot', () => {
    const snap = captureDomSnapshot({ route: '/inbox', maxHtmlChars: 200 });
    expect(snap.navigation?.length).toBe(4);
    const promptText = formatSnapshotForPrompt(snap);
    expect(promptText).toContain('Navigation de l\'application');
    expect(promptText).toContain('"Work" -> /work-board');
    expect(promptText).toContain('"Inbox" -> /inbox [ACTIF]');

    const compact = formatCompactSnapshot(snap, 1500);
    expect(compact).toContain('Navigation:');
    expect(compact).toContain('- Work -> /work-board');
  });

  it('WebRealtimeGuide navigate pulses the sidebar link, navigates, calls onAfterNavigate, and respects toolFilter', async () => {
    const pulseClick = vi.fn().mockResolvedValue(undefined);
    const overlay = { pulseClick, clear: vi.fn(), clearMarks: vi.fn(), focusMany: vi.fn(), scrollToElement: vi.fn() } as unknown as WebOverlayEngine;
    const whiteboard = { close: vi.fn() } as unknown as WebWhiteboard;
    let currentRoute = '/inbox';
    const onNavigate = vi.fn((dest: string) => {
      currentRoute = dest;
      document.querySelector('main')!.innerHTML = '<h1>Work Board</h1><p>3 tâches aujourd’hui</p>';
      for (const el of Array.from(document.querySelectorAll('main *'))) mockVisibleRect(el);
      return true;
    });
    const onAfterNavigate = vi.fn(async (route: string) => ({ hostSummary: `Loaded ${route}` }));

    const guide = new WebRealtimeGuide({
      overlay,
      whiteboard,
      getRoute: () => currentRoute,
      onNavigate,
      onAfterNavigate,
      disableLegacyWhiteboardTools: true,
      toolFilter: (t) => ['navigate', 'click_element', 'custom_tool'].includes(t.name),
      extraTools: [{ name: 'custom_tool', description: 'Host tool', parameters: { type: 'object', properties: {} } }],
    });

    const tools = (guide as unknown as { buildSessionTools: () => Array<{ name: string }> }).buildSessionTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['click_element', 'custom_tool', 'navigate']);

    const res = await (guide as unknown as { runTool: (n: string, a: Record<string, unknown>, s: number) => Promise<Record<string, unknown>> }).runTool('navigate', { tab: 'Work' }, 0);
    expect(res.ok).toBe(true);
    expect(res.route).toBe('/work-board');
    expect(res.clickedNav).toBe('Work');
    expect(res.hostSummary).toBe('Loaded /work-board');
    expect(pulseClick).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith('/work-board');
    expect(onAfterNavigate).toHaveBeenCalledTimes(1);
  });
});
