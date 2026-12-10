// Launches Electron on dist/main.js. Removes ELECTRON_RUN_AS_NODE, which terminals inside
// Electron-based editors (VS Code, T3 Code) inherit and which would run Electron as plain Node.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { requireRealtimeKey } from './credentials.mjs';

const require = createRequire(import.meta.url);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
requireRealtimeKey(root);
const electronBin = require('electron');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
if (process.argv.includes('--dev')) env.OPENCLICKY_DEVTOOLS = '1';

const child = spawn(electronBin, [path.join(root, 'dist/main.js')], { stdio: 'inherit', env, cwd: root });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
