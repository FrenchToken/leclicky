import { describe, expect, it } from 'vitest';
import { extractCleanHtml, type DomSnapshot } from '@leclicky/web/dom-snapshot';
import {
  WEB_GUIDE_TOOLS,
  buildGenericGuideInstructions,
  buildGuideInstructions,
  buildWebGuideSessionUpdateEvent,
  formatSnapshotForPrompt,
} from '@leclicky/web/realtime-guide';
import { escapeHtml, sanitizeWhiteboardSvg } from '@leclicky/web/whiteboard';
import {
  chooseSnapIndex,
  isLabelRedundant,
  mergeFocusItems,
  normalizeTokens,
} from '@leclicky/web/focus-policy';

describe('web-guide whiteboard SVG sanitizer', () => {
  it('strips scripts, foreignObject, iframes, event handlers, and javascript URLs', () => {
    const malicious = `
      <svg viewBox="0 0 360 220" onload="alert(1)">
        <script>alert('xss')</script>
        <foreignObject width="100" height="100"><div>bad</div></foreignObject>
        <iframe src="https://evil.test"></iframe>
        <rect x="10" y="10" width="80" height="40" fill="#E8590C" onclick="evil()" />
        <a href="javascript:alert(2)"><text x="20" y="30" onfocus="x()">LDL</text></a>
        <path d="M10 10 L90 90" stroke="url(https://evil.test/s)" />
      </svg>
    `;
    const clean = sanitizeWhiteboardSvg(malicious);
    expect(clean).not.toMatch(/script/i);
    expect(clean).not.toMatch(/foreignobject/i);
    expect(clean).not.toMatch(/iframe/i);
    expect(clean).not.toMatch(/onload|onclick|onfocus/i);
    expect(clean).not.toMatch(/javascript:/i);
    expect(clean).not.toMatch(/evil\.test/i);
    expect(clean).toContain('<rect');
    expect(clean).toContain('fill="#E8590C"');
    expect(clean).toContain('<text');
    expect(clean).toContain('LDL');
  });

  it('preserves safe medical SVG drawings and wraps fragments in an svg root', () => {
    const frag = `<circle cx="50" cy="50" r="30" fill="#FFF1E6" stroke="#E8590C" stroke-width="3" />`;
    const clean = sanitizeWhiteboardSvg(frag);
    expect(clean).toMatch(/^<svg viewBox="0 0 360 220"/);
    expect(clean).toContain('<circle');
    expect(clean).toContain('stroke="#E8590C"');
  });

  it('escapes HTML entities safely', () => {
    expect(escapeHtml(`<img src=x onerror="1"> & 'ok'`)).toBe(
      '&lt;img src=x onerror=&quot;1&quot;&gt; &amp; &#39;ok&#39;',
    );
  });
});

describe('web-guide realtime toolset, audio config, and prompt', () => {
  it('registers all DOM reading, focus_elements, overlay drawing, whiteboard, navigation, and note tools', () => {
    const names = WEB_GUIDE_TOOLS.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'read_page',
        'focus_elements',
        'ask_claude_code',
        'web_search',
        'check_background_tasks',
        'circle',
        'arrow',
        'highlight',
        'point_at',
        'clear_marks',
        'open_whiteboard',
        'draw_whiteboard_gauge',
        'draw_whiteboard_schedule',
        'draw_whiteboard_steps',
        'draw_whiteboard_diagram',
        'close_whiteboard',
        'navigate',
        'click_element',
        'save_voice_note',
      ]),
    );
    for (const tool of WEB_GUIDE_TOOLS) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.parameters).toHaveProperty('type', 'object');
    }
  });

  it('builds noise-hardened Realtime GA session.update for both toggle and hands-free modes', () => {
    const toggleEv = buildWebGuideSessionUpdateEvent({
      instructions: 'test',
      mode: 'toggle',
      voice: 'marin',
      tools: WEB_GUIDE_TOOLS,
    });
    expect(toggleEv.type).toBe('session.update');
    const toggleSession = toggleEv['session'] as Record<string, unknown>;
    const toggleAudio = toggleSession['audio'] as Record<string, Record<string, unknown>>;
    expect(toggleAudio['input']!['noise_reduction']).toEqual({ type: 'near_field' });
    expect(toggleAudio['input']!['turn_detection']).toBeNull();
    expect(toggleAudio['output']).toEqual({ voice: 'marin' });

    const hfEv = buildWebGuideSessionUpdateEvent({
      instructions: 'test',
      mode: 'hands-free',
      voice: 'marin',
      tools: WEB_GUIDE_TOOLS,
    });
    const hfSession = hfEv['session'] as Record<string, unknown>;
    const hfAudio = hfSession['audio'] as Record<string, Record<string, unknown>>;
    expect(hfAudio['input']!['noise_reduction']).toEqual({ type: 'near_field' });
    expect(hfAudio['input']!['turn_detection']).toMatchObject({
      type: 'server_vad',
      threshold: 0.5,
      interrupt_response: true,
    });
  });

  it('injects the live DOM snapshot and cleaned HTML into the French instructions', () => {
    const snap: DomSnapshot = {
      route: '/bilans',
      title: 'Carnet Santé',
      viewport: { width: 390, height: 844, isMobile: true },
      scroll: { x: 0, y: 0 },
      elements: [
        {
          id: 'ldl-value',
          guideId: 'ldl-value',
          tag: 'span',
          label: '1,68 g/L',
          text: '1,68 g/L',
          rect: { x: 24, y: 180, width: 120, height: 42 },
          inViewport: true,
          interactive: false,
        },
      ],
      cleanHtml: '<main><span data-guide-id="ldl-value">1,68 g/L</span></main>',
      capturedAtMs: 1700000000000,
    };

    const formatted = formatSnapshotForPrompt(snap);
    expect(formatted).toContain('iPhone/Mobile');
    expect(formatted).toContain('id="ldl-value"');
    expect(formatted).toContain('1,68 g/L');

    const instructions = buildGenericGuideInstructions(snap, 'Mode démo interactif.');
    expect(instructions).toContain('LeClicky');
    expect(instructions).toContain('Page blanche');
    expect(instructions).toContain('focus_elements');
    expect(instructions).toContain('do_steps');
    expect(instructions).toContain('launch_agent');
    expect(instructions).toContain('web_search');
    expect(instructions).toContain('Mode démo interactif.');
    expect(instructions).toContain('data-guide-id="ldl-value"');
  });

  it('redacts password, hidden, and data-guide-private nodes in extractCleanHtml', () => {
    interface FakeAttr {
      name: string;
      value: string;
    }
    const makeEl = (
      tag: string,
      attrs: Record<string, string>,
      children: unknown[] = [],
      value?: string,
    ): Record<string, unknown> => {
      const attrList: FakeAttr[] = Object.entries(attrs).map(([name, v]) => ({ name, value: v }));
      return {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        attributes: attrList,
        childNodes: children,
        hidden: false,
        value: value ?? '',
        hasAttribute: (k: string) => k in attrs,
        getAttribute: (k: string) => attrs[k] ?? null,
        closest: () => null,
      };
    };
    const textNode = (text: string) => ({ nodeType: 3, textContent: text });

    const root = makeEl('main', {}, [
      makeEl('p', { 'data-guide-id': 'ldl' }, [textNode('LDL 1,68 g/L')]),
      makeEl('input', { type: 'password', name: 'pwd' }, [], 'SuperSecret123'),
      makeEl('input', { type: 'text', name: 'nir_secu' }, [], '1890175123456'),
      makeEl('div', { 'data-guide-private': 'true' }, [textNode('DO_NOT_LEAK')]),
    ]);

    const html = extractCleanHtml(root as unknown as Element);
    expect(html).toContain('LDL 1,68 g/L');
    expect(html).not.toContain('SuperSecret123');
    expect(html).not.toContain('1890175123456');
    expect(html).not.toContain('DO_NOT_LEAK');
  });
});

