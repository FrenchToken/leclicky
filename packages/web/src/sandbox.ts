// Audited SDK-owned Interactive Generative Sandbox for the Whiteboard ("Page blanche").
// Renders declarative SandboxSpec (typed controls + reactive marks + guided steps) inside an
// opaque-origin `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` with strict CSP,
// 128-bit channel identity, monotonic sequence validation, AA contrast tokens, and static fallback.

import {
  isOnRangeGrid,
  validateSandboxSpec,
  type ControlResult,
  type SandboxCommand,
  type SandboxControl,
  type SandboxEnvelope,
  type SandboxSpec,
  type VisualManifest,
} from '@leclicky/core/visual';

export type SandboxTheme = 'light' | 'dark';

export type ParentToChildPayload =
  | { type: 'init'; spec: SandboxSpec; theme: SandboxTheme }
  | { type: 'theme'; theme: SandboxTheme }
  | { type: 'command'; command: SandboxCommand };

export type ChildToParentPayload =
  | { type: 'ready' }
  | {
      type: 'applied';
      replyTo: number;
      values: Record<string, number | boolean>;
      activeStep: number | null;
      highlightedId: string | null;
    }
  | { type: 'interaction'; id: string; value: number | boolean }
  | { type: 'resize'; height: number }
  | { type: 'fault'; code: string };

export const SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;";

export const SANDBOX_MIN_HEIGHT = 160;
export const SANDBOX_MAX_HEIGHT = 560;
export const SANDBOX_HANDSHAKE_TIMEOUT_MS = 2000;
export const SANDBOX_COMMAND_TIMEOUT_MS = 1500;
export const SANDBOX_RESIZE_MIN_DELTA = 2;
export const SANDBOX_RESIZE_MIN_INTERVAL_MS = 100;
export const SANDBOX_MAX_ENVELOPE_BYTES = 16 * 1024;

export interface SandboxMountOptions {
  generation?: number;
  theme?: SandboxTheme;
  handshakeTimeoutMs?: number;
  commandTimeoutMs?: number;
  onReady?: () => void;
  onChange?: () => void;
  onFault?: (code: string) => void;
  /** Optional custom channel generator for deterministic tests. */
  channelId?: string;
}

export interface SandboxController {
  readonly channel: string;
  readonly generation: number;
  isReady(): boolean;
  isFaulted(): boolean;
  setTheme(theme: SandboxTheme): void;
  apply(command: SandboxCommand): Promise<ControlResult>;
  getManifest(): Extract<VisualManifest, { kind: 'sandbox' }>;
  onChange(listener: () => void): () => void;
  destroy(): void;
}

