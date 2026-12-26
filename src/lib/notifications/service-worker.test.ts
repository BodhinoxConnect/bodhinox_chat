// public/sw.js run with a fake worker scope: what it listens to, and what it must never answer.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const SOURCE = readFileSync(join(process.cwd(), 'public', 'sw.js'), 'utf8');
const ORIGIN = 'https://app.example.test';
const PWA = 'title=T&body=B&pwa=1&ot=Sin%20conexi%C3%B3n&ob=%3Cscript%3Ex%3C%2Fscript%3E&or=%22Otra%22&lang=es';

type Handler = (event: Record<string, unknown>) => void;

function load(query: string, network: () => Promise<Response> = () => Promise.reject(new TypeError('offline'))) {
  const handlers = new Map<string, Handler>();
  const scope = {
    location: { href: `${ORIGIN}/sw.js?${query}`, origin: ORIGIN },
    addEventListener: (type: string, handler: Handler) => handlers.set(type, handler),
    skipWaiting: vi.fn(),
    registration: { showNotification: vi.fn(async () => undefined) },
    clients: { claim: vi.fn(), matchAll: vi.fn(async () => []), openWindow: vi.fn(async () => undefined) },
  };
  const fetchMock = vi.fn(network);
  new Function('self', 'fetch', SOURCE)(scope, fetchMock);
  return { handlers, scope, fetchMock };
}

function navigate(worker: ReturnType<typeof load>, path: string, over: Record<string, unknown> = {}) {
  const respondWith = vi.fn();
  const request = { method: 'GET', mode: 'navigate', destination: 'document', url: new URL(path, ORIGIN).href, ...over };
  worker.handlers.get('fetch')!({ request, respondWith });
  return respondWith;
}

