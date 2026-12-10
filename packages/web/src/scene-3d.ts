// Zero-dependency interactive 3D explainer engine for the Whiteboard ("Page blanche").
// Pure TypeScript 3D projection, Painter's algorithm depth sorting, directional lighting,
// interactive Canvas drag-to-orbit/zoom/presets, and 100% Node-testable SVG rendering.

import type {
  Scene3DCamera,
  Scene3DCameraState,
  Scene3DObject,
  Scene3DObjectKind,
  Scene3DPreset,
  Scene3DSpec,
  Vec3,
  VisualManifest,
} from '@leclicky/core/visual';

export type {
  Scene3DCamera,
  Scene3DCameraState,
  Scene3DObject,
  Scene3DObjectKind,
  Scene3DPreset,
  Scene3DSpec,
  Vec3,
};

export interface ProjectionOptions {
  width?: number;
  height?: number;
  yaw?: number;
  pitch?: number;
  zoom?: number;
  fov?: number;
  cameraDistance?: number;
}

export interface ProjectedPoint3D {
  x: number;
  y: number;
  depth: number;
  scale: number;
  visible: boolean;
}

export interface Face3D {
  id: string;
  objectId: string;
  vertices: Vec3[];
  normal: Vec3;
  color: string;
  opacity: number;
  wireframe?: boolean;
  strokeColor?: string;
  strokeWidth?: number;
  primitive?: 'polygon' | 'line' | 'vector';
}

export interface BoxFaceOptions {
  objectId?: string;
  color?: string;
  opacity?: number;
  wireframe?: boolean;
}

export interface Scene3DSvgOptions {
  width?: number;
  height?: number;
  yaw?: number;
  pitch?: number;
  zoom?: number;
  theme?: 'light' | 'dark';
  focusedId?: string | null;
  highlightedIds?: string[];
}

export interface Scene3DController {
  setCamera(partial: Partial<Scene3DCameraState>): void;
  animateToPreset(preset: Scene3DPreset, durationMs?: number): void;
  setAutoRotate(enabled: boolean): void;
  focusObject(objectId: string): boolean;
  setHighlights(objectIds: string[]): boolean;
  getCamera(): Scene3DCameraState;
  getPresets(): Scene3DPreset[];
  getFocusedId(): string | null;
  getHighlightedIds(): string[];
  getManifest(): Extract<VisualManifest, { kind: '3d' }>;
  onChange(listener: () => void): () => void;
  renderNow(): void;
  destroy(): void;
}

interface ProjectedDrawable {
  id: string;
  objectId: string;
  primitive: 'polygon' | 'line' | 'vector';
  points: ProjectedPoint3D[];
  depth: number;
  fillColor: string;
  strokeColor: string;
  strokeWidth: number;
  opacity: number;
  wireframe: boolean;
}

interface ProjectedLabel {
  objectId: string;
  text: string;
  x: number;
  y: number;
  depth: number;
  accent: string;
}

const DEFAULT_WIDTH = 560;
const DEFAULT_HEIGHT = 360;
const DEFAULT_YAW = 0.65;
const DEFAULT_PITCH = 0.44;
const DEFAULT_ZOOM = 1;
const DEFAULT_FOV = 340;
const DEFAULT_CAMERA_DISTANCE = 8.5;

const DEFAULT_PRESETS: Scene3DPreset[] = [
  { label: 'Vue 3D', yaw: 0.65, pitch: 0.44, zoom: 1 },
  { label: 'Face', yaw: 0, pitch: 0.04, zoom: 1.05 },
  { label: 'Dessus', yaw: 0.06, pitch: 1.38, zoom: 1 },
];

const KEY_LIGHT: Vec3 = normalizeVec3([0.46, 0.78, 0.64]);
const FILL_LIGHT: Vec3 = normalizeVec3([-0.55, 0.25, 0.42]);

const COLOR_MAP: Record<string, string> = {
  blue: '#2563EB',
  teal: '#0D9488',
  ember: '#E8590C',
  violet: '#7C3AED',
  live: '#10B981',
  emerald: '#10B981',
  amber: '#D97706',
  red: '#EF4444',
  coral: '#F97316',
  slate: '#64748B',
  gray: '#64748B',
  white: '#F8FAFC',
};

function escape3dXml(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function finiteVec3(v: Vec3 | undefined, fallback: Vec3): Vec3 {
  if (!Array.isArray(v) || v.length < 3) return fallback;
  const x = Number.isFinite(v[0]) ? v[0] : fallback[0];
  const y = Number.isFinite(v[1]) ? v[1] : fallback[1];
  const z = Number.isFinite(v[2]) ? v[2] : fallback[2];
  return [x, y, z];
}

function normalizeVec3(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-8) return [0, 1, 0];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function dotVec3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function sanitizeColor(raw: string | undefined, fallback = '#3B82F6'): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  const named = COLOR_MAP[trimmed.toLowerCase()];
  if (named) return named;
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1]!;
    const g = trimmed[2]!;
    const b = trimmed[3]!;
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed;
  return fallback;
}

