// The API the preload exposes to every renderer as `window.openclicky` (contextIsolation on).
// Only channels listed in ipc-channels.ts pass.
import type { IpcChannel } from './ipc-channels';

export interface OpenClickyRendererApi {
  /** Window kind from the URL query (?kind=overlay|hud|...), and displayId for overlays. */
  readonly kind: string;
  readonly displayId?: string;
  send(channel: IpcChannel, payload?: unknown): void;
  invoke<T = unknown>(channel: IpcChannel, payload?: unknown): Promise<T>;
  /** Returns an unsubscribe function. */
  on(channel: IpcChannel, listener: (payload: unknown) => void): () => void;
}

declare global {
  interface Window {
    openclicky: OpenClickyRendererApi;
  }
}
