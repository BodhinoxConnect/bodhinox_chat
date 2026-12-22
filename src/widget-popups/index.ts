// v2.2-f: website pop-ups (built into public/widget/popups-v1.js by scripts/build-widget.cjs; relative imports only). The chat
// loader adds this script when the widget has pop-ups. It shows at most one per page load: after some seconds, after
// scrolling, or when the mouse leaves the page. "Get it on WhatsApp" asks the app for a single-use code and opens the
// visitor's own WhatsApp with it; nothing is sent to anyone from here. A pop-up shows once per visit, and one that was closed or
// used stays away for its own number of days; where the browser blocks storage there is none. No cookies, no third-party
// requests. Any failure shows nothing and never throws into the host page.
import { dayKey } from '../lib/webchat/display-rules';
import { popupHere, popupTrigger, withinDays, type PublicPopup } from '../lib/webchat/popups';
import { isWidgetKey, scriptOrigin } from '../widget-loader/config';
import { isWhatsAppUrl, parsePopupsConfig, type PopupsConfig } from './config';
import { createPopup, type PopupDom } from './dom';

interface Chat { on?(event: string, handler: () => void): unknown }
const EXIT_ARM_MS = 2000;

(function start() {
  try {
    const win = window as Window & { BodhinoxChat?: Chat; __bodhinoxPopups?: 1 };
    if (win.__bodhinoxPopups) return;
    win.__bodhinoxPopups = 1;
    const doc = document;
    const script = (doc.currentScript as HTMLScriptElement | null) || doc.querySelector<HTMLScriptElement>('script[src$="/widget/popups-v1.js"]');
    if (!script) return;
    const key = script.getAttribute('data-bodhinox-widget');
    const appOrigin = scriptOrigin(script.src);
    if (!isWidgetKey(key) || !appOrigin) return;
    const api = `${appOrigin}/api/public/webchat/${key}/popups`;
    const path = location.pathname || '/';
    const matches = (query: string) => { try { return win.matchMedia(query).matches; } catch { return false; } };
    const mobile = matches('(max-width: 640px)');
    const today = () => dayKey(new Date());
    const flag = (popup: PublicPopup) => `bodhinox-popup:${popup.id}`;

    let dom: PopupDom | null = null;
    let done = false;
    const stops: (() => void)[] = [];
    // The chat may have opened before this script arrived: by the page address, or by a click that moved the focus into it.
    let chatOpen = location.hash === '#bodhinox-chat=open' || !!doc.activeElement?.hasAttribute('data-bodhinox-chat-host');

    const remove = () => {
      dom?.remove();
      dom = null;
      doc.removeEventListener('keydown', onKey);
    };
    const finish = (popup: PublicPopup) => {
      try { localStorage.setItem(flag(popup), today()); } catch { /* the session flag keeps it away for this visit */ }
      remove();
    };
    let current: PublicPopup | null = null;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && current) finish(current); };

    /** Runs a listener of ours without ever throwing into the host page. */
    const safe = <T extends unknown[]>(run: (...args: T) => void) => (...args: T) => { try { run(...args); } catch { /* shows nothing */ } };

    const claim = (popup: PublicPopup, phone: string) => {
      // Opened inside the click, or the browser blocks it; sent on only to WhatsApp.
      const tab = win.open('', '_blank');
      if (tab) tab.opener = null;
      dom?.busy(true);
      fetch(`${api}/${popup.id}/code`, { method: 'POST', mode: 'cors', credentials: 'omit', headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify(phone.trim() ? { path, phone } : { path }) })
        .then((res) => (res.status === 201 ? res.json() : null))
        .then((body: { url?: unknown } | null) => {
          const url = body?.url;
          if (!isWhatsAppUrl(url)) throw 0;
          // No tab (an in-app browser): this page goes to WhatsApp instead.
          (tab || win).location.href = url;
          finish(popup);
        })
        .catch(() => {
          tab?.close();
          dom?.busy(false);
          dom?.failed();
        });
    };

    const show = (popup: PublicPopup, config: PopupsConfig) => {
      if (done || chatOpen) return;
      try { sessionStorage.setItem(flag(popup), '1'); } catch { return; }
      done = true;
      stops.forEach((stop) => stop());
      current = popup;
      dom = createPopup(doc, win, popup, config, { close: safe(() => finish(popup)), use: safe((phone: string) => claim(popup, phone)) });
      if (dom) doc.addEventListener('keydown', onKey);
    };

    const listen = (target: Window | Document, name: string, run: (event: MouseEvent) => void) => {
      const handler = safe(run) as EventListener;
      target.addEventListener(name, handler, { passive: true });
      stops.push(() => target.removeEventListener(name, handler));
    };
    const later = (ms: number, run: () => void) => {
      const timer = setTimeout(safe(run), ms);
      stops.push(() => clearTimeout(timer));
    };

    const arm = (config: PopupsConfig) => {
      for (const popup of config.popups) {
        if (done) return;
        if (!popupHere(popup, { path, mobile })) continue;
        // Blocked storage throws here, which leaves every pop-up out.
        if (sessionStorage.getItem(flag(popup)) || withinDays(localStorage.getItem(flag(popup)), today(), popup.repeat_days)) continue;
        const { seconds, scroll, exit } = popupTrigger(popup);
        if (seconds) later(seconds * 1000, () => show(popup, config));
        if (exit && matches('(hover: hover) and (pointer: fine)')) later(EXIT_ARM_MS, () => listen(doc, 'mouseout', (event) => {
          if (!event.relatedTarget && event.clientY <= 0) show(popup, config);
        }));
        if (scroll) {
          const check = () => {
            if ((win.scrollY + win.innerHeight) / doc.documentElement.scrollHeight * 100 >= scroll) show(popup, config);
          };
          listen(win, 'scroll', check);
          // A page too short to scroll is there already; its height is only known once it has loaded.
          if (doc.readyState === 'complete') check();
          else listen(win, 'load', check);
        }
      }
    };

    win.BodhinoxChat?.on?.('open', () => { chatOpen = true; remove(); });
    win.BodhinoxChat?.on?.('close', () => { chatOpen = false; });

    fetch(api, { mode: 'cors', credentials: 'omit' })
      .then((res) => (res.status === 200 ? res.json() : null))
      .then((body) => {
        const config = parsePopupsConfig(body);
        if (config) arm(config);
      })
      .catch(() => { /* network, CORS or blocked storage: no pop-up */ });
  } catch {
    /* never throw into the host page */
  }
})();
