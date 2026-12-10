// Placeholder preload (Foundation). Worker A owns src/main and may rewrite this file.
// Bundled by esbuild, so it runs under sandbox: only `electron` is required at runtime.
import { contextBridge, ipcRenderer } from 'electron';
import { isIpcChannel } from '../shared/ipc-channels';
import type { OpenClickyRendererApi } from '../shared/renderer-api';

const query = new URLSearchParams(globalThis.location?.search ?? '');

function check(channel: string): void {
  if (!isIpcChannel(channel)) throw new Error(`IPC channel not allowed: ${channel}`);
}

const api: OpenClickyRendererApi = {
  kind: query.get('kind') ?? 'unknown',
  displayId: query.get('displayId') ?? undefined,
  send(channel, payload) {
    check(channel);
    ipcRenderer.send(channel, payload);
  },
  invoke(channel, payload) {
    check(channel);
    return ipcRenderer.invoke(channel, payload);
  },
  on(channel, listener) {
    check(channel);
    const wrapped = (_e: Electron.IpcRendererEvent, payload: unknown) => listener(payload);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
};

contextBridge.exposeInMainWorld('openclicky', api);
