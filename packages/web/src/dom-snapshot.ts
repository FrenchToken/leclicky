// Browser-safe DOM & cleaned HTML snapshot for in-app AI guidance (no screenshots, no VLM).
// Gives OpenAI Realtime direct visibility into the current screen's HTML structure, text values,
// and live bounding rects — while excluding all OpenClicky UI elements ([data-openclicky-ui]),
// hidden/invisible nodes, and sensitive fields (passwords, tokens, [data-guide-private]).

import { FOCUS_BLOCK_SELECTOR, hasBlockClass } from './focus-policy.js';

export interface ViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type TargetKind = 'value' | 'text' | 'control' | 'cell' | 'heading' | 'card' | 'chart' | 'body';

export interface DomElementSummary {
  /** Stable identifier the AI can pass back to circle/arrow/highlight/point_at. */
  id: string;
  /** Explicit data-guide-id if authored by the host app. */
  guideId?: string;
  tag: string;
  kind?: TargetKind;
  role?: string;
  label: string;
  text: string;
  rect: ViewportRect;
  inViewport: boolean;
  interactive: boolean;
  /** A card/row block (preferred focus_elements target). */
  block?: boolean;
}

export interface NavTargetSummary {
  /** Stable identifier (data-guide-id, data-anchor, or data-oc-ref). */
  id: string;
  /** Human-readable sidebar/tab label (badges stripped). */
  label: string;
  /** Destination pathname/href when the nav item is a link. */
  href?: string;
  /** True when this nav item represents the active page/tab. */
  current: boolean;
  tag: string;
}

export interface DomSnapshot {
  route: string;
  title: string;
  viewport: { width: number; height: number; isMobile: boolean };
  scroll: { x: number; y: number };
  elements: DomElementSummary[];
  /** App-level navigation items discovered in sidebars, nav bars, and tab bars. */
  navigation?: NavTargetSummary[];
  cleanHtml: string;
  capturedAtMs: number;
}

export interface CaptureOptions {
  root?: Element | null;
  route?: string;
  maxElements?: number;
  maxHtmlChars?: number;
  candidates?: Iterable<Element>;
}

const IGNORED_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'IFRAME',
  'LINK',
  'META',
  'HEAD',
  'SVG',
  'PATH',
]);

const INTERACTIVE_TAGS = new Set(['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY']);
const INTERACTIVE_ROLES = new Set(['button', 'link', 'tab', 'menuitem', 'switch', 'checkbox', 'radio', 'option']);
const LANDMARK_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'LABEL', 'TH', 'TD', 'STRONG']);

const KEPT_HTML_ATTRS = new Set([
  'id',
  'data-guide-id',
  'data-anchor',
  'data-oc-ref',
  'role',
  'aria-label',
  'aria-selected',
  'aria-current',
  'aria-expanded',
  'type',
  'placeholder',
  'disabled',
  'href',
  'data-state',
  'data-status',
]);

const SENSITIVE_INPUT_TYPES = new Set(['password', 'hidden']);
const SENSITIVE_FIELD_RE = /(pass|pwd|secret|token|otp|pin|cvv|cvc|card|iban|nir|ssn|secu)/i;

// Monotonic across all snapshots so newly added DOM nodes never collide with existing data-oc-ref IDs.
let globalOcRefSeq = 1;

function normalizeText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function compactWhitespace(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

export function isOpenClickyUi(el: Element | null): boolean {
  if (!el) return false;
  return Boolean(el.closest('[data-openclicky-ui]'));
}

export function isPrivateOrSensitive(el: Element | null): boolean {
  if (!el) return false;
  if (el.hasAttribute('data-guide-private') || el.hasAttribute('data-sensitive')) return true;
  if (el.closest('[data-guide-private], [data-sensitive]')) return true;
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
    const inputType = (el.getAttribute('type') ?? 'text').toLowerCase();
    if (SENSITIVE_INPUT_TYPES.has(inputType)) return true;
    const auto = (el.getAttribute('autocomplete') ?? '').toLowerCase();
    if (auto.includes('password') || auto.includes('cc-') || auto.includes('one-time-code')) return true;
    const nameOrId = `${el.getAttribute('name') ?? ''} ${el.getAttribute('id') ?? ''}`;
    if (SENSITIVE_FIELD_RE.test(nameOrId)) return true;
  }
  return false;
}

function isHiddenByStyle(el: Element): boolean {
  if (el.getAttribute('aria-hidden') === 'true') return true;
  if ((el as HTMLElement).hidden) return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || (style.opacity !== '' && Number(style.opacity) === 0)) {
      return true;
    }
  }
  return false;
}

function isElementVisible(el: Element): boolean {
  if (isOpenClickyUi(el)) return false;
  if (isPrivateOrSensitive(el)) return false;
  if (isHiddenByStyle(el)) return false;

  const rect = el.getBoundingClientRect();
  return rect.width > 1 && rect.height > 1;
}

function isInViewport(rect: DOMRect, vw: number, vh: number): boolean {
  return rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw;
}

function isInteractive(el: Element): boolean {
  if (INTERACTIVE_TAGS.has(el.tagName)) return true;
  const role = el.getAttribute('role')?.toLowerCase() ?? '';
  if (INTERACTIVE_ROLES.has(role)) return true;
  const tabIndex = el.getAttribute('tabindex');
  return tabIndex !== null && tabIndex !== '-1';
}

function getElementLabel(el: Element): string {
  const aria = el.getAttribute('aria-label');
  if (aria) return compactWhitespace(aria).slice(0, 90);
  const title = el.getAttribute('title');
  if (title) return compactWhitespace(title).slice(0, 90);
  const placeholder = el.getAttribute('placeholder');
  if (placeholder) return compactWhitespace(placeholder).slice(0, 90);
  const text = compactWhitespace(publicText(el));
  return text.slice(0, 90);
}

