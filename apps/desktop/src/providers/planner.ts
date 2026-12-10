// DefaultDrawingPlanner (SPEC §E, §F.1, §H, D10, D11).
// Turns a DrawingIntent + ContextSnapshot into validated OverlayCommand[].

import type {
  ContextSnapshot,
  DrawingIntent,
  DrawingPlanner,
  GlobalPoint,
  GlobalRect,
  GroundedTarget,
  NormBox,
  OverlayCommand,
  Precision,
} from '../shared/contracts';
import { NORM_MAX, rectCenter } from '../shared/coords';
import { newCommandId } from '../shared/ids';
import { OverlayCommandSchema } from '../shared/schemas';

/** SPEC §H: vision/mock targets larger than 25% of the frame downgrade to coarse. */
export const PRECISE_VISION_MAX_AREA_FRACTION = 0.25;
/** SPEC §F.1: labels are capped at 28 characters and kept 8 pt inside frame edges. */
export const MAX_LABEL_CHARS = 28;
const LABEL_EDGE_MARGIN_PT = 8;
const LABEL_OFFSET_PT = 12;
/** SPEC §F.1: arrows shorter than 48 pt become a pointer. */
const MIN_ARROW_LENGTH_PT = 48;
const DEFAULT_ARROW_OFFSET_X = 80;
const DEFAULT_ARROW_OFFSET_Y = 60;

export interface DefaultDrawingPlannerOptions {
  now?: () => number;
  idFactory?: () => string;
}

export function normBoxAreaFraction(box: NormBox): number {
  const w = Math.max(0, box.x2 - box.x1);
  const h = Math.max(0, box.y2 - box.y1);
  return (w * h) / (NORM_MAX * NORM_MAX);
}

/**
 * SPEC §H precision rule:
 * - dom / ax → 'precise'
 * - vision / mock → 'precise' if box area ≤ 25% of frame, else 'coarse'
 */
export function computeTargetPrecision(target: GroundedTarget): Precision {
  if (target.source === 'dom' || target.source === 'ax') return 'precise';
  return normBoxAreaFraction(target.normBox) <= PRECISE_VISION_MAX_AREA_FRACTION ? 'precise' : 'coarse';
}

function combinePrecision(targets: readonly GroundedTarget[]): Precision {
  return targets.some((t) => computeTargetPrecision(t) === 'coarse') ? 'coarse' : 'precise';
}

