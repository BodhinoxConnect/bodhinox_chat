// v1.2-w4 loader: the launcher and the chat iframe, inside one closed shadow root. Every node is made
// with createElement / createElementNS and text goes in through textContent (no innerHTML, no eval).

import type { LauncherLook } from './config';
import { LAUNCHER_PATHS } from './icons';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MOBILE_QUERY = '(max-width: 640px)';

const STYLE = `
:host{all:initial}
.l{position:fixed;right:20px;bottom:20px;z-index:2147483000;width:56px;height:56px;border-radius:50%;border:0;padding:0;margin:0;
cursor:pointer;background:#111827;color:#fff;display:flex;align-items:center;justify-content:center;
box-shadow:0 6px 20px rgba(0,0,0,.22);transition:transform .15s ease}
.l:hover{transform:scale(1.05)}
.l:focus-visible{outline:3px solid #2563eb;outline-offset:3px}
.l svg{width:26px;height:26px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.l img{width:56px;height:56px;border-radius:50%;object-fit:cover}
.b{position:absolute;top:-4px;right:-4px;min-width:20px;height:20px;padding:0 5px;box-sizing:border-box;border-radius:10px;
background:#dc2626;color:#fff;font:600 11px/20px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;text-align:center}
.b[hidden]{display:none}
.f{position:fixed;right:20px;bottom:90px;z-index:2147483000;width:380px;height:min(640px,calc(100vh - 110px));max-width:calc(100vw - 40px);
border:0;border-radius:16px;background:#fff;box-shadow:0 12px 40px rgba(0,0,0,.25);overflow:hidden;color-scheme:normal}
.f[hidden]{display:none}
.f.m{inset:0;right:0;bottom:0;width:100%;max-width:100%;height:100dvh;border-radius:0}
.l.h{display:none}
@media (prefers-reduced-motion:reduce){.l{transition:none}.l:hover{transform:none}}
`;

export interface WidgetDom {
  launcher: HTMLButtonElement;
  setUnread(count: number, label: string): void;
  setLabel(label: string, expanded: boolean): void;
  ensureFrame(): HTMLIFrameElement;
  frame(): HTMLIFrameElement | null;
  show(open: boolean): void;
  isMobile(): boolean;
  remove(): void;
}

function icon(doc: Document, name: LauncherLook['icon']): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', LAUNCHER_PATHS[name]);
  svg.appendChild(path);
  return svg;
}

/** `look.image` is the picture's full address here; when it cannot load (a strict img-src, a deleted file) the icon shows. */
export function createDom(doc: Document, win: Window, frameSrc: string, title: string, onLauncher: () => void, look: LauncherLook): WidgetDom {
  const host = doc.createElement('div');
  host.setAttribute('data-bodhinox-chat', '');
  const root = host.attachShadow({ mode: 'closed' });
  const style = doc.createElement('style');
  style.textContent = STYLE;
  root.appendChild(style);

  const launcher = doc.createElement('button');
  launcher.type = 'button';
  launcher.className = 'l';
  launcher.setAttribute('aria-expanded', 'false');
  if (look.color && look.onColor) {
    launcher.style.background = look.color;
    launcher.style.color = look.onColor;
  }
  if (look.image) {
    const image = doc.createElement('img');
    image.alt = '';
    image.referrerPolicy = 'no-referrer';
    image.addEventListener('error', () => image.replaceWith(icon(doc, look.icon)), { once: true });
    image.src = look.image;
    launcher.appendChild(image);
  } else {
    launcher.appendChild(icon(doc, look.icon));
  }
  const badge = doc.createElement('span');
  badge.className = 'b';
  badge.hidden = true;
  badge.setAttribute('aria-hidden', 'true');
  launcher.appendChild(badge);
  launcher.addEventListener('click', onLauncher);
  root.appendChild(launcher);

  let iframe: HTMLIFrameElement | null = null;
  const html = doc.documentElement;
  let savedOverflow: string | null = null;
  const mobile = () => {
    try {
      return typeof win.matchMedia === 'function' && win.matchMedia(MOBILE_QUERY).matches;
    } catch {
      return false;
    }
  };
  const lockScroll = (lock: boolean) => {
    if (lock && savedOverflow === null) {
      savedOverflow = html.style.overflow;
      html.style.overflow = 'hidden';
    } else if (!lock && savedOverflow !== null) {
      html.style.overflow = savedOverflow;
      savedOverflow = null;
    }
  };

  const mount = () => doc.body.appendChild(host);
  if (doc.body) mount();
  else doc.addEventListener('DOMContentLoaded', mount, { once: true });

  return {
    launcher,
    setUnread(count, label) {
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.hidden = count <= 0;
      if (count > 0) launcher.setAttribute('aria-label', label);
    },
    setLabel(label, expanded) {
      launcher.setAttribute('aria-label', label);
      launcher.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    },
    ensureFrame() {
      if (iframe) return iframe;
      iframe = doc.createElement('iframe');
      iframe.className = 'f';
      iframe.hidden = true;
      iframe.title = title;
      iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox');
      iframe.setAttribute('allow', '');
      iframe.setAttribute('referrerpolicy', 'no-referrer');
      iframe.src = frameSrc;
      root.insertBefore(iframe, launcher);
      return iframe;
    },
    frame: () => iframe,
    show(open) {
      const small = mobile();
      if (iframe) {
        iframe.hidden = !open;
        iframe.classList.toggle('m', small);
      }
      launcher.classList.toggle('h', open && small);
      lockScroll(open && small);
    },
    isMobile: mobile,
    remove() {
      lockScroll(false);
      host.remove();
      iframe = null;
    },
  };
}
