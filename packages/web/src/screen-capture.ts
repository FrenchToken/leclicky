// Zero-dependency, iOS-Safari-safe HTML5 Canvas viewport screenshotter for OpenAI Realtime Vision.
// Paints the visible DOM (backgrounds, borders, rounded cards, pills, exact wrapped text lines via
// Range.getClientRects, images, and form values) directly onto a <canvas> — zero screen-sharing popup,
// zero SVG <foreignObject> canvas taint on iPhone Safari, and automatic redaction of private/password fields.

import { type ViewportRect, isPrivateOrSensitive } from './dom-snapshot.js';

export interface CapturedScreenImage {
  dataUrl: string;
  width: number;
  height: number;
  bytes: number;
  elapsedMs: number;
  fingerprint: string;
}

export interface ScreenCaptureOptions {
  /** Maximum output width in pixels. Default: 720 (crisp text while staying light for WebRTC). */
  maxWidth?: number;
  /** Maximum dataUrl byte budget for WebRTC DataChannel safety. Default: 52000. */
  maxBytes?: number;
  /** Whether to include the OpenClicky whiteboard if open. Default: true. */
  includeWhiteboard?: boolean;
  /** Whether to include active OpenClicky focus highlights. Default: false. */
  includeMarks?: boolean;
  crop?: ViewportRect;
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD', 'AUDIO', 'VIDEO']);

function isTransparent(color: string | null | undefined): boolean {
  if (!color) return true;
  const c = color.trim().toLowerCase();
  return c === 'transparent' || c === 'rgba(0, 0, 0, 0)' || c === 'rgba(0,0,0,0)';
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, rad);
    return;
  }
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function shouldSkipElement(el: Element, opts: Required<ScreenCaptureOptions>): boolean {
  if (SKIP_TAGS.has(el.tagName)) return true;
  const uiTag = el.getAttribute('data-openclicky-ui');
  if (uiTag) {
    if (uiTag === 'whiteboard' && opts.includeWhiteboard) return false;
    if (uiTag === 'focus-layer' && opts.includeMarks) return false;
    return true;
  }
  return false;
}

function getViewportSize(): { width: number; height: number } {
  const vv = window.visualViewport;
  return {
    width: Math.max(1, Math.round(vv?.width ?? window.innerWidth ?? 1280)),
    height: Math.max(1, Math.round(vv?.height ?? window.innerHeight ?? 800)),
  };
}

/**
 * Renders the currently visible viewport DOM onto an offscreen canvas and encodes a compact JPEG data URL
 * ready for OpenAI Realtime `conversation.item.create` (`input_image`).
 */
