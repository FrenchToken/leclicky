// HUD renderer (SPEC §F.2, D7). Renders only the HudModel (+ HudExtras) pushed by main and sends
// HudAction. The window is a non-activating panel: it never takes focus; acceptFirstMouse lets
// a single click land on a button.
import type { HudModel } from '../shared/contracts';
import { IPC, type HudAction, type HudExtras } from '../shared/ipc-channels';

const api = window.openclicky;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const hud = $('hud');
const statusEl = $('status');
const modeEl = $('mode');
const contextEl = $('context');
const egressEl = $('egress');
const providersEl = $('providers');
const notesEl = $('notes');
const toastText = $('toast-text');
const toastReveal = $<HTMLButtonElement>('toast-reveal');
const orb = $('orb');
const talkBtn = $('btn-talk');
const providerBtn = $('btn-provider');
const levelRing = document.querySelector('.o-listening') as SVGGElement | null;

let model: HudModel | null = null;
let extras: HudExtras | null = null;
let toastTimer: number | null = null;
let toastPath: string | undefined;

const EGRESS: Record<HudModel['egress'], { glyph: string; title: string }> = {
  cloud: { glyph: '☁︎', title: 'Cloud: pixels and audio leave the Mac' },
  local: { glyph: '⌂', title: 'Local: pixels and audio stay on this network' },
  mock: { glyph: '◇', title: 'Mock: nothing leaves the Mac' },
};

function statusText(m: HudModel, x: HudExtras | null): string {
  switch (m.phase) {
    case 'idle': return m.marksVisible ? `Ready · ${m.marksVisible} mark${m.marksVisible > 1 ? 's' : ''}` : 'Ready';
    case 'listening': return 'Listening…';
    case 'thinking': return x?.thinkingSlow ? 'Looking closely…' : 'Thinking…';
    case 'speaking': return 'Speaking';
    case 'error': return m.error?.message ? `Error · ${m.error.message}` : 'Error';
  }
}

function modeText(m: HudModel): string {
  return m.contextMode === 'dom' ? 'DOM' : m.contextMode === 'screen' ? 'Screen' : 'Idle';
}

function render(): void {
  if (!model) return;
  const m = model;
  const x = extras;
  document.body.dataset['phase'] = m.phase;
  document.body.dataset['profile'] = m.profile;
  document.body.classList.toggle('logger', m.loggerOn);
  hud.classList.toggle('busy', m.phase !== 'idle');
  statusEl.textContent = statusText(m, x);
  const errTitle = m.error ? `${m.error.code}: ${m.error.message}` : '';
  orb.title = m.phase === 'error' ? errTitle : statusText(m, x);
  statusEl.title = m.transcriptTail ?? errTitle;
  modeEl.textContent = modeText(m);
  const detail = x?.contextDetail;
  contextEl.textContent = m.contextMode === 'none' ? '' : `${modeText(m)}${detail ? ` · ${detail}` : ''}`;
  const eg = EGRESS[m.egress];
  egressEl.textContent = eg.glyph;
  egressEl.title = eg.title;
  providersEl.textContent = `Voice: ${m.providers.voice} · Eyes: ${m.providers.grounder} · Planner: ${m.providers.planner}`;
  providersEl.title = `Profile ${m.profile}`;
  talkBtn.classList.toggle('active', m.phase === 'listening');
  talkBtn.lastChild!.textContent = m.phase === 'listening' ? 'Send' : 'Talk';

  const notes: string[] = [];
  if (x?.originUnverified && m.contextMode === 'dom') notes.push('origin unverified');
  if (x?.hotkeyFailures.length) notes.push('shortcuts off');
  notesEl.replaceChildren(...notes.map((n) => {
    const s = document.createElement('span');
    s.className = 'chip';
    s.textContent = n;
    if (n === 'origin unverified') s.title = 'DOM viewport origin from the window formula only (no AX, no Screen Recording): marks may be off by the toolbar height.';
    if (n === 'shortcuts off') s.title = `Not registered: ${x!.hotkeyFailures.join(', ')}`;
    return s;
  }));

  const unavailable = x?.profiles.filter((p) => !p.available) ?? [];
  providerBtn.classList.toggle('blocked', !!x?.disabledProfile);
  providerBtn.title = [
    `Profile: ${m.profile} — next with ⌃⌥M`,
    ...(x?.disabledProfile ? [`${x.disabledProfile.name} disabled: ${x.disabledProfile.reason}`] : []),
    ...unavailable.filter((p) => p.name !== x?.disabledProfile?.name).map((p) => `${p.name} disabled: ${p.reason ?? ''}`),
  ].join('\n');

  if (levelRing) {
    const level = x?.micLevel;
    levelRing.classList.toggle('breathe', level === undefined);
    if (level !== undefined) levelRing.style.setProperty('--level', String(0.7 + 0.45 * Math.min(1, Math.max(0, level))));
  }
}

