// Shared wire contracts, bounds, and pure validators for LeClicky Live Visual Studio v2.
// Zero DOM dependencies — shared identically by @leclicky/web, @leclicky/server, and @leclicky/desktop.

export type VisualKind = 'sketch' | 'flow' | '3d' | 'sandbox';

export type AnimatedFlowAccent = 'blue' | 'teal' | 'ember' | 'violet' | 'live';
export type AnimatedFlowLayout = 'horizontal' | 'vertical' | 'radial';

export interface AnimatedFlowNode {
  id: string;
  label: string;
  sublabel?: string;
  badge?: string;
  accent?: AnimatedFlowAccent;
  group?: string;
}

export interface AnimatedFlowEdge {
  from: string;
  to: string;
  label?: string;
  animated?: boolean;
  dashed?: boolean;
}

export interface AnimatedFlowStep {
  highlightNodes: string[];
  caption: string;
}

export interface AnimatedFlowSpec {
  title: string;
  subtitle?: string;
  layout?: AnimatedFlowLayout;
  nodes: AnimatedFlowNode[];
  edges: AnimatedFlowEdge[];
  steps?: AnimatedFlowStep[];
  caption?: string;
}

export type Vec3 = [number, number, number];

export type Scene3DObjectKind =
  | 'box'
  | 'cube'
  | 'sphere'
  | 'plane'
  | 'cylinder'
  | 'vector'
  | 'grid'
  | 'axes';

export interface Scene3DCamera {
  yaw?: number;
  pitch?: number;
  zoom?: number;
  autoRotate?: boolean;
}

export interface Scene3DCameraState {
  yaw: number;
  pitch: number;
  zoom: number;
  autoRotate: boolean;
}

export interface Scene3DPreset {
  label: string;
  yaw: number;
  pitch: number;
  zoom?: number;
}

export interface Scene3DObject {
  id: string;
  kind: Scene3DObjectKind;
  pos: Vec3;
  size?: Vec3;
  to?: Vec3;
  color?: string;
  opacity?: number;
  label?: string;
  wireframe?: boolean;
}

export interface Scene3DSpec {
  title: string;
  subtitle?: string;
  caption?: string;
  camera?: Scene3DCamera;
  presets?: Scene3DPreset[];
  objects: Scene3DObject[];
}

export type SandboxControl =
  | {
      kind: 'range';
      id: string;
      label: string;
      min: number;
      max: number;
      step: number;
      initial: number;
    }
  | {
      kind: 'toggle';
      id: string;
      label: string;
      initial: boolean;
    };

export type Scalar = number | { control: string; scale: number; offset: number };

export type SandboxMark =
  | { kind: 'point'; id: string; x: Scalar; y: Scalar; label: string }
  | { kind: 'line'; id: string; x1: Scalar; y1: Scalar; x2: Scalar; y2: Scalar }
  | { kind: 'bar'; id: string; x: Scalar; y: Scalar; w: Scalar; h: Scalar };

export interface SandboxStep {
  caption: string;
  highlightIds: string[];
}

export interface SandboxSpec {
  title: string;
  description: string;
  controls: SandboxControl[];
  marks: SandboxMark[];
  steps: SandboxStep[];
}

export interface SandboxEnvelope<T> {
  version: 1;
  channel: string;
  generation: number;
  seq: number;
  payload: T;
}

export type SketchLayout = 'story' | 'table' | 'split' | 'canvas';
export type SketchAccent = 'ink' | 'blue' | 'teal' | 'amber' | 'coral' | 'violet';
export type SketchIcon =
  | 'teacher'
  | 'student'
  | 'brain'
  | 'spark'
  | 'shuffle'
  | 'scale'
  | 'filter'
  | 'chart'
  | 'layers'
  | 'chip'
  | 'lock'
  | 'clock'
  | 'target'
  | 'check'
  | 'cross'
  | 'warning'
  | 'code'
  | 'database'
  | 'person'
  | 'cycle'
  | 'book'
  | 'flask'
  | 'rocket'
  | 'eye';

export interface SketchBeat {
  id: string;
  title: string;
  caption?: string;
  icon?: SketchIcon;
  badge?: string;
  accent?: SketchAccent;
  highlight?: string;
  arrowLabel?: string;
}

export interface SketchTableRow {
  id: string;
  cells: string[];
  badge?: 'check' | 'cross' | 'warn' | 'star';
  highlight?: boolean;
}

export interface SketchTable {
  headers: string[];
  rows: SketchTableRow[];
}

export interface SketchSplit {
  leftTitle: string;
  leftIcon?: SketchIcon;
  leftPoints: string[];
  rightTitle: string;
  rightIcon?: SketchIcon;
  rightPoints: string[];
  verdict?: string;
}

export interface SketchBoardSpec {
  title: string;
  subtitle?: string;
  layout: SketchLayout;
  beats?: SketchBeat[];
  table?: SketchTable;
  split?: SketchSplit;
  callout?: string;
  footer?: string;
}

export interface VisualBrief {
  title: string;
  firstFact: string;
  goal: string;
  prefer: VisualKind | 'auto';
}

export interface VisualRequest {
  version: 1;
  requestId: string;
  generation: number;
  brief: VisualBrief;
}

export type VisualArtifact =
  | { kind: 'sketch'; spec: SketchBoardSpec }
  | { kind: 'flow'; spec: AnimatedFlowSpec }
  | { kind: '3d'; spec: Scene3DSpec }
  | { kind: 'sandbox'; spec: SandboxSpec };

export interface VisualResponse {
  version: 1;
  requestId: string;
  generation: number;
  artifact: VisualArtifact;
}

export type FlowCommand =
  | { op: 'focus'; index: number | null }
  | { op: 'next' | 'prev' | 'pause' | 'replay' }
  | { op: 'play'; intervalMs?: number };

export type SceneCommand =
  | { op: 'focus'; objectId: string }
  | { op: 'highlight'; objectIds: string[] }
  | { op: 'orbit'; yaw: number; pitch: number; zoom?: number }
  | { op: 'preset'; index: number }
  | { op: 'autoRotate'; enabled: boolean };

export type InkCommand =
  | { op: 'stroke'; id: string; points: [number, number][] }
  | { op: 'append'; id: string; points: [number, number][] }
  | { op: 'annotate'; id: string; at: [number, number]; text: string }
  | { op: 'clear'; id?: string };

export type SandboxCommand =
  | { op: 'setState'; id: string; value: number | boolean }
  | { op: 'highlight'; id: string | null }
  | { op: 'step'; index: number };

export type SketchCommand =
  | { op: 'focus'; index: number | null }
  | { op: 'next' | 'prev' | 'play' | 'pause' | 'replay' | 'revealAll' }
  | { op: 'addBeat'; beat: SketchBeat }
  | { op: 'addRow'; cells: string[]; badge?: 'check' | 'cross' | 'warn' | 'star'; highlight?: boolean }
  | { op: 'setCallout'; text: string };

export type VisualCommand =
  | { kind: 'sketch'; command: SketchCommand }
  | { kind: 'flow'; command: FlowCommand }
  | { kind: '3d'; command: SceneCommand }
  | { kind: 'ink'; command: InkCommand }
  | { kind: 'sandbox'; command: SandboxCommand };

export type VisualManifest =
  | {
      kind: 'sketch';
      layout: SketchLayout;
      beats: { id: string; title: string }[];
      rowCount: number;
      activeIndex: number | null;
      revealedCount: number;
      playing: boolean;
    }
  | {
      kind: 'flow';
      nodes: { id: string; label: string }[];
      steps: AnimatedFlowStep[];
      activeStep: number | null;
      playing: boolean;
    }
  | {
      kind: '3d';
      objects: { id: string; label?: string }[];
      presets: Scene3DPreset[];
      camera: Scene3DCameraState;
      focusedId: string | null;
      highlightedIds: string[];
    }
  | {
      kind: 'sandbox';
      controls: SandboxControl[];
      steps: string[];
      values: Record<string, number | boolean>;
      activeStep: number | null;
      highlightedId: string | null;
    };

export interface VisualSnapshot {
  blockId: string;
  generation: number;
  revision: number;
  manifest: VisualManifest;
}

export type ControlErrorCode =
  | 'closed'
  | 'not_found'
  | 'wrong_kind'
  | 'not_ready'
  | 'invalid_args'
  | 'stale'
  | 'limit';

