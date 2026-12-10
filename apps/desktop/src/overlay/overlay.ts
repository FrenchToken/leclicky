// Overlay renderer (one per display, D6). Renders OverlayRenderMessage into SVG marks.
// Root is click-through (pointer-events:none). Geometry arrives in GlobalPt; we subtract
// displayOrigin to get OverlayLocal (D3). Live geometry is pushed to main for the test hooks.
import type { GlobalPoint, GlobalRect, OverlayCommand, OverlayDrawCommand, OverlayRenderMessage } from '../shared/contracts';
import { IPC } from '../shared/ipc-channels';
import { TIMING } from './geometry';
import { buildMark, svg, type BuiltMark } from './marks';
import { MAX_MARKS, planEviction } from './policy';
import { cancelTweens, drawOnEndsAt, finishDrawing, tween } from './tween';
import { linear } from './geometry';

type MarkState = 'drawing' | 'drawn' | 'fading';
type EndReason = 'faded' | 'evicted' | 'cleared' | 'replaced';

interface Mark {
  id: string;
  cmd: OverlayDrawCommand;
  built: BuiltMark;
  state: MarkState;
  order: number;
  createdAt: number;
  drawEndsAt: number;
  lingerTimer: number | null;
  drawnTimer: number | null;
}

export interface OverlayMarkGeometry {
  id: string; kind: string; epoch: number; precision: string; ink: string; state: MarkState;
  /** GlobalPt bounding box of the whole <g> (SVG getBBox + displayOrigin). */
  bbox: GlobalRect;
  /** GlobalPt bounds of the main shape (no label) and of the label pill. */
  shapeBBox: GlobalRect;
  labelBBox?: GlobalRect;
  opacity: number;
}

const api = window.openclicky;
const displayId = api.displayId ?? 'unknown';
const root = document.getElementById('overlay-root') as unknown as SVGSVGElement;
const defs = svg('defs', {}, root);
// Soft shadow under label pills.
const filter = svg('filter', { id: 'pill-shadow', x: '-20%', y: '-40%', width: '140%', height: '190%' }, defs);
svg('feDropShadow', { dx: 0, dy: 1, stdDeviation: 1.6, 'flood-color': '#14161A', 'flood-opacity': 0.3 }, filter);
const gate = svg('g', { id: 'capture-gate' }, root); // D5 opacity gate (instant)
const dimLayer = svg('g', { id: 'dim-layer' }, gate); // D9 dim to 45 % while listening
const layer = svg('g', { id: 'marks' }, dimLayer);

const marks = new Map<string, Mark>();
let order = 0;
let origin: GlobalPoint = { x: 0, y: 0 };
let lingerRunning = true; // the app starts idle: marks drawn now linger (main pauses it on any turn)
let dimmed = false;
let gateOpacity = 1;
let pointerMarkId: string | null = null;
const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)');
let forcedReducedMotion: boolean | undefined;
const reducedMotion = (): boolean => forcedReducedMotion ?? mq?.matches ?? false;

const screenRect = (): GlobalRect => ({ x: 0, y: 0, width: window.innerWidth, height: window.innerHeight });

function report(id: string, state: string): void {
  api.send(IPC.overlay.markState, { displayId, id, state });
  scheduleGeometry();
}

// ── geometry for tests ─────────────────────────────────────
let geoTimer: number | null = null;
function toGlobal(r: { x: number; y: number; width: number; height: number }): GlobalRect {
  return { x: r.x + origin.x, y: r.y + origin.y, width: r.width, height: r.height };
}
function geometry(): OverlayMarkGeometry[] {
  return [...marks.values()].map((m) => {
    const b = m.built.g.getBBox();
    return {
      id: m.id, kind: m.cmd.kind, epoch: m.cmd.turnEpoch, precision: m.cmd.precision, ink: m.cmd.ink, state: m.state,
      bbox: toGlobal(b),
      shapeBBox: toGlobal(m.built.shapeBounds),
      labelBBox: m.built.labelBounds ? toGlobal(m.built.labelBounds) : undefined,
      opacity: Number(m.built.g.getAttribute('opacity') ?? '1'),
    };
  });
}
function scheduleGeometry(): void {
  if (geoTimer !== null) return;
  geoTimer = window.setTimeout(() => {
    geoTimer = null;
    api.send(IPC.overlay.geometry, { displayId, origin, marks: geometry() });
  }, 16);
}

