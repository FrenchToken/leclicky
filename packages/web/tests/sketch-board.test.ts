import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { renderSketchBoardSvg, mountSketchBoard } from '../src/sketch-board.js';
import { WebWhiteboard } from '../src/whiteboard.js';
import { WEB_GUIDE_TOOLS } from '../src/realtime-guide.js';

describe('Little-Bit-Better SketchBoard Engine (sketch-board.ts)', () => {
  it('renders hand-drawn story, table, and split SVG with doodle icons, arrows, highlighter swipes, and XSS escaping', () => {
    const svg = renderSketchBoardSvg(
      {
        title: 'Distill-gate <script>alert(1)</script>',
        subtitle: 'Pipeline complet',
        layout: 'canvas',
        beats: [
          {
            id: 'teacher',
            title: 'Professeur',
            caption: 'Produit des logits doux',
            icon: 'teacher',
            badge: 'T',
            accent: 'blue',
            highlight: 'Soft targets',
            arrowLabel: 'KL loss',
          },
          {
            id: 'student',
            title: 'Élève compact',
            caption: 'Apprend en ~40 lignes',
            icon: 'student',
            badge: 'S',
            accent: 'teal',
            highlight: '40 lignes',
          },
        ],
        table: {
          headers: ['Test', 'Logits', 'Verdict'],
          rows: [
            { id: 'r1', cells: ['Normal', 'Alignés', 'Gain réel'], badge: 'check', highlight: true },
            { id: 'r2', cells: ['Contrôle mélangé', 'Shuffled', 'Chute attendue'], badge: 'cross' },
          ],
        },
        split: {
          leftTitle: 'Sans contrôle',
          leftIcon: 'warning',
          leftPoints: ['Risque d’illusion', 'Pas de borne'],
          rightTitle: 'Avec contrôle mélangé',
          rightIcon: 'shuffle',
          rightPoints: ['Prouve le transfert', 'Signal mesurable'],
          verdict: 'Si le contrôle mélangé performe autant, la distillation n’apporte rien.',
        },
        callout: 'Retenir : toujours comparer au contrôle mélangé.',
      },
      { theme: 'light' },
    );

    expect(svg).toContain('class="oc-sketch-svg"');
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('&lt;script&gt;');
    expect(svg).toContain('data-sketch-beat="teacher"');
    expect(svg).toContain('data-sketch-beat="student"');
    expect(svg).toContain('data-sketch-row="r1"');
    expect(svg).toContain('data-sketch-split="left"');
    expect(svg).toContain('data-sketch-callout="true"');
    expect(svg).toContain('KL loss');
  });

  it('supports live drawing while talking (drawSketchBoard + addBeat + addRow + setCallout) via WebWhiteboard', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevEl = globalThis.HTMLElement;
    const prevSvg = (globalThis as unknown as { SVGElement?: unknown }).SVGElement;
    (globalThis as unknown as { document: Document }).document = dom.window.document;
    (globalThis as unknown as { window: Window }).window = dom.window as unknown as Window;
    (globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.window.HTMLElement;
    (globalThis as unknown as { SVGElement: typeof SVGElement }).SVGElement = dom.window.SVGElement;
    dom.window.HTMLElement.prototype.scrollIntoView = () => {};

    try {
      const wb = new WebWhiteboard();
      const id = wb.drawSketchBoard(
        {
          title: 'Distill-gate en direct',
          layout: 'table',
          beats: [{ id: 'b1', title: 'Teacher', icon: 'teacher', caption: 'Génère les logits' }],
          table: {
            headers: ['Mode', 'Effet'],
            rows: [{ id: 'r1', cells: ['Normal', 'Apprend'], badge: 'check', highlight: true }],
          },
        },
        { startProgressive: false },
      );

      expect(wb.isOpen()).toBe(true);
      const snap0 = wb.getSnapshot(id);
      expect(snap0?.manifest.kind).toBe('sketch');
      if (snap0?.manifest.kind === 'sketch') {
        expect(snap0.manifest.beats).toHaveLength(1);
        expect(snap0.manifest.rowCount).toBe(1);
      }

      // Live addBeat + addRow + setCallout while talking
      const rBeat = await wb.apply(
        {
          kind: 'sketch',
          command: {
            op: 'addBeat',
            beat: { id: 'b2', title: 'Contrôle mélangé', icon: 'shuffle', highlight: 'Sanity check' },
          },
        },
        id,
      );
      expect(rBeat.ok).toBe(true);

      const rRow = await wb.apply(
        {
          kind: 'sketch',
          command: { op: 'addRow', cells: ['Mélangé', 'Doit chuter'], badge: 'cross' },
        },
        id,
      );
      expect(rRow.ok).toBe(true);

      const rCallout = await wb.apply(
        { kind: 'sketch', command: { op: 'setCallout', text: 'Signal vérifié !' } },
        id,
      );
      expect(rCallout.ok).toBe(true);

      const snap1 = wb.getSnapshot(id);
      if (snap1?.manifest.kind === 'sketch') {
        expect(snap1.manifest.beats).toHaveLength(2);
        expect(snap1.manifest.rowCount).toBe(2);
      }
      expect(dom.window.document.querySelector('[data-sketch-beat="b2"]')).not.toBeNull();
      expect(dom.window.document.querySelector('[data-sketch-callout="true"]')?.textContent).toContain('Signal vérifié');

      // Verify draw_whiteboard_sketch is registered in WEB_GUIDE_TOOLS
      expect(WEB_GUIDE_TOOLS.some((t) => t.name === 'draw_whiteboard_sketch')).toBe(true);

      // Verify mountSketchBoard dark theme renders cleanly
      const host = dom.window.document.createElement('div');
      dom.window.document.documentElement.dataset.theme = 'dark';
      const ctrl = mountSketchBoard(host, {
        title: 'Dark Chalkboard',
        layout: 'story',
        beats: [{ id: 'd1', title: 'Idée', icon: 'spark' }],
      });
      expect(host.innerHTML).toContain('#181B22');
      ctrl.destroy();
      wb.destroy();
    } finally {
      (globalThis as unknown as { document: Document }).document = prevDoc;
      (globalThis as unknown as { window: Window }).window = prevWin;
      (globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = prevEl;
      (globalThis as unknown as { SVGElement?: unknown }).SVGElement = prevSvg;
    }
  });
});
