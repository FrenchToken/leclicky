// Bundles main, preload and every renderer into dist/ with esbuild (SPEC §C).
// To add a renderer: append its entry file to RENDERER_ENTRIES; output is dist/renderer/<basename>.js.
// HTML from src/windows/ and CSS from the renderer folders are copied to dist/renderer/.
import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const rendererOut = path.join(dist, 'renderer');

export const MAIN_ENTRIES = ['src/main/main.ts', 'src/main/preload.ts'];

export const RENDERER_ENTRIES = [
  'src/overlay/overlay.ts',
  'src/hud/hud.ts',
  'src/windows/onboarding.ts',
  'src/windows/type-instead.ts',
  'src/providers/openai/audio-renderer.ts',
  'src/windows/test-surface.ts',
];

/** Folders whose *.html / *.css files are copied flat into dist/renderer/. */
export const STATIC_DIRS = ['src/windows', 'src/overlay', 'src/hud'];

const watchless = process.argv.includes('--no-clean') ? false : true;
const dev = process.env.OPENCLICKY_DEVTOOLS === '1';

if (watchless) rmSync(dist, { recursive: true, force: true });
mkdirSync(rendererOut, { recursive: true });

const common = {
  bundle: true,
  sourcemap: 'linked',
  logLevel: 'warning',
  absWorkingDir: root,
  target: 'es2023',
  define: { 'process.env.OPENCLICKY_BUILD_DEV': JSON.stringify(dev ? '1' : '0') },
};

const started = Date.now();
await Promise.all([
  build({
    ...common,
    entryPoints: MAIN_ENTRIES,
    outdir: dist,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
  }),
  build({
    ...common,
    entryPoints: RENDERER_ENTRIES,
    outdir: rendererOut,
    entryNames: '[name]',
    platform: 'browser',
    format: 'iife',
  }),
]);

let copied = 0;
for (const dir of STATIC_DIRS) {
  const abs = path.join(root, dir);
  if (!existsSync(abs)) continue;
  for (const f of readdirSync(abs)) {
    if (!/\.(html|css)$/.test(f)) continue;
    cpSync(path.join(abs, f), path.join(rendererOut, f));
    copied++;
  }
}

console.log(
  `build ok: ${MAIN_ENTRIES.length} main + ${RENDERER_ENTRIES.length} renderer bundles, ${copied} static files → dist/ (${Date.now() - started} ms)`,
);
