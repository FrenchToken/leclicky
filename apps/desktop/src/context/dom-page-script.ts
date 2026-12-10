// JavaScript evaluated inside the guided Chrome page (Runtime.evaluate, returnByValue).
// Kept as plain strings so no bundler helper can leak into the page.
// Elements of each snapshot are kept in a page-side Map under a Symbol.for key, so recheck can
// re-query a node by ref without tagging the page DOM. The last 16 snapshots are kept (same as the provider).

export const MAX_DOM_NODES = 400;
export const MAX_NODE_TEXT = 120;

export interface PageGeometry {
  dpr: number;
  vv: { offsetLeft: number; offsetTop: number; scale: number; width: number; height: number };
  outerWidth: number; outerHeight: number; innerWidth: number; innerHeight: number;
  scrollX: number; scrollY: number;
}

export interface PageNode {
  i: number;               // index in the page-side array (nodeRef = "n" + i)
  role: string; tag: string; text: string;
  x: number; y: number; w: number; h: number;
  interactive: boolean;
}

export interface PageCapture extends PageGeometry {
  url: string; title: string; hasFocus: boolean;
  nodes: PageNode[];
  truncated: boolean;
}

export interface PageRecheck extends PageGeometry {
  found: boolean;
  x?: number; y?: number; w?: number; h?: number;
}

const GEOMETRY_JS = `
  function __ocGeometry() {
    var vv = window.visualViewport;
    return {
      dpr: window.devicePixelRatio,
      vv: vv ? { offsetLeft: vv.offsetLeft, offsetTop: vv.offsetTop, scale: vv.scale, width: vv.width, height: vv.height }
             : { offsetLeft: 0, offsetTop: 0, scale: 1, width: window.innerWidth, height: window.innerHeight },
      outerWidth: window.outerWidth, outerHeight: window.outerHeight,
      innerWidth: window.innerWidth, innerHeight: window.innerHeight,
      scrollX: window.scrollX, scrollY: window.scrollY
    };
  }`;

