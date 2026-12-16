// v1.2-w4 loader: the launcher and the chat iframe, inside one closed shadow root. Every node is made
// with createElement / createElementNS and text goes in through textContent (no innerHTML, no eval).

import type { LauncherLook } from './config';
import { LAUNCHER_PATHS } from './icons';
import type { Side } from '../lib/webchat/display-rules';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MOBILE_QUERY = '(max-width: 640px)';

// v1.2-w7: place() sets --x/--y (the offsets) and --l/--r (the chosen side gets --x, the other 'auto') on the host.
const STYLE = `
:host{all:initial}
.l{position:fixed;left:var(--l,auto);right:var(--r,20px);bottom:var(--y,20px);z-index:2147483000;width:56px;height:56px;border-radius:50%;border:0;padding:0;margin:0;
cursor:pointer;background:#111827;color:#fff;display:flex;align-items:center;justify-content:center;
box-shadow:0 6px 20px rgba(0,0,0,.22);transition:transform .15s ease}
.l:hover{transform:scale(1.05)}
.l:focus-visible{outline:3px solid #2563eb;outline-offset:3px}
.l svg{width:26px;height:26px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.l img{width:56px;height:56px;border-radius:50%;object-fit:cover}
.b{position:absolute;top:-4px;right:-4px;min-width:20px;height:20px;padding:0 5px;box-sizing:border-box;border-radius:10px;
background:#dc2626;color:#fff;font:600 11px/20px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;text-align:center}
.b[hidden]{display:none}
.f{position:fixed;left:var(--l,auto);right:var(--r,20px);bottom:calc(var(--y,20px) + 70px);z-index:2147483000;width:380px;height:min(640px,calc(100vh - 90px - var(--y,20px)));max-width:calc(100vw - 40px);
border:0;border-radius:16px;background:#fff;box-shadow:0 12px 40px rgba(0,0,0,.25);overflow:hidden;color-scheme:normal}
.f[hidden]{display:none}
.f.m{inset:0;right:0;bottom:0;width:100%;max-width:100%;height:100dvh;border-radius:0}
.l.h,.l.n{display:none}
.t{position:fixed;left:var(--l,auto);right:var(--r,20px);bottom:calc(var(--y,20px) + 70px);z-index:2147483000;display:flex;align-items:flex-start;
box-sizing:border-box;max-width:min(260px,calc(100vw - 20px - var(--x,20px)));border-radius:14px;background:#fff;color:#111827;box-shadow:0 6px 20px rgba(0,0,0,.22)}
.t button{border:0;margin:0;background:none;color:inherit;cursor:pointer;border-radius:14px;text-align:start;overflow-wrap:anywhere;
padding:12px 0 12px 14px;font:14px/20px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
.t .tx{flex:none;width:36px;padding:12px 0;text-align:center;color:#4b5563}
.t button:focus-visible{outline:3px solid #2563eb;outline-offset:-3px}
@media (prefers-reduced-motion:reduce){.l{transition:none}.l:hover{transform:none}}
`;

export interface WidgetDom {
  /** The element on the host page. */
  host: HTMLElement;
  launcher: HTMLButtonElement;
  setUnread(count: number, label: string): void;
  setLabel(label: string, expanded: boolean): void;
  ensureFrame(): HTMLIFrameElement;
  frame(): HTMLIFrameElement | null;
  show(open: boolean): void;
  isMobile(): boolean;
  place(side: Side, x: number, y: number): void;
  /** Hides everything (the display rules do not want the widget on this page). */
  setHidden(hidden: boolean): void;
  hideLauncher(hidden: boolean): void;
  /** Shows the teaser bubble above the launcher, or removes it (null). */
  teaser(show: { text: string; dismissLabel: string; onOpen(): void; onDismiss(): void } | null): void;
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
  // Not data-bodhinox-chat: that is for the page's own buttons, and the site may style it.
  host.setAttribute('data-bodhinox-chat-host', '');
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
  let bubble: HTMLElement | null = null;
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
    host,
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
    place(side, x, y) {
      const vars = { x: `${x}px`, y: `${y}px`, l: side === 'left' ? `${x}px` : 'auto', r: side === 'left' ? 'auto' : `${x}px` };
      for (const [name, value] of Object.entries(vars)) host.style.setProperty(`--${name}`, value);
    },
    setHidden(hidden) {
      host.style.display = hidden ? 'none' : '';
    },
    hideLauncher(hidden) {
      launcher.classList.toggle('n', hidden);
    },
    teaser(show) {
      if (bubble) bubble.remove();
      bubble = null;
      if (!show) return;
      bubble = doc.createElement('div');
      bubble.className = 't';
      const add = (text: string, onClick: () => void) => {
        const button = doc.createElement('button');
        button.type = 'button';
        button.textContent = text;
        button.addEventListener('click', onClick);
        bubble!.appendChild(button);
        return button;
      };
      add(show.text, show.onOpen);
      const dismiss = add('\u00d7', show.onDismiss);
      dismiss.className = 'tx';
      dismiss.setAttribute('aria-label', show.dismissLabel);
      root.insertBefore(bubble, launcher);
    },
    remove() {
      lockScroll(false);
      host.remove();
      iframe = null;
    },
  };
}
