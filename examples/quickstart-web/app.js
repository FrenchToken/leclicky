// Minimal client integration for @leclicky/web.
// Shows mountWebGuide(), data-guide-id targeting, data-guide-private redaction,
// and zero-latency updatePageContext() memory updates.

import {
  VideoAR,
  WakeWordListener,
  buildGenericGuideInstructions,
  captureDomSnapshot,
  mountWebGuide,
  normalizeVideoPoint,
} from '@leclicky/web';

const VALID_TABS = ['overview', 'deployments', 'settings'];
let activeTab = 'overview';

// Structured app memory injected silently into the active voice session
// so the assistant answers immediately without waiting for a tool call.
const PAGE_CONTEXT_BY_TAB = {
  overview: [
    'Active tab: Overview.',
    'API Uptime: 99.98%, P95 Latency: 142 ms, Error Rate: 0.42%.',
    'Alert: queue-worker v2.13.4 in eu-west is Degraded due to a high retry queue.',
  ].join('\n'),
  deployments: [
    'Active tab: Deployments.',
    'Latest release rel-2026-12-09 (Alex) is on 25% canary traffic and ready to promote.',
    'Previous release rel-2026-12-07 (Sam) is serving 100% baseline traffic.',
  ].join('\n'),
  settings: [
    'Active tab: Settings.',
    'Webhook secret input is marked data-guide-private and excluded from DOM snapshots.',
  ].join('\n'),
};

function switchTab(nextTab, notifyGuide = true) {
  if (!VALID_TABS.includes(nextTab)) return false;
  activeTab = nextTab;
  for (const tab of VALID_TABS) {
    const panel = document.getElementById(`panel-${tab}`);
    if (panel) panel.hidden = tab !== nextTab;
  }
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.getAttribute('data-tab') === nextTab));
  });
  if (notifyGuide) {
    guide.notifyRouteChange(`/${nextTab}`);
    guide.updatePageContext(PAGE_CONTEXT_BY_TAB[nextTab], nextTab);
    if (demoDrawBtn) demoDrawBtn.textContent = 'Demo: Draw While Speaking';
    if (syncBanner) syncBanner.hidden = true;
  }
  return true;
}

const wakeWordBtn = document.getElementById('btn-wake-word');
const wakeWordLabel = document.getElementById('wake-word-label');
const demoDrawBtn = document.getElementById('btn-demo-draw-speak');
const syncBanner = document.getElementById('sync-banner');
const syncCaption = document.getElementById('sync-caption');
const syncMeta = document.getElementById('sync-meta');
let openaiReady = false;

function updateWakeWordUi(state) {
  const active = state === 'listening' || state === 'paused';
  wakeWordBtn?.setAttribute('aria-pressed', String(active));
  if (!wakeWordLabel) return;
  if (state === 'listening') wakeWordLabel.textContent = 'Wake Word: Listening…';
  else if (state === 'paused') wakeWordLabel.textContent = 'Wake Word: Paused (Voice Live)';
  else if (state === 'unsupported') wakeWordLabel.textContent = 'Wake Word: Browser Unsupported';
  else if (state === 'error') wakeWordLabel.textContent = 'Wake Word: Mic Permission Needed';
  else wakeWordLabel.textContent = 'Optional Wake Word';
}

