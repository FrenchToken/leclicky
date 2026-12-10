// "Type instead" renderer (D7): a separate activating window; Enter sends, Esc closes.
import { IPC } from '../shared/ipc-channels';

const form = document.getElementById('type-form') as HTMLFormElement | null;
const input = document.getElementById('type-input') as HTMLInputElement | null;
form?.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input?.value.trim();
  if (text) window.openclicky.send(IPC.typeInstead.submit, { text });
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.openclicky.send(IPC.typeInstead.close);
});
input?.focus();
