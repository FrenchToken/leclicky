import {
  VISUAL_LIMITS,
  validateAnimatedFlowSpec,
  validateSandboxSpec,
  validateScene3DSpec,
  validateSketchBoardSpec,
  validateVisualCommand,
  type ControlResult,
  type InkCommand,
  type SandboxSpec,
  type SketchBoardSpec,
  type Scene3DCameraState,
  type VisualArtifact,
  type VisualCommand,
  type VisualManifest,
  type VisualSnapshot,
  type WhiteboardVisualPort,
} from '@leclicky/core/visual';
import {
  mountAnimatedFlow,
  type AnimatedFlowController,
  type AnimatedFlowSpec,
} from './animated-diagram.js';
import {
  mountInteractiveScene3D,
  type Scene3DController,
  type Scene3DSpec,
} from './scene-3d.js';
import {
  mountInteractiveSandbox,
  type SandboxController,
} from './sandbox.js';
import {
  mountSketchBoard,
  type SketchBoardController,
} from './sketch-board.js';

// Responsive "Page blanche" (Whiteboard) for PC (split right paper drawer >= 768px)
// and iPhone/Mobile (touch slide-up bottom sheet < 768px).
// Includes a strict SVG/HTML allowlist sanitizer and animated clinical drawing primitives.

export interface WhiteboardGaugeSpec {
  title: string;
  value: number;
  unit: string;
  min: number;
  max: number;
  targetMin?: number;
  targetMax?: number;
  caption?: string;
}

export interface WhiteboardScheduleSlot {
  time: string;
  label: string;
  dose: string;
  note?: string;
  accent?: 'ember' | 'teal' | 'amber' | 'slate';
}

export interface WhiteboardScheduleSpec {
  title: string;
  subtitle?: string;
  slots: WhiteboardScheduleSlot[];
}

export interface WhiteboardStepItem {
  title: string;
  detail: string;
  tag?: string;
}

export interface WhiteboardStepsSpec {
  title: string;
  subtitle?: string;
  steps: WhiteboardStepItem[];
}

export interface WhiteboardDiagramSpec {
  title: string;
  subtitle?: string;
  svg: string;
  caption?: string;
}

export type WhiteboardBlock =
  | { id: string; kind: 'gauge'; spec: WhiteboardGaugeSpec }
  | { id: string; kind: 'schedule'; spec: WhiteboardScheduleSpec }
  | { id: string; kind: 'steps'; spec: WhiteboardStepsSpec }
  | { id: string; kind: 'diagram'; spec: WhiteboardDiagramSpec }
  | { id: string; kind: 'animated-flow'; spec: AnimatedFlowSpec }
  | { id: string; kind: 'scene-3d'; spec: Scene3DSpec }
  | { id: string; kind: 'sketch'; spec: SketchBoardSpec }
  | { id: string; kind: 'sandbox'; spec: SandboxSpec }
  | { id: string; kind: 'pending'; spec: { title: string; firstFact: string; generation: number } };

const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'g',
  'path',
  'circle',
  'ellipse',
  'rect',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'defs',
  'marker',
  'lineargradient',
  'radialgradient',
  'stop',
  'title',
]);

const FORBIDDEN_CONTAINER_TAGS = [
  'script',
  'iframe',
  'object',
  'embed',
  'foreignobject',
  'style',
  'link',
  'meta',
  'base',
  'form',
  'input',
  'textarea',
  'button',
  'audio',
  'video',
];

const ALLOWED_SVG_ATTRS = new Set([
  'viewbox',
  'width',
  'height',
  'xmlns',
  'd',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'dx',
  'dy',
  'points',
  'fill',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-opacity',
  'opacity',
  'transform',
  'font-size',
  'font-weight',
  'font-family',
  'text-anchor',
  'dominant-baseline',
  'id',
  'offset',
  'stop-color',
  'stop-opacity',
  'markerwidth',
  'markerheight',
  'refx',
  'refy',
  'orient',
  'marker-end',
  'marker-start',
  'preserveaspectratio',
]);

export function escapeHtml(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isSafeAttrValue(attr: string, value: string): boolean {
  const lower = value.trim().toLowerCase();
  if (!lower) return true;
  if (lower.includes('javascript:') || lower.includes('vbscript:') || lower.includes('data:text/html')) {
    return false;
  }
  if (lower.includes('expression(')) return false;
  // Allow only local url(#id) references for fills/markers
  if (lower.includes('url(') && !/^url\(\s*#[a-z0-9_-]+\s*\)$/i.test(lower)) {
    return false;
  }
  if (attr === 'href' || attr === 'xlink:href') return false;
  return true;
}

/**
 * Pure allowlist sanitizer for AI-generated SVG diagrams.
 * Safe in both browser and Node (unit-testable without jsdom).
 */
export function sanitizeWhiteboardSvg(rawSvg: string): string {
  let s = String(rawSvg ?? '').trim();
  if (!s) return '';

  // Remove HTML comments & XML processing instructions
  s = s.replace(/<!--[\s\S]*?-->/g, '').replace(/<\?[\s\S]*?\?>/g, '');

  // Strip dangerous container elements along with their contents
  for (const tag of FORBIDDEN_CONTAINER_TAGS) {
    const paired = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi');
    const single = new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi');
    s = s.replace(paired, '').replace(single, '');
  }

  // Filter every remaining tag and attribute against the strict allowlist
  s = s.replace(/<(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)([^>]*)>/g, (_full, closing: string, rawTag: string, rawAttrs: string) => {
    const tag = rawTag.toLowerCase();
    if (!ALLOWED_SVG_TAGS.has(tag)) return '';
    if (closing) return `</${tag}>`;

    const selfClose = /\/\s*$/.test(rawAttrs) ? ' /' : '';
    const cleanedAttrs: string[] = [];
    const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(rawAttrs)) !== null) {
      const attrName = m[1]!.toLowerCase();
      const attrVal = m[2] ?? m[3] ?? m[4] ?? '';
      if (attrName.startsWith('on')) continue;
      if (!ALLOWED_SVG_ATTRS.has(attrName)) continue;
      if (!isSafeAttrValue(attrName, attrVal)) continue;
      cleanedAttrs.push(`${attrName}="${escapeHtml(attrVal)}"`);
    }
    return `<${tag}${cleanedAttrs.length ? ' ' + cleanedAttrs.join(' ') : ''}${selfClose}>`;
  });

  // Ensure root <svg> exists and has a responsive viewBox
  if (!/<svg\b/i.test(s)) {
    s = `<svg viewBox="0 0 360 220" xmlns="http://www.w3.org/2000/svg">${s}</svg>`;
  } else if (!/viewbox=/i.test(s)) {
    s = s.replace(/<svg\b/i, '<svg viewBox="0 0 360 220"');
  }
  return s;
}

const WHITEBOARD_STYLE_ID = 'openclicky-web-whiteboard-styles';

function ensureStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(WHITEBOARD_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = WHITEBOARD_STYLE_ID;
  style.textContent = `
    .oc-wb-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(15, 23, 42, 0.28);
      backdrop-filter: blur(2px);
      -webkit-backdrop-filter: blur(2px);
      z-index: 9990;
      opacity: 0;
      pointer-events: none;
      transition: opacity 220ms ease;
    }
    .oc-wb-backdrop.is-open {
      opacity: 1;
      pointer-events: auto;
    }
    @media (min-width: 768px) {
      .oc-wb-backdrop {
        background: transparent;
        backdrop-filter: none;
        -webkit-backdrop-filter: none;
        pointer-events: none !important;
      }
    }

    .oc-wb-panel {
      position: fixed;
      z-index: 9992;
      background-color: #FAF8F4;
      background-image: radial-gradient(rgba(120, 113, 108, 0.16) 1px, transparent 1px);
      background-size: 18px 18px;
      color: #1C1917;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      display: flex;
      flex-direction: column;
      box-shadow: -8px 0 32px rgba(28, 25, 23, 0.14);
      transition: transform 280ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease, visibility 0s linear 280ms;
      /* Desktop split drawer */
      top: 0;
      right: 0;
      bottom: 0;
      width: min(600px, 54vw);
      min-width: 380px;
      border-left: 1px solid #E7E2D8;
      transform: translateX(104%);
      visibility: hidden;
      pointer-events: none;
    }
    .oc-wb-panel.is-open {
      transform: translateX(0);
      visibility: visible;
      pointer-events: auto;
      transition: transform 280ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease, visibility 0s linear 0s;
    }

    /* Mobile / iPhone slide-up bottom sheet */
    @media (max-width: 767px) {
      .oc-wb-panel {
        top: auto;
        left: 0;
        right: 0;
        bottom: 0;
        width: 100%;
        min-width: 0;
        max-height: 76dvh;
        border-left: none;
        border-top: 1px solid #E7E2D8;
        border-radius: 22px 22px 0 0;
        box-shadow: 0 -10px 36px rgba(28, 25, 23, 0.22);
        padding-bottom: env(safe-area-inset-bottom, 12px);
        transform: translateY(104%);
      }
      .oc-wb-panel.is-open {
        transform: translateY(0);
      }
    }

    .oc-wb-handle-wrap {
      display: none;
      justify-content: center;
      padding: 10px 0 2px;
      touch-action: none;
    }
    @media (max-width: 767px) {
      .oc-wb-handle-wrap {
        display: flex;
      }
    }
    .oc-wb-handle {
      width: 44px;
      height: 5px;
      border-radius: 999px;
      background: #D6D0C4;
    }

    .oc-wb-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 14px 18px 12px;
      border-bottom: 1px solid #E7E2D8;
      background: rgba(250, 248, 244, 0.92);
    }
    .oc-wb-title-wrap {
      display: flex;
      align-items: center;
      gap: 9px;
      min-width: 0;
    }
    .oc-wb-dot {
      width: 10px;
      height: 10px;
      border-radius: 999px;
      background: #E8590C;
      flex: 0 0 auto;
    }
    .oc-wb-title {
      font-size: 16px;
      font-weight: 700;
      letter-spacing: -0.01em;
      color: #1C1917;
      margin: 0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .oc-wb-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex: 0 0 auto;
    }
    .oc-wb-btn {
      border: 1px solid #DDD6C9;
      background: #FFFFFF;
      color: #44403C;
      font-size: 13px;
      font-weight: 600;
      border-radius: 999px;
      padding: 7px 14px;
      cursor: pointer;
      min-height: 44px;
      transition: background 140ms ease, border-color 140ms ease;
    }
    .oc-wb-btn:hover {
      background: #F5F2EB;
      border-color: #C7BEB0;
    }
    .oc-wb-btn-close {
      width: 44px;
      min-width: 44px;
      min-height: 44px;
      padding: 0;
      font-size: 20px;
      line-height: 1;
    }

    .oc-wb-body {
      flex: 1 1 auto;
      overflow-y: auto;
      -webkit-overflow-scrolling: touch;
      padding: 16px 18px 96px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .oc-wb-empty {
      margin: auto;
      text-align: center;
      color: #78716C;
      font-size: 15px;
      line-height: 1.5;
      max-width: 280px;
      padding: 28px 12px;
    }

    .oc-wb-card {
      background: #FFFFFF;
      border: 1px solid #E7E2D8;
      border-radius: 16px;
      padding: 16px;
      box-shadow: 0 2px 10px rgba(28, 25, 23, 0.04);
      animation: ocWbFadeUp 260ms cubic-bezier(0.22, 1, 0.36, 1) both;
    }
    @keyframes ocWbFadeUp {
      from { opacity: 0; transform: translateY(10px); }
      to { opacity: 1; transform: translateY(0); }
    }
    .oc-wb-card-title {
      font-size: 16px;
      font-weight: 700;
      color: #1C1917;
      margin: 0 0 4px;
    }
    .oc-wb-card-sub {
      font-size: 13.5px;
      color: #57534E;
      margin: 0 0 12px;
      line-height: 1.45;
    }

    /* Gauge */
    .oc-wb-gauge-top {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 10px;
    }
    .oc-wb-gauge-val {
      font-size: 26px;
      font-weight: 800;
      color: #E8590C;
      letter-spacing: -0.02em;
    }
    .oc-wb-gauge-unit {
      font-size: 14px;
      font-weight: 600;
      color: #57534E;
      margin-left: 4px;
    }
    .oc-wb-gauge-target {
      font-size: 12.5px;
      font-weight: 600;
      color: #15803D;
      background: #DCFCE7;
      padding: 4px 9px;
      border-radius: 999px;
    }
    .oc-wb-gauge-bar-wrap {
      position: relative;
      padding: 16px 0 8px;
    }
    .oc-wb-gauge-bar {
      height: 14px;
      border-radius: 999px;
      background: linear-gradient(90deg, #22C55E 0%, #84CC16 42%, #F59E0B 66%, #EA580C 85%, #DC2626 100%);
      position: relative;
      overflow: hidden;
    }
    .oc-wb-gauge-target-line {
      position: absolute;
      top: 10px;
      bottom: 4px;
      width: 2.5px;
      background: #14532D;
      border-radius: 2px;
    }
    .oc-wb-gauge-pin {
      position: absolute;
      top: 4px;
      transform: translateX(-50%);
      width: 22px;
      height: 22px;
      border-radius: 999px;
      background: #E8590C;
      border: 3px solid #FFFFFF;
      box-shadow: 0 2px 8px rgba(232, 89, 12, 0.45);
      transition: left 620ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .oc-wb-gauge-axis {
      display: flex;
      justify-content: space-between;
      font-size: 12px;
      color: #78716C;
      margin-top: 4px;
    }
    .oc-wb-caption {
      margin: 10px 0 0;
      font-size: 14px;
      line-height: 1.5;
      color: #44403C;
      background: #FAF8F4;
      border-left: 3px solid #E8590C;
      padding: 8px 11px;
      border-radius: 0 10px 10px 0;
    }

    /* Schedule */
    .oc-wb-slots {
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .oc-wb-slot {
      display: grid;
      grid-template-columns: 74px 1fr;
      gap: 10px;
      align-items: center;
      padding: 10px 12px;
      border-radius: 12px;
      background: #FAF8F4;
      border: 1px solid #EAE4DA;
    }
    .oc-wb-slot-time {
      font-size: 13px;
      font-weight: 700;
      color: #FFFFFF;
      background: #1C1917;
      text-align: center;
      padding: 6px 8px;
      border-radius: 9px;
    }
    .oc-wb-slot-time[data-accent="ember"] { background: #E8590C; }
    .oc-wb-slot-time[data-accent="teal"] { background: #0F766E; }
    .oc-wb-slot-time[data-accent="amber"] { background: #B45309; }
    .oc-wb-slot-main {
      font-size: 15px;
      font-weight: 700;
      color: #1C1917;
    }
    .oc-wb-slot-dose {
      font-size: 13.5px;
      font-weight: 600;
      color: #E8590C;
      margin-left: 6px;
    }
    .oc-wb-slot-note {
      font-size: 13px;
      color: #57534E;
      margin-top: 2px;
    }

    /* Steps */
    .oc-wb-steps {
      display: flex;
      flex-direction: column;
      gap: 10px;
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .oc-wb-step {
      display: flex;
      gap: 11px;
      align-items: flex-start;
    }
    .oc-wb-step-num {
      width: 28px;
      height: 28px;
      border-radius: 999px;
      background: #E8590C;
      color: #FFFFFF;
      font-size: 14px;
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      margin-top: 1px;
    }
    .oc-wb-step-title {
      font-size: 15px;
      font-weight: 700;
      color: #1C1917;
    }
    .oc-wb-step-tag {
      display: inline-block;
      margin-left: 6px;
      font-size: 11.5px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 999px;
      background: #FFF1E6;
      color: #C2410C;
    }
    .oc-wb-step-detail {
      font-size: 13.5px;
      color: #57534E;
      line-height: 1.45;
      margin-top: 2px;
    }

    /* Custom SVG diagram */
    .oc-wb-diagram-box {
      background: #FFFEFC;
      border: 1px dashed #D6D0C4;
      border-radius: 12px;
      padding: 10px;
      overflow: hidden;
    }
    .oc-wb-diagram-box svg {
      width: 100%;
      height: auto;
      display: block;
    }

    /* Native Dark Mode support for Whiteboard */
    :root[data-theme="dark"] .oc-wb-panel,
    html.dark .oc-wb-panel {
      background-color: #141518;
      background-image: radial-gradient(rgba(226, 234, 255, 0.08) 1px, transparent 1px);
      color: #f0eee9;
      border-color: rgba(235, 240, 255, 0.14);
      box-shadow: -12px 0 40px rgba(0, 0, 0, 0.6);
    }
    :root[data-theme="dark"] .oc-wb-header,
    html.dark .oc-wb-header {
      background: rgba(24, 26, 32, 0.94);
      border-bottom-color: rgba(235, 240, 255, 0.1);
    }
    :root[data-theme="dark"] .oc-wb-title,
    :root[data-theme="dark"] .oc-wb-card-title,
    :root[data-theme="dark"] .oc-wb-step-title,
    :root[data-theme="dark"] .oc-wb-slot-main,
    html.dark .oc-wb-title,
    html.dark .oc-wb-card-title,
    html.dark .oc-wb-step-title,
    html.dark .oc-wb-slot-main {
      color: #f0eee9;
    }
    :root[data-theme="dark"] .oc-wb-card,
    html.dark .oc-wb-card {
      background: #1c1e23;
      border-color: rgba(235, 240, 255, 0.1);
    }
    :root[data-theme="dark"] .oc-wb-btn,
    html.dark .oc-wb-btn {
      background: #262a33;
      border-color: rgba(235, 240, 255, 0.14);
      color: #aea9a0;
    }
    :root[data-theme="dark"] .oc-wb-btn:hover,
    html.dark .oc-wb-btn:hover {
      color: #f0eee9;
      background: #2f3440;
    }
    :root[data-theme="dark"] .oc-wb-card-sub,
    :root[data-theme="dark"] .oc-wb-step-detail,
    :root[data-theme="dark"] .oc-wb-slot-note,
    :root[data-theme="dark"] .oc-wb-caption,
    html.dark .oc-wb-card-sub,
    html.dark .oc-wb-step-detail,
    html.dark .oc-wb-slot-note,
    html.dark .oc-wb-caption {
      color: #aea9a0;
    }
    :root[data-theme="dark"] .oc-wb-caption,
    :root[data-theme="dark"] .oc-wb-slot,
    html.dark .oc-wb-caption,
    html.dark .oc-wb-slot {
      background: #24272e;
      border-color: rgba(235, 240, 255, 0.1);
    }
    :root[data-theme="dark"] .oc-wb-diagram-box,
    html.dark .oc-wb-diagram-box {
      background: #1c1e23;
      border-color: rgba(235, 240, 255, 0.15);
    }
    :root[data-theme="dark"] .oc-wb-dot,
    :root[data-theme="dark"] .oc-wb-step-num,
    html.dark .oc-wb-dot,
    html.dark .oc-wb-step-num {
      background: #1264d4;
    }
    :root[data-theme="dark"] .oc-wb-step-tag,
    html.dark .oc-wb-step-tag {
      background: rgba(58, 146, 255, 0.16);
      color: #8cc4ff;
    }

    /* Visual Studio: Animated Flow & Interactive 3D Scene */
    .oc-wb-panel {
      --oc-flow-bg: #FFFEFC;
      --oc-flow-node-bg: #FFFFFF;
      --oc-flow-node-border: #DDD6CA;
      --oc-flow-text: #1C1917;
      --oc-flow-subtext: #57534E;
      --oc-flow-label-bg: #FFFFFF;
      --oc-flow-group-bg: rgba(120, 113, 108, 0.05);
      --oc-flow-group-border: rgba(120, 113, 108, 0.28);
      --oc-flow-dot: rgba(120, 113, 108, 0.22);
    }
    :root[data-theme="dark"] .oc-wb-panel,
    html.dark .oc-wb-panel {
      --oc-flow-bg: #151821;
      --oc-flow-node-bg: #1E222D;
      --oc-flow-node-border: rgba(226, 234, 255, 0.15);
      --oc-flow-text: #F1F5F9;
      --oc-flow-subtext: #94A3B8;
      --oc-flow-label-bg: #1E222D;
      --oc-flow-group-bg: rgba(148, 163, 184, 0.06);
      --oc-flow-group-border: rgba(148, 163, 184, 0.26);
      --oc-flow-dot: rgba(226, 234, 255, 0.12);
    }
    .oc-flow-studio,
    .oc-3d-studio {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .oc-flow-stage {
      border-radius: 12px;
      overflow: hidden;
      border: 1px solid #E7E1D6;
      background: var(--oc-flow-bg);
    }
    .oc-3d-stage {
      position: relative;
      border-radius: 12px;
      overflow: hidden;
      border: 1px solid #E7E1D6;
      cursor: grab;
      touch-action: none;
      user-select: none;
      background: #F8F7F4;
    }
    .oc-3d-stage.is-dragging {
      cursor: grabbing;
    }
    .oc-3d-canvas {
      display: block;
      width: 100%;
      height: 290px;
    }
    .oc-3d-hint {
      position: absolute;
      right: 10px;
      bottom: 8px;
      font-size: 11px;
      font-weight: 600;
      padding: 3px 8px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.82);
      color: #57534E;
      pointer-events: none;
      backdrop-filter: blur(4px);
    }
    .oc-flow-controls,
    .oc-3d-controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .oc-wb-ctrl-btn {
      appearance: none;
      border: 1px solid #DDD6CA;
      background: #FAF8F4;
      color: #292524;
      font-size: 12px;
      font-weight: 600;
      padding: 5px 10px;
      border-radius: 8px;
      cursor: pointer;
      transition: background 140ms ease, border-color 140ms ease, transform 120ms ease;
    }
    .oc-wb-ctrl-btn:hover:not(:disabled) {
      background: #F1ECE3;
      border-color: #C7BFB0;
    }
    .oc-wb-ctrl-btn:active:not(:disabled) {
      transform: translateY(1px);
    }
    .oc-wb-ctrl-btn:disabled {
      opacity: 0.42;
      cursor: default;
    }
    .oc-wb-ctrl-btn.is-primary {
      background: #1C1917;
      border-color: #1C1917;
      color: #FFFFFF;
    }
    .oc-wb-ctrl-btn.is-primary:hover:not(:disabled) {
      background: #292524;
    }
    .oc-wb-ctrl-btn.is-playing {
      background: #0F766E;
      border-color: #0F766E;
      color: #FFFFFF;
    }
    .oc-flow-counter {
      margin-left: auto;
      font-size: 11.5px;
      font-weight: 600;
      color: #78716C;
    }
    :root[data-theme="dark"] .oc-flow-stage,
    :root[data-theme="dark"] .oc-3d-stage,
    html.dark .oc-flow-stage,
    html.dark .oc-3d-stage {
      border-color: rgba(235, 240, 255, 0.14);
      background: #151821;
    }
    :root[data-theme="dark"] .oc-3d-hint,
    html.dark .oc-3d-hint {
      background: rgba(18, 22, 32, 0.8);
      color: #CBD5E1;
    }
    :root[data-theme="dark"] .oc-wb-ctrl-btn,
    html.dark .oc-wb-ctrl-btn {
      background: #252936;
      border-color: rgba(235, 240, 255, 0.14);
      color: #E2E8F0;
    }
    :root[data-theme="dark"] .oc-wb-ctrl-btn:hover:not(:disabled),
    html.dark .oc-wb-ctrl-btn:hover:not(:disabled) {
      background: #2F3545;
    }
    :root[data-theme="dark"] .oc-wb-ctrl-btn.is-primary,
    html.dark .oc-wb-ctrl-btn.is-primary {
      background: #2563EB;
      border-color: #2563EB;
      color: #FFFFFF;
    }
    :root[data-theme="dark"] .oc-wb-ctrl-btn.is-playing,
    html.dark .oc-wb-ctrl-btn.is-playing {
      background: #0D9488;
      border-color: #0D9488;
    }
    :root[data-theme="dark"] .oc-flow-counter,
    html.dark .oc-flow-counter {
      color: #94A3B8;
    }
    .oc-wb-panel.is-instant {
      transition: none !important;
    }
    .oc-wb-visual-wrap {
      position: relative;
    }
    .oc-wb-ink-layer {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      z-index: 4;
      overflow: visible;
    }
    .oc-wb-pending-box {
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 12px 14px;
      border-radius: 12px;
      background: #FAF8F4;
      border: 1px dashed #D6CFC2;
    }
    .oc-wb-first-fact {
      margin: 0;
      font-size: 14px;
      line-height: 1.5;
      color: #1C1917;
      font-weight: 500;
    }
    .oc-wb-pending-status {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      font-weight: 600;
      color: #57534E;
    }
    .oc-wb-pending-dot {
      width: 8px;
      height: 8px;
      border-radius: 999px;
      background: #2563EB;
      animation: ocWbPulse 1.1s ease-in-out infinite;
    }
    @keyframes ocWbPulse {
      0%, 100% { opacity: 0.35; transform: scale(0.85); }
      50% { opacity: 1; transform: scale(1.15); }
    }
    .oc-wb-error-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .oc-wb-error-msg {
      margin: 0;
      font-size: 12.5px;
      color: #B91C1C;
      font-weight: 500;
    }
    .oc-sandbox-studio {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .oc-sandbox-stage {
      border-radius: 12px;
      overflow: hidden;
      border: 1px solid #E7E1D6;
    }
    :root[data-theme="dark"] .oc-wb-pending-box,
    html.dark .oc-wb-pending-box {
      background: #1B202C;
      border-color: rgba(226, 234, 255, 0.18);
    }
    :root[data-theme="dark"] .oc-wb-first-fact,
    html.dark .oc-wb-first-fact {
      color: #F1F5F9;
    }
    :root[data-theme="dark"] .oc-wb-pending-status,
    html.dark .oc-wb-pending-status {
      color: #94A3B8;
    }
    :root[data-theme="dark"] .oc-wb-error-msg,
    html.dark .oc-wb-error-msg {
      color: #FCA5A5;
    }
    :root[data-theme="dark"] .oc-sandbox-stage,
    html.dark .oc-sandbox-stage {
      border-color: rgba(226, 234, 255, 0.15);
    }
  `;
  document.head.appendChild(style);
}