function roundRect(rect: DOMRect): ViewportRect {
  return {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

/**
 * Produces compact, semantic HTML from the active view so the AI understands
 * cards, tables, labels, numbers, and layout hierarchy without wasting tokens on utility classes.
 * Strictly strips hidden/opacity:0 subtrees, [data-openclicky-ui], [data-guide-private],
 * and sensitive input values (passwords, tokens, credit cards, etc.).
 */
export function extractCleanHtml(root: Element, maxChars = 6500): string {
  const parts: string[] = [];
  let charCount = 0;
  let truncated = false;

  const push = (chunk: string): boolean => {
    if (truncated) return false;
    if (charCount + chunk.length > maxChars) {
      const remaining = Math.max(0, maxChars - charCount);
      if (remaining > 16) parts.push(chunk.slice(0, remaining - 14) + '<!--truncated-->');
      truncated = true;
      return false;
    }
    parts.push(chunk);
    charCount += chunk.length;
    return true;
  };

  const escapeAttr = (v: string) => v.replace(/"/g, '&quot;').replace(/\s+/g, ' ').trim();

  const walk = (node: Node): void => {
    if (truncated) return;

    if (node.nodeType === 3) {
      const text = compactWhitespace(node.textContent ?? '');
      if (text) push(text + ' ');
      return;
    }
    if (node.nodeType !== 1) return;

    const el = node as Element;
    if (IGNORED_TAGS.has(el.tagName)) return;
    if (el.hasAttribute('data-openclicky-ui')) return;
    if (el.hasAttribute('data-guide-private') || el.hasAttribute('data-sensitive')) return;
    if (isHiddenByStyle(el)) return;

    // Never emit hidden or password inputs into the LLM context
    if (el.tagName === 'INPUT') {
      const inputType = (el.getAttribute('type') ?? 'text').toLowerCase();
      if (SENSITIVE_INPUT_TYPES.has(inputType)) return;
    }

    const tag = el.tagName.toLowerCase();
    const attrs: string[] = [];
    for (const attr of Array.from(el.attributes)) {
      if (KEPT_HTML_ATTRS.has(attr.name) && attr.value.trim()) {
        attrs.push(`${attr.name}="${escapeAttr(attr.value.slice(0, 120))}"`);
      }
    }

    // Surface current input/textarea/select values ONLY for explicitly non-sensitive fields
    if (el.tagName === 'SELECT' || ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && !isPrivateOrSensitive(el))) {
      const val = (el as HTMLInputElement).value;
      if (val && el.hasAttribute('data-guide-readable')) {
        attrs.push(`value="${escapeAttr(val.slice(0, 120))}"`);
      }
    }

    const isWrapperDiv = (tag === 'div' || tag === 'span') && attrs.length === 0;
    if (!isWrapperDiv) {
      const open = attrs.length ? `<${tag} ${attrs.join(' ')}>` : `<${tag}>`;
      if (!push(open)) return;
    }

    for (const child of Array.from(el.childNodes)) {
      walk(child);
      if (truncated) break;
    }

    if (!isWrapperDiv && !truncated) {
      push(`</${tag}>`);
    }
  };

  walk(root);
  return parts.join('').replace(/\s+</g, '<').replace(/>\s+/g, '>').trim();
}

function allocateOcRef(scanRoot: Element): string {
  while (true) {
    const candidate = `el-${globalOcRefSeq++}`;
    if (!scanRoot.querySelector(`[data-oc-ref="${candidate}"]`)) {
      return candidate;
    }
  }
}

/** K1: the visible text of a card or row, its lines joined by « · », at most 160 chars. */
export function blockText(el: Element, max = 160): string {
  const safe = publicText(el);
  const raw = safe === el.textContent ? (el as HTMLElement).innerText ?? safe : safe;
  const lines = raw
    .split(/\n+/)
    .map((l) => compactWhitespace(l))
    .filter(Boolean);
  const joined = (lines.length ? lines : [compactWhitespace(safe)]).join(' · ');
  return joined.length > max ? `${joined.slice(0, max - 1)}…` : joined;
}

function isBlockElement(el: Element): boolean {
  try {
    if (!el.matches(FOCUS_BLOCK_SELECTOR)) return false;
  } catch {
    return false;
  }
  return (
    el.hasAttribute('data-guide-card') ||
    el.hasAttribute('data-guide-block') ||
    hasBlockClass(el.getAttribute('class')) ||
    (el.matches('.card, .med-row, li, tr, article') && (el.hasAttribute('data-guide-id') || el.hasAttribute('data-anchor')))
  );
}

/**
 * Captures the active screen's interactive & semantic elements plus compact cleaned HTML.
 * Tags elements without a `data-guide-id` with a collision-free `data-oc-ref="el-N"` so the AI
 * can target ANY visible non-sensitive element it reads in the HTML.
 */
const TARGET_SELECTOR = '[data-guide-id], [data-anchor], [data-value], button, a[href], input, select, textarea, summary, [role], h1, h2, h3, h4, h5, h6, td, th, time, output, p, span, strong, label, figure, canvas, main, svg, small, b, em, [data-guide-chart], [data-guide-body], ' + FOCUS_BLOCK_SELECTOR;

export function targetKind(el: Element): TargetKind {
  if (el.matches('td, th, [role="cell"], [role="gridcell"]')) return 'cell';
  if (el.matches('[data-value], time, output, [class*="badge"], [class*="pill"]') ||
      (el.matches('span, strong, small, b, em') && /\d/.test(el.textContent ?? ''))) return 'value';
  if (isInteractive(el)) return 'control';
  if (el.matches('h1, h2, h3, h4, h5, h6, [role="heading"]')) return 'heading';
  if (isBlockElement(el)) return 'card';
  if (el.matches('figure, canvas, svg, [data-guide-chart]')) return 'chart';
  if (el.matches('body, main, [data-guide-body]')) return 'body';
  return 'text';
}

/** Track semantic membership incrementally. Geometry is read fresh when the host requests a snapshot. */
export class DomTargetIndex {
  private readonly nodes = new Set<Element>();
  private readonly observer: MutationObserver;

  constructor(private readonly root: Element = document.body) {
    this.add(root);
    this.observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes') {
          const el = record.target as Element;
          if (el.matches(TARGET_SELECTOR) && !isOpenClickyUi(el)) this.nodes.add(el);
          else this.nodes.delete(el);
          continue;
        }
        for (const node of record.removedNodes) {
          if (node.nodeType !== 1) continue;
          for (const tracked of this.nodes) if (node.contains(tracked)) this.nodes.delete(tracked);
        }
        for (const node of record.addedNodes) if (node.nodeType === 1) this.add(node as Element);
      }
    });
    this.observer.observe(root, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['class', 'role', 'data-guide-id', 'data-anchor', 'data-value', 'href'] });
  }

  private add(el: Element): void {
    if (isOpenClickyUi(el)) return;
    if (el.matches(TARGET_SELECTOR)) this.nodes.add(el);
    for (const child of el.querySelectorAll(TARGET_SELECTOR)) if (!isOpenClickyUi(child)) this.nodes.add(child);
  }

  capture(route?: string): DomSnapshot {
    return captureDomSnapshot({ root: this.root, route, candidates: this.nodes, maxHtmlChars: 0 });
  }

  destroy(): void {
    this.observer.disconnect();
    this.nodes.clear();
  }
}

