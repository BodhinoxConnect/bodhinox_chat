// v1.2-w4: the website chat loader the business pastes on its site (built into public/widget/v1.js by
// scripts/build-widget.cjs; relative imports only). It reads the widget key, fetches the public config
// (the only cross-origin call; CORS for the widget's allowed domains), then adds a launcher and a lazy,
// sandboxed iframe to <app>/widget/frame/<key>. Messages to and from the frame are checked for origin,
// source window and schema. No cookies, no third-party requests, no fingerprinting; only the page path
// and its utm_* values are sent, never the full URL. Any failure renders nothing and never throws into
// the host page.
// v1.2-w7: the display rules from the config decide whether the widget exists on this page (checked again
// when the path changes), where it sits, and whether it opens or shows a teaser by itself (once a day per
// visitor). The page's own buttons carry data-bodhinox-chat, and BodhinoxChat.on() reports what happens.
// One widget per page: a second script tag is ignored.
import { IDENTITY_MAX, parseFrameMessage, PATH_MAX, protocolMessage, UTM_KEYS, UTM_VALUE_MAX, type WidgetIdentity, type WidgetUtm } from '../lib/webchat/widget-protocol';
import { dayKey, shouldShow } from '../lib/webchat/display-rules';
import { isWidgetKey, parseConfig, scriptOrigin, unreadLabel, type LoaderConfig } from './config';
import { createDom, type WidgetDom } from './dom';

type Intent = 'open' | 'close' | 'toggle';
type Handler = (count?: number) => void;
interface Api { open(): void; close(): void; toggle(): void; identify(visitor: Partial<WidgetIdentity>): void;
  /** 'ready', 'open', 'close' or 'unread' (with the count); answers a function that stops listening. */
  on(event: string, handler: Handler): () => void;
  /** v2.2-f: for the pop-up script, which may arrive after the chat opened. */
  isOpen(): boolean; __v: 1 }

const OPEN_HASH = '#bodhinox-chat=open';
const MAX_HANDLERS = 10;
const RECHECK_MS = 1000;

// The host page may block storage.
const read = (name: string): string | null => {
  try { return localStorage.getItem(name); } catch { return null; }
};
const write = (name: string, value: string): boolean => {
  try { localStorage.setItem(name, value); return true; } catch { return false; }
};

