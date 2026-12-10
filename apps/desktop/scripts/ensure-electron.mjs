// Electron 45 no longer downloads its binary at install time; it does it lazily.
// Run its installer now so `pnpm install` leaves node_modules/electron/dist ready
// (Playwright `_electron.launch` needs the binary before the first run).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const electronDir = path.dirname(require.resolve('electron/package.json'));
const pathFile = path.join(electronDir, 'path.txt');
const ready = existsSync(pathFile) && existsSync(path.join(electronDir, 'dist', readFileSync(pathFile, 'utf8')));
if (!ready) {
  const r = spawnSync(process.execPath, [path.join(electronDir, 'install.js')], { stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
console.log(`electron binary: ${path.join(electronDir, 'dist', readFileSync(pathFile, 'utf8'))}`);