export function captureDomSnapshot(options: CaptureOptions = {}): DomSnapshot {
  const maxElements = Math.min(220, options.maxElements ?? 220);
  const maxHtmlChars = options.maxHtmlChars ?? 6500;
  const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
  const vh = window.innerHeight || document.documentElement.clientHeight || 800;
  const scanRoot = options.root ?? document.body;
  const candidates = Array.from(options.candidates ?? scanRoot.querySelectorAll(TARGET_SELECTOR));
  const precise = 'td, th, [data-value], [data-anchor], [data-guide-id], output, time, button, input, select, textarea';
  const preferred = candidates.filter((el) => el.matches(precise) ||
    (el.matches('span, strong, small, b, em') && /\d/.test(el.textContent ?? '')));
  const preferredSet = new Set(preferred);
  const ordered = [...preferred, ...candidates.filter((candidate) => !preferredSet.has(candidate))];

  const elements: DomElementSummary[] = [];
  const seen = new Set<Element>();

  for (const el of ordered) {
    if (elements.length >= maxElements) break;
    if (seen.has(el)) continue;
    const rect = el.getBoundingClientRect();
    if (!isInViewport(rect, vw, vh) || !isElementVisible(el)) continue;

    const guideId = (el.getAttribute('data-guide-id') ?? el.getAttribute('data-anchor'))?.trim() || undefined;
    const interactive = isInteractive(el);
    const isLandmark = LANDMARK_TAGS.has(el.tagName) || el.hasAttribute('data-guide-card');
    const isBlock = isBlockElement(el);
    // K1: a card or row keeps its visible lines apart (« Poignet gauche · suivi depuis janvier 2026 · hypothèse »).
    const text = isBlock ? blockText(el) : compactWhitespace(publicText(el)).slice(0, 140);

    // Avoid cluttering the index with empty wrappers or huge container <li>/<tr> when children already carry anchors
    if (!guideId && !interactive && !isLandmark && text.length === 0) continue;
    if (!guideId && (el.tagName === 'LI' || el.tagName === 'TR') && el.querySelector('[data-guide-id], [data-anchor]')) {
      continue;
    }

    seen.add(el);

    let id = guideId;
    if (!id) {
      const existingRef = el.getAttribute('data-oc-ref');
      if (existingRef) {
        id = existingRef;
      } else {
        id = allocateOcRef(scanRoot);
        el.setAttribute('data-oc-ref', id);
      }
    }

    elements.push({
      id,
      guideId,
      tag: el.tagName.toLowerCase(),
      kind: targetKind(el),
      role: el.getAttribute('role') ?? undefined,
      label: getElementLabel(el),
      text,
      rect: roundRect(rect),
      inViewport: isInViewport(rect, vw, vh),
      interactive,
      ...(isBlock ? { block: true } : {}),
    });
  }

  // Extract cleaned HTML from document.body (excluding [data-openclicky-ui] & sensitive/hidden fields)
  const htmlRoot = options.root ?? document.body;
  const cleanHtml = maxHtmlChars ? extractCleanHtml(htmlRoot, maxHtmlChars) : "";

  const navigation = extractNavigationItems(scanRoot);

  return {
    route: options.route ?? (window.location.hash || window.location.pathname || '/'),
    title: document.title || '',
    viewport: { width: vw, height: vh, isMobile: vw < 768 },
    scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
    elements,
    ...(navigation.length > 0 ? { navigation } : {}),
    cleanHtml,
    capturedAtMs: Date.now(),
  };
}

/**
 * Resolves a target string returned by the AI to a live visible DOM element.
 * Supports:
 * 1. Exact `data-guide-id`
 * 2. Exact `data-oc-ref`
 * 3. Element `#id` or safe CSS selector
 * 4. Fuzzy diacritics-insensitive text / aria-label match (picking the smallest matching visible element)
 */
export const NAVIGATION_CHROME_SELECTOR = [
  'nav',
  'aside',
  '.sidebar',
  '.rail',
  '.toc',
  '.outline',
  '.page-outline__rail',
  '.page-outline__sheet',
  '.page-outline__toggle',
  '.pages-outline',
  '.artifact-outline',
  '.ndoc-toc',
  '[role="navigation"]',
].join(', ');

/** True when `el` sits inside navigation, sidebar, or TOC chrome rather than main page content. */
const APP_NAV_CONTAINER_SELECTOR = 'nav, aside, .sidebar, [role="navigation"], [role="tablist"]';
const TOC_ONLY_SELECTOR = '.toc, .outline, .page-outline__rail, .page-outline__sheet, .pages-outline, .artifact-outline, .ndoc-toc';