function hexToRgb(hex: string): [number, number, number] {
  const safe = sanitizeColor(hex);
  const n = parseInt(safe.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function shadeHexColor(hex: string, normalCam: Vec3, darkTheme: boolean): string {
  const [r, g, b] = hexToRgb(hex);
  const n = normalizeVec3(normalCam);
  // Two-sided illumination so thin planes / translucent faces stay crisp from every angle
  const key = Math.abs(dotVec3(n, KEY_LIGHT));
  const fill = Math.max(0, dotVec3(n, FILL_LIGHT));
  const ambient = darkTheme ? 0.34 : 0.42;
  const intensity = clamp(ambient + key * 0.62 + fill * 0.16, 0.28, 1.18);

  const rr = Math.round(clamp(r * intensity, 0, 255));
  const gg = Math.round(clamp(g * intensity, 0, 255));
  const bb = Math.round(clamp(b * intensity, 0, 255));
  return `rgb(${rr}, ${gg}, ${bb})`;
}

/**
 * Pure right-handed 3D orbit rotation (Y-axis yaw followed by X-axis pitch).
 * Strictly preserves Euclidean vector norm ||p||.
 */
export function rotatePoint3D(point: Vec3, yaw: number, pitch: number): Vec3 {
  const [x, y, z] = point;
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const x1 = x * cosY + z * sinY;
  const z1 = -x * sinY + z * cosY;

  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);
  const y2 = y * cosP - z1 * sinP;
  const z2 = y * sinP + z1 * cosP;

  return [x1, y2, z2];
}

/**
 * Projects a world-space 3D point into 2D viewport coordinates using perspective projection.
 * Camera looks along -Z from +cameraDistance, so larger `depth` is closer to the viewer.
 */
export function projectPoint3D(
  point: Vec3,
  options: ProjectionOptions = {},
): ProjectedPoint3D {
  const width = options.width ?? DEFAULT_WIDTH;
  const height = options.height ?? DEFAULT_HEIGHT;
  const yaw = options.yaw ?? DEFAULT_YAW;
  const pitch = options.pitch ?? DEFAULT_PITCH;
  const zoom = clamp(options.zoom ?? DEFAULT_ZOOM, 0.25, 4);
  const fov = options.fov ?? DEFAULT_FOV;
  const cameraDistance = options.cameraDistance ?? DEFAULT_CAMERA_DISTANCE;

  const [rx, ry, rz] = rotatePoint3D(point, yaw, pitch);
  const distFromCam = cameraDistance - rz;
  const safeDist = Math.max(0.35, distFromCam);
  const scale = (fov * zoom) / safeDist;

  return {
    x: width / 2 + rx * scale,
    y: height / 2 - ry * scale,
    depth: rz,
    scale,
    visible: distFromCam > 0.35,
  };
}

/**
 * Builds the 6 oriented quad faces of an axis-aligned 3D box/cube with outward normals.
 */
export function buildBoxFaces(
  center: Vec3,
  size: Vec3,
  options: BoxFaceOptions = {},
): Face3D[] {
  const [cx, cy, cz] = center;
  const hx = Math.max(0.01, Math.abs(size[0]) / 2);
  const hy = Math.max(0.01, Math.abs(size[1]) / 2);
  const hz = Math.max(0.01, Math.abs(size[2]) / 2);

  const objectId = options.objectId ?? 'box';
  const color = sanitizeColor(options.color, '#2563EB');
  const opacity = clamp(options.opacity ?? 0.92, 0.05, 1);
  const wireframe = Boolean(options.wireframe);

  const v: Vec3[] = [
    [cx - hx, cy - hy, cz - hz], // 0: L B Back
    [cx + hx, cy - hy, cz - hz], // 1: R B Back
    [cx + hx, cy + hy, cz - hz], // 2: R T Back
    [cx - hx, cy + hy, cz - hz], // 3: L T Back
    [cx - hx, cy - hy, cz + hz], // 4: L B Front
    [cx + hx, cy - hy, cz + hz], // 5: R B Front
    [cx + hx, cy + hy, cz + hz], // 6: R T Front
    [cx - hx, cy + hy, cz + hz], // 7: L T Front
  ];

  const defs: Array<{ suffix: string; idx: [number, number, number, number]; normal: Vec3 }> = [
    { suffix: 'front', idx: [4, 5, 6, 7], normal: [0, 0, 1] },
    { suffix: 'back', idx: [1, 0, 3, 2], normal: [0, 0, -1] },
    { suffix: 'right', idx: [5, 1, 2, 6], normal: [1, 0, 0] },
    { suffix: 'left', idx: [0, 4, 7, 3], normal: [-1, 0, 0] },
    { suffix: 'top', idx: [7, 6, 2, 3], normal: [0, 1, 0] },
    { suffix: 'bottom', idx: [0, 1, 5, 4], normal: [0, -1, 0] },
  ];

  return defs.map((d) => ({
    id: `${objectId}_${d.suffix}`,
    objectId,
    vertices: d.idx.map((i) => v[i]!),
    normal: d.normal,
    color,
    opacity,
    wireframe,
    primitive: 'polygon',
  }));
}

function buildSphereFaces(
  center: Vec3,
  size: Vec3,
  objectId: string,
  color: string,
  opacity: number,
  wireframe: boolean,
): Face3D[] {
  const [cx, cy, cz] = center;
  const rx = Math.max(0.05, Math.abs(size[0]) / 2);
  const ry = Math.max(0.05, Math.abs(size[1]) / 2);
  const rz = Math.max(0.05, Math.abs(size[2]) / 2);
  const rings = 8;
  const segs = 14;
  const faces: Face3D[] = [];

  for (let r = 0; r < rings; r++) {
    const phi0 = -Math.PI / 2 + (r / rings) * Math.PI;
    const phi1 = -Math.PI / 2 + ((r + 1) / rings) * Math.PI;
    const phiMid = (phi0 + phi1) / 2;

    for (let s = 0; s < segs; s++) {
      const th0 = (s / segs) * Math.PI * 2;
      const th1 = ((s + 1) / segs) * Math.PI * 2;
      const thMid = (th0 + th1) / 2;

      const pt = (phi: number, th: number): Vec3 => [
        cx + Math.cos(phi) * Math.cos(th) * rx,
        cy + Math.sin(phi) * ry,
        cz + Math.cos(phi) * Math.sin(th) * rz,
      ];

      const normal = normalizeVec3([
        Math.cos(phiMid) * Math.cos(thMid),
        Math.sin(phiMid),
        Math.cos(phiMid) * Math.sin(thMid),
      ]);

      faces.push({
        id: `${objectId}_sp_${r}_${s}`,
        objectId,
        vertices: [pt(phi0, th0), pt(phi0, th1), pt(phi1, th1), pt(phi1, th0)],
        normal,
        color,
        opacity,
        wireframe,
        primitive: 'polygon',
      });
    }
  }
  return faces;
}

function buildCylinderFaces(
  center: Vec3,
  size: Vec3,
  objectId: string,
  color: string,
  opacity: number,
  wireframe: boolean,
): Face3D[] {
  const [cx, cy, cz] = center;
  const rx = Math.max(0.05, Math.abs(size[0]) / 2);
  const hy = Math.max(0.05, Math.abs(size[1]) / 2);
  const rz = Math.max(0.05, Math.abs(size[2]) / 2);
  const segs = 16;
  const faces: Face3D[] = [];

  const topRing: Vec3[] = [];
  const bottomRing: Vec3[] = [];

  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const x = cx + Math.cos(a) * rx;
    const z = cz + Math.sin(a) * rz;
    topRing.push([x, cy + hy, z]);
    bottomRing.push([x, cy - hy, z]);
  }

  for (let i = 0; i < segs; i++) {
    const next = (i + 1) % segs;
    const aMid = ((i + 0.5) / segs) * Math.PI * 2;
    faces.push({
      id: `${objectId}_cyl_side_${i}`,
      objectId,
      vertices: [bottomRing[i]!, bottomRing[next]!, topRing[next]!, topRing[i]!],
      normal: normalizeVec3([Math.cos(aMid), 0, Math.sin(aMid)]),
      color,
      opacity,
      wireframe,
      primitive: 'polygon',
    });
  }

  faces.push({
    id: `${objectId}_cyl_top`,
    objectId,
    vertices: topRing,
    normal: [0, 1, 0],
    color,
    opacity,
    wireframe,
    primitive: 'polygon',
  });
  faces.push({
    id: `${objectId}_cyl_bottom`,
    objectId,
    vertices: [...bottomRing].reverse(),
    normal: [0, -1, 0],
    color,
    opacity,
    wireframe,
    primitive: 'polygon',
  });

  return faces;
}

