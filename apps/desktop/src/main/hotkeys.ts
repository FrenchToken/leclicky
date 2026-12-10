// HotkeyManager (SPEC §F.3): ⌃⌥ chords through Electron globalShortcut.
// A shortcut that fails to register is reported (HUD), never thrown.
import { globalShortcut } from 'electron';

export type HotkeyAction = 'talk' | 'stop' | 'clear' | 'toggle-visibility' | 'export' | 'next-profile';

export const HOTKEYS: ReadonlyArray<{ action: HotkeyAction; accelerator: string; label: string }> = [
  { action: 'talk', accelerator: 'Control+Alt+Space', label: '⌃⌥Space' },
  { action: 'stop', accelerator: 'Control+Alt+Escape', label: '⌃⌥Esc' },
  { action: 'clear', accelerator: 'Control+Alt+X', label: '⌃⌥X' },
  { action: 'toggle-visibility', accelerator: 'Control+Alt+O', label: '⌃⌥O' },
  { action: 'export', accelerator: 'Control+Alt+E', label: '⌃⌥E' },
  { action: 'next-profile', accelerator: 'Control+Alt+M', label: '⌃⌥M' },
];

export class HotkeyManager {
  readonly registered: string[] = [];
  readonly failed: string[] = [];

  constructor(private readonly handler: (a: HotkeyAction) => void) {}

  registerAll(): { registered: string[]; failed: string[] } {
    for (const h of HOTKEYS) {
      let ok = false;
      try {
        ok = globalShortcut.register(h.accelerator, () => {
          try { this.handler(h.action); } catch (err) { console.error(`[openclicky] hotkey ${h.label}`, err); }
        });
      } catch (err) {
        console.warn(`[openclicky] hotkey ${h.label} threw: ${(err as Error).message}`);
      }
      (ok ? this.registered : this.failed).push(h.label);
    }
    if (this.failed.length) console.warn(`[openclicky] hotkeys not registered: ${this.failed.join(', ')}`);
    return { registered: [...this.registered], failed: [...this.failed] };
  }

  dispose(): void {
    try { globalShortcut.unregisterAll(); } catch { /* app quitting */ }
  }
}