export async function captureViewportJpeg(options: ScreenCaptureOptions = {}): Promise<CapturedScreenImage | null> {
  if (typeof document === 'undefined' || typeof window === 'undefined' || !document.body) {
    return null;
  }

  const opts: Required<ScreenCaptureOptions> = {
    maxWidth: options.maxWidth ?? 720,
    maxBytes: options.maxBytes ?? 52_000,
    includeWhiteboard: options.includeWhiteboard ?? true,
    includeMarks: options.includeMarks ?? false,
    crop: options.crop ?? { x: 0, y: 0, ...getViewportSize() },
  };

  const t0 = performance.now();
  const vp = getViewportSize();
  const x = Math.max(0, opts.crop.x), y = Math.max(0, opts.crop.y);
  const width = Math.min(vp.width, opts.crop.x + opts.crop.width) - x;
  const height = Math.min(vp.height, opts.crop.y + opts.crop.height) - y;
  if (width <= 0 || height <= 0) return null;
  const scale = Math.min(1, opts.maxWidth / Math.max(width, height));
  const outW = Math.max(1, Math.round(width * scale));
  const outH = Math.max(1, Math.round(height * scale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.save();
  ctx.scale(scale, scale);
  ctx.translate(-x, -y);

  // Paint page base background
  const htmlBg = window.getComputedStyle(document.documentElement).backgroundColor;
  const bodyBg = window.getComputedStyle(document.body).backgroundColor;
  ctx.fillStyle = !isTransparent(bodyBg) ? bodyBg : !isTransparent(htmlBg) ? htmlBg : '#FAF8F5';
  ctx.fillRect(0, 0, vp.width, vp.height);

  let fingerprintAcc = `${vp.width}x${vp.height}|${Math.round(window.scrollY)}`;
  let nodeBudget = 650;

  const paintNode = (node: Node, inheritedOpacity: number, isInsidePrivate: boolean): void => {
    if (nodeBudget <= 0) return;

    if (node.nodeType === Node.TEXT_NODE) {
      const rawText = node.textContent ?? '';
      if (!rawText.trim()) return;
      const parent = node.parentElement;
      if (!parent) return;

      const cs = window.getComputedStyle(parent);
      const textToDraw = isInsidePrivate ? '••••' : rawText.replace(/\s+/g, ' ');
      const fontWeight = cs.fontWeight || '400';
      const fontSize = Math.max(8, Number.parseFloat(cs.fontSize) || 14);
      const fontFamily = cs.fontFamily || 'system-ui, -apple-system, sans-serif';
      const color = cs.color || '#1C1917';

      ctx.save();
      ctx.globalAlpha = inheritedOpacity;
      ctx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
      ctx.fillStyle = color;
      ctx.textBaseline = 'top';

      try {
        const range = document.createRange();
        range.selectNodeContents(node);
        const rects = range.getClientRects();

        if (rects.length <= 1) {
          const r = rects[0] ?? parent.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && r.bottom >= 0 && r.top <= vp.height && r.right >= 0 && r.left <= vp.width) {
            ctx.fillText(textToDraw.trim(), r.left, r.top + Math.max(0, (r.height - fontSize) * 0.45));
            fingerprintAcc += `|${Math.round(r.left)},${Math.round(r.top)}:${textToDraw.trim().slice(0, 14)}`;
          }
        } else {
          // Multi-line wrapped text: split words across the actual browser line boxes.
          const words = textToDraw.trim().split(' ');
          let wordIdx = 0;
          for (let li = 0; li < rects.length && wordIdx < words.length; li++) {
            const lr = rects[li]!;
            if (lr.bottom < 0 || lr.top > vp.height || lr.width <= 1) continue;
            let line = words[wordIdx++]!;
            while (wordIdx < words.length) {
              const candidate = `${line} ${words[wordIdx]!}`;
              if (ctx.measureText(candidate).width <= lr.width + 6 || li === rects.length - 1) {
                line = candidate;
                wordIdx++;
              } else {
                break;
              }
            }
            ctx.fillText(line, lr.left, lr.top + Math.max(0, (lr.height - fontSize) * 0.45));
          }
          fingerprintAcc += `|ml:${textToDraw.trim().slice(0, 14)}`;
        }
      } catch {
        // Fallback if Range fails on detached/edge node
        const pr = parent.getBoundingClientRect();
        if (pr.bottom >= 0 && pr.top <= vp.height) {
          ctx.fillText(textToDraw.trim().slice(0, 80), pr.left + 4, pr.top + 4);
        }
      }
      ctx.restore();
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (shouldSkipElement(el, opts)) return;
    if ((el as HTMLElement).hidden) return;

    const cs = window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return;
    const opacity = Number.parseFloat(cs.opacity);
    if (Number.isFinite(opacity) && opacity <= 0.02) return;
    const nextOpacity = inheritedOpacity * (Number.isFinite(opacity) ? opacity : 1);

    const rect = el.getBoundingClientRect();
    // Skip elements completely outside the viewport (unless fixed/overflow-visible container with children in view)
    const isRootContainer = el === document.body || el.tagName === 'MAIN' || el.tagName === 'SECTION';
    if (
      !isRootContainer &&
      rect.width <= 0 &&
      rect.height <= 0 &&
      cs.overflow === 'hidden'
    ) {
      return;
    }
    if (
      !isRootContainer &&
      rect.width > 0 &&
      rect.height > 0 &&
      (rect.bottom < -4 || rect.top > vp.height + 4 || rect.right < -4 || rect.left > vp.width + 4)
    ) {
      return;
    }

    nodeBudget -= 1;
    const priv = isInsidePrivate || isPrivateOrSensitive(el);

    // Draw box background & border
    if (rect.width > 0.5 && rect.height > 0.5) {
      const bg = cs.backgroundColor;
      const borderTopW = Number.parseFloat(cs.borderTopWidth) || 0;
      const borderRightW = Number.parseFloat(cs.borderRightWidth) || 0;
      const borderBottomW = Number.parseFloat(cs.borderBottomWidth) || 0;
      const borderLeftW = Number.parseFloat(cs.borderLeftWidth) || 0;
      const radius = Number.parseFloat(cs.borderTopLeftRadius) || 0;

      ctx.save();
      ctx.globalAlpha = nextOpacity;

      if (!isTransparent(bg)) {
        if (cs.boxShadow && cs.boxShadow !== 'none') {
          ctx.shadowColor = 'rgba(28, 25, 23, 0.08)';
          ctx.shadowBlur = 10;
          ctx.shadowOffsetY = 2;
        }
        drawRoundedRectPath(ctx, rect.left, rect.top, rect.width, rect.height, radius);
        ctx.fillStyle = bg;
        ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
      }

      const uniformBorder =
        borderTopW > 0 &&
        borderTopW === borderRightW &&
        borderTopW === borderBottomW &&
        borderTopW === borderLeftW &&
        !isTransparent(cs.borderTopColor);

      if (uniformBorder) {
        drawRoundedRectPath(
          ctx,
          rect.left + borderTopW / 2,
          rect.top + borderTopW / 2,
          Math.max(0, rect.width - borderTopW),
          Math.max(0, rect.height - borderTopW),
          Math.max(0, radius - borderTopW / 2),
        );
        ctx.strokeStyle = cs.borderTopColor;
        ctx.lineWidth = borderTopW;
        ctx.stroke();
      } else {
        // Draw individual borders (e.g., list row dividers like border-bottom on .med-row)
        if (borderBottomW > 0 && !isTransparent(cs.borderBottomColor)) {
          ctx.beginPath();
          ctx.moveTo(rect.left, rect.bottom - borderBottomW / 2);
          ctx.lineTo(rect.right, rect.bottom - borderBottomW / 2);
          ctx.strokeStyle = cs.borderBottomColor;
          ctx.lineWidth = borderBottomW;
          ctx.stroke();
        }
        if (borderTopW > 0 && !isTransparent(cs.borderTopColor)) {
          ctx.beginPath();
          ctx.moveTo(rect.left, rect.top + borderTopW / 2);
          ctx.lineTo(rect.right, rect.top + borderTopW / 2);
          ctx.strokeStyle = cs.borderTopColor;
          ctx.lineWidth = borderTopW;
          ctx.stroke();
        }
        if (borderRightW > 0 && !isTransparent(cs.borderRightColor)) {
          ctx.beginPath();
          ctx.moveTo(rect.right - borderRightW / 2, rect.top);
          ctx.lineTo(rect.right - borderRightW / 2, rect.bottom);
          ctx.strokeStyle = cs.borderRightColor;
          ctx.lineWidth = borderRightW;
          ctx.stroke();
        }
        if (borderLeftW > 0 && !isTransparent(cs.borderLeftColor)) {
          ctx.beginPath();
          ctx.moveTo(rect.left + borderLeftW / 2, rect.top);
          ctx.lineTo(rect.left + borderLeftW / 2, rect.bottom);
          ctx.strokeStyle = cs.borderLeftColor;
          ctx.lineWidth = borderLeftW;
          ctx.stroke();
        }
      }

      // Draw same-origin <img> safely
      if (el.tagName === 'IMG') {
        const img = el as HTMLImageElement;
        if (img.complete && img.naturalWidth > 0 && !priv) {
          try {
            ctx.drawImage(img, rect.left, rect.top, rect.width, rect.height);
          } catch {
            // Skip cross-origin images to avoid tainting canvas
          }
        }
      }

      // Draw input/textarea text values (redacting passwords/private fields)
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        const input = el as HTMLInputElement | HTMLTextAreaElement;
        const val = priv ? (input.value ? '••••••' : '') : input.value || input.placeholder || '';
        if (val) {
          const fs = Math.max(10, Number.parseFloat(cs.fontSize) || 14);
          ctx.font = `${cs.fontWeight || '400'} ${fs}px ${cs.fontFamily || 'system-ui, sans-serif'}`;
          ctx.fillStyle = input.value ? cs.color || '#1C1917' : '#A8A29E';
          ctx.textBaseline = 'middle';
          ctx.fillText(val.slice(0, 60), rect.left + 10, rect.top + rect.height / 2);
        }
      }

      ctx.restore();
    }

    // Recurse into children (skip internal SVG sub-nodes; draw clean SVG indicator box if large)
    if (el.tagName.toLowerCase() === 'svg') {
      return;
    }

    const clipOverflow = cs.overflow === 'hidden' || cs.overflowY === 'auto' || cs.overflowY === 'scroll';
    if (clipOverflow && rect.width > 0 && rect.height > 0 && el !== document.body) {
      ctx.save();
      drawRoundedRectPath(ctx, rect.left, rect.top, rect.width, rect.height, Number.parseFloat(cs.borderTopLeftRadius) || 0);
      ctx.clip();
      for (const child of el.childNodes) {
        paintNode(child, nextOpacity, priv);
      }
      ctx.restore();
    } else {
      for (const child of el.childNodes) {
        paintNode(child, nextOpacity, priv);
      }
    }
  };

  paintNode(document.body, 1, false);
  ctx.restore();

  const dataUrl = await encodeCanvasJpeg(canvas, opts.maxBytes);
  if (!dataUrl) return null;

  // Fast FNV-1a fingerprint so callers can skip pushing identical frames
  let hash = 2166136261;
  for (let i = 0; i < fingerprintAcc.length; i++) {
    hash ^= fingerprintAcc.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }

  return {
    dataUrl,
    width: outW,
    height: outH,
    bytes: dataUrl.length,
    elapsedMs: Math.round(performance.now() - t0),
    fingerprint: (hash >>> 0).toString(36),
  };
}


export async function encodeCanvasJpeg(canvas: HTMLCanvasElement, maxBytes = 50_000, quality = 0.58): Promise<string | undefined> {
  return (await encodeCanvasJpegWithBlob(canvas, maxBytes, quality))?.dataUrl;
}

/** One JPEG encode supplies both the upload and its data URL. The budget includes base64 overhead. */
export async function encodeCanvasJpegWithBlob(canvas: HTMLCanvasElement, maxBytes: number, quality: number):
  Promise<{ dataUrl: string; blob: Blob } | undefined> {
  try {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!blob || 4 * Math.ceil(blob.size / 3) + 23 > maxBytes) return;
    const dataUrl = await new Promise<string | undefined>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : undefined);
      reader.onerror = () => resolve(undefined);
      reader.onabort = () => resolve(undefined);
      reader.readAsDataURL(blob);
    });
    if (dataUrl && dataUrl.length <= maxBytes) return { dataUrl, blob };
  } catch {
    return;
  }
}