export function generateSandboxChannel(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  const parts: string[] = [];
  for (let i = 0; i < 4; i++) {
    parts.push(Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0'));
  }
  return parts.join('');
}

export function detectBoardTheme(): SandboxTheme {
  if (typeof document === 'undefined') return 'light';
  const root = document.documentElement;
  return root.getAttribute('data-theme') === 'dark' || root.classList.contains('dark')
    ? 'dark'
    : 'light';
}

export function buildInitialSandboxValues(controls: SandboxControl[]): Record<string, number | boolean> {
  const out: Record<string, number | boolean> = {};
  for (const c of controls) {
    out[c.id] = c.initial;
  }
  return out;
}

/**
 * Pure helper validating a control value against the declared SandboxSpec control bounds.
 */
export function isValidControlValue(control: SandboxControl, value: number | boolean): boolean {
  if (control.kind === 'toggle') return typeof value === 'boolean';
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  return isOnRangeGrid(control.min, control.max, control.step, value);
}

/**
 * Builds the audited SDK-owned srcdoc HTML. Never interpolates model strings —
 * embeds ONLY the SDK-generated hex channel ID and positive safe-integer generation.
 */
export function buildSandboxSrcdoc(channel: string, generation: number): string {
  if (!/^[a-f0-9]{32}$/.test(channel)) {
    throw new Error('Invalid sandbox channel identifier');
  }
  if (!Number.isSafeInteger(generation) || generation <= 0) {
    throw new Error('Invalid sandbox generation');
  }

  return `<!doctype html>
<html lang="fr">
<head>
<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--oc-bg:#FFFFFF;--oc-surface:#F8F7F4;--oc-border:#D6D0C4;--oc-text:#1C1917;--oc-muted:#57534E;--oc-accent:#1D4ED8;--oc-accent-soft:rgba(29,78,216,0.14);--oc-bar:#0F766E;--oc-line:#475569;--oc-point:#1D4ED8;--oc-grid:rgba(28,25,23,0.10)}
:root[data-theme="dark"]{--oc-bg:#141821;--oc-surface:#1D2230;--oc-border:#334155;--oc-text:#F1F5F9;--oc-muted:#CBD5E1;--oc-accent:#60A5FA;--oc-accent-soft:rgba(96,165,250,0.22);--oc-bar:#2DD4BF;--oc-line:#94A3B8;--oc-point:#60A5FA;--oc-grid:rgba(241,245,249,0.12)}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--oc-bg);color:var(--oc-text);font:500 13px/1.45 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;overflow-x:hidden;overflow-y:auto}
#app{padding:12px;display:flex;flex-direction:column;gap:10px}
.stage{background:var(--oc-surface);border:1px solid var(--oc-border);border-radius:10px;overflow:hidden}
svg{display:block;width:100%;height:190px}
.controls{display:flex;flex-direction:column;gap:8px}
.ctrl{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 10px;border-radius:8px;background:var(--oc-surface);border:1px solid var(--oc-border)}
.ctrl.is-hl{border-color:var(--oc-accent);box-shadow:0 0 0 2px var(--oc-accent-soft)}
.ctrl label{font-weight:600;color:var(--oc-text);flex:1}
.ctrl output{font-variant-numeric:tabular-nums;color:var(--oc-muted);min-width:44px;text-align:right}
.ctrl input[type="range"]{flex:1.2;accent-color:var(--oc-accent)}
.ctrl input[type="checkbox"]{width:16px;height:16px;accent-color:var(--oc-accent)}
.steps{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.step-btn{border:1px solid var(--oc-border);background:var(--oc-surface);color:var(--oc-text);border-radius:7px;padding:4px 9px;font-size:12px;font-weight:600;cursor:pointer}
.step-btn.is-active{background:var(--oc-accent);color:#FFFFFF;border-color:var(--oc-accent)}
.caption{margin:0;font-size:12.5px;color:var(--oc-muted);padding:6px 10px;border-left:3px solid var(--oc-accent);background:var(--oc-surface);border-radius:0 6px 6px 0}
</style>
</head>
<body>
<div id="app"></div>
<script>
(function(){
  "use strict";
  var CHANNEL = "${channel}";
  var GENERATION = ${generation};
  var outSeq = 0;
  var lastInSeq = 0;
  var initialized = false;
  var spec = null;
  var values = Object.create(null);
  var activeStep = null;
  var highlightedId = null;
  var rafPending = false;
  var lastInteractSent = 0;
  var pendingInteract = null;
  var interactTimer = 0;

  function send(payload) {
    outSeq += 1;
    parent.postMessage({ version: 1, channel: CHANNEL, generation: GENERATION, seq: outSeq, payload: payload }, "*");
  }

  function clamp01(v) {
    if (typeof v !== "number" || !isFinite(v)) return 0;
    return v < 0 ? 0 : (v > 1 ? 1 : v);
  }

  function evalScalar(sc) {
    if (typeof sc === "number") return clamp01(sc);
    var raw = values[sc.control];
    var num = typeof raw === "boolean" ? (raw ? 1 : 0) : (typeof raw === "number" ? raw : 0);
    return clamp01(num * sc.scale + sc.offset);
  }

  function currentHighlightSet() {
    var set = Object.create(null);
    if (highlightedId) set[highlightedId] = true;
    if (activeStep !== null && spec && spec.steps[activeStep]) {
      var ids = spec.steps[activeStep].highlightIds;
      for (var i = 0; i < ids.length; i++) set[ids[i]] = true;
    }
    return set;
  }

  function reportResize() {
    var root = document.getElementById("app");
    if (!root) return;
    var h = Math.ceil(root.scrollHeight + 4);
    send({ type: "resize", height: h });
  }

  function render() {
    rafPending = false;
    if (!spec) return;
    var app = document.getElementById("app");
    if (!app) return;
    var hl = currentHighlightSet();
    var hasHl = Object.keys(hl).length > 0;

    var NS = "http://www.w3.org/2000/svg";
    var stage = app.querySelector(".stage");
    if (!stage) {
      stage = document.createElement("div");
      stage.className = "stage";
      app.appendChild(stage);
    }
    var svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 360 190");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", spec.title);

    for (var g = 1; g <= 3; g++) {
      var gy = 16 + (g * 158) / 4;
      var gl = document.createElementNS(NS, "line");
      gl.setAttribute("x1", "16"); gl.setAttribute("x2", "344");
      gl.setAttribute("y1", gy.toFixed(1)); gl.setAttribute("y2", gy.toFixed(1));
      gl.setAttribute("stroke", "var(--oc-grid)"); gl.setAttribute("stroke-width", "1");
      svg.appendChild(gl);
    }

    var padX = 20, padY = 18, W = 320, H = 154;
    for (var i = 0; i < spec.marks.length; i++) {
      var m = spec.marks[i];
      var isH = !!hl[m.id];
      var op = hasHl && !isH ? "0.35" : "1";
      if (m.kind === "bar") {
        var bx = padX + evalScalar(m.x) * W;
        var bw = Math.max(4, evalScalar(m.w) * W);
        var bh = Math.max(3, evalScalar(m.h) * H);
        var by = padY + (1 - evalScalar(m.y)) * H - bh;
        if (by < padY) by = padY;
        var rect = document.createElementNS(NS, "rect");
        rect.setAttribute("data-mark-id", m.id);
        rect.setAttribute("x", bx.toFixed(1)); rect.setAttribute("y", by.toFixed(1));
        rect.setAttribute("width", bw.toFixed(1)); rect.setAttribute("height", bh.toFixed(1));
        rect.setAttribute("rx", "4");
        rect.setAttribute("fill", isH ? "var(--oc-accent)" : "var(--oc-bar)");
        rect.setAttribute("opacity", op);
        svg.appendChild(rect);
      } else if (m.kind === "line") {
        var x1 = padX + evalScalar(m.x1) * W, y1 = padY + (1 - evalScalar(m.y1)) * H;
        var x2 = padX + evalScalar(m.x2) * W, y2 = padY + (1 - evalScalar(m.y2)) * H;
        var ln = document.createElementNS(NS, "line");
        ln.setAttribute("data-mark-id", m.id);
        ln.setAttribute("x1", x1.toFixed(1)); ln.setAttribute("y1", y1.toFixed(1));
        ln.setAttribute("x2", x2.toFixed(1)); ln.setAttribute("y2", y2.toFixed(1));
        ln.setAttribute("stroke", isH ? "var(--oc-accent)" : "var(--oc-line)");
        ln.setAttribute("stroke-width", isH ? "3.2" : "2.2");
        ln.setAttribute("stroke-linecap", "round");
        ln.setAttribute("opacity", op);
        svg.appendChild(ln);
      } else if (m.kind === "point") {
        var px = padX + evalScalar(m.x) * W, py = padY + (1 - evalScalar(m.y)) * H;
        var gr = document.createElementNS(NS, "g");
        gr.setAttribute("data-mark-id", m.id);
        gr.setAttribute("opacity", op);
        if (isH) {
          var ring = document.createElementNS(NS, "circle");
          ring.setAttribute("cx", px.toFixed(1)); ring.setAttribute("cy", py.toFixed(1));
          ring.setAttribute("r", "11"); ring.setAttribute("fill", "var(--oc-accent-soft)");
          gr.appendChild(ring);
        }
        var dot = document.createElementNS(NS, "circle");
        dot.setAttribute("cx", px.toFixed(1)); dot.setAttribute("cy", py.toFixed(1));
        dot.setAttribute("r", isH ? "6.5" : "5");
        dot.setAttribute("fill", "var(--oc-point)");
        gr.appendChild(dot);
        var txt = document.createElementNS(NS, "text");
        txt.setAttribute("x", Math.min(340, Math.max(20, px)).toFixed(1));
        txt.setAttribute("y", Math.max(14, py - 10).toFixed(1));
        txt.setAttribute("text-anchor", "middle");
        txt.setAttribute("font-size", "11");
        txt.setAttribute("font-weight", "600");
        txt.setAttribute("fill", "var(--oc-text)");
        txt.textContent = m.label;
        gr.appendChild(txt);
        svg.appendChild(gr);
      }
    }
    stage.replaceChildren(svg);

    var ctrlRows = app.querySelectorAll(".ctrl");
    for (var j = 0; j < ctrlRows.length; j++) {
      var row = ctrlRows[j];
      var cid = row.getAttribute("data-ctrl-id");
      row.classList.toggle("is-hl", !!(cid && hl[cid]));
      var inp = row.querySelector("input");
      var out = row.querySelector("output");
      if (inp && cid && cid in values) {
        if (inp.type === "checkbox") inp.checked = !!values[cid];
        else inp.value = String(values[cid]);
      }
      if (out && cid && cid in values) {
        out.textContent = typeof values[cid] === "boolean" ? (values[cid] ? "ON" : "OFF") : String(values[cid]);
      }
    }

    var stepBtns = app.querySelectorAll(".step-btn");
    for (var k = 0; k < stepBtns.length; k++) {
      stepBtns[k].classList.toggle("is-active", activeStep === k);
    }

    var cap = app.querySelector(".caption");
    if (cap) {
      var txtCap = (activeStep !== null && spec.steps[activeStep]) ? spec.steps[activeStep].caption : "";
      cap.textContent = txtCap;
      cap.style.display = txtCap ? "" : "none";
    }
    reportResize();
  }

  function scheduleRender() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(render);
  }

  function emitInteraction(id, val) {
    var now = Date.now();
    pendingInteract = { id: id, value: val };
    if (now - lastInteractSent >= 100) {
      lastInteractSent = now;
      var p = pendingInteract;
      pendingInteract = null;
      if (interactTimer) { clearTimeout(interactTimer); interactTimer = 0; }
      send({ type: "interaction", id: p.id, value: p.value });
      return;
    }
    if (!interactTimer) {
      interactTimer = setTimeout(function() {
        interactTimer = 0;
        if (!pendingInteract) return;
        lastInteractSent = Date.now();
        var p = pendingInteract;
        pendingInteract = null;
        send({ type: "interaction", id: p.id, value: p.value });
      }, 100 - (now - lastInteractSent));
    }
  }

  function buildUi() {
    var app = document.getElementById("app");
    app.replaceChildren();
    var stage = document.createElement("div");
    stage.className = "stage";
    app.appendChild(stage);

    if (spec.controls.length > 0) {
      var box = document.createElement("div");
      box.className = "controls";
      for (var i = 0; i < spec.controls.length; i++) {
        (function(c) {
          var row = document.createElement("div");
          row.className = "ctrl";
          row.setAttribute("data-ctrl-id", c.id);
          var lbl = document.createElement("label");
          var inputId = "oc_sb_" + c.id;
          lbl.setAttribute("for", inputId);
          lbl.textContent = c.label;
          var inp = document.createElement("input");
          inp.id = inputId;
          var out = document.createElement("output");
          if (c.kind === "range") {
            inp.type = "range";
            inp.min = String(c.min);
            inp.max = String(c.max);
            inp.step = String(c.step);
            inp.value = String(values[c.id]);
            out.textContent = String(values[c.id]);
            inp.addEventListener("input", function() {
              var num = Number(inp.value);
              if (!isFinite(num)) return;
              values[c.id] = num;
              scheduleRender();
              emitInteraction(c.id, num);
            });
          } else {
            inp.type = "checkbox";
            inp.checked = !!values[c.id];
            out.textContent = values[c.id] ? "ON" : "OFF";
            inp.addEventListener("change", function() {
              values[c.id] = !!inp.checked;
              scheduleRender();
              emitInteraction(c.id, values[c.id]);
            });
          }
          row.appendChild(lbl);
          row.appendChild(inp);
          row.appendChild(out);
          box.appendChild(row);
        })(spec.controls[i]);
      }
      app.appendChild(box);
    }

    if (spec.steps.length > 0) {
      var sb = document.createElement("div");
      sb.className = "steps";
      for (var s = 0; s < spec.steps.length; s++) {
        (function(idx) {
          var btn = document.createElement("button");
          btn.type = "button";
          btn.className = "step-btn";
          btn.textContent = "Étape " + (idx + 1);
          btn.addEventListener("click", function() {
            activeStep = idx;
            scheduleRender();
            send({ type: "applied", replyTo: 0, values: Object.assign({}, values), activeStep: activeStep, highlightedId: highlightedId });
          });
          sb.appendChild(btn);
        })(s);
      }
      app.appendChild(sb);
      var cap = document.createElement("p");
      cap.className = "caption";
      app.appendChild(cap);
    }
  }

  window.addEventListener("securitypolicyviolation", function() {
    send({ type: "fault", code: "csp_violation" });
  });

  window.addEventListener("error", function() {
    send({ type: "fault", code: "runtime_error" });
  });

  window.addEventListener("message", function(ev) {
    if (ev.source !== parent) return;
    var env = ev.data;
    if (!env || env.version !== 1 || env.channel !== CHANNEL || env.generation !== GENERATION) return;
    if (typeof env.seq !== "number" || !Number.isSafeInteger(env.seq) || env.seq <= lastInSeq) return;
    lastInSeq = env.seq;
    var p = env.payload;
    if (!p || typeof p !== "object") return;
    try {
      if (p.type === "init") {
        if (initialized) return;
        initialized = true;
        spec = p.spec;
        document.documentElement.setAttribute("data-theme", p.theme === "dark" ? "dark" : "light");
        values = Object.create(null);
        for (var i = 0; i < spec.controls.length; i++) {
          values[spec.controls[i].id] = spec.controls[i].initial;
        }
        activeStep = spec.steps.length > 0 ? 0 : null;
        highlightedId = null;
        buildUi();
        render();
        send({ type: "applied", replyTo: env.seq, values: Object.assign({}, values), activeStep: activeStep, highlightedId: highlightedId });
      } else if (p.type === "theme") {
        document.documentElement.setAttribute("data-theme", p.theme === "dark" ? "dark" : "light");
      } else if (p.type === "command" && initialized && spec) {
        var cmd = p.command;
        if (cmd.op === "setState" && cmd.id in values) {
          values[cmd.id] = cmd.value;
        } else if (cmd.op === "highlight") {
          highlightedId = cmd.id;
        } else if (cmd.op === "step") {
          if (cmd.index >= 0 && cmd.index < spec.steps.length) activeStep = cmd.index;
        }
        render();
        send({ type: "applied", replyTo: env.seq, values: Object.assign({}, values), activeStep: activeStep, highlightedId: highlightedId });
      }
    } catch (_e) {
      send({ type: "fault", code: "render_exception" });
    }
  });

  send({ type: "ready" });
})();
</script>
</body>
</html>`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Mounts an isolated interactive Sandbox inside `container`.
 * Renders an accessible title/description outside the iframe as a permanent fallback.
 */
export function mountInteractiveSandbox(
  container: HTMLElement,
  rawSpec: SandboxSpec,
  options: SandboxMountOptions = {},
): SandboxController {
  container.replaceChildren();

  const validated = validateSandboxSpec(rawSpec);
  const channel = options.channelId ?? generateSandboxChannel();
  const generation =
    typeof options.generation === 'number' && Number.isSafeInteger(options.generation) && options.generation > 0
      ? options.generation
      : 1;

  const root = document.createElement('div');
  root.className = 'oc-sandbox-studio';

  const fallbackDesc = document.createElement('p');
  fallbackDesc.className = 'oc-wb-caption oc-sandbox-desc';
  fallbackDesc.textContent = validated.ok ? validated.value.description : rawSpec?.description || 'Visualisation indisponible.';
  root.appendChild(fallbackDesc);

  const listeners = new Set<() => void>();
  let destroyed = false;
  let ready = false;
  let faulted = !validated.ok;

  if (!validated.ok) {
    container.appendChild(root);
    options.onFault?.('invalid_spec');
    return {
      channel,
      generation,
      isReady: () => false,
      isFaulted: () => true,
      setTheme: () => {},
      apply: async () => ({ ok: false, code: 'invalid_args', error: validated.error }),
      getManifest: () => ({
        kind: 'sandbox',
        controls: [],
        steps: [],
        values: {},
        activeStep: null,
        highlightedId: null,
      }),
      onChange: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      destroy: () => {
        destroyed = true;
        listeners.clear();
        root.remove();
      },
    };
  }

  const spec = validated.value;
  const controlMap = new Map(spec.controls.map((c) => [c.id, c]));
  const knownIds = new Set<string>([
    ...spec.controls.map((c) => c.id),
    ...spec.marks.map((m) => m.id),
  ]);

  let values: Record<string, number | boolean> = buildInitialSandboxValues(spec.controls);
  let activeStep: number | null = spec.steps.length > 0 ? 0 : null;
  let highlightedId: string | null = null;

  let outSeq = 0;
  let lastInSeq = 0;
  let handshakeSeen = false;
  let initSeq = 0;
  let lastResizeHeight = 0;
  let lastResizeMs = 0;
  let interactWindowStart = 0;
  let interactWindowCount = 0;
  let currentTheme: SandboxTheme = options.theme ?? detectBoardTheme();
  let frameLoadCount = 0;

  const pendingAcks = new Map<
    number,
    {
      resolve: (res: ControlResult) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const stage = document.createElement('div');
  stage.className = 'oc-sandbox-stage';

  const iframe = document.createElement('iframe');
  iframe.className = 'oc-sandbox-frame';
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.setAttribute('referrerpolicy', 'no-referrer');
  iframe.setAttribute('title', spec.title);
  iframe.style.width = '100%';
  iframe.style.height = '260px';
  iframe.style.border = '0';
  iframe.style.display = 'block';
  iframe.srcdoc = buildSandboxSrcdoc(channel, generation);

  stage.appendChild(iframe);
  root.insertBefore(stage, fallbackDesc);
  container.appendChild(root);

  const emitChange = () => {
    if (destroyed) return;
    for (const l of listeners) {
      try {
        l();
      } catch {
        // ignore subscriber errors
      }
    }
    options.onChange?.();
  };

  const rejectPendingAcks = (code: 'stale' | 'closed' | 'not_ready') => {
    for (const [seq, entry] of pendingAcks.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, code });
      pendingAcks.delete(seq);
    }
  };

  let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  let themeObserver: MutationObserver | null = null;

  const retireBridge = (faultCode: string) => {
    if (faulted || destroyed) return;
    faulted = true;
    ready = false;
    if (handshakeTimer !== null) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('message', onMessage);
    }
    themeObserver?.disconnect();
    themeObserver = null;
    rejectPendingAcks('not_ready');
    stage.remove();
    options.onFault?.(faultCode);
  };

  const sendToChild = (payload: ParentToChildPayload): number | null => {
    if (destroyed || faulted || !iframe.contentWindow) return null;
    outSeq += 1;
    const envelope: SandboxEnvelope<ParentToChildPayload> = {
      version: 1,
      channel,
      generation,
      seq: outSeq,
      payload,
    };
    try {
      iframe.contentWindow.postMessage(envelope, '*');
      return outSeq;
    } catch {
      return null;
    }
  };

  const onFrameLoad = () => {
    if (destroyed || faulted) return;
    frameLoadCount += 1;
    if (frameLoadCount > 1) {
      retireBridge('unexpected_navigation');
    }
  };
  iframe.addEventListener('load', onFrameLoad);

  const onMessage = (event: MessageEvent) => {
    if (destroyed || faulted) return;
    if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
    if (event.origin !== 'null') return;

    const env = event.data;
    if (!isRecord(env)) return;
    if (env.version !== 1 || env.channel !== channel || env.generation !== generation) return;
    if (typeof env.seq !== 'number' || !Number.isSafeInteger(env.seq) || env.seq <= lastInSeq) return;

    // Bound envelope size before doing layout or state work
    try {
      if (JSON.stringify(env).length > SANDBOX_MAX_ENVELOPE_BYTES) return;
    } catch {
      return;
    }

    const payload = env.payload;
    if (!isRecord(payload) || typeof payload.type !== 'string') return;
    lastInSeq = env.seq;

    if (payload.type === 'ready') {
      if (handshakeSeen) {
        retireBridge('duplicate_handshake');
        return;
      }
      handshakeSeen = true;
      const sent = sendToChild({ type: 'init', spec, theme: currentTheme });
      if (sent === null) {
        retireBridge('post_failed');
        return;
      }
      initSeq = sent;
      return;
    }

    if (payload.type === 'fault') {
      retireBridge(typeof payload.code === 'string' ? payload.code : 'child_fault');
      return;
    }

    if (payload.type === 'resize') {
      if (typeof payload.height !== 'number' || !Number.isFinite(payload.height)) return;
      const clamped = Math.round(Math.max(SANDBOX_MIN_HEIGHT, Math.min(SANDBOX_MAX_HEIGHT, payload.height)));
      const now = Date.now();
      if (lastResizeHeight > 0 && Math.abs(clamped - lastResizeHeight) < SANDBOX_RESIZE_MIN_DELTA) return;
      if (lastResizeMs > 0 && now - lastResizeMs < SANDBOX_RESIZE_MIN_INTERVAL_MS) return;
      lastResizeHeight = clamped;
      lastResizeMs = now;
      iframe.style.height = `${clamped}px`;
      return;
    }

    if (payload.type === 'interaction') {
      if (!ready) return;
      const now = Date.now();
      if (now - interactWindowStart >= 1000) {
        interactWindowStart = now;
        interactWindowCount = 0;
      }
      interactWindowCount += 1;
      if (interactWindowCount > 20) return;

      const id = payload.id;
      const val = payload.value;
      if (typeof id !== 'string') return;
      const ctrl = controlMap.get(id);
      if (!ctrl || (typeof val !== 'number' && typeof val !== 'boolean')) return;
      if (!isValidControlValue(ctrl, val)) return;
      values[id] = val;
      emitChange();
      return;
    }

    if (payload.type === 'applied') {
      const replyTo = payload.replyTo;
      if (typeof replyTo !== 'number' || !Number.isSafeInteger(replyTo) || replyTo < 0) {
        retireBridge('invalid_ack');
        return;
      }
      if (!isRecord(payload.values)) {
        retireBridge('invalid_ack');
        return;
      }
      // Validate reported control values strictly
      const nextValues: Record<string, number | boolean> = { ...values };
      for (const c of spec.controls) {
        if (c.id in payload.values) {
          const v = payload.values[c.id];
          if ((typeof v === 'number' || typeof v === 'boolean') && isValidControlValue(c, v)) {
            nextValues[c.id] = v;
          } else {
            retireBridge('invalid_ack');
            return;
          }
        }
      }
      const nextStep =
        payload.activeStep === null
          ? null
          : typeof payload.activeStep === 'number' &&
              Number.isInteger(payload.activeStep) &&
              payload.activeStep >= 0 &&
              payload.activeStep < spec.steps.length
            ? payload.activeStep
            : undefined;
      if (nextStep === undefined) {
        retireBridge('invalid_ack');
        return;
      }
      const nextHl =
        payload.highlightedId === null
          ? null
          : typeof payload.highlightedId === 'string' && knownIds.has(payload.highlightedId)
            ? payload.highlightedId
            : undefined;
      if (nextHl === undefined) {
        retireBridge('invalid_ack');
        return;
      }

      values = nextValues;
      activeStep = nextStep;
      highlightedId = nextHl;

      if (!ready && replyTo === initSeq && initSeq > 0) {
        ready = true;
        if (handshakeTimer !== null) {
          clearTimeout(handshakeTimer);
          handshakeTimer = null;
        }
        options.onReady?.();
        emitChange();
        return;
      }

      const pending = pendingAcks.get(replyTo);
      if (pending) {
        clearTimeout(pending.timer);
        pendingAcks.delete(replyTo);
        pending.resolve({ ok: true, blockId: '', revision: 0 });
      }
      emitChange();
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('message', onMessage);
  }

  handshakeTimer = setTimeout(() => {
    if (!ready && !destroyed && !faulted) {
      retireBridge('handshake_timeout');
    }
  }, options.handshakeTimeoutMs ?? SANDBOX_HANDSHAKE_TIMEOUT_MS);

  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    themeObserver = new MutationObserver(() => {
      const next = detectBoardTheme();
      if (next !== currentTheme) {
        currentTheme = next;
        if (ready && !destroyed && !faulted) {
          sendToChild({ type: 'theme', theme: currentTheme });
        }
      }
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    });
  }

  const apply = async (command: SandboxCommand): Promise<ControlResult> => {
    if (destroyed) return { ok: false, code: 'closed' };
    if (faulted || !ready) return { ok: false, code: 'not_ready' };

    if (command.op === 'setState') {
      const ctrl = controlMap.get(command.id);
      if (!ctrl || !isValidControlValue(ctrl, command.value)) {
        return { ok: false, code: 'invalid_args', error: 'Invalid control id or value' };
      }
    } else if (command.op === 'highlight') {
      if (command.id !== null && !knownIds.has(command.id)) {
        return { ok: false, code: 'invalid_args', error: 'Unknown highlight id' };
      }
    } else if (command.op === 'step') {
      if (command.index < 0 || command.index >= spec.steps.length) {
        return { ok: false, code: 'invalid_args', error: 'Step index out of range' };
      }
    } else {
      return { ok: false, code: 'invalid_args' };
    }

    const seq = sendToChild({ type: 'command', command });
    if (seq === null) return { ok: false, code: 'not_ready' };

    return new Promise<ControlResult>((resolve) => {
      const timer = setTimeout(() => {
        if (pendingAcks.has(seq)) {
          pendingAcks.delete(seq);
          resolve({ ok: false, code: 'not_ready', error: 'Sandbox command ACK timeout' });
        }
      }, options.commandTimeoutMs ?? SANDBOX_COMMAND_TIMEOUT_MS);
      pendingAcks.set(seq, { resolve, timer });
    });
  };

  return {
    channel,
    generation,
    isReady: () => ready && !faulted && !destroyed,
    isFaulted: () => faulted,
    setTheme: (theme: SandboxTheme) => {
      currentTheme = theme;
      if (ready && !destroyed && !faulted) {
        sendToChild({ type: 'theme', theme });
      }
    },
    apply,
    getManifest: () => ({
      kind: 'sandbox',
      controls: spec.controls.map((c) => ({ ...c })),
      steps: spec.steps.map((s) => s.caption),
      values: { ...values },
      activeStep,
      highlightedId,
    }),
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      ready = false;
      if (handshakeTimer !== null) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('message', onMessage);
      }
      iframe.removeEventListener('load', onFrameLoad);
      themeObserver?.disconnect();
      themeObserver = null;
      rejectPendingAcks('closed');
      listeners.clear();
      root.remove();
    },
  };
}