// ── lifecycle ──────────────────────────────────────────────
function removeMark(m: Mark, reason: EndReason): void {
  if (m.lingerTimer !== null) clearTimeout(m.lingerTimer);
  if (m.drawnTimer !== null) clearTimeout(m.drawnTimer);
  cancelTweens(m.id);
  m.built.g.remove();
  for (const c of defs.querySelectorAll('clipPath')) if ((c as SVGElement).dataset['owner'] === m.id) c.remove();
  marks.delete(m.id);
  if (pointerMarkId === m.id) pointerMarkId = null;
  report(m.id, reason);
}

function fadeOut(m: Mark, ms: number, reason: EndReason): void {
  if (m.state === 'fading') return;
  m.state = 'fading';
  if (m.lingerTimer !== null) { clearTimeout(m.lingerTimer); m.lingerTimer = null; }
  cancelTweens(m.id);
  const from = Number(m.built.g.getAttribute('opacity') ?? '1');
  tween(m.id, {
    duration: ms,
    easing: linear,
    apply: (k) => m.built.g.setAttribute('opacity', String(from * (1 - k))),
    onDone: () => removeMark(m, reason),
  });
  scheduleGeometry();
}

function scheduleLinger(m: Mark): void {
  if (!lingerRunning || m.state === 'fading') return;
  if (m.lingerTimer !== null) clearTimeout(m.lingerTimer);
  const wait = Math.max(0, m.drawEndsAt - performance.now()) + TIMING.lingerMs;
  m.lingerTimer = window.setTimeout(() => {
    m.lingerTimer = null;
    fadeOut(m, reducedMotion() ? TIMING.reducedMotionFadeMs * 2 : TIMING.lingerFadeMs, 'faded');
  }, wait);
}

function draw(cmd: OverlayDrawCommand): void {
  if (marks.has(cmd.id)) return;
  // Local safety for the 3-mark rule; main enforces it globally across displays.
  const live = [...marks.values()].filter((m) => m.state !== 'fading').sort((a, b) => a.order - b.order);
  const { evict } = planEviction(live.map((m) => m.id), [cmd.id], MAX_MARKS);
  for (const id of evict) fadeOut(marks.get(id)!, TIMING.evictFadeMs, 'evicted');
  const prevPointer = pointerMarkId ? marks.get(pointerMarkId) : undefined;
  const isPointer = cmd.precision === 'precise' && (cmd.kind === 'pointer' || (cmd.kind === 'arrow' && Math.hypot(cmd.to.x - cmd.from.x, cmd.to.y - cmd.from.y) < 48));
  const built = buildMark(cmd, {
    origin,
    screen: screenRect(),
    reducedMotion: reducedMotion(),
    layer,
    defs,
    obstacles: () => [...marks.values()].filter((m) => m.state !== 'fading').flatMap((m) => [m.built.shapeBounds, ...(m.built.labelBounds ? [m.built.labelBounds] : [])]),
    lastPointerAt: () => (prevPointer && prevPointer.state !== 'fading' ? prevPointer.built.pointerAt ?? null : null),
  });
  // The pointer is one object: a new one glides from the old one, which leaves at once.
  if (isPointer && prevPointer) removeMark(prevPointer, 'replaced');
  if (isPointer) pointerMarkId = cmd.id;
  const now = performance.now();
  const m: Mark = {
    id: cmd.id, cmd, built, state: 'drawing', order: order++, createdAt: now,
    drawEndsAt: Math.max(now + built.drawMs, drawOnEndsAt(cmd.id)), lingerTimer: null, drawnTimer: null,
  };
  marks.set(cmd.id, m);
  report(cmd.id, 'drawing');
  armDrawn(m);
  scheduleLinger(m);
}