function cleanNavLabel(el: Element): string {
  const stripSub = (node: Element) => {
    const clone = node.cloneNode(true) as Element;
    for (const sub of Array.from(clone.querySelectorAll('.nav__hint, .nav__badge, .nav__count, [class*="badge"], [class*="count"], [aria-hidden="true"]'))) {
      sub.remove();
    }
    // Also strip standalone numeric counter pills (e.g. <span>Inbox</span><span>2</span> -> "Inbox")
    for (const leaf of Array.from(clone.querySelectorAll('span, small, sup, b'))) {
      if (leaf.children.length === 0 && /^\d+\+?$/.test((leaf.textContent ?? '').trim())) {
        leaf.remove();
      }
    }
    return compactWhitespace(clone.textContent ?? '');
  };
  const explicit = el.querySelector('.nav__label, [data-nav-label]');
  if (explicit) {
    const t = stripSub(explicit);
    if (t) return t.slice(0, 64);
  }
  const rawText = stripSub(el);
  if (rawText) return rawText.slice(0, 64);

  const attr =
    el.getAttribute('aria-label') ??
    el.getAttribute('title') ??
    el.getAttribute('data-nav-page') ??
    el.closest('[data-nav-page]')?.getAttribute('data-nav-page') ??
    '';
  return compactWhitespace(attr).slice(0, 64);
}

function navHrefPath(el: Element): string | undefined {
  const href = el.getAttribute('href')?.trim();
  if (!href || href.startsWith('#') || href.startsWith('javascript:')) return undefined;
  try {
    const base = typeof window !== 'undefined' && window.location?.href ? window.location.href : 'http://localhost/';
    const u = new URL(href, base);
    return (u.pathname + u.search).replace(/\/+$/, '') || '/';
  } catch {
    return href.startsWith('/') ? href : undefined;
  }
}

function collectVisibleNavCandidates(
  root?: ParentNode | null,
): Array<{ el: Element; label: string; href?: string; current: boolean; navPage?: string }> {
  const effectiveRoot = root ?? (typeof document !== 'undefined' ? document : null);
  if (!effectiveRoot || typeof effectiveRoot.querySelectorAll !== 'function') return [];
  const containers = Array.from(effectiveRoot.querySelectorAll(APP_NAV_CONTAINER_SELECTOR));
  const out: Array<{ el: Element; label: string; href?: string; current: boolean; navPage?: string }> = [];
  const seenEl = new Set<Element>();
  const curPath = typeof window !== 'undefined' ? (window.location.pathname.replace(/\/+$/, '') || '/') : '/';

  for (const container of containers) {
    if (isOpenClickyUi(container) || container.matches(TOC_ONLY_SELECTOR) || container.closest(TOC_ONLY_SELECTOR)) continue;
    const items = Array.from(container.querySelectorAll('a[href], [role="tab"], [role="link"], button[data-nav-page], button[data-guide-id]'));
    for (const el of items) {
      if (seenEl.has(el) || isOpenClickyUi(el) || isPrivateOrSensitive(el)) continue;
      if (el.closest(TOC_ONLY_SELECTOR)) continue;
      if (!isElementVisible(el)) continue;
      // Skip inline row action buttons inside sidebar rows (e.g. "..." menu button)
      if (el.tagName === 'BUTTON' && el.getAttribute('aria-haspopup') === 'menu') continue;
      const href = navHrefPath(el);
      const label = cleanNavLabel(el);
      if (!label && !href) continue;
      seenEl.add(el);
      const navPage = (el.getAttribute('data-nav-page') ?? el.closest('[data-nav-page]')?.getAttribute('data-nav-page') ?? undefined)?.trim() || undefined;
      const current =
        el.getAttribute('aria-current') === 'page' ||
        el.getAttribute('aria-selected') === 'true' ||
        el.classList.contains('is-current') ||
        el.classList.contains('active') ||
        Boolean(href && href.split('?')[0] === curPath && href.split('?')[0] !== '/');
      out.push({ el, label: label || href || '', href, current, navPage });
    }
  }
  return out;
}

/** Discovers app-level navigation links/tabs (sidebar, top nav, tablist) so the AI always knows every reachable page. */
export function extractNavigationItems(root?: ParentNode | null, maxItems = 24): NavTargetSummary[] {
  const candidates = collectVisibleNavCandidates(root);
  const items: NavTargetSummary[] = [];
  const seenKey = new Set<string>();
  if (candidates.length === 0) return items;
  const refRoot: Element =
    typeof Element !== 'undefined' && root instanceof Element ? root : document.body;

  for (const c of candidates) {
    if (items.length >= maxItems) break;
    const key = (c.href ? `href:${c.href}` : `lbl:${normalizeText(c.label)}`).toLowerCase();
    if (seenKey.has(key)) continue;
    seenKey.add(key);

    let id = (c.el.getAttribute('data-guide-id') ?? c.el.getAttribute('data-anchor') ?? c.el.getAttribute('data-oc-ref'))?.trim();
    if (!id) {
      id = allocateOcRef(refRoot);
      c.el.setAttribute('data-oc-ref', id);
    }
    items.push({
      id,
      label: c.label,
      ...(c.href ? { href: c.href } : {}),
      current: c.current,
      tag: c.el.tagName.toLowerCase(),
    });
  }
  return items;
}

/** Resolves a navigation query (route path like "/work-board" or sidebar label like "Work", "Agents", "Calendrier")
 *  directly to the visible sidebar/nav link WITHOUT navigation-chrome penalty. */
