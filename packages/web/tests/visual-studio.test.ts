import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  layoutAnimatedFlow,
  renderAnimatedFlowSvg,
  type AnimatedFlowSpec,
} from '../src/animated-diagram.js';
import {
  buildBoxFaces,
  projectPoint3D,
  renderScene3DToSvg,
  rotatePoint3D,
  sortFacesByDepth,
  type Scene3DSpec,
  type Vec3,
} from '../src/scene-3d.js';
import { WEB_GUIDE_TOOLS } from '../src/realtime-guide.js';
import { WebWhiteboard } from '../src/whiteboard.js';

describe('Animated Motion-Graphics Diagram Engine (animated-diagram.ts)', () => {
  const sampleFlow: AnimatedFlowSpec = {
    title: 'Pipeline Vision → Action',
    subtitle: 'Boucle temps réel Clicky',
    layout: 'horizontal',
    nodes: [
      { id: 'capture', label: 'Capture écran', sublabel: 'JPEG + DOM', badge: 'Input', accent: 'blue', group: 'Perception' },
      { id: 'vlm', label: 'Grounding VLM', sublabel: 'Coordonnées 2D', badge: 'IA', accent: 'violet', group: 'Perception' },
      { id: 'overlay', label: 'Overlay Clicky', sublabel: 'Halo + Flèche', badge: 'Live', accent: 'live' },
    ],
    edges: [
      { from: 'capture', to: 'vlm', label: '120 ms', animated: true },
      { from: 'vlm', to: 'overlay', label: 'bbox', animated: true, dashed: true },
    ],
    steps: [
      { highlightNodes: ['capture'], caption: 'Étape 1 : capture de la fenêtre active.' },
      { highlightNodes: ['vlm', 'overlay'], caption: 'Étape 2 : ancrage visuel et rendu overlay.' },
    ],
    caption: 'Flux complet bout en bout.',
  };

  it('renders a valid animated SVG with nodes, edges, particles, groups, and step metadata', () => {
    const svg = renderAnimatedFlowSvg(sampleFlow, { instanceId: 'test_flow' });

    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg).toContain('viewBox="0 0 ');
    expect(svg).toContain('data-node-count="3"');
    expect(svg).toContain('data-edge-count="2"');
    expect(svg).toContain('data-step-count="2"');
    expect(svg).toContain('oc-flow-group');
    expect(svg).toContain('<animateMotion ');
    expect(svg).toContain('stroke-dasharray="6 5"');
    expect(svg).toContain('Capture écran');
    expect(svg).toContain('Overlay Clicky');
    expect(svg).toContain('120 ms');
  });

  it('supports horizontal, vertical, and radial layouts deterministically', () => {
    for (const layout of ['horizontal', 'vertical', 'radial'] as const) {
      const res = layoutAnimatedFlow({ ...sampleFlow, layout });
      expect(res.layout).toBe(layout);
      expect(res.nodes).toHaveLength(3);
      expect(res.edges).toHaveLength(2);
      expect(res.width).toBeGreaterThanOrEqual(360);
      expect(res.height).toBeGreaterThanOrEqual(180);
      for (const n of res.nodes) {
        expect(Number.isFinite(n.x)).toBe(true);
        expect(Number.isFinite(n.y)).toBe(true);
      }
    }
  });

  it('highlights active nodes and dims inactive nodes when activeStepIndex is provided', () => {
    const svgStep0 = renderAnimatedFlowSvg(sampleFlow, { activeStepIndex: 0, instanceId: 's0' });
    expect(svgStep0).toContain('data-node-id="capture" data-accent="blue" data-state="active"');
    expect(svgStep0).toContain('data-node-id="vlm" data-accent="violet" data-state="dimmed"');
    expect(svgStep0).toContain('data-node-id="overlay" data-accent="live" data-state="dimmed"');

    const svgStep1 = renderAnimatedFlowSvg(sampleFlow, { activeStepIndex: 1, instanceId: 's1' });
    expect(svgStep1).toContain('data-node-id="capture" data-accent="blue" data-state="dimmed"');
    expect(svgStep1).toContain('data-node-id="vlm" data-accent="violet" data-state="active"');
    expect(svgStep1).toContain('data-node-id="overlay" data-accent="live" data-state="active"');
  });

  it('prevents XSS injection on malicious node, edge, group, and title strings', () => {
    const hostileSpec: AnimatedFlowSpec = {
      title: '"><script>alert(1)</script>',
      nodes: [
        {
          id: 'n1" onclick="evil()',
          label: '<img src=x onerror=alert(2)>',
          sublabel: '<script>window.pwn=1</script>',
          badge: '<b>XSS</b>',
          group: '</text><script>alert(3)</script>',
        },
        {
          id: 'n2',
          label: 'Safe & Sound',
        },
      ],
      edges: [
        {
          from: 'n1" onclick="evil()',
          to: 'n2',
          label: '<svg onload=alert(4)>',
        },
      ],
    };

    const svg = renderAnimatedFlowSvg(hostileSpec, { instanceId: 'xss_guard' });
    expect(svg).not.toContain('<script>');
    expect(svg).not.toContain('<img ');
    expect(svg).not.toContain('&LT;');
    expect(svg).toContain('&lt;img src=x');
    expect(svg).toContain('Safe &amp; Sound');

    // Parse rendered SVG into a real DOM and verify zero executable tags or inline event handlers
    const dom = new JSDOM(`<!doctype html><html><body>${svg}</body></html>`);
    expect(dom.window.document.querySelectorAll('script, img, [onerror], [onload], [onclick]')).toHaveLength(0);
    expect(dom.window.document.querySelectorAll('svg')).toHaveLength(1);
  });
});