export type ControlResult =
  | { ok: true; blockId: string; revision: number }
  | { ok: false; code: ControlErrorCode; error?: string };

export interface WhiteboardVisualPort {
  apply(command: VisualCommand, blockId?: string): Promise<ControlResult>;
  getSnapshot(blockId?: string): VisualSnapshot | null;
  subscribe(listener: (snapshot: VisualSnapshot) => void): () => void;
}

export const VISUAL_LIMITS = {
  maxRequestBytes: 8 * 1024,
  maxArtifactBytes: 32 * 1024,
  maxTitleChars: 100,
  maxFirstFactChars: 240,
  maxGoalChars: 1600,
  maxRequestIdChars: 128,
  maxSketchBeats: 8,
  maxSketchCols: 5,
  maxSketchRows: 10,
  maxSketchSplitPoints: 6,
  maxFlowNodes: 24,
  maxFlowEdges: 48,
  maxFlowSteps: 12,
  maxSceneObjects: 32,
  maxScenePresets: 8,
  maxSandboxControls: 12,
  maxSandboxMarks: 64,
  maxSandboxSteps: 12,
  maxLiveSandboxes: 4,
  maxInkStrokesPerBlock: 32,
  maxInkPointsPerStroke: 128,
  maxInkAnnotationsPerBlock: 24,
  maxInkTextChars: 80,
  minSceneSize: 0.01,
  maxSceneSize: 50,
  maxSceneCoord: 100,
} as const;

export const SAFE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
export const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

const FLOW_ACCENTS = new Set<AnimatedFlowAccent>(['blue', 'teal', 'ember', 'violet', 'live']);
const FLOW_LAYOUTS = new Set<AnimatedFlowLayout>(['horizontal', 'vertical', 'radial']);
const SCENE_KINDS = new Set<Scene3DObjectKind>([
  'box',
  'cube',
  'sphere',
  'plane',
  'cylinder',
  'vector',
  'grid',
  'axes',
]);
const SCENE_PALETTE_COLORS = new Set<string>([
  'blue',
  'teal',
  'ember',
  'violet',
  'live',
  'slate',
  'amber',
  'rose',
  'emerald',
  'cyan',
  'indigo',
  'white',
  'black',
  'gray',
  'grey',
]);
const VISUAL_KINDS = new Set<VisualKind>(['sketch', 'flow', '3d', 'sandbox']);
const SKETCH_LAYOUTS = new Set<SketchLayout>(['story', 'table', 'split', 'canvas']);
const SKETCH_ACCENTS = new Set<SketchAccent>(['ink', 'blue', 'teal', 'amber', 'coral', 'violet']);
const SKETCH_ICONS = new Set<SketchIcon>([
  'teacher', 'student', 'brain', 'spark', 'shuffle', 'scale', 'filter', 'chart',
  'layers', 'chip', 'lock', 'clock', 'target', 'check', 'cross', 'warning',
  'code', 'database', 'person', 'cycle', 'book', 'flask', 'rocket', 'eye',
]);
const SKETCH_ROW_BADGES = new Set(['check', 'cross', 'warn', 'star']);

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return `unknown key "${key}"`;
  }
  return null;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isNonEmptyString(v: unknown, maxLen: number): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= maxLen;
}

function isOptionalString(v: unknown, maxLen: number): v is string | undefined {
  return v === undefined || (typeof v === 'string' && v.length <= maxLen);
}

export function isSafeId(v: unknown): v is string {
  return typeof v === 'string' && SAFE_ID_RE.test(v);
}

export function isValidColor(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  return HEX_COLOR_RE.test(v) || SCENE_PALETTE_COLORS.has(v.toLowerCase());
}

export function utf8ByteLength(str: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).byteLength;
  }
  return Buffer.byteLength(str, 'utf8');
}

function isPositiveSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

const BRIEF_KEYS = new Set(['title', 'firstFact', 'goal', 'prefer']);

export function validateVisualBrief(raw: unknown): ValidationResult<VisualBrief> {
  if (!isRecord(raw)) return { ok: false, error: 'brief must be an object' };
  const extra = hasOnlyKeys(raw, BRIEF_KEYS);
  if (extra) return { ok: false, error: `brief: ${extra}` };

  if (!isNonEmptyString(raw.title, VISUAL_LIMITS.maxTitleChars)) {
    return { ok: false, error: `brief.title must be a non-empty string <= ${VISUAL_LIMITS.maxTitleChars} chars` };
  }
  if (!isNonEmptyString(raw.firstFact, VISUAL_LIMITS.maxFirstFactChars)) {
    return {
      ok: false,
      error: `brief.firstFact must be a non-empty string <= ${VISUAL_LIMITS.maxFirstFactChars} chars`,
    };
  }
  if (!isNonEmptyString(raw.goal, VISUAL_LIMITS.maxGoalChars)) {
    return { ok: false, error: `brief.goal must be a non-empty string <= ${VISUAL_LIMITS.maxGoalChars} chars` };
  }
  const prefer = raw.prefer;
  if (prefer !== 'auto' && !VISUAL_KINDS.has(prefer as VisualKind)) {
    return { ok: false, error: 'brief.prefer must be "sketch", "flow", "3d", "sandbox", or "auto"' };
  }

  return {
    ok: true,
    value: {
      title: raw.title.trim(),
      firstFact: raw.firstFact.trim(),
      goal: raw.goal.trim(),
      prefer: prefer as VisualKind | 'auto',
    },
  };
}

const REQUEST_KEYS = new Set(['version', 'requestId', 'generation', 'brief']);

export function validateVisualRequest(raw: unknown): ValidationResult<VisualRequest> {
  if (!isRecord(raw)) return { ok: false, error: 'request must be an object' };
  const extra = hasOnlyKeys(raw, REQUEST_KEYS);
  if (extra) return { ok: false, error: `request: ${extra}` };
  if (raw.version !== 1) return { ok: false, error: 'request.version must be 1' };
  if (!isNonEmptyString(raw.requestId, VISUAL_LIMITS.maxRequestIdChars)) {
    return { ok: false, error: 'request.requestId must be a non-empty string' };
  }
  if (!isPositiveSafeInt(raw.generation)) {
    return { ok: false, error: 'request.generation must be a positive safe integer' };
  }
  const briefRes = validateVisualBrief(raw.brief);
  if (!briefRes.ok) return briefRes;
  return {
    ok: true,
    value: {
      version: 1,
      requestId: raw.requestId.trim(),
      generation: raw.generation,
      brief: briefRes.value,
    },
  };
}

const FLOW_SPEC_KEYS = new Set(['title', 'subtitle', 'layout', 'nodes', 'edges', 'steps', 'caption']);
const FLOW_NODE_KEYS = new Set(['id', 'label', 'sublabel', 'badge', 'accent', 'group']);
const FLOW_EDGE_KEYS = new Set(['from', 'to', 'label', 'animated', 'dashed']);
const FLOW_STEP_KEYS = new Set(['highlightNodes', 'caption']);

