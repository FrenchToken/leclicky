// Little-Bit-Better inspired Hand-Drawn Live Whiteboard Engine (Zero-dependency SVG + Live Animator).
// Renders warm paper / chalkboard sketchnotes with deterministic hand-drawn strokes, 24 bespoke doodle
// icons, hand-drawn comparison tables, Before/After splits, highlighter swipes, and live stroke-by-stroke
// "drawing while talking" animation synced with voice controls.

import type {
  SketchAccent,
  SketchBeat,
  SketchBoardSpec,
  SketchIcon,
  SketchLayout,
  SketchTableRow,
  VisualManifest,
} from '@leclicky/core/visual';

export type { SketchAccent, SketchBeat, SketchBoardSpec, SketchIcon, SketchLayout, SketchTableRow };

export interface SketchRenderOptions {
  theme?: 'light' | 'dark';
  revealedCount?: number;
  activeIndex?: number | null;
  animateIndex?: number | null;
}

export interface SketchBoardController {
  focus: (index: number | null) => void;
  next: () => void;
  prev: () => void;
  play: (intervalMs?: number) => void;
  pause: () => void;
  replay: () => void;
  revealAll: () => void;
  addBeat: (beat: SketchBeat) => boolean;
  addRow: (cells: string[], badge?: SketchTableRow['badge'], highlight?: boolean) => boolean;
  setCallout: (text: string) => void;
  getSpec: () => SketchBoardSpec;
  getManifest: () => Extract<VisualManifest, { kind: 'sketch' }>;
  onChange: (listener: () => void) => () => void;
  destroy: () => void;
}

const STYLE_ID = 'openclicky-sketch-board-styles';

function ensureSketchStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .oc-sketch-root {
      display: flex;
      flex-direction: column;
      gap: 10px;
      font-family: 'Patrick Hand', 'Caveat', 'Segoe Print', 'Bradley Hand', -apple-system, BlinkMacSystemFont, sans-serif;
    }
    .oc-sketch-stage {
      width: 100%;
      overflow-x: auto;
      border-radius: 14px;
    }
    .oc-sketch-svg {
      display: block;
      width: 100%;
      height: auto;
      border-radius: 14px;
    }
    @keyframes ocSketchDrawStroke {
      0% { stroke-dashoffset: 100; opacity: 0.35; }
      100% { stroke-dashoffset: 0; opacity: 1; }
    }
    @keyframes ocSketchFadePop {
      0% { opacity: 0; transform: translateY(5px) scale(0.985); }
      100% { opacity: 1; transform: translateY(0) scale(1); }
    }
    @keyframes ocSketchHighlightSwipe {
      0% { transform: scaleX(0); opacity: 0.2; }
      100% { transform: scaleX(1); opacity: 1; }
    }
    @keyframes ocSketchPenBob {
      0%, 100% { transform: translate(0, 0) rotate(-18deg); }
      50% { transform: translate(4px, -4px) rotate(-10deg); }
    }
    .oc-sketch-anim .oc-sk-stroke {
      stroke-dasharray: 100;
      stroke-dashoffset: 100;
      animation: ocSketchDrawStroke 580ms cubic-bezier(0.22, 0.85, 0.35, 1) forwards;
    }
    .oc-sketch-anim .oc-sk-fill {
      opacity: 0;
      animation: ocSketchFadePop 420ms ease-out 180ms forwards;
    }
    .oc-sketch-anim .oc-sk-hl {
      transform-box: fill-box;
      transform-origin: left center;
      animation: ocSketchHighlightSwipe 480ms cubic-bezier(0.2, 0.9, 0.3, 1) 240ms forwards;
      transform: scaleX(0);
    }
    .oc-sk-pen {
      animation: ocSketchPenBob 720ms ease-in-out infinite;
      transform-box: fill-box;
      transform-origin: bottom left;
    }
    .oc-sketch-controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      font-family: -apple-system, BlinkMacSystemFont, 'Inter', system-ui, sans-serif;
    }
    .oc-sketch-caption {
      font-family: -apple-system, BlinkMacSystemFont, 'Inter', system-ui, sans-serif;
      font-size: 12.5px;
      line-height: 1.45;
      color: var(--oc-wb-muted, #57534E);
      padding: 2px 4px;
    }
    .oc-sketch-root[data-theme="dark"] .oc-sketch-caption {
      color: #CBD5E1;
    }
  `;
  document.head.appendChild(style);
}

export function escapeSketchXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function makePrng(seed: number): () => number {
  let a = seed || 1337;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function f1(n: number): string {
  return n.toFixed(1);
}

/** Organic hand-drawn line with slight natural bow and micro-jitter. */
export function sketchLinePath(x1: number, y1: number, x2: number, y2: number, seedStr: string, roughness = 1.6): string {
  const rnd = makePrng(hashSeed(seedStr));
  const j = (scale: number) => (rnd() - 0.5) * 2 * scale;
  const mx = (x1 + x2) / 2 + j(roughness * 1.4);
  const my = (y1 + y2) / 2 + j(roughness * 1.4);
  return `M ${f1(x1 + j(roughness * 0.5))} ${f1(y1 + j(roughness * 0.5))} Q ${f1(mx)} ${f1(my)} ${f1(x2 + j(roughness * 0.5))} ${f1(y2 + j(roughness * 0.5))}`;
}

/** Hand-drawn rounded-corner sketch box (single organic loop with subtle corner character). */
export function sketchRectPath(x: number, y: number, w: number, h: number, seedStr: string, roughness = 1.5): string {
  const rnd = makePrng(hashSeed(seedStr));
  const j = (s: number) => (rnd() - 0.5) * 2 * s;
  const r = Math.min(12, w * 0.12, h * 0.18);
  const x0 = x + j(roughness * 0.4);
  const y0 = y + j(roughness * 0.4);
  const x1 = x + w + j(roughness * 0.4);
  const y1 = y + h + j(roughness * 0.4);
  const topMidX = x + w * 0.5 + j(roughness);
  const topMidY = y + j(roughness * 0.8);
  const rightMidX = x + w + j(roughness * 0.8);
  const rightMidY = y + h * 0.5 + j(roughness);
  const botMidX = x + w * 0.5 + j(roughness);
  const botMidY = y + h + j(roughness * 0.8);
  const leftMidX = x + j(roughness * 0.8);
  const leftMidY = y + h * 0.5 + j(roughness);
  return [
    `M ${f1(x0 + r)} ${f1(y0)}`,
    `Q ${f1(topMidX)} ${f1(topMidY)} ${f1(x1 - r)} ${f1(y0 + j(roughness * 0.4))}`,
    `Q ${f1(x1)} ${f1(y0)} ${f1(x1)} ${f1(y0 + r)}`,
    `Q ${f1(rightMidX)} ${f1(rightMidY)} ${f1(x1 + j(roughness * 0.4))} ${f1(y1 - r)}`,
    `Q ${f1(x1)} ${f1(y1)} ${f1(x1 - r)} ${f1(y1)}`,
    `Q ${f1(botMidX)} ${f1(botMidY)} ${f1(x0 + r)} ${f1(y1 + j(roughness * 0.4))}`,
    `Q ${f1(x0)} ${f1(y1)} ${f1(x0)} ${f1(y1 - r)}`,
    `Q ${f1(leftMidX)} ${f1(leftMidY)} ${f1(x0 + j(roughness * 0.4))} ${f1(y0 + r)}`,
    `Q ${f1(x0)} ${f1(y0)} ${f1(x0 + r)} ${f1(y0)}`,
  ].join(' ');
}

/** Organic hand-drawn curved arrow with sketchy arrowhead. */
export function sketchArrowPath(x1: number, y1: number, x2: number, y2: number, seedStr: string): { shaft: string; head: string } {
  const rnd = makePrng(hashSeed(seedStr));
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const bend = Math.min(18, len * 0.12) * (rnd() > 0.5 ? 1 : -1);
  const cx = (x1 + x2) / 2 + nx * bend;
  const cy = (y1 + y2) / 2 + ny * bend;
  const shaft = `M ${f1(x1)} ${f1(y1)} Q ${f1(cx)} ${f1(cy)} ${f1(x2)} ${f1(y2)}`;

  const angle = Math.atan2(y2 - cy, x2 - cx);
  const headLen = 10;
  const a1 = angle - 0.46;
  const a2 = angle + 0.46;
  const hx1 = x2 - Math.cos(a1) * headLen;
  const hy1 = y2 - Math.sin(a1) * headLen;
  const hx2 = x2 - Math.cos(a2) * headLen;
  const hy2 = y2 - Math.sin(a2) * headLen;
  const head = `M ${f1(hx1)} ${f1(hy1)} L ${f1(x2)} ${f1(y2)} L ${f1(hx2)} ${f1(hy2)}`;
  return { shaft, head };
}

function wrapLines(text: string, maxChars: number, maxLines: number): string[] {
  const limit = Math.max(4, maxChars);
  const rawWords = text.trim().split(/\s+/).filter(Boolean);
  if (rawWords.length === 0) return [];

  // Break only truly over-wide single tokens cleanly with a soft hyphen instead of discarding letters
  const tokens: string[] = [];
  for (const w of rawWords) {
    if (w.length <= limit) {
      tokens.push(w);
    } else {
      let rest = w;
      while (rest.length > limit) {
        const chunkLen = Math.max(3, limit - 1);
        tokens.push(rest.slice(0, chunkLen) + '-');
        rest = rest.slice(chunkLen);
      }
      if (rest) tokens.push(rest);
    }
  }

  const lines: string[] = [];
  let cur = '';
  let truncated = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const candidate = cur ? `${cur} ${tok}` : tok;
    if (candidate.length <= limit) {
      cur = candidate;
    } else {
      if (cur) lines.push(cur);
      if (lines.length >= maxLines) {
        truncated = true;
        cur = '';
        break;
      }
      cur = tok;
    }
  }
  if (cur) {
    if (lines.length < maxLines) lines.push(cur);
    else truncated = true;
  }
  if (truncated && lines.length > 0) {
    const last = lines[lines.length - 1]!;
    lines[lines.length - 1] =
      last.length >= limit ? `${last.slice(0, Math.max(3, limit - 1))}…` : `${last}…`;
  }
  return lines;
}

interface SketchPalette {
  paper: string;
  dot: string;
  ink: string;
  muted: string;
  cardFill: string;
  tableHeaderFill: string;
  tableAltFill: string;
  calloutFill: string;
  calloutStroke: string;
  highlightYellow: string;
  accents: Record<SketchAccent, { stroke: string; tint: string; hl: string; badgeText: string }>;
}

function getPalette(theme: 'light' | 'dark'): SketchPalette {
  if (theme === 'dark') {
    return {
      paper: '#181B22',
      dot: '#282E3B',
      ink: '#F3EFE6',
      muted: '#B5B0A4',
      cardFill: '#20242E',
      tableHeaderFill: '#252B37',
      tableAltFill: '#1C2029',
      calloutFill: '#2C2618',
      calloutStroke: '#FBBF24',
      highlightYellow: 'rgba(251, 191, 36, 0.24)',
      accents: {
        ink: { stroke: '#E7E2D6', tint: '#232833', hl: 'rgba(251, 191, 36, 0.22)', badgeText: '#F3EFE6' },
        blue: { stroke: '#60A5FA', tint: 'rgba(59, 130, 246, 0.14)', hl: 'rgba(96, 165, 250, 0.24)', badgeText: '#93C5FD' },
        teal: { stroke: '#2DD4BF', tint: 'rgba(20, 184, 166, 0.14)', hl: 'rgba(45, 212, 191, 0.24)', badgeText: '#5EEAD4' },
        amber: { stroke: '#FBBF24', tint: 'rgba(245, 158, 11, 0.15)', hl: 'rgba(251, 191, 36, 0.26)', badgeText: '#FCD34D' },
        coral: { stroke: '#FB7185', tint: 'rgba(244, 63, 94, 0.14)', hl: 'rgba(251, 113, 133, 0.24)', badgeText: '#FDA4AF' },
        violet: { stroke: '#A78BFA', tint: 'rgba(139, 92, 246, 0.15)', hl: 'rgba(167, 139, 250, 0.24)', badgeText: '#C4B5FD' },
      },
    };
  }
  return {
    paper: '#FCF9F2',
    dot: '#E4DDD0',
    ink: '#1E1B18',
    muted: '#57534E',
    cardFill: '#FFFFFF',
    tableHeaderFill: '#F4EFE4',
    tableAltFill: '#F9F6EE',
    calloutFill: '#FEF6D8',
    calloutStroke: '#D97706',
    highlightYellow: 'rgba(250, 204, 21, 0.36)',
    accents: {
      ink: { stroke: '#1E1B18', tint: '#F6F2E8', hl: 'rgba(250, 204, 21, 0.36)', badgeText: '#1E1B18' },
      blue: { stroke: '#1D4ED8', tint: '#EFF6FF', hl: 'rgba(147, 197, 253, 0.42)', badgeText: '#1E40AF' },
      teal: { stroke: '#0F766E', tint: '#F0FDFA', hl: 'rgba(94, 234, 212, 0.42)', badgeText: '#115E59' },
      amber: { stroke: '#B45309', tint: '#FFFBEB', hl: 'rgba(253, 224, 71, 0.45)', badgeText: '#92400E' },
      coral: { stroke: '#BE123C', tint: '#FFF1F2', hl: 'rgba(253, 164, 175, 0.42)', badgeText: '#9F1239' },
      violet: { stroke: '#6D28D9', tint: '#F5F3FF', hl: 'rgba(196, 181, 253, 0.42)', badgeText: '#5B21B6' },
    },
  };
}

/** Renders one of 24 hand-drawn Little-Bit-Better doodle icons centered at (cx, cy). */
export function renderDoodleIcon(
  icon: SketchIcon | undefined,
  cx: number,
  cy: number,
  accent: string,
  ink: string,
  tint: string,
): string {
  const k = icon ?? 'spark';
  const s = (d: string, stroke = ink, sw = 2.1, fill = 'none') =>
    `<path class="oc-sk-stroke" pathLength="100" d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" />`;

  let body = '';
  switch (k) {
    case 'teacher':
      body =
        s('M -18 -5 L 0 -14 L 18 -5 L 0 4 Z', ink, 2.1, tint) +
        s('M -11 0 L -11 10 Q 0 15 11 10 L 11 0', ink, 2.0) +
        s('M 16 -4 L 16 10', accent, 2.2) +
        `<circle class="oc-sk-fill" cx="16" cy="12" r="2.5" fill="${accent}" />`;
      break;
    case 'student':
      body =
        s('M -6 -11 A 6.5 6.5 0 1 0 7 -11 A 6.5 6.5 0 1 0 -6 -11', ink, 2.1, tint) +
        s('M -13 13 Q -11 2 0 2 Q 11 2 13 13', ink, 2.1) +
        s('M 7 6 L 17 4 L 15 14 L 5 16 Z', accent, 1.9, tint);
      break;
    case 'brain':
      body =
        s('M -2 -12 C -12 -14 -16 -4 -12 3 C -15 9 -8 14 -2 11', ink, 2.1, tint) +
        s('M 2 -12 C 12 -14 16 -4 12 3 C 15 9 8 14 2 11', ink, 2.1, tint) +
        s('M 0 -12 L 0 12', accent, 1.8) +
        s('M -7 -4 Q -3 -1 -7 3 M 7 -4 Q 3 -1 7 3', accent, 1.7);
      break;
    case 'shuffle':
      body =
        s('M -15 -8 C -5 -8 4 8 14 8', accent, 2.3) +
        s('M 10 4 L 15 8 L 10 12', accent, 2.2) +
        s('M -15 8 C -5 8 4 -8 14 -8', ink, 2.3) +
        s('M 10 -12 L 15 -8 L 10 -4', ink, 2.2);
      break;
    case 'scale':
      body =
        s('M 0 -13 L 0 13 M -10 13 L 10 13', ink, 2.1) +
        s('M -15 -7 L 15 -7', accent, 2.3) +
        s('M -15 -7 L -19 4 L -11 4 Z M 15 -7 L 11 4 L 19 4 Z', ink, 1.8, tint);
      break;
    case 'filter':
      body = s('M -15 -12 L 15 -12 L 4 1 L 4 13 L -4 10 L -4 1 Z', ink, 2.1, tint) +
        s('M -10 -7 L 10 -7', accent, 1.8);
      break;
    case 'chart':
      body =
        s('M -15 12 L 16 12 M -15 12 L -15 -13', ink, 2.0) +
        s('M -10 12 L -10 3 L -5 3 L -5 12', accent, 2.0, tint) +
        s('M -1 12 L -1 -3 L 4 -3 L 4 12', accent, 2.0, tint) +
        s('M 8 12 L 8 -10 L 13 -10 L 13 12', ink, 2.0, tint);
      break;
    case 'layers':
      body =
        s('M 0 -14 L 16 -6 L 0 2 L -16 -6 Z', ink, 2.0, tint) +
        s('M -15 2 L 0 10 L 15 2', accent, 2.1) +
        s('M -15 8 L 0 15 L 15 8', ink, 1.9);
      break;
    case 'chip':
      body =
        s('M -9 -9 L 9 -9 L 9 9 L -9 9 Z', ink, 2.1, tint) +
        s('M -4 -4 L 4 -4 L 4 4 L -4 4 Z', accent, 1.9) +
        s('M -5 -14 L -5 -9 M 5 -14 L 5 -9 M -5 9 L -5 14 M 5 9 L 5 14 M -14 -5 L -9 -5 M -14 5 L -9 5 M 9 -5 L 14 -5 M 9 5 L 14 5', ink, 1.7);
      break;
    case 'lock':
      body =
        s('M -11 -2 L 11 -2 L 11 13 L -11 13 Z', ink, 2.1, tint) +
        s('M -6 -2 L -6 -8 A 6 6 0 0 1 6 -8 L 6 -2', ink, 2.1) +
        `<circle class="oc-sk-fill" cx="0" cy="5.5" r="2.6" fill="${accent}" />`;
      break;
    case 'clock':
      body =
        s('M -13 0 A 13 13 0 1 0 13 0 A 13 13 0 1 0 -13 0', ink, 2.1, tint) +
        s('M 0 -8 L 0 0 L 6 4', accent, 2.3);
      break;
    case 'target':
      body =
        s('M -13 0 A 13 13 0 1 0 13 0 A 13 13 0 1 0 -13 0', ink, 2.0, tint) +
        s('M -7 0 A 7 7 0 1 0 7 0 A 7 7 0 1 0 -7 0', accent, 2.0) +
        `<circle class="oc-sk-fill" cx="0" cy="0" r="2.8" fill="${accent}" />`;
      break;
    case 'check':
      body =
        s('M -13 0 A 13 13 0 1 0 13 0 A 13 13 0 1 0 -13 0', accent, 2.1, tint) +
        s('M -6 0 L -1 6 L 8 -6', accent, 2.6);
      break;
    case 'cross':
      body =
        s('M -13 0 A 13 13 0 1 0 13 0 A 13 13 0 1 0 -13 0', accent, 2.1, tint) +
        s('M -6 -6 L 6 6 M 6 -6 L -6 6', accent, 2.5);
      break;
    case 'warning':
      body =
        s('M 0 -14 L 15 12 L -15 12 Z', accent, 2.1, tint) +
        s('M 0 -5 L 0 4', ink, 2.4) +
        `<circle class="oc-sk-fill" cx="0" cy="8.5" r="1.6" fill="${ink}" />`;
      break;
    case 'code':
      body =
        s('M -7 -8 L -15 0 L -7 8', ink, 2.3) +
        s('M 7 -8 L 15 0 L 7 8', ink, 2.3) +
        s('M 2 -11 L -2 11', accent, 2.2);
      break;
    case 'database':
      body =
        s('M -12 -9 A 12 4.5 0 1 0 12 -9 A 12 4.5 0 1 0 -12 -9', ink, 2.0, tint) +
        s('M -12 -9 L -12 9 A 12 4.5 0 0 0 12 9 L 12 -9', ink, 2.0) +
        s('M -12 0 A 12 4.5 0 0 0 12 0', accent, 1.9);
      break;
    case 'person':
      body =
        s('M -5 -10 A 5.5 5.5 0 1 0 6 -10 A 5.5 5.5 0 1 0 -5 -10', ink, 2.1, tint) +
        s('M 0 -4 L 0 6 M -10 1 L 10 1 M 0 6 L -7 14 M 0 6 L 7 14', ink, 2.2);
      break;
    case 'cycle':
      body =
        s('M -10 -6 A 12 12 0 0 1 11 -4', accent, 2.2) +
        s('M 8 -9 L 12 -4 L 6 -2', accent, 2.1) +
        s('M 10 6 A 12 12 0 0 1 -11 4', ink, 2.2) +
        s('M -8 9 L -12 4 L -6 2', ink, 2.1);
      break;
    case 'book':
      body =
        s('M 0 -9 Q -8 -13 -16 -9 L -16 10 Q -8 6 0 10 Q 8 6 16 10 L 16 -9 Q 8 -13 0 -9 Z', ink, 2.0, tint) +
        s('M 0 -9 L 0 10', accent, 2.0);
      break;
    case 'flask':
      body =
        s('M -5 -13 L 5 -13 M -3 -13 L -3 -4 L -13 12 L 13 12 L 3 -4 L 3 -13', ink, 2.1, tint) +
        s('M -8 5 L 8 5', accent, 2.2) +
        `<circle class="oc-sk-fill" cx="-2" cy="8.5" r="1.7" fill="${accent}" /><circle class="oc-sk-fill" cx="3" cy="9" r="1.4" fill="${accent}" />`;
      break;
    case 'rocket':
      body =
        s('M 0 -15 C 8 -8 8 3 5 9 L -5 9 C -8 3 -8 -8 0 -15 Z', ink, 2.1, tint) +
        s('M -6 3 L -13 10 L -5 9 M 6 3 L 13 10 L 5 9', accent, 2.0) +
        `<circle class="oc-sk-fill" cx="0" cy="-3" r="2.6" fill="${accent}" />`;
      break;
    case 'eye':
      body =
        s('M -16 0 Q 0 -12 16 0 Q 0 12 -16 0 Z', ink, 2.1, tint) +
        s('M -5 0 A 5 5 0 1 0 5 0 A 5 5 0 1 0 -5 0', accent, 2.1) +
        `<circle class="oc-sk-fill" cx="0" cy="0" r="2" fill="${ink}" />`;
      break;
    case 'spark':
    default:
      body =
        s('M -7 -2 A 8 8 0 1 1 7 -2 C 7 3 4 5 4 8 L -4 8 C -4 5 -7 3 -7 -2 Z', ink, 2.1, tint) +
        s('M -3 12 L 3 12', ink, 2.1) +
        s('M 0 -15 L 0 -12 M -13 -6 L -10 -5 M 13 -6 L 10 -5', accent, 2.0);
      break;
  }

  return `<g transform="translate(${f1(cx)}, ${f1(cy)})">${body}</g>`;
}