export function resolveNavigationElement(query: string, root?: ParentNode | null): Element | null {
  const raw = query.trim();
  if (!raw) return null;
  const rawPath = raw.startsWith('/') ? (raw.replace(/\/+$/, '') || '/') : null;
  const needle = normalizeText(raw.replace(/^\/+/, '').replace(/[-_]+/g, ' '));
  const candidates = collectVisibleNavCandidates(root);

  let bestEl: Element | null = null;
  let bestScore = -1;

  for (const c of candidates) {
    const labelNorm = normalizeText(c.label);
    const navPageNorm = normalizeText(c.navPage ?? '');
    const hrefFull = c.href ?? '';
    const hrefPathOnly = hrefFull.split('?')[0] ?? '';
    const hrefNorm = normalizeText(hrefPathOnly.replace(/^\/+/, '').replace(/[-_]+/g, ' '));
    const titleNorm = normalizeText(c.el.getAttribute('title') ?? '');
    const ariaNorm = normalizeText(c.el.getAttribute('aria-label') ?? '');
    const guideId = normalizeText(c.el.getAttribute('data-guide-id') ?? c.el.getAttribute('data-oc-ref') ?? '');

    let score = -1;
    if (rawPath && (hrefFull === rawPath || hrefPathOnly === rawPath)) {
      score = 1200;
    } else if (guideId && guideId === normalizeText(raw)) {
      score = 1150;
    } else if (needle && (labelNorm === needle || navPageNorm === needle || ariaNorm === needle || titleNorm === needle)) {
      score = 1100;
    } else if (needle && hrefNorm && hrefNorm === needle) {
      score = 1050;
    } else if (needle && labelNorm && (labelNorm.startsWith(needle) || (needle.startsWith(labelNorm) && labelNorm.length >= 3))) {
      score = 880 - Math.abs(labelNorm.length - needle.length);
    } else if (needle && (labelNorm.includes(needle) || ariaNorm.includes(needle) || titleNorm.includes(needle))) {
      score = 760 - Math.min(labelNorm.length, 60);
    } else if (needle && hrefNorm && (hrefNorm.includes(needle) || (needle.includes(hrefNorm) && hrefNorm.length >= 3))) {
      score = 680;
    }

    if (score > bestScore) {
      bestScore = score;
      bestEl = c.el;
    }
  }
  return bestEl;
}

export function isNavigationChrome(el: Element | null): boolean {
  if (!el) return false;
  return Boolean(el.closest(NAVIGATION_CHROME_SELECTOR));
}