export function validateAnimatedFlowSpec(raw: unknown): ValidationResult<AnimatedFlowSpec> {
  if (!isRecord(raw)) return { ok: false, error: 'flow spec must be an object' };
  const extra = hasOnlyKeys(raw, FLOW_SPEC_KEYS);
  if (extra) return { ok: false, error: `flow spec: ${extra}` };

  if (!isNonEmptyString(raw.title, 140)) return { ok: false, error: 'flow.title required (<=140 chars)' };
  if (!isOptionalString(raw.subtitle, 240)) return { ok: false, error: 'flow.subtitle invalid' };
  if (!isOptionalString(raw.caption, 320)) return { ok: false, error: 'flow.caption invalid' };
  if (raw.layout !== undefined && !FLOW_LAYOUTS.has(raw.layout as AnimatedFlowLayout)) {
    return { ok: false, error: 'flow.layout invalid' };
  }
  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0 || raw.nodes.length > VISUAL_LIMITS.maxFlowNodes) {
    return { ok: false, error: `flow.nodes must have 1..${VISUAL_LIMITS.maxFlowNodes} entries` };
  }
  if (!Array.isArray(raw.edges) || raw.edges.length > VISUAL_LIMITS.maxFlowEdges) {
    return { ok: false, error: `flow.edges must have 0..${VISUAL_LIMITS.maxFlowEdges} entries` };
  }

  const nodeIds = new Set<string>();
  const nodes: AnimatedFlowNode[] = [];
  for (let i = 0; i < raw.nodes.length; i++) {
    const n = raw.nodes[i];
    if (!isRecord(n)) return { ok: false, error: `flow.nodes[${i}] must be an object` };
    const ne = hasOnlyKeys(n, FLOW_NODE_KEYS);
    if (ne) return { ok: false, error: `flow.nodes[${i}]: ${ne}` };
    if (!isSafeId(n.id)) return { ok: false, error: `flow.nodes[${i}].id invalid` };
    if (nodeIds.has(n.id)) return { ok: false, error: `duplicate flow node id "${n.id}"` };
    if (!isNonEmptyString(n.label, 80)) return { ok: false, error: `flow.nodes[${i}].label invalid` };
    if (!isOptionalString(n.sublabel, 120)) return { ok: false, error: `flow.nodes[${i}].sublabel invalid` };
    if (!isOptionalString(n.badge, 32)) return { ok: false, error: `flow.nodes[${i}].badge invalid` };
    if (!isOptionalString(n.group, 48)) return { ok: false, error: `flow.nodes[${i}].group invalid` };
    if (n.accent !== undefined && !FLOW_ACCENTS.has(n.accent as AnimatedFlowAccent)) {
      return { ok: false, error: `flow.nodes[${i}].accent invalid` };
    }
    nodeIds.add(n.id);
    nodes.push({
      id: n.id,
      label: n.label.trim(),
      ...(n.sublabel !== undefined ? { sublabel: n.sublabel.trim() } : {}),
      ...(n.badge !== undefined ? { badge: n.badge.trim() } : {}),
      ...(n.accent !== undefined ? { accent: n.accent as AnimatedFlowAccent } : {}),
      ...(n.group !== undefined ? { group: n.group.trim() } : {}),
    });
  }

  const edges: AnimatedFlowEdge[] = [];
  for (let i = 0; i < raw.edges.length; i++) {
    const e = raw.edges[i];
    if (!isRecord(e)) return { ok: false, error: `flow.edges[${i}] must be an object` };
    const ee = hasOnlyKeys(e, FLOW_EDGE_KEYS);
    if (ee) return { ok: false, error: `flow.edges[${i}]: ${ee}` };
    if (typeof e.from !== 'string' || !nodeIds.has(e.from)) {
      return { ok: false, error: `flow.edges[${i}].from references unknown node` };
    }
    if (typeof e.to !== 'string' || !nodeIds.has(e.to)) {
      return { ok: false, error: `flow.edges[${i}].to references unknown node` };
    }
    if (!isOptionalString(e.label, 64)) return { ok: false, error: `flow.edges[${i}].label invalid` };
    if (e.animated !== undefined && typeof e.animated !== 'boolean') {
      return { ok: false, error: `flow.edges[${i}].animated must be boolean` };
    }
    if (e.dashed !== undefined && typeof e.dashed !== 'boolean') {
      return { ok: false, error: `flow.edges[${i}].dashed must be boolean` };
    }
    edges.push({
      from: e.from,
      to: e.to,
      ...(e.label !== undefined ? { label: e.label.trim() } : {}),
      ...(e.animated !== undefined ? { animated: e.animated } : {}),
      ...(e.dashed !== undefined ? { dashed: e.dashed } : {}),
    });
  }

  let steps: AnimatedFlowStep[] | undefined;
  if (raw.steps !== undefined) {
    if (!Array.isArray(raw.steps) || raw.steps.length > VISUAL_LIMITS.maxFlowSteps) {
      return { ok: false, error: `flow.steps must have <= ${VISUAL_LIMITS.maxFlowSteps} entries` };
    }
    steps = [];
    for (let i = 0; i < raw.steps.length; i++) {
      const s = raw.steps[i];
      if (!isRecord(s)) return { ok: false, error: `flow.steps[${i}] must be an object` };
      const se = hasOnlyKeys(s, FLOW_STEP_KEYS);
      if (se) return { ok: false, error: `flow.steps[${i}]: ${se}` };
      if (!Array.isArray(s.highlightNodes) || s.highlightNodes.length === 0) {
        return { ok: false, error: `flow.steps[${i}].highlightNodes must be a non-empty array` };
      }
      const highlightNodes: string[] = [];
      for (const nid of s.highlightNodes) {
        if (typeof nid !== 'string' || !nodeIds.has(nid)) {
          return { ok: false, error: `flow.steps[${i}].highlightNodes contains unknown node` };
        }
        highlightNodes.push(nid);
      }
      if (!isNonEmptyString(s.caption, 240)) {
        return { ok: false, error: `flow.steps[${i}].caption invalid` };
      }
      steps.push({ highlightNodes, caption: s.caption.trim() });
    }
  }

  return {
    ok: true,
    value: {
      title: raw.title.trim(),
      ...(raw.subtitle !== undefined ? { subtitle: raw.subtitle.trim() } : {}),
      ...(raw.layout !== undefined ? { layout: raw.layout as AnimatedFlowLayout } : {}),
      nodes,
      edges,
      ...(steps !== undefined ? { steps } : {}),
      ...(raw.caption !== undefined ? { caption: raw.caption.trim() } : {}),
    },
  };
}

function validateVec3(v: unknown, minVal: number, maxVal: number): v is Vec3 {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    v.every((n) => isFiniteNumber(n) && n >= minVal && n <= maxVal)
  );
}

const SCENE_SPEC_KEYS = new Set(['title', 'subtitle', 'caption', 'camera', 'presets', 'objects']);
const SCENE_CAM_KEYS = new Set(['yaw', 'pitch', 'zoom', 'autoRotate']);
const SCENE_PRESET_KEYS = new Set(['label', 'yaw', 'pitch', 'zoom']);
const SCENE_OBJ_KEYS = new Set(['id', 'kind', 'pos', 'size', 'to', 'color', 'opacity', 'label', 'wireframe']);