function sanitizeLabel(text?: string): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= MAX_LABEL_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_LABEL_CHARS - 1).trimEnd()}…`;
}

function clampPointToRect(pt: GlobalPoint, rect: GlobalRect, margin: number): GlobalPoint {
  const minX = rect.x + Math.min(margin, rect.width / 2);
  const maxX = rect.x + rect.width - Math.min(margin, rect.width / 2);
  const minY = rect.y + Math.min(margin, rect.height / 2);
  const maxY = rect.y + rect.height - Math.min(margin, rect.height / 2);
  return {
    x: Math.min(maxX, Math.max(minX, pt.x)),
    y: Math.min(maxY, Math.max(minY, pt.y)),
  };
}

/**
 * SPEC §F.1: place label above-right of target, never over the target,
 * kept 8 pt inside the frame edges (flips left/below if near edges).
 */
function placeLabelAnchor(targetRect: GlobalRect, frameRect: GlobalRect): GlobalPoint {
  const estimatedWidth = 120;
  const estimatedHeight = 28;
  const rightCandidate = targetRect.x + targetRect.width + LABEL_OFFSET_PT;
  const leftCandidate = targetRect.x - LABEL_OFFSET_PT;
  const aboveCandidate = targetRect.y - LABEL_OFFSET_PT;
  const belowCandidate = targetRect.y + targetRect.height + LABEL_OFFSET_PT + estimatedHeight;

  const x =
    rightCandidate + estimatedWidth <= frameRect.x + frameRect.width - LABEL_EDGE_MARGIN_PT
      ? rightCandidate
      : leftCandidate;
  const y =
    aboveCandidate - estimatedHeight >= frameRect.y + LABEL_EDGE_MARGIN_PT
      ? aboveCandidate
      : belowCandidate;

  return clampPointToRect({ x, y }, frameRect, LABEL_EDGE_MARGIN_PT);
}

function optionalBaseFields(intent: DrawingIntent, target?: GroundedTarget, includeLabel = true) {
  const out: {
    emphasis?: 'normal' | 'strong';
    label?: string;
    confidence?: number;
  } = {};
  if (intent.emphasis) out.emphasis = intent.emphasis;
  if (includeLabel) {
    const lbl = sanitizeLabel(intent.label);
    if (lbl) out.label = lbl;
  }
  if (target?.confidence !== undefined && Number.isFinite(target.confidence)) {
    out.confidence = Math.min(1, Math.max(0, target.confidence));
  }
  return out;
}

export class DefaultDrawingPlanner implements DrawingPlanner {
  readonly id = 'default';
  private readonly now: () => number;
  private readonly idFactory: () => string;

  constructor(opts: DefaultDrawingPlannerOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.idFactory = opts.idFactory ?? newCommandId;
  }

  plan(intent: DrawingIntent, snapshot: ContextSnapshot): OverlayCommand[] {
    const createdAtMs = this.now();
    const frameId = snapshot.frameId;
    const frameRect = snapshot.frame.captureRectGlobalPt;
    const raw: OverlayCommand[] = [];

    switch (intent.action) {
      case 'clear_marks': {
        raw.push({
          kind: 'clear',
          id: this.idFactory(),
          turnEpoch: intent.epoch,
          createdAtMs,
        });
        break;
      }

      case 'circle': {
        for (const target of intent.targets) {
          raw.push({
            kind: 'circle',
            id: this.idFactory(),
            turnEpoch: intent.epoch,
            frameId,
            ink: 'tutor',
            precision: computeTargetPrecision(target),
            rect: { ...target.globalRect },
            createdAtMs,
            ...optionalBaseFields(intent, target),
          });
        }
        break;
      }

      case 'highlight': {
        if (intent.targets.length === 0) break;
        const rects = intent.targets.slice(0, 6).map((t) => ({ ...t.globalRect }));
        raw.push({
          kind: 'highlight',
          id: this.idFactory(),
          turnEpoch: intent.epoch,
          frameId,
          ink: 'marker',
          precision: combinePrecision(intent.targets),
          rects,
          createdAtMs,
          ...optionalBaseFields(intent, intent.targets[0]),
        });
        break;
      }

      case 'point_at': {
        const target = intent.targets[0];
        if (!target) break;
        raw.push({
          kind: 'pointer',
          id: this.idFactory(),
          turnEpoch: intent.epoch,
          frameId,
          ink: 'tutor',
          precision: computeTargetPrecision(target),
          at: rectCenter(target.globalRect),
          createdAtMs,
          ...optionalBaseFields(intent, target),
        });
        break;
      }

      case 'draw_arrow': {
        if (intent.targets.length === 0) break;
        const hasTwo = intent.targets.length >= 2;
        const fromTarget = hasTwo ? intent.targets[0]! : undefined;
        const toTarget = hasTwo ? intent.targets[1]! : intent.targets[0]!;
        const to = rectCenter(toTarget.globalRect);
        const from = fromTarget
          ? rectCenter(fromTarget.globalRect)
          : clampPointToRect(
              { x: to.x - DEFAULT_ARROW_OFFSET_X, y: to.y - DEFAULT_ARROW_OFFSET_Y },
              frameRect,
              LABEL_EDGE_MARGIN_PT,
            );
        const dist = Math.hypot(to.x - from.x, to.y - from.y);
        const precision = combinePrecision(hasTwo ? [fromTarget!, toTarget] : [toTarget]);
        if (dist < MIN_ARROW_LENGTH_PT) {
          raw.push({
            kind: 'pointer',
            id: this.idFactory(),
            turnEpoch: intent.epoch,
            frameId,
            ink: 'tutor',
            precision,
            at: to,
            createdAtMs,
            ...optionalBaseFields(intent, toTarget),
          });
        } else {
          raw.push({
            kind: 'arrow',
            id: this.idFactory(),
            turnEpoch: intent.epoch,
            frameId,
            ink: 'tutor',
            precision,
            from,
            to,
            createdAtMs,
            ...optionalBaseFields(intent, toTarget),
          });
        }
        break;
      }

      case 'add_label': {
        const target = intent.targets[0];
        if (!target) break;
        const text = sanitizeLabel(intent.text ?? intent.label ?? target.label);
        if (!text) break;
        const anchor = placeLabelAnchor(target.globalRect, frameRect);
        raw.push({
          kind: 'label',
          id: this.idFactory(),
          turnEpoch: intent.epoch,
          frameId,
          ink: 'tutor',
          precision: computeTargetPrecision(target),
          anchor,
          text,
          createdAtMs,
          ...optionalBaseFields(intent, target, false),
        });
        break;
      }

      case 'freehand': {
        if (intent.targets.length === 0) break;
        let points: GlobalPoint[];
        if (intent.targets.length >= 2) {
          points = intent.targets.map((t) => rectCenter(t.globalRect));
        } else {
          const r = intent.targets[0]!.globalRect;
          points = [
            { x: r.x, y: r.y + r.height },
            { x: r.x + r.width, y: r.y + r.height },
          ];
        }
        raw.push({
          kind: 'path',
          id: this.idFactory(),
          turnEpoch: intent.epoch,
          frameId,
          ink: 'tutor',
          precision: combinePrecision(intent.targets),
          points,
          createdAtMs,
          ...optionalBaseFields(intent, intent.targets[0]),
        });
        break;
      }
    }

    // Validate every command against the frozen zod schema before returning.
    return raw.map((cmd) => OverlayCommandSchema.parse(cmd));
  }
}