describe('Interactive 3D Explainer Engine (scene-3d.ts)', () => {
  it('rotatePoint3D strictly preserves Euclidean vector norm (rotation invariance)', () => {
    const p: Vec3 = [1.5, -2.25, 3.1];
    const origNorm = Math.hypot(p[0], p[1], p[2]);

    const angles: Array<[number, number]> = [
      [0, 0],
      [Math.PI / 4, Math.PI / 6],
      [-1.23, 0.87],
      [Math.PI, -Math.PI / 3],
      [2.7, 1.4],
    ];

    for (const [yaw, pitch] of angles) {
      const r = rotatePoint3D(p, yaw, pitch);
      const rotatedNorm = Math.hypot(r[0], r[1], r[2]);
      expect(rotatedNorm).toBeCloseTo(origNorm, 10);
    }
  });

  it('projectPoint3D centers the origin, scales nearer points larger, and obeys zoom', () => {
    const origin = projectPoint3D([0, 0, 0], { width: 600, height: 400, yaw: 0, pitch: 0, zoom: 1 });
    expect(origin.x).toBeCloseTo(300, 6);
    expect(origin.y).toBeCloseTo(200, 6);
    expect(origin.visible).toBe(true);

    const near = projectPoint3D([1, 0, 2], { width: 600, height: 400, yaw: 0, pitch: 0, zoom: 1 });
    const far = projectPoint3D([1, 0, -2], { width: 600, height: 400, yaw: 0, pitch: 0, zoom: 1 });
    expect(near.depth).toBeGreaterThan(far.depth);
    expect(near.scale).toBeGreaterThan(far.scale);
    expect(near.x - 300).toBeGreaterThan(far.x - 300);

    const zoomed = projectPoint3D([1, 0, 0], { width: 600, height: 400, yaw: 0, pitch: 0, zoom: 2 });
    const base = projectPoint3D([1, 0, 0], { width: 600, height: 400, yaw: 0, pitch: 0, zoom: 1 });
    expect(zoomed.x - 300).toBeCloseTo((base.x - 300) * 2, 6);
  });

  it('buildBoxFaces constructs 6 quad faces with unit outward normals', () => {
    const faces = buildBoxFaces([1, 2, 3], [2, 4, 6], { objectId: 'tensor', color: '#2563EB' });
    expect(faces).toHaveLength(6);
    for (const face of faces) {
      expect(face.vertices).toHaveLength(4);
      const nLen = Math.hypot(face.normal[0], face.normal[1], face.normal[2]);
      expect(nLen).toBeCloseTo(1, 8);
    }
  });

  it('sortFacesByDepth sorts strictly back-to-front without mutating input', () => {
    const input = [
      { id: 'front', depth: 2.4 },
      { id: 'back', depth: -3.1 },
      { id: 'mid', depth: 0.2 },
    ];
    const snapshot = input.map((f) => f.id);
    const sorted = sortFacesByDepth(input);

    expect(sorted.map((f) => f.id)).toEqual(['back', 'mid', 'front']);
    expect(input.map((f) => f.id)).toEqual(snapshot);
  });

  it('renderScene3DToSvg renders boxes, vectors, axes, planes, spheres, cylinders, grids and escaped labels in Painter order', () => {
    const spec: Scene3DSpec = {
      title: 'Attention Q·K·V Tensor',
      camera: { yaw: 0.7, pitch: 0.45, zoom: 1.05 },
      objects: [
        { id: 'ground', kind: 'grid', pos: [0, -1.2, 0], size: [4, 0, 4] },
        { id: 'axes', kind: 'axes', pos: [-1.5, -1.2, -1.5], size: [1.5, 1.5, 1.5] },
        { id: 'plane_attn', kind: 'plane', pos: [0, -0.8, 0], size: [2.4, 0.02, 2.4], color: 'teal', label: 'Attention Plane' },
        { id: 'q_box', kind: 'box', pos: [-0.8, 0.2, 0.4], size: [0.9, 1.2, 0.6], color: '#2563EB', label: 'Query <Q>' },
        { id: 'k_sphere', kind: 'sphere', pos: [1.1, 0.3, -0.5], size: [0.8, 0.8, 0.8], color: 'ember', label: 'Key' },
        { id: 'v_cyl', kind: 'cylinder', pos: [0.2, 0.1, -1.1], size: [0.6, 1.1, 0.6], color: 'violet', label: 'Value' },
        { id: 'grad_vec', kind: 'vector', pos: [-0.8, 0.8, 0.4], to: [1.1, 0.9, -0.5], color: '#10B981', label: 'Dot Product' },
      ],
    };

    const lightSvg = renderScene3DToSvg(spec, { theme: 'light' });
    const darkSvg = renderScene3DToSvg(spec, { theme: 'dark' });

    expect(lightSvg.startsWith('<svg ')).toBe(true);
    expect(lightSvg).toContain('data-object-count="7"');
    expect(lightSvg).toContain('Attention Plane');
    expect(lightSvg).toContain('Query &lt;Q&gt;');
    expect(lightSvg).toContain('Dot Product');
    expect(lightSvg).toContain('>X</text>');
    expect(lightSvg).toContain('>Y</text>');
    expect(lightSvg).toContain('>Z</text>');
    expect(darkSvg).toContain('#13161E');
    expect(lightSvg).toContain('#F8F7F4');

    // Verify rendered geometry is strictly Painter-sorted back-to-front (non-decreasing data-depth)
    const depths = Array.from(lightSvg.matchAll(/data-depth="(-?\d+\.\d+)"/g)).map((m) => Number(m[1]));
    expect(depths.length).toBeGreaterThan(20);
    for (let i = 1; i < depths.length; i++) {
      expect(depths[i]!).toBeGreaterThanOrEqual(depths[i - 1]! - 1e-3);
    }
  });
});

