// v2.2-f: when a pop-up shows, how it closes, and what its button does. There is no DOM test environment, so the page is a
// small stand-in; e2e/webchat-popups.spec.ts covers a real browser.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dayKey } from '../lib/webchat/display-rules';

const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const APP = 'https://app.test';
const API = `${APP}/api/public/webchat/${KEY}/popups`;
const ID = '33333333-3333-4333-8333-333333333333';
const WA = 'https://wa.me/919800000000?text=Hi%20CODE%20ABCD2345';

type Listener = (event?: unknown) => void;
class Node {
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  listeners: Record<string, Listener> = {};
  children: Node[] = [];
  parent: Node | null = null;
  adoptedStyleSheets: unknown[] = [];
  className = '';
  textContent = '';
  value = '';
  disabled = false;
  constructor(readonly tag: string) {}
  setAttribute(name: string, value: string) { this.attrs[name] = value; }
  addEventListener(name: string, fn: Listener) { this.listeners[name] = fn; }
  appendChild(node: Node) { node.parent = this; this.children.push(node); return node; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); }
  attachShadow(init: { mode: string }) { this.attrs.shadow = init.mode; return this.appendChild(new Node('#shadow')); }
  all(): Node[] { return [this, ...this.children.flatMap((child) => child.all())]; }
}
// Any use of innerHTML fails the test.
Object.defineProperty(Node.prototype, 'innerHTML', { set() { throw new Error('innerHTML'); } });

let body: Node, listeners: Record<string, Listener[]>, session: Map<string, string>, local: Map<string, string>, chat: Record<string, () => void>;
let where: { pathname: string; hash: string }, chatIsOpen: boolean, ready: string, height: number, blocked: boolean, media: string[], fixed: boolean, sheets: boolean, popups: object[], answer: { status: number; body: unknown }, win: Record<string, unknown>;
let requests: { url: string; init?: RequestInit }[], tab: { opener: unknown; location: { href: string }; close: ReturnType<typeof vi.fn> } | null;

const popup = (over: object = {}) => ({ id: ID, kind: 'timed', headline: 'Offer <b>', body: 'Text', button: 'Get it', badge: '', fine_print: 'Terms', phone: false,
  pages: { mode: 'all', patterns: [] }, devices: 'all', seconds: 5, scroll: null, repeat_days: 7, ...over });
