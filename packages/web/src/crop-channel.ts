import type { GuideSelection } from './adapter.js';

const ACK_TYPES = new Set(['conversation.item.added', 'conversation.item.done', 'conversation.item.created']);
const MAX_BYTES = 64 * 1024;

interface CropChannel {
  bufferedAmount?: number;
  readyState: string;
  send(data: string): void;
}

export class RealtimeCropChannel {
  private readonly pending = new Map<string, (acked: boolean) => void>();

  receive(event: Record<string, unknown>): void {
    if (!ACK_TYPES.has(String(event.type))) return;
    const item = event.item as { id?: string } | undefined;
    if (item?.id) this.pending.get(item.id)?.(true);
  }

  async submit(channel: CropChannel, selection: GuideSelection, peerMax: number | undefined, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || channel.readyState !== 'open') return false;
    const limit = Math.min(peerMax && peerMax > 0 ? peerMax : MAX_BYTES, MAX_BYTES);
    const encoder = new TextEncoder();
    const send = (id: string | undefined, content: Record<string, unknown>[]) => {
      const data = JSON.stringify({ type: 'conversation.item.create', item: { id, type: 'message', role: 'user', content } });
      const bytes = encoder.encode(data).length;
      if (signal.aborted || channel.readyState !== 'open' || bytes > limit || (channel.bufferedAmount ?? 0) + bytes > MAX_BYTES) return false;
      try { channel.send(data); return true; } catch { return false; }
    };
    const binding = { id: selection.selectionId, personId: selection.personId, sessionGen: selection.sessionGen };
    const text = JSON.stringify({ ...binding,
      targetIds: selection.targetIds.slice(0, 12).map((id) => id.slice(0, 128)),
      matchedText: selection.matchedText.slice(0, 12).map((text) => text.slice(0, 180)) });
    const image = selection.imageUrl;
    if (image?.startsWith('data:image/jpeg;base64,') && !this.pending.has(selection.selectionId)) {
      let sent = false;
      const acked = await new Promise<boolean>((resolve) => {
        const finish = (ok: boolean) => {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          this.pending.delete(selection.selectionId);
          resolve(ok);
        };
        const abort = () => finish(false);
        const timer = setTimeout(abort, 1200);
        signal.addEventListener('abort', abort, { once: true });
        this.pending.set(selection.selectionId, finish);
        sent = send(selection.selectionId, [
          { type: 'input_text', text: 'Sélection sur l’écran : ' + text },
          { type: 'input_image', image_url: image },
        ]);
        if (!sent) finish(false);
      });
      if (acked) return true;
      if (sent && !signal.aborted && channel.readyState === 'open') {
        const remove = JSON.stringify({ type: 'conversation.item.delete', item_id: selection.selectionId });
        if (encoder.encode(remove).length <= limit) {
          try { channel.send(remove); } catch { /* closed */ }
        }
      }
    }
    const fallback = (detail: string) => send(undefined, [{ type: 'input_text', text: 'Sélection sur l’écran (image indisponible) : ' + detail }]);
    if (!fallback(text)) fallback(JSON.stringify(binding));
    return false;
  }
}
