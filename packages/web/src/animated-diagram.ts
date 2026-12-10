// Motion-graphics animated node/edge/flow SVG diagram renderer for the Whiteboard ("Page blanche").
// Zero dependencies, dark & light mode adaptive via CSS custom properties, XSS-safe, and 100% Node-testable.

import type {
  AnimatedFlowAccent,
  AnimatedFlowEdge,
  AnimatedFlowLayout,
  AnimatedFlowNode,
  AnimatedFlowSpec,
  AnimatedFlowStep,
  VisualManifest,
} from '@leclicky/core/visual';

export type {
  AnimatedFlowAccent,
  AnimatedFlowEdge,
  AnimatedFlowLayout,
  AnimatedFlowNode,
  AnimatedFlowSpec,
  AnimatedFlowStep,
};

export interface LayoutNode {
  node: AnimatedFlowNode;
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
  layer: number;
  accent: AnimatedFlowAccent;
}

export interface LayoutEdge {
  edge: AnimatedFlowEdge;
  index: number;
  path: string;
  midX: number;
  midY: number;
  accent: AnimatedFlowAccent;
  animated: boolean;
  dashed: boolean;
}

export interface LayoutGroup {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AnimatedFlowLayoutResult {
  width: number;
  height: number;
  layout: AnimatedFlowLayout;
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  groups: LayoutGroup[];
}

export interface AnimatedFlowRenderOptions {
  /** Zero-based step index into spec.steps for active/dimmed focus state. */
  activeStepIndex?: number | null;
  /** Optional deterministic prefix for SVG marker/filter IDs (helpful for tests & multiple instances). */
  instanceId?: string;
}

export interface AnimatedFlowController {
  setStep(index: number | null): void;
  next(): void;
  prev(): void;
  play(intervalMs?: number): void;
  pause(): void;
  replay(): void;
  getActiveStep(): number | null;
  isPlaying(): boolean;
  getManifest(): Extract<VisualManifest, { kind: 'flow' }>;
  onChange(listener: () => void): () => void;
  destroy(): void;
}

interface AccentPalette {
  stroke: string;
  softFill: string;
  badgeBg: string;
  badgeText: string;
  particle: string;
  glow: string;
}

const ACCENT_PALETTES: Record<AnimatedFlowAccent, AccentPalette> = {
  blue: {
    stroke: '#2563EB',
    softFill: 'rgba(37, 99, 235, 0.08)',
    badgeBg: 'rgba(37, 99, 235, 0.14)',
    badgeText: '#1D4ED8',
    particle: '#3B82F6',
    glow: 'rgba(59, 130, 246, 0.45)',
  },
  teal: {
    stroke: '#0D9488',
    softFill: 'rgba(13, 148, 136, 0.08)',
    badgeBg: 'rgba(13, 148, 136, 0.15)',
    badgeText: '#0F766E',
    particle: '#14B8A6',
    glow: 'rgba(20, 184, 166, 0.45)',
  },
  ember: {
    stroke: '#E8590C',
    softFill: 'rgba(232, 89, 12, 0.08)',
    badgeBg: 'rgba(232, 89, 12, 0.15)',
    badgeText: '#C2410C',
    particle: '#F97316',
    glow: 'rgba(249, 115, 22, 0.48)',
  },
  violet: {
    stroke: '#7C3AED',
    softFill: 'rgba(124, 58, 237, 0.08)',
    badgeBg: 'rgba(124, 58, 237, 0.15)',
    badgeText: '#6D28D9',
    particle: '#8B5CF6',
    glow: 'rgba(139, 92, 246, 0.46)',
  },
  live: {
    stroke: '#059669',
    softFill: 'rgba(5, 150, 105, 0.09)',
    badgeBg: 'rgba(16, 185, 129, 0.16)',
    badgeText: '#047857',
    particle: '#10B981',
    glow: 'rgba(16, 185, 129, 0.52)',
  },
};

const VALID_ACCENTS: ReadonlySet<string> = new Set<AnimatedFlowAccent>([
  'blue',
  'teal',
  'ember',
  'violet',
  'live',
]);

let instanceSeq = 0;

export function escapeFlowXml(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeIdFragment(raw: string): string {
  const clean = String(raw ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
  return clean || 'flow';
}

function normalizeAccent(accent?: string): AnimatedFlowAccent {
  return accent && VALID_ACCENTS.has(accent) ? (accent as AnimatedFlowAccent) : 'blue';
}

function normalizeLayout(layout?: string): AnimatedFlowLayout {
  if (layout === 'vertical' || layout === 'radial' || layout === 'horizontal') return layout;
  return 'horizontal';
}

function truncateLabel(text: string, maxChars: number): string {
  const clean = String(text ?? '').trim().replace(/\s+/g, ' ');
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function estimateNodeSize(node: AnimatedFlowNode): { width: number; height: number } {
  const labelLen = Math.min(30, String(node.label ?? '').trim().length);
  const subLen = Math.min(34, String(node.sublabel ?? '').trim().length);
  const badgeLen = Math.min(18, String(node.badge ?? '').trim().length);
  const textWidth = Math.max(labelLen * 7.8, subLen * 6.4, badgeLen * 7.0);
  const width = Math.max(148, Math.min(242, Math.round(textWidth + 40)));
  let height = 56;
  if (node.sublabel) height += 17;
  if (node.badge) height += 20;
  return { width, height };
}

/**
 * Assign topological layers to nodes using longest-path DAG relaxation with cycle protection.
 */
function assignLayers(nodes: AnimatedFlowNode[], edges: AnimatedFlowEdge[]): Map<string, number> {
  const idSet = new Set(nodes.map((n) => n.id));
  const outgoing = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const n of nodes) {
    outgoing.set(n.id, []);
    inDegree.set(n.id, 0);
  }

  for (const e of edges) {
    if (!idSet.has(e.from) || !idSet.has(e.to) || e.from === e.to) continue;
    outgoing.get(e.from)!.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  const layer = new Map<string, number>();
  const queue: string[] = [];

  for (const n of nodes) {
    if ((inDegree.get(n.id) ?? 0) === 0) {
      queue.push(n.id);
      layer.set(n.id, 0);
    }
  }

  // Handle pure cycles gracefully by seeding the first node at layer 0
  if (queue.length === 0 && nodes.length > 0) {
    queue.push(nodes[0]!.id);
    layer.set(nodes[0]!.id, 0);
  }

  const visited = new Set<string>();
  const maxLayer = Math.max(1, nodes.length - 1);

  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited.add(cur);
    const curLayer = layer.get(cur) ?? 0;
    for (const nxt of outgoing.get(cur) ?? []) {
      const nextLayer = Math.min(maxLayer, curLayer + 1);
      if ((layer.get(nxt) ?? -1) < nextLayer) {
        layer.set(nxt, nextLayer);
      }
      const nextDeg = (inDegree.get(nxt) ?? 1) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg <= 0 && !visited.has(nxt)) {
        queue.push(nxt);
      }
    }
  }

  // Any remaining unvisited nodes (disconnected cycles) get placed sequentially
  for (let i = 0; i < nodes.length; i++) {
    const id = nodes[i]!.id;
    if (!layer.has(id)) {
      layer.set(id, Math.min(maxLayer, i));
    }
  }

  return layer;
}

function cubicBezierPoint(
  p0x: number,
  p0y: number,
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  p3x: number,
  p3y: number,
  t: number,
): { x: number; y: number } {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return {
    x: mt2 * mt * p0x + 3 * mt2 * t * p1x + 3 * mt * t2 * p2x + t2 * t * p3x,
    y: mt2 * mt * p0y + 3 * mt2 * t * p1y + 3 * mt * t2 * p2y + t2 * t * p3y,
  };
}

function buildEdgeGeometry(
  from: LayoutNode,
  to: LayoutNode,
  layout: AnimatedFlowLayout,
): { path: string; midX: number; midY: number } {
  if (from.node.id === to.node.id) {
    const sx = from.cx - 18;
    const sy = from.y;
    const ex = from.cx + 18;
    const ey = from.y;
    const c1x = from.cx - 44;
    const c1y = from.y - 46;
    const c2x = from.cx + 44;
    const c2y = from.y - 46;
    const mid = cubicBezierPoint(sx, sy, c1x, c1y, c2x, c2y, ex, ey, 0.5);
    return {
      path: `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${ex.toFixed(1)} ${ey.toFixed(1)}`,
      midX: mid.x,
      midY: mid.y,
    };
  }

  const dx = to.cx - from.cx;
  const dy = to.cy - from.cy;

  if (layout === 'horizontal') {
    const forward = dx >= 0;
    const sx = forward ? from.x + from.width : from.x;
    const sy = from.cy;
    const ex = forward ? to.x : to.x + to.width;
    const ey = to.cy;
    const span = Math.max(44, Math.abs(ex - sx) * 0.46);
    const c1x = forward ? sx + span : sx - span;
    const c1y = sy;
    const c2x = forward ? ex - span : ex + span;
    const c2y = ey;
    const mid = cubicBezierPoint(sx, sy, c1x, c1y, c2x, c2y, ex, ey, 0.5);
    return {
      path: `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${ex.toFixed(1)} ${ey.toFixed(1)}`,
      midX: mid.x,
      midY: mid.y,
    };
  }

  if (layout === 'vertical') {
    const downward = dy >= 0;
    const sx = from.cx;
    const sy = downward ? from.y + from.height : from.y;
    const ex = to.cx;
    const ey = downward ? to.y : to.y + to.height;
    const span = Math.max(36, Math.abs(ey - sy) * 0.48);
    const c1x = sx;
    const c1y = downward ? sy + span : sy - span;
    const c2x = ex;
    const c2y = downward ? ey - span : ey + span;
    const mid = cubicBezierPoint(sx, sy, c1x, c1y, c2x, c2y, ex, ey, 0.5);
    return {
      path: `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${ex.toFixed(1)} ${ey.toFixed(1)}`,
      midX: mid.x,
      midY: mid.y,
    };
  }

  // Radial layout: connect box perimeters smoothly with slight organic curve
  const angle = Math.atan2(dy, dx);
  const sx = from.cx + Math.cos(angle) * (from.width * 0.48);
  const sy = from.cy + Math.sin(angle) * (from.height * 0.48);
  const ex = to.cx - Math.cos(angle) * (to.width * 0.52);
  const ey = to.cy - Math.sin(angle) * (to.height * 0.52);
  const dist = Math.hypot(ex - sx, ey - sy);
  const perpX = -Math.sin(angle) * Math.min(26, dist * 0.14);
  const perpY = Math.cos(angle) * Math.min(26, dist * 0.14);
  const c1x = sx + (ex - sx) * 0.35 + perpX;
  const c1y = sy + (ey - sy) * 0.35 + perpY;
  const c2x = sx + (ex - sx) * 0.65 + perpX;
  const c2y = sy + (ey - sy) * 0.65 + perpY;
  const mid = cubicBezierPoint(sx, sy, c1x, c1y, c2x, c2y, ex, ey, 0.5);
  return {
    path: `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${ex.toFixed(1)} ${ey.toFixed(1)}`,
    midX: mid.x,
    midY: mid.y,
  };
}

/**
 * Pure deterministic layout engine for AnimatedFlowSpec.
 * Computes node bounding boxes, group frames, Bezier paths, and SVG canvas dimensions.
 */
export function layoutAnimatedFlow(spec: AnimatedFlowSpec): AnimatedFlowLayoutResult {
  const layout = normalizeLayout(spec.layout);
  const rawNodes = Array.isArray(spec.nodes) ? spec.nodes : [];
  const rawEdges = Array.isArray(spec.edges) ? spec.edges : [];

  if (rawNodes.length === 0) {
    return {
      width: 520,
      height: 200,
      layout,
      nodes: [],
      edges: [],
      groups: [],
    };
  }

  const paddingX = 40;
  const paddingY = 40;
  const layerMap = assignLayers(rawNodes, rawEdges);
  const sizes = rawNodes.map((n) => estimateNodeSize(n));
  const layoutNodes: LayoutNode[] = [];

  if (layout === 'horizontal') {
    const layers = new Map<number, number[]>();
    rawNodes.forEach((n, idx) => {
      const l = layerMap.get(n.id) ?? 0;
      const arr = layers.get(l) ?? [];
      arr.push(idx);
      layers.set(l, arr);
    });
    const sortedLayerKeys = Array.from(layers.keys()).sort((a, b) => a - b);
    const colGap = 72;
    const rowGap = 28;

    const colWidths = sortedLayerKeys.map((k) => {
      const indices = layers.get(k)!;
      return Math.max(...indices.map((i) => sizes[i]!.width));
    });
    const colHeights = sortedLayerKeys.map((k) => {
      const indices = layers.get(k)!;
      return indices.reduce((sum, i) => sum + sizes[i]!.height, 0) + Math.max(0, indices.length - 1) * rowGap;
    });
    const maxColHeight = Math.max(...colHeights, 100);

    let cursorX = paddingX;
    sortedLayerKeys.forEach((k, colIdx) => {
      const indices = layers.get(k)!;
      const colW = colWidths[colIdx]!;
      const colH = colHeights[colIdx]!;
      let cursorY = paddingY + (maxColHeight - colH) / 2;

      for (const idx of indices) {
        const node = rawNodes[idx]!;
        const { width, height } = sizes[idx]!;
        const x = cursorX + (colW - width) / 2;
        const y = cursorY;
        layoutNodes.push({
          node,
          index: idx,
          x,
          y,
          width,
          height,
          cx: x + width / 2,
          cy: y + height / 2,
          layer: k,
          accent: normalizeAccent(node.accent),
        });
        cursorY += height + rowGap;
      }
      cursorX += colW + colGap;
    });
  } else if (layout === 'vertical') {
    const layers = new Map<number, number[]>();
    rawNodes.forEach((n, idx) => {
      const l = layerMap.get(n.id) ?? 0;
      const arr = layers.get(l) ?? [];
      arr.push(idx);
      layers.set(l, arr);
    });
    const sortedLayerKeys = Array.from(layers.keys()).sort((a, b) => a - b);
    const colGap = 32;
    const rowGap = 62;

    const rowHeights = sortedLayerKeys.map((k) => {
      const indices = layers.get(k)!;
      return Math.max(...indices.map((i) => sizes[i]!.height));
    });
    const rowWidths = sortedLayerKeys.map((k) => {
      const indices = layers.get(k)!;
      return indices.reduce((sum, i) => sum + sizes[i]!.width, 0) + Math.max(0, indices.length - 1) * colGap;
    });
    const maxRowWidth = Math.max(...rowWidths, 240);

    let cursorY = paddingY;
    sortedLayerKeys.forEach((k, rowIdx) => {
      const indices = layers.get(k)!;
      const rowH = rowHeights[rowIdx]!;
      const rowW = rowWidths[rowIdx]!;
      let cursorX = paddingX + (maxRowWidth - rowW) / 2;

      for (const idx of indices) {
        const node = rawNodes[idx]!;
        const { width, height } = sizes[idx]!;
        const x = cursorX;
        const y = cursorY + (rowH - height) / 2;
        layoutNodes.push({
          node,
          index: idx,
          x,
          y,
          width,
          height,
          cx: x + width / 2,
          cy: y + height / 2,
          layer: k,
          accent: normalizeAccent(node.accent),
        });
        cursorX += width + colGap;
      }
      cursorY += rowH + rowGap;
    });
  } else {
    // Radial layout: hub-and-spoke when >= 3 nodes, clean orbit otherwise
    const useHub = rawNodes.length >= 3;
    const orbitCount = useHub ? rawNodes.length - 1 : rawNodes.length;
    const rx = Math.max(195, orbitCount * 42);
    const ry = Math.max(135, orbitCount * 28);
    const centerX = paddingX + rx + 125;
    const centerY = paddingY + ry + 62;

    rawNodes.forEach((node, idx) => {
      const { width, height } = sizes[idx]!;
      let cx = centerX;
      let cy = centerY;
      if (!useHub || idx > 0) {
        const orbitIdx = useHub ? idx - 1 : idx;
        const angle = -Math.PI / 2 + (orbitIdx / Math.max(1, orbitCount)) * Math.PI * 2;
        cx = centerX + Math.cos(angle) * rx;
        cy = centerY + Math.sin(angle) * ry;
      }
      layoutNodes.push({
        node,
        index: idx,
        x: cx - width / 2,
        y: cy - height / 2,
        width,
        height,
        cx,
        cy,
        layer: useHub && idx === 0 ? 0 : 1,
        accent: normalizeAccent(node.accent),
      });
    });
  }

  // Sort layoutNodes back to original index order for deterministic rendering
  layoutNodes.sort((a, b) => a.index - b.index);
  const byId = new Map<string, LayoutNode>(layoutNodes.map((ln) => [ln.node.id, ln]));

  // Compute group frames
  const groupBuckets = new Map<string, LayoutNode[]>();
  for (const ln of layoutNodes) {
    const grp = ln.node.group?.trim();
    if (!grp) continue;
    const list = groupBuckets.get(grp) ?? [];
    list.push(ln);
    groupBuckets.set(grp, list);
  }
  const groups: LayoutGroup[] = [];
  for (const [name, members] of groupBuckets.entries()) {
    const minX = Math.min(...members.map((m) => m.x)) - 16;
    const minY = Math.min(...members.map((m) => m.y)) - 28;
    const maxX = Math.max(...members.map((m) => m.x + m.width)) + 16;
    const maxY = Math.max(...members.map((m) => m.y + m.height)) + 16;
    groups.push({ name, x: minX, y: minY, width: maxX - minX, height: maxY - minY });
  }

  // Normalize coordinate space to positive padding
  const allMinX = Math.min(
    ...layoutNodes.map((n) => n.x),
    ...(groups.length ? groups.map((g) => g.x) : [Infinity]),
  );
  const allMinY = Math.min(
    ...layoutNodes.map((n) => n.y),
    ...(groups.length ? groups.map((g) => g.y) : [Infinity]),
  );
  const shiftX = paddingX - allMinX;
  const shiftY = paddingY - allMinY;

  for (const n of layoutNodes) {
    n.x += shiftX;
    n.y += shiftY;
    n.cx += shiftX;
    n.cy += shiftY;
  }
  for (const g of groups) {
    g.x += shiftX;
    g.y += shiftY;
  }

  // Build edges after coordinate normalization
  const layoutEdges: LayoutEdge[] = [];
  rawEdges.forEach((edge, idx) => {
    const fromNode = byId.get(edge.from);
    const toNode = byId.get(edge.to);
    if (!fromNode || !toNode) return;
    const geom = buildEdgeGeometry(fromNode, toNode, layout);
    layoutEdges.push({
      edge,
      index: idx,
      path: geom.path,
      midX: geom.midX,
      midY: geom.midY,
      accent: fromNode.accent,
      animated: edge.animated !== false,
      dashed: Boolean(edge.dashed),
    });
  });

  const maxX = Math.max(
    ...layoutNodes.map((n) => n.x + n.width),
    ...(groups.length ? groups.map((g) => g.x + g.width) : [0]),
    ...layoutEdges.map((e) => e.midX + 60),
  );
  const maxY = Math.max(
    ...layoutNodes.map((n) => n.y + n.height),
    ...(groups.length ? groups.map((g) => g.y + g.height) : [0]),
    ...layoutEdges.map((e) => e.midY + 30),
  );

  return {
    width: Math.max(360, Math.round(maxX + paddingX)),
    height: Math.max(180, Math.round(maxY + paddingY)),
    layout,
    nodes: layoutNodes,
    edges: layoutEdges,
    groups,
  };
}

/**
 * Pure, zero-DOM, XSS-safe publication-grade animated SVG renderer for AnimatedFlowSpec.
 */
export function renderAnimatedFlowSvg(
  spec: AnimatedFlowSpec,
  options: AnimatedFlowRenderOptions = {},
): string {
  const layoutResult = layoutAnimatedFlow(spec);
  const prefix = sanitizeIdFragment(options.instanceId ?? `ocflow_${++instanceSeq}`);
  const steps = Array.isArray(spec.steps) ? spec.steps : [];
  const activeStep =
    typeof options.activeStepIndex === 'number' &&
    options.activeStepIndex >= 0 &&
    options.activeStepIndex < steps.length
      ? steps[options.activeStepIndex]!
      : null;
  const highlightedSet = activeStep ? new Set(activeStep.highlightNodes) : null;

  const accents: AnimatedFlowAccent[] = ['blue', 'teal', 'ember', 'violet', 'live'];
  const markers = accents
    .map((acc) => {
      const p = ACCENT_PALETTES[acc];
      return `<marker id="${prefix}_arrow_${acc}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="${p.stroke}" /></marker>`;
    })
    .join('');

  const groupsSvg = layoutResult.groups
    .map((g) => {
      const nameEsc = escapeFlowXml(truncateLabel(g.name, 28).toUpperCase());
      return `<g class="oc-flow-group">
        <rect x="${g.x.toFixed(1)}" y="${g.y.toFixed(1)}" width="${g.width.toFixed(1)}" height="${g.height.toFixed(1)}" rx="14" ry="14" fill="var(--oc-flow-group-bg, rgba(120, 113, 108, 0.05))" stroke="var(--oc-flow-group-border, rgba(120, 113, 108, 0.28))" stroke-width="1.2" stroke-dasharray="5 4" />
        <text x="${(g.x + 12).toFixed(1)}" y="${(g.y + 16).toFixed(1)}" font-size="10.5" font-weight="700" letter-spacing="0.06em" fill="var(--oc-flow-subtext, #64748B)">${nameEsc}</text>
      </g>`;
    })
    .join('');

  const edgesSvg = layoutResult.edges
    .map((le, idx) => {
      const palette = ACCENT_PALETTES[le.accent];
      const delayMs = 140 + Math.min(idx * 95, 760);
      const isHighlighted =
        !highlightedSet ||
        highlightedSet.has(le.edge.from) ||
        highlightedSet.has(le.edge.to);
      const state = highlightedSet ? (isHighlighted ? 'active' : 'dimmed') : 'idle';
      const dashAttr = le.dashed ? ' stroke-dasharray="6 5"' : '';
      const pathId = `${prefix}_ep_${idx}`;
      const durSec = (2.1 + (idx % 3) * 0.45).toFixed(2);
      const beginSec = ((idx % 4) * 0.35).toFixed(2);

      const particleSvg = le.animated
        ? `<circle class="oc-flow-particle-glow" r="6" fill="${palette.glow}" opacity="0.65"><animateMotion dur="${durSec}s" begin="${beginSec}s" repeatCount="indefinite" path="${le.path}" /></circle>
           <circle class="oc-flow-particle" r="3" fill="${palette.particle}"><animateMotion dur="${durSec}s" begin="${beginSec}s" repeatCount="indefinite" path="${le.path}" /></circle>`
        : '';

      let labelSvg = '';
      if (le.edge.label) {
        const cleanLabel = truncateLabel(le.edge.label, 22);
        const pillW = Math.max(44, Math.min(148, cleanLabel.length * 6.4 + 16));
        const pillH = 20;
        labelSvg = `<g class="oc-flow-edge-label">
          <rect x="${(le.midX - pillW / 2).toFixed(1)}" y="${(le.midY - pillH / 2).toFixed(1)}" width="${pillW.toFixed(1)}" height="${pillH}" rx="10" fill="var(--oc-flow-label-bg, #FFFFFF)" stroke="var(--oc-flow-node-border, #E2DDD4)" stroke-width="1" />
          <text x="${le.midX.toFixed(1)}" y="${(le.midY + 3.5).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="600" fill="var(--oc-flow-subtext, #475569)">${escapeFlowXml(cleanLabel)}</text>
        </g>`;
      }

      return `<g class="oc-flow-edge" data-edge-from="${escapeFlowXml(le.edge.from)}" data-edge-to="${escapeFlowXml(le.edge.to)}" data-state="${state}">
        <path id="${pathId}" class="oc-flow-edge-path${le.dashed ? ' is-dashed' : ''}" d="${le.path}" pathLength="1" fill="none" stroke="${palette.stroke}" stroke-width="${state === 'active' ? '2.4' : '1.85'}" stroke-linecap="round"${dashAttr} marker-end="url(#${prefix}_arrow_${le.accent})" style="animation-delay:${delayMs}ms" />
        ${particleSvg}
        ${labelSvg}
      </g>`;
    })
    .join('');

  const nodesSvg = layoutResult.nodes
    .map((ln, idx) => {
      const palette = ACCENT_PALETTES[ln.accent];
      const delayMs = Math.min(idx * 85, 680);
      const isHighlighted = !highlightedSet || highlightedSet.has(ln.node.id);
      const state = highlightedSet ? (isHighlighted ? 'active' : 'dimmed') : 'idle';
      const labelEsc = escapeFlowXml(truncateLabel(ln.node.label, 28));
      const subEsc = ln.node.sublabel ? escapeFlowXml(truncateLabel(ln.node.sublabel, 32)) : '';
      const badgeEsc = ln.node.badge ? escapeFlowXml(truncateLabel(ln.node.badge, 18)) : '';

      let contentY = ln.y + 23;
      let badgeSvg = '';
      if (badgeEsc) {
        const badgeW = Math.max(40, Math.min(ln.width - 24, badgeEsc.length * 6.2 + 16));
        badgeSvg = `<g class="oc-flow-badge">
          <rect x="${(ln.x + 14).toFixed(1)}" y="${(ln.y + 10).toFixed(1)}" width="${badgeW.toFixed(1)}" height="18" rx="9" fill="${palette.badgeBg}" />
          <text x="${(ln.x + 14 + badgeW / 2).toFixed(1)}" y="${(ln.y + 22.5).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="700" fill="${palette.badgeText}">${badgeEsc}</text>
        </g>`;
        contentY = ln.y + 44;
      } else {
        contentY = ln.node.sublabel ? ln.y + 27 : ln.y + ln.height / 2 + 4.5;
      }

      const livePulseSvg =
        ln.accent === 'live'
          ? `<circle class="oc-flow-live-ring" cx="${(ln.x + ln.width - 14).toFixed(1)}" cy="${(ln.y + 14).toFixed(1)}" r="4.5" fill="none" stroke="${palette.stroke}" stroke-width="1.4" />
             <circle cx="${(ln.x + ln.width - 14).toFixed(1)}" cy="${(ln.y + 14).toFixed(1)}" r="3.5" fill="${palette.particle}" />`
          : '';

      const subSvg = subEsc
        ? `<text x="${(ln.x + 14).toFixed(1)}" y="${(contentY + 16).toFixed(1)}" font-size="11.5" font-weight="500" fill="var(--oc-flow-subtext, #57534E)">${subEsc}</text>`
        : '';

      return `<g class="oc-flow-node" data-node-id="${escapeFlowXml(ln.node.id)}" data-accent="${ln.accent}" data-state="${state}" style="animation-delay:${delayMs}ms">
        <rect class="oc-flow-node-card" x="${ln.x.toFixed(1)}" y="${ln.y.toFixed(1)}" width="${ln.width.toFixed(1)}" height="${ln.height.toFixed(1)}" rx="13" ry="13" fill="var(--oc-flow-node-bg, #FFFFFF)" stroke="${state === 'active' ? palette.stroke : 'var(--oc-flow-node-border, #DDD6CA)'}" stroke-width="${state === 'active' ? '2.2' : '1.25'}" />
        <rect x="${(ln.x + 1).toFixed(1)}" y="${(ln.y + 1).toFixed(1)}" width="${(ln.width - 2).toFixed(1)}" height="${(ln.height - 2).toFixed(1)}" rx="12" ry="12" fill="${palette.softFill}" opacity="${state === 'active' ? '1' : '0.55'}" />
        <rect x="${ln.x.toFixed(1)}" y="${(ln.y + 10).toFixed(1)}" width="4" height="${Math.max(16, ln.height - 20).toFixed(1)}" rx="2" fill="${palette.stroke}" />
        ${badgeSvg}
        ${livePulseSvg}
        <text x="${(ln.x + 14).toFixed(1)}" y="${contentY.toFixed(1)}" font-size="13.5" font-weight="700" fill="var(--oc-flow-text, #1C1917)">${labelEsc}</text>
        ${subSvg}
      </g>`;
    })
    .join('');

  const titleEsc = escapeFlowXml(spec.title || 'Schéma animé');

  return `<svg class="oc-flow-svg" viewBox="0 0 ${layoutResult.width} ${layoutResult.height}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${titleEsc}" data-layout="${layoutResult.layout}" data-node-count="${layoutResult.nodes.length}" data-edge-count="${layoutResult.edges.length}" data-step-count="${steps.length}">
  <title>${titleEsc}</title>
  <defs>
    <pattern id="${prefix}_dots" width="20" height="20" patternUnits="userSpaceOnUse">
      <circle cx="1.5" cy="1.5" r="1" fill="var(--oc-flow-dot, rgba(120, 113, 108, 0.22))" />
    </pattern>
    ${markers}
  </defs>
  <style>
    .oc-flow-svg { font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; display: block; width: 100%; height: auto; }
    .oc-flow-node { opacity: 0; animation: ocFlowNodeIn 440ms cubic-bezier(0.22, 1, 0.36, 1) forwards; cursor: pointer; transition: opacity 240ms ease, filter 240ms ease; }
    .oc-flow-node[data-state="dimmed"] { opacity: 0.32 !important; }
    .oc-flow-node[data-state="active"] .oc-flow-node-card { filter: drop-shadow(0 6px 14px rgba(37, 99, 235, 0.22)); }
    .oc-flow-edge { transition: opacity 240ms ease; }
    .oc-flow-edge[data-state="dimmed"] { opacity: 0.22; }
    .oc-flow-edge-path:not(.is-dashed) { stroke-dasharray: 1; stroke-dashoffset: 1; animation: ocFlowEdgeDraw 620ms cubic-bezier(0.22, 1, 0.36, 1) forwards; }
    .oc-flow-edge-path.is-dashed { opacity: 0; animation: ocFlowFadeIn 420ms ease forwards; }
    .oc-flow-live-ring { transform-box: fill-box; transform-origin: center; animation: ocFlowPulse 1.8s ease-out infinite; }
    @keyframes ocFlowNodeIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
    @keyframes ocFlowEdgeDraw { from { stroke-dashoffset: 1; } to { stroke-dashoffset: 0; } }
    @keyframes ocFlowFadeIn { from { opacity: 0; } to { opacity: 1; } }
    @keyframes ocFlowPulse { 0% { opacity: 0.9; transform: scale(1); } 100% { opacity: 0; transform: scale(2.3); } }
  </style>
  <rect x="0" y="0" width="${layoutResult.width}" height="${layoutResult.height}" rx="12" fill="var(--oc-flow-bg, #FFFEFC)" />
  <rect x="0" y="0" width="${layoutResult.width}" height="${layoutResult.height}" rx="12" fill="url(#${prefix}_dots)" />
  <g class="oc-flow-groups">${groupsSvg}</g>
  <g class="oc-flow-edges">${edgesSvg}</g>
  <g class="oc-flow-nodes">${nodesSvg}</g>
</svg>`;
}

/**
 * Mounts an interactive animated flow diagram with optional step-through controls
 * ("Précédent", "Lecture auto", "Suivant") and replay button inside a host DOM container.
 */
export function mountAnimatedFlow(
  container: HTMLElement,
  spec: AnimatedFlowSpec,
): AnimatedFlowController {
  container.replaceChildren();
  const steps = Array.isArray(spec.steps) ? spec.steps : [];
  let activeStep: number | null = steps.length > 0 ? 0 : null;
  let playTimer: ReturnType<typeof setInterval> | null = null;
  let destroyed = false;
  const listeners = new Set<() => void>();
  const instanceId = `oc_flow_${Math.random().toString(36).slice(2, 8)}`;

  const emitChange = () => {
    if (destroyed) return;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // ignore subscriber errors
      }
    }
  };