interface InkStroke {
  id: string;
  points: [number, number][];
}

interface InkAnnotation {
  id: string;
  at: [number, number];
  text: string;
}

interface InkState {
  strokes: Map<string, InkStroke>;
  annotations: Map<string, InkAnnotation>;
}

interface SavedBlockState {
  sketchActiveIndex?: number | null;
  flowActiveStep?: number | null;
  sceneCamera?: Scene3DCameraState;
  sceneFocusedId?: string | null;
  sceneHighlightedIds?: string[];
  sandboxValues?: Record<string, number | boolean>;
  sandboxActiveStep?: number | null;
  sandboxHighlightedId?: string | null;
}

type RegistryKind = 'pending' | 'sketch' | 'animated-flow' | 'scene-3d' | 'sandbox';

interface RegistryEntry {
  id: string;
  kind: RegistryKind;
  card: HTMLElement;
  host: HTMLElement;
  inkSvg: SVGSVGElement | null;
  ink: InkState;
  spec: SketchBoardSpec | AnimatedFlowSpec | Scene3DSpec | SandboxSpec | { title: string; firstFact: string; generation: number };
  generation: number;
  revision: number;
  sketchController?: SketchBoardController;
  flowController?: AnimatedFlowController;
  sceneController?: Scene3DController;
  sandboxController?: SandboxController;
  disposer?: () => void;
  savedState?: SavedBlockState;
  onSandboxReady?: () => void;
}