export function validateScene3DSpec(raw: unknown): ValidationResult<Scene3DSpec> {
  if (!isRecord(raw)) return { ok: false, error: '3d spec must be an object' };
  const extra = hasOnlyKeys(raw, SCENE_SPEC_KEYS);
  if (extra) return { ok: false, error: `3d spec: ${extra}` };

  if (!isNonEmptyString(raw.title, 140)) return { ok: false, error: '3d.title required (<=140 chars)' };
  if (!isOptionalString(raw.subtitle, 240)) return { ok: false, error: '3d.subtitle invalid' };
  if (!isOptionalString(raw.caption, 320)) return { ok: false, error: '3d.caption invalid' };

  let camera: Scene3DCamera | undefined;
  if (raw.camera !== undefined) {
    if (!isRecord(raw.camera)) return { ok: false, error: '3d.camera must be an object' };
    const ce = hasOnlyKeys(raw.camera, SCENE_CAM_KEYS);
    if (ce) return { ok: false, error: `3d.camera: ${ce}` };
    if (raw.camera.yaw !== undefined && !isFiniteNumber(raw.camera.yaw)) return { ok: false, error: '3d.camera.yaw invalid' };
    if (raw.camera.pitch !== undefined && !isFiniteNumber(raw.camera.pitch)) return { ok: false, error: '3d.camera.pitch invalid' };
    if (raw.camera.zoom !== undefined && (!isFiniteNumber(raw.camera.zoom) || raw.camera.zoom <= 0 || raw.camera.zoom > 10)) {
      return { ok: false, error: '3d.camera.zoom invalid' };
    }
    if (raw.camera.autoRotate !== undefined && typeof raw.camera.autoRotate !== 'boolean') {
      return { ok: false, error: '3d.camera.autoRotate must be boolean' };
    }
    camera = {
      ...(raw.camera.yaw !== undefined ? { yaw: raw.camera.yaw } : {}),
      ...(raw.camera.pitch !== undefined ? { pitch: raw.camera.pitch } : {}),
      ...(raw.camera.zoom !== undefined ? { zoom: raw.camera.zoom } : {}),
      ...(raw.camera.autoRotate !== undefined ? { autoRotate: raw.camera.autoRotate } : {}),
    };
  }

  let presets: Scene3DPreset[] | undefined;
  if (raw.presets !== undefined) {
    if (!Array.isArray(raw.presets) || raw.presets.length > VISUAL_LIMITS.maxScenePresets) {
      return { ok: false, error: `3d.presets must have <= ${VISUAL_LIMITS.maxScenePresets} entries` };
    }
    presets = [];
    for (let i = 0; i < raw.presets.length; i++) {
      const p = raw.presets[i];
      if (!isRecord(p)) return { ok: false, error: `3d.presets[${i}] must be an object` };
      const pe = hasOnlyKeys(p, SCENE_PRESET_KEYS);
      if (pe) return { ok: false, error: `3d.presets[${i}]: ${pe}` };
      if (!isNonEmptyString(p.label, 48)) return { ok: false, error: `3d.presets[${i}].label invalid` };
      if (!isFiniteNumber(p.yaw) || !isFiniteNumber(p.pitch)) {
        return { ok: false, error: `3d.presets[${i}].yaw/pitch must be finite numbers` };
      }
      if (p.zoom !== undefined && (!isFiniteNumber(p.zoom) || p.zoom <= 0 || p.zoom > 10)) {
        return { ok: false, error: `3d.presets[${i}].zoom invalid` };
      }
      presets.push({
        label: p.label.trim(),
        yaw: p.yaw,
        pitch: p.pitch,
        ...(p.zoom !== undefined ? { zoom: p.zoom } : {}),
      });
    }
  }

  if (!Array.isArray(raw.objects) || raw.objects.length === 0 || raw.objects.length > VISUAL_LIMITS.maxSceneObjects) {
    return { ok: false, error: `3d.objects must have 1..${VISUAL_LIMITS.maxSceneObjects} entries` };
  }

  const objIds = new Set<string>();
  const objects: Scene3DObject[] = [];
  for (let i = 0; i < raw.objects.length; i++) {
    const o = raw.objects[i];
    if (!isRecord(o)) return { ok: false, error: `3d.objects[${i}] must be an object` };
    const oe = hasOnlyKeys(o, SCENE_OBJ_KEYS);
    if (oe) return { ok: false, error: `3d.objects[${i}]: ${oe}` };
    if (!isSafeId(o.id)) return { ok: false, error: `3d.objects[${i}].id invalid` };
    if (objIds.has(o.id)) return { ok: false, error: `duplicate 3d object id "${o.id}"` };
    if (!SCENE_KINDS.has(o.kind as Scene3DObjectKind)) return { ok: false, error: `3d.objects[${i}].kind invalid` };
    if (!validateVec3(o.pos, -VISUAL_LIMITS.maxSceneCoord, VISUAL_LIMITS.maxSceneCoord)) {
      return { ok: false, error: `3d.objects[${i}].pos must be finite [x,y,z]` };
    }
    if (o.size !== undefined && !validateVec3(o.size, VISUAL_LIMITS.minSceneSize, VISUAL_LIMITS.maxSceneSize)) {
      return { ok: false, error: `3d.objects[${i}].size must be bounded positive [w,h,d]` };
    }
    if (o.to !== undefined && !validateVec3(o.to, -VISUAL_LIMITS.maxSceneCoord, VISUAL_LIMITS.maxSceneCoord)) {
      return { ok: false, error: `3d.objects[${i}].to must be finite [x,y,z]` };
    }
    if (o.color !== undefined && !isValidColor(o.color)) {
      return { ok: false, error: `3d.objects[${i}].color must be palette name or 6-digit hex` };
    }
    if (o.opacity !== undefined && (!isFiniteNumber(o.opacity) || o.opacity < 0 || o.opacity > 1)) {
      return { ok: false, error: `3d.objects[${i}].opacity must be in [0,1]` };
    }
    if (!isOptionalString(o.label, 64)) return { ok: false, error: `3d.objects[${i}].label invalid` };
    if (o.wireframe !== undefined && typeof o.wireframe !== 'boolean') {
      return { ok: false, error: `3d.objects[${i}].wireframe must be boolean` };
    }
    objIds.add(o.id);
    objects.push({
      id: o.id,
      kind: o.kind as Scene3DObjectKind,
      pos: [o.pos[0], o.pos[1], o.pos[2]],
      ...(o.size !== undefined ? { size: [o.size[0], o.size[1], o.size[2]] as Vec3 } : {}),
      ...(o.to !== undefined ? { to: [o.to[0], o.to[1], o.to[2]] as Vec3 } : {}),
      ...(o.color !== undefined ? { color: o.color } : {}),
      ...(o.opacity !== undefined ? { opacity: o.opacity } : {}),
      ...(o.label !== undefined ? { label: o.label.trim() } : {}),
      ...(o.wireframe !== undefined ? { wireframe: o.wireframe } : {}),
    });
  }

  return {
    ok: true,
    value: {
      title: raw.title.trim(),
      ...(raw.subtitle !== undefined ? { subtitle: raw.subtitle.trim() } : {}),
      ...(raw.caption !== undefined ? { caption: raw.caption.trim() } : {}),
      ...(camera !== undefined ? { camera } : {}),
      ...(presets !== undefined ? { presets } : {}),
      objects,
    },
  };
}

const SANDBOX_SPEC_KEYS = new Set(['title', 'description', 'controls', 'marks', 'steps']);
const RANGE_CTRL_KEYS = new Set(['kind', 'id', 'label', 'min', 'max', 'step', 'initial']);
const TOGGLE_CTRL_KEYS = new Set(['kind', 'id', 'label', 'initial']);
const SCALAR_BIND_KEYS = new Set(['control', 'scale', 'offset']);
const POINT_MARK_KEYS = new Set(['kind', 'id', 'x', 'y', 'label']);
const LINE_MARK_KEYS = new Set(['kind', 'id', 'x1', 'y1', 'x2', 'y2']);
const BAR_MARK_KEYS = new Set(['kind', 'id', 'x', 'y', 'w', 'h']);
const SANDBOX_STEP_KEYS = new Set(['caption', 'highlightIds']);

function validateScalar(raw: unknown, controlIds: ReadonlySet<string>, field: string): ValidationResult<Scalar> {
  if (isFiniteNumber(raw)) return { ok: true, value: raw };
  if (!isRecord(raw)) return { ok: false, error: `${field} must be a finite number or scalar binding` };
  const extra = hasOnlyKeys(raw, SCALAR_BIND_KEYS);
  if (extra) return { ok: false, error: `${field}: ${extra}` };
  if (typeof raw.control !== 'string' || !controlIds.has(raw.control)) {
    return { ok: false, error: `${field}.control references unknown control` };
  }
  if (!isFiniteNumber(raw.scale) || !isFiniteNumber(raw.offset)) {
    return { ok: false, error: `${field}.scale and offset must be finite numbers` };
  }
  return { ok: true, value: { control: raw.control, scale: raw.scale, offset: raw.offset } };
}

export function isOnRangeGrid(min: number, max: number, step: number, value: number): boolean {
  if (!Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(step) || !Number.isFinite(value)) {
    return false;
  }
  if (step <= 0 || min >= max) return false;
  const eps = Math.max(1e-7, Math.abs(step) * 1e-6);
  if (value < min - eps || value > max + eps) return false;
  const steps = (value - min) / step;
  return Math.abs(steps - Math.round(steps)) <= 1e-5;
}

