// OverlayDispatcher (SPEC §D.2, §G.3, D9, D10, D11). Pure: no Electron import, unit-tested.
// Routes each command to the display(s) its geometry touches, enforces the global 3-mark rule,
// clears older turns when a new turn draws, holds delayed commands so a barge-in can drop them,
// and tracks what each overlay renderer reports (drawn / faded / evicted / cleared).
import type {
  DisplayInfo,
  GlobalRect,
  OverlayCommand,
  OverlayDrawCommand,
  OverlayRenderMessage,
} from '../shared/contracts';
import { displaysForCommand, overlayCommandBounds } from '../shared/coords';
import { MAX_MARKS, marksFromOlderTurns, planEviction, type LiveMarkRef } from '../overlay/policy';

/** Widening of a command's geometry before testing display edges (ring padding + stroke + casing). */
export const ROUTE_PADDING_PT = 24;

export type BroadcastType = 'dim' | 'undim' | 'finish-drawing' | 'linger-start' | 'linger-pause';

export interface DispatcherDeps {
  displays(): DisplayInfo[];
  send(displayId: string, msg: OverlayRenderMessage): void;
  /** Called whenever the set of live marks changes (HUD marksVisible). */
  onChange?(liveCount: number): void;
  reducedMotion?(): boolean | undefined;
}

export interface LiveMark {
  cmd: OverlayDrawCommand;
  displays: Set<string>;
  order: number;
  sentAtMs: number;
  state: 'drawing' | 'drawn';
  /** Rendered GlobalPt bbox reported by the overlay (union over displays), when known. */
  renderedBBox?: GlobalRect;
}

export interface DrawLogEntry { id: string; kind: string; epoch: number; atMs: number; displays: string[] }

interface PendingDelayed { cmd: OverlayDrawCommand; timer: ReturnType<typeof setTimeout> }

export class OverlayDispatcher {
  private readonly live = new Map<string, LiveMark>();
  private readonly pending = new Map<string, PendingDelayed>();
  private readonly waiters = new Set<() => void>();
  private order = 0;
  /** Every command actually sent to a renderer, in order (test hooks: "no old-epoch draw after barge-in"). */
  readonly drawLog: DrawLogEntry[] = [];

  constructor(private readonly deps: DispatcherDeps) {}

  /** Displays (ids) that must render `cmd`. */
  routeFor(cmd: OverlayCommand): string[] {
    return displaysForCommand(cmd, this.deps.displays(), ROUTE_PADDING_PT).map((d) => d.id);
  }

  /**
   * Draws commands: `clear` at once, commands with `delayMs` after their delay (droppable),
   * the rest at once. Returns the ids that were sent or scheduled.
   */
  draw(commands: OverlayCommand[]): string[] {
    const now: OverlayDrawCommand[] = [];
    const out: string[] = [];
    for (const c of commands) {
      if (c.kind === 'clear') {
        this.flush(now);
        this.clear(c.ids);
        continue;
      }
      out.push(c.id);
      if (c.delayMs && c.delayMs > 0) {
        const timer = setTimeout(() => {
          this.pending.delete(c.id);
          this.drawNow([c]);
        }, c.delayMs);
        this.pending.set(c.id, { cmd: c, timer });
      } else now.push(c);
    }
    this.flush(now);
    return out;
  }

  private flush(batch: OverlayDrawCommand[]): void {
    if (batch.length) this.drawNow(batch.splice(0, batch.length));
  }

  private drawNow(cmds: OverlayDrawCommand[]): void {
    const displays = this.deps.displays();
    // D9: the first mark of a new turn clears the marks of older turns.
    const maxEpoch = Math.max(...cmds.map((c) => c.turnEpoch));
    const older = marksFromOlderTurns(this.liveRefs(), maxEpoch);
    if (older.length) this.clear(older);
    // D11: max 3 marks; a 4th evicts the oldest.
    const { evict, dropIncoming } = planEviction(this.liveRefs().map((m) => m.id), cmds.map((c) => c.id), MAX_MARKS);
    if (evict.length) this.clear(evict);
    const toSend = cmds.filter((c) => !dropIncoming.includes(c.id) && !this.live.has(c.id));
    const perDisplay = new Map<string, OverlayDrawCommand[]>();
    const nowMs = Date.now();
    for (const c of toSend) {
      const ids = this.routeFor(c);
      for (const id of ids) perDisplay.set(id, [...(perDisplay.get(id) ?? []), c]);
      this.live.set(c.id, { cmd: c, displays: new Set(ids), order: this.order++, sentAtMs: nowMs, state: 'drawing' });
      this.drawLog.push({ id: c.id, kind: c.kind, epoch: c.turnEpoch, atMs: nowMs, displays: ids });
      if (this.drawLog.length > 500) this.drawLog.shift();
    }
    const rm = this.deps.reducedMotion?.();
    for (const [displayId, commands] of perDisplay) {
      const d = displays.find((x) => x.id === displayId);
      if (!d) continue;
      this.deps.send(displayId, {
        type: 'draw',
        displayOrigin: { x: d.bounds.x, y: d.bounds.y },
        commands,
        ...(rm !== undefined ? { reducedMotion: rm } : {}),
      });
    }
    this.changed();
  }