const guide = mountWebGuide({
  sessionEndpoint: '/api/realtime/session',
  mode: 'toggle',
  voice: 'marin',
  silentToolFirst: true,
  wakeWord: {
    lang: 'en-US',
    autoStart: false,
    onStateChange: (state) => {
      updateWakeWordUi(state);
    },
    handleWake: (trigger) => {
      if (syncBanner) syncBanner.hidden = false;
      if (syncCaption) {
        syncCaption.textContent = trigger.command
          ? `Heard "${trigger.phrase}" -> "${trigger.command}"`
          : `Heard "${trigger.phrase}" — waking up!`;
      }
      if (syncMeta) syncMeta.textContent = 'WakeWordListener · 0 OpenAI/LeClicky API calls while idle';
      if (!openaiReady) {
        void runDrawWhileSpeakingDemo();
        return true;
      }
      // Return false so mountWebGuide handles pausing WakeWordListener, starting Realtime voice,
      // and automatically resuming WakeWordListener once the Realtime session disconnects.
      return false;
    },
  },
  instructionsBuilder: (snapshot, extra) =>
    buildGenericGuideInstructions(
      snapshot,
      [
        'You are LeClicky inside the Acme Release Console. Reply in English, 1-2 short sentences. Zero filler before tool calls.',
        PAGE_CONTEXT_BY_TAB[activeTab],
        extra || '',
      ]
        .filter(Boolean)
        .join('\n'),
    ),
  getRoute: () => `/${activeTab}`,
  onNavigate: (tab) => {
    const clean = tab.replace(/^\//, '').toLowerCase();
    return switchTab(clean, false);
  },
  onStateChange: (state) => {
    if (state === 'listening' || state === 'idle') {
      guide.updatePageContext(PAGE_CONTEXT_BY_TAB[activeTab], activeTab);
    }
  },
});

window.__LECLICKY__ = guide;

// ---------------------------------------------------------------------------
// 1-click Synchronized Draw-While-Speaking Demo (single guide.choreographer)
// Traces animated circles, a curved cross-card arrow, and underline in live lockstep with voice.
// Using guide.choreographer guarantees route changes, clear_marks, and HUD Clear remove every mark.
// ---------------------------------------------------------------------------
const DRAW_WHILE_SPEAKING_BEATS = [
  {
    say: 'Look at the error rate — it spiked to 0.42 percent.',
    cueWord: 'error rate',
    draw: { kind: 'circle', target: 'metric-errors', label: '0.42% spike', color: 'ember' },
  },
  {
    say: 'That spike traces straight down to the degraded queue-worker service.',
    cueWord: 'traces',
    draw: { kind: 'arrow', from: 'metric-errors', to: 'svc-worker', label: 'Root cause', color: 'ember' },
  },
  {
    say: 'Queue-worker in eu-west is currently stalled on a high retry queue.',
    cueWord: 'retry queue',
    draw: { kind: 'underline', target: 'svc-worker', color: 'amber' },
  },
  {
    say: 'Open Deployments next to inspect or roll back the 25 percent canary.',
    cueWord: 'Deployments',
    draw: { kind: 'circle', target: 'tab-deployments', label: 'Inspect canary', color: 'teal' },
  },
];

async function runDrawWhileSpeakingDemo() {
  if (guide.choreographer.isPlaying()) {
    guide.choreographer.stop();
    if (demoDrawBtn) demoDrawBtn.textContent = 'Demo: Draw While Speaking';
    if (syncMeta) syncMeta.textContent = 'Stopped (tap-to-interrupt) — ink marks kept visible';
    return;
  }
  switchTab('overview', false);
  guide.choreographer.clear();
  guide.overlay.clear();
  if (syncBanner) syncBanner.hidden = false;
  if (syncCaption) syncCaption.textContent = 'Drawing live in lockstep with voice (zero filler)…';
  if (syncMeta) syncMeta.textContent = 'VoiceDrawChoreographer · 4 beats';
  if (demoDrawBtn) demoDrawBtn.textContent = 'Stop Demo';
  const res = await guide.choreographer.play(DRAW_WHILE_SPEAKING_BEATS, {
    clearFirst: true,
    preferSpeechSynthesis: true,
    lang: 'en-US',
  });
  if (demoDrawBtn) demoDrawBtn.textContent = 'Demo: Draw While Speaking';
  if (syncMeta) {
    syncMeta.textContent = res.aborted
      ? `Stopped on beat ${res.beatsCompleted}/${res.totalBeats}`
      : `Completed ${res.beatsCompleted}/${res.totalBeats} beats · Zero filler`;
  }
}

demoDrawBtn?.addEventListener('click', () => {
  void runDrawWhileSpeakingDemo();
});

// ---------------------------------------------------------------------------
// Optional Hands-Free Wake-Word Toggle Pill (single mounted guide lifecycle)
// Driven via guide.setWakeWordEnabled() so HUD menu + toolbar pill stay in sync,
// pause during Realtime voice, and resume cleanly on disconnect.
// ---------------------------------------------------------------------------
if (!WakeWordListener.isSupported() && wakeWordLabel) {
  wakeWordLabel.textContent = 'Optional Wake Word (Chrome/Edge/Safari)';
}

wakeWordBtn?.addEventListener('click', () => {
  const nextEnabled = !Boolean(guide.wakeWord?.isEnabled());
  const started = guide.setWakeWordEnabled(nextEnabled);
  if (nextEnabled && !started && !WakeWordListener.isSupported()) {
    updateWakeWordUi('unsupported');
  }
});

// Tab navigation
document.querySelectorAll('[data-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.getAttribute('data-tab');
    if (tab) switchTab(tab, true);
  });
});