(function start() {
  try {
    const win = window as Window & { BodhinoxChat?: Api };
    if (win.BodhinoxChat && win.BodhinoxChat.__v) return;
    const doc = document;
    const script = (doc.currentScript as HTMLScriptElement | null) || doc.querySelector<HTMLScriptElement>('script[data-bodhinox-widget]');
    if (!script) return;
    const key = script.getAttribute('data-bodhinox-widget');
    const appOrigin = scriptOrigin(script.src);
    if (!isWidgetKey(key) || !appOrigin) return;

    let config: LoaderConfig | null = null;
    let dom: WidgetDom | null = null;
    let pending: Intent | null = null;
    let isOpen = false;
    let unread = 0;
    let gone = false;
    let identity: object | null = null;
    // Until the frame says ready its window is still about:blank on the host's origin; init then carries the state.
    let frameReady = false;
    const flagKey = `bodhinox-chat:${key}`;
    const autoKey = `${flagKey}:ao`, teaserKey = `${flagKey}:tz`;
    const today = () => dayKey(new Date());
    /** The display rules want the widget on this page; null until the first check. */
    let allowed: boolean | null = null;
    let path = '';
    let small = false;
    let timers: ReturnType<typeof setTimeout>[] = [];
    let recheck: ReturnType<typeof setInterval> | undefined;
    let onScroll: (() => void) | null = null;
    /** The page's own button clicked last; the focus goes back to it when there is no launcher to go to. */
    let opener: HTMLElement | null = null;
    const handlers: Record<string, Handler[]> = { ready: [], open: [], close: [], unread: [] };

    const emit = (event: string, count?: number) => {
      for (const handler of handlers[event].slice()) {
        try { handler(count); } catch { /* the host page's own mistake */ }
      }
    };

    const post = (message: object) => {
      const target = dom?.frame()?.contentWindow;
      if (target && frameReady) target.postMessage(message, appOrigin);
    };

    const label = () => {
      if (!config || !dom) return;
      if (isOpen) dom.setLabel(config.labels.close, true);
      else if (unread > 0) { dom.setLabel(config.labels.open, false); dom.setUnread(unread, unreadLabel(config.labels.unread, unread)); }
      else dom.setLabel(config.labels.open, false);
    };

    /** `quiet`: the visitor did not ask for this, so the keyboard focus stays where it is. */
    const setOpen = (next: boolean, quiet = false) => {
      if (!config || !dom || gone) return;
      if (next === isOpen) return;
      isOpen = next;
      if (next) {
        dom.ensureFrame();
        dom.teaser(null);
        // A visitor who has opened the chat today is not asked again; only stored where the rule exists.
        const { auto, teaser } = config.display;
        stopScroll();
        if (auto.seconds || auto.scroll) write(autoKey, today());
        if (teaser) write(teaserKey, today());
      }
      dom.show(next);
      label();
      post(protocolMessage({ type: 'visibility', open: next }));
      if (!quiet) {
        if (next) {
          try { dom.frame()?.focus(); } catch { /* focus is best effort */ }
        } else {
          (config.display.launcher === 'hide' && opener?.isConnected ? opener : dom.launcher).focus();
        }
      }
      if (!next) opener = null;
      emit(next ? 'open' : 'close');
    };

    const stopScroll = () => {
      if (onScroll) win.removeEventListener('scroll', onScroll);
      onScroll = null;
    };
    const disarm = () => {
      timers.forEach(clearTimeout);
      timers = [];
      stopScroll();
      dom?.teaser(null);
    };

    /** Once a day per visitor, never over a phone's whole screen, never when the day cannot be stored. */
    const autoOpen = () => {
      if (!allowed || isOpen || !dom || dom.isMobile() || read(autoKey) === today() || !write(autoKey, today())) return;
      setOpen(true, true);
    };

    const arm = ({ display, labels }: LoaderConfig) => {
      const { auto, teaser } = display;
      const later = (seconds: number, run: () => void) => timers.push(setTimeout(() => { try { run(); } catch { /* as below */ } }, seconds * 1000));
      if (auto.seconds) later(auto.seconds, autoOpen);
      if (auto.scroll) {
        const percent = auto.scroll;
        onScroll = () => {
          try {
            if ((win.scrollY + win.innerHeight) / doc.documentElement.scrollHeight * 100 < percent) return;
            stopScroll();
            autoOpen();
          } catch { /* never throw into the host page */ }
        };
        win.addEventListener('scroll', onScroll, { passive: true });
      }
      if (teaser && display.launcher === 'show')
        later(teaser.seconds, () => {
          if (isOpen || read(teaserKey) === today()) return;
          dom?.teaser({ text: teaser.text, dismissLabel: labels.dismiss, onOpen: () => apply('open'),
            onDismiss: () => { dom?.teaser(null); write(teaserKey, today()); } });
        });
    };

    /** Applies the display rules to the page as it is now (a single-page site changes its path without a load). */
    const check = () => {
      try {
        if (!config || !dom || gone) return;
        path = location.pathname;
        small = dom.isMobile();
        const hasChat = read(flagKey) === '1';
        const next = shouldShow(config.display, { path: path || '/', mobile: small, hasChat });
        if (next === allowed) return;
        if (!next) { setOpen(false, true); disarm(); }
        allowed = next;
        dom.setHidden(!next);
        if (!next) return;
        if (hasChat) dom.ensureFrame();
        arm(config);
      } catch { /* never throw into the host page */ }
    };

    const apply = (intent: Intent) => {
      if (!config) { pending = intent; return; }
      if (!allowed) return;
      setOpen(intent === 'toggle' ? !isOpen : intent === 'open');
    };

    win.BodhinoxChat = { open: () => apply('open'), close: () => apply('close'), toggle: () => apply('toggle'),
      // Prefills the pre-chat form; nothing is stored until the visitor sends it. Values too long or not text are left out.
      identify: (visitor) => {
        try {
          const pick = (name: keyof WidgetIdentity) => {
            const value = visitor[name];
            return typeof value === 'string' && value.length <= IDENTITY_MAX[name] ? value : null;
          };
          identity = protocolMessage({ type: 'identify', name: pick('name'), email: pick('email'), phone: pick('phone') });
          post(identity);
        } catch { /* never throw into the host page */ }
      },
      on: (event, handler) => {
        const list = handlers[event];
        if (!Array.isArray(list) || typeof handler !== 'function' || list.length >= MAX_HANDLERS) return () => {};
        list.push(handler);
        return () => { const at = list.indexOf(handler); if (at >= 0) list.splice(at, 1); };
      }, isOpen: () => isOpen, __v: 1 };

    // The page's own buttons. Where there is no widget (rules, switched off, refused) the click is left alone,
    // so a link with the attribute still works as a link.
    doc.addEventListener('click', (event) => {
      try {
        const target = event.target as Element | null;
        const button = target && target.closest ? target.closest<HTMLElement>('[data-bodhinox-chat]') : null;
        if (!button || gone || allowed === false) return;
        // Not known yet whether there is a widget: a real link or a form's submit button keeps its own job.
        if (!config && (button.closest('a[href]:not([href^="#"])') || ((button as HTMLButtonElement).type === 'submit' && (button as HTMLButtonElement).form))) return;
        opener = button;
        const wanted = button.getAttribute('data-bodhinox-chat');
        event.preventDefault();
        apply(wanted === 'close' || wanted === 'toggle' ? wanted : 'open');
      } catch { /* never throw into the host page */ }
    });

    const utm = (): WidgetUtm => {
      const out: Record<string, string | null> = {};
      let params: URLSearchParams | null = null;
      try { params = new URLSearchParams(location.search); } catch { params = null; }
      for (const name of UTM_KEYS) {
        const value = params?.get(`utm_${name}`);
        out[name] = value ? value.slice(0, UTM_VALUE_MAX) : null;
      }
      return out as unknown as WidgetUtm;
    };

    const referrerOrigin = (): string | null => {
      try {
        if (!doc.referrer) return null;
        const url = new URL(doc.referrer);
        return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
      } catch {
        return null;
      }
    };

    const onMessage = (event: MessageEvent) => {
      try {
        const frame = dom?.frame();
        if (!frame || event.origin !== appOrigin || event.source !== frame.contentWindow) return;
        const message = parseFrameMessage(event.data);
        if (!message || !dom || !config) return;
        if (message.type === 'ready') {
          frameReady = true;
          post(protocolMessage({ type: 'init', path: (location.pathname || '/').slice(0, PATH_MAX), utm: utm(),
            referrer: referrerOrigin(), mobile: dom.isMobile() }));
          if (identity) post(identity);
          post(protocolMessage({ type: 'visibility', open: isOpen }));
        } else if (message.type === 'unread') {
          unread = isOpen ? 0 : message.count;
          dom.setUnread(unread, unreadLabel(config.labels.unread, unread));
          label();
          emit('unread', unread);
        } else if (message.type === 'close') {
          setOpen(false);
        } else if (message.type === 'has_chat') {
          // false: the visitor lost their token or never wrote, so later pages load no frame until they chat.
          if (message.value) write(flagKey, '1');
          else try { localStorage.removeItem(flagKey); } catch { /* storage may be blocked */ }
        } else if (message.type === 'unavailable') {
          gone = true;
          clearInterval(recheck);
          disarm();
          win.removeEventListener('message', onMessage);
          dom.remove();
        }
      } catch {
        /* never throw into the host page */
      }
    };

    const ready = (loaded: LoaderConfig) => {
      config = loaded;
      const frameSrc = `${appOrigin}/widget/frame/${key}#o=${encodeURIComponent(location.origin)}`;
      dom = createDom(doc, win, frameSrc, loaded.labels.title, () => apply('toggle'),
        { ...loaded.launcher, image: loaded.launcher.image && appOrigin + loaded.launcher.image });
      win.addEventListener('message', onMessage);
      doc.addEventListener('keydown', (event) => { if (event.key === 'Escape' && isOpen) setOpen(false); });
      dom.place(loaded.display.side, loaded.display.x, loaded.display.y);
      dom.hideLauncher(loaded.display.launcher === 'hide');
      label();
      check();
      // Only a page or device rule can change the answer while the page is open.
      const { pages, devices } = loaded.display;
      if (devices !== 'all' || (pages.mode !== 'all' && pages.patterns.length)) {
        win.addEventListener('popstate', check);
        recheck = setInterval(() => { if (location.pathname !== path || dom?.isMobile() !== small) check(); }, RECHECK_MS);
      }
      // v2.2-f: the pop-ups are a script of their own, so a site without one loads nothing more.
      if (loaded.popups && script.getAttribute('data-bodhinox-popups') !== 'off') {
        const tag = doc.createElement('script');
        tag.async = true;
        tag.src = `${appOrigin}/widget/popups-v1.js`;
        tag.setAttribute('data-bodhinox-widget', key);
        if (script.nonce) tag.nonce = script.nonce;
        doc.head.appendChild(tag);
      }
      const intent = pending;
      pending = null;
      if (location.hash === OPEN_HASH) apply('open');
      else if (intent) apply(intent);
      emit('ready');
    };

    fetch(`${appOrigin}/api/public/webchat/${key}/config`, { mode: 'cors', credentials: 'omit' })
      .then((res) => (res.status === 200 ? res.json() : null))
      .then((body) => {
        const parsed = body ? parseConfig(body, key) : null;
        if (parsed) ready(parsed);
        else gone = true;
      })
      .catch(() => { gone = true; /* network or CORS refusal: render nothing */ });
  } catch {
    /* never throw into the host page */
  }
})();