describe('service worker', () => {
  it('without pwa=1 is the push-only worker: no fetch handler', () => {
    for (const query of ['title=T&body=B', 'title=T&body=B&pwa=0', 'title=T&body=B&pwa=true'])
      expect([...load(query).handlers.keys()]).toEqual(['install', 'activate', 'push', 'notificationclick']);
    expect([...load(PWA).handlers.keys()]).toEqual(['install', 'activate', 'push', 'notificationclick', 'fetch']);
  });

  it.each([
    ['a form post', '/contacts', { method: 'POST' }],
    ['an API call made by a page', '/contacts', { mode: 'cors', destination: '' }],
    ['a frame', '/contacts', { destination: 'iframe' }],
    ['another site', 'https://other.example.test/contacts', {}],
    ...['/api/x', '/api', '/widget/frame/k', '/_next/x', '/s/shop', '/book/x', '/shop/x', '/r/x', '/w/x', '/join/x', '/my-booking/x', '/unsubscribe/x', '/c/x', '/f/x', '/m/handoff/x']
      .map((path) => [path, path, {}] as const),
  ] as [string, string, Record<string, unknown>][])('never answers %s', (_name, path, over) => {
    const worker = load(PWA);
    expect(navigate(worker, path, over)).not.toHaveBeenCalled();
    expect(worker.fetchMock).not.toHaveBeenCalled();
  });

  it('leaves every public top-level page folder to the browser', () => {
    // A new folder in src/app lands here: add it to SKIP in public/sw.js, or below if it belongs to the staff app.
    const staff = ['auth', 'fonts', 'manifest.webmanifest'];
    const folders = readdirSync(join(process.cwd(), 'src', 'app'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !/^[(_]/.test(entry.name)).map((entry) => entry.name);
    expect(folders).toContain('w');
    const answered = folders.filter((name) => navigate(load(PWA, async () => new Response('')), `/${name}/x`).mock.calls.length > 0);
    expect(answered.filter((name) => !staff.includes(name))).toEqual([]);
  });

  it('passes a page that loads through untouched, whatever its status', async () => {
    const page = new Response('page', { status: 500 });
    const respondWith = navigate(load(PWA, async () => page), '/settings');
    expect(await respondWith.mock.calls[0][0]).toBe(page);
  });

  it('answers a page that cannot load with the escaped, translated offline page', async () => {
    const response = (await navigate(load(PWA), '/inbox').mock.calls[0][0]) as Response;
    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const html = await response.text();
    expect(html).toContain('<html lang="es">');
    expect(html).toContain('Sin conexión');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).toContain('&quot;Otra&quot;');
    expect(html).not.toContain('<script');
  });

  it('falls back to English for a bad language tag', async () => {
    const response = (await navigate(load('pwa=1&lang=%22%3E%3Cb%3E'), '/inbox').mock.calls[0][0]) as Response;
    const html = await response.text();
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('You are offline');
  });

  const CHAT = { v: 1, title: 'Asha', body: 'Is my order ready?', link: '/inbox?c=abc', tag: 'conv-abc', count: 1 };
  /** What the alert showed, and where a click on it went. */
  async function push(data?: { json: () => unknown }) {
    const { handlers, scope } = load('title=T&body=B');
    const waits: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => { waits.push(promise); };
    handlers.get('push')!({ waitUntil, data });
    expect(scope.registration.showNotification).toHaveBeenCalledTimes(1);
    const [title, options] = scope.registration.showNotification.mock.calls[0] as unknown as [string, { body: string; tag: string; data: { link: string } }];
    handlers.get('notificationclick')!({ waitUntil, notification: { close: vi.fn(), data: options.data } });
    await Promise.all(waits);
    return { title, body: options.body, tag: options.tag, opened: (scope.clients.openWindow.mock.calls as unknown as [string][])[0][0] };
  }

  it('shows a payload and opens its chat', async () => {
    expect(await push({ json: () => CHAT })).toEqual({ title: 'Asha', body: 'Is my order ready?', tag: 'conv-abc', opened: `${ORIGIN}/inbox?c=abc` });
    const long = await push({ json: () => ({ ...CHAT, title: 'x'.repeat(300), body: 'y'.repeat(900), tag: 'a b' }) });
    expect([long.title.length, long.body.length, long.tag]).toEqual([80, 200, 'bodhinox-notification']);
  });

  it('adds the number of new messages to the title, and uses its own title for the summary', async () => {
    const title = async (over: object) => (await push({ json: () => ({ ...CHAT, ...over }) })).title;
    expect(await title({ count: 3 })).toBe('Asha (3)');
    for (const count of [1, 0, -2, 2.5, '9', 1e9, undefined]) expect(await title({ count }), String(count)).toBe('Asha');
    expect(await push({ json: () => ({ ...CHAT, title: '', body: '3 new notifications', link: '/notifications', count: 3 }) }))
      .toMatchObject({ title: 'T', body: '3 new notifications', opened: `${ORIGIN}/notifications` });
  });

  it.each([
    ['no data', undefined],
    ['text that is not JSON', { json: () => { throw new SyntaxError('x'); } }],
    ['another version', { json: () => ({ ...CHAT, v: 2 }) }],
    ['a title that is not text', { json: () => ({ ...CHAT, title: 7 }) }],
    ['null', { json: () => null }],
  ])('still shows the generic alert for %s', async (_name, data) => {
    expect(await push(data)).toEqual({ title: 'T', body: 'B', tag: 'bodhinox-notification', opened: `${ORIGIN}/notifications` });
  });

  it.each(['//evil.example', 'https://evil.example/x', '/\\evil.example', '/\tx', 'javascript:alert(1)', `/${'x'.repeat(600)}`, 42, undefined])(
    'never opens %j', async (link) => {
      expect((await push({ json: () => ({ ...CHAT, link }) })).opened).toBe(`${ORIGIN}/notifications`);
    });

  it('stores nothing and loads no other script', () => {
    expect(SOURCE).not.toMatch(/\bcaches\b|importScripts|indexedDB/);
  });

  it.each(['title=T&body=B', PWA])('still shows the generic alert and opens the notification list (%#)', async (query) => {
    const { handlers, scope } = load(query);
    const waits: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => { waits.push(promise); };
    handlers.get('push')!({ waitUntil });
    expect(scope.registration.showNotification).toHaveBeenCalledWith('T', expect.objectContaining({ body: 'B' }));
    handlers.get('notificationclick')!({ waitUntil, notification: { close: vi.fn() } });
    await Promise.all(waits);
    expect(scope.clients.openWindow).toHaveBeenCalledWith(`${ORIGIN}/notifications`);
  });
});