function buildPlaneFaces(
  center: Vec3,
  size: Vec3,
  objectId: string,
  color: string,
  opacity: number,
  wireframe: boolean,
): Face3D[] {
  const [cx, cy, cz] = center;
  const hx = Math.max(0.1, Math.abs(size[0]) / 2);
  const hz = Math.max(0.1, Math.abs(size[2] || size[0]) / 2);
  return [
    {
      id: `${objectId}_plane`,
      objectId,
      vertices: [
        [cx - hx, cy, cz - hz],
        [cx + hx, cy, cz - hz],
        [cx + hx, cy, cz + hz],
        [cx - hx, cy, cz + hz],
      ],
      normal: [0, 1, 0],
      color,
      opacity,
      wireframe,
      primitive: 'polygon',
    },
  ];
}

function buildGridFaces(center: Vec3, size: Vec3, objectId: string, color: string, opacity: number): Face3D[] {
  const [cx, cy, cz] = center;
  const spanX = Math.max(1, Math.abs(size[0]));
  const spanZ = Math.max(1, Math.abs(size[2] || size[0]));
  const divisions = clamp(Math.round(Math.max(spanX, spanZ) * 2), 4, 14);
  const faces: Face3D[] = [];

  for (let i = 0; i <= divisions; i++) {
    const t = i / divisions - 0.5;
    const x = cx + t * spanX;
    const z = cz + t * spanZ;
    faces.push({
      id: `${objectId}_gx_${i}`,
      objectId,
      vertices: [
        [x, cy, cz - spanZ / 2],
        [x, cy, cz + spanZ / 2],
      ],
      normal: [0, 1, 0],
      color,
      strokeColor: color,
      strokeWidth: i === Math.floor(divisions / 2) ? 1.3 : 0.9,
      opacity,
      primitive: 'line',
    });
    faces.push({
      id: `${objectId}_gz_${i}`,
      objectId,
      vertices: [
        [cx - spanX / 2, cy, z],
        [cx + spanX / 2, cy, z],
      ],
      normal: [0, 1, 0],
      color,
      strokeColor: color,
      strokeWidth: i === Math.floor(divisions / 2) ? 1.3 : 0.9,
      opacity,
      primitive: 'line',
    });
  }
  return faces;
}

function buildAxesFaces(
  origin: Vec3,
  size: Vec3,
  objectId: string,
  opacity: number,
): { faces: Face3D[]; axisLabels: Array<{ pos: Vec3; text: string; color: string }> } {
  const [ox, oy, oz] = origin;
  const lx = Math.max(0.4, Math.abs(size[0]));
  const ly = Math.max(0.4, Math.abs(size[1]));
  const lz = Math.max(0.4, Math.abs(size[2]));

  const axes: Array<{ key: string; to: Vec3; color: string; label: string }> = [
    { key: 'x', to: [ox + lx, oy, oz], color: '#EF4444', label: 'X' },
    { key: 'y', to: [ox, oy + ly, oz], color: '#10B981', label: 'Y' },
    { key: 'z', to: [ox, oy, oz + lz], color: '#3B82F6', label: 'Z' },
  ];

  const faces: Face3D[] = axes.map((a) => ({
    id: `${objectId}_axis_${a.key}`,
    objectId,
    vertices: [origin, a.to],
    normal: [0, 1, 0],
    color: a.color,
    strokeColor: a.color,
    strokeWidth: 2.2,
    opacity,
    primitive: 'vector',
  }));

  const axisLabels = axes.map((a) => ({
    pos: [
      origin[0] + (a.to[0] - origin[0]) * 1.1,
      origin[1] + (a.to[1] - origin[1]) * 1.1,
      origin[2] + (a.to[2] - origin[2]) * 1.1,
    ] as Vec3,
    text: a.label,
    color: a.color,
  }));

  return { faces, axisLabels };
}

/**
 * Pure Painter's algorithm depth sorter: orders drawables strictly back-to-front
 * (smallest / furthest depth first, largest / closest depth last) without mutating input.
 */
export function sortFacesByDepth<T extends { depth: number }>(faces: readonly T[]): T[] {
  return [...faces].sort((a, b) => a.depth - b.depth);
}