  /** Targetless clear (all) or clear of `ids`. Pending delayed commands with those ids are dropped too. */
  clear(ids?: string[]): void {
    const displays = this.deps.displays();
    if (!ids || ids.length === 0) {
      for (const p of this.pending.values()) clearTimeout(p.timer);
      this.pending.clear();
      this.live.clear();
      for (const d of displays) this.deps.send(d.id, { type: 'clear', displayOrigin: { x: d.bounds.x, y: d.bounds.y } });
      this.changed();
      return;
    }
    const byDisplay = new Map<string, string[]>();
    for (const id of ids) {
      const p = this.pending.get(id);
      if (p) { clearTimeout(p.timer); this.pending.delete(id); }
      const m = this.live.get(id);
      if (!m) continue;
      for (const d of m.displays) byDisplay.set(d, [...(byDisplay.get(d) ?? []), id]);
      this.live.delete(id);
    }
    for (const [displayId, list] of byDisplay) {
      const d = displays.find((x) => x.id === displayId);
      if (d) this.deps.send(displayId, { type: 'clear', displayOrigin: { x: d.bounds.x, y: d.bounds.y }, ids: list });
    }
    this.changed();
  }

  /** D9: drop delayed (unstarted) commands of turns older than `minEpoch`. Returns dropped ids. */
  dropPending(minEpoch: number): string[] {
    const dropped: string[] = [];
    for (const [id, p] of this.pending) {
      if (p.cmd.turnEpoch < minEpoch) {
        clearTimeout(p.timer);
        this.pending.delete(id);
        dropped.push(id);
      }
    }
    return dropped;
  }

  broadcast(type: BroadcastType): void {
    for (const d of this.deps.displays()) this.deps.send(d.id, { type, displayOrigin: { x: d.bounds.x, y: d.bounds.y } });
  }
  finishDrawing(): void { this.broadcast('finish-drawing'); }

  /** Renderer report (IPC.overlay.markState). */
  markState(displayId: string, id: string, state: string): void {
    const m = this.live.get(id);
    if (!m) return;
    if (state === 'drawn') {
      m.state = 'drawn';
      this.wake();
      return;
    }
    if (state === 'faded' || state === 'evicted' || state === 'cleared' || state === 'replaced') {
      m.displays.delete(displayId);
      if (m.displays.size === 0) {
        this.live.delete(id);
        this.changed();
      }
    }
  }

  /** Renderer geometry report: rendered bboxes in GlobalPt (union across displays). */
  setRenderedGeometry(marks: Array<{ id: string; bbox: GlobalRect }>): void {
    for (const g of marks) {
      const m = this.live.get(g.id);
      if (!m) continue;
      const b = m.renderedBBox;
      if (!b) { m.renderedBBox = g.bbox; continue; }
      const x1 = Math.min(b.x, g.bbox.x), y1 = Math.min(b.y, g.bbox.y);
      const x2 = Math.max(b.x + b.width, g.bbox.x + g.bbox.width), y2 = Math.max(b.y + b.height, g.bbox.y + g.bbox.height);
      m.renderedBBox = { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
    }
  }

  /** A display's overlay was destroyed or recreated: its marks are gone. */
  forgetDisplay(displayId: string): void {
    for (const [id, m] of this.live) {
      m.displays.delete(displayId);
      if (m.displays.size === 0) this.live.delete(id);
    }
    this.changed();
  }

  liveMarks(): LiveMark[] {
    return [...this.live.values()].sort((a, b) => a.order - b.order);
  }
  liveCount(): number { return this.live.size; }
  pendingCount(): number { return this.pending.size; }

  /** GlobalPt boxes of every live mark, for the D5 pixel check (rendered bbox, else padded geometry). */
  liveMarkBoxes(): GlobalRect[] {
    return this.liveMarks().map((m) => {
      if (m.renderedBBox) return m.renderedBBox;
      const b = overlayCommandBounds(m.cmd) ?? { x: 0, y: 0, width: 0, height: 0 };
      const p = ROUTE_PADDING_PT + 12;
      return { x: b.x - p, y: b.y - p, width: b.width + 2 * p, height: b.height + 2 * p };
    });
  }

  /** Resolves when every id is drawn (or gone), or after `timeoutMs`. */
  waitDrawn(ids: string[], timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const check = () => ids.every((id) => {
        if (this.pending.has(id)) return false;
        const m = this.live.get(id);
        return !m || m.state === 'drawn';
      });
      if (check()) return resolve();
      const timer = setTimeout(done, timeoutMs);
      const waiter = () => { if (check()) done(); };
      function done() { clearTimeout(timer); self.waiters.delete(waiter); resolve(); }
      const self = this;
      this.waiters.add(waiter);
    });
  }

  dispose(): void {
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    this.live.clear();
    this.waiters.clear();
  }

  private liveRefs(): LiveMarkRef[] {
    return this.liveMarks().map((m) => ({ id: m.cmd.id, epoch: m.cmd.turnEpoch, order: m.order }));
  }
  private changed(): void {
    this.deps.onChange?.(this.live.size);
    this.wake();
  }
  private wake(): void {
    for (const w of [...this.waiters]) w();
  }
}