// Demo action confirmation
document.querySelector('[data-guide-id="btn-promote-canary"]')?.addEventListener('click', (e) => {
  const btn = e.currentTarget;
  if (btn instanceof HTMLButtonElement) {
    btn.textContent = 'Promoted to 100%';
    btn.disabled = true;
  }
});

// 1-click offline preview: draws hand-drawn SVG marks on data-guide-id targets + Whiteboard
document.getElementById('btn-preview-overlay')?.addEventListener('click', async () => {
  switchTab('overview', false);
  guide.overlay.clear();
  guide.whiteboard.clear();
  await guide.overlay.focusMany([
    { target: 'metric-errors', number: 1, label: 'Error rate spike', color: 'ember', style: 'circle' },
    { target: 'svc-worker', number: 2, label: 'Degraded worker', color: 'amber', style: 'box' },
    { target: 'tab-deployments', number: 3, label: 'Check canary', color: 'teal', style: 'card' },
  ]);
});

document.getElementById('btn-clear-overlay')?.addEventListener('click', () => {
  guide.choreographer.clear();
  guide.overlay.clear();
  guide.whiteboard.clear();
  guide.whiteboard.close();
  if (syncBanner) syncBanner.hidden = true;
  if (demoDrawBtn) demoDrawBtn.textContent = 'Demo: Draw While Speaking';
});

const outputPre = document.getElementById('agent-output');

// Inspect what LeClicky sees (and verify data-guide-private is stripped)
document.getElementById('btn-inspect-dom')?.addEventListener('click', () => {
  const snap = captureDomSnapshot({ route: `/${activeTab}` });
  if (outputPre) {
    outputPre.textContent = JSON.stringify(
      {
        route: snap.route,
        elementCount: snap.elements.length,
        targets: snap.elements.slice(0, 10).map((e) => ({ id: e.id, tag: e.tag, text: e.text })),
        containsSecretToken: snap.cleanHtml.includes('whsec_example_redacted_token'),
      },
      null,
      2,
    );
  }
});

// Show live provider readiness from @leclicky/server
async function loadProviderStatus() {
  const badge = document.getElementById('provider-summary');
  try {
    const res = await fetch('/api/leclicky/models');
    const data = await res.json();
    const readyAgents = [
      data.antigravity?.ready && 'agy',
      data.claudeCode?.ready && 'claude',
      data.codex?.ready && 'codex',
      data.openai?.ready && 'openai',
      data.local?.ready && 'local',
    ].filter(Boolean);
    openaiReady = Boolean(data.openai?.ready);
    if (badge) {
      badge.textContent = `voice: ${openaiReady ? 'ready' : 'needs OPENAI_API_KEY'} · agents: ${readyAgents.join(', ') || 'none'}`;
    }
  } catch {
    if (badge) badge.textContent = 'provider status unavailable';
  }
}
void loadProviderStatus();

// Run a background agent via POST /api/leclicky/run
document.getElementById('agent-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const providerEl = document.getElementById('agent-provider');
  const promptEl = document.getElementById('agent-prompt');
  const provider = providerEl instanceof HTMLSelectElement ? providerEl.value : 'auto';
  const prompt = promptEl instanceof HTMLInputElement ? promptEl.value.trim() : '';
  if (!prompt || !outputPre) return;

  outputPre.textContent = `Running provider="${provider}"…`;
  try {
    const res = await fetch('/api/leclicky/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider,
        prompt,
        system: PAGE_CONTEXT_BY_TAB[activeTab],
      }),
    });
    const data = await res.json();
    outputPre.textContent = JSON.stringify(data, null, 2);
  } catch (err) {
    outputPre.textContent = `Request failed: ${err instanceof Error ? err.message : String(err)}`;
  }
});

