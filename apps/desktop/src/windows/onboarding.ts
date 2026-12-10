// Onboarding renderer (SPEC §F.4): a mock demo first (the app circles the demo button on its own),
// then one permission at a time with its reason, a System Settings button and the fallback.
import type { PermissionState } from '../shared/contracts';
import { IPC } from '../shared/ipc-channels';

interface State { step: number; permissions: { screen: PermissionState; accessibility: PermissionState; microphone: PermissionState } }

const api = window.openclicky;
const steps = [...document.querySelectorAll<HTMLElement>('.step')];
const dots = [...document.querySelectorAll<HTMLElement>('.dots i')];
const next = document.getElementById('next') as HTMLButtonElement;
const back = document.getElementById('back') as HTMLButtonElement;
const LAST = steps.length - 1;
let demoShown = false;

const LABEL: Record<PermissionState, string> = {
  granted: '● Granted',
  denied: '○ Not granted',
  'not-determined': '○ Not asked yet',
  unavailable: '— Not available on this system',
};

function render(s: State): void {
  const step = Math.min(LAST, Math.max(0, s.step));
  steps.forEach((el, i) => el.classList.toggle('on', i === step));
  dots.forEach((d, i) => d.classList.toggle('on', i <= step));
  back.style.visibility = step === 0 ? 'hidden' : 'visible';
  next.textContent = step === LAST ? 'Start' : 'Next';
  const sec = steps[step]!;
  const perm = sec.dataset['permission'] as keyof State['permissions'] | undefined;
  const badge = sec.querySelector<HTMLElement>('[data-badge]');
  if (perm && badge) {
    const v = s.permissions[perm];
    badge.textContent = LABEL[v];
    badge.className = `badge ${v}`;
  }
  if (step === 0 && !demoShown) {
    demoShown = true;
    window.setTimeout(sendDemoTarget, 700);
  }
}

function sendDemoTarget(): void {
  const r = document.getElementById('demo-btn')!.getBoundingClientRect();
  api.send(IPC.onboarding.demoTarget, { x: r.left, y: r.top, width: r.width, height: r.height });
}

next.addEventListener('click', () => {
  const on = steps.findIndex((s) => s.classList.contains('on'));
  api.send(IPC.onboarding.action, { action: on >= LAST ? 'done' : 'next' });
});
back.addEventListener('click', () => api.send(IPC.onboarding.action, { action: 'back' }));
document.getElementById('skip')!.addEventListener('click', () => api.send(IPC.onboarding.action, { action: 'skip' }));
document.getElementById('demo-btn')!.addEventListener('click', sendDemoTarget);
for (const sec of steps) {
  const permission = sec.dataset['permission'];
  sec.querySelector('[data-open]')?.addEventListener('click', () => api.send(IPC.onboarding.action, { action: 'open-settings', permission }));
  sec.querySelector('[data-request]')?.addEventListener('click', () => api.send(IPC.onboarding.action, { action: 'request', permission }));
  sec.querySelector('[data-refresh]')?.addEventListener('click', () => api.send(IPC.onboarding.action, { action: 'refresh', permission }));
}
window.addEventListener('focus', () => api.send(IPC.onboarding.action, { action: 'refresh' }));

api.on(IPC.onboarding.state, (p) => render(p as State));