/** Full capture: geometry + up to `max` interactive/text nodes visible in the viewport. */
export function captureExpression(key: string, max = MAX_DOM_NODES): string {
  return `(function () {
  ${GEOMETRY_JS}
  var KEY = ${JSON.stringify(key)}, MAX = ${Math.max(0, Math.floor(max))}, MAXTEXT = ${MAX_NODE_TEXT};
  var store = window[Symbol.for('openclicky.nodes')];
  if (!store) { store = new Map(); Object.defineProperty(window, Symbol.for('openclicky.nodes'), { value: store, enumerable: false }); }
  var INTERACTIVE_TAGS = { A: 1, BUTTON: 1, INPUT: 1, SELECT: 1, TEXTAREA: 1, SUMMARY: 1, OPTION: 1 };
  var INTERACTIVE_ROLES = { button: 1, link: 1, checkbox: 1, radio: 1, tab: 1, menuitem: 1, switch: 1, option: 1, textbox: 1, combobox: 1, slider: 1, searchbox: 1 };
  var TEXT_TAGS = { P: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, LI: 1, TD: 1, TH: 1, LABEL: 1, SPAN: 1, CODE: 1, PRE: 1,
    FIGCAPTION: 1, BLOCKQUOTE: 1, DT: 1, DD: 1, EM: 1, STRONG: 1, B: 1, I: 1, SMALL: 1, DIV: 1, CAPTION: 1, LEGEND: 1, SUP: 1, SUB: 1, MATH: 1, MI: 1, MN: 1, MO: 1 };
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, META: 1, LINK: 1, SVG: 1 };
  var vw = window.innerWidth, vh = window.innerHeight;
  function clean(s) { return String(s || '').replace(/\\s+/g, ' ').trim(); }
  function redact(s) {
    return s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}/g, '[email]')
            .replace(/\\b(?:sk|pk|rk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{12,}\\b/g, '[key]')
            .replace(/\\b[A-Za-z0-9_-]{32,}\\b/g, '[key]');
  }
  function cut(s) { s = redact(clean(s)); return s.length > MAXTEXT ? s.slice(0, MAXTEXT - 1) + '…' : s; }
  function isInteractive(el) {
    if (INTERACTIVE_TAGS[el.tagName]) {
      if (el.tagName === 'A' && !el.hasAttribute('href')) return false;
      if (el.tagName === 'INPUT' && el.type === 'hidden') return false;
      return true;
    }
    var r = el.getAttribute('role');
    if (r && INTERACTIVE_ROLES[r]) return true;
    if (el.hasAttribute('onclick')) return true;
    if (el.isContentEditable && el.getAttribute('contenteditable') !== null) return true;
    var ti = el.getAttribute('tabindex');
    return ti !== null && Number(ti) >= 0;
  }
  function implicitRole(el) {
    var r = el.getAttribute('role'); if (r) return r;
    var t = el.tagName;
    if (t === 'A') return 'link';
    if (t === 'BUTTON' || t === 'SUMMARY') return 'button';
    if (t === 'SELECT') return 'combobox';
    if (t === 'TEXTAREA') return 'textbox';
    if (t === 'OPTION') return 'option';
    if (t === 'INPUT') {
      var ty = (el.type || 'text').toLowerCase();
      if (ty === 'button' || ty === 'submit' || ty === 'reset' || ty === 'image') return 'button';
      if (ty === 'checkbox' || ty === 'radio' || ty === 'range') return ty === 'range' ? 'slider' : ty;
      if (ty === 'search') return 'searchbox';
      return 'textbox';
    }
    if (/^H[1-6]$/.test(t)) return 'heading';
    if (t === 'LI') return 'listitem';
    if (t === 'P') return 'paragraph';
    if (t === 'CODE' || t === 'PRE') return 'code';
    if (t === 'TD') return 'cell';
    if (t === 'TH') return 'columnheader';
    if (t === 'LABEL') return 'label';
    if (t === 'IMG') return 'img';
    if (t === 'MATH') return 'math';
    return 'text';
  }
  function labelledBy(el) {
    var ids = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean);
    return ids.map(function (id) { var n = document.getElementById(id); return n ? n.innerText || n.textContent : ''; }).join(' ');
  }
  function accessibleName(el) {
    var n = clean(el.getAttribute('aria-label')); if (n) return n;
    n = clean(labelledBy(el)); if (n) return n;
    if (el.tagName === 'INPUT') {
      var ty = (el.type || '').toLowerCase();
      if (ty === 'button' || ty === 'submit' || ty === 'reset') return clean(el.value);
      if (el.labels && el.labels.length) { n = clean(el.labels[0].innerText); if (n) return n; }
      return clean(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name'));
    }
    if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
      if (el.labels && el.labels.length) { n = clean(el.labels[0].innerText); if (n) return n; }
      return clean(el.getAttribute('placeholder') || el.getAttribute('title'));
    }
    n = clean(el.innerText); if (n) return n;
    var img = el.querySelector && el.querySelector('img[alt]');
    return clean(el.getAttribute('title') || (img ? img.getAttribute('alt') : ''));
  }
  function ownText(el) {
    var s = '';
    for (var c = el.firstChild; c; c = c.nextSibling) if (c.nodeType === 3) s += c.nodeValue;
    return clean(s);
  }
  function visible(el) {
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    return true;
  }
  function onScreen(r) { return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < vw && r.top < vh; }
  function hasInteractiveAncestor(el) {
    for (var p = el.parentElement; p; p = p.parentElement) if (isInteractive(p)) return true;
    return false;
  }
  var inter = [], text = [], order = 0, truncated = false;
  var walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT, {
    acceptNode: function (el) { return SKIP_TAGS[el.tagName] ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT; }
  });
  for (var el = walker.currentNode; el; el = walker.nextNode()) {
    if (el.nodeType !== 1 || el === document.body) continue;
    var interactive = isInteractive(el);
    var isText = !interactive && !!TEXT_TAGS[el.tagName] && ownText(el).length > 0 && !hasInteractiveAncestor(el);
    if (!interactive && !isText) continue;
    if (!visible(el)) continue;
    var rect;
    if (isText) {
      var range = document.createRange(); range.selectNodeContents(el); rect = range.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) rect = el.getBoundingClientRect();
    } else rect = el.getBoundingClientRect();
    if (!onScreen(rect)) continue;
    var label = interactive ? accessibleName(el) : clean(el.innerText || el.textContent);
    if (!label && !interactive) continue;
    var entry = { el: el, isText: isText, order: order++, role: implicitRole(el), tag: el.tagName.toLowerCase(), text: cut(label),
      x: rect.left, y: rect.top, w: rect.width, h: rect.height, interactive: interactive };
    (interactive ? inter : text).push(entry);
  }
  var picked = inter.slice(0, MAX);
  if (picked.length < MAX) picked = picked.concat(text.slice(0, MAX - picked.length));
  truncated = inter.length + text.length > picked.length;
  picked.sort(function (a, b) { return a.order - b.order; });
  var els = [];
  var nodes = picked.map(function (e, i) { els.push([e.el, e.isText]); return { i: i, role: e.role, tag: e.tag, text: e.text, x: e.x, y: e.y, w: e.w, h: e.h, interactive: e.interactive }; });
  store.set(KEY, els);
  while (store.size > 16) store.delete(store.keys().next().value);
  var g = __ocGeometry();
  g.url = location.href; g.title = document.title; g.hasFocus = document.hasFocus();
  g.nodes = nodes; g.truncated = truncated;
  return g;
})()`;
}

/** Re-queries one node of a stored snapshot (pre-draw recheck). */
export function recheckExpression(key: string, index: number): string {
  return `(function () {
  ${GEOMETRY_JS}
  var g = __ocGeometry();
  var store = window[Symbol.for('openclicky.nodes')];
  var els = store && store.get(${JSON.stringify(key)});
  var pair = els && els[${Math.floor(index)}];
  var el = pair && pair[0];
  if (!el || !el.isConnected || (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true }))) { g.found = false; return g; }
  var r;
  if (pair[1]) { var range = document.createRange(); range.selectNodeContents(el); r = range.getBoundingClientRect(); if (!(r.width > 0 && r.height > 0)) r = el.getBoundingClientRect(); }
  else r = el.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0)) { g.found = false; return g; }
  g.found = true; g.x = r.left; g.y = r.top; g.w = r.width; g.h = r.height;
  return g;
})()`;
}

/** Cheap geometry probe (invalidation checks). */
export const GEOMETRY_EXPRESSION = `(function () { ${GEOMETRY_JS} return __ocGeometry(); })()`;

export const HAS_FOCUS_EXPRESSION = 'document.hasFocus() && document.visibilityState === "visible"';