// ---------------------------------------------------------------------------
// 1-click Camera AR Preview (VideoAR + 30 fps MultiObjectTracker)
// Works offline via an animated synthetic outdoor scene OR live webcam.
// ---------------------------------------------------------------------------
const arToggleBtn = document.getElementById('btn-toggle-camera-ar');
const arSection = document.getElementById('camera-ar-section');
const arStage = document.getElementById('ar-stage');
const arVideo = document.getElementById('ar-video');
const arOverlay = document.getElementById('ar-overlay');
const arStatus = document.getElementById('ar-status');
const arSyntheticBtn = document.getElementById('btn-ar-synthetic');
const arWebcamBtn = document.getElementById('btn-ar-webcam');
const arRecircleBtn = document.getElementById('btn-ar-recircle');
const arPauseBtn = document.getElementById('btn-ar-pause');
const arStopBtn = document.getElementById('btn-ar-stop');

let videoAr = null;
let arStream = null;
let arMode = null; // 'synthetic' | 'webcam' | null
let syntheticCanvas = null;
let syntheticRaf = 0;
let syntheticPhase = 0;
let syntheticPaused = false;
let syntheticLastTick = 0;
let arTelemetryTimer = 0;

function setArStatus(text) {
  if (arStatus) arStatus.textContent = text;
}

function setArSourceButtons(mode) {
  arSyntheticBtn?.classList.toggle('primary', mode === 'synthetic');
  arWebcamBtn?.classList.toggle('primary', mode === 'webcam');
  if (arPauseBtn instanceof HTMLButtonElement) {
    arPauseBtn.hidden = mode !== 'synthetic';
    arPauseBtn.textContent = syntheticPaused ? 'Resume Motion' : 'Pause Motion';
  }
}

// Compute current normalized ROIs of the two moving physical objects in the synthetic outdoor scene.
function getSyntheticTargets(phase) {
  const valveCx = 0.36 + Math.sin(phase * 0.9) * 0.14;
  const valveCy = 0.48 + Math.sin(phase * 1.8) * 0.08;
  const valveScale = 1 + Math.sin(phase * 0.7) * 0.06;
  const valveW = 0.17 * valveScale;
  const valveH = 0.29 * valveScale;

  const latchCx = 0.72 + Math.cos(phase * 0.75) * 0.10;
  const latchCy = 0.56 + Math.sin(phase * 1.15) * 0.09;
  const latchW = 0.15;
  const latchH = 0.24;

  return [
    {
      label: 'Pressure valve',
      step: 1,
      accent: 'primary',
      roi: { x: valveCx - valveW / 2, y: valveCy - valveH / 2, width: valveW, height: valveH },
    },
    {
      label: 'Safety latch',
      step: 2,
      accent: 'take',
      roi: { x: latchCx - latchW / 2, y: latchCy - latchH / 2, width: latchW, height: latchH },
    },
  ];
}

