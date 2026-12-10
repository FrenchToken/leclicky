import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type { SandboxSpec } from '@leclicky/core/visual';
import {
  SANDBOX_CSP,
  SANDBOX_MAX_HEIGHT,
  SANDBOX_MIN_HEIGHT,
  buildSandboxSrcdoc,
  mountInteractiveSandbox,
} from '../src/sandbox.js';
import { WebWhiteboard } from '../src/whiteboard.js';

const VALID_SANDBOX_SPEC: SandboxSpec = {
  title: 'Gradient Step Explorer',
  description: 'Observe how learning rate changes the gradient descent step.',
  controls: [
    { kind: 'range', id: 'lr', label: 'Learning rate', min: 0, max: 1, step: 0.1, initial: 0.3 },
    { kind: 'toggle', id: 'damp', label: 'Damping', initial: false },
  ],
  marks: [
    { kind: 'point', id: 'p1', x: { control: 'lr', scale: 0.8, offset: 0.1 }, y: 0.5, label: 'Step' },
    { kind: 'bar', id: 'b1', x: 0.1, y: 0.8, w: { control: 'lr', scale: 0.6, offset: 0.1 }, h: 0.1 },
  ],
  steps: [
    { caption: 'Start at lr = 0.3', highlightIds: ['lr', 'p1'] },
    { caption: 'Increase damping', highlightIds: ['damp'] },
  ],
};

function dispatchChildMsg(
  win: Window,
  source: Window | null,
  origin: string,
  data: unknown,
) {
  const ev = new (win as unknown as { MessageEvent: typeof MessageEvent }).MessageEvent('message', {
    data,
    origin,
    source: source as unknown as MessageEventSource,
  });
  win.dispatchEvent(ev);
}