  const root = document.createElement('div');
  root.className = 'oc-flow-studio';

  const stage = document.createElement('div');
  stage.className = 'oc-flow-stage';
  root.appendChild(stage);

  let captionEl: HTMLElement | null = null;
  let counterEl: HTMLElement | null = null;
  let prevBtn: HTMLButtonElement | null = null;
  let nextBtn: HTMLButtonElement | null = null;
  let playBtn: HTMLButtonElement | null = null;

  const updateControlsUi = () => {
    if (prevBtn) {
      prevBtn.disabled = steps.length === 0 || activeStep === 0;
    }
    if (nextBtn) {
      nextBtn.disabled = steps.length === 0 || activeStep === steps.length - 1;
    }
    if (playBtn) {
      const playing = playTimer !== null;
      playBtn.textContent = playing ? 'Pause' : 'Lecture auto';
      playBtn.classList.toggle('is-playing', playing);
    }
    if (counterEl && steps.length > 0) {
      counterEl.textContent =
        activeStep !== null
          ? `Étape ${activeStep + 1} / ${steps.length}`
          : `Vue globale (${steps.length} étapes)`;
    }
    if (captionEl) {
      const text =
        activeStep !== null && steps[activeStep]
          ? steps[activeStep]!.caption
          : spec.caption ?? '';
      captionEl.textContent = text;
      captionEl.style.display = text ? '' : 'none';
    }
  };