function buildSceneDrawables(
  spec: Scene3DSpec,
  projOpts: Required<Pick<ProjectionOptions, 'width' | 'height' | 'yaw' | 'pitch' | 'zoom'>> & {
    darkTheme: boolean;
  },
): { drawables: ProjectedDrawable[]; labels: ProjectedLabel[] } {
  const objects = Array.isArray(spec.objects) ? spec.objects : [];
  const rawFaces: Face3D[] = [];
  const labelAnchors: Array<{ objectId: string; pos: Vec3; text: string; accent: string }> = [];

  for (const obj of objects) {
    const pos = finiteVec3(obj.pos, [0, 0, 0]);
    const defaultSize: Vec3 =
      obj.kind === 'grid'
        ? [5, 0, 5]
        : obj.kind === 'axes'
          ? [2.2, 2.2, 2.2]
          : obj.kind === 'plane'
            ? [3.2, 0.02, 3.2]
            : [1.1, 1.1, 1.1];
    const size = finiteVec3(obj.size, defaultSize);
    const color = sanitizeColor(obj.color, obj.kind === 'grid' ? '#94A3B8' : '#2563EB');
    const opacity = clamp(obj.opacity ?? (obj.kind === 'grid' ? 0.35 : obj.kind === 'plane' ? 0.55 : 0.92), 0.08, 1);
    const wireframe = Boolean(obj.wireframe);

    if (obj.kind === 'box' || obj.kind === 'cube') {
      const boxSize: Vec3 = obj.kind === 'cube' ? [size[0], size[0], size[0]] : size;
      rawFaces.push(...buildBoxFaces(pos, boxSize, { objectId: obj.id, color, opacity, wireframe }));
      if (obj.label) {
        labelAnchors.push({
          objectId: obj.id,
          pos: [pos[0], pos[1] + boxSize[1] / 2 + 0.3, pos[2]],
          text: obj.label,
          accent: color,
        });
      }
    } else if (obj.kind === 'sphere') {
      rawFaces.push(...buildSphereFaces(pos, size, obj.id, color, opacity, wireframe));
      if (obj.label) {
        labelAnchors.push({
          objectId: obj.id,
          pos: [pos[0], pos[1] + size[1] / 2 + 0.32, pos[2]],
          text: obj.label,
          accent: color,
        });
      }
    } else if (obj.kind === 'cylinder') {
      rawFaces.push(...buildCylinderFaces(pos, size, obj.id, color, opacity, wireframe));
      if (obj.label) {
        labelAnchors.push({
          objectId: obj.id,
          pos: [pos[0], pos[1] + size[1] / 2 + 0.32, pos[2]],
          text: obj.label,
          accent: color,
        });
      }
    } else if (obj.kind === 'plane') {
      rawFaces.push(...buildPlaneFaces(pos, size, obj.id, color, opacity, wireframe));
      if (obj.label) {
        labelAnchors.push({
          objectId: obj.id,
          pos: [pos[0], pos[1] + 0.25, pos[2]],
          text: obj.label,
          accent: color,
        });
      }
    } else if (obj.kind === 'grid') {
      rawFaces.push(...buildGridFaces(pos, size, obj.id, color, opacity));
      if (obj.label) {
        labelAnchors.push({
          objectId: obj.id,
          pos: [pos[0] + size[0] / 2, pos[1] + 0.15, pos[2] + size[2] / 2],
          text: obj.label,
          accent: color,
        });
      }
    } else if (obj.kind === 'axes') {
      const built = buildAxesFaces(pos, size, obj.id, opacity);
      rawFaces.push(...built.faces);
      for (const al of built.axisLabels) {
        labelAnchors.push({ objectId: `${obj.id}_${al.text}`, pos: al.pos, text: al.text, accent: al.color });
      }
      if (obj.label) {
        labelAnchors.push({
          objectId: obj.id,
          pos: [pos[0], pos[1] - 0.35, pos[2]],
          text: obj.label,
          accent: '#64748B',
        });
      }
    } else if (obj.kind === 'vector') {
      const to = finiteVec3(obj.to, [pos[0] + 1.2, pos[1] + 1.2, pos[2]]);
      rawFaces.push({
        id: `${obj.id}_vec`,
        objectId: obj.id,
        vertices: [pos, to],
        normal: [0, 1, 0],
        color,
        strokeColor: color,
        strokeWidth: 2.6,
        opacity,
        primitive: 'vector',
      });
      if (obj.label) {
        labelAnchors.push({
          objectId: obj.id,
          pos: [
            pos[0] + (to[0] - pos[0]) * 1.08,
            pos[1] + (to[1] - pos[1]) * 1.08 + 0.14,
            pos[2] + (to[2] - pos[2]) * 1.08,
          ],
          text: obj.label,
          accent: color,
        });
      }
    }
  }

  const projected: ProjectedDrawable[] = [];
  for (const face of rawFaces) {
    const pts = face.vertices.map((v) => projectPoint3D(v, projOpts));
    if (pts.some((p) => !p.visible)) continue;
    const avgDepth = pts.reduce((sum, p) => sum + p.depth, 0) / Math.max(1, pts.length);
    const normalCam = rotatePoint3D(face.normal, projOpts.yaw, projOpts.pitch);
    const prim = face.primitive ?? 'polygon';

    const fillColor =
      prim === 'polygon' && !face.wireframe
        ? shadeHexColor(face.color, normalCam, projOpts.darkTheme)
        : 'none';
    const strokeColor =
      face.strokeColor ??
      (face.wireframe
        ? face.color
        : projOpts.darkTheme
          ? 'rgba(241, 245, 249, 0.28)'
          : 'rgba(15, 23, 42, 0.22)');

    projected.push({
      id: face.id,
      objectId: face.objectId,
      primitive: prim,
      points: pts,
      depth: prim === 'line' ? avgDepth - 0.15 : avgDepth,
      fillColor,
      strokeColor,
      strokeWidth: face.strokeWidth ?? (face.wireframe ? 1.5 : 0.85),
      opacity: face.opacity,
      wireframe: Boolean(face.wireframe),
    });
  }

  const labels: ProjectedLabel[] = labelAnchors
    .map((la) => {
      const p = projectPoint3D(la.pos, projOpts);
      return {
        objectId: la.objectId,
        text: la.text,
        x: p.x,
        y: p.y,
        depth: p.depth,
        accent: la.accent,
        visible: p.visible,
      };
    })
    .filter((l) => l.visible)
    .map(({ visible: _v, ...rest }) => rest);

  return {
    drawables: sortFacesByDepth(projected),
    labels: sortFacesByDepth(labels),
  };
}

