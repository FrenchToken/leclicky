// Loads the Electron main-process API only when running inside Electron, so this folder stays
// importable from vitest (plain Node), where require('electron') returns a path string.
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DisplayInfo } from '../shared/contracts';

export type ElectronMain = typeof import('electron');

let cached: ElectronMain | null | undefined;

export function loadElectron(): ElectronMain | null {
  if (cached !== undefined) return cached;
  cached = null;
  if (!process.versions.electron || process.type !== 'browser') return cached;
  try {
    const req = createRequire(path.join(process.cwd(), 'noop.js'));
    const mod = req('electron') as unknown;
    if (mod && typeof mod === 'object' && 'desktopCapturer' in mod) cached = mod as ElectronMain;
  } catch {
    cached = null;
  }
  return cached;
}

/** Electron displays as DisplayInfo, or [] outside Electron (or before app ready). */
export function electronDisplays(): DisplayInfo[] {
  const e = loadElectron();
  if (!e) return [];
  try {
    const primaryId = e.screen.getPrimaryDisplay().id;
    return e.screen.getAllDisplays().map((d) => ({
      id: String(d.id),
      bounds: { ...d.bounds },
      workArea: { ...d.workArea },
      scaleFactor: d.scaleFactor,
      primary: d.id === primaryId,
    }));
  } catch {
    return [];
  }
}

export function electronCursorPoint(): { x: number; y: number } | null {
  const e = loadElectron();
  try { return e ? e.screen.getCursorScreenPoint() : null; } catch { return null; }
}