export function validateSandboxSpec(raw: unknown): ValidationResult<SandboxSpec> {
  if (!isRecord(raw)) return { ok: false, error: 'sandbox spec must be an object' };
  const extra = hasOnlyKeys(raw, SANDBOX_SPEC_KEYS);
  if (extra) return { ok: false, error: `sandbox spec: ${extra}` };

  if (!isNonEmptyString(raw.title, 140)) return { ok: false, error: 'sandbox.title required (<=140 chars)' };
  if (!isNonEmptyString(raw.description, 480)) return { ok: false, error: 'sandbox.description required (<=480 chars)' };
  if (!Array.isArray(raw.controls) || raw.controls.length > VISUAL_LIMITS.maxSandboxControls) {
    return { ok: false, error: `sandbox.controls must have 0..${VISUAL_LIMITS.maxSandboxControls} entries` };
  }
  if (!Array.isArray(raw.marks) || raw.marks.length === 0 || raw.marks.length > VISUAL_LIMITS.maxSandboxMarks) {
    return { ok: false, error: `sandbox.marks must have 1..${VISUAL_LIMITS.maxSandboxMarks} entries` };
  }
  if (!Array.isArray(raw.steps) || raw.steps.length > VISUAL_LIMITS.maxSandboxSteps) {
    return { ok: false, error: `sandbox.steps must have 0..${VISUAL_LIMITS.maxSandboxSteps} entries` };
  }

  const allIds = new Set<string>();
  const controlIds = new Set<string>();
  const controls: SandboxControl[] = [];

  for (let i = 0; i < raw.controls.length; i++) {
    const c = raw.controls[i];
    if (!isRecord(c)) return { ok: false, error: `sandbox.controls[${i}] must be an object` };
    if (c.kind === 'range') {
      const ce = hasOnlyKeys(c, RANGE_CTRL_KEYS);
      if (ce) return { ok: false, error: `sandbox.controls[${i}]: ${ce}` };
      if (!isSafeId(c.id)) return { ok: false, error: `sandbox.controls[${i}].id invalid` };
      if (allIds.has(c.id)) return { ok: false, error: `duplicate sandbox id "${c.id}"` };
      if (!isNonEmptyString(c.label, 64)) return { ok: false, error: `sandbox.controls[${i}].label invalid` };
      if (!isFiniteNumber(c.min) || !isFiniteNumber(c.max) || !isFiniteNumber(c.step) || !isFiniteNumber(c.initial)) {
        return { ok: false, error: `sandbox.controls[${i}] numeric bounds invalid` };
      }
      if (c.step <= 0 || c.min >= c.max) {
        return { ok: false, error: `sandbox.controls[${i}] requires step > 0 and min < max` };
      }
      if (!isOnRangeGrid(c.min, c.max, c.step, c.initial)) {
        return { ok: false, error: `sandbox.controls[${i}].initial must lie on [min,max] grid` };
      }
      allIds.add(c.id);
      controlIds.add(c.id);
      controls.push({
        kind: 'range',
        id: c.id,
        label: c.label.trim(),
        min: c.min,
        max: c.max,
        step: c.step,
        initial: c.initial,
      });
    } else if (c.kind === 'toggle') {
      const ce = hasOnlyKeys(c, TOGGLE_CTRL_KEYS);
      if (ce) return { ok: false, error: `sandbox.controls[${i}]: ${ce}` };
      if (!isSafeId(c.id)) return { ok: false, error: `sandbox.controls[${i}].id invalid` };
      if (allIds.has(c.id)) return { ok: false, error: `duplicate sandbox id "${c.id}"` };
      if (!isNonEmptyString(c.label, 64)) return { ok: false, error: `sandbox.controls[${i}].label invalid` };
      if (typeof c.initial !== 'boolean') return { ok: false, error: `sandbox.controls[${i}].initial must be boolean` };
      allIds.add(c.id);
      controlIds.add(c.id);
      controls.push({ kind: 'toggle', id: c.id, label: c.label.trim(), initial: c.initial });
    } else {
      return { ok: false, error: `sandbox.controls[${i}].kind must be "range" or "toggle"` };
    }
  }

  const marks: SandboxMark[] = [];
  for (let i = 0; i < raw.marks.length; i++) {
    const m = raw.marks[i];
    if (!isRecord(m)) return { ok: false, error: `sandbox.marks[${i}] must be an object` };
    if (!isSafeId(m.id)) return { ok: false, error: `sandbox.marks[${i}].id invalid` };
    if (allIds.has(m.id)) return { ok: false, error: `duplicate sandbox id "${m.id}"` };

    if (m.kind === 'point') {
      const me = hasOnlyKeys(m, POINT_MARK_KEYS);
      if (me) return { ok: false, error: `sandbox.marks[${i}]: ${me}` };
      if (!isNonEmptyString(m.label, 64)) return { ok: false, error: `sandbox.marks[${i}].label invalid` };
      const x = validateScalar(m.x, controlIds, `sandbox.marks[${i}].x`);
      if (!x.ok) return x;
      const y = validateScalar(m.y, controlIds, `sandbox.marks[${i}].y`);
      if (!y.ok) return y;
      allIds.add(m.id);
      marks.push({ kind: 'point', id: m.id, x: x.value, y: y.value, label: m.label.trim() });
    } else if (m.kind === 'line') {
      const me = hasOnlyKeys(m, LINE_MARK_KEYS);
      if (me) return { ok: false, error: `sandbox.marks[${i}]: ${me}` };
      const x1 = validateScalar(m.x1, controlIds, `sandbox.marks[${i}].x1`);
      if (!x1.ok) return x1;
      const y1 = validateScalar(m.y1, controlIds, `sandbox.marks[${i}].y1`);
      if (!y1.ok) return y1;
      const x2 = validateScalar(m.x2, controlIds, `sandbox.marks[${i}].x2`);
      if (!x2.ok) return x2;
      const y2 = validateScalar(m.y2, controlIds, `sandbox.marks[${i}].y2`);
      if (!y2.ok) return y2;
      allIds.add(m.id);
      marks.push({ kind: 'line', id: m.id, x1: x1.value, y1: y1.value, x2: x2.value, y2: y2.value });
    } else if (m.kind === 'bar') {
      const me = hasOnlyKeys(m, BAR_MARK_KEYS);
      if (me) return { ok: false, error: `sandbox.marks[${i}]: ${me}` };
      const x = validateScalar(m.x, controlIds, `sandbox.marks[${i}].x`);
      if (!x.ok) return x;
      const y = validateScalar(m.y, controlIds, `sandbox.marks[${i}].y`);
      if (!y.ok) return y;
      const w = validateScalar(m.w, controlIds, `sandbox.marks[${i}].w`);
      if (!w.ok) return w;
      const h = validateScalar(m.h, controlIds, `sandbox.marks[${i}].h`);
      if (!h.ok) return h;
      allIds.add(m.id);
      marks.push({ kind: 'bar', id: m.id, x: x.value, y: y.value, w: w.value, h: h.value });
    } else {
      return { ok: false, error: `sandbox.marks[${i}].kind must be "point", "line", or "bar"` };
    }
  }

  const steps: SandboxStep[] = [];
  for (let i = 0; i < raw.steps.length; i++) {
    const s = raw.steps[i];
    if (!isRecord(s)) return { ok: false, error: `sandbox.steps[${i}] must be an object` };
    const se = hasOnlyKeys(s, SANDBOX_STEP_KEYS);
    if (se) return { ok: false, error: `sandbox.steps[${i}]: ${se}` };
    if (!isNonEmptyString(s.caption, 240)) return { ok: false, error: `sandbox.steps[${i}].caption invalid` };
    if (!Array.isArray(s.highlightIds)) return { ok: false, error: `sandbox.steps[${i}].highlightIds must be an array` };
    const highlightIds: string[] = [];
    for (const hid of s.highlightIds) {
      if (typeof hid !== 'string' || !allIds.has(hid)) {
        return { ok: false, error: `sandbox.steps[${i}].highlightIds references unknown id` };
      }
      highlightIds.push(hid);
    }
    steps.push({ caption: s.caption.trim(), highlightIds });
  }

  const normalized: SandboxSpec = {
    title: raw.title.trim(),
    description: raw.description.trim(),
    controls,
    marks,
    steps,
  };
  if (utf8ByteLength(JSON.stringify(normalized)) > VISUAL_LIMITS.maxArtifactBytes) {
    return { ok: false, error: `sandbox spec exceeds ${VISUAL_LIMITS.maxArtifactBytes} bytes` };
  }
  return { ok: true, value: normalized };
}


const SKETCH_SPEC_KEYS = new Set(['title', 'subtitle', 'layout', 'beats', 'table', 'split', 'callout', 'footer']);
const SKETCH_BEAT_KEYS = new Set(['id', 'title', 'caption', 'icon', 'badge', 'accent', 'highlight', 'arrowLabel']);
const SKETCH_TABLE_KEYS = new Set(['headers', 'rows']);
const SKETCH_ROW_KEYS = new Set(['id', 'cells', 'badge', 'highlight']);
const SKETCH_SPLIT_KEYS = new Set(['leftTitle', 'leftIcon', 'leftPoints', 'rightTitle', 'rightIcon', 'rightPoints', 'verdict']);