const fire = (name: string, event: object = {}) => [...(listeners[name] ?? [])].forEach((fn) => fn(event));
const leave = () => fire('mouseout', { relatedTarget: null, clientY: -1 });
const card = () => body.all().find((node) => node.attrs.role === 'dialog');
const part = (className: string) => body.all().find((node) => node.className === className)!;
const flush = () => vi.advanceTimersByTimeAsync(0);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function load() {
  vi.resetModules();
  await import('./index');
  await flush();
}
/** The next page view of the same visit (the same storage); `newVisit` clears the session storage too. */
function leavePage(newVisit = false) {
  vi.clearAllTimers();
  body.children = [];
  delete win.__bodhinoxPopups;
  for (const name of Object.keys(listeners)) delete listeners[name];
  if (newVisit) session.clear();
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2027-01-10T12:00:00') });
  body = new Node('body');
  listeners = {};
  session = new Map();
  local = new Map();
  chat = {};
  blocked = false;
  chatIsOpen = false;
  where = { pathname: '/shop', hash: '' };
  ready = 'complete';
  height = 2000;
  media = ['(hover: hover) and (pointer: fine)'];
  fixed = true;
  sheets = true;
  popups = [popup()];
  answer = { status: 201, body: { url: WA } };
  requests = [];
  tab = { opener: 'page', location: { href: 'about:blank' }, close: vi.fn() };
  const listen = (name: string, fn: Listener) => { (listeners[name] ??= []).push(fn); };
  const unlisten = (name: string, fn: Listener) => { listeners[name] = (listeners[name] ?? []).filter((item) => item !== fn); };
  win = {
    addEventListener: listen, removeEventListener: unlisten, scrollY: 0, innerHeight: 500, location: { href: 'https://shop.example.com/' },
    matchMedia: (query: string) => ({ matches: media.includes(query) }), getComputedStyle: () => ({ position: fixed ? 'fixed' : 'static' }),
    open: vi.fn(() => tab), BodhinoxChat: { on: (event: string, fn: () => void) => { chat[event] = fn; }, isOpen: () => chatIsOpen },
    CSSStyleSheet: class { text = ''; constructor() { if (!sheets) throw new Error('unsupported'); } replaceSync(text: string) { this.text = text; } },
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', { currentScript: { getAttribute: () => KEY, src: `${APP}/widget/popups-v1.js` }, createElement: (tag: string) => new Node(tag), body,
    get readyState() { return ready; }, documentElement: { get scrollHeight() { return height; } }, addEventListener: listen, removeEventListener: unlisten });
  vi.stubGlobal('location', where);
  const storage = (map: Map<string, string>) => {
    const guard = () => { if (blocked) throw new Error('blocked'); };
    return { getItem: (key: string) => { guard(); return map.get(key) ?? null; }, setItem: (key: string, value: string) => { guard(); map.set(key, value); } };
  };
  vi.stubGlobal('sessionStorage', storage(session));
  vi.stubGlobal('localStorage', storage(local));
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    if (url === API) return { status: 200, json: async () => ({ popups, labels: { close: 'Close', phone: 'Phone', retry: 'Try again' }, color: null, on_color: null }) };
    return { status: answer.status, json: async () => answer.body };
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('when it shows', () => {
  it('a timed one after its seconds, one per page load', async () => {
    popups = [popup(), popup({ id: ID.replace('3', '4'), seconds: 6 })];
    await load();
    await wait(4900);
    expect(card()).toBeUndefined();
    await wait(200);
    expect(card()?.attrs['aria-label']).toBe('Offer <b>');
    part('x').listeners.click();
    await wait(60_000);
    expect(card()).toBeUndefined();
  });

  it('after scrolling this much of the page', async () => {
    popups = [popup({ seconds: null, scroll: 50 })];
    await load();
    fire('scroll');
    expect(card()).toBeUndefined();
    win.scrollY = 600;
    fire('scroll');
    expect(card()).toBeDefined();
    expect(listeners.scroll).toEqual([]);
  });

  it('at once on a page too short to scroll, but not before it has loaded', async () => {
    popups = [popup({ seconds: null, scroll: 50 }), popup({ id: ID.replace('3', '4'), seconds: null, scroll: 50 })];
    height = 500;
    await load();
    expect(body.children).toHaveLength(1);
    expect(listeners.scroll).toEqual([]);
    leavePage(true);
    ready = 'loading';
    await load();
    expect(card()).toBeUndefined();
    fire('load');
    expect(card()).toBeDefined();
    expect(listeners.load).toEqual([]);
  });

  it('leaving the page: armed after 2 s, once per visit', async () => {
    popups = [popup({ kind: 'exit_intent' })];
    await load();
    leave();
    expect(card()).toBeUndefined();
    await wait(2000);
    fire('mouseout', { relatedTarget: {}, clientY: -1 });
    fire('mouseout', { relatedTarget: null, clientY: 200 });
    expect(card()).toBeUndefined();
    leave();
    leave();
    expect(body.children).toHaveLength(1);
    expect(listeners.mouseout).toEqual([]);
    // Neither closed nor used, so only the visit's own flag keeps it away.
    leavePage();
    await load();
    await wait(2000);
    leave();
    expect(card()).toBeUndefined();
  });

  it.each([['a phone-sized screen', ['(max-width: 640px)', '(hover: hover) and (pointer: fine)']], ['a touch-only device', []]])('leaving the page never on %s', async (_name, matches) => {
    media = matches;
    popups = [popup({ kind: 'exit_intent' })];
    await load();
    await wait(5000);
    leave();
    expect(card()).toBeUndefined();
  });

  it('not on another page', async () => {
    popups = [popup({ pages: { mode: 'only', patterns: ['/pricing'] } })];
    await load();
    await wait(60_000);
    expect(card()).toBeUndefined();
  });

  describe('a single-page site that changes its path without a load', () => {
    const except = { mode: 'except', patterns: ['/checkout*'] };

    it('not on an excluded page, whichever comes first: the timer or the next look at the path', async () => {
      popups = [popup({ pages: except })];
      await load();
      await wait(4900);
      where.pathname = '/checkout/pay';
      await wait(60_000);
      expect(card()).toBeUndefined();
      // Back on an allowed page it starts waiting again.
      where.pathname = '/shop';
      await wait(5000);
      expect(card()).toBeUndefined();
      await wait(1000);
      expect(card()).toBeDefined();
    });

    it('leaves the page with the visitor when it is already there', async () => {
      popups = [popup({ pages: except })];
      await load();
      await wait(5000);
      expect(card()).toBeDefined();
      where.pathname = '/checkout';
      await wait(1000);
      expect(card()).toBeUndefined();
      expect(listeners.keydown).toEqual([]);
      where.pathname = '/shop';
      await wait(60_000);
      expect(card()).toBeUndefined();
    });

    it('on a page of its own that is reached later; the listeners go when the visitor moves on', async () => {
      popups = [popup({ seconds: null, scroll: 50, pages: { mode: 'only', patterns: ['/pricing'] } })];
      await load();
      where.pathname = '/pricing';
      await wait(1000);
      expect(listeners.scroll).toHaveLength(1);
      where.pathname = '/shop';
      await wait(1000);
      expect(listeners.scroll).toEqual([]);
      where.pathname = '/pricing';
      await wait(1000);
      win.scrollY = 600;
      fire('scroll');
      expect(card()).toBeDefined();
    });

    it('a pop-up for every page keeps its timer when the path changes', async () => {
      popups = [popup(), popup({ id: ID.replace('3', '4'), pages: except, seconds: 60 })];
      await load();
      await wait(3000);
      where.pathname = '/about';
      await wait(2000);
      expect(card()).toBeDefined();
    });
  });

  it('stays away for its days after it was closed', async () => {
    await load();
    await wait(5000);
    part('x').listeners.click();
    expect(local.get(`bodhinox-popup:${ID}`)).toBe(dayKey(new Date()));
    for (const [day, shown] of [['2027-01-16', false], ['2027-01-17', true]] as const) {
      leavePage(true);
      vi.setSystemTime(new Date(`${day}T12:00:00`));
      await load();
      await wait(5000);
      expect(Boolean(card()), day).toBe(shown);
    }
  });

  it('never when the browser blocks storage', async () => {
    blocked = true;
    await load();
    await wait(60_000);
    expect(card()).toBeUndefined();
  });

  it('never while the chat is open, and it goes when the chat opens', async () => {
    popups = [popup({ seconds: null, scroll: 50 })];
    await load();
    win.scrollY = 1500;
    chat.open();
    fire('scroll');
    expect(card()).toBeUndefined();
    chat.close();
    fire('scroll');
    expect(card()).toBeDefined();
    chat.open();
    expect(card()).toBeUndefined();
  });

  it('not over a chat that opened by itself before this script arrived', async () => {
    chatIsOpen = true;
    await load();
    await wait(60_000);
    expect(card()).toBeUndefined();
  });

  it('nothing for an answer it cannot read', async () => {
    popups = [{ id: 'x' }];
    await load();
    await wait(60_000);
    expect(body.children).toEqual([]);
  });
});