function arrowHeadPoints(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  headLen = 10,
  headWidth = 5,
): [number, number, number, number] {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const lx = x2 - headLen * Math.cos(angle) + headWidth * Math.sin(angle);
  const ly = y2 - headLen * Math.sin(angle) - headWidth * Math.cos(angle);
  const rx = x2 - headLen * Math.cos(angle) - headWidth * Math.sin(angle);
  const ry = y2 - headLen * Math.sin(angle) + headWidth * Math.cos(angle);
  return [lx, ly, rx, ry];
}

/**
 * Pure, zero-DOM, 100% Node-testable SVG renderer for Scene3DSpec.
 * Produces crisp Painter-sorted shaded 3D geometry and screen-projected labels.
 */
function getHighlightSets(
  spec: Scene3DSpec,
  focusedId?: string | null,
  highlightedIds?: string[],
): { hasFilter: boolean; focusSet: Set<string>; focused: string | null; structural: Set<string> } {
  const structural = new Set<string>();
  for (const o of spec.objects) {
    if (o.kind === 'grid' || o.kind === 'axes') structural.add(o.id);
  }
  const focusSet = new Set<string>();
  if (focusedId) focusSet.add(focusedId);
  if (Array.isArray(highlightedIds)) {
    for (const id of highlightedIds) focusSet.add(id);
  }
  return {
    hasFilter: focusSet.size > 0,
    focusSet,
    focused: focusedId ?? null,
    structural,
  };
}

/**
 * Pure, zero-DOM, 100% Node-testable SVG renderer for Scene3DSpec.
 * Produces crisp Painter-sorted shaded 3D geometry and screen-projected labels.
 */
export function renderScene3DToSvg(
  spec: Scene3DSpec,
  options: Scene3DSvgOptions = {},
): string {
  const width = options.width ?? DEFAULT_WIDTH;
  const height = options.height ?? DEFAULT_HEIGHT;
  const yaw = options.yaw ?? spec.camera?.yaw ?? DEFAULT_YAW;
  const pitch = options.pitch ?? spec.camera?.pitch ?? DEFAULT_PITCH;
  const zoom = options.zoom ?? spec.camera?.zoom ?? DEFAULT_ZOOM;
  const darkTheme = options.theme === 'dark';
  const { hasFilter, focusSet, focused, structural } = getHighlightSets(
    spec,
    options.focusedId,
    options.highlightedIds,
  );

  const { drawables, labels } = buildSceneDrawables(spec, {
    width,
    height,
    yaw,
    pitch,
    zoom,
    darkTheme,
  });

  const bgTop = darkTheme ? '#13161E' : '#F8F7F4';
  const bgBottom = darkTheme ? '#1A1F2B' : '#EFECE6';
  const labelBg = darkTheme ? 'rgba(20, 24, 34, 0.88)' : 'rgba(255, 255, 255, 0.92)';
  const labelBorder = darkTheme ? 'rgba(226, 232, 240, 0.18)' : 'rgba(28, 25, 23, 0.14)';
  const focusStroke = darkTheme ? '#60A5FA' : '#1D4ED8';
  const labelText = darkTheme ? '#F1F5F9' : '#1C1917';

  const geomSvg = drawables
    .map((d) => {
      const isFocused = focused === d.objectId;
      const isHighlighted = focusSet.has(d.objectId);
      const isDimmed = hasFilter && !isHighlighted && !structural.has(d.objectId);
      const effOpacity = isDimmed ? Math.min(0.28, d.opacity * 0.35) : d.opacity;
      const effStroke = isFocused || isHighlighted ? focusStroke : d.strokeColor;
      const effStrokeW = isFocused ? Math.max(2.4, d.strokeWidth + 1.2) : isHighlighted ? Math.max(1.8, d.strokeWidth + 0.7) : d.strokeWidth;
      const stateAttrs = `${isFocused ? ' data-focused="true"' : ''}${isHighlighted ? ' data-highlighted="true"' : ''}`;

      if (d.primitive === 'polygon') {
        const ptsAttr = d.points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
        return `<polygon data-object-id="${escape3dXml(d.objectId)}"${stateAttrs} data-depth="${d.depth.toFixed(3)}" points="${ptsAttr}" fill="${d.fillColor}" fill-opacity="${effOpacity.toFixed(2)}" stroke="${effStroke}" stroke-width="${effStrokeW}" stroke-linejoin="round" />`;
      }
      if (d.points.length < 2) return '';
      const a = d.points[0]!;
      const b = d.points[1]!;
      if (d.primitive === 'vector') {
        const [lx, ly, rx, ry] = arrowHeadPoints(a.x, a.y, b.x, b.y);
        return `<g data-object-id="${escape3dXml(d.objectId)}"${stateAttrs} data-depth="${d.depth.toFixed(3)}" opacity="${effOpacity.toFixed(2)}">
          <line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="${effStroke}" stroke-width="${effStrokeW}" stroke-linecap="round" />
          <polygon points="${b.x.toFixed(1)},${b.y.toFixed(1)} ${lx.toFixed(1)},${ly.toFixed(1)} ${rx.toFixed(1)},${ry.toFixed(1)}" fill="${effStroke}" />
        </g>`;
      }
      return `<line data-object-id="${escape3dXml(d.objectId)}"${stateAttrs} data-depth="${d.depth.toFixed(3)}" x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="${effStroke}" stroke-width="${effStrokeW}" stroke-opacity="${effOpacity.toFixed(2)}" stroke-linecap="round" />`;
    })
    .join('');

  const labelsSvg = labels
    .map((l) => {
      const isHighlighted = focusSet.has(l.objectId);
      const isDimmed = hasFilter && !isHighlighted && !structural.has(l.objectId);
      const clean = l.text.trim().slice(0, 26);
      const pillW = Math.max(24, clean.length * 6.8 + 16);
      const pillH = 20;
      const x = clamp(l.x, pillW / 2 + 8, width - pillW / 2 - 8);
      const y = clamp(l.y, pillH / 2 + 8, height - pillH / 2 - 8);
      const border = isHighlighted ? focusStroke : labelBorder;
      const borderW = isHighlighted ? 1.8 : 1;
      const opacityAttr = isDimmed ? ' opacity="0.4"' : '';
      return `<g class="oc-3d-label" data-label-for="${escape3dXml(l.objectId)}"${isHighlighted ? ' data-highlighted="true"' : ''}${opacityAttr}>
        <rect x="${(x - pillW / 2).toFixed(1)}" y="${(y - pillH / 2).toFixed(1)}" width="${pillW.toFixed(1)}" height="${pillH}" rx="10" fill="${labelBg}" stroke="${border}" stroke-width="${borderW}" />
        <circle cx="${(x - pillW / 2 + 8).toFixed(1)}" cy="${y.toFixed(1)}" r="2.8" fill="${l.accent}" />
        <text x="${(x + 3).toFixed(1)}" y="${(y + 3.6).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="700" font-family="system-ui, -apple-system, sans-serif" fill="${labelText}">${escape3dXml(clean)}</text>
      </g>`;
    })
    .join('');

  const titleEsc = escape3dXml(spec.title || 'Scène 3D');

  return `<svg class="oc-3d-svg" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${titleEsc}" data-object-count="${spec.objects.length}">
  <title>${titleEsc}</title>
  <defs>
    <linearGradient id="oc3d_bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${bgTop}" />
      <stop offset="100%" stop-color="${bgBottom}" />
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="${width}" height="${height}" rx="12" fill="url(#oc3d_bg)" />
  <g class="oc-3d-geometry">${geomSvg}</g>
  <g class="oc-3d-labels">${labelsSvg}</g>
</svg>`;
}