function renderPenCursor(x: number, y: number, accent: string, ink: string): string {
  return `<g class="oc-sk-pen-pos" transform="translate(${f1(x)}, ${f1(y)})" aria-hidden="true">
    <g class="oc-sk-pen">
      <path d="M 0 0 L 6 -16 L 14 -12 L 4 2 Z" fill="${accent}" stroke="${ink}" stroke-width="1.6" stroke-linejoin="round" />
      <path d="M 0 0 L 2 -4 L 5 -2 Z" fill="${ink}" />
    </g>
  </g>`;
}

function totalItemCount(spec: SketchBoardSpec): number {
  const beats = spec.beats?.length ?? 0;
  const rows = spec.table?.rows.length ?? 0;
  const splitItems = spec.split ? 2 : 0;
  return Math.max(1, beats + rows + splitItems);
}

/**
 * Pure, deterministic, Node-testable SVG renderer for SketchBoardSpec (Little Bit Better style).
 * Sized at W = 540 so that inside a ~540-600px drawer every label renders at ~1:1 CSS pixel scale (>= 12 CSS px).
 */
export function renderSketchBoardSvg(spec: SketchBoardSpec, options: SketchRenderOptions = {}): string {
  const theme = options.theme ?? 'light';
  const pal = getPalette(theme);
  const W = 540;
  const pad = 20;
  const innerW = W - pad * 2;
  const total = totalItemCount(spec);
  const revealed = options.revealedCount === undefined ? total : Math.max(1, Math.min(total, options.revealedCount));
  const activeIdx = options.activeIndex ?? null;
  const animIdx = options.animateIndex ?? null;

  let cursorY = 26;
  const layers: string[] = [];

  // 1. Hand-drawn header banner + highlighter swipe under title (multi-line safe)
  const titleText = escapeSketchXml(spec.title);
  const titleHeaderLines = wrapLines(spec.title, 34, 2);
  const firstTitleLine = titleHeaderLines[0] ?? spec.title;
  const titleW = Math.min(innerW - 8, Math.max(150, firstTitleLine.length * 11.4 + 22));
  const titleLineH = 26;
  const underlineY = cursorY + (titleHeaderLines.length - 1) * titleLineH + 27;
  layers.push(`
    <g class="oc-sk-header">
      <rect class="oc-sk-hl" x="${pad - 4}" y="${cursorY + 9}" width="${f1(titleW)}" height="14" rx="4" fill="${pal.highlightYellow}" />
      ${titleHeaderLines
        .map(
          (line, li) =>
            `<text x="${pad}" y="${f1(cursorY + 20 + li * titleLineH)}" font-size="21" font-weight="800" fill="${pal.ink}" letter-spacing="-0.01em">${escapeSketchXml(line)}</text>`,
        )
        .join('')}
      <path class="oc-sk-stroke" pathLength="100" d="${sketchLinePath(pad, underlineY, pad + titleW, underlineY, `title:${spec.title}`, 1.4)}" fill="none" stroke="${pal.ink}" stroke-width="2" stroke-linecap="round" opacity="0.65" />
    </g>
  `);
  cursorY = underlineY + 12;
  if (spec.subtitle) {
    const subLines = wrapLines(spec.subtitle, 62, 3);
    layers.push(
      subLines
        .map(
          (line, li) =>
            `<text x="${pad}" y="${f1(cursorY + 10 + li * 18)}" font-size="13.5" font-weight="500" font-family="-apple-system, BlinkMacSystemFont, 'Inter', sans-serif" fill="${pal.muted}">${escapeSketchXml(line)}</text>`,
        )
        .join(''),
    );
    cursorY += subLines.length * 18 + 14;
  } else {
    cursorY += 8;
  }

  let itemCursor = 0;
  let lastPenPos: { x: number; y: number; color: string } | null = null;
  const targetPenIdx = animIdx !== null ? animIdx : activeIdx !== null ? activeIdx : revealed - 1;

  // 2. Story / Canvas Beats — expressive full-width storyboard cards with dynamic heights (ZERO truncation!)
  if (spec.beats && spec.beats.length > 0) {
    const beats = spec.beats;
    const cardW = innerW;
    const textX = pad + 74;
    const textMaxW = cardW - 90;

    interface BeatLayout {
      x: number;
      y: number;
      w: number;
      h: number;
      titleLines: string[];
      captionLines: string[];
      hlLines: string[];
    }

    const layouts: BeatLayout[] = [];
    let flowY = cursorY;

    for (let i = 0; i < beats.length; i++) {
      const beat = beats[i]!;
      const titleLines = wrapLines(beat.title, 36, 3);
      const captionLines = beat.caption ? wrapLines(beat.caption, 54, 8) : [];
      const hlLines = beat.highlight ? wrapLines(beat.highlight, 46, 2) : [];

      const topPad = 24;
      const titleBlockH = titleLines.length * 21;
      const captionBlockH = captionLines.length > 0 ? 6 + captionLines.length * 18 : 0;
      const hlBlockH = hlLines.length > 0 ? 10 + hlLines.length * 18 + 8 : 0;
      const cardH = Math.max(88, topPad + titleBlockH + captionBlockH + hlBlockH + 14);

      layouts.push({ x: pad, y: flowY, w: cardW, h: cardH, titleLines, captionLines, hlLines });
      const arrowLines = beat.arrowLabel ? wrapLines(beat.arrowLabel, 46, 3) : [];
      const arrowGap = arrowLines.length > 1 ? 26 + arrowLines.length * 16 : 38;
      flowY += cardH + (i < beats.length - 1 ? arrowGap : 0);
    }

    // Vertical hand-drawn curved arrows between consecutive visible beats
    for (let i = 0; i < beats.length - 1; i++) {
      const targetItemIdx = itemCursor + i + 1;
      if (targetItemIdx >= revealed) continue;
      const a = layouts[i]!;
      const b = layouts[i + 1]!;
      const ax1 = W / 2;
      const ay1 = a.y + a.h + 3;
      const ax2 = W / 2;
      const ay2 = b.y - 5;
      const { shaft, head } = sketchArrowPath(ax1, ay1, ax2, ay2, `arrow:${beats[i]!.id}->${beats[i + 1]!.id}`);
      const animCls = animIdx === null || animIdx === targetItemIdx ? 'oc-sketch-anim' : '';
      const rawLabel = beats[i]!.arrowLabel;
      const labelLines = rawLabel ? wrapLines(rawLabel, 46, 3) : [];
      const lx = W / 2;
      const ly = (ay1 + ay2) / 2;
      const maxLabelChars = labelLines.length > 0 ? Math.max(...labelLines.map((l) => l.length)) : 0;
      const pillW = labelLines.length > 0 ? Math.min(innerW - 24, Math.max(64, maxLabelChars * 7.2 + 22)) : 0;
      const pillH = labelLines.length > 0 ? labelLines.length * 15 + 7 : 0;
      const pillY = ly - pillH / 2;
      layers.push(`
        <g class="${animCls}">
          <path class="oc-sk-stroke" pathLength="100" d="${shaft}" fill="none" stroke="${pal.ink}" stroke-width="2.2" stroke-linecap="round" />
          <path class="oc-sk-stroke" pathLength="100" d="${head}" fill="none" stroke="${pal.ink}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
          ${
            labelLines.length > 0
              ? `<g class="oc-sk-fill">
                  <rect x="${f1(lx - pillW / 2)}" y="${f1(pillY)}" width="${f1(pillW)}" height="${f1(pillH)}" rx="10" fill="${pal.paper}" stroke="${pal.ink}" stroke-width="1.3" />
                  ${labelLines
                    .map(
                      (line, li) =>
                        `<text x="${f1(lx)}" y="${f1(pillY + 14.5 + li * 15)}" text-anchor="middle" font-size="12" font-weight="700" font-family="-apple-system, BlinkMacSystemFont, 'Inter', sans-serif" fill="${pal.ink}">${escapeSketchXml(line)}</text>`,
                    )
                    .join('')}
                </g>`
              : ''
          }
        </g>
      `);
    }

    // Storyboard Cards
    let maxVisibleY = cursorY;
    for (let i = 0; i < beats.length; i++) {
      const idx = itemCursor + i;
      if (idx >= revealed) continue;
      const beat = beats[i]!;
      const box = layouts[i]!;
      maxVisibleY = Math.max(maxVisibleY, box.y + box.h);
      const acc = pal.accents[beat.accent ?? (['blue', 'teal', 'amber', 'violet', 'coral'][i % 5] as SketchAccent)];
      const isFocused = activeIdx === idx;
      const isDimmed = activeIdx !== null && activeIdx !== idx;
      const shouldAnim = animIdx === null || animIdx === idx;

      const boxPath = sketchRectPath(box.x, box.y, box.w, box.h, `beat:${beat.id}`, 1.5);
      const iconCx = box.x + 38;
      const iconCy = box.y + Math.min(46, box.h * 0.48);
      const titleY = box.y + 30;
      const captionStartY = titleY + box.titleLines.length * 21 + 4;
      const hlStartY =
        captionStartY + (box.captionLines.length > 0 ? box.captionLines.length * 18 + 8 : 4);

      const hlSvg =
        box.hlLines.length > 0
          ? (() => {
              const maxLineLen = Math.max(...box.hlLines.map((l) => l.length));
              const hlW = Math.min(textMaxW, Math.max(84, maxLineLen * 7.1 + 18));
              const hlH = box.hlLines.length * 18 + 6;
              return `<g class="oc-sk-fill">
                <rect class="oc-sk-hl" x="${f1(textX - 4)}" y="${f1(hlStartY - 13)}" width="${f1(hlW)}" height="${f1(hlH)}" rx="5" fill="${acc.hl}" />
                ${box.hlLines
                  .map(
                    (line, li) =>
                      `<text x="${f1(textX + 4)}" y="${f1(hlStartY + 1 + li * 18)}" font-size="12.5" font-weight="700" font-family="-apple-system, BlinkMacSystemFont, 'Inter', sans-serif" fill="${acc.badgeText}">${escapeSketchXml(line)}</text>`,
                  )
                  .join('')}
              </g>`;
            })()
          : '';

      const badgeLabel = beat.badge ? escapeSketchXml(beat.badge) : `#${i + 1}`;
      const badgeW = Math.max(30, badgeLabel.length * 7.4 + 16);

      layers.push(`
        <g data-sketch-beat="${escapeSketchXml(beat.id)}" data-sketch-index="${idx}"${isFocused ? ' data-focused="true"' : ''} class="${shouldAnim ? 'oc-sketch-anim' : ''}" opacity="${isDimmed ? '0.9' : '1'}">
          <path class="oc-sk-fill" d="${boxPath}" fill="${pal.cardFill}" />
          ${isFocused ? `<path class="oc-sk-fill" d="${boxPath}" fill="${acc.tint}" opacity="0.32" />` : ''}
          <path class="oc-sk-stroke" pathLength="100" d="${boxPath}" fill="none" stroke="${isFocused ? acc.stroke : pal.ink}" stroke-width="${isFocused ? 3.0 : 2.1}" stroke-linecap="round" stroke-linejoin="round" />
          <rect class="oc-sk-fill" x="${f1(box.x + box.w - badgeW - 12)}" y="${f1(box.y - 10)}" width="${f1(badgeW)}" height="21" rx="10" fill="${acc.tint}" stroke="${acc.stroke}" stroke-width="1.6" />
          <text class="oc-sk-fill" x="${f1(box.x + box.w - badgeW / 2 - 12)}" y="${f1(box.y + 4.5)}" text-anchor="middle" font-size="11.5" font-weight="800" font-family="-apple-system, BlinkMacSystemFont, 'Inter', sans-serif" fill="${acc.badgeText}">${badgeLabel}</text>
          ${renderDoodleIcon(beat.icon, iconCx, iconCy, acc.stroke, pal.ink, acc.tint)}
          ${box.titleLines
            .map(
              (line, li) =>
                `<text class="oc-sk-fill" x="${f1(textX)}" y="${f1(titleY + li * 21)}" font-size="16.5" font-weight="800" fill="${pal.ink}">${escapeSketchXml(line)}</text>`,
            )
            .join('')}
          ${box.captionLines
            .map(
              (line, li) =>
                `<text class="oc-sk-fill" x="${f1(textX)}" y="${f1(captionStartY + li * 18)}" font-size="13.5" font-weight="500" font-family="-apple-system, BlinkMacSystemFont, 'Inter', sans-serif" fill="${pal.muted}">${escapeSketchXml(line)}</text>`,
            )
            .join('')}
          ${hlSvg}
        </g>
      `);

      if (idx === targetPenIdx) {
        lastPenPos = { x: box.x + box.w - 22, y: box.y + box.h - 14, color: acc.stroke };
      }
    }

    cursorY = maxVisibleY + 22;
    itemCursor += beats.length;
  }

  // 3. Hand-Drawn Comparison / Matrix Table — proportional columns + dynamic row heights (ZERO truncation!)
  if (spec.table) {
    const tbl = spec.table;
    const tblW = innerW;
    const cols = tbl.headers.length;
    const visibleRows = tbl.rows.filter((_, ri) => itemCursor + ri < revealed);
    const hasAnyBadge = visibleRows.some((r) => Boolean(r.badge));
    const badgeColW = hasAnyBadge ? 30 : 0;
    const usableTblW = tblW - badgeColW;

    // Weight columns by content length & longest single word so headers/col-0 stay whole without crossing
    const colWeights = tbl.headers.map((h, ci) => {
      let maxLen = h.length;
      let longestWord = Math.max(0, ...h.split(/\s+/).map((w) => w.length));
      for (const r of tbl.rows) {
        const cell = r.cells[ci] ?? '';
        maxLen = Math.max(maxLen, cell.length);
        for (const w of cell.split(/\s+/)) {
          if (w.length > longestWord) longestWord = w.length;
        }
      }
      const wordFloor = Math.min(22, longestWord * 1.55);
      return Math.max(12, wordFloor, Math.min(48, maxLen));
    });
    const totalWeight = colWeights.reduce((a, b) => a + b, 0) || cols;
    const minColW = Math.floor(usableTblW * 0.17);
    const rawWidths = colWeights.map((w) => Math.max(minColW, (w / totalWeight) * usableTblW));
    const rawSum = rawWidths.reduce((a, b) => a + b, 0);
    const colWidths = rawWidths.map((w) => (w / rawSum) * usableTblW);
    const colXs: number[] = [];
    let accX = pad;
    for (let c = 0; c < cols; c++) {
      colXs.push(accX);
      accX += colWidths[c]!;
    }

    // Wrap headers dynamically with bold-safe char width so headers never cross dividers
    const headerWrapped = tbl.headers.map((h, ci) => {
      const chars = Math.max(9, Math.floor((colWidths[ci]! - 18) / 8.0));
      return wrapLines(h, chars, 4);
    });
    const maxHeaderLines = Math.max(1, ...headerWrapped.map((ls) => ls.length));
    const headerH = Math.max(38, maxHeaderLines * 17 + 16);

    // Pre-wrap every visible row cell with bold-aware width & generous maxLines (ZERO crossing & ZERO clipping!)
    const rowLayouts = visibleRows.map((row) => {
      const cellLines = row.cells.map((cell, ci) => {
        const isBold = ci === 0 || Boolean(row.highlight);
        const pxPerChar = isBold ? 7.8 : 7.1;
        const chars = Math.max(9, Math.floor((colWidths[ci]! - 18) / pxPerChar));
        return wrapLines(cell, chars, 10);
      });
      const maxLines = Math.max(1, ...cellLines.map((ls) => ls.length));
      const rowH = Math.max(40, maxLines * 17 + 18);
      return { row, cellLines, rowH };
    });

    const bodyH = rowLayouts.reduce((sum, rl) => sum + rl.rowH, 0);
    const tblH = headerH + Math.max(38, bodyH);

    const framePath = sketchRectPath(pad, cursorY, tblW, tblH, `table:${spec.title}`, 1.4);
    layers.push(`
      <g class="oc-sketch-anim">
        <path class="oc-sk-fill" d="${framePath}" fill="${pal.cardFill}" />
        <rect class="oc-sk-fill" x="${pad + 2}" y="${cursorY + 2}" width="${f1(tblW - 4)}" height="${headerH - 2}" rx="8" fill="${pal.tableHeaderFill}" />
        <path class="oc-sk-stroke" pathLength="100" d="${framePath}" fill="none" stroke="${pal.ink}" stroke-width="2.2" />
        <path class="oc-sk-stroke" pathLength="100" d="${sketchLinePath(pad + 2, cursorY + headerH, pad + tblW - 2, cursorY + headerH, `tbl-hdr:${spec.title}`, 1.2)}" fill="none" stroke="${pal.ink}" stroke-width="2" />
      </g>
    `);

    // Column headers + vertical hand-drawn dividers
    for (let c = 0; c < cols; c++) {
      const cx = colXs[c]!;
      if (c > 0) {
        layers.push(
          `<path class="oc-sk-stroke" pathLength="100" d="${sketchLinePath(cx, cursorY + 4, cx, cursorY + tblH - 4, `col:${c}`, 1.0)}" fill="none" stroke="${pal.ink}" stroke-width="1.3" opacity="0.35" />`,
        );
      }
      const hLines = headerWrapped[c]!;
      const startY = cursorY + (headerH - (hLines.length - 1) * 17) / 2 + 4;
      layers.push(
        hLines
          .map(
            (line, li) =>
              `<text x="${f1(cx + 8)}" y="${f1(startY + li * 17)}" font-size="13" font-weight="800" font-family="-apple-system, BlinkMacSystemFont, 'Inter', sans-serif" fill="${pal.ink}">${escapeSketchXml(line)}</text>`,
          )
          .join(''),
      );
    }

    // Table rows
    let ry = cursorY + headerH;
    for (let ri = 0; ri < rowLayouts.length; ri++) {
      const idx = itemCursor + ri;
      const { row, cellLines, rowH } = rowLayouts[ri]!;
      const isFocused = activeIdx === idx;
      const shouldAnim = animIdx === null || animIdx === idx;
      const rowFill = row.highlight
        ? pal.highlightYellow
        : ri % 2 === 1
          ? pal.tableAltFill
          : 'transparent';

      const badgeMark = (() => {
        if (!hasAnyBadge || !row.badge) return '';
        const bx = pad + tblW - badgeColW / 2 - 2;
        const by = ry + rowH / 2;
        if (row.badge === 'check') {
          return `<path class="oc-sk-stroke" pathLength="100" d="M ${f1(bx - 6)} ${f1(by)} L ${f1(bx - 1)} ${f1(by + 5)} L ${f1(bx + 7)} ${f1(by - 5)}" fill="none" stroke="${pal.accents.teal.stroke}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" />`;
        }
        if (row.badge === 'cross') {
          return `<path class="oc-sk-stroke" pathLength="100" d="M ${f1(bx - 5)} ${f1(by - 5)} L ${f1(bx + 5)} ${f1(by + 5)} M ${f1(bx + 5)} ${f1(by - 5)} L ${f1(bx - 5)} ${f1(by + 5)}" fill="none" stroke="${pal.accents.coral.stroke}" stroke-width="2.4" stroke-linecap="round" />`;
        }
        if (row.badge === 'warn') {
          return `<text x="${f1(bx)}" y="${f1(by + 5)}" text-anchor="middle" font-size="16" font-weight="800" fill="${pal.accents.amber.stroke}">!</text>`;
        }
        if (row.badge === 'star') {
          return `<text x="${f1(bx)}" y="${f1(by + 5)}" text-anchor="middle" font-size="16" font-weight="800" fill="${pal.accents.blue.stroke}">★</text>`;
        }
        return '';
      })();

      layers.push(`
        <g data-sketch-row="${escapeSketchXml(row.id)}" data-sketch-index="${idx}"${isFocused ? ' data-focused="true"' : ''} class="${shouldAnim ? 'oc-sketch-anim' : ''}">
          ${rowFill !== 'transparent' ? `<rect class="oc-sk-fill" x="${pad + 3}" y="${f1(ry + 2)}" width="${f1(tblW - 6)}" height="${f1(rowH - 4)}" rx="5" fill="${rowFill}" />` : ''}
          ${ri > 0 ? `<path class="oc-sk-stroke" pathLength="100" d="${sketchLinePath(pad + 6, ry, pad + tblW - 6, ry, `rowline:${row.id}`, 1.0)}" fill="none" stroke="${pal.ink}" stroke-width="1.2" opacity="0.28" />` : ''}
          ${cellLines
            .map((lines, ci) => {
              const cx = colXs[ci]! + 8;
              const baseY = ry + 20;
              return lines
                .map(
                  (line, li) =>
                    `<text class="oc-sk-fill" x="${f1(cx)}" y="${f1(baseY + li * 17)}" font-size="12.5" font-weight="${ci === 0 || row.highlight ? '700' : '500'}" font-family="-apple-system, BlinkMacSystemFont, 'Inter', sans-serif" fill="${pal.ink}">${escapeSketchXml(line)}</text>`,
                )
                .join('');
            })
            .join('')}
          ${badgeMark}
        </g>
      `);

      if (idx === targetPenIdx) {
        lastPenPos = { x: pad + tblW - 20, y: ry + rowH - 12, color: pal.accents.blue.stroke };
      }
      ry += rowH;
    }

    cursorY += tblH + 20;
    itemCursor += tbl.rows.length;
  }

  // 4. Before / After or Left VS Right Split Board — multi-line bullets (ZERO 40-char truncation!)
  if (spec.split) {
    const sp = spec.split;
    const gap = 28;
    const colW = (innerW - gap) / 2;
    const titleChars = Math.max(12, Math.floor((colW - 66) / 8.8));
    const bulletChars = Math.max(16, Math.floor((colW - 44) / 6.9));

    const leftTitleLines = wrapLines(sp.leftTitle, titleChars, 2);
    const rightTitleLines = wrapLines(sp.rightTitle, titleChars, 2);
    const headerZoneH = Math.max(58, Math.max(leftTitleLines.length, rightTitleLines.length) * 20 + 28);

    const wrapPoints = (pts: string[]) => pts.map((pt) => wrapLines(pt, bulletChars, 6));
    const leftWrapped = wrapPoints(sp.leftPoints);
    const rightWrapped = wrapPoints(sp.rightPoints);

    const calcPointsH = (wrapped: string[][]) =>
      wrapped.reduce((acc, lines) => acc + lines.length * 17 + 10, 0);

    const panelH = headerZoneH + 16 + Math.max(calcPointsH(leftWrapped), calcPointsH(rightWrapped)) + 14;
    const leftIdx = itemCursor;
    const rightIdx = itemCursor + 1;

    const renderSide = (
      side: 'left' | 'right',
      idx: number,
      x: number,
      titleLines: string[],
      icon: SketchIcon | undefined,
      wrappedPts: string[][],
      acc: SketchPalette['accents'][SketchAccent],
    ) => {
      if (idx >= revealed) return;
      const shouldAnim = animIdx === null || animIdx === idx;
      const boxPath = sketchRectPath(x, cursorY, colW, panelH, `split:${side}:${titleLines.join(' ')}`, 1.5);
      let ptY = cursorY + headerZoneH + 18;
      const ptsSvg = wrappedPts
        .map((lines) => {
          const y0 = ptY;
          ptY += lines.length * 17 + 10;
          return `<g class="oc-sk-fill">
            <circle cx="${f1(x + 18)}" cy="${f1(y0 - 4)}" r="3.5" fill="${acc.stroke}" />
            ${lines
              .map(
                (line, li) =>
                  `<text x="${f1(x + 29)}" y="${f1(y0 + li * 17)}" font-size="12.5" font-weight="500" font-family="-apple-system, BlinkMacSystemFont, 'Inter', sans-serif" fill="${pal.ink}">${escapeSketchXml(line)}</text>`,
              )
              .join('')}
          </g>`;
        })
        .join('');

      layers.push(`
        <g data-sketch-split="${side}" data-sketch-index="${idx}" class="${shouldAnim ? 'oc-sketch-anim' : ''}">
          <path class="oc-sk-fill" d="${boxPath}" fill="${pal.cardFill}" />
          <path class="oc-sk-stroke" pathLength="100" d="${boxPath}" fill="none" stroke="${acc.stroke}" stroke-width="2.4" />
          ${renderDoodleIcon(icon ?? (side === 'left' ? 'cross' : 'check'), x + 30, cursorY + 32, acc.stroke, pal.ink, acc.tint)}
          ${titleLines
            .map(
              (line, li) =>
                `<text class="oc-sk-fill" x="${f1(x + 56)}" y="${f1(cursorY + 30 + li * 20)}" font-size="15.5" font-weight="800" fill="${pal.ink}">${escapeSketchXml(line)}</text>`,
            )
            .join('')}
          <path class="oc-sk-stroke" pathLength="100" d="${sketchLinePath(x + 12, cursorY + headerZoneH, x + colW - 12, cursorY + headerZoneH, `split-div:${side}`, 1.1)}" fill="none" stroke="${acc.stroke}" stroke-width="1.5" opacity="0.5" />
          ${ptsSvg}
        </g>
      `);
      if (idx === targetPenIdx) {
        lastPenPos = { x: x + colW - 20, y: cursorY + panelH - 14, color: acc.stroke };
      }
    };

    renderSide('left', leftIdx, pad, leftTitleLines, sp.leftIcon, leftWrapped, pal.accents.coral);
    renderSide('right', rightIdx, pad + colW + gap, rightTitleLines, sp.rightIcon, rightWrapped, pal.accents.teal);

    // VS badge in center
    const vsCx = W / 2;
    const vsCy = cursorY + Math.min(panelH / 2, headerZoneH + 40);
    layers.push(`
      <g class="oc-sk-fill">
        <circle cx="${f1(vsCx)}" cy="${f1(vsCy)}" r="16" fill="${pal.paper}" stroke="${pal.ink}" stroke-width="2.1" />
        <text x="${f1(vsCx)}" y="${f1(vsCy + 5)}" text-anchor="middle" font-size="13" font-weight="900" fill="${pal.ink}">VS</text>
      </g>
    `);
    cursorY += panelH + 18;

    if (sp.verdict) {
      const vLines = wrapLines(sp.verdict, 56, 4);
      const vh = 22 + vLines.length * 19;
      const vPath = sketchRectPath(pad, cursorY, innerW, vh, `verdict:${sp.verdict}`, 1.4);
      layers.push(`
        <g class="oc-sketch-anim">
          <path class="oc-sk-fill" d="${vPath}" fill="${pal.calloutFill}" />
          <path class="oc-sk-stroke" pathLength="100" d="${vPath}" fill="none" stroke="${pal.calloutStroke}" stroke-width="2" />
          ${vLines
            .map(
              (line, li) =>
                `<text class="oc-sk-fill" x="${pad + 14}" y="${f1(cursorY + 23 + li * 19)}" font-size="13.5" font-weight="700" font-family="-apple-system, BlinkMacSystemFont, 'Inter', sans-serif" fill="${pal.ink}">${escapeSketchXml(line)}</text>`,
            )
            .join('')}
        </g>
      `);
      cursorY += vh + 16;
    }
    itemCursor += 2;
  }

  // 5. Sticky-note callout takeaway banner
  if (spec.callout) {
    const cLines = wrapLines(spec.callout, 56, 4);
    const ch = 22 + cLines.length * 19;
    const cPath = sketchRectPath(pad, cursorY, innerW, ch, `callout:${spec.callout}`, 1.4);
    layers.push(`
      <g class="oc-sketch-anim" data-sketch-callout="true">
        <path class="oc-sk-fill" d="${cPath}" fill="${pal.calloutFill}" />
        <path class="oc-sk-stroke" pathLength="100" d="${cPath}" fill="none" stroke="${pal.calloutStroke}" stroke-width="2.1" stroke-dasharray="6 3" />
        ${cLines
          .map(
            (line, li) =>
              `<text class="oc-sk-fill" x="${pad + 14}" y="${f1(cursorY + 23 + li * 19)}" font-size="13.5" font-weight="700" font-family="-apple-system, BlinkMacSystemFont, 'Inter', sans-serif" fill="${pal.ink}">${escapeSketchXml(line)}</text>`,
          )
          .join('')}
      </g>
    `);
    cursorY += ch + 14;
  }

  if (spec.footer) {
    const fLines = wrapLines(spec.footer, 66, 3);
    layers.push(
      fLines
        .map(
          (line, li) =>
            `<text x="${pad}" y="${f1(cursorY + 12 + li * 16)}" font-size="12" font-family="-apple-system, BlinkMacSystemFont, 'Inter', sans-serif" fill="${pal.muted}">${escapeSketchXml(line)}</text>`,
        )
        .join(''),
    );
    cursorY += fLines.length * 16 + 8;
  }

  const totalH = Math.max(200, Math.round(cursorY + 16));

  // Floating pen cursor strictly clamped inside canvas bounds
  if (lastPenPos && revealed <= total) {
    const px = Math.max(pad + 18, Math.min(W - pad - 18, lastPenPos.x));
    const py = Math.max(pad + 24, Math.min(totalH - 12, lastPenPos.y));
    layers.push(renderPenCursor(px, py, lastPenPos.color, pal.ink));
  }

  const patId = `oc_sk_dots_${hashSeed(spec.title).toString(36)}`;

  return `<svg class="oc-sketch-svg" viewBox="0 0 ${W} ${totalH}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${titleText}" data-sketch-layout="${spec.layout}" data-sketch-revealed="${revealed}" data-sketch-total="${total}">
  <title>${titleText}</title>
  <defs>
    <pattern id="${patId}" width="20" height="20" patternUnits="userSpaceOnUse">
      <circle cx="2" cy="2" r="1.15" fill="${pal.dot}" />
    </pattern>
  </defs>
  <rect x="0" y="0" width="${W}" height="${totalH}" rx="14" fill="${pal.paper}" />
  <rect x="0" y="0" width="${W}" height="${totalH}" rx="14" fill="url(#${patId})" />
  ${layers.join('\n')}
</svg>`;
}