function validateSketchBeat(raw: unknown, prefix: string): ValidationResult<SketchBeat> {
  if (!isRecord(raw)) return { ok: false, error: `${prefix} must be an object` };
  const extra = hasOnlyKeys(raw, SKETCH_BEAT_KEYS);
  if (extra) return { ok: false, error: `${prefix}: ${extra}` };
  if (!isSafeId(raw.id)) return { ok: false, error: `${prefix}.id invalid` };
  if (!isNonEmptyString(raw.title, 120)) return { ok: false, error: `${prefix}.title invalid` };
  const beat: SketchBeat = { id: raw.id, title: raw.title.trim() };
  if (raw.caption !== undefined) {
    if (typeof raw.caption !== 'string' || raw.caption.length > 320) {
      return { ok: false, error: `${prefix}.caption invalid` };
    }
    if (raw.caption.trim()) beat.caption = raw.caption.trim();
  }
  if (raw.icon !== undefined) {
    if (typeof raw.icon !== 'string' || !SKETCH_ICONS.has(raw.icon as SketchIcon)) {
      return { ok: false, error: `${prefix}.icon invalid` };
    }
    beat.icon = raw.icon as SketchIcon;
  }
  if (raw.badge !== undefined) {
    if (typeof raw.badge !== 'string' || raw.badge.length > 48) {
      return { ok: false, error: `${prefix}.badge invalid` };
    }
    if (raw.badge.trim()) beat.badge = raw.badge.trim();
  }
  if (raw.accent !== undefined) {
    if (typeof raw.accent !== 'string' || !SKETCH_ACCENTS.has(raw.accent as SketchAccent)) {
      return { ok: false, error: `${prefix}.accent invalid` };
    }
    beat.accent = raw.accent as SketchAccent;
  }
  if (raw.highlight !== undefined) {
    if (typeof raw.highlight !== 'string' || raw.highlight.length > 96) {
      return { ok: false, error: `${prefix}.highlight invalid` };
    }
    if (raw.highlight.trim()) beat.highlight = raw.highlight.trim();
  }
  if (raw.arrowLabel !== undefined) {
    if (typeof raw.arrowLabel !== 'string' || raw.arrowLabel.length > 96) {
      return { ok: false, error: `${prefix}.arrowLabel invalid` };
    }
    if (raw.arrowLabel.trim()) beat.arrowLabel = raw.arrowLabel.trim();
  }
  return { ok: true, value: beat };
}

export function validateSketchBoardSpec(raw: unknown): ValidationResult<SketchBoardSpec> {
  if (!isRecord(raw)) return { ok: false, error: 'sketch spec must be an object' };
  const extra = hasOnlyKeys(raw, SKETCH_SPEC_KEYS);
  if (extra) return { ok: false, error: `sketch spec: ${extra}` };
  if (!isNonEmptyString(raw.title, VISUAL_LIMITS.maxTitleChars)) {
    return { ok: false, error: 'sketch.title must be a non-empty string' };
  }
  const layout = (raw.layout ?? 'story') as SketchLayout;
  if (!SKETCH_LAYOUTS.has(layout)) {
    return { ok: false, error: 'sketch.layout must be "story", "table", "split", or "canvas"' };
  }

  const out: SketchBoardSpec = { title: raw.title.trim(), layout };
  if (raw.subtitle !== undefined) {
    if (typeof raw.subtitle !== 'string' || raw.subtitle.length > 260) {
      return { ok: false, error: 'sketch.subtitle invalid' };
    }
    if (raw.subtitle.trim()) out.subtitle = raw.subtitle.trim();
  }
  if (raw.callout !== undefined) {
    if (typeof raw.callout !== 'string' || raw.callout.length > 320) {
      return { ok: false, error: 'sketch.callout invalid' };
    }
    if (raw.callout.trim()) out.callout = raw.callout.trim();
  }
  if (raw.footer !== undefined) {
    if (typeof raw.footer !== 'string' || raw.footer.length > 240) {
      return { ok: false, error: 'sketch.footer invalid' };
    }
    if (raw.footer.trim()) out.footer = raw.footer.trim();
  }

  if (raw.beats !== undefined) {
    if (!Array.isArray(raw.beats) || raw.beats.length > VISUAL_LIMITS.maxSketchBeats) {
      return { ok: false, error: `sketch.beats must have <= ${VISUAL_LIMITS.maxSketchBeats} items` };
    }
    const seen = new Set<string>();
    const beats: SketchBeat[] = [];
    for (let i = 0; i < raw.beats.length; i++) {
      const b = validateSketchBeat(raw.beats[i], `sketch.beats[${i}]`);
      if (!b.ok) return b;
      if (seen.has(b.value.id)) return { ok: false, error: `duplicate sketch beat id "${b.value.id}"` };
      seen.add(b.value.id);
      beats.push(b.value);
    }
    if (beats.length > 0) out.beats = beats;
  }

  if (raw.table !== undefined) {
    if (!isRecord(raw.table)) return { ok: false, error: 'sketch.table must be an object' };
    const te = hasOnlyKeys(raw.table, SKETCH_TABLE_KEYS);
    if (te) return { ok: false, error: `sketch.table: ${te}` };
    if (!Array.isArray(raw.table.headers) || raw.table.headers.length < 2 || raw.table.headers.length > VISUAL_LIMITS.maxSketchCols) {
      return { ok: false, error: `sketch.table.headers must have 2..${VISUAL_LIMITS.maxSketchCols} columns` };
    }
    const headers: string[] = [];
    for (let i = 0; i < raw.table.headers.length; i++) {
      const h = raw.table.headers[i];
      if (!isNonEmptyString(h, 72)) return { ok: false, error: `sketch.table.headers[${i}] invalid` };
      headers.push(h.trim());
    }
    if (!Array.isArray(raw.table.rows) || raw.table.rows.length > VISUAL_LIMITS.maxSketchRows) {
      return { ok: false, error: `sketch.table.rows must have <= ${VISUAL_LIMITS.maxSketchRows} rows` };
    }
    const seenRows = new Set<string>();
    const rows: SketchTableRow[] = [];
    for (let i = 0; i < raw.table.rows.length; i++) {
      const r = raw.table.rows[i];
      if (!isRecord(r)) return { ok: false, error: `sketch.table.rows[${i}] must be an object` };
      const re = hasOnlyKeys(r, SKETCH_ROW_KEYS);
      if (re) return { ok: false, error: `sketch.table.rows[${i}]: ${re}` };
      const rowId = isSafeId(r.id) ? r.id : `r${i + 1}`;
      if (seenRows.has(rowId)) return { ok: false, error: `duplicate sketch row id "${rowId}"` };
      seenRows.add(rowId);
      if (!Array.isArray(r.cells) || r.cells.length !== headers.length) {
        return { ok: false, error: `sketch.table.rows[${i}].cells length must match headers` };
      }
      const cells: string[] = [];
      for (let c = 0; c < r.cells.length; c++) {
        const cell = r.cells[c];
        if (typeof cell !== 'string' || cell.length > 200) {
          return { ok: false, error: `sketch.table.rows[${i}].cells[${c}] invalid` };
        }
        cells.push(cell.trim());
      }
      const row: SketchTableRow = { id: rowId, cells };
      if (r.badge !== undefined) {
        if (typeof r.badge !== 'string' || !SKETCH_ROW_BADGES.has(r.badge)) {
          return { ok: false, error: `sketch.table.rows[${i}].badge invalid` };
        }
        row.badge = r.badge as SketchTableRow['badge'];
      }
      if (r.highlight !== undefined) {
        if (typeof r.highlight !== 'boolean') return { ok: false, error: `sketch.table.rows[${i}].highlight must be boolean` };
        row.highlight = r.highlight;
      }
      rows.push(row);
    }
    out.table = { headers, rows };
  }

  if (raw.split !== undefined) {
    if (!isRecord(raw.split)) return { ok: false, error: 'sketch.split must be an object' };
    const se = hasOnlyKeys(raw.split, SKETCH_SPLIT_KEYS);
    if (se) return { ok: false, error: `sketch.split: ${se}` };
    if (!isNonEmptyString(raw.split.leftTitle, 96) || !isNonEmptyString(raw.split.rightTitle, 96)) {
      return { ok: false, error: 'sketch.split titles invalid' };
    }
    if (!Array.isArray(raw.split.leftPoints) || raw.split.leftPoints.length === 0 || raw.split.leftPoints.length > VISUAL_LIMITS.maxSketchSplitPoints) {
      return { ok: false, error: 'sketch.split.leftPoints invalid' };
    }
    if (!Array.isArray(raw.split.rightPoints) || raw.split.rightPoints.length === 0 || raw.split.rightPoints.length > VISUAL_LIMITS.maxSketchSplitPoints) {
      return { ok: false, error: 'sketch.split.rightPoints invalid' };
    }
    const leftPoints: string[] = [];
    for (const pt of raw.split.leftPoints) {
      if (!isNonEmptyString(pt, 220)) return { ok: false, error: 'sketch.split.leftPoints item invalid' };
      leftPoints.push(pt.trim());
    }
    const rightPoints: string[] = [];
    for (const pt of raw.split.rightPoints) {
      if (!isNonEmptyString(pt, 220)) return { ok: false, error: 'sketch.split.rightPoints item invalid' };
      rightPoints.push(pt.trim());
    }
    const split: SketchSplit = {
      leftTitle: raw.split.leftTitle.trim(),
      leftPoints,
      rightTitle: raw.split.rightTitle.trim(),
      rightPoints,
    };
    if (raw.split.leftIcon !== undefined) {
      if (typeof raw.split.leftIcon !== 'string' || !SKETCH_ICONS.has(raw.split.leftIcon as SketchIcon)) {
        return { ok: false, error: 'sketch.split.leftIcon invalid' };
      }
      split.leftIcon = raw.split.leftIcon as SketchIcon;
    }
    if (raw.split.rightIcon !== undefined) {
      if (typeof raw.split.rightIcon !== 'string' || !SKETCH_ICONS.has(raw.split.rightIcon as SketchIcon)) {
        return { ok: false, error: 'sketch.split.rightIcon invalid' };
      }
      split.rightIcon = raw.split.rightIcon as SketchIcon;
    }
    if (raw.split.verdict !== undefined) {
      if (typeof raw.split.verdict !== 'string' || raw.split.verdict.length > 240) {
        return { ok: false, error: 'sketch.split.verdict invalid' };
      }
      if (raw.split.verdict.trim()) split.verdict = raw.split.verdict.trim();
    }
    out.split = split;
  }

  const hasContent = Boolean((out.beats && out.beats.length > 0) || out.table || out.split);
  if (!hasContent) {
    return { ok: false, error: 'sketch spec must provide at least one of beats, table, or split' };
  }
  return { ok: true, value: out };
}