function drawSyntheticOutdoorFrame(ctx, w, h, phase) {
  // Subtle camera handheld pan offset
  const panX = Math.sin(phase * 0.45) * 10;
  const panY = Math.cos(phase * 0.6) * 5;

  // Outdoor daylight sky gradient
  const sky = ctx.createLinearGradient(0, 0, 0, h * 0.56);
  sky.addColorStop(0, '#a8c6df');
  sky.addColorStop(1, '#e6eef4');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h * 0.58);

  // Soft distant roofline / hillside silhouette
  ctx.fillStyle = '#7e8f9e';
  ctx.beginPath();
  ctx.moveTo(0, h * 0.56);
  ctx.lineTo(w * 0.18 + panX * 0.3, h * 0.44 + panY * 0.2);
  ctx.lineTo(w * 0.36 + panX * 0.3, h * 0.48 + panY * 0.2);
  ctx.lineTo(w * 0.58 + panX * 0.3, h * 0.39 + panY * 0.2);
  ctx.lineTo(w * 0.82 + panX * 0.3, h * 0.46 + panY * 0.2);
  ctx.lineTo(w, h * 0.42 + panY * 0.2);
  ctx.lineTo(w, h * 0.58);
  ctx.closePath();
  ctx.fill();

  // Outdoor concrete wall & patio surface
  const ground = ctx.createLinearGradient(0, h * 0.56, 0, h);
  ground.addColorStop(0, '#c7c3ba');
  ground.addColorStop(1, '#9c968c');
  ctx.fillStyle = ground;
  ctx.fillRect(0, h * 0.56, w, h * 0.44);

  // Perspective paving joints for natural visual reference
  ctx.strokeStyle = 'rgba(70, 66, 60, 0.22)';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 6; i++) {
    const xTop = (w / 6) * i + panX * 0.5;
    const xBot = (w / 6) * (i - 0.5) * 1.18 + panX;
    ctx.beginPath();
    ctx.moveTo(xTop, h * 0.56);
    ctx.lineTo(xBot, h);
    ctx.stroke();
  }

  // Outdoor metal utility panel backdrop
  ctx.fillStyle = '#39414a';
  ctx.fillRect(w * 0.1 + panX * 0.4, h * 0.22 + panY * 0.4, w * 0.8, h * 0.62);
  ctx.strokeStyle = '#5a6572';
  ctx.lineWidth = 2;
  ctx.strokeRect(w * 0.1 + panX * 0.4, h * 0.22 + panY * 0.4, w * 0.8, h * 0.62);

  // Subtle horizontal brushed-metal seams
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.lineWidth = 1;
  for (let y = h * 0.3; y < h * 0.8; y += 26) {
    ctx.beginPath();
    ctx.moveTo(w * 0.12 + panX * 0.4, y + panY * 0.4);
    ctx.lineTo(w * 0.88 + panX * 0.4, y + panY * 0.4);
    ctx.stroke();
  }

  const [valve, latch] = getSyntheticTargets(phase);

  // Target 1: High-contrast metallic Pressure Valve Gauge (strong YUV texture for ZNCC tracking)
  const vx = (valve.roi.x + valve.roi.width / 2) * w;
  const vy = (valve.roi.y + valve.roi.height / 2) * h;
  const vr = Math.min(valve.roi.width * w, valve.roi.height * h) * 0.46;

  // Brass pipe behind valve
  ctx.fillStyle = '#8b7355';
  ctx.fillRect(vx - 10, vy + vr * 0.6, 20, h * 0.26);
  ctx.fillStyle = '#b49772';
  ctx.fillRect(vx - 5, vy + vr * 0.6, 6, h * 0.26);

  // Outer silver bezel
  ctx.beginPath();
  ctx.arc(vx, vy, vr, 0, Math.PI * 2);
  ctx.fillStyle = '#d4d8dd';
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#1f2429';
  ctx.stroke();

  // Dark high-contrast dial face
  ctx.beginPath();
  ctx.arc(vx, vy, vr * 0.8, 0, Math.PI * 2);
  ctx.fillStyle = '#14181d';
  ctx.fill();

  // Crisp tick marks around dial
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2 - Math.PI / 2;
    ctx.strokeStyle = i >= 8 ? '#f97316' : '#f4f4f5';
    ctx.lineWidth = i % 3 === 0 ? 3 : 1.5;
    ctx.beginPath();
    ctx.moveTo(vx + Math.cos(a) * vr * 0.56, vy + Math.sin(a) * vr * 0.56);
    ctx.lineTo(vx + Math.cos(a) * vr * 0.74, vy + Math.sin(a) * vr * 0.74);
    ctx.stroke();
  }

  // Red pressure needle + center hub
  const needleAngle = -Math.PI * 0.7 + Math.sin(phase * 1.4) * 0.25;
  ctx.strokeStyle = '#ef4444';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(vx, vy);
  ctx.lineTo(vx + Math.cos(needleAngle) * vr * 0.65, vy + Math.sin(needleAngle) * vr * 0.65);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(vx, vy, vr * 0.16, 0, Math.PI * 2);
  ctx.fillStyle = '#e5e7eb';
  ctx.fill();

  // Target 2: High-contrast Safety Latch module
  const lx = latch.roi.x * w;
  const ly = latch.roi.y * h;
  const lw = latch.roi.width * w;
  const lh = latch.roi.height * h;

  ctx.fillStyle = '#1e2329';
  ctx.fillRect(lx, ly, lw, lh);
  ctx.strokeStyle = '#f59e0b';
  ctx.lineWidth = 3;
  ctx.strokeRect(lx + 3, ly + 3, lw - 6, lh - 6);

  // Diagonal hazard stripe + handle bar for unmistakable visual features
  ctx.fillStyle = '#f59e0b';
  ctx.fillRect(lx + 10, ly + 10, lw - 20, lh * 0.28);
  ctx.fillStyle = '#111827';
  ctx.fillRect(lx + 18, ly + 15, lw * 0.25, lh * 0.18);
  ctx.fillRect(lx + lw * 0.56, ly + 15, lw * 0.25, lh * 0.18);

  ctx.fillStyle = '#e5e7eb';
  ctx.fillRect(lx + lw * 0.2, ly + lh * 0.54, lw * 0.6, lh * 0.26);
  ctx.fillStyle = '#10b981';
  ctx.beginPath();
  ctx.arc(lx + lw * 0.5, ly + lh * 0.67, Math.min(lw, lh) * 0.1, 0, Math.PI * 2);
  ctx.fill();
}