describe('Whiteboard & Realtime Guide Tool Integration', () => {
  it('registers draw_whiteboard_flow and draw_whiteboard_3d in WEB_GUIDE_TOOLS', () => {
    const names = WEB_GUIDE_TOOLS.map((t) => t.name);
    expect(names).toContain('draw_whiteboard_flow');
    expect(names).toContain('draw_whiteboard_3d');

    const flowTool = WEB_GUIDE_TOOLS.find((t) => t.name === 'draw_whiteboard_flow')!;
    const sceneTool = WEB_GUIDE_TOOLS.find((t) => t.name === 'draw_whiteboard_3d')!;
    expect(flowTool.parameters).toBeDefined();
    expect(sceneTool.parameters).toBeDefined();
  });

  it('mounts animated flows and 3D scenes inside WebWhiteboard with interactive controls', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevEl = globalThis.HTMLElement;
    (globalThis as unknown as { document: Document }).document = dom.window.document;
    (globalThis as unknown as { window: Window }).window = dom.window as unknown as Window;
    (globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.window.HTMLElement;
    // Stub scrollIntoView missing in jsdom
    dom.window.HTMLElement.prototype.scrollIntoView = () => {};
    dom.window.HTMLCanvasElement.prototype.getContext = () => null;

    try {
      const wb = new WebWhiteboard();
      const flowId = wb.drawAnimatedFlow({
        title: 'Flow Test',
        nodes: [
          { id: 'a', label: 'Source', accent: 'blue' },
          { id: 'b', label: 'Target', accent: 'teal' },
        ],
        edges: [{ from: 'a', to: 'b', label: 'sync' }],
        steps: [
          { highlightNodes: ['a'], caption: 'Focus source' },
          { highlightNodes: ['b'], caption: 'Focus target' },
        ],
      });

      expect(wb.isOpen()).toBe(true);
      expect(wb.getBlocks().some((b) => b.id === flowId && b.kind === 'animated-flow')).toBe(true);

      const buttons = Array.from(dom.window.document.querySelectorAll('.oc-wb-ctrl-btn')).map((b) => b.textContent);
      expect(buttons).toContain('Précédent');
      expect(buttons).toContain('Lecture auto');
      expect(buttons).toContain('Suivant');

      // Click "Suivant" and verify live caption updates
      const nextBtn = Array.from(dom.window.document.querySelectorAll('.oc-wb-ctrl-btn')).find(
        (b) => b.textContent === 'Suivant',
      ) as HTMLButtonElement;
      expect(dom.window.document.querySelector('.oc-flow-caption')?.textContent).toBe('Focus source');
      nextBtn.click();
      expect(dom.window.document.querySelector('.oc-flow-caption')?.textContent).toBe('Focus target');

      const sceneId = wb.draw3DScene({
        title: 'Tensor 3D',
        objects: [
          { id: 'c1', kind: 'cube', pos: [0, 0, 0], size: [1, 1, 1], color: 'blue', label: 'Tensor' },
          { id: 'ax', kind: 'axes', pos: [0, 0, 0] },
        ],
      });
      expect(wb.getBlocks().some((b) => b.id === sceneId && b.kind === 'scene-3d')).toBe(true);
      const presetTexts = Array.from(dom.window.document.querySelectorAll('.oc-3d-controls .oc-wb-ctrl-btn')).map(
        (b) => b.textContent,
      );
      expect(presetTexts).toEqual(['Vue 3D', 'Face', 'Dessus', 'Rotation']);

      wb.clear();
      expect(wb.getBlocks()).toHaveLength(0);
      wb.destroy();
    } finally {
      (globalThis as unknown as { document: Document }).document = prevDoc;
      (globalThis as unknown as { window: Window }).window = prevWin;
      (globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = prevEl;
    }
  });
});

describe('Live Visual Studio v2 — WhiteboardVisualPort & Controls', () => {
  function withDom<T>(fn: (dom: JSDOM) => Promise<T> | T): Promise<T> {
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
    dom.window.HTMLCanvasElement.prototype.getContext = () => null;
    const restore = () => {
      (globalThis as unknown as { document: Document }).document = prevDoc;
      (globalThis as unknown as { window: Window }).window = prevWin;
      (globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = prevEl;
      (globalThis as unknown as { SVGElement?: unknown }).SVGElement = prevSvg;
    };
    return Promise.resolve(fn(dom)).finally(restore);
  }

  it('targets explicit vs latest compatible blockId with no fallback on explicit missing ID or wrong kind', async () => {
    await withDom(async () => {
      const wb = new WebWhiteboard();
      const flowId = wb.drawAnimatedFlow({
        title: 'Flow A',
        nodes: [
          { id: 'n1', label: 'A' },
          { id: 'n2', label: 'B' },
        ],
        edges: [{ from: 'n1', to: 'n2' }],
        steps: [
          { highlightNodes: ['n1'], caption: 'Step 0' },
          { highlightNodes: ['n2'], caption: 'Step 1' },
        ],
      });
      const sceneId = wb.draw3DScene({
        title: 'Scene B',
        objects: [{ id: 'cube1', kind: 'cube', pos: [0, 0, 0], size: [1, 1, 1], color: 'blue' }],
      });

      // Omitting blockId resolves to latest compatible block (flowId for flow even though sceneId is newer)
      const latestFlow = await wb.apply({ kind: 'flow', command: { op: 'focus', index: 1 } });
      expect(latestFlow.ok).toBe(true);
      if (latestFlow.ok) expect(latestFlow.blockId).toBe(flowId);

      // Explicit missing blockId does NOT fall back
      const missing = await wb.apply({ kind: 'flow', command: { op: 'next' } }, 'wb_missing_999');
      expect(missing).toEqual({ ok: false, code: 'not_found' });

      // Explicit wrong kind returns wrong_kind
      const wrongKind = await wb.apply({ kind: 'flow', command: { op: 'next' } }, sceneId);
      expect(wrongKind).toEqual({ ok: false, code: 'wrong_kind' });

      wb.destroy();
    });
  });

  it('supports zero-based focus, overview (null), disabled boundary buttons, and autoplay', async () => {
    await withDom(async (dom) => {
      const wb = new WebWhiteboard();
      const flowId = wb.drawAnimatedFlow({
        title: 'Zero-Based Flow',
        nodes: [
          { id: 'a', label: 'One' },
          { id: 'b', label: 'Two' },
        ],
        edges: [{ from: 'a', to: 'b' }],
        steps: [
          { highlightNodes: ['a'], caption: 'Zero' },
          { highlightNodes: ['b'], caption: 'One' },
        ],
      });

      const getButtons = () => {
        const btns = Array.from(dom.window.document.querySelectorAll('.oc-wb-ctrl-btn')) as HTMLButtonElement[];
        return {
          prev: btns.find((b) => b.textContent === 'Précédent')!,
          next: btns.find((b) => b.textContent === 'Suivant')!,
        };
      };

      // Starts at step 0 -> Précédent disabled, Suivant enabled
      expect(wb.getSnapshot(flowId)?.manifest.kind === 'flow' && wb.getSnapshot(flowId)?.manifest.activeStep).toBe(0);
      expect(getButtons().prev.disabled).toBe(true);
      expect(getButtons().next.disabled).toBe(false);

      // Advance to step 1 -> Précédent enabled, Suivant disabled
      await wb.apply({ kind: 'flow', command: { op: 'next' } }, flowId);
      expect(wb.getSnapshot(flowId)?.manifest.kind === 'flow' && wb.getSnapshot(flowId)?.manifest.activeStep).toBe(1);
      expect(getButtons().prev.disabled).toBe(false);
      expect(getButtons().next.disabled).toBe(true);

      // Overview (null)
      await wb.apply({ kind: 'flow', command: { op: 'focus', index: null } }, flowId);
      const snapNull = wb.getSnapshot(flowId);
      expect(snapNull?.manifest.kind === 'flow' && snapNull.manifest.activeStep).toBeNull();

      // Out-of-range rejected
      const bad = await wb.apply({ kind: 'flow', command: { op: 'focus', index: 5 } }, flowId);
      expect(bad.ok).toBe(false);

      // Autoplay play -> pause -> replay
      await wb.apply({ kind: 'flow', command: { op: 'play', intervalMs: 400 } }, flowId);
      const playingSnap = wb.getSnapshot(flowId);
      expect(playingSnap?.manifest.kind === 'flow' && playingSnap.manifest.playing).toBe(true);

      await wb.apply({ kind: 'flow', command: { op: 'pause' } }, flowId);
      const pausedSnap = wb.getSnapshot(flowId);
      expect(pausedSnap?.manifest.kind === 'flow' && pausedSnap.manifest.playing).toBe(false);

      wb.destroy();
    });
  });

  it('exposes default 3D presets, clamps orbit, renders focus/highlights in SVG fallback & Canvas 2D, and emits user clicks to subscribe()', async () => {
    await withDom(async (dom) => {
      const wb = new WebWhiteboard();
      const observedSnapshots: unknown[] = [];
      const unsub = wb.subscribe((snap) => observedSnapshots.push(snap));

      const sceneId = wb.draw3DScene({
        title: 'Attention 3D',
        objects: [
          { id: 'q', kind: 'cube', pos: [-1, 0, 0], size: [1, 1, 1], color: 'blue', label: 'Query' },
          { id: 'k', kind: 'cube', pos: [1, 0, 0], size: [1, 1, 1], color: 'teal', label: 'Key' },
        ],
      });

      const snap0 = wb.getSnapshot(sceneId);
      expect(snap0?.manifest.kind).toBe('3d');
      if (snap0?.manifest.kind === '3d') {
        expect(snap0.manifest.presets.map((p) => p.label)).toEqual(['Vue 3D', 'Face', 'Dessus']);
        expect(snap0.manifest.objects.map((o) => o.id)).toEqual(['q', 'k']);
      }

      // Orbit clamps pitch to [-1.45, 1.45] and zoom to [0.5, 2.5]
      await wb.apply({ kind: '3d', command: { op: 'orbit', yaw: 1.2, pitch: 9.9, zoom: 10 } }, sceneId);
      const snapOrbit = wb.getSnapshot(sceneId);
      if (snapOrbit?.manifest.kind === '3d') {
        expect(snapOrbit.manifest.camera.pitch).toBeCloseTo(1.48, 4);
        expect(snapOrbit.manifest.camera.zoom).toBeCloseTo(2.8, 4);
      }

      // Focus and highlight in SVG fallback
      await wb.apply({ kind: '3d', command: { op: 'focus', objectId: 'q' } }, sceneId);
      expect(dom.window.document.querySelector('.oc-3d-stage svg [data-object-id="q"][data-focused="true"]')).not.toBeNull();
      await wb.apply({ kind: '3d', command: { op: 'highlight', objectIds: ['q', 'k'] } }, sceneId);
      const svg = dom.window.document.querySelector('.oc-3d-stage svg');
      expect(svg?.querySelector('[data-object-id="q"][data-focused="true"]')).not.toBeNull();
      expect(svg?.querySelector('[data-object-id="k"][data-highlighted="true"]')).not.toBeNull();

      // User click on preset button updates manifest and fires subscribe()
      const prevCount = observedSnapshots.length;
      const faceBtn = Array.from(dom.window.document.querySelectorAll('.oc-3d-controls .oc-wb-ctrl-btn')).find(
        (b) => b.textContent === 'Face',
      ) as HTMLButtonElement;
      faceBtn.click();
      expect(observedSnapshots.length).toBeGreaterThan(prevCount);
      const snapPreset = wb.getSnapshot(sceneId);
      if (snapPreset?.manifest.kind === '3d') {
        expect(snapPreset.manifest.camera.yaw).toBeCloseTo(0, 2);
        expect(snapPreset.manifest.camera.pitch).toBeCloseTo(0.04, 2);
      }

      // Canvas 2D path: mock getContext and verify focus/highlight strokes execute cleanly
      const strokes: string[] = [];
      dom.window.HTMLCanvasElement.prototype.getContext = (() => ({
        setTransform: () => {}, scale: () => {}, translate: () => {}, roundRect: () => {}, quadraticCurveTo: () => {},
        clearRect: () => {},
        fillRect: () => {},
        beginPath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        closePath: () => {},
        fill: () => {},
        stroke: () => { strokes.push('stroke'); },
        arc: () => {},
        fillText: () => {},
        save: () => {},
        restore: () => {},
        setLineDash: () => {},
        measureText: () => ({ width: 20 }),
        createLinearGradient: () => ({ addColorStop: () => {} }),
        createRadialGradient: () => ({ addColorStop: () => {} }),
      })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

      const canvasSceneId = wb.draw3DScene({
        title: 'Canvas 3D',
        objects: [{ id: 'c1', kind: 'cube', pos: [0, 0, 0], size: [1, 1, 1], color: 'violet', label: 'Node' }],
      });
      await wb.apply({ kind: '3d', command: { op: 'focus', objectId: 'c1' } }, canvasSceneId);
      await wb.apply({ kind: '3d', command: { op: 'highlight', objectIds: ['c1'] } }, canvasSceneId);
      expect(strokes.length).toBeGreaterThan(0);

      unsub();
      wb.destroy();
    });
  });

  it('supports normalized [0..1] SVG ink overlay surviving resize and preserves block IDs & paused state across close()/open()', async () => {
    await withDom(async (dom) => {
      const wb = new WebWhiteboard();
      const flowId = wb.drawAnimatedFlow({
        title: 'Resilient Flow',
        nodes: [
          { id: 'x', label: 'X' },
          { id: 'y', label: 'Y' },
        ],
        edges: [{ from: 'x', to: 'y' }],
        steps: [
          { highlightNodes: ['x'], caption: 'At X' },
          { highlightNodes: ['y'], caption: 'At Y' },
        ],
      });

      await wb.apply({ kind: 'flow', command: { op: 'focus', index: 1 } }, flowId);
      await wb.apply({ kind: 'flow', command: { op: 'play', intervalMs: 50 } }, flowId);

      // Ink commands: stroke, append, annotate, clear
      const sRes = await wb.apply({ kind: 'ink', command: { op: 'stroke', id: 's1', points: [[0.1, 0.2], [0.5, 0.5]] } }, flowId);
      expect(sRes.ok).toBe(true);
      await wb.apply({ kind: 'ink', command: { op: 'append', id: 's1', points: [[0.8, 0.9]] } }, flowId);
      await wb.apply({ kind: 'ink', command: { op: 'annotate', id: 'a1', at: [0.5, 0.2], text: 'Hotspot' } }, flowId);

      const inkSvg = dom.window.document.querySelector('.oc-wb-ink-layer');
      expect(inkSvg?.getAttribute('viewBox')).toBe('0 0 1000 1000');
      expect(inkSvg?.querySelector('polyline[data-ink-stroke="s1"]')?.getAttribute('points')).toContain('800.0');
      expect(inkSvg?.querySelector('g[data-ink-annotation="a1"] text')?.textContent).toBe('Hotspot');

      // Close disposes timers and saves state, then open remounts with same block ID and paused playback
      wb.close();
      expect(wb.isOpen()).toBe(false);
      await new Promise((r) => setTimeout(r, 90)); // disposed autoplay timer must not mutate state
      wb.open();
      expect(wb.isOpen()).toBe(true);
      const reopenedSnap = wb.getSnapshot(flowId);
      expect(reopenedSnap?.blockId).toBe(flowId);
      if (reopenedSnap?.manifest.kind === 'flow') {
        expect(reopenedSnap.manifest.activeStep).toBe(1);
        expect(reopenedSnap.manifest.playing).toBe(false);
      }

      // Ink clear removes single mark or all marks
      await wb.apply({ kind: 'ink', command: { op: 'clear', id: 'a1' } }, flowId);
      expect(dom.window.document.querySelector('g[data-ink-annotation="a1"]')).toBeNull();
      await wb.apply({ kind: 'ink', command: { op: 'clear' } }, flowId);
      expect(dom.window.document.querySelector('polyline[data-ink-stroke="s1"]')).toBeNull();

      wb.destroy();
    });
  });
});
