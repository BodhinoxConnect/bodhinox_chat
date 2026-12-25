// v1.2-w5: BodhinoxChat.identify on the loader: kept until the frame is ready, then posted to the app
// origin only, bounded, and never an error for the host page.
import { afterEach, expect, it, vi } from 'vitest';

const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const APP = 'https://app.test';
const h = vi.hoisted(() => ({ frame: { contentWindow: { postMessage: vi.fn() }, focus() {} } }));
vi.mock('./dom', () => ({
  createDom: () => ({ launcher: { focus() {} }, setUnread() {}, setLabel() {}, ensureFrame: () => h.frame, frame: () => h.frame, show() {}, isMobile: () => false, remove() {},
    host: {}, place() {}, setHidden() {}, hideLauncher() {}, teaser() {} }),
}));
afterEach(() => vi.unstubAllGlobals());

it('delivers identify after ready, bounded, and again on later calls', async () => {
  const listeners: ((event: unknown) => void)[] = [];
  const win = { addEventListener: (name: string, fn: (event: unknown) => void) => { if (name === 'message') listeners.push(fn); }, removeEventListener() {} } as Record<string, unknown>;
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', { currentScript: { getAttribute: () => KEY, src: `${APP}/widget/v1.js` }, addEventListener() {}, referrer: '' });
  vi.stubGlobal('location', { search: '', hash: '', pathname: '/', origin: 'https://shop.example.com' });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  const config = { key: KEY, max_message_length: 4000, poll: { open_ms: 3000, closed_ms: 20000 }, away: false,
    labels: { open: 'Open', close: 'Close', unread: '{count}', title: 'Chat' } };
  vi.stubGlobal('fetch', async () => ({ status: 200, json: async () => config }));
  await import('./index');
  const chat = win.BodhinoxChat as { identify(v: unknown): void };
  expect(() => chat.identify(null)).not.toThrow();
  chat.identify({ name: 'Asha', email: 'x'.repeat(255), phone: 5, extra: 'never sent' });
  await vi.waitFor(() => expect(listeners).toHaveLength(1));
  const post = h.frame.contentWindow.postMessage;
  expect(post).not.toHaveBeenCalled();
  listeners[0]({ origin: 'https://evil.test', source: h.frame.contentWindow, data: { source: 'bodhinox-chat', v: 1, type: 'ready' } });
  expect(post).not.toHaveBeenCalled();
  listeners[0]({ origin: APP, source: h.frame.contentWindow, data: { source: 'bodhinox-chat', v: 1, type: 'ready' } });
  const sent = () => post.mock.calls.filter(([message]) => message.type === 'identify');
  expect(sent()).toEqual([[{ source: 'bodhinox-chat', v: 1, type: 'identify', name: 'Asha', email: null, phone: null }, APP]]);
  chat.identify({ phone: '+911234567890' });
  expect(sent()).toHaveLength(2);
  expect(sent()[1][0]).toMatchObject({ name: null, phone: '+911234567890' });
});