const ARTIFACT_KEYS = new Set(['kind', 'spec']);

export function validateVisualArtifact(
  raw: unknown,
  expectedKind?: VisualKind | 'auto',
): ValidationResult<VisualArtifact> {
  if (!isRecord(raw)) return { ok: false, error: 'artifact must be an object' };
  const extra = hasOnlyKeys(raw, ARTIFACT_KEYS);
  if (extra) return { ok: false, error: `artifact: ${extra}` };

  const kind = raw.kind;
  if (!VISUAL_KINDS.has(kind as VisualKind)) {
    return { ok: false, error: 'artifact.kind must be "sketch", "flow", "3d", or "sandbox"' };
  }
  if (expectedKind && expectedKind !== 'auto' && kind !== expectedKind) {
    return { ok: false, error: `artifact.kind "${String(kind)}" does not match requested prefer "${expectedKind}"` };
  }

  let validated: VisualArtifact;
  if (kind === 'sketch') {
    const res = validateSketchBoardSpec(raw.spec);
    if (!res.ok) return res;
    validated = { kind: 'sketch', spec: res.value };
  } else if (kind === 'flow') {
    const res = validateAnimatedFlowSpec(raw.spec);
    if (!res.ok) return res;
    validated = { kind: 'flow', spec: res.value };
  } else if (kind === '3d') {
    const res = validateScene3DSpec(raw.spec);
    if (!res.ok) return res;
    validated = { kind: '3d', spec: res.value };
  } else {
    const res = validateSandboxSpec(raw.spec);
    if (!res.ok) return res;
    validated = { kind: 'sandbox', spec: res.value };
  }

  if (utf8ByteLength(JSON.stringify(validated)) > VISUAL_LIMITS.maxArtifactBytes) {
    return { ok: false, error: `artifact exceeds ${VISUAL_LIMITS.maxArtifactBytes} bytes` };
  }
  return { ok: true, value: validated };
}

const RESPONSE_KEYS = new Set(['version', 'requestId', 'generation', 'artifact']);

export function validateVisualResponse(
  raw: unknown,
  expectedKind?: VisualKind | 'auto',
): ValidationResult<VisualResponse> {
  if (!isRecord(raw)) return { ok: false, error: 'response must be an object' };
  const extra = hasOnlyKeys(raw, RESPONSE_KEYS);
  if (extra) return { ok: false, error: `response: ${extra}` };
  if (raw.version !== 1) return { ok: false, error: 'response.version must be 1' };
  if (!isNonEmptyString(raw.requestId, VISUAL_LIMITS.maxRequestIdChars)) {
    return { ok: false, error: 'response.requestId invalid' };
  }
  if (!isPositiveSafeInt(raw.generation)) {
    return { ok: false, error: 'response.generation invalid' };
  }
  const art = validateVisualArtifact(raw.artifact, expectedKind);
  if (!art.ok) return art;
  return {
    ok: true,
    value: {
      version: 1,
      requestId: raw.requestId,
      generation: raw.generation,
      artifact: art.value,
    },
  };
}

function validateNormPoint(v: unknown): v is [number, number] {
  return (
    Array.isArray(v) &&
    v.length === 2 &&
    isFiniteNumber(v[0]) &&
    isFiniteNumber(v[1]) &&
    v[0] >= 0 &&
    v[0] <= 1 &&
    v[1] >= 0 &&
    v[1] <= 1
  );
}

const CMD_WRAPPER_KEYS = new Set(['kind', 'command']);

