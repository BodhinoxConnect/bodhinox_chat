// v1.2-w7: the loader applies the display rules, the page's own buttons, on(), auto-open and the teaser.
// There is no DOM test environment, so ./dom is a recorder; e2e/webchat.spec.ts covers a real browser.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dayKey } from '../lib/webchat/display-rules';

const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const APP = 'https://app.test';
const FLAG = `bodhinox-chat:${KEY}`;

const h = vi.hoisted(() => {
  const state = { created: 0, hidden: false, open: false, launcherHidden: false, mobile: false, place: [] as unknown[], frames: 0,
    bubble: null as null | { text: string; dismissLabel: string; onOpen(): void; onDismiss(): void }, launcherFocus: 0, frameFocus: 0, click: () => {} };
  const frame = { contentWindow: { postMessage() {} }, focus() { state.frameFocus += 1; } };
  return { state, frame };
});
vi.mock('./dom', () => ({
  createDom: (...args: unknown[]) => {
    const s = h.state;
    s.created += 1;
    s.click = args[4] as () => void;
    return { launcher: { focus() { s.launcherFocus += 1; } }, setUnread() {}, setLabel() {}, ensureFrame: () => { s.frames = 1; return h.frame; },
      frame: () => (s.frames ? h.frame : null), show: (open: boolean) => { s.open = open; }, isMobile: () => s.mobile, remove() {},
      place: (...at: unknown[]) => { s.place = at; }, setHidden: (hidden: boolean) => { s.hidden = hidden; },
      hideLauncher: (hidden: boolean) => { s.launcherHidden = hidden; }, teaser: (show: typeof s.bubble) => { s.bubble = show; } };
  },
}));

interface Chat { open(): void; close(): void; toggle(): void; on(event: string, fn: (count?: number) => void): () => void; isOpen(): boolean }
type Listener = (event?: unknown) => void;
let page: Record<string, Listener[]>, win: Record<string, unknown>, where: { pathname: string; search: string; hash: string; origin: string };
let store: Map<string, string>, blocked: boolean, attrs: Record<string, string>, added: Record<string, unknown>[], extra: object;
const chat = () => win.BodhinoxChat as Chat;
const fire = (name: string, event?: unknown) => [...(page[name] ?? [])].forEach((fn) => fn(event));

const body = (display?: unknown) => ({ key: KEY, max_message_length: 4000, poll: { open_ms: 3000, closed_ms: 20000 }, away: false,
  labels: { open: 'Open', close: 'Close', unread: '{count}', title: 'Chat', dismiss: 'Dismiss' }, ...(display ? { display } : {}), ...extra });

/** Runs the loader; `answer: false` leaves the config request open until the returned function is called. */
async function load(display?: unknown, { answer = true, status = 200 } = {}): Promise<() => Promise<void>> {
  vi.resetModules();
  let respond = () => {};
  const waiting = new Promise<void>((resolve) => { respond = resolve; });
  vi.stubGlobal('fetch', async () => { await waiting; return { status, json: async () => body(display) }; });
  await import('./index');
  const finish = async () => { respond(); await vi.advanceTimersByTimeAsync(0); };
  if (answer) await finish();
  return finish;
}
/** The next page view: the same browser storage, a new page. */
const leavePage = () => { vi.clearAllTimers(); delete win.BodhinoxChat; for (const name of Object.keys(page)) delete page[name]; h.state.open = false; h.state.bubble = null; };
/** A click whose nearest element with the attribute is `element`; answers whether the page's default was stopped. */
const click = (element: unknown) => {
  const event = { target: { closest: () => element }, prevented: false, preventDefault() { this.prevented = true; } };
  fire('click', event);
  return event.prevented;
};
const ownButton = (value = '', over: object = {}) => ({ getAttribute: () => value, closest: () => null, isConnected: true, focus() {}, ...over });
const only = (...patterns: string[]) => ({ pages: { mode: 'only', patterns } });

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(h.state, { created: 0, hidden: false, open: false, launcherHidden: false, mobile: false, place: [], frames: 0, bubble: null, launcherFocus: 0, frameFocus: 0 });
  page = {};
  store = new Map();
  blocked = false;
  attrs = { 'data-bodhinox-widget': KEY };
  added = [];
  extra = {};
  where = { pathname: '/', search: '', hash: '', origin: 'https://shop.example.com' };
  const listen = (name: string, fn: Listener) => { (page[name] ??= []).push(fn); };
  win = { addEventListener: listen, removeEventListener: (name: string, fn: Listener) => { page[name] = (page[name] ?? []).filter((f) => f !== fn); },
    scrollY: 0, innerHeight: 500 };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', { currentScript: { getAttribute: (name: string) => attrs[name] ?? null, src: `${APP}/widget/v1.js`, nonce: 'n0nce' },
    createElement: (tag: string) => ({ tag, set: {} as Record<string, string>, setAttribute(name: string, value: string) { this.set[name] = value; } }),
    head: { appendChild: (node: Record<string, unknown>) => { added.push(node); } }, addEventListener: listen, referrer: '', documentElement: { scrollHeight: 2000 } });
  vi.stubGlobal('location', where);
  const guard = () => { if (blocked) throw new Error('blocked'); };
  vi.stubGlobal('localStorage', { getItem: (k: string) => { guard(); return store.get(k) ?? null; }, setItem: (k: string, v: string) => { guard(); store.set(k, v); },
    removeItem: (k: string) => { guard(); store.delete(k); } });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('[v2.2-f] website pop-ups', () => {
  it('tells their script, which may arrive late, whether the chat is open, also when it opened by itself', async () => {
    extra = { popups: true };
    await load({ auto: { seconds: 1 } });
    expect(chat().isOpen()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.state.open).toBe(true);
    expect(chat().isOpen()).toBe(true);
    chat().close();
    expect(chat().isOpen()).toBe(false);
  });

  it('adds their script once, with the widget key and the nonce, when the config says so', async () => {
    extra = { popups: true };
    await load();
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ tag: 'script', async: true, src: `${APP}/widget/popups-v1.js`, nonce: 'n0nce', set: { 'data-bodhinox-widget': KEY } });
    expect(h.state.created).toBe(1);
  });

  it('adds nothing without pop-ups, for a value that is not true, or when the site switched them off', async () => {
    await load();
    leavePage();
    extra = { popups: 'true' };
    await load();
    leavePage();
    extra = { popups: true };
    attrs['data-bodhinox-popups'] = 'off';
    await load();
    expect(added).toEqual([]);
    expect(h.state.created).toBe(3);
  });
});