function stopCameraAr(hideSection = false) {
  if (syntheticRaf) {
    cancelAnimationFrame(syntheticRaf);
    syntheticRaf = 0;
  }
  if (arTelemetryTimer) {
    clearInterval(arTelemetryTimer);
    arTelemetryTimer = 0;
  }
  if (videoAr) {
    videoAr.destroy();
    videoAr = null;
  }
  if (arStream) {
    for (const track of arStream.getTracks()) track.stop();
    arStream = null;
  }
  if (arVideo instanceof HTMLVideoElement) {
    arVideo.pause();
    arVideo.srcObject = null;
  }
  arMode = null;
  if (hideSection && arSection) {
    arSection.hidden = true;
    arToggleBtn?.setAttribute('aria-expanded', 'false');
    setArStatus('Camera AR idle — click "Preview Camera AR (30 fps)" to start.');
  }
}

function ensureVideoArInstance() {
  if (!(arVideo instanceof HTMLVideoElement) || !(arOverlay instanceof HTMLCanvasElement)) return null;
  if (videoAr) videoAr.destroy();
  videoAr = new VideoAR(arVideo, arOverlay, {
    tracking: true,
    trackingIntervalMs: 33,
    onTrackLost: (_idx, mark) => {
      setArStatus(`mode: ${arMode} · track lost on "${mark.label || 'target'}" — click viewfinder or "Re-circle Targets" to relock.`);
    },
  });
  if (arTelemetryTimer) clearInterval(arTelemetryTimer);
  arTelemetryTimer = window.setInterval(() => {
    if (!videoAr || !arMode) return;
    const states = videoAr.getTrackedStates();
    if (!states.length) {
      setArStatus(`mode: ${arMode} · no active circles — click anywhere on the viewfinder to lock a target.`);
      return;
    }
    const summary = states
      .map((st, i) =>
        st.lost
          ? `#${i + 1}: LOST`
          : `#${i + 1}: LOCKED (conf ${st.confidence.toFixed(2)} · roi ${st.roi.x.toFixed(2)},${st.roi.y.toFixed(2)})`,
      )
      .join(' · ');
    setArStatus(`mode: ${arMode} · 30 fps MultiObjectTracker · ${summary}`);
  }, 150);
  return videoAr;
}

function applyInitialArCircles() {
  if (!videoAr || !(arVideo instanceof HTMLVideoElement)) return;
  const frame = videoAr.captureScene(arVideo);
  if (!frame) return;
  if (arMode === 'synthetic') {
    const targets = getSyntheticTargets(syntheticPhase);
    videoAr.setMarks(
      targets.map((t) => ({
        kind: 'circle',
        roi: t.roi,
        label: t.label,
        step: t.step,
        accent: t.accent,
      })),
      frame,
    );
  } else {
    videoAr.setMarks(
      [
        {
          kind: 'circle',
          roi: { x: 0.38, y: 0.34, width: 0.24, height: 0.32 },
          label: 'Tracked object',
          step: 1,
          accent: 'primary',
        },
      ],
      frame,
    );
  }
}

async function waitForVideoReady(video) {
  if (video.readyState >= 2 && video.videoWidth > 0) return;
  await new Promise((resolve) => {
    const onReady = () => {
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('playing', onReady);
      resolve();
    };
    video.addEventListener('loadeddata', onReady);
    video.addEventListener('playing', onReady);
  });
}