export function validateVisualCommand(raw: unknown): ValidationResult<VisualCommand> {
  if (!isRecord(raw)) return { ok: false, error: 'visual command must be an object' };
  const extra = hasOnlyKeys(raw, CMD_WRAPPER_KEYS);
  if (extra) return { ok: false, error: `visual command: ${extra}` };
  const cmd = raw.command;
  if (!isRecord(cmd)) return { ok: false, error: 'command must be an object' };

  if (raw.kind === 'sketch') {
    if (cmd.op === 'focus') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'index']));
      if (e) return { ok: false, error: e };
      if (cmd.index !== null && (!Number.isInteger(cmd.index) || (cmd.index as number) < 0)) {
        return { ok: false, error: 'sketch.focus.index must be null or integer >= 0' };
      }
      return { ok: true, value: { kind: 'sketch', command: { op: 'focus', index: cmd.index as number | null } } };
    }
    if (cmd.op === 'next' || cmd.op === 'prev' || cmd.op === 'play' || cmd.op === 'pause' || cmd.op === 'replay' || cmd.op === 'revealAll') {
      const e = hasOnlyKeys(cmd, new Set(['op']));
      if (e) return { ok: false, error: e };
      return { ok: true, value: { kind: 'sketch', command: { op: cmd.op } } };
    }
    if (cmd.op === 'addBeat') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'beat']));
      if (e) return { ok: false, error: e };
      const b = validateSketchBeat(cmd.beat, 'sketch.addBeat.beat');
      if (!b.ok) return b;
      return { ok: true, value: { kind: 'sketch', command: { op: 'addBeat', beat: b.value } } };
    }
    if (cmd.op === 'addRow') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'cells', 'badge', 'highlight']));
      if (e) return { ok: false, error: e };
      if (!Array.isArray(cmd.cells) || cmd.cells.length < 2 || cmd.cells.length > VISUAL_LIMITS.maxSketchCols) {
        return { ok: false, error: 'sketch.addRow.cells invalid' };
      }
      const cells: string[] = [];
      for (const cell of cmd.cells) {
        if (typeof cell !== 'string' || cell.length > 200) return { ok: false, error: 'sketch.addRow.cells item invalid' };
        cells.push(cell.trim());
      }
      const rowCmd: Extract<SketchCommand, { op: 'addRow' }> = { op: 'addRow', cells };
      if (cmd.badge !== undefined) {
        if (typeof cmd.badge !== 'string' || !SKETCH_ROW_BADGES.has(cmd.badge)) {
          return { ok: false, error: 'sketch.addRow.badge invalid' };
        }
        rowCmd.badge = cmd.badge as 'check' | 'cross' | 'warn' | 'star';
      }
      if (cmd.highlight !== undefined) {
        if (typeof cmd.highlight !== 'boolean') return { ok: false, error: 'sketch.addRow.highlight must be boolean' };
        rowCmd.highlight = cmd.highlight;
      }
      return { ok: true, value: { kind: 'sketch', command: rowCmd } };
    }
    if (cmd.op === 'setCallout') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'text']));
      if (e) return { ok: false, error: e };
      if (!isNonEmptyString(cmd.text, 220)) return { ok: false, error: 'sketch.setCallout.text invalid' };
      return { ok: true, value: { kind: 'sketch', command: { op: 'setCallout', text: cmd.text.trim() } } };
    }
    return { ok: false, error: 'unknown sketch op' };
  }

  if (raw.kind === 'flow') {
    if (cmd.op === 'focus') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'index']));
      if (e) return { ok: false, error: e };
      if (cmd.index !== null && (!Number.isInteger(cmd.index) || (cmd.index as number) < 0)) {
        return { ok: false, error: 'flow.focus.index must be null or integer >= 0' };
      }
      return { ok: true, value: { kind: 'flow', command: { op: 'focus', index: cmd.index as number | null } } };
    }
    if (cmd.op === 'next' || cmd.op === 'prev' || cmd.op === 'pause' || cmd.op === 'replay') {
      const e = hasOnlyKeys(cmd, new Set(['op']));
      if (e) return { ok: false, error: e };
      return { ok: true, value: { kind: 'flow', command: { op: cmd.op } } };
    }
    if (cmd.op === 'play') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'intervalMs']));
      if (e) return { ok: false, error: e };
      if (cmd.intervalMs !== undefined && (!isFiniteNumber(cmd.intervalMs) || cmd.intervalMs < 300 || cmd.intervalMs > 30000)) {
        return { ok: false, error: 'flow.play.intervalMs must be 300..30000' };
      }
      return {
        ok: true,
        value: {
          kind: 'flow',
          command: { op: 'play', ...(cmd.intervalMs !== undefined ? { intervalMs: cmd.intervalMs } : {}) },
        },
      };
    }
    return { ok: false, error: 'unknown flow op' };
  }

  if (raw.kind === '3d') {
    if (cmd.op === 'focus') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'objectId']));
      if (e) return { ok: false, error: e };
      if (!isSafeId(cmd.objectId)) return { ok: false, error: '3d.focus.objectId invalid' };
      return { ok: true, value: { kind: '3d', command: { op: 'focus', objectId: cmd.objectId } } };
    }
    if (cmd.op === 'highlight') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'objectIds']));
      if (e) return { ok: false, error: e };
      if (!Array.isArray(cmd.objectIds) || cmd.objectIds.length > VISUAL_LIMITS.maxSceneObjects || !cmd.objectIds.every(isSafeId)) {
        return { ok: false, error: '3d.highlight.objectIds invalid' };
      }
      return { ok: true, value: { kind: '3d', command: { op: 'highlight', objectIds: cmd.objectIds } } };
    }
    if (cmd.op === 'orbit') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'yaw', 'pitch', 'zoom']));
      if (e) return { ok: false, error: e };
      if (!isFiniteNumber(cmd.yaw) || !isFiniteNumber(cmd.pitch)) {
        return { ok: false, error: '3d.orbit.yaw/pitch must be finite numbers' };
      }
      if (cmd.zoom !== undefined && (!isFiniteNumber(cmd.zoom) || cmd.zoom <= 0 || cmd.zoom > 10)) {
        return { ok: false, error: '3d.orbit.zoom invalid' };
      }
      return {
        ok: true,
        value: {
          kind: '3d',
          command: {
            op: 'orbit',
            yaw: cmd.yaw,
            pitch: cmd.pitch,
            ...(cmd.zoom !== undefined ? { zoom: cmd.zoom } : {}),
          },
        },
      };
    }
    if (cmd.op === 'preset') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'index']));
      if (e) return { ok: false, error: e };
      if (!Number.isInteger(cmd.index) || (cmd.index as number) < 0) {
        return { ok: false, error: '3d.preset.index must be integer >= 0' };
      }
      return { ok: true, value: { kind: '3d', command: { op: 'preset', index: cmd.index as number } } };
    }
    if (cmd.op === 'autoRotate') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'enabled']));
      if (e) return { ok: false, error: e };
      if (typeof cmd.enabled !== 'boolean') return { ok: false, error: '3d.autoRotate.enabled must be boolean' };
      return { ok: true, value: { kind: '3d', command: { op: 'autoRotate', enabled: cmd.enabled } } };
    }
    return { ok: false, error: 'unknown 3d op' };
  }

  if (raw.kind === 'ink') {
    if (cmd.op === 'stroke' || cmd.op === 'append') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'id', 'points']));
      if (e) return { ok: false, error: e };
      if (!isSafeId(cmd.id)) return { ok: false, error: 'ink.id invalid' };
      if (
        !Array.isArray(cmd.points) ||
        cmd.points.length === 0 ||
        cmd.points.length > VISUAL_LIMITS.maxInkPointsPerStroke ||
        !cmd.points.every(validateNormPoint)
      ) {
        return { ok: false, error: 'ink.points must be normalized [0..1] pairs' };
      }
      return {
        ok: true,
        value: {
          kind: 'ink',
          command: { op: cmd.op, id: cmd.id, points: cmd.points.map(([x, y]) => [x, y]) },
        },
      };
    }
    if (cmd.op === 'annotate') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'id', 'at', 'text']));
      if (e) return { ok: false, error: e };
      if (!isSafeId(cmd.id)) return { ok: false, error: 'ink.annotate.id invalid' };
      if (!validateNormPoint(cmd.at)) return { ok: false, error: 'ink.annotate.at must be normalized [0..1]' };
      if (!isNonEmptyString(cmd.text, VISUAL_LIMITS.maxInkTextChars)) {
        return { ok: false, error: `ink.annotate.text required (<=${VISUAL_LIMITS.maxInkTextChars} chars)` };
      }
      return {
        ok: true,
        value: {
          kind: 'ink',
          command: { op: 'annotate', id: cmd.id, at: [cmd.at[0], cmd.at[1]], text: cmd.text.trim() },
        },
      };
    }
    if (cmd.op === 'clear') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'id']));
      if (e) return { ok: false, error: e };
      if (cmd.id !== undefined && !isSafeId(cmd.id)) return { ok: false, error: 'ink.clear.id invalid' };
      return {
        ok: true,
        value: { kind: 'ink', command: { op: 'clear', ...(cmd.id !== undefined ? { id: cmd.id } : {}) } },
      };
    }
    return { ok: false, error: 'unknown ink op' };
  }

  if (raw.kind === 'sandbox') {
    if (cmd.op === 'setState') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'id', 'value']));
      if (e) return { ok: false, error: e };
      if (!isSafeId(cmd.id)) return { ok: false, error: 'sandbox.setState.id invalid' };
      if (typeof cmd.value !== 'boolean' && !isFiniteNumber(cmd.value)) {
        return { ok: false, error: 'sandbox.setState.value must be finite number or boolean' };
      }
      return {
        ok: true,
        value: { kind: 'sandbox', command: { op: 'setState', id: cmd.id, value: cmd.value as number | boolean } },
      };
    }
    if (cmd.op === 'highlight') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'id']));
      if (e) return { ok: false, error: e };
      if (cmd.id !== null && !isSafeId(cmd.id)) return { ok: false, error: 'sandbox.highlight.id invalid' };
      return { ok: true, value: { kind: 'sandbox', command: { op: 'highlight', id: cmd.id as string | null } } };
    }
    if (cmd.op === 'step') {
      const e = hasOnlyKeys(cmd, new Set(['op', 'index']));
      if (e) return { ok: false, error: e };
      if (!Number.isInteger(cmd.index) || (cmd.index as number) < 0) {
        return { ok: false, error: 'sandbox.step.index must be integer >= 0' };
      }
      return { ok: true, value: { kind: 'sandbox', command: { op: 'step', index: cmd.index as number } } };
    }
    return { ok: false, error: 'unknown sandbox op' };
  }

  return { ok: false, error: 'command.kind must be "flow", "3d", "ink", or "sandbox"' };
}