function detectTheme(el?: HTMLElement): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'light';
  if (el?.closest?.('[data-theme="dark"], .dark, .oc-wb-theme-dark')) return 'dark';
  if (el?.closest?.('[data-theme="light"]')) return 'light';
  const dt = document.documentElement.dataset.theme;
  if (dt === 'dark' || dt === 'light') return dt;
  if (document.documentElement.classList.contains('dark')) return 'dark';
  return 'light';
}

/**
 * Mounts an interactive, stroke-by-stroke animated Little-Bit-Better SketchBoard into `container`.
 * Supports progressive reveal playback AND live mutation (`addBeat`, `addRow`, `setCallout`) while speaking!
 */
export function mountSketchBoard(
  container: HTMLElement,
  initialSpec: SketchBoardSpec,
  opts?: { startProgressive?: boolean },
): SketchBoardController {
  ensureSketchStyles();

  // Deep clone mutable spec so live addBeat / addRow never mutates caller objects
  const spec: SketchBoardSpec = {
    ...initialSpec,
    ...(initialSpec.beats ? { beats: initialSpec.beats.map((b) => ({ ...b })) } : {}),
    ...(initialSpec.table
      ? {
          table: {
            headers: [...initialSpec.table.headers],
            rows: initialSpec.table.rows.map((r) => ({ ...r, cells: [...r.cells] })),
          },
        }
      : {}),
    ...(initialSpec.split
      ? {
          split: {
            ...initialSpec.split,
            leftPoints: [...initialSpec.split.leftPoints],
            rightPoints: [...initialSpec.split.rightPoints],
          },
        }
      : {}),
  };

  let destroyed = false;
  let total = totalItemCount(spec);
  let revealedCount = opts?.startProgressive && total > 1 ? 1 : total;
  let activeIndex: number | null = null;
  let animateIndex: number | null = opts?.startProgressive ? 0 : null;
  let playTimer: ReturnType<typeof setInterval> | null = null;
  const listeners = new Set<() => void>();

  const root = document.createElement('div');
  root.className = 'oc-sketch-root';

  const stage = document.createElement('div');
  stage.className = 'oc-sketch-stage';

  const captionEl = document.createElement('div');
  captionEl.className = 'oc-sketch-caption';

  const controls = document.createElement('div');
  controls.className = 'oc-sketch-controls';

  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'oc-wb-ctrl-btn';
  prevBtn.textContent = 'Précédent';

  const playBtn = document.createElement('button');
  playBtn.type = 'button';
  playBtn.className = 'oc-wb-ctrl-btn';
  playBtn.textContent = 'Dessiner auto';

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'oc-wb-ctrl-btn';
  nextBtn.textContent = 'Suivant';

  const allBtn = document.createElement('button');
  allBtn.type = 'button';
  allBtn.className = 'oc-wb-ctrl-btn';
  allBtn.textContent = 'Tout voir';

  const replayBtn = document.createElement('button');
  replayBtn.type = 'button';
  replayBtn.className = 'oc-wb-ctrl-btn';
  replayBtn.textContent = 'Rejouer';

  controls.append(prevBtn, playBtn, nextBtn, allBtn, replayBtn);
  root.append(stage, captionEl, controls);
  container.appendChild(root);

  const emit = () => {
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        // ignore listener errors
      }
    }
  };

  const renderNow = () => {
    if (destroyed) return;
    total = totalItemCount(spec);
    revealedCount = Math.max(1, Math.min(total, revealedCount));
    const currentTheme = detectTheme(container);
    root.setAttribute('data-theme', currentTheme);
    stage.innerHTML = renderSketchBoardSvg(spec, {
      theme: currentTheme,
      revealedCount,
      activeIndex,
      animateIndex,
    });
    prevBtn.disabled = revealedCount <= 1 && activeIndex === null;
    nextBtn.disabled = revealedCount >= total && (activeIndex === null || activeIndex >= total - 1);
    playBtn.textContent = playTimer !== null ? 'Pause' : 'Dessiner auto';
    playBtn.setAttribute('aria-pressed', playTimer !== null ? 'true' : 'false');

    if (activeIndex !== null && spec.beats && activeIndex < spec.beats.length) {
      const b = spec.beats[activeIndex]!;
      captionEl.textContent = `${activeIndex + 1}/${total} — ${b.title}${b.caption ? ` : ${b.caption}` : ''}`;
    } else if (revealedCount < total) {
      captionEl.textContent = `Dessin en direct (${revealedCount}/${total})…`;
    } else {
      captionEl.textContent = spec.callout ? spec.callout : `${total} éléments dessinés`;
    }
  };

  const pause = () => {
    if (playTimer !== null) {
      clearInterval(playTimer);
      playTimer = null;
    }
    renderNow();
    emit();
  };

  const play = (intervalMs = 1500) => {
    if (destroyed) return;
    if (playTimer !== null) clearInterval(playTimer);
    if (revealedCount >= total) {
      revealedCount = 1;
      animateIndex = 0;
      activeIndex = 0;
      renderNow();
    }
    playTimer = setInterval(() => {
      if (destroyed) {
        pause();
        return;
      }
      if (revealedCount < total) {
        revealedCount += 1;
        animateIndex = revealedCount - 1;
        activeIndex = revealedCount - 1;
        renderNow();
        emit();
      } else {
        activeIndex = null;
        pause();
      }
    }, Math.max(400, Math.min(10000, intervalMs)));
    renderNow();
    emit();
  };

  const focus = (index: number | null) => {
    if (destroyed) return;
    if (index === null) {
      activeIndex = null;
      animateIndex = null;
    } else {
      const clamped = Math.max(0, Math.min(total - 1, index));
      if (revealedCount < clamped + 1) revealedCount = clamped + 1;
      activeIndex = clamped;
      animateIndex = clamped;
    }
    renderNow();
    emit();
  };

  const next = () => {
    if (destroyed) return;
    if (revealedCount < total) {
      revealedCount += 1;
      activeIndex = revealedCount - 1;
      animateIndex = revealedCount - 1;
    } else if (activeIndex === null) {
      activeIndex = 0;
      animateIndex = 0;
    } else if (activeIndex < total - 1) {
      activeIndex += 1;
      animateIndex = activeIndex;
    }
    renderNow();
    emit();
  };

  const prev = () => {
    if (destroyed) return;
    if (activeIndex !== null && activeIndex > 0) {
      activeIndex -= 1;
      animateIndex = activeIndex;
    } else if (revealedCount > 1) {
      revealedCount -= 1;
      activeIndex = revealedCount - 1;
      animateIndex = activeIndex;
    }
    renderNow();
    emit();
  };

  const revealAll = () => {
    if (destroyed) return;
    if (playTimer !== null) {
      clearInterval(playTimer);
      playTimer = null;
    }
    revealedCount = total;
    activeIndex = null;
    animateIndex = null;
    renderNow();
    emit();
  };

  const replay = () => {
    if (destroyed) return;
    revealedCount = 1;
    activeIndex = 0;
    animateIndex = 0;
    play(1350);
  };

  const addBeat = (beat: SketchBeat): boolean => {
    if (destroyed) return false;
    if (!spec.beats) spec.beats = [];
    if (spec.beats.length >= 8) return false;
    if (spec.beats.some((b) => b.id === beat.id)) return false;
    spec.beats.push({ ...beat });
    total = totalItemCount(spec);
    revealedCount = total;
    const newIdx = spec.beats.length - 1;
    activeIndex = newIdx;
    animateIndex = newIdx;
    renderNow();
    emit();
    return true;
  };

  const addRow = (cells: string[], badge?: SketchTableRow['badge'], highlight?: boolean): boolean => {
    if (destroyed) return false;
    if (!spec.table) {
      spec.table = { headers: cells.map((_, i) => `Col ${i + 1}`), rows: [] };
    }
    if (spec.table.rows.length >= 10) return false;
    if (cells.length !== spec.table.headers.length) return false;
    const id = `r${spec.table.rows.length + 1}`;
    spec.table.rows.push({
      id,
      cells: [...cells],
      ...(badge ? { badge } : {}),
      ...(highlight !== undefined ? { highlight } : {}),
    });
    total = totalItemCount(spec);
    revealedCount = total;
    const newIdx = (spec.beats?.length ?? 0) + spec.table.rows.length - 1;
    activeIndex = newIdx;
    animateIndex = newIdx;
    renderNow();
    emit();
    return true;
  };

  const setCallout = (text: string) => {
    if (destroyed) return;
    spec.callout = text.trim();
    animateIndex = null;
    renderNow();
    emit();
  };

  prevBtn.addEventListener('click', () => {
    if (playTimer !== null) pause();
    prev();
  });
  nextBtn.addEventListener('click', () => {
    if (playTimer !== null) pause();
    next();
  });
  playBtn.addEventListener('click', () => {
    if (playTimer !== null) pause();
    else play();
  });
  allBtn.addEventListener('click', () => revealAll());
  replayBtn.addEventListener('click', () => replay());

  let themeObserver: MutationObserver | null = null;
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    themeObserver = new MutationObserver(() => {
      animateIndex = -1;
      renderNow();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    });
  }

  renderNow();
  if (opts?.startProgressive && total > 1) {
    play(1500);
  }

  return {
    focus,
    next,
    prev,
    play,
    pause,
    replay,
    revealAll,
    addBeat,
    addRow,
    setCallout,
    getSpec: () => spec,
    getManifest: () => ({
      kind: 'sketch',
      layout: spec.layout,
      beats: (spec.beats ?? []).map((b) => ({ id: b.id, title: b.title })),
      rowCount: spec.table?.rows.length ?? 0,
      activeIndex,
      revealedCount,
      playing: playTimer !== null,
    }),
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy: () => {
      destroyed = true;
      if (playTimer !== null) {
        clearInterval(playTimer);
        playTimer = null;
      }
      themeObserver?.disconnect();
      listeners.clear();
      root.remove();
    },
  };
}