function detectDarkTheme(): boolean {
  if (typeof document === 'undefined') return false;
  const root = document.documentElement;
  return root.getAttribute('data-theme') === 'dark' || root.classList.contains('dark');
}

function drawSceneOnCanvas(
  canvas: HTMLCanvasElement,
  spec: Scene3DSpec,
  camera: Scene3DCameraState,
  darkTheme: boolean,
  focusedId: string | null,
  highlightedIds: string[],
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
  const cssW = Math.max(240, Math.round(canvas.clientWidth || DEFAULT_WIDTH));
  const cssH = Math.max(200, Math.round(canvas.clientHeight || DEFAULT_HEIGHT));

  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }

  ctx.save();
  ctx.scale(dpr, dpr);

  const grad = ctx.createLinearGradient(0, 0, 0, cssH);
  grad.addColorStop(0, darkTheme ? '#13161E' : '#F9F8F5');
  grad.addColorStop(1, darkTheme ? '#1B2130' : '#EFECE5');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, cssW, cssH);

  const { hasFilter, focusSet, focused, structural } = getHighlightSets(spec, focusedId, highlightedIds);
  const focusStroke = darkTheme ? '#60A5FA' : '#1D4ED8';

  const { drawables, labels } = buildSceneDrawables(spec, {
    width: cssW,
    height: cssH,
    yaw: camera.yaw,
    pitch: camera.pitch,
    zoom: camera.zoom,
    darkTheme,
  });

  for (const d of drawables) {
    const isFocused = focused === d.objectId;
    const isHighlighted = focusSet.has(d.objectId);
    const isDimmed = hasFilter && !isHighlighted && !structural.has(d.objectId);

    ctx.save();
    ctx.globalAlpha = isDimmed ? Math.min(0.28, d.opacity * 0.35) : d.opacity;

    const effStroke = isFocused || isHighlighted ? focusStroke : d.strokeColor;
    const effStrokeW = isFocused ? Math.max(2.4, d.strokeWidth + 1.2) : isHighlighted ? Math.max(1.8, d.strokeWidth + 0.7) : d.strokeWidth;

    if (d.primitive === 'polygon' && d.points.length >= 3) {
      ctx.beginPath();
      ctx.moveTo(d.points[0]!.x, d.points[0]!.y);
      for (let i = 1; i < d.points.length; i++) {
        ctx.lineTo(d.points[i]!.x, d.points[i]!.y);
      }
      ctx.closePath();
      if (!d.wireframe && d.fillColor !== 'none') {
        ctx.fillStyle = d.fillColor;
        ctx.fill();
      }
      ctx.strokeStyle = effStroke;
      ctx.lineWidth = effStrokeW;
      ctx.lineJoin = 'round';
      ctx.stroke();
    } else if (d.points.length >= 2) {
      const a = d.points[0]!;
      const b = d.points[1]!;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = effStroke;
      ctx.lineWidth = effStrokeW;
      ctx.lineCap = 'round';
      ctx.stroke();

      if (d.primitive === 'vector') {
        const [lx, ly, rx, ry] = arrowHeadPoints(a.x, a.y, b.x, b.y);
        ctx.beginPath();
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(lx, ly);
        ctx.lineTo(rx, ry);
        ctx.closePath();
        ctx.fillStyle = effStroke;
        ctx.fill();
      }
    }
    ctx.restore();
  }

  // Render crisp screen-projected labels on top
  ctx.font = '700 11px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textBaseline = 'middle';
  for (const l of labels) {
    const isHighlighted = focusSet.has(l.objectId);
    const isDimmed = hasFilter && !isHighlighted && !structural.has(l.objectId);
    const clean = l.text.trim().slice(0, 26);
    const textW = ctx.measureText(clean).width;
    const pillW = Math.max(26, textW + 22);
    const pillH = 21;
    const x = clamp(l.x, pillW / 2 + 8, cssW - pillW / 2 - 8);
    const y = clamp(l.y, pillH / 2 + 8, cssH - pillH / 2 - 8);
    const rx = x - pillW / 2;
    const ry = y - pillH / 2;

    ctx.save();
    if (isDimmed) ctx.globalAlpha = 0.4;
    ctx.beginPath();
    ctx.roundRect(rx, ry, pillW, pillH, 10);
    ctx.fillStyle = darkTheme ? 'rgba(18, 22, 32, 0.88)' : 'rgba(255, 255, 255, 0.92)';
    ctx.fill();
    ctx.strokeStyle = isHighlighted
      ? focusStroke
      : darkTheme
        ? 'rgba(226, 232, 240, 0.18)'
        : 'rgba(28, 25, 23, 0.14)';
    ctx.lineWidth = isHighlighted ? 1.8 : 1;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(rx + 9, y, 3, 0, Math.PI * 2);
    ctx.fillStyle = l.accent;
    ctx.fill();

    ctx.fillStyle = darkTheme ? '#F1F5F9' : '#1C1917';
    ctx.textAlign = 'left';
    ctx.fillText(clean, rx + 16, y + 0.5);
    ctx.restore();
  }

  ctx.restore();
}

