import { captureDomSnapshot, escapeHtml, mountWebGuide, type MountedWebGuide } from '@leclicky/web';

interface VoiceNote {
  id: string;
  title: string;
  summary: string;
  category: string;
  createdAt: string;
}

const VALID_TABS = ['bilans', 'ordonnances', 'rendez-vous', 'notes'] as const;
type TabId = (typeof VALID_TABS)[number];

const NOTES_STORAGE_KEY = 'openclicky_demo_voice_notes_v1';

let activeTab: TabId = 'bilans';

const DEFAULT_NOTES: VoiceNote[] = [
  {
    id: 'n1',
    title: 'Question sur la vitamine D',
    summary: 'Demander au Dr Moreau si je dois reprendre une ampoule en janvier.',
    category: 'Question médecin',
    createdAt: 'Hier · 18h15',
  },
];

function loadNotes(): VoiceNote[] {
  try {
    const raw = window.localStorage.getItem(NOTES_STORAGE_KEY);
    if (!raw) return DEFAULT_NOTES.slice();
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && parsed.length > 0) return parsed as VoiceNote[];
  } catch {
    // ignore storage errors
  }
  return DEFAULT_NOTES.slice();
}

function persistNotes(list: VoiceNote[]): void {
  try {
    window.localStorage.setItem(NOTES_STORAGE_KEY, JSON.stringify(list.slice(0, 30)));
  } catch {
    // ignore storage errors
  }
}

const notes: VoiceNote[] = loadNotes();

function renderNotes(): void {
  const list = document.getElementById('notes-list');
  const badge = document.getElementById('notes-count-desktop');
  if (badge) badge.textContent = String(notes.length);
  if (!list) return;

  list.innerHTML = notes
    .map(
      (n) => `
        <article class="note-item" data-guide-id="note-${escapeHtml(n.id)}">
          <div class="note-meta">${escapeHtml(n.category)} · ${escapeHtml(n.createdAt)}</div>
          <h2 class="note-title">${escapeHtml(n.title)}</h2>
          <p class="note-body">${escapeHtml(n.summary)}</p>
        </article>
      `,
    )
    .join('');
}

function normalizeTab(raw: string): TabId | null {
  const s = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
  if (s.includes('bilan')) return 'bilans';
  if (s.includes('ordonnance') || s.includes('medicament') || s.includes('traitement')) return 'ordonnances';
  if (s.includes('rdv') || s.includes('rendez')) return 'rendez-vous';
  if (s.includes('note') || s.includes('vocal')) return 'notes';
  return null;
}

function switchTab(next: TabId, notifyGuide = true): void {
  activeTab = next;
  for (const id of VALID_TABS) {
    const panel = document.getElementById(`panel-${id}`);
    if (panel) panel.hidden = id !== next;
  }
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset['tab'] === next));
  });
  window.scrollTo({ top: 0, behavior: 'smooth' });
  if (notifyGuide) {
    mounted.notifyRouteChange(`/${next}`);
  }
}

renderNotes();

const mounted: MountedWebGuide = mountWebGuide({
  sessionEndpoint: '/api/realtime/session',
  mode: 'toggle',
  voice: 'marin',
  noiseReduction: 'near_field',
  getRoute: () => `/${activeTab}`,
  onNavigate: (tab) => {
    const target = normalizeTab(tab);
    if (!target) return false;
    switchTab(target, false);
    return true;
  },
  onSaveVoiceNote: (note) => {
    notes.unshift({
      id: `n${Date.now()}`,
      title: note.title,
      summary: note.summary,
      category: note.category ?? 'Note vocale',
      createdAt: 'À l’instant',
    });
    persistNotes(notes);
    renderNotes();
    switchTab('notes', false);
    return true;
  },
});

// Expose handle for Playwright verification & live debugging
(window as unknown as { __HEYCLICKY__: MountedWebGuide }).__HEYCLICKY__ = mounted;

// Wire desktop + mobile nav buttons and in-page goto buttons
document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = normalizeTab(btn.dataset['tab'] ?? '');
    if (tab) switchTab(tab, true);
  });
});

document.querySelectorAll<HTMLButtonElement>('[data-goto]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = normalizeTab(btn.dataset['goto'] ?? '');
    if (tab) switchTab(tab, true);
  });
});

// Interactive confirmations on demo action buttons
document.querySelector('[data-guide-id="btn-renew-pharmacy"]')?.addEventListener('click', (e) => {
  const btn = e.currentTarget as HTMLButtonElement;
  btn.textContent = 'Demande envoyée ✓';
  btn.disabled = true;
});
document.querySelector('[data-guide-id="btn-confirm-rdv"]')?.addEventListener('click', (e) => {
  const btn = e.currentTarget as HTMLButtonElement;
  btn.textContent = 'Présence confirmée ✓';
  btn.disabled = true;
});

// Update viewport / protocol chip
function syncHeaderBadges(): void {
  const isMobile = window.innerWidth < 768;
  const vb = document.getElementById('viewport-badge');
  if (vb) vb.textContent = isMobile ? `iPhone (${window.innerWidth}px)` : `PC (${window.innerWidth}px)`;

  const chip = document.getElementById('proto-chip');
  if (chip) {
    const proto = window.location.protocol === 'https:' ? 'HTTPS OK (Micro iPhone)' : 'HTTP local (PC)';
    chip.textContent = `${isMobile ? 'Mobile' : 'Desktop'} · ${proto}`;
  }
}
syncHeaderBadges();
window.addEventListener('resize', syncHeaderBadges);