describe('web-guide focus policy (snap, merge, labels)', () => {
  const vp = { width: 1280, height: 800 };
  const text = { interactive: false, block: false, width: 200, height: 20 };
  const wrapper = { interactive: false, block: false, width: 300, height: 60 };
  const card = { interactive: false, block: true, width: 380, height: 180 };
  const page = { interactive: false, block: true, width: 1200, height: 2000 };

  it('snaps a non-interactive title or value to its nearest card block', () => {
    expect(chooseSnapIndex(text, [wrapper, card, page], vp, { scope: 'card' })).toBe(1);
  });

  it('never snaps interactive targets, exact targets, compact circles, or into an oversized block', () => {
    expect(chooseSnapIndex({ ...text, interactive: true }, [card], vp)).toBe(-1);
    expect(chooseSnapIndex(text, [{ ...wrapper, interactive: true }, card], vp)).toBe(-1);
    expect(chooseSnapIndex(text, [card], vp, { exact: true })).toBe(-1);
    expect(chooseSnapIndex(text, [card], vp, { compactCircle: true })).toBe(-1);
    expect(chooseSnapIndex(text, [wrapper, page], vp)).toBe(-1);
    expect(chooseSnapIndex(card, [page], vp)).toBe(-1);
  });

  it('normalizes accents, case, and digit/letter runs', () => {
    expect(normalizeTokens('Tension Artérielle 126 / 78mmHg')).toEqual(['tension', 'arterielle', '126', '78', 'mmhg']);
  });

  it('drops labels that repeat visible text and keeps labels that add information', () => {
    const block = 'Tension artérielle (moyenne 7 j) 126 / 78 mmHg Dans la cible';
    expect(isLabelRedundant('Tension artérielle', block)).toBe(true);
    expect(isLabelRedundant('126 / 78 mmHg', 'Tension artérielle 126 / 78mmHg')).toBe(true);
    expect(isLabelRedundant('à prendre ce soir', 'Atorvastatine 10 mg Soir · 20h')).toBe(false);
    expect(isLabelRedundant('   ', block)).toBe(true);
  });

  it('merges items on the same block into one unnumbered mark with the first color', () => {
    const merged = mergeFocusItems([
      { key: 'tension-card', target: 'Tension artérielle', label: 'Tension artérielle', color: 'teal', blockText: 'Tension artérielle 126 / 78 mmHg' },
      { key: 'tension-card', target: 'tension-value', label: '126 / 78 mmHg', color: 'ember', blockText: 'Tension artérielle 126 / 78 mmHg' },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ key: 'tension-card', color: 'teal' });
    expect(merged[0]!.label).toBeUndefined();
    expect(merged[0]!.number).toBeUndefined();
  });

  it('renumbers 1..n after merging duplicates across list rows', () => {
    const merged = mergeFocusItems([
      { key: 'med-a', target: 'Atorvastatine 10 mg', color: 'ember', blockText: 'Atorvastatine' },
      { key: 'med-a', target: 'med-atorvastatine-time', label: 'à prendre ce soir', color: 'teal', blockText: 'Atorvastatine' },
      { key: 'med-b', target: 'Amlodipine 5 mg', color: 'blue', blockText: 'Amlodipine' },
      { key: 'med-c', target: 'Vitamine D3', color: 'amber', blockText: 'Vitamine D3' },
    ]);
    expect(merged.map((m) => [m.key, m.number, m.label])).toEqual([
      ['med-a', 1, 'à prendre ce soir'],
      ['med-b', 2, undefined],
      ['med-c', 3, undefined],
    ]);
  });
});