function showToast(text: string, p?: string): void {
  toastText.textContent = text;
  toastPath = p;
  toastReveal.hidden = !p;
  document.body.classList.add('toasting');
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    document.body.classList.remove('toasting');
    toastTimer = null;
  }, 5000);
}

// Expanded layout follows the window size (main resizes the panel).
function syncLayout(): void {
  const expanded = window.innerWidth > 200;
  hud.classList.toggle('expanded', expanded);
  hud.classList.toggle('rest', !expanded);
}
window.addEventListener('resize', syncLayout);
syncLayout();

// Hover 300 ms → expand; leave → collapse (main decides with the phase).
let hoverTimer: number | null = null;
document.addEventListener('mouseenter', () => {
  if (hoverTimer !== null) clearTimeout(hoverTimer);
  hoverTimer = window.setTimeout(() => api.send(IPC.hud.setExpanded, { expanded: true }), 300);
});
document.addEventListener('mouseleave', () => {
  if (hoverTimer !== null) clearTimeout(hoverTimer);
  hoverTimer = window.setTimeout(() => api.send(IPC.hud.setExpanded, { expanded: false }), 350);
});

function action(a: HudAction): void {
  api.send(IPC.hud.action, a);
}
$('btn-talk').addEventListener('click', () => action({ type: 'talk' }));
$('btn-clear').addEventListener('click', () => action({ type: 'clear' }));
$('btn-provider').addEventListener('click', () => action({ type: 'next-provider' }));
$('btn-export').addEventListener('click', () => action({ type: 'export' }));
$('btn-type').addEventListener('click', () => action({ type: 'type-instead' }));
toastReveal.addEventListener('click', () => { if (toastPath) action({ type: 'reveal-export', path: toastPath }); });

// Drag by the grip: main moves the panel to follow the cursor.
const grip = $('grip');
let dragging = false;
let movePending = false;
grip.addEventListener('pointerdown', (e) => {
  dragging = true;
  grip.setPointerCapture(e.pointerId);
  api.send(IPC.hud.drag, { phase: 'start', screenX: e.screenX, screenY: e.screenY });
  e.preventDefault();
});
grip.addEventListener('pointermove', (e) => {
  if (!dragging || movePending) return;
  movePending = true;
  requestAnimationFrame(() => {
    movePending = false;
    if (dragging) api.send(IPC.hud.drag, { phase: 'move', screenX: e.screenX, screenY: e.screenY });
  });
});
const endDrag = (e: PointerEvent) => {
  if (!dragging) return;
  dragging = false;
  api.send(IPC.hud.drag, { phase: 'end', screenX: e.screenX, screenY: e.screenY });
};
grip.addEventListener('pointerup', endDrag);
grip.addEventListener('pointercancel', endDrag);

api.on(IPC.hud.model, (p) => { model = p as HudModel; render(); });
api.on(IPC.hud.extras, (p) => { extras = p as HudExtras; render(); });
api.on(IPC.hud.toast, (p) => { const t = p as { text: string; path?: string }; showToast(t.text, t.path); });
api.send(IPC.hud.ready);