describe('where it shows', () => {
  it('a config without display is the widget as before', async () => {
    await load();
    expect(h.state).toMatchObject({ created: 1, hidden: false, launcherHidden: false, place: ['right', 20, 20], frames: 0, bubble: null });
    expect(vi.getTimerCount()).toBe(0);
    expect(page.popstate).toBeUndefined();
    await vi.advanceTimersByTimeAsync(700_000);
    expect(h.state).toMatchObject({ open: false, bubble: null });
    h.state.click();
    expect(store.size).toBe(0);
    expect(h.state).toMatchObject({ open: true, frameFocus: 1 });
    h.state.click();
    expect(h.state).toMatchObject({ open: false, launcherFocus: 1 });
  });

  it('places the widget and hides the launcher', async () => {
    await load({ side: 'left', x: 0, y: 64, launcher: 'hide' });
    expect(h.state).toMatchObject({ place: ['left', 0, 64], launcherHidden: true, hidden: false });
  });

  it('does not exist on an excluded page, and follows a single-page site within a second', async () => {
    where.pathname = '/cart';
    store.set(FLAG, '1');
    await load({ pages: { mode: 'except', patterns: ['/cart'] } });
    expect(h.state).toMatchObject({ hidden: true, frames: 0 });
    chat().open();
    expect(h.state.open).toBe(false);
    where.pathname = '/shop';
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.state).toMatchObject({ hidden: false, frames: 1 });
    chat().open();
    expect(h.state.open).toBe(true);
    where.pathname = '/cart';
    fire('popstate');
    expect(h.state).toMatchObject({ hidden: true, open: false });
  });

  it('follows the device rule', async () => {
    await load({ devices: 'desktop' });
    expect(h.state.hidden).toBe(false);
    h.state.mobile = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.state.hidden).toBe(true);
  });

  it('outside working hours only a visitor with a chat sees it', async () => {
    await load({ off_hours: true });
    expect(h.state.hidden).toBe(true);
    leavePage();
    store.set(FLAG, '1');
    await load({ off_hours: true });
    expect(h.state.hidden).toBe(false);
  });

  it('ignores a second script on the page', async () => {
    await load();
    const first = win.BodhinoxChat;
    await load();
    expect(win.BodhinoxChat).toBe(first);
    expect(h.state.created).toBe(1);
  });
});

describe('own buttons', () => {
  it('open, toggle and close the chat', async () => {
    await load();
    expect(click(ownButton())).toBe(true);
    expect(h.state.open).toBe(true);
    click(ownButton('toggle'));
    expect(h.state.open).toBe(false);
    click(ownButton('toggle'));
    expect(h.state.open).toBe(true);
    click(ownButton('close'));
    expect(h.state.open).toBe(false);
    expect(click(null)).toBe(false);
  });

  it('a click before the config arrives opens the chat once it does', async () => {
    const finish = await load(undefined, { answer: false });
    expect(click(ownButton())).toBe(true);
    expect(h.state.open).toBe(false);
    await finish();
    expect(h.state.open).toBe(true);
  });

  it('before the config arrives a real link and a submit button keep their own job', async () => {
    const finish = await load(undefined, { answer: false, status: 404 });
    expect(click(ownButton('', { closest: () => ({}) }))).toBe(false);
    expect(click(ownButton('', { type: 'submit', form: {} }))).toBe(false);
    expect(click(ownButton('', { type: 'submit', form: null }))).toBe(true);
    await finish();
    expect(h.state.created).toBe(0);
    leavePage();
    await load();
    expect(click(ownButton('', { closest: () => ({}) }))).toBe(true);
    expect(h.state.open).toBe(true);
  });

  it('gives the focus back to the button when the launcher is hidden, else to the launcher', async () => {
    const focus = vi.fn();
    await load({ launcher: 'hide' });
    click(ownButton('', { focus }));
    chat().close();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(h.state.launcherFocus).toBe(0);
    click(ownButton('', { focus, isConnected: false }));
    chat().close();
    chat().open();
    chat().close();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(h.state.launcherFocus).toBe(2);
    leavePage();
    await load();
    click(ownButton('', { focus }));
    chat().close();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(h.state.launcherFocus).toBe(3);
  });

  it('leaves the link alone where there is no widget: an excluded page, or website chat switched off', async () => {
    await load(only('/pricing'));
    expect(click(ownButton())).toBe(false);
    leavePage();
    await load(undefined, { status: 404 });
    expect(click(ownButton())).toBe(false);
    expect(h.state.open).toBe(false);
  });
});