  const renderSvg = () => {
    if (destroyed) return;
    stage.innerHTML = renderAnimatedFlowSvg(spec, {
      activeStepIndex: activeStep,
      instanceId,
    });
    updateControlsUi();
  };

  const stopPlay = (silent = false) => {
    const wasPlaying = playTimer !== null;
    if (playTimer !== null) {
      clearInterval(playTimer);
      playTimer = null;
    }
    if (!destroyed) updateControlsUi();
    if (wasPlaying && !silent) emitChange();
  };

  const setStep = (index: number | null) => {
    if (destroyed) return;
    if (index === null || steps.length === 0) {
      activeStep = null;
    } else {
      activeStep = Math.max(0, Math.min(steps.length - 1, Math.trunc(index)));
    }
    renderSvg();
    emitChange();
  };

  const next = () => {
    if (destroyed || steps.length === 0) return;
    if (activeStep === null) {
      setStep(0);
    } else if (activeStep < steps.length - 1) {
      setStep(activeStep + 1);
    } else {
      stopPlay();
    }
  };

  const prev = () => {
    if (destroyed || steps.length === 0) return;
    if (activeStep === null) {
      setStep(steps.length - 1);
    } else if (activeStep > 0) {
      setStep(activeStep - 1);
    }
  };

  const play = (intervalMs = 2800) => {
    if (destroyed || steps.length === 0) return;
    stopPlay(true);
    if (activeStep === null || activeStep >= steps.length - 1) {
      activeStep = 0;
      renderSvg();
    }
    const clampedMs = Math.max(300, Math.min(30000, intervalMs));
    playTimer = setInterval(() => {
      if (destroyed) {
        stopPlay(true);
        return;
      }
      if (activeStep !== null && activeStep >= steps.length - 1) {
        stopPlay();
        return;
      }
      next();
    }, clampedMs);
    updateControlsUi();
    emitChange();
  };