export type WhiteboardLifecycleEvent = 'open' | 'close' | 'clear' | 'destroy' | 'direct-draw';

export class WebWhiteboard implements WhiteboardVisualPort {
  private readonly backdrop: HTMLDivElement;
  private readonly panel: HTMLElement;
  private readonly titleEl: HTMLHeadingElement;
  private readonly bodyEl: HTMLDivElement;
  private blocks: WhiteboardBlock[] = [];
  private openState = false;
  private destroyed = false;
  private seq = 0;
  private readonly registry = new Map<string, RegistryEntry>();
  private readonly visualListeners = new Set<(snapshot: VisualSnapshot) => void>();
  private readonly lifecycleListeners = new Set<(ev: WhiteboardLifecycleEvent) => void>();
  private readonly onStateChange?: (open: boolean) => void;

  constructor(opts: { container?: HTMLElement; onStateChange?: (open: boolean) => void } = {}) {
    ensureStyles();
    const container = opts.container ?? document.body;
    this.onStateChange = opts.onStateChange;

    this.backdrop = document.createElement('div');
    this.backdrop.className = 'oc-wb-backdrop';
    this.backdrop.setAttribute('data-openclicky-ui', 'whiteboard-backdrop');
    this.backdrop.addEventListener('click', () => this.close());

    this.panel = document.createElement('aside');
    this.panel.className = 'oc-wb-panel';
    this.panel.setAttribute('data-openclicky-ui', 'whiteboard');
    this.panel.setAttribute('aria-label', 'Page blanche explicative');
    this.panel.setAttribute('aria-hidden', 'true');
    (this.panel as HTMLElement & { inert?: boolean }).inert = true;

    const handleWrap = document.createElement('div');
    handleWrap.className = 'oc-wb-handle-wrap';
    const handle = document.createElement('div');
    handle.className = 'oc-wb-handle';
    handleWrap.appendChild(handle);
    this.wireSwipeDismiss(handleWrap);

    const header = document.createElement('div');
    header.className = 'oc-wb-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'oc-wb-title-wrap';
    const dot = document.createElement('span');
    dot.className = 'oc-wb-dot';
    this.titleEl = document.createElement('h2');
    this.titleEl.className = 'oc-wb-title';
    this.titleEl.textContent = 'Page blanche';
    titleWrap.append(dot, this.titleEl);

    const actions = document.createElement('div');
    actions.className = 'oc-wb-actions';

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'oc-wb-btn';
    clearBtn.textContent = 'Effacer';
    clearBtn.addEventListener('click', () => this.clear());

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'oc-wb-btn oc-wb-btn-close';
    closeBtn.setAttribute('aria-label', 'Fermer la page blanche');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => this.close());

    actions.append(clearBtn, closeBtn);
    header.append(titleWrap, actions);

    this.bodyEl = document.createElement('div');
    this.bodyEl.className = 'oc-wb-body';
    this.renderEmpty();