describe('BodhinoxChat.on', () => {
  it('reports ready, open, unread and close, survives a throwing handler and unsubscribes', async () => {
    const finish = await load(undefined, { answer: false });
    const seen: unknown[] = [];
    chat().on('open', () => { throw new Error('host page bug'); });
    chat().on('ready', () => seen.push('ready'));
    const stop = chat().on('open', () => seen.push('open'));
    chat().on('close', () => seen.push('close'));
    chat().on('unread', (count) => seen.push(count));
    await finish();
    chat().open();
    chat().close();
    fire('message', { origin: APP, source: h.frame.contentWindow, data: { source: 'bodhinox-chat', v: 1, type: 'unread', count: 3 } });
    stop();
    stop();
    chat().open();
    expect(seen).toEqual(['ready', 'open', 'close', 3]);
  });

  it('ignores an unknown event, a handler that is not a function and an eleventh handler', async () => {
    await load();
    let calls = 0;
    for (const name of ['nope', 'constructor', '__proto__']) expect(() => chat().on(name, () => { calls += 1; })()).not.toThrow();
    expect(() => chat().on('open', 'x' as never)()).not.toThrow();
    for (let i = 0; i < 11; i++) chat().on('open', () => { calls += 1; });
    chat().open();
    expect(calls).toBe(10);
  });
});

describe('opens by itself', () => {
  const auto = (seconds: number | null, scroll: number | null = null) => ({ auto: { seconds, scroll } });

  it('once a day after the delay, without taking the keyboard focus', async () => {
    await load(auto(5));
    await vi.advanceTimersByTimeAsync(4999);
    expect(h.state.open).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.state).toMatchObject({ open: true, frameFocus: 0 });
    expect(store.get(`${FLAG}:ao`)).toBe(dayKey(new Date()));
    leavePage();
    await load(auto(5));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.state.open).toBe(false);
    leavePage();
    store.set(`${FLAG}:ao`, '2020-01-01');
    await load(auto(5));
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.state.open).toBe(true);
  });

  it.each(['a phone', 'blocked storage', 'an excluded page'])('never on %s', async (which) => {
    if (which === 'a phone') h.state.mobile = true;
    if (which === 'blocked storage') blocked = true;
    await load({ ...auto(1, 1), ...(which === 'an excluded page' ? only('/x') : {}) });
    win.scrollY = 1500;
    fire('scroll');
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.state.open).toBe(false);
  });

  it('not again after the visitor opened and closed the chat first, by delay or by scroll', async () => {
    await load(auto(10, 50));
    await vi.advanceTimersByTimeAsync(3000);
    h.state.click();
    h.state.click();
    expect(h.state.open).toBe(false);
    win.scrollY = 1500;
    fire('scroll');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.state.open).toBe(false);
    leavePage();
    await load(auto(1));
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.state.open).toBe(false);
  });

  it('at the scroll percent, then stops listening', async () => {
    await load(auto(null, 50));
    win.scrollY = 400;
    fire('scroll');
    expect(h.state.open).toBe(false);
    win.scrollY = 500;
    fire('scroll');
    expect(h.state.open).toBe(true);
    expect(page.scroll).toEqual([]);
  });
});

describe('teaser', () => {
  const teaser = { teaser: { text: 'Hi there', seconds: 2 } };

  it('shows after its delay; dismissing it keeps it away for the day', async () => {
    await load(teaser);
    expect(h.state.bubble).toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.state.bubble).toMatchObject({ text: 'Hi there', dismissLabel: 'Dismiss' });
    h.state.bubble!.onDismiss();
    expect(h.state.bubble).toBeNull();
    expect(store.get(`${FLAG}:tz`)).toBe(dayKey(new Date()));
    leavePage();
    await load(teaser);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.state.bubble).toBeNull();
  });

  it('opens the chat, and goes when the chat opens', async () => {
    await load(teaser);
    await vi.advanceTimersByTimeAsync(2000);
    h.state.bubble!.onOpen();
    expect(h.state).toMatchObject({ open: true, bubble: null });
    expect(store.get(`${FLAG}:tz`)).toBe(dayKey(new Date()));
  });

  it('needs the launcher', async () => {
    await load({ ...teaser, launcher: 'hide' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.state.bubble).toBeNull();
  });
});
