// OpenClicky main process entry. Everything privileged lives here (SPEC §D.1); the wiring is
// in AppController. With OPENCLICKY_TEST=1 the test hooks of SPEC §L.2 are on globalThis.__openclicky.
import { app } from 'electron';
import path from 'node:path';
import { AppController } from './app-controller';
import { installTestHooks } from './test-hooks';

const ROOT = process.env.OPENCLICKY_ROOT ?? path.resolve(__dirname, '..');
const TEST_MODE = process.env.OPENCLICKY_TEST === '1';
const DEVTOOLS = process.env.OPENCLICKY_DEVTOOLS === '1';

if (!TEST_MODE && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  const controller = new AppController({
    root: ROOT,
    rendererDir: path.join(__dirname, 'renderer'),
    preload: path.join(__dirname, 'preload.js'),
    testMode: TEST_MODE,
    devtools: DEVTOOLS,
  });

  process.on('unhandledRejection', (reason) => console.error('[openclicky] unhandled rejection', reason));

  app.whenReady().then(() => {
    if (TEST_MODE) installTestHooks(controller);
    controller.start();
  }).catch((err) => console.error('[openclicky] start failed', err));

  let quitting = false;
  app.on('before-quit', (e) => {
    if (quitting) return;
    quitting = true;
    e.preventDefault();
    const done = () => app.quit();
    const timer = setTimeout(done, 1500);
    void controller.shutdown().finally(() => { clearTimeout(timer); done(); });
  });

  // Overlays always exist; closing the onboarding or "Type instead" window must not quit.
  app.on('window-all-closed', () => app.quit());
}