/**
 * Mounts an interactive 3D explainer viewport inside a DOM container with
 * drag-to-orbit, wheel zoom, animated camera presets, focus/highlight, auto-orbit toggle, and dark/light harmony.
 */
export function mountInteractiveScene3D(
  container: HTMLElement,
  spec: Scene3DSpec,
): Scene3DController {
  container.replaceChildren();

  const camera: Scene3DCameraState = {
    yaw: spec.camera?.yaw ?? DEFAULT_YAW,
    pitch: clamp(spec.camera?.pitch ?? DEFAULT_PITCH, -1.48, 1.48),
    zoom: clamp(spec.camera?.zoom ?? DEFAULT_ZOOM, 0.45, 2.8),
    autoRotate: Boolean(spec.camera?.autoRotate ?? false),
  };

  let focusedId: string | null = null;
  let highlightedIds: string[] = [];
  const objectMap = new Map(spec.objects.map((o) => [o.id, o]));
  const listeners = new Set<() => void>();

  const presets: Scene3DPreset[] =
    Array.isArray(spec.presets) && spec.presets.length > 0
      ? spec.presets.map((p) => ({ ...p }))
      : DEFAULT_PRESETS.map((p) => ({ ...p }));

  const root = document.createElement('div');
  root.className = 'oc-3d-studio';

  const stage = document.createElement('div');
  stage.className = 'oc-3d-stage';
  stage.setAttribute('aria-label', `${spec.title || 'Scène 3D'} — glisser pour pivoter`);

  const canvas = document.createElement('canvas');
  canvas.className = 'oc-3d-canvas';
  canvas.width = DEFAULT_WIDTH;
  canvas.height = DEFAULT_HEIGHT;
  stage.appendChild(canvas);

  const hint = document.createElement('div');
  hint.className = 'oc-3d-hint';
  hint.textContent = 'Glisser · Molette pour zoomer';
  stage.appendChild(hint);

  root.appendChild(stage);

  const controls = document.createElement('div');
  controls.className = 'oc-3d-controls';

  let animTarget: {
    startYaw: number;
    startPitch: number;
    startZoom: number;
    endYaw: number;
    endPitch: number;
    endZoom: number;
    startMs: number;
    durationMs: number;
  } | null = null;

  let rafId = 0;
  let lastFrameMs = 0;
  let destroyed = false;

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

  const hasCanvas2d = (() => {
    try {
      return Boolean(canvas.getContext('2d'));
    } catch {
      return false;
    }
  })();

  const renderNow = () => {
    if (destroyed) return;
    const dark = detectDarkTheme();
    if (hasCanvas2d) {
      drawSceneOnCanvas(canvas, spec, camera, dark, focusedId, highlightedIds);
    } else {
      stage.innerHTML = renderScene3DToSvg(spec, {
        yaw: camera.yaw,
        pitch: camera.pitch,
        zoom: camera.zoom,
        theme: dark ? 'dark' : 'light',
        focusedId,
        highlightedIds,
      });
    }
  };

  const tick = (nowMs: number) => {
    if (destroyed) return;
    rafId = 0;
    const dt = lastFrameMs ? Math.min(0.05, (nowMs - lastFrameMs) / 1000) : 0.016;
    lastFrameMs = nowMs;

    let needsMore = false;
    let animCompleted = false;

    if (animTarget) {
      const t = clamp((nowMs - animTarget.startMs) / Math.max(1, animTarget.durationMs), 0, 1);
      const e = 1 - Math.pow(1 - t, 3);
      camera.yaw = animTarget.startYaw + (animTarget.endYaw - animTarget.startYaw) * e;
      camera.pitch = animTarget.startPitch + (animTarget.endPitch - animTarget.startPitch) * e;
      camera.zoom = animTarget.startZoom + (animTarget.endZoom - animTarget.startZoom) * e;
      if (t >= 1) {
        animTarget = null;
        animCompleted = true;
      } else {
        needsMore = true;
      }
    } else if (camera.autoRotate) {
      camera.yaw += dt * 0.55;
      needsMore = true;
    }

    renderNow();
    if (animCompleted) emitChange();

    if (needsMore && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick);
    } else {
      lastFrameMs = 0;
    }
  };

  const scheduleTick = () => {
    if (destroyed || rafId) return;
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick);
    } else {
      if (animTarget) {
        camera.yaw = animTarget.endYaw;
        camera.pitch = animTarget.endPitch;
        camera.zoom = animTarget.endZoom;
        animTarget = null;
      }
      renderNow();
      emitChange();
    }
  };

  const animateToPreset = (preset: Scene3DPreset, durationMs = 420) => {
    if (destroyed) return;
    camera.autoRotate = false;
    updateAutoRotateBtn();
    const targetPitch = clamp(preset.pitch, -1.48, 1.48);
    const targetZoom = clamp(preset.zoom ?? camera.zoom, 0.45, 2.8);
    if (durationMs <= 0) {
      animTarget = null;
      camera.yaw = preset.yaw;
      camera.pitch = targetPitch;
      camera.zoom = targetZoom;
      renderNow();
      emitChange();
      return;
    }
    animTarget = {
      startYaw: camera.yaw,
      startPitch: camera.pitch,
      startZoom: camera.zoom,
      endYaw: preset.yaw,
      endPitch: targetPitch,
      endZoom: targetZoom,
      startMs: typeof performance !== 'undefined' ? performance.now() : Date.now(),
      durationMs,
    };
    scheduleTick();
  };

  presets.forEach((preset) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'oc-wb-ctrl-btn';
    btn.textContent = preset.label;
    btn.addEventListener('click', () => animateToPreset(preset));
    controls.appendChild(btn);
  });

  const autoBtn = document.createElement('button');
  autoBtn.type = 'button';
  autoBtn.className = 'oc-wb-ctrl-btn is-primary';
  const updateAutoRotateBtn = () => {
    autoBtn.textContent = camera.autoRotate ? 'Pause' : 'Rotation';
    autoBtn.classList.toggle('is-playing', camera.autoRotate);
  };
  updateAutoRotateBtn();
  autoBtn.addEventListener('click', () => {
    setAutoRotate(!camera.autoRotate);
  });
  controls.appendChild(autoBtn);

  root.appendChild(controls);

  if (spec.caption) {
    const captionEl = document.createElement('p');
    captionEl.className = 'oc-wb-caption';
    captionEl.textContent = spec.caption;
    root.appendChild(captionEl);
  }

  let dragging = false;
  let lastX = 0;
  let lastY = 0;

  const onPointerDown = (e: PointerEvent) => {
    if (destroyed) return;
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    animTarget = null;
    if (camera.autoRotate) {
      camera.autoRotate = false;
      updateAutoRotateBtn();
    }
    stage.classList.add('is-dragging');
    try {
      stage.setPointerCapture(e.pointerId);
    } catch {
      // jsdom or synthetic event
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    if (!dragging || destroyed) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    camera.yaw += dx * 0.01;
    camera.pitch = clamp(camera.pitch + dy * 0.01, -1.48, 1.48);
    renderNow();
  };

  const onPointerUp = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    stage.classList.remove('is-dragging');
    try {
      stage.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    emitChange();
  };

  const onWheel = (e: WheelEvent) => {
    if (destroyed) return;
    e.preventDefault();
    const factor = e.deltaY > 0 ? 0.92 : 1.08;
    camera.zoom = clamp(camera.zoom * factor, 0.45, 2.8);
    renderNow();
    emitChange();
  };

  stage.addEventListener('pointerdown', onPointerDown);
  stage.addEventListener('pointermove', onPointerMove);
  stage.addEventListener('pointerup', onPointerUp);
  stage.addEventListener('pointercancel', onPointerUp);
  stage.addEventListener('wheel', onWheel, { passive: false });

  const themeObserver =
    typeof MutationObserver !== 'undefined' && typeof document !== 'undefined'
      ? new MutationObserver(() => renderNow())
      : null;
  themeObserver?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'class'],
  });

  const setAutoRotate = (enabled: boolean) => {
    if (destroyed) return;
    camera.autoRotate = enabled;
    updateAutoRotateBtn();
    if (enabled) scheduleTick();
    emitChange();
  };

  const setCamera = (partial: Partial<Scene3DCameraState>) => {
    if (destroyed) return;
    animTarget = null;
    if (typeof partial.yaw === 'number' && Number.isFinite(partial.yaw)) camera.yaw = partial.yaw;
    if (typeof partial.pitch === 'number' && Number.isFinite(partial.pitch)) {
      camera.pitch = clamp(partial.pitch, -1.48, 1.48);
    }
    if (typeof partial.zoom === 'number' && Number.isFinite(partial.zoom)) {
      camera.zoom = clamp(partial.zoom, 0.45, 2.8);
    }
    if (typeof partial.autoRotate === 'boolean') {
      camera.autoRotate = partial.autoRotate;
      updateAutoRotateBtn();
    }
    renderNow();
    if (camera.autoRotate) scheduleTick();
    emitChange();
  };

  const focusObject = (objectId: string): boolean => {
    if (destroyed) return false;
    const obj = objectMap.get(objectId);
    if (!obj) return false;
    focusedId = objectId;
    if (!highlightedIds.includes(objectId)) {
      highlightedIds = [objectId];
    }
    const [x, y, z] = obj.pos;
    if (Math.hypot(x, z) > 0.05) {
      camera.yaw = Math.atan2(x, z);
    }
    camera.pitch = clamp(Math.atan2(y + 0.6, Math.max(1.5, Math.hypot(x, z) + 2.2)), -1.48, 1.48);
    camera.zoom = clamp(Math.max(camera.zoom, 1.18), 0.45, 2.8);
    camera.autoRotate = false;
    animTarget = null;
    updateAutoRotateBtn();
    renderNow();
    emitChange();
    return true;
  };

  const setHighlights = (ids: string[]): boolean => {
    if (destroyed) return false;
    for (const id of ids) {
      if (!objectMap.has(id)) return false;
    }
    highlightedIds = Array.from(new Set(ids));
    if (focusedId && highlightedIds.length > 0 && !highlightedIds.includes(focusedId)) {
      focusedId = null;
    }
    renderNow();
    emitChange();
    return true;
  };

  const getManifest = (): Extract<VisualManifest, { kind: '3d' }> => ({
    kind: '3d',
    objects: spec.objects.map((o) => ({ id: o.id, ...(o.label ? { label: o.label } : {}) })),
    presets: presets.map((p) => ({ ...p })),
    camera: { ...camera },
    focusedId,
    highlightedIds: [...highlightedIds],
  });

  container.appendChild(root);
  renderNow();
  if (camera.autoRotate) scheduleTick();

  return {
    setCamera,
    animateToPreset,
    setAutoRotate,
    focusObject,
    setHighlights,
    getCamera: () => ({ ...camera }),
    getPresets: () => presets.map((p) => ({ ...p })),
    getFocusedId: () => focusedId,
    getHighlightedIds: () => [...highlightedIds],
    getManifest,
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    renderNow,
    destroy: () => {
      destroyed = true;
      animTarget = null;
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      themeObserver?.disconnect();
      stage.removeEventListener('pointerdown', onPointerDown);
      stage.removeEventListener('pointermove', onPointerMove);
      stage.removeEventListener('pointerup', onPointerUp);
      stage.removeEventListener('pointercancel', onPointerUp);
      stage.removeEventListener('wheel', onWheel);
      listeners.clear();
      root.remove();
    },
  };
}
