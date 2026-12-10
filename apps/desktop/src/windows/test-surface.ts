// Placeholder test-surface renderer (Foundation). Worker C / A replace this.
import { IPC } from '../shared/ipc-channels';

const img = document.getElementById('surface-image') as HTMLImageElement | null;
window.openclicky.on(IPC.testSurface.show, (payload) => {
  const { fixture } = payload as { fixture: string };
  if (!img) return;
  img.onload = () => window.openclicky.send(IPC.testSurface.ready, { width: img.naturalWidth, height: img.naturalHeight });
  img.src = fixture;
});
