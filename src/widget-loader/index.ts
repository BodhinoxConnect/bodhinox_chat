// v1.2-w4: the website chat loader the business pastes on its site (built into public/widget/v1.js by
// scripts/build-widget.cjs; relative imports only). It reads the widget key, fetches the public config
// (the only cross-origin call; CORS for the widget's allowed domains), then adds a launcher and a lazy,
// sandboxed iframe to <app>/widget/frame/<key>. Messages to and from the frame are checked for origin,
// source window and schema. No cookies, no third-party requests, no fingerprinting; only the page path
// and its utm_* values are sent, never the full URL. Any failure renders nothing and never throws into
// the host page.
import { IDENTITY_MAX, parseFrameMessage, PATH_MAX, protocolMessage, UTM_KEYS, UTM_VALUE_MAX, type WidgetIdentity, type WidgetUtm } from '../lib/webchat/widget-protocol';
import { isWidgetKey, parseConfig, scriptOrigin, unreadLabel, type LoaderConfig } from './config';
import { createDom, type WidgetDom } from './dom';

type Intent = 'open' | 'close' | 'toggle';
interface Api { open(): void; close(): void; toggle(): void; identify(visitor: Partial<WidgetIdentity>): void; __v: 1 }

const OPEN_HASH = '#bodhinox-chat=open';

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

    const setOpen = (next: boolean) => {
      if (!config || !dom || gone) return;
      if (next === isOpen) return;
      isOpen = next;
      if (next) dom.ensureFrame();
      dom.show(next);
      label();
      post(protocolMessage({ type: 'visibility', open: next }));
      if (next) {
        try { dom.frame()?.focus(); } catch { /* focus is best effort */ }
      } else {
        dom.launcher.focus();
      }
    };

    const apply = (intent: Intent) => {
      if (!config) { pending = intent; return; }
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
      }, __v: 1 };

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
        } else if (message.type === 'close') {
          setOpen(false);
        } else if (message.type === 'has_chat') {
          // false: the visitor lost their token or never wrote, so later pages load no frame until they chat.
          try {
            if (message.value) localStorage.setItem(flagKey, '1');
            else localStorage.removeItem(flagKey);
          } catch { /* storage may be blocked */ }
        } else if (message.type === 'unavailable') {
          gone = true;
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
      label();
      let returning = false;
      try { returning = localStorage.getItem(flagKey) === '1'; } catch { returning = false; }
      if (returning) dom.ensureFrame();
      const intent = pending;
      pending = null;
      if (location.hash === OPEN_HASH) apply('open');
      else if (intent) apply(intent);
    };

    fetch(`${appOrigin}/api/public/webchat/${key}/config`, { mode: 'cors', credentials: 'omit' })
      .then((res) => (res.status === 200 ? res.json() : null))
      .then((body) => {
        const parsed = body ? parseConfig(body, key) : null;
        if (parsed) ready(parsed);
      })
      .catch(() => { /* network or CORS refusal: render nothing */ });
  } catch {
    /* never throw into the host page */
  }
})();