async function startSyntheticCameraAr() {
  if (!(arVideo instanceof HTMLVideoElement) || !(arOverlay instanceof HTMLCanvasElement)) return;
  stopCameraAr(false);
  arMode = 'synthetic';
  syntheticPaused = false;
  setArSourceButtons('synthetic');
  setArStatus('Starting synthetic outdoor scene (640x360 @ 30 fps)…');

  if (!syntheticCanvas) {
    syntheticCanvas = document.createElement('canvas');
    syntheticCanvas.width = 640;
    syntheticCanvas.height = 360;
  }
  const sCtx = syntheticCanvas.getContext('2d');
  if (!sCtx || typeof syntheticCanvas.captureStream !== 'function') {
    setArStatus('Canvas captureStream() is not supported in this browser; try "Use Real Webcam".');
    return;
  }

  syntheticLastTick = performance.now();
  drawSyntheticOutdoorFrame(sCtx, syntheticCanvas.width, syntheticCanvas.height, syntheticPhase);

  const tick = (now) => {
    if (arMode !== 'synthetic') return;
    const dt = Math.min(0.05, Math.max(0, (now - syntheticLastTick) / 1000));
    syntheticLastTick = now;
    if (!syntheticPaused) syntheticPhase += dt;
    drawSyntheticOutdoorFrame(sCtx, syntheticCanvas.width, syntheticCanvas.height, syntheticPhase);
    syntheticRaf = requestAnimationFrame(tick);
  };
  syntheticRaf = requestAnimationFrame(tick);

  arStream = syntheticCanvas.captureStream(30);
  arVideo.srcObject = arStream;
  await arVideo.play().catch(() => {});
  await waitForVideoReady(arVideo);
  if (arMode !== 'synthetic') return;
  ensureVideoArInstance();
  applyInitialArCircles();
}

async function startWebcamCameraAr() {
  if (!(arVideo instanceof HTMLVideoElement) || !(arOverlay instanceof HTMLCanvasElement)) return;
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    setArStatus('Webcam API unavailable in this browser — running synthetic outdoor fallback.');
    await startSyntheticCameraAr();
    return;
  }
  stopCameraAr(false);
  arMode = 'webcam';
  setArSourceButtons('webcam');
  setArStatus('Requesting camera access (getUserMedia)…');
  try {
    arStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    if (arMode !== 'webcam') {
      for (const track of arStream.getTracks()) track.stop();
      arStream = null;
      return;
    }
    arVideo.srcObject = arStream;
    await arVideo.play();
    await waitForVideoReady(arVideo);
    ensureVideoArInstance();
    applyInitialArCircles();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    setArStatus(`Webcam unavailable (${reason}) — falling back to synthetic outdoor scene.`);
    await startSyntheticCameraAr();
  }
}

arToggleBtn?.addEventListener('click', () => {
  if (!arSection) return;
  const opening = arSection.hidden;
  arSection.hidden = !opening;
  arToggleBtn.setAttribute('aria-expanded', String(opening));
  if (opening) {
    void startSyntheticCameraAr();
  } else {
    stopCameraAr(true);
  }
});

arSyntheticBtn?.addEventListener('click', () => {
  void startSyntheticCameraAr();
});

arWebcamBtn?.addEventListener('click', () => {
  void startWebcamCameraAr();
});

arRecircleBtn?.addEventListener('click', () => {
  applyInitialArCircles();
});

arPauseBtn?.addEventListener('click', () => {
  if (arMode !== 'synthetic') return;
  syntheticPaused = !syntheticPaused;
  setArSourceButtons('synthetic');
});

arStopBtn?.addEventListener('click', () => {
  stopCameraAr(true);
});

// Click anywhere on the viewfinder to lock a fresh tracked AR circle onto that point
arStage?.addEventListener('click', (e) => {
  if (!videoAr || !(arVideo instanceof HTMLVideoElement)) return;
  const content = videoAr.contentRect();
  if (!content.width || !content.height) return;
  const pt = normalizeVideoPoint({ x: e.clientX, y: e.clientY }, content);
  const w = 0.2;
  const h = 0.26;
  const x = Math.min(1 - w, Math.max(0, pt.x - w / 2));
  const y = Math.min(1 - h, Math.max(0, pt.y - h / 2));
  const frame = videoAr.captureScene(arVideo);
  if (!frame) return;
  videoAr.setMarks(
    [
      {
        kind: 'circle',
        roi: { x, y, width: w, height: h },
        label: 'Locked target',
        step: 1,
        accent: 'primary',
      },
    ],
    frame,
  );
});