export function resolveTargetElement(
  target: string,
  root: ParentNode = document,
  options?: { preferNavigation?: boolean },
): Element | null {
  if (options?.preferNavigation) {
    const navHit = resolveNavigationElement(target, root);
    if (navHit) return navHit;
  }
  const raw = target.trim();
  if (!raw) return null;

  const esc = (s: string) =>
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(s)
      : s.replace(/["\\]/g, '\\$&');

  // 1. Exact data-guide-id
  const byGuide = root.querySelector(`[data-guide-id="${esc(raw)}"]`) ?? root.querySelector(`[data-anchor="${esc(raw)}"]`); // K1: Carnet anchors
  if (byGuide && isElementVisible(byGuide)) return byGuide;

  // 2. Exact data-oc-ref
  const byRef = root.querySelector(`[data-oc-ref="${esc(raw)}"]`);
  if (byRef && isElementVisible(byRef)) return byRef;

  // 3. Exact #id or CSS selector
  if (raw.startsWith('#') || raw.startsWith('.') || raw.includes('[')) {
    try {
      const bySel = root.querySelector(raw);
      if (bySel && isElementVisible(bySel)) return bySel;
    } catch {
      // Ignore invalid CSS selector syntax and continue to text search
    }
  } else {
    const byId = document.getElementById(raw);
    if (byId && isElementVisible(byId)) return byId;
  }

  // 4. Normalized text / aria-label match (prefer tightest visible element)
  const needle = normalizeText(raw);
  if (!needle) return null;

  const all = Array.from(
    root.querySelectorAll(
      '[data-guide-id], [data-anchor], [data-oc-ref], button, a, input, select, textarea, h1, h2, h3, h4, p, span, strong, li, td, th, label, [role="button"], [role="tab"]',
    ),
  );

  const vh = typeof window !== 'undefined' ? (window.innerHeight || 800) : 800;
  const wordBoundaryRegex = (term: string): RegExp => {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const startsWord = /^[a-z0-9]/i.test(term);
    const endsWord = /[a-z0-9]$/i.test(term);
    return new RegExp(`${startsWord ? '(?<![a-z0-9])' : ''}${escaped}${endsWord ? '(?![a-z0-9])' : ''}`, 'i');
  };
  const boundaryRe = wordBoundaryRegex(needle);

  let bestEl: Element | null = null;
  let bestScore = -1;

  for (const el of all) {
    if (!isElementVisible(el)) continue;
    const guideId = normalizeText(el.getAttribute('data-guide-id') ?? el.getAttribute('data-anchor') ?? '');
    const aria = normalizeText(el.getAttribute('aria-label') ?? '');
    const text = normalizeText(publicText(el));

    let score = -1;
    if (guideId === needle || aria === needle || text === needle) {
      score = 1000;
    } else if (aria && (boundaryRe.test(aria) || (needle.length >= 5 && aria.includes(needle)))) {
      score = (boundaryRe.test(aria) ? 820 : 720) - Math.min(aria.length, 300);
    } else if (text && (boundaryRe.test(text) || (needle.length >= 5 && text.includes(needle)))) {
      score = (boundaryRe.test(text) ? 700 : 540) - Math.min(text.length, 380);
    } else if (guideId && (guideId.includes(needle) || needle.includes(guideId))) {
      score = 520;
    }

    if (score > 0) {
      // Prefer tighter bounding boxes AND elements currently visible in the user's viewport
      const r = el.getBoundingClientRect();
      const areaPenalty = Math.min(200, (r.width * r.height) / 1000);
      const chromePenalty = !options?.preferNavigation && isNavigationChrome(el) ? 450 : 0;
      const inViewport = r.bottom > 0 && r.top < vh;
      const nearViewport = !inViewport && r.bottom > -vh && r.top < vh * 2;
      const viewportBonus = inViewport ? 260 : nearViewport ? 90 : -180;
      const total = score + viewportBonus - areaPenalty - chromePenalty - (isBlockElement(el) ? 50 : 0);
      if (total > bestScore) {
        bestScore = total;
        bestEl = el;
      }
    }
  }

  return bestEl;
}

const STOPWORDS = new Set([
  'le', 'la', 'les', 'un', 'une', 'des', 'du', 'de', 'au', 'aux', 'et', 'ou', 'en', 'dans',
  'sur', 'pour', 'par', 'avec', 'sans', 'sous', 'vers', 'chez', 'plus', 'moins', 'tres',
  'ce', 'cet', 'cette', 'ces', 'son', 'sa', 'ses', 'mon', 'ma', 'mes', 'ton', 'ta', 'tes',
  'qui', 'que', 'quoi', 'dont', 'mais', 'donc', 'comme', 'tout', 'tous', 'toute', 'toutes',
  'est', 'sont', 'etre', 'avoir', 'fait', 'faire', 'peut', 'pas', 'ne', 'ni', 'si',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'these', 'those', 'into', 'over',
  'are', 'was', 'were', 'been', 'have', 'has', 'had', 'not', 'but', 'can', 'will',
  'of', 'in', 'to', 'on', 'at', 'by', 'is', 'an', 'or', 'as', 'it', 'be', 'do', 'so',
]);

export interface ExactTextRangeMatch {
  range: Range;
  rects: DOMRect[];
  anchorEl: Element;
  matchedText: string;
  confidence: 'exact' | 'phrase' | 'high-fuzzy';
  inViewport: boolean;
}

/**
 * High-precision, viewport-aware text range finder:
 * 1. Scores every candidate block matching `quote` by word-boundary accuracy + viewport visibility + tightness.
 * 2. Never matches short tokens (`<= 4` chars) inside unrelated longer words.
 * 3. Never circles random unrelated paragraphs on loose stopword overlap (requires >= 85% distinctive token hit).
 * 4. Returns a live DOM `Range` so overlays can re-measure cleanly on scroll/resize with zero drift.
 */
export function findExactTextRange(
  quote: string,
  opts?: {
    roots?: Element[];
    preferViewport?: boolean;
    excludeSelector?: string;
  },
): ExactTextRangeMatch | null {
  if (typeof document === 'undefined') return null;
  const needle = normalizeText(quote);
  if (!needle || needle.length < 2) return null;
  const needleWords = needle.split(/[^a-z0-9]+/).filter(Boolean);
  if (needleWords.length === 0 || needleWords.every((w) => STOPWORDS.has(w) || w.length < 2)) return null;

  const preferViewport = opts?.preferViewport !== false;
  const vh = typeof window !== 'undefined' ? (window.innerHeight || 800) : 800;
  const roots = opts?.roots?.length ? opts.roots : [document.body];
  const isExcluded = (el: Element | null): boolean => {
    if (!el) return true;
    if (isOpenClickyUi(el) || isPrivateOrSensitive(el)) return true;
    if (opts?.excludeSelector && el.closest(opts.excludeSelector)) return true;
    return false;
  };

  const isBoundary = (str: string, idx: number, len: number): boolean => {
    const before = idx > 0 ? str[idx - 1]! : ' ';
    const after = idx + len < str.length ? str[idx + len]! : ' ';
    const startOk = !/[a-z0-9]/i.test(needle[0]!) || !/[a-z0-9]/i.test(before);
    const endOk = !/[a-z0-9]/i.test(needle[needle.length - 1]!) || !/[a-z0-9]/i.test(after);
    return startOk && endOk;
  };

  interface ScoredHit {
    score: number;
    block: Element;
    startNode: Text;
    startOffset: number;
    endNode: Text;
    endOffset: number;
    matchedText: string;
    confidence: 'exact' | 'phrase';
    inViewport: boolean;
  }

  let best: ScoredHit | null = null;
  const blockSelector = 'p, li, td, th, h1, h2, h3, h4, h5, blockquote, pre, dt, dd, figcaption, [data-block-id], [class*=card], [class*=row], [class*=title], [class*=desc]';

  for (const root of roots) {
    const blocks = Array.from(root.querySelectorAll(blockSelector));
    const candidates = blocks.length ? blocks : [root];
    for (const block of candidates) {
      if (isExcluded(block)) continue;
      const bRect = block.getBoundingClientRect();
      if (bRect.width < 4 || bRect.height < 4) continue;

      const rawBlock = publicText(block);
      const normBlock = normalizeText(rawBlock);
      if (!normBlock || !normBlock.includes(needle)) continue;

      // Build exact char-to-TextNode mapping across inline tags (<strong>, <code>, <mark>, etc.)
      const walker = document.createTreeWalker(block, 4);
      let fullNorm = '';
      const charMap: Array<{ node: Text; origIdx: number }> = [];
      let prevSpace = true;
      let tNode: Node | null;
      while ((tNode = walker.nextNode())) {
        const txt = tNode as Text;
        const pEl = txt.parentElement;
        if (!pEl || pEl.closest('script, style, noscript, [hidden], [aria-hidden="true"]') || isExcluded(pEl)) continue;
        const val = txt.nodeValue ?? '';
        for (let i = 0; i < val.length; i++) {
          const folded = val[i]!
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[\u2018\u2019\u02bc]/g, "'")
            .replace(/[\u2013\u2014]/g, '-')
            .toLowerCase();
          if (/\s/.test(folded)) {
            if (!prevSpace) {
              fullNorm += ' ';
              charMap.push({ node: txt, origIdx: i });
              prevSpace = true;
            }
          } else if (folded) {
            for (const c of folded) {
              fullNorm += c;
              charMap.push({ node: txt, origIdx: i });
            }
            prevSpace = false;
          }
        }
      }
      const trimmed = fullNorm.trimEnd();
      // Scan ALL occurrences in this block to prefer a word-boundary match over an accidental substring match
      let pos = trimmed.indexOf(needle);
      let chosenIdx = -1;
      let exactBoundary = false;
      while (pos !== -1) {
        const boundary = isBoundary(trimmed, pos, needle.length);
        if (boundary) {
          chosenIdx = pos;
          exactBoundary = true;
          break;
        }
        if (chosenIdx === -1 && needle.length >= 5) {
          chosenIdx = pos;
        }
        pos = trimmed.indexOf(needle, pos + 1);
      }
      if (chosenIdx === -1) continue;

      const startMap = charMap[chosenIdx];
      const endMap = charMap[chosenIdx + needle.length - 1];
      if (!startMap || !endMap) continue;

      const inViewport = bRect.bottom > 0 && bRect.top < vh;
      const nearViewport = !inViewport && bRect.bottom > -vh && bRect.top < vh * 2;
      const vpScore = preferViewport ? (inViewport ? 520 : nearViewport ? 180 : -240) : 0;
      const boundaryScore = exactBoundary ? 400 : 120;
      const exactBlockBonus = normBlock === needle ? 180 : 0;
      const tightness = Math.max(0, 260 - Math.min(260, normBlock.length * 0.45));
      const wrapperPenalty = block.matches('div, section, article') ? 60 : 0;
      const score = vpScore + boundaryScore + exactBlockBonus + tightness - wrapperPenalty;

      if (!best || score > best.score) {
        best = {
          score,
          block,
          startNode: startMap.node,
          startOffset: startMap.origIdx,
          endNode: endMap.node,
          endOffset: Math.min((endMap.node.nodeValue ?? '').length, endMap.origIdx + 1),
          matchedText: rawBlock.replace(/\s+/g, ' ').trim().slice(0, 140),
          confidence: exactBoundary ? 'exact' : 'phrase',
          inViewport,
        };
      }
    }
  }

  if (best) {
    try {
      const range = document.createRange();
      range.setStart(best.startNode, best.startOffset);
      range.setEnd(best.endNode, best.endOffset);
      const rects = Array.from(range.getClientRects()).filter((r) => r.width >= 3 && r.height >= 4);
      if (rects.length > 0) {
        return {
          range,
          rects,
          anchorEl: best.block,
          matchedText: best.matchedText,
          confidence: best.confidence,
          inViewport: best.inViewport,
        };
      }
    } catch {
      // Fall through to strict distinctive-token fallback
    }
  }

  // Strict distinctive-token fallback: require >= 85% whole-word hits on >= 2 non-stopword tokens (>= 3 chars)
  const rawTokens = needle.split(/[^a-z0-9]+/).filter((t) => t.length >= 3 && !STOPWORDS.has(t));
  const uniqueTokens = Array.from(new Set(rawTokens));
  if (uniqueTokens.length < 2) return null;
  const tokenRes = uniqueTokens.map((t) => new RegExp(`(?<![a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i'));

  let bestFuzzy: { block: Element; score: number; inViewport: boolean; text: string } | null = null;
  for (const root of roots) {
    const blocks = Array.from(root.querySelectorAll('p, li, td, th, h1, h2, h3, h4, blockquote, pre, figcaption'));
    for (const block of blocks) {
      if (isExcluded(block)) continue;
      const r = block.getBoundingClientRect();
      if (r.width < 12 || r.height < 10) continue;
      const text = normalizeText(publicText(block));
      if (!text || text.length > 900) continue;
      const hits = tokenRes.filter((re) => re.test(text)).length;
      const ratio = hits / uniqueTokens.length;
      if (ratio < 0.85) continue;
      const inViewport = r.bottom > 0 && r.top < vh;
      const nearViewport = !inViewport && r.bottom > -vh && r.top < vh * 2;
      const score = ratio * 1000 + (preferViewport ? (inViewport ? 400 : nearViewport ? 120 : -200) : 0) - text.length * 0.35;
      if (!bestFuzzy || score > bestFuzzy.score) {
        bestFuzzy = { block, score, inViewport, text: (block.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 140) };
      }
    }
  }

  if (!bestFuzzy) return null;
  try {
    const range = document.createRange();
    range.selectNodeContents(bestFuzzy.block);
    const rects = Array.from(range.getClientRects()).filter((r) => r.width >= 3 && r.height >= 4);
    if (!rects.length) return null;
    return {
      range,
      rects,
      anchorEl: bestFuzzy.block,
      matchedText: bestFuzzy.text,
      confidence: 'high-fuzzy',
      inViewport: bestFuzzy.inViewport,
    };
  } catch {
    return null;
  }
}

/**
 * Extracts per-line bounding rects for text nodes inside `el` so `highlight` draws
 * crisp multi-line marker bands instead of one giant block.
 */
function visibleTextNodes(el: Element): Text[] {
  const nodes: Text[] = [];
  const walker = el.ownerDocument.createTreeWalker(el, 4); // SHOW_TEXT
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (parent && !isPrivateOrSensitive(parent) && !isOpenClickyUi(parent) &&
        !parent.closest('[hidden], [aria-hidden="true"], script, style, template, noscript')) nodes.push(node as Text);
  }
  return nodes;
}

function publicText(el: Element): string {
  if (!el.querySelector('[data-guide-private], [data-sensitive], [hidden], [aria-hidden="true"], [data-openclicky-ui]')) {
    return el.textContent ?? '';
  }
  return visibleTextNodes(el).map((node) => node.textContent).join(' ');
}

export function textRangeTargets(el: Element, maxWords = 100): { text: string; rects: ViewportRect[] }[] {
  const targets: { text: string; rects: ViewportRect[] }[] = [];
  const range = el.ownerDocument.createRange();
  for (const node of visibleTextNodes(el)) {
    const value = node.textContent ?? '';
    for (const match of value.matchAll(/\S+/g)) {
      if (targets.length >= maxWords) return targets;
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      const rects = Array.from(range.getClientRects())
        .filter((rect) => rect.width > 0 && rect.height > 0)
        .map((rect) => ({ x: rect.left, y: rect.top, width: rect.width, height: rect.height }));
      if (rects.length) targets.push({ text: match[0], rects });
    }
  }
  return targets;
}

export function resolveTextRangeRects(el: Element, textMatch: string, occurrenceIndex = 0): ViewportRect[] {
  if (!textMatch || !Number.isInteger(occurrenceIndex) || occurrenceIndex < 0) return [];
  const doc = el.ownerDocument;
  const fragments: { node: Node; start: number; end: number }[] = [];
  let text = '';
  for (const node of visibleTextNodes(el)) {
    const part = node.textContent ?? '';
    fragments.push({ node, start: text.length, end: text.length + part.length });
    text += part;
  }
  let start = -1;
  let from = 0;
  for (let i = 0; i <= occurrenceIndex; i++) {
    start = text.indexOf(textMatch, from);
    if (start < 0) return [];
    from = start + textMatch.length;
  }
  const rects: ViewportRect[] = [];
  for (const fragment of fragments) {
    if (fragment.end <= start || fragment.start >= from) continue;
    const range = doc.createRange();
    range.setStart(fragment.node, Math.max(0, start - fragment.start));
    range.setEnd(fragment.node, Math.min(fragment.end, from) - fragment.start);
    for (const rect of Array.from(range.getClientRects())) {
      if (rect.width > 0 && rect.height > 0) rects.push({ x: rect.left, y: rect.top, width: rect.width, height: rect.height });
    }
  }
  return rects;
}

export function getTextLineRects(el: Element): ViewportRect[] {
  const rects: ViewportRect[] = [];
  try {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      if (!node.textContent?.trim() || isPrivateOrSensitive(node.parentElement)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of Array.from(range.getClientRects())) {
        if (r.width > 2 && r.height > 2) {
          rects.push({ x: r.left, y: r.top, width: r.width, height: r.height });
        }
      }
    }
  } catch {
    // Fallback below
  }

  if (rects.length === 0) {
    const b = el.getBoundingClientRect();
    return [{ x: b.left, y: b.top, width: b.width, height: b.height }];
  }

  // Merge fragments that lie on the same horizontal text line
  rects.sort((a, b) => a.y - b.y || a.x - b.x);
  const merged: ViewportRect[] = [];
  for (const r of rects) {
    const last = merged[merged.length - 1];
    if (last && Math.abs(last.y - r.y) <= Math.max(6, last.height * 0.45)) {
      const minX = Math.min(last.x, r.x);
      const minY = Math.min(last.y, r.y);
      const maxX = Math.max(last.x + last.width, r.x + r.width);
      const maxY = Math.max(last.y + last.height, r.y + r.height);
      last.x = minX;
      last.y = minY;
      last.width = maxX - minX;
      last.height = maxY - minY;
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

const CLICKABLE_SELECTOR =
  'a[href], button, [role="button"], [role="tab"], [role="link"], input, select, summary, label, [onclick], [tabindex]:not([tabindex="-1"])';

/** K1: the element click_element / do_steps must click. A text or card resolves to its nearest clickable ancestor; if none,
 *  to its first visible clickable descendant; else to itself. */
export function isGuideProtected(el: Element): boolean {
  const protectedSelector = '[data-guide-protected="true"]';
  if (el.closest?.(protectedSelector) || el.querySelector?.(protectedSelector)) return true;
  const form = (el as HTMLInputElement).form;
  if (form && el.matches('button:not([type]), button[type="submit"], input[type="submit"], input[type="image"]') &&
    form.querySelector(protectedSelector)) return true;
  // A label can activate its associated control without being its ancestor.
  return Boolean(el.closest?.('label')?.control?.closest(protectedSelector));
}

export function clickableFor(el: Element): Element {
  if (el.matches(CLICKABLE_SELECTOR)) return el;
  const up = el.closest(CLICKABLE_SELECTOR);
  if (up) return up;
  const down = Array.from(el.querySelectorAll(CLICKABLE_SELECTOR)).find((d) => {
    const r = (d as HTMLElement).getBoundingClientRect?.();
    return !r || r.width > 0 || r.height > 0;
  });
  return down ?? el;
}

/** K1-B: compact snapshot returned by do_steps, navigate and click_element (~1500 chars max).
 *  Holds the route, the visible/offscreen blocks and the clickable ids with short text. */
export function formatCompactSnapshot(snapshot: DomSnapshot, maxChars = 1500): string {
  const header = `Route: ${snapshot.route}`;
  if (header.length >= maxChars) return header.slice(0, maxChars);

  const blocks = snapshot.elements.filter((e) => e.block);
  const clickables = snapshot.elements.filter((e) => e.interactive && !e.block);

  const blockLines = blocks.map((e) => {
    const txt = compactWhitespace(e.text || e.label || "").slice(0, 88);
    return `- ${e.id}${e.inViewport ? "" : " (bas)"}: ${txt}`;
  });
  const clickLines = clickables.map((e) => {
    const txt = compactWhitespace(e.label || e.text || "").slice(0, 56);
    return `- ${e.id} <${e.tag}>: ${txt}`;
  });

  const sections: string[] = [header];
  let used = header.length;

  const appendSection = (title: string, lines: string[], budget: number) => {
    if (lines.length === 0 || budget <= title.length + 4) return;
    const picked: string[] = [];
    let len = title.length + 2; // "\n\n" + title
    for (const line of lines) {
      if (len + line.length + 1 > budget) break;
      picked.push(line);
      len += line.length + 1;
    }
    if (picked.length > 0) {
      const chunk = `${title}\n${picked.join("\n")}`;
      sections.push(chunk);
      used += chunk.length + 2;
    }
  };

  const navLines = (snapshot.navigation ?? []).map((n) => {
    const dest = n.href ? ` -> ${n.href}` : "";
    return `- ${n.label}${dest}${n.current ? " (actif)" : ""}`;
  });
  if (navLines.length > 0) {
    appendSection("Navigation:", navLines, Math.min(420, Math.floor((maxChars - used) * 0.34)));
  }

  const remainingTotal = maxChars - used;
  const blockBudget = clickLines.length > 0 ? Math.floor(remainingTotal * 0.56) : remainingTotal;
  appendSection("Blocs:", blockLines, blockBudget);
  appendSection("Cliquables:", clickLines, maxChars - used);

  const out = sections.join("\n\n");
  return out.length > maxChars ? out.slice(0, maxChars - 1) + "…" : out;
}
