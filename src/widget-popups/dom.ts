// v2.2-f pop-up script: one card in its own closed shadow root. Every node is made with createElement and text goes in through
// textContent. The styles are an adopted style sheet, which a site's strict style-src allows, or a <style> element in an
// older browser. Without its styles the card would push the page around, so then it is removed.
import type { PublicPopup } from '../lib/webchat/popups';
import type { PopupsConfig } from './config';

// .c.w stands 96px above the bottom, so it may be 108px less than the screen: higher and its close button would be off the screen.
// dvh leaves out a phone's browser bars; a browser without it keeps the vh line before it.
const STYLE = `
:host{all:initial}
.o{position:fixed;inset:0;z-index:2147483001;background:rgba(17,24,39,.5);animation:f .2s ease}
.c{position:fixed;z-index:2147483002;box-sizing:border-box;width:360px;max-width:calc(100vw - 24px);max-height:calc(100vh - 24px);max-height:calc(100dvh - 24px);overflow:auto;padding:24px;
border-radius:16px;background:#fff;color:#111827;box-shadow:0 12px 40px rgba(0,0,0,.25);font:15px/22px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
overflow-wrap:anywhere;white-space:pre-line;animation:f .2s ease}
.c.m{inset:0;margin:auto;height:fit-content;text-align:center}
.c.w{right:20px;bottom:96px;max-height:calc(100vh - 108px);max-height:calc(100dvh - 108px)}
h2{margin:0;padding:0 28px;font-size:20px;line-height:26px;font-weight:700}
.w h2{padding-left:0}
p{margin:8px 0 0}
.b{display:inline-block;margin-top:14px;padding:8px 16px;border:2px dashed currentColor;border-radius:10px;font-weight:700;letter-spacing:.04em}
label{display:block;margin-top:14px;font-size:13px;text-align:start}
input{display:block;box-sizing:border-box;width:100%;margin-top:4px;padding:10px 12px;border:1px solid #6b7280;border-radius:10px;background:#fff;color:#111827;font:inherit;font-size:16px}
button{border:0;margin:0;cursor:pointer;font:inherit}
.g{display:block;width:100%;margin-top:16px;padding:12px 16px;border-radius:999px;background:#075e54;color:#fff;font-weight:600}
.g[disabled]{opacity:.6;cursor:default}
.x{position:absolute;top:10px;right:10px;width:36px;height:36px;padding:0;border-radius:50%;background:none;color:#4b5563;font-size:22px;line-height:36px;text-align:center}
.s{font-size:12px;line-height:17px;color:#4b5563}
.e{color:#b91c1c}
button:focus-visible,input:focus-visible{outline:3px solid #2563eb;outline-offset:2px}
@keyframes f{from{opacity:0}}
@media (max-width:640px){.c.w{left:12px;right:12px;width:auto}}
@media (prefers-reduced-motion:reduce){.o,.c{animation:none}}
`;

export interface PopupDom {
  /** While a code is being made the button cannot be pressed again. */
  busy(on: boolean): void;
  /** Shows the "try again" text under the button. */
  failed(): void;
  remove(): void;
}

function addStyles(doc: Document, win: Window, root: ShadowRoot): void {
  try {
    const sheet = new (win as Window & typeof globalThis).CSSStyleSheet();
    sheet.replaceSync(STYLE);
    root.adoptedStyleSheets = [sheet];
  } catch {
    const style = doc.createElement('style');
    style.textContent = STYLE;
    root.appendChild(style);
  }
}

/** Null when the site's rules kept the styles out. The focus stays where it is. */
export function createPopup(doc: Document, win: Window, popup: PublicPopup, { labels, color, onColor }: PopupsConfig,
  on: { close(): void; use(phone: string): void }): PopupDom | null {
  const host = doc.createElement('div');
  host.setAttribute('data-bodhinox-popup-host', '');
  const root = host.attachShadow({ mode: 'closed' });
  addStyles(doc, win, root);
  const add = <K extends keyof HTMLElementTagNameMap>(to: Node, tag: K, className: string, text = ''): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    node.className = className;
    node.textContent = text;
    to.appendChild(node);
    return node;
  };
  const corner = popup.kind === 'welcome';
  if (!corner) add(root, 'div', 'o').addEventListener('click', on.close);
  const card = add(root, 'div', corner ? 'c w' : 'c m');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', popup.headline);
  add(card, 'h2', '', popup.headline);
  if (popup.body) add(card, 'p', '', popup.body);
  if (popup.badge) add(card, 'div', 'b', popup.badge);
  let input: HTMLInputElement | null = null;
  if (popup.phone) {
    input = add(add(card, 'label', '', labels.phone), 'input', '');
    input.type = 'tel';
    input.autocomplete = 'tel';
    input.maxLength = 40;
  }
  const button = add(card, 'button', 'g', popup.button);
  button.type = 'button';
  if (color && onColor) {
    button.style.background = color;
    button.style.color = onColor;
  }
  button.addEventListener('click', () => on.use(input ? input.value : ''));
  const problem = add(card, 'p', 'e');
  problem.setAttribute('role', 'alert');
  if (popup.fine_print) add(card, 'p', 's', popup.fine_print);
  const close = add(card, 'button', 'x', '\u00d7');
  close.type = 'button';
  close.setAttribute('aria-label', labels.close);
  close.addEventListener('click', on.close);

  doc.body.appendChild(host);
  if (win.getComputedStyle(card).position !== 'fixed') {
    host.remove();
    return null;
  }
  return {
    busy(next) { button.disabled = next; if (next) problem.textContent = ''; },
    failed() { problem.textContent = labels.retry; },
    remove() { host.remove(); },
  };
}