function armDrawn(m: Mark): void {
  if (m.drawnTimer !== null) clearTimeout(m.drawnTimer);
  const wait = Math.max(0, Math.max(m.drawEndsAt, drawOnEndsAt(m.id)) - performance.now());
  m.drawnTimer = window.setTimeout(() => {
    m.drawnTimer = null;
    const pending = drawOnEndsAt(m.id) - performance.now();
    if (pending > 1) { m.drawEndsAt = performance.now() + pending; armDrawn(m); return; }
    if (m.state === 'drawing') { m.state = 'drawn'; report(m.id, 'drawn'); }
  }, wait + 1);
}

function clear(ids?: string[]): void {
  const targets = ids?.length ? ids.map((id) => marks.get(id)).filter((m): m is Mark => !!m) : [...marks.values()];
  for (const m of targets) fadeOut(m, TIMING.evictFadeMs, 'cleared');
}

function setDim(on: boolean): void {
  if (dimmed === on) return;
  dimmed = on;
  const from = Number(dimLayer.getAttribute('opacity') ?? '1');
  const to = on ? TIMING.dimOpacity : 1;
  cancelTweens('__dim');
  tween('__dim', { duration: TIMING.dimMs, easing: linear, apply: (k) => dimLayer.setAttribute('opacity', String(from + (to - from) * k)) });
}

function setGate(value: number): void {
  gateOpacity = value;
  gate.setAttribute('opacity', String(value));
  // Ack after the change has been painted: two frames, with a timer fallback when rAF is paused.
  let acked = false;
  const ack = () => {
    if (acked) return;
    acked = true;
    api.send(IPC.overlay.opacityAck, { displayId, value });
  };
  requestAnimationFrame(() => requestAnimationFrame(ack));
  window.setTimeout(ack, 120);
}

function handle(msg: OverlayRenderMessage): void {
  origin = msg.displayOrigin ?? origin;
  if (typeof msg.reducedMotion === 'boolean') forcedReducedMotion = msg.reducedMotion;
  switch (msg.type) {
    case 'draw':
      for (const c of msg.commands ?? []) {
        if (c.kind === 'clear') clear((c as Extract<OverlayCommand, { kind: 'clear' }>).ids);
        else draw(c);
      }
      break;
    case 'clear':
      clear(msg.ids);
      break;
    case 'dim':
      setDim(true);
      break;
    case 'undim':
      setDim(false);
      break;
    case 'finish-drawing':
      finishDrawing(TIMING.finishDrawingMs);
      for (const m of marks.values()) {
        if (m.state === 'drawing') { m.drawEndsAt = Math.min(m.drawEndsAt, performance.now() + TIMING.finishDrawingMs); armDrawn(m); }
      }
      break;
    case 'linger-start':
      lingerRunning = true;
      for (const m of marks.values()) scheduleLinger(m);
      break;
    case 'linger-pause':
      lingerRunning = false;
      for (const m of marks.values()) if (m.lingerTimer !== null) { clearTimeout(m.lingerTimer); m.lingerTimer = null; }
      break;
    case 'opacity':
      setGate(typeof msg.value === 'number' ? msg.value : 1);
      break;
  }
  scheduleGeometry();
}

api.on(IPC.overlay.render, (payload) => handle(payload as OverlayRenderMessage));

// Test / debug surface for executeJavaScript (main world).
(window as unknown as { __openclickyOverlay: unknown }).__openclickyOverlay = {
  geometry,
  state: () => ({ displayId, origin, lingerRunning, dimmed, gateOpacity, reducedMotion: reducedMotion(), count: marks.size }),
};

window.addEventListener('resize', scheduleGeometry);
api.send(IPC.overlay.ready, { displayId });
