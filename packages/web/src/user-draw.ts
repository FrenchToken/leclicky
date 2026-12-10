import type { ViewportRect } from './dom-snapshot.js';

export interface InkPoint { x: number; y: number }

const cross = (a: InkPoint, b: InkPoint, c: InkPoint) =>
  (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

function intersects(a: InkPoint, b: InkPoint, c: InkPoint, d: InkPoint): boolean {
  return Math.max(a.x, b.x) >= Math.min(c.x, d.x) && Math.max(c.x, d.x) >= Math.min(a.x, b.x) &&
    Math.max(a.y, b.y) >= Math.min(c.y, d.y) && Math.max(c.y, d.y) >= Math.min(a.y, b.y) &&
    cross(a, b, c) * cross(a, b, d) <= 0 && cross(c, d, a) * cross(c, d, b) <= 0;
}

function insidePolygon(point: InkPoint, polygon: readonly InkPoint[]): boolean {
  let inside = false;
  let prev = polygon[polygon.length - 1]!;
  for (const next of polygon) {
    if ((prev.y > point.y) !== (next.y > point.y) &&
        point.x < (next.x - prev.x) * (point.y - prev.y) / (next.y - prev.y) + prev.x) inside = !inside;
    prev = next;
  }
  return inside;
}

export function polygonHitsRect(polygon: readonly InkPoint[], rect: ViewportRect): boolean {
  if (!polygon.length) return false;
  const { x, y, width, height } = rect;
  const right = x + width, bottom = y + height;
  if (polygon.some((p) => p.x >= x && p.x <= right && p.y >= y && p.y <= bottom)) return true;
  const corners = [{ x, y }, { x: right, y }, { x: right, y: bottom }, { x, y: bottom }];
  if (corners.some((p) => insidePolygon(p, polygon))) return true;
  return polygon.some((p, i) => corners.some((c, j) =>
    intersects(p, polygon[(i + 1) % polygon.length]!, c, corners[(j + 1) % 4]!)));
}

export function selectionBounds(points: readonly InkPoint[], padding = 8): ViewportRect {
  const x = Math.min(...points.map((p) => p.x)) - padding;
  const y = Math.min(...points.map((p) => p.y)) - padding;
  return { x, y, width: Math.max(...points.map((p) => p.x)) + padding - x,
    height: Math.max(...points.map((p) => p.y)) + padding - y };
}

export class UserDraw {
  private pointer: number | null = null;
  private ink: InkPoint[] = [];
  private readonly strokes: InkPoint[][] = [];
  private enabled = false;

  constructor(readonly canvas: HTMLCanvasElement, private readonly onStroke: (points: readonly InkPoint[]) => void) {
    this.setPenMode(false);
    canvas.addEventListener('pointerdown', this.start);
    canvas.addEventListener('pointermove', this.move);
    canvas.addEventListener('pointerup', this.end);
    canvas.addEventListener('pointercancel', this.cancel);
    canvas.addEventListener('lostpointercapture', this.cancel);
    window.addEventListener('resize', this.render);
  }

  setPenMode(on: boolean): void {
    this.enabled = on;
    this.canvas.style.pointerEvents = on ? 'auto' : 'none';
    this.canvas.style.touchAction = on ? 'none' : 'auto';
    this.canvas.style.cursor = on ? 'crosshair' : '';
    if (!on) this.release();
  }

  private start = (e: PointerEvent) => {
    if (!this.enabled || this.pointer !== null || e.button !== 0) return;
    try { this.canvas.setPointerCapture(e.pointerId); } catch { return; }
    this.pointer = e.pointerId;
    this.ink = [{ x: e.clientX, y: e.clientY }];
    this.render();
  };

  private move = (e: PointerEvent) => {
    if (e.pointerId !== this.pointer) return;
    const samples = e.getCoalescedEvents?.() ?? [];
    for (const p of samples.length ? samples : [e]) this.ink.push({ x: p.clientX, y: p.clientY });
    this.render();
  };

  private end = (e: PointerEvent) => {
    if (e.pointerId !== this.pointer) return;
    this.ink.push({ x: e.clientX, y: e.clientY });
    const points = this.ink;
    this.strokes.push(points);
    if (this.strokes.length > 12) this.strokes.shift();
    this.release();
    this.onStroke(points);
  };

  private cancel = (e: PointerEvent) => {
    if (e.pointerId === this.pointer) this.release();
  };

  private release(): void {
    const id = this.pointer;
    this.pointer = null;
    this.ink = [];
    if (id !== null && this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id);
    this.render();
  }

  private render = () => {
    const { width, height, left, top } = this.canvas.getBoundingClientRect();
    const scale = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(width * scale), h = Math.round(height * scale);
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.lineWidth = 3;
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.strokeStyle = '#ff814d';
    ctx.shadowColor = '#ff814d';
    ctx.shadowBlur = 6;
    for (const stroke of [...this.strokes, this.ink]) {
      const first = stroke[0];
      if (!first) continue;
      ctx.beginPath();
      ctx.moveTo(first.x - left, first.y - top);
      for (let i = 1; i < stroke.length; i++) {
        const a = stroke[i - 1]!, b = stroke[i]!;
        ctx.quadraticCurveTo(a.x - left, a.y - top, (a.x + b.x) / 2 - left, (a.y + b.y) / 2 - top);
      }
      const last = stroke[stroke.length - 1]!;
      ctx.lineTo(last.x - left, last.y - top);
      ctx.stroke();
    }
  };

  undo(): void { this.strokes.pop(); this.render(); }
  clear(): void { this.strokes.length = 0; this.release(); }

  destroy(): void {
    this.setPenMode(false);
    this.canvas.removeEventListener('pointerdown', this.start);
    this.canvas.removeEventListener('pointermove', this.move);
    this.canvas.removeEventListener('pointerup', this.end);
    this.canvas.removeEventListener('pointercancel', this.cancel);
    this.canvas.removeEventListener('lostpointercapture', this.cancel);
    window.removeEventListener('resize', this.render);
  }
}