describe('the card', () => {
  it('is in a closed shadow root with an adopted style sheet and no style element', async () => {
    await load();
    await wait(5000);
    const [host] = body.children;
    expect(host.attrs.shadow).toBe('closed');
    expect(host.children[0].adoptedStyleSheets).toHaveLength(1);
    expect(body.all().some((node) => node.tag === 'style')).toBe(false);
  });

  it('is never taller than the room above its place, so its close button stays on the screen', async () => {
    popups = [popup({ kind: 'welcome', seconds: null })];
    await load();
    await wait(5000);
    const { text } = body.children[0].children[0].adoptedStyleSheets[0] as { text: string };
    const rule = (selector: string) => text.split('\n.').map((line) => line.replace(/\n/g, '')).find((line) => line.startsWith(`${selector}{`))!;
    const bottom = Number(/bottom:(\d+)px/.exec(rule('c.w'))![1]);
    for (const unit of ['vh', 'dvh']) {
      expect(Number(new RegExp(`max-height:calc\\(100${unit} - (\\d+)px\\)`).exec(rule('c.w'))?.[1]), unit).toBeGreaterThanOrEqual(bottom);
      expect(rule('c'), unit).toContain(`max-height:calc(100${unit} - 24px)`);
    }
  });

  it('falls back to a style element, and removes itself when it is still not fixed', async () => {
    sheets = false;
    await load();
    await wait(5000);
    expect(body.all().filter((node) => node.tag === 'style')).toHaveLength(1);
    expect(card()).toBeDefined();
    leavePage(true);
    fixed = false;
    await load();
    await wait(5000);
    expect(body.children).toEqual([]);
  });

  it.each([['Escape', () => fire('keydown', { key: 'Escape' })], ['the backdrop', () => part('o').listeners.click()], ['the close button', () => part('x').listeners.click()]])(
    'closes with %s', async (_name, close) => {
      await load();
      await wait(5000);
      close();
      expect(card()).toBeUndefined();
      expect(local.size).toBe(1);
      expect(listeners.keydown).toEqual([]);
    });
});