// 1-click Offline Viability Simulation: showcases DOM-native multi-item numbered spotlights + Page blanche!
document.getElementById('btn-run-demo')?.addEventListener('click', async () => {
  mounted.overlay.clear();
  mounted.whiteboard.clear();

  if (activeTab === 'ordonnances') {
    await mounted.overlay.focusMany([
      { target: 'med-atorvastatine', number: 1, label: 'Le soir · 20h', color: 'ember', style: 'card' },
      { target: 'med-amlodipine', number: 2, label: 'Le matin · 8h', color: 'teal', style: 'card' },
      { target: 'med-vitd', number: 3, label: '1x / mois', color: 'blue', style: 'card' },
    ]);
    mounted.whiteboard.drawSchedule({
      title: 'Votre routine quotidienne',
      subtitle: 'Tirée directement de votre onglet Ordonnances',
      slots: [
        { time: 'Matin 8h', label: 'Amlodipine', dose: '5 mg', note: 'Avec un verre d’eau au petit-déjeuner', accent: 'teal' },
        { time: 'Soir 20h', label: 'Atorvastatine', dose: '10 mg', note: 'Plus efficace le soir quand le foie fabrique le cholestérol', accent: 'ember' },
        { time: '1x / mois', label: 'Vitamine D3', dose: '100 000 UI', note: '1er dimanche du mois en hiver', accent: 'slate' },
      ],
    });
    return;
  }

  switchTab('bilans', false);
  await mounted.overlay.focusMany([
    { target: 'ldl-value', number: 1, label: 'LDL élevé', color: 'ember', style: 'circle' },
    { target: 'vitd-value', number: 2, label: 'Vitamine D basse', color: 'amber', style: 'box' },
    { target: 'btn-go-ordonnances', number: 3, label: 'Voir le traitement', color: 'teal', style: 'card' },
  ]);

  await new Promise((r) => setTimeout(r, 380));
  mounted.whiteboard.drawGauge({
    title: 'Cholestérol LDL — Où vous situez-vous ?',
    value: 1.68,
    unit: 'g/L',
    min: 0.5,
    max: 2.2,
    targetMax: 1.15,
    caption:
      'Votre LDL est au-dessus de l’objectif de 1,15 g/L. Votre traitement du soir aide votre foie à le faire redescendre progressivement.',
  });

  mounted.whiteboard.drawDiagram({
    title: 'Comment agit l’Atorvastatine',
    subtitle: 'Schéma vectoriel animé (sécurisé)',
    svg: `<svg viewBox="0 0 360 155" xmlns="http://www.w3.org/2000/svg">
      <rect x="14" y="24" width="104" height="62" rx="14" fill="#FFF1E6" stroke="#E8590C" stroke-width="2.5"/>
      <text x="66" y="51" text-anchor="middle" font-size="13" font-weight="700" fill="#1C1917">Foie (nuit)</text>
      <text x="66" y="70" text-anchor="middle" font-size="11.5" fill="#C2410C">Fabrique LDL</text>
      <path d="M124 55 Q176 28 228 55" fill="none" stroke="#E8590C" stroke-width="3" stroke-linecap="round"/>
      <path d="M220 48 L230 55 L219 61" fill="none" stroke="#E8590C" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
      <rect x="236" y="24" width="110" height="62" rx="14" fill="#CCFBF1" stroke="#0F766E" stroke-width="2.5"/>
      <text x="291" y="51" text-anchor="middle" font-size="13" font-weight="700" fill="#1C1917">Artères</text>
      <text x="291" y="70" text-anchor="middle" font-size="11.5" fill="#0F766E">Moins de dépôt</text>
      <line x1="20" y1="118" x2="340" y2="118" stroke="#E6E1D7" stroke-width="1.5" stroke-dasharray="4 4"/>
      <text x="180" y="140" text-anchor="middle" font-size="12.5" font-weight="600" fill="#57534E">1 comprimé le soir → contrôle sanguin dans 3 mois</text>
    </svg>`,
    caption: 'Ce schéma s’adapte automatiquement à la taille de l’écran (tiroir sur PC, feuille glissante sur iPhone).',
  });
});

// Clear all marks + whiteboard
document.getElementById('btn-clear-all')?.addEventListener('click', () => {
  mounted.overlay.clear();
  mounted.whiteboard.clear();
  mounted.whiteboard.close();
});

// DOM / HTML Inspector modal
const modal = document.getElementById('inspector-modal');
const pre = document.getElementById('inspector-pre');
document.getElementById('btn-inspect-dom')?.addEventListener('click', () => {
  const snap = captureDomSnapshot({ route: `/${activeTab}` });
  if (pre) {
    pre.textContent = JSON.stringify(
      {
        route: snap.route,
        viewport: snap.viewport,
        elementCount: snap.elements.length,
        sampleElements: snap.elements.slice(0, 18),
        cleanHtmlLength: snap.cleanHtml.length,
        cleanHtml: snap.cleanHtml,
      },
      null,
      2,
    );
  }
  modal?.classList.add('is-open');
});
document.getElementById('btn-close-inspector')?.addEventListener('click', () => {
  modal?.classList.remove('is-open');
});
modal?.addEventListener('click', (e) => {
  if (e.target === modal) modal.classList.remove('is-open');
});
