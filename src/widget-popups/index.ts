// v2.2-f: website pop-ups (built into public/widget/popups-v1.js by scripts/build-widget.cjs; relative imports only). The chat
// loader adds this script when the widget has pop-ups. It shows at most one per page load: after some seconds, after
// scrolling, or when the mouse leaves the page. "Get it on WhatsApp" asks the app for a single-use code and opens the
// visitor's own WhatsApp with it; nothing is sent to anyone from here. A single-page site changes its path without a load, so
// the page rules are checked again when the path changes. A pop-up shows once per visit, and one that was closed or
// used stays away for its own number of days; where the browser blocks storage there is none. No cookies, no third-party
// requests. Any failure shows nothing and never throws into the host page.
import { dayKey } from '../lib/webchat/display-rules';
import { popupHere, popupTrigger, withinDays, type PublicPopup } from '../lib/webchat/popups';
import { isWidgetKey, scriptOrigin } from '../widget-loader/config';
import { isWhatsAppUrl, parsePopupsConfig, type PopupsConfig } from './config';
import { createPopup, type PopupDom } from './dom';

interface Chat { on?(event: string, handler: () => void): unknown; isOpen?(): boolean }
const EXIT_ARM_MS = 2000;
const RECHECK_MS = 1000;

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
    const page = () => location.pathname || '/';
    const matches = (query: string) => { try { return win.matchMedia(query).matches; } catch { return false; } };
    const mobile = matches('(max-width: 640px)');
    const here = (popup: PublicPopup) => popupHere(popup, { path: page(), mobile });
    const today = () => dayKey(new Date());
    const flag = (popup: PublicPopup) => `bodhinox-popup:${popup.id}`;

    let dom: PopupDom | null = null;
    let done = false;
    /** The pop-ups waiting for their moment on this page, each with what stops its timers and listeners. */
    const armed = new Map<PublicPopup, (() => void)[]>();
    const disarm = (popup: PublicPopup) => {
      armed.get(popup)?.forEach((stop) => stop());
      armed.delete(popup);
    };
    // The chat may have opened before this script arrived.
    let chatOpen = !!win.BodhinoxChat?.isOpen?.();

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
      const path = page();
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
      if (done || chatOpen || !here(popup)) return;
      try { sessionStorage.setItem(flag(popup), '1'); } catch { return; }
      done = true;
      armed.forEach((_, waiting) => disarm(waiting));
      current = popup;
      dom = createPopup(doc, win, popup, config, { close: safe(() => finish(popup)), use: safe((phone: string) => claim(popup, phone)) });
      if (dom) doc.addEventListener('keydown', onKey);
    };

    const listen = (stops: (() => void)[], target: Window | Document, name: string, run: (event: MouseEvent) => void) => {
      const handler = safe(run) as EventListener;
      target.addEventListener(name, handler, { passive: true });
      stops.push(() => target.removeEventListener(name, handler));
    };
    const later = (stops: (() => void)[], ms: number, run: () => void) => {
      const timer = setTimeout(safe(run), ms);
      stops.push(() => clearTimeout(timer));
    };

    const arm = (popup: PublicPopup, config: PopupsConfig) => {
      // Blocked storage throws here, which leaves every pop-up out.
      if (sessionStorage.getItem(flag(popup)) || withinDays(localStorage.getItem(flag(popup)), today(), popup.repeat_days)) return;
      const stops: (() => void)[] = [];
      armed.set(popup, stops);
      const { seconds, scroll, exit } = popupTrigger(popup);
      if (seconds) later(stops, seconds * 1000, () => show(popup, config));
      if (exit && matches('(hover: hover) and (pointer: fine)')) later(stops, EXIT_ARM_MS, () => listen(stops, doc, 'mouseout', (event) => {
        if (!event.relatedTarget && event.clientY <= 0) show(popup, config);
      }));
      if (scroll) {
        const check = () => {
          if ((win.scrollY + win.innerHeight) / doc.documentElement.scrollHeight * 100 >= scroll) show(popup, config);
        };
        listen(stops, win, 'scroll', check);
        // A page too short to scroll is there already; its height is only known once it has loaded.
        if (doc.readyState === 'complete') check();
        else listen(stops, win, 'load', check);
      }
    };

    /** Applies the page rules to the page as it is now. A pop-up that is still allowed keeps its timer running. */
    const apply = (config: PopupsConfig) => {
      if (dom && current && !here(current)) remove();
      for (const popup of config.popups) {
        if (done) return;
        if (!here(popup)) disarm(popup);
        else if (!armed.has(popup)) arm(popup, config);
      }
    };

    const begin = (config: PopupsConfig) => {
      let path = page();
      apply(config);
      // Only a page rule can change the answer while the page is open.
      if (config.popups.some(({ pages }) => pages.mode !== 'all' && pages.patterns.length)) setInterval(safe(() => {
        if (page() === path) return;
        path = page();
        apply(config);
      }), RECHECK_MS);
    };

    win.BodhinoxChat?.on?.('open', () => { chatOpen = true; remove(); });
    win.BodhinoxChat?.on?.('close', () => { chatOpen = false; });

    fetch(api, { mode: 'cors', credentials: 'omit' })
      .then((res) => (res.status === 200 ? res.json() : null))
      .then((body) => {
        const config = parsePopupsConfig(body);
        if (config) begin(config);
      })
      .catch(() => { /* network, CORS or blocked storage: no pop-up */ });
  } catch {
    /* never throw into the host page */
  }
})();