describe('Get it on WhatsApp', () => {
  const press = async () => { await load(); await wait(5000); part('g').listeners.click(); await flush(); };

  it('opens a tab in the click, asks for a code without a preflight, and goes to WhatsApp', async () => {
    popups = [popup({ phone: true })];
    await load();
    await wait(5000);
    body.all().find((node) => node.tag === 'input')!.value = ' +91 98000 11111 ';
    part('g').listeners.click();
    expect(win.open).toHaveBeenCalledWith('', '_blank');
    expect(tab!.opener).toBeNull();
    expect(part('g').disabled).toBe(true);
    await flush();
    const { url, init } = requests[1];
    expect(url).toBe(`${API}/${ID}/code`);
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'text/plain' } });
    expect(JSON.parse(String(init!.body))).toEqual({ path: '/shop', phone: ' +91 98000 11111 ' });
    expect(tab!.location.href).toBe(WA);
    expect(card()).toBeUndefined();
    expect(local.size).toBe(1);
  });

  it('says which page the visitor is on now', async () => {
    await load();
    await wait(5000);
    where.pathname = '/pricing';
    part('g').listeners.click();
    await flush();
    expect(JSON.parse(String(requests[1].init!.body))).toEqual({ path: '/pricing' });
  });

  it('sends no phone when none was typed', async () => {
    await press();
    expect(JSON.parse(String(requests[1].init!.body))).toEqual({ path: '/shop' });
  });

  it('goes there in this page when the browser gave no tab', async () => {
    tab = null;
    await press();
    expect((win.location as { href: string }).href).toBe(WA);
  });

  it.each([['a refusal', 429, {}], ['another address', 201, { url: 'https://wa.me.evil.test/' }], ['a script address', 201, { url: 'javascript:alert(1)' }], ['no address', 201, {}]])(
    'on %s closes the tab, says so, and can be pressed again', async (_name, status, answered) => {
      answer = { status, body: answered };
      await press();
      expect(tab!.close).toHaveBeenCalledTimes(1);
      expect(tab!.location.href).toBe('about:blank');
      expect(part('e').textContent).toBe('Try again');
      expect(part('g').disabled).toBe(false);
      answer = { status: 201, body: { url: WA } };
      part('g').listeners.click();
      await flush();
      expect(tab!.location.href).toBe(WA);
    });
});