    this.panel.append(handleWrap, header, this.bodyEl);
    container.append(this.backdrop, this.panel);
  }

  private wireSwipeDismiss(handleEl: HTMLElement): void {
    let startY = 0;
    let dy = 0;
    handleEl.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length !== 1) return;
        startY = e.touches[0]!.clientY;
        dy = 0;
        this.panel.style.transition = 'none';
      },
      { passive: true },
    );
    handleEl.addEventListener(
      'touchmove',
      (e) => {
        if (e.touches.length !== 1) return;
        dy = Math.max(0, e.touches[0]!.clientY - startY);
        this.panel.style.transform = `translateY(${dy}px)`;
      },
      { passive: true },
    );
    handleEl.addEventListener('touchend', () => {
      this.panel.style.transition = '';
      this.panel.style.transform = '';
      if (dy > 80) this.close();
    });
  }

  private emitLifecycle(ev: WhiteboardLifecycleEvent): void {
    for (const l of this.lifecycleListeners) {
      try {
        l(ev);
      } catch {
        // ignore listener errors
      }
    }
  }

  onLifecycle(listener: (ev: WhiteboardLifecycleEvent) => void): () => void {
    this.lifecycleListeners.add(listener);
    return () => this.lifecycleListeners.delete(listener);
  }

  private renderEmpty(): void {
    this.bodyEl.innerHTML = `
      <div class="oc-wb-empty">
        La page blanche est prête.<br />
        Demandez au guide de vous expliquer un résultat, un traitement ou un schéma.
      </div>
    `;
  }

  private ensureBodyReady(): void {
    if (this.blocks.length === 0) {
      this.bodyEl.replaceChildren();
    }
  }

  private makeSnapshot(entry: RegistryEntry): VisualSnapshot | null {
    let manifest: VisualManifest | null = null;
    if (entry.kind === 'sketch' && entry.sketchController) {
      manifest = entry.sketchController.getManifest();
    } else if (entry.kind === 'animated-flow' && entry.flowController) {
      manifest = entry.flowController.getManifest();
    } else if (entry.kind === 'scene-3d' && entry.sceneController) {
      manifest = entry.sceneController.getManifest();
    } else if (entry.kind === 'sandbox' && entry.sandboxController) {
      manifest = entry.sandboxController.getManifest();
    }
    if (!manifest) return null;
    return {
      blockId: entry.id,
      generation: entry.generation,
      revision: entry.revision,
      manifest,
    };
  }

  private emitSnapshot(entry: RegistryEntry): void {
    if (this.destroyed) return;
    if (!this.registry.has(entry.id)) return;
    const snap = this.makeSnapshot(entry);
    if (!snap) return;
    for (const listener of this.visualListeners) {
      try {
        listener(snap);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  private renderInkLayer(entry: RegistryEntry): void {
    if (!entry.inkSvg) return;
    const NS = 'http://www.w3.org/2000/svg';
    entry.inkSvg.replaceChildren();

    for (const stroke of entry.ink.strokes.values()) {
      if (stroke.points.length === 0) continue;
      const poly = document.createElementNS(NS, 'polyline');
      poly.setAttribute('data-ink-stroke', stroke.id);
      poly.setAttribute(
        'points',
        stroke.points.map(([x, y]) => `${(x * 1000).toFixed(1)},${(y * 1000).toFixed(1)}`).join(' '),
      );
      poly.setAttribute('fill', 'none');
      poly.setAttribute('stroke', '#2563EB');
      poly.setAttribute('stroke-width', '6');
      poly.setAttribute('stroke-linecap', 'round');
      poly.setAttribute('stroke-linejoin', 'round');
      poly.setAttribute('vector-effect', 'non-scaling-stroke');
      entry.inkSvg.appendChild(poly);
    }

    for (const ann of entry.ink.annotations.values()) {
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('data-ink-annotation', ann.id);
      const ax = ann.at[0] * 1000;
      const ay = ann.at[1] * 1000;
      const dot = document.createElementNS(NS, 'circle');
      dot.setAttribute('cx', ax.toFixed(1));
      dot.setAttribute('cy', ay.toFixed(1));
      dot.setAttribute('r', '10');
      dot.setAttribute('fill', '#2563EB');
      const txt = document.createElementNS(NS, 'text');
      txt.setAttribute('x', Math.min(960, Math.max(40, ax + 16)).toFixed(1));
      txt.setAttribute('y', Math.min(970, Math.max(36, ay + 6)).toFixed(1));
      txt.setAttribute('font-size', '28');
      txt.setAttribute('font-weight', '700');
      txt.setAttribute('fill', '#2563EB');
      txt.textContent = ann.text;
      g.append(dot, txt);
      entry.inkSvg.appendChild(g);
    }
  }

  private applyInkCommand(entry: RegistryEntry, cmd: InkCommand): ControlResult {
    if (cmd.op === 'stroke') {
      if (!entry.ink.strokes.has(cmd.id) && entry.ink.strokes.size >= VISUAL_LIMITS.maxInkStrokesPerBlock) {
        return { ok: false, code: 'limit', error: 'Maximum ink strokes reached' };
      }
      entry.ink.strokes.set(cmd.id, { id: cmd.id, points: cmd.points.map(([x, y]) => [x, y]) });
    } else if (cmd.op === 'append') {
      const existing = entry.ink.strokes.get(cmd.id);
      if (!existing) {
        if (entry.ink.strokes.size >= VISUAL_LIMITS.maxInkStrokesPerBlock) {
          return { ok: false, code: 'limit', error: 'Maximum ink strokes reached' };
        }
        entry.ink.strokes.set(cmd.id, { id: cmd.id, points: cmd.points.map(([x, y]) => [x, y]) });
      } else {
        if (existing.points.length + cmd.points.length > VISUAL_LIMITS.maxInkPointsPerStroke) {
          return { ok: false, code: 'limit', error: 'Maximum points per ink stroke reached' };
        }
        for (const pt of cmd.points) existing.points.push([pt[0], pt[1]]);
      }
    } else if (cmd.op === 'annotate') {
      if (!entry.ink.annotations.has(cmd.id) && entry.ink.annotations.size >= VISUAL_LIMITS.maxInkAnnotationsPerBlock) {
        return { ok: false, code: 'limit', error: 'Maximum ink annotations reached' };
      }
      entry.ink.annotations.set(cmd.id, { id: cmd.id, at: [cmd.at[0], cmd.at[1]], text: cmd.text });
    } else if (cmd.op === 'clear') {
      if (cmd.id) {
        entry.ink.strokes.delete(cmd.id);
        entry.ink.annotations.delete(cmd.id);
      } else {
        entry.ink.strokes.clear();
        entry.ink.annotations.clear();
      }
    }
    this.renderInkLayer(entry);
    entry.revision += 1;
    this.emitSnapshot(entry);
    return { ok: true, blockId: entry.id, revision: entry.revision };
  }

  private countLiveSandboxes(excludeId?: string): number {
    let count = 0;
    for (const [id, entry] of this.registry.entries()) {
      if (id === excludeId) continue;
      if (entry.kind === 'sandbox' && entry.sandboxController && !entry.sandboxController.isFaulted()) {
        count += 1;
      }
    }
    return count;
  }

  private createVisualStage(card: HTMLElement): { host: HTMLElement; inkSvg: SVGSVGElement } {
    const wrap = document.createElement('div');
    wrap.className = 'oc-wb-visual-wrap';
    const host = document.createElement('div');
    const NS = 'http://www.w3.org/2000/svg';
    const inkSvg = document.createElementNS(NS, 'svg');
    inkSvg.setAttribute('class', 'oc-wb-ink-layer');
    inkSvg.setAttribute('viewBox', '0 0 1000 1000');
    inkSvg.setAttribute('preserveAspectRatio', 'none');
    inkSvg.setAttribute('aria-hidden', 'true');
    wrap.append(host, inkSvg);
    card.appendChild(wrap);
    return { host, inkSvg };
  }

  private mountRichEntry(entry: RegistryEntry): void {
    entry.host.replaceChildren();
    if (entry.kind === 'sketch') {
      const spec = entry.spec as SketchBoardSpec;
      const ctrl = mountSketchBoard(entry.host, spec, { startProgressive: !entry.savedState });
      if (entry.savedState && entry.savedState.sketchActiveIndex !== undefined) {
        ctrl.revealAll();
        if (entry.savedState.sketchActiveIndex !== null) {
          ctrl.focus(entry.savedState.sketchActiveIndex);
        }
      }
      const unsub = ctrl.onChange(() => {
        if (this.registry.get(entry.id) !== entry) return;
        entry.revision += 1;
        this.emitSnapshot(entry);
      });
      entry.sketchController = ctrl;
      entry.disposer = () => {
        unsub();
        ctrl.destroy();
        entry.sketchController = undefined;
      };
    } else if (entry.kind === 'animated-flow') {
      const spec = entry.spec as AnimatedFlowSpec;
      const ctrl = mountAnimatedFlow(entry.host, spec);
      if (entry.savedState && entry.savedState.flowActiveStep !== undefined) {
        ctrl.setStep(entry.savedState.flowActiveStep);
      }
      const unsub = ctrl.onChange(() => {
        if (this.registry.get(entry.id) !== entry) return;
        entry.revision += 1;
        this.emitSnapshot(entry);
      });
      entry.flowController = ctrl;
      entry.disposer = () => {
        unsub();
        ctrl.destroy();
        entry.flowController = undefined;
      };
    } else if (entry.kind === 'scene-3d') {
      const spec = entry.spec as Scene3DSpec;
      const ctrl = mountInteractiveScene3D(entry.host, spec);
      if (entry.savedState) {
        if (entry.savedState.sceneCamera) {
          ctrl.setCamera({ ...entry.savedState.sceneCamera, autoRotate: false });
        }
        if (entry.savedState.sceneHighlightedIds && entry.savedState.sceneHighlightedIds.length > 0) {
          ctrl.setHighlights(entry.savedState.sceneHighlightedIds);
        }
        if (entry.savedState.sceneFocusedId) {
          ctrl.focusObject(entry.savedState.sceneFocusedId);
        }
      }
      const unsub = ctrl.onChange(() => {
        if (this.registry.get(entry.id) !== entry) return;
        entry.revision += 1;
        this.emitSnapshot(entry);
      });
      entry.sceneController = ctrl;
      entry.disposer = () => {
        unsub();
        ctrl.destroy();
        entry.sceneController = undefined;
      };
    } else if (entry.kind === 'sandbox') {
      const spec = entry.spec as SandboxSpec;
      const saved = entry.savedState;
      const ctrl = mountInteractiveSandbox(entry.host, spec, {
        generation: entry.generation,
        onReady: () => {
          if (this.registry.get(entry.id) !== entry) return;
          // Restore saved sandbox control values after reopen remount
          if (saved) {
            if (saved.sandboxValues) {
              for (const [k, v] of Object.entries(saved.sandboxValues)) {
                void ctrl.apply({ op: 'setState', id: k, value: v });
              }
            }
            if (saved.sandboxActiveStep !== undefined && saved.sandboxActiveStep !== null) {
              void ctrl.apply({ op: 'step', index: saved.sandboxActiveStep });
            }
            if (saved.sandboxHighlightedId !== undefined && saved.sandboxHighlightedId !== null) {
              void ctrl.apply({ op: 'highlight', id: saved.sandboxHighlightedId });
            }
          }
          entry.revision += 1;
          entry.onSandboxReady?.();
          this.emitSnapshot(entry);
        },
        onChange: () => {
          if (this.registry.get(entry.id) !== entry) return;
          if (!ctrl.isReady()) return;
          entry.revision += 1;
          this.emitSnapshot(entry);
        },
      });
      entry.sandboxController = ctrl;
      entry.disposer = () => {
        ctrl.destroy();
        entry.sandboxController = undefined;
      };
    }
    this.renderInkLayer(entry);
  }

  private snapshotAndDisposeForClose(): void {
    const entries = Array.from(this.registry.values());
    for (const entry of entries) {
      if (entry.kind === 'sketch' && entry.sketchController) {
        entry.savedState = { sketchActiveIndex: entry.sketchController.getManifest().activeIndex };
      } else if (entry.kind === 'animated-flow' && entry.flowController) {
        entry.savedState = { flowActiveStep: entry.flowController.getActiveStep() };
      } else if (entry.kind === 'scene-3d' && entry.sceneController) {
        entry.savedState = {
          sceneCamera: { ...entry.sceneController.getCamera(), autoRotate: false },
          sceneFocusedId: entry.sceneController.getFocusedId(),
          sceneHighlightedIds: entry.sceneController.getHighlightedIds(),
        };
      } else if (entry.kind === 'sandbox' && entry.sandboxController) {
        const m = entry.sandboxController.getManifest();
        entry.savedState = {
          sandboxValues: { ...m.values },
          sandboxActiveStep: m.activeStep,
          sandboxHighlightedId: m.highlightedId,
        };
      }
      const disposer = entry.disposer;
      entry.disposer = undefined;
      if (disposer) {
        try {
          disposer();
        } catch {
          // ignore teardown errors
        }
      }
    }
  }

  private remountSuspendedEntries(): void {
    for (const entry of this.registry.values()) {
      if (entry.kind === 'pending') continue;
      if (!entry.disposer) {
        this.mountRichEntry(entry);
      }
    }
  }

  open(title?: string): void {
    if (this.destroyed) return;
    if (title) this.titleEl.textContent = title;
    const wasClosed = !this.openState;
    this.panel.classList.remove('is-instant');
    this.openState = true;
    this.panel.setAttribute('aria-hidden', 'false');
    (this.panel as HTMLElement & { inert?: boolean }).inert = false;
    this.panel.classList.add('is-open');
    this.backdrop.classList.add('is-open');
    if (wasClosed) {
      this.remountSuspendedEntries();
      this.emitLifecycle('open');
    }
    this.onStateChange?.(true);
  }

  openInstant(title?: string): void {
    if (this.destroyed) return;
    if (title) this.titleEl.textContent = title;
    const wasClosed = !this.openState;
    this.panel.classList.add('is-instant');
    this.openState = true;
    this.panel.setAttribute('aria-hidden', 'false');
    (this.panel as HTMLElement & { inert?: boolean }).inert = false;
    this.panel.classList.add('is-open');
    this.backdrop.classList.add('is-open');
    if (wasClosed) {
      this.remountSuspendedEntries();
      this.emitLifecycle('open');
    }
    this.onStateChange?.(true);
  }

  close(): void {
    if (this.destroyed) return;
    const wasOpen = this.openState;
    this.openState = false;
    this.panel.classList.remove('is-open');
    this.panel.classList.remove('is-instant');
    this.backdrop.classList.remove('is-open');
    this.panel.setAttribute('aria-hidden', 'true');
    (this.panel as HTMLElement & { inert?: boolean }).inert = true;
    this.snapshotAndDisposeForClose();
    if (wasOpen) this.emitLifecycle('close');
    this.onStateChange?.(false);
  }

  toggle(): boolean {
    if (this.openState) this.close();
    else this.open();
    return this.openState;
  }

  isOpen(): boolean {
    return this.openState;
  }

  pauseAllPlayback(): void {
    for (const entry of this.registry.values()) {
      entry.sketchController?.pause();
      entry.flowController?.pause();
      if (entry.sceneController?.getCamera().autoRotate) {
        entry.sceneController.setAutoRotate(false);
      }
    }
  }

  private disposeAllRegistryEntries(): void {
    const entries = Array.from(this.registry.values());
    this.registry.clear();
    for (const entry of entries) {
      const d = entry.disposer;
      entry.disposer = undefined;
      if (d) {
        try {
          d();
        } catch {
          // ignore teardown errors
        }
      }
    }
  }

  clear(): void {
    if (this.destroyed) return;
    this.disposeAllRegistryEntries();
    this.blocks = [];
    this.titleEl.textContent = 'Page blanche';
    this.renderEmpty();
    this.emitLifecycle('clear');
  }

  getBlocks(): WhiteboardBlock[] {
    return this.blocks.slice();
  }

  subscribe(listener: (snapshot: VisualSnapshot) => void): () => void {
    this.visualListeners.add(listener);
    return () => this.visualListeners.delete(listener);
  }

  private resolveEntry(kind: VisualCommand['kind'] | 'any', blockId?: string): { entry?: RegistryEntry; error?: ControlResult } {
    if (!this.openState) {
      return { error: { ok: false, code: 'closed' } };
    }
    const isCompatible = (e: RegistryEntry): boolean => {
      if (kind === 'any') return e.kind !== 'pending';
      if (kind === 'ink') return e.kind === 'sketch' || e.kind === 'animated-flow' || e.kind === 'scene-3d' || e.kind === 'sandbox';
      if (kind === 'sketch') return e.kind === 'sketch';
      if (kind === 'flow') return e.kind === 'animated-flow';
      if (kind === '3d') return e.kind === 'scene-3d';
      if (kind === 'sandbox') return e.kind === 'sandbox';
      return false;
    };

    if (blockId !== undefined) {
      const explicit = this.registry.get(blockId);
      if (!explicit) return { error: { ok: false, code: 'not_found' } };
      if (explicit.kind === 'pending') return { error: { ok: false, code: 'not_ready' } };
      if (!isCompatible(explicit)) return { error: { ok: false, code: 'wrong_kind' } };
      return { entry: explicit };
    }

    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const b = this.blocks[i]!;
      const e = this.registry.get(b.id);
      if (e && isCompatible(e)) return { entry: e };
    }
    return { error: { ok: false, code: 'not_found' } };
  }

  getSnapshot(blockId?: string): VisualSnapshot | null {
    if (this.destroyed) return null;
    if (blockId !== undefined) {
      const entry = this.registry.get(blockId);
      return entry ? this.makeSnapshot(entry) : null;
    }
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const entry = this.registry.get(this.blocks[i]!.id);
      if (entry && entry.kind !== 'pending') {
        const snap = this.makeSnapshot(entry);
        if (snap) return snap;
      }
    }
    return null;
  }

  async apply(rawCommand: VisualCommand, blockId?: string): Promise<ControlResult> {
    if (this.destroyed) return { ok: false, code: 'closed' };
    const validated = validateVisualCommand(rawCommand);
    if (!validated.ok) return { ok: false, code: 'invalid_args', error: validated.error };
    const command = validated.value;

    const { entry, error } = this.resolveEntry(command.kind, blockId);
    if (error || !entry) return error ?? { ok: false, code: 'not_found' };

    if (command.kind === 'ink') {
      return this.applyInkCommand(entry, command.command);
    }

    if (command.kind === 'sketch') {
      const ctrl = entry.sketchController;
      if (!ctrl) return { ok: false, code: 'not_ready' };
      const c = command.command;
      if (c.op === 'focus') {
        ctrl.focus(c.index);
      } else if (c.op === 'next') {
        ctrl.next();
      } else if (c.op === 'prev') {
        ctrl.prev();
      } else if (c.op === 'play') {
        ctrl.play();
      } else if (c.op === 'pause') {
        ctrl.pause();
      } else if (c.op === 'replay') {
        ctrl.replay();
      } else if (c.op === 'revealAll') {
        ctrl.revealAll();
      } else if (c.op === 'addBeat') {
        if (!ctrl.addBeat(c.beat)) {
          return { ok: false, code: 'limit', error: 'Cannot add sketch beat (duplicate id or max beats reached)' };
        }
      } else if (c.op === 'addRow') {
        if (!ctrl.addRow(c.cells, c.badge, c.highlight)) {
          return { ok: false, code: 'invalid_args', error: 'Cannot add sketch row (column mismatch or max rows reached)' };
        }
      } else if (c.op === 'setCallout') {
        ctrl.setCallout(c.text);
      }
      return { ok: true, blockId: entry.id, revision: entry.revision };
    }

    if (command.kind === 'flow') {
      const ctrl = entry.flowController;
      if (!ctrl) return { ok: false, code: 'not_ready' };
      const spec = entry.spec as AnimatedFlowSpec;
      const stepCount = spec.steps?.length ?? 0;
      const c = command.command;
      if (c.op === 'focus') {
        if (c.index !== null && (c.index < 0 || c.index >= stepCount)) {
          return { ok: false, code: 'invalid_args', error: 'Flow step index out of range' };
        }
        ctrl.setStep(c.index);
      } else if (c.op === 'next') {
        if (stepCount === 0) return { ok: false, code: 'invalid_args', error: 'Flow has no steps' };
        ctrl.next();
      } else if (c.op === 'prev') {
        if (stepCount === 0) return { ok: false, code: 'invalid_args', error: 'Flow has no steps' };
        ctrl.prev();
      } else if (c.op === 'play') {
        if (stepCount === 0) return { ok: false, code: 'invalid_args', error: 'Flow has no steps' };
        ctrl.play(c.intervalMs);
      } else if (c.op === 'pause') {
        ctrl.pause();
      } else if (c.op === 'replay') {
        ctrl.replay();
      }
      return { ok: true, blockId: entry.id, revision: entry.revision };
    }

    if (command.kind === '3d') {
      const ctrl = entry.sceneController;
      if (!ctrl) return { ok: false, code: 'not_ready' };
      const c = command.command;
      if (c.op === 'focus') {
        if (!ctrl.focusObject(c.objectId)) {
          return { ok: false, code: 'invalid_args', error: `Unknown 3D object "${c.objectId}"` };
        }
      } else if (c.op === 'highlight') {
        if (!ctrl.setHighlights(c.objectIds)) {
          return { ok: false, code: 'invalid_args', error: 'Unknown 3D object in highlight list' };
        }
      } else if (c.op === 'orbit') {
        ctrl.setCamera({ yaw: c.yaw, pitch: c.pitch, ...(c.zoom !== undefined ? { zoom: c.zoom } : {}) });
      } else if (c.op === 'preset') {
        const presets = ctrl.getPresets();
        if (c.index < 0 || c.index >= presets.length) {
          return { ok: false, code: 'invalid_args', error: '3D preset index out of range' };
        }
        ctrl.animateToPreset(presets[c.index]!, 0);
      } else if (c.op === 'autoRotate') {
        ctrl.setAutoRotate(c.enabled);
      }
      return { ok: true, blockId: entry.id, revision: entry.revision };
    }

    if (command.kind === 'sandbox') {
      const ctrl = entry.sandboxController;
      if (!ctrl || !ctrl.isReady()) return { ok: false, code: 'not_ready' };
      const res = await ctrl.apply(command.command);
      if (!res.ok) return res;
      if (this.registry.get(entry.id) !== entry) return { ok: false, code: 'stale' };
      return { ok: true, blockId: entry.id, revision: entry.revision };
    }

    return { ok: false, code: 'invalid_args' };
  }

  createPendingVisual(opts: { title: string; firstFact: string; generation: number }): string {
    this.ensureBodyReady();
    const id = `wb_${++this.seq}`;
    this.blocks.push({ id, kind: 'pending', spec: { ...opts } });
    this.openInstant(opts.title);

    const card = document.createElement('section');
    card.className = 'oc-wb-card oc-wb-card-pending';
    card.setAttribute('data-wb-block', id);
    card.setAttribute('data-wb-status', 'pending');

    const titleEl = document.createElement('h3');
    titleEl.className = 'oc-wb-card-title';
    titleEl.textContent = opts.title;

    const box = document.createElement('div');
    box.className = 'oc-wb-pending-box';

    const factEl = document.createElement('p');
    factEl.className = 'oc-wb-first-fact';
    factEl.textContent = opts.firstFact;

    const statusEl = document.createElement('div');
    statusEl.className = 'oc-wb-pending-status';
    const dot = document.createElement('span');
    dot.className = 'oc-wb-pending-dot';
    const statusText = document.createElement('span');
    statusText.textContent = 'Préparation du visuel interactif…';
    statusEl.append(dot, statusText);

    box.append(factEl, statusEl);
    card.append(titleEl, box);
    this.bodyEl.appendChild(card);

    this.registry.set(id, {
      id,
      kind: 'pending',
      card,
      host: box,
      inkSvg: null,
      ink: { strokes: new Map(), annotations: new Map() },
      spec: { ...opts },
      generation: opts.generation,
      revision: 0,
    });

    card.scrollIntoView({ behavior: 'auto', block: 'nearest' });
    return id;
  }

  commitPendingVisual(
    blockId: string,
    generation: number,
    artifact: VisualArtifact,
    opts: { onSandboxReady?: () => void } = {},
  ): { ok: true; revision: number } | { ok: false; code: 'stale' | 'not_found' | 'limit' | 'invalid_args' } {
    if (this.destroyed) return { ok: false, code: 'stale' };
    const existing = this.registry.get(blockId);
    if (!existing) return { ok: false, code: 'not_found' };
    if (existing.generation !== generation) return { ok: false, code: 'stale' };

    if (artifact.kind === 'sandbox' && this.countLiveSandboxes(blockId) >= VISUAL_LIMITS.maxLiveSandboxes) {
      return { ok: false, code: 'limit' };
    }

    const oldDisposer = existing.disposer;
    existing.disposer = undefined;
    if (oldDisposer) {
      try {
        oldDisposer();
      } catch {
        // ignore
      }
    }

    const card = existing.card;
    const hadFocus = typeof document !== 'undefined' && card.contains(document.activeElement);
    card.replaceChildren();
    card.className = 'oc-wb-card';
    card.setAttribute('data-wb-block', blockId);
    card.setAttribute('data-wb-status', 'ready');

    if (artifact.kind === 'sketch') {
      card.setAttribute('aria-label', artifact.spec.title || 'Tableau blanc');
      if (this.titleEl && this.titleEl.textContent === artifact.spec.title) {
        this.titleEl.textContent = 'Tableau blanc';
      }
    } else {
      const titleEl = document.createElement('h3');
      titleEl.className = 'oc-wb-card-title';
      titleEl.textContent = artifact.spec.title || 'Page blanche';
      card.appendChild(titleEl);

      if ('subtitle' in artifact.spec && artifact.spec.subtitle) {
        const subEl = document.createElement('p');
        subEl.className = 'oc-wb-card-sub';
        subEl.textContent = artifact.spec.subtitle;
        card.appendChild(subEl);
      }
    }

    const { host, inkSvg } = this.createVisualStage(card);

    const newKind: RegistryKind =
      artifact.kind === 'sketch'
        ? 'sketch'
        : artifact.kind === 'flow'
          ? 'animated-flow'
          : artifact.kind === '3d'
            ? 'scene-3d'
            : 'sandbox';

    const idx = this.blocks.findIndex((b) => b.id === blockId);
    const updatedBlock: WhiteboardBlock =
      artifact.kind === 'sketch'
        ? { id: blockId, kind: 'sketch', spec: artifact.spec }
        : artifact.kind === 'flow'
          ? { id: blockId, kind: 'animated-flow', spec: artifact.spec }
          : artifact.kind === '3d'
            ? { id: blockId, kind: 'scene-3d', spec: artifact.spec }
            : { id: blockId, kind: 'sandbox', spec: artifact.spec };
    if (idx >= 0) this.blocks[idx] = updatedBlock;
    else this.blocks.push(updatedBlock);

    existing.kind = newKind;
    existing.host = host;
    existing.inkSvg = inkSvg;
    existing.spec = artifact.spec;
    existing.revision = 1;
    existing.savedState = undefined;
    existing.onSandboxReady = opts.onSandboxReady;

    this.mountRichEntry(existing);
    if (hadFocus && typeof (card as HTMLElement).focus === 'function') {
      card.tabIndex = -1;
      card.focus();
    }
    if (artifact.kind !== 'sandbox') {
      this.emitSnapshot(existing);
    }
    return { ok: true, revision: existing.revision };
  }

  failPendingVisual(
    blockId: string,
    generation: number,
    message: string,
    onRetry: () => void,
  ): boolean {
    if (this.destroyed) return false;
    const entry = this.registry.get(blockId);
    if (!entry || entry.generation !== generation || entry.kind !== 'pending') return false;

    const spec = entry.spec as { title: string; firstFact: string; generation: number };
    entry.card.setAttribute('data-wb-status', 'error');
    entry.host.replaceChildren();

    const factEl = document.createElement('p');
    factEl.className = 'oc-wb-first-fact';
    factEl.textContent = spec.firstFact;

    const errRow = document.createElement('div');
    errRow.className = 'oc-wb-error-row';

    const errMsg = document.createElement('p');
    errMsg.className = 'oc-wb-error-msg';
    errMsg.textContent = message;

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'oc-wb-ctrl-btn is-primary oc-wb-retry-btn';
    retryBtn.textContent = 'Réessayer';
    retryBtn.addEventListener('click', () => onRetry());

    errRow.append(errMsg, retryBtn);
    entry.host.append(factEl, errRow);
    return true;
  }

  removeBlock(blockId: string): boolean {
    const entry = this.registry.get(blockId);
    if (entry) {
      this.registry.delete(blockId);
      const d = entry.disposer;
      entry.disposer = undefined;
      if (d) {
        try {
          d();
        } catch {
          // ignore
        }
      }
      entry.card.remove();
    }
    const prevLen = this.blocks.length;
    this.blocks = this.blocks.filter((b) => b.id !== blockId);
    if (this.blocks.length === 0 && !this.destroyed) {
      this.renderEmpty();
    }
    return this.blocks.length !== prevLen || Boolean(entry);
  }

  drawGauge(spec: WhiteboardGaugeSpec): string {
    this.ensureBodyReady();
    const id = `wb_${++this.seq}`;
    this.blocks.push({ id, kind: 'gauge', spec });
    this.open(spec.title);

    const span = Math.max(0.0001, spec.max - spec.min);
    const pct = Math.max(2, Math.min(98, ((spec.value - spec.min) / span) * 100));
    const targetPct =
      typeof spec.targetMax === 'number'
        ? Math.max(2, Math.min(98, ((spec.targetMax - spec.min) / span) * 100))
        : null;

    const targetBadge =
      typeof spec.targetMin === 'number' && typeof spec.targetMax === 'number'
        ? `Cible : ${spec.targetMin} – ${spec.targetMax} ${spec.unit}`
        : typeof spec.targetMax === 'number'
          ? `Objectif < ${spec.targetMax} ${spec.unit}`
          : typeof spec.targetMin === 'number'
            ? `Objectif > ${spec.targetMin} ${spec.unit}`
            : '';

    const card = document.createElement('section');
    card.className = 'oc-wb-card';
    card.setAttribute('data-wb-block', id);
    card.innerHTML = `
      <h3 class="oc-wb-card-title">${escapeHtml(spec.title)}</h3>
      <div class="oc-wb-gauge-top">
        <div>
          <span class="oc-wb-gauge-val">${escapeHtml(String(spec.value).replace('.', ','))}</span>
          <span class="oc-wb-gauge-unit">${escapeHtml(spec.unit)}</span>
        </div>
        ${targetBadge ? `<span class="oc-wb-gauge-target">${escapeHtml(targetBadge)}</span>` : ''}
      </div>
      <div class="oc-wb-gauge-bar-wrap">
        <div class="oc-wb-gauge-bar"></div>
        ${targetPct !== null ? `<div class="oc-wb-gauge-target-line" style="left:${targetPct.toFixed(1)}%"></div>` : ''}
        <div class="oc-wb-gauge-pin" style="left: 4%"></div>
      </div>
      <div class="oc-wb-gauge-axis">
        <span>${escapeHtml(String(spec.min).replace('.', ','))} ${escapeHtml(spec.unit)}</span>
        ${typeof spec.targetMax === 'number' ? `<span>Cible ${escapeHtml(String(spec.targetMax).replace('.', ','))}</span>` : ''}
        <span>${escapeHtml(String(spec.max).replace('.', ','))} ${escapeHtml(spec.unit)}</span>
      </div>
      ${spec.caption ? `<p class="oc-wb-caption">${escapeHtml(spec.caption)}</p>` : ''}
    `;

    this.bodyEl.appendChild(card);
    // Animate pin sliding to the patient's value
    requestAnimationFrame(() => {
      const pin = card.querySelector('.oc-wb-gauge-pin') as HTMLElement | null;
      if (pin) pin.style.left = `${pct.toFixed(1)}%`;
    });
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return id;
  }

  drawSchedule(spec: WhiteboardScheduleSpec): string {
    this.ensureBodyReady();
    const id = `wb_${++this.seq}`;
    this.blocks.push({ id, kind: 'schedule', spec });
    this.open(spec.title);

    const slotsHtml = spec.slots
      .map(
        (slot) => `
          <div class="oc-wb-slot">
            <div class="oc-wb-slot-time" data-accent="${escapeHtml(slot.accent ?? 'slate')}">${escapeHtml(slot.time)}</div>
            <div>
              <div>
                <span class="oc-wb-slot-main">${escapeHtml(slot.label)}</span>
                <span class="oc-wb-slot-dose">${escapeHtml(slot.dose)}</span>
              </div>
              ${slot.note ? `<div class="oc-wb-slot-note">${escapeHtml(slot.note)}</div>` : ''}
            </div>
          </div>
        `,
      )
      .join('');

    const card = document.createElement('section');
    card.className = 'oc-wb-card';
    card.setAttribute('data-wb-block', id);
    card.innerHTML = `
      <h3 class="oc-wb-card-title">${escapeHtml(spec.title)}</h3>
      ${spec.subtitle ? `<p class="oc-wb-card-sub">${escapeHtml(spec.subtitle)}</p>` : ''}
      <div class="oc-wb-slots">${slotsHtml}</div>
    `;

    this.bodyEl.appendChild(card);
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return id;
  }

  drawSteps(spec: WhiteboardStepsSpec): string {
    this.ensureBodyReady();
    const id = `wb_${++this.seq}`;
    this.blocks.push({ id, kind: 'steps', spec });
    this.open(spec.title);

    const itemsHtml = spec.steps
      .map(
        (step, idx) => `
          <li class="oc-wb-step">
            <div class="oc-wb-step-num">${idx + 1}</div>
            <div>
              <div class="oc-wb-step-title">
                ${escapeHtml(step.title)}
                ${step.tag ? `<span class="oc-wb-step-tag">${escapeHtml(step.tag)}</span>` : ''}
              </div>
              <div class="oc-wb-step-detail">${escapeHtml(step.detail)}</div>
            </div>
          </li>
        `,
      )
      .join('');

    const card = document.createElement('section');
    card.className = 'oc-wb-card';
    card.setAttribute('data-wb-block', id);
    card.innerHTML = `
      <h3 class="oc-wb-card-title">${escapeHtml(spec.title)}</h3>
      ${spec.subtitle ? `<p class="oc-wb-card-sub">${escapeHtml(spec.subtitle)}</p>` : ''}
      <ol class="oc-wb-steps">${itemsHtml}</ol>
    `;

    this.bodyEl.appendChild(card);
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return id;
  }

  drawDiagram(spec: WhiteboardDiagramSpec): string {
    this.ensureBodyReady();
    const id = `wb_${++this.seq}`;
    const safeSvg = sanitizeWhiteboardSvg(spec.svg);
    this.blocks.push({ id, kind: 'diagram', spec: { ...spec, svg: safeSvg } });
    this.open(spec.title);

    const card = document.createElement('section');
    card.className = 'oc-wb-card';
    card.setAttribute('data-wb-block', id);
    card.innerHTML = `
      <h3 class="oc-wb-card-title">${escapeHtml(spec.title)}</h3>
      ${spec.subtitle ? `<p class="oc-wb-card-sub">${escapeHtml(spec.subtitle)}</p>` : ''}
      <div class="oc-wb-diagram-box">${safeSvg}</div>
      ${spec.caption ? `<p class="oc-wb-caption">${escapeHtml(spec.caption)}</p>` : ''}
    `;

    this.bodyEl.appendChild(card);

    // Animate SVG strokes drawing on live (hand-drawn whiteboard feel!)
    const strokes = Array.from(card.querySelectorAll('svg path, svg line, svg polyline, svg circle, svg ellipse'));
    strokes.forEach((el, idx) => {
      const geom = el as SVGGeometryElement;
      if (typeof geom.getTotalLength !== 'function') return;
      try {
        const len = geom.getTotalLength();
        if (!Number.isFinite(len) || len < 4) return;
        geom.style.strokeDasharray = `${len}`;
        geom.style.strokeDashoffset = `${len}`;
        geom.style.transition = `stroke-dashoffset 680ms cubic-bezier(0.22, 1, 0.36, 1) ${Math.min(idx * 90, 450)}ms`;
        requestAnimationFrame(() => {
          geom.style.strokeDashoffset = '0';
        });
      } catch {
        // Non-stroked element
      }
    });

    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return id;
  }


  drawSketchBoard(
    rawSpec: SketchBoardSpec,
    opts: { startProgressive?: boolean; generation?: number; fromDirector?: boolean } = {},
  ): string {
    const validated = validateSketchBoardSpec(rawSpec);
    if (!validated.ok) {
      throw new Error(`Invalid SketchBoardSpec: ${validated.error}`);
    }
    const spec = validated.value;
    this.ensureBodyReady();
    if (!opts.fromDirector) this.emitLifecycle('direct-draw');
    const id = `wb_${++this.seq}`;
    this.blocks.push({ id, kind: 'sketch', spec });
    this.openInstant('Tableau blanc');

    const card = document.createElement('section');
    card.className = 'oc-wb-card';
    card.setAttribute('data-wb-block', id);
    card.setAttribute('data-wb-status', 'ready');

    const { host, inkSvg } = this.createVisualStage(card);

    const entry: RegistryEntry = {
      id,
      kind: 'sketch',
      card,
      host,
      inkSvg,
      ink: { strokes: new Map(), annotations: new Map() },
      spec,
      generation: opts.generation ?? 0,
      revision: 1,
    };
    this.registry.set(id, entry);
    this.bodyEl.appendChild(card);
    this.mountRichEntry(entry);
    if (opts.startProgressive === false) {
      entry.sketchController?.revealAll();
    }
    card.scrollIntoView({ behavior: 'smooth', block: 'end' });
    this.emitSnapshot(entry);
    return id;
  }

  drawAnimatedFlow(spec: AnimatedFlowSpec, opts: { generation?: number; fromDirector?: boolean } = {}): string {
    if (!opts.fromDirector) this.emitLifecycle('direct-draw');
    const validated = validateAnimatedFlowSpec(spec);
    const safeSpec = validated.ok ? validated.value : spec;
    this.ensureBodyReady();
    const id = `wb_${++this.seq}`;
    this.blocks.push({ id, kind: 'animated-flow', spec: safeSpec });
    this.open(safeSpec.title);

    const card = document.createElement('section');
    card.className = 'oc-wb-card';
    card.setAttribute('data-wb-block', id);

    const titleEl = document.createElement('h3');
    titleEl.className = 'oc-wb-card-title';
    titleEl.textContent = safeSpec.title || 'Schéma animé';
    card.appendChild(titleEl);

    if (safeSpec.subtitle) {
      const subEl = document.createElement('p');
      subEl.className = 'oc-wb-card-sub';
      subEl.textContent = safeSpec.subtitle;
      card.appendChild(subEl);
    }

    const { host, inkSvg } = this.createVisualStage(card);
    this.bodyEl.appendChild(card);

    const entry: RegistryEntry = {
      id,
      kind: 'animated-flow',
      card,
      host,
      inkSvg,
      ink: { strokes: new Map(), annotations: new Map() },
      spec: safeSpec,
      generation: opts.generation ?? this.seq,
      revision: 1,
    };
    this.registry.set(id, entry);
    this.mountRichEntry(entry);
    this.emitSnapshot(entry);

    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return id;
  }

  draw3DScene(spec: Scene3DSpec, opts: { generation?: number; fromDirector?: boolean } = {}): string {
    if (!opts.fromDirector) this.emitLifecycle('direct-draw');
    const validated = validateScene3DSpec(spec);
    const safeSpec = validated.ok ? validated.value : spec;
    this.ensureBodyReady();
    const id = `wb_${++this.seq}`;
    this.blocks.push({ id, kind: 'scene-3d', spec: safeSpec });
    this.open(safeSpec.title);

    const card = document.createElement('section');
    card.className = 'oc-wb-card';
    card.setAttribute('data-wb-block', id);

    const titleEl = document.createElement('h3');
    titleEl.className = 'oc-wb-card-title';
    titleEl.textContent = safeSpec.title || 'Scène 3D';
    card.appendChild(titleEl);

    if (safeSpec.subtitle) {
      const subEl = document.createElement('p');
      subEl.className = 'oc-wb-card-sub';
      subEl.textContent = safeSpec.subtitle;
      card.appendChild(subEl);
    }

    const { host, inkSvg } = this.createVisualStage(card);
    this.bodyEl.appendChild(card);

    const entry: RegistryEntry = {
      id,
      kind: 'scene-3d',
      card,
      host,
      inkSvg,
      ink: { strokes: new Map(), annotations: new Map() },
      spec: safeSpec,
      generation: opts.generation ?? this.seq,
      revision: 1,
    };
    this.registry.set(id, entry);
    this.mountRichEntry(entry);
    this.emitSnapshot(entry);

    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return id;
  }

  drawSandbox(
    spec: SandboxSpec,
    opts: { generation?: number; fromDirector?: boolean; onReady?: () => void } = {},
  ): string {
    if (!opts.fromDirector) this.emitLifecycle('direct-draw');
    if (this.countLiveSandboxes() >= VISUAL_LIMITS.maxLiveSandboxes) {
      throw new Error(`Sandbox limit reached (max ${VISUAL_LIMITS.maxLiveSandboxes})`);
    }
    const validated = validateSandboxSpec(spec);
    if (!validated.ok) {
      throw new Error(`Invalid sandbox spec: ${validated.error}`);
    }
    this.ensureBodyReady();
    const id = `wb_${++this.seq}`;
    this.blocks.push({ id, kind: 'sandbox', spec: validated.value });
    this.open(validated.value.title);

    const card = document.createElement('section');
    card.className = 'oc-wb-card';
    card.setAttribute('data-wb-block', id);

    const titleEl = document.createElement('h3');
    titleEl.className = 'oc-wb-card-title';
    titleEl.textContent = validated.value.title;
    card.appendChild(titleEl);

    const { host, inkSvg } = this.createVisualStage(card);
    this.bodyEl.appendChild(card);

    const entry: RegistryEntry = {
      id,
      kind: 'sandbox',
      card,
      host,
      inkSvg,
      ink: { strokes: new Map(), annotations: new Map() },
      spec: validated.value,
      generation: opts.generation ?? this.seq,
      revision: 1,
      onSandboxReady: opts.onReady,
    };
    this.registry.set(id, entry);
    this.mountRichEntry(entry);

    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return id;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.openState = false;
    this.emitLifecycle('destroy');
    this.disposeAllRegistryEntries();
    this.visualListeners.clear();
    this.lifecycleListeners.clear();
    this.backdrop.remove();
    this.panel.remove();
  }
}