  const replay = () => {
    if (destroyed) return;
    stopPlay(true);
    activeStep = steps.length > 0 ? 0 : null;
    renderSvg();
    emitChange();
  };

  if (steps.length > 0) {
    const controls = document.createElement('div');
    controls.className = 'oc-flow-controls';

    prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'oc-wb-ctrl-btn';
    prevBtn.textContent = 'Précédent';
    prevBtn.addEventListener('click', () => {
      stopPlay(true);
      prev();
    });

    playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'oc-wb-ctrl-btn is-primary';
    playBtn.textContent = 'Lecture auto';
    playBtn.addEventListener('click', () => {
      if (playTimer !== null) stopPlay();
      else play();
    });

    nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'oc-wb-ctrl-btn';
    nextBtn.textContent = 'Suivant';
    nextBtn.addEventListener('click', () => {
      stopPlay(true);
      next();
    });

    const replayBtn = document.createElement('button');
    replayBtn.type = 'button';
    replayBtn.className = 'oc-wb-ctrl-btn';
    replayBtn.textContent = 'Rejouer';
    replayBtn.addEventListener('click', replay);

    counterEl = document.createElement('span');
    counterEl.className = 'oc-flow-counter';

    controls.append(prevBtn, playBtn, nextBtn, replayBtn, counterEl);
    root.appendChild(controls);
  }

  captionEl = document.createElement('p');
  captionEl.className = 'oc-wb-caption oc-flow-caption';
  root.appendChild(captionEl);

  container.appendChild(root);
  renderSvg();

  const getManifest = (): Extract<VisualManifest, { kind: 'flow' }> => ({
    kind: 'flow',
    nodes: spec.nodes.map((n) => ({ id: n.id, label: n.label })),
    steps: steps.map((s) => ({ highlightNodes: [...s.highlightNodes], caption: s.caption })),
    activeStep,
    playing: playTimer !== null,
  });

  return {
    setStep,
    next,
    prev,
    play,
    pause: () => stopPlay(),
    replay,
    getActiveStep: () => activeStep,
    isPlaying: () => playTimer !== null,
    getManifest,
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy: () => {
      destroyed = true;
      stopPlay(true);
      listeners.clear();
      root.remove();
    },
  };
}
