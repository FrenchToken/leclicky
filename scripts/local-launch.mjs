import { createServer, connect } from 'node:net';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export async function availablePort(preferred, explicit = false, excluded = []) {
  const first = Number(preferred);
  if (!Number.isInteger(first) || first < 1 || first > 65535) throw new Error('Invalid local port.');
  for (let port = first; port <= Math.min(65535, first + 100); port++) {
    if (excluded.includes(port)) {
      if (explicit) throw new Error(`The configured port ${port} is already assigned to another listener.`);
      continue;
    }
    const free = await new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once('error', error => error.code === 'EADDRINUSE' ? resolve(false) : reject(error));
      probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
    });
    if (free) return port;
    if (explicit) throw new Error(`The configured port ${first} is in use. Unset the port override or close the existing app.`);
  }
  throw new Error('No local port available.');
}

export function openLink(url) {
  const browser = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], {stdio:'ignore'});
  browser.on('error', () => console.log(`Open this link: ${url}`));
  browser.unref();
}

export async function openWhenListening(child, port) {
  const url = `http://127.0.0.1:${port}`;
  console.log(`Open ${url}`);
  if (!process.stdout.isTTY || !process.stdin.isTTY || process.env.CI) return;
  for (let i=0; i<180 && (!child || (child.exitCode === null && child.signalCode === null)); i++) {
    await delay(500);
    const ready = await new Promise(resolve => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => {socket.destroy(); resolve(true);});
      socket.once('error', () => resolve(false));
    });
    if (ready && (!child || (child.exitCode === null && child.signalCode === null))) {openLink(url);return;}
  }
}