describe('Interactive Generative Sandbox (sandbox.ts)', () => {
  let dom: JSDOM;
  let prevDoc: typeof globalThis.document;
  let prevWin: typeof globalThis.window;
  let prevEl: typeof globalThis.HTMLElement;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
      url: 'http://127.0.0.1:47831/',
    });
    prevDoc = globalThis.document;
    prevWin = globalThis.window;
    prevEl = globalThis.HTMLElement;
    (globalThis as unknown as { document: Document }).document = dom.window.document;
    (globalThis as unknown as { window: Window }).window = dom.window as unknown as Window;
    (globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = dom.window.HTMLElement;
    dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  });

  afterEach(() => {
    (globalThis as unknown as { document: Document }).document = prevDoc;
    (globalThis as unknown as { window: Window }).window = prevWin;
    (globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = prevEl;
  });

  it('builds strict CSP srcdoc with zero model string interpolation and opaque sandbox attributes', () => {
    const channel = '0123456789abcdef0123456789abcdef';
    const srcdoc = buildSandboxSrcdoc(channel, 1);
    const headIdx = srcdoc.indexOf('<head>');
    const cspIdx = srcdoc.indexOf(`<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">`);
    expect(headIdx).toBeGreaterThan(0);
    expect(cspIdx).toBeGreaterThan(headIdx);
    expect(srcdoc.slice(headIdx + 6, cspIdx).trim()).toBe('');

    const host = dom.window.document.getElementById('host')!;
    const ctrl = mountInteractiveSandbox(host, VALID_SANDBOX_SPEC, { channelId: channel, generation: 1 });
    const iframe = host.querySelector('iframe')!;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(iframe.srcdoc).not.toContain('Gradient Step Explorer');
    expect(host.querySelector('.oc-sandbox-desc')?.textContent).toBe(VALID_SANDBOX_SPEC.description);
    ctrl.destroy();
  });

  it('enforces handshake identity, drops spoofed/replayed/wrong-origin messages, and round-trips commands', async () => {
    const host = dom.window.document.getElementById('host')!;
    const channel = 'abcdef0123456789abcdef0123456789';
    const postedToChild: Array<{ data: any; targetOrigin: string }> = [];
    const onReady = vi.fn();
    const onChange = vi.fn();

    const ctrl = mountInteractiveSandbox(host, VALID_SANDBOX_SPEC, {
      channelId: channel,
      generation: 3,
      onReady,
      onChange,
    });
    const iframe = host.querySelector('iframe')!;
    const fakeChildWin = {
      postMessage: (data: unknown, targetOrigin: string) => {
        postedToChild.push({ data, targetOrigin });
      },
    } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { value: fakeChildWin, configurable: true });

    // Spoofed origin (not "null") -> ignored
    dispatchChildMsg(dom.window as unknown as Window, fakeChildWin, 'https://evil.example', {
      version: 1,
      channel,
      generation: 3,
      seq: 1,
      payload: { type: 'ready' },
    });
    expect(postedToChild).toHaveLength(0);

    // Wrong channel -> ignored
    dispatchChildMsg(dom.window as unknown as Window, fakeChildWin, 'null', {
      version: 1,
      channel: 'ffffffffffffffffffffffffffffffff',
      generation: 3,
      seq: 1,
      payload: { type: 'ready' },
    });
    expect(postedToChild).toHaveLength(0);

    // Valid ready -> parent sends init
    dispatchChildMsg(dom.window as unknown as Window, fakeChildWin, 'null', {
      version: 1,
      channel,
      generation: 3,
      seq: 1,
      payload: { type: 'ready' },
    });
    expect(postedToChild).toHaveLength(1);
    expect(postedToChild[0]!.targetOrigin).toBe('*');
    expect(postedToChild[0]!.data.payload.type).toBe('init');
    const initSeq = postedToChild[0]!.data.seq;

    // ACK init -> ready!
    dispatchChildMsg(dom.window as unknown as Window, fakeChildWin, 'null', {
      version: 1,
      channel,
      generation: 3,
      seq: 2,
      payload: {
        type: 'applied',
        replyTo: initSeq,
        values: { lr: 0.3, damp: false },
        activeStep: 0,
        highlightedId: null,
      },
    });
    expect(ctrl.isReady()).toBe(true);
    expect(onReady).toHaveBeenCalledTimes(1);

    // Replayed seq (<= 2) -> dropped
    dispatchChildMsg(dom.window as unknown as Window, fakeChildWin, 'null', {
      version: 1,
      channel,
      generation: 3,
      seq: 2,
      payload: { type: 'interaction', id: 'lr', value: 0.8 },
    });
    expect(ctrl.getManifest().values.lr).toBe(0.3);

    // Valid user interaction -> updates manifest without tool invocation
    dispatchChildMsg(dom.window as unknown as Window, fakeChildWin, 'null', {
      version: 1,
      channel,
      generation: 3,
      seq: 3,
      payload: { type: 'interaction', id: 'lr', value: 0.7 },
    });
    expect(ctrl.getManifest().values.lr).toBe(0.7);

    // Resize clamping 160..560
    dispatchChildMsg(dom.window as unknown as Window, fakeChildWin, 'null', {
      version: 1,
      channel,
      generation: 3,
      seq: 4,
      payload: { type: 'resize', height: 9999 },
    });
    expect(iframe.style.height).toBe(`${SANDBOX_MAX_HEIGHT}px`);

    // Command round-trip
    const applyPromise = ctrl.apply({ op: 'setState', id: 'damp', value: true });
    const cmdMsg = postedToChild[postedToChild.length - 1]!.data;
    expect(cmdMsg.payload).toEqual({ type: 'command', command: { op: 'setState', id: 'damp', value: true } });

    dispatchChildMsg(dom.window as unknown as Window, fakeChildWin, 'null', {
      version: 1,
      channel,
      generation: 3,
      seq: 5,
      payload: {
        type: 'applied',
        replyTo: cmdMsg.seq,
        values: { lr: 0.7, damp: true },
        activeStep: 0,
        highlightedId: null,
      },
    });
    const res = await applyPromise;
    expect(res.ok).toBe(true);
    expect(ctrl.getManifest().values.damp).toBe(true);

    // Off-grid range value rejected before posting
    const badApply = await ctrl.apply({ op: 'setState', id: 'lr', value: 0.3333 });
    expect(badApply).toEqual({ ok: false, code: 'invalid_args', error: 'Invalid control id or value' });

    ctrl.destroy();
  });

  it('retires bridge and keeps static description fallback on handshake timeout or invalid spec', async () => {
    const host = dom.window.document.getElementById('host')!;
    const onFault = vi.fn();

    // Invalid spec never mounts iframe
    const badCtrl = mountInteractiveSandbox(
      host,
      { ...VALID_SANDBOX_SPEC, controls: [{ kind: 'range', id: '1bad', label: 'Bad', min: 0, max: 1, step: 0.1, initial: 0 }] },
      { onFault },
    );
    expect(badCtrl.isFaulted()).toBe(true);
    expect(host.querySelector('iframe')).toBeNull();
    expect(host.querySelector('.oc-sandbox-desc')?.textContent).toBe(VALID_SANDBOX_SPEC.description);
    badCtrl.destroy();

    // Handshake timeout retires bridge
    const timeoutFault = vi.fn();
    const ctrl = mountInteractiveSandbox(host, VALID_SANDBOX_SPEC, {
      handshakeTimeoutMs: 30,
      onFault: timeoutFault,
    });
    expect(host.querySelector('iframe')).not.toBeNull();
    await new Promise((r) => setTimeout(r, 60));
    expect(ctrl.isFaulted()).toBe(true);
    expect(timeoutFault).toHaveBeenCalledWith('handshake_timeout');
    expect(host.querySelector('iframe')).toBeNull();
    expect(host.querySelector('.oc-sandbox-desc')?.textContent).toBe(VALID_SANDBOX_SPEC.description);
    expect(SANDBOX_MIN_HEIGHT).toBe(160);
    ctrl.destroy();
  });

  it('enforces max 4 live sandbox frames on WebWhiteboard', () => {
    const wb = new WebWhiteboard();
    for (let i = 0; i < 4; i++) {
      wb.drawSandbox({ ...VALID_SANDBOX_SPEC, title: `Sandbox ${i + 1}` });
    }
    expect(() => wb.drawSandbox({ ...VALID_SANDBOX_SPEC, title: 'Sandbox 5' })).toThrow(/limit/i);
    wb.destroy();
  });
});
