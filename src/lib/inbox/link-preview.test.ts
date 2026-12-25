// The composer's link preview (feature 241). The real crawlFetch and safeLookup run; only DNS answers and the socket are
// fakes, so nothing here reaches the network. The fake socket connects like Node does: a name goes through the `lookup`
// it was given, at connect time.
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Reply = { status?: number; type?: string; location?: string; body?: string | Buffer; hang?: boolean; drip?: boolean };
const PUBLIC = '93.184.216.34';
const h = vi.hoisted(() => ({ dns: {} as Record<string, string[][]>, lookups: [] as string[] }));
vi.mock('node:dns', async (importOriginal) => {
  // Each name has a list of answers, one per lookup; the last one stays.
  const lookup = (host: string, _options: unknown, callback: (error: null, addresses: { address: string; family: number }[]) => void) => {
    h.lookups.push(host);
    const answers = h.dns[host] ?? [['93.184.216.34']];
    const now = answers.length > 1 ? answers.shift()! : answers[0];
    setImmediate(() => callback(null, now.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))));
  };
  return { ...(await importOriginal<typeof import('node:dns')>()), lookup };
});

import { loadLinkPreview } from './link-preview';

let site: Record<string, Reply> = {};
/** Pages asked for on an open connection, and the headers sent. */
let connected: { url: string; headers: Record<string, string> }[] = [];

function fakeRequest(url: URL, options: { headers: Record<string, string>; lookup?: (...args: unknown[]) => void }, onResponse: (res: unknown) => void) {
  const req = Object.assign(new EventEmitter(), { destroyed: false, destroy() { req.destroyed = true; }, end() {
    const connect = () => {
      connected.push({ url: url.href, headers: options.headers });
      const reply = site[url.href] ?? { status: 404 };
      if (reply.hang) return;
      const res = Object.assign(new EventEmitter(), {
        statusCode: reply.status ?? 200,
        headers: { 'content-type': reply.type ?? 'text/html; charset=utf-8', ...(reply.location ? { location: reply.location } : {}) },
      });
      onResponse(res);
      if (reply.drip) { const t = setInterval(() => (req.destroyed ? clearInterval(t) : res.emit('data', Buffer.from('<p>'))), 100); return; }
      const body = Buffer.from(reply.body ?? '');
      for (let at = 0; at < body.length && !req.destroyed; at += 65_536) res.emit('data', body.subarray(at, at + 65_536));
      if (!req.destroyed) res.emit('end');
    };
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host)) return void setImmediate(connect);
    if (!options.lookup) throw new Error('no lookup given: the address would not be checked');
    options.lookup(host, { all: true }, (error: Error | null) => (error ? req.emit('error', error) : connect()));
  } });
  return req;
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const page = (head: string) => `<!doctype html><html><head>${head}</head><body><h1>Heading</h1></body></html>`;
const urls = () => connected.map((c) => c.url);

beforeEach(() => {
  site = {}; connected = []; h.dns = {}; h.lookups = [];
  vi.spyOn(http, 'request').mockImplementation(fakeRequest as never);
  vi.spyOn(https, 'request').mockImplementation(fakeRequest as never);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('loadLinkPreview', () => {
  it('returns title, text and picture as data, sends no cookies or sign-in and logs nothing', async () => {
    const logs = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    site['https://www.shop.test/a'] = { body: page(`<title>Plain</title><meta property="og:title" content="Tea &amp; Co">
      <meta name="description" content="Plain text"><meta property="og:description" content="Fresh  tea"><meta property="og:image" content="/p.png">`) };
    site['https://www.shop.test/p.png'] = { type: 'image/png', body: PNG };
    expect(await loadLinkPreview('https://www.shop.test/a')).toEqual({
      site: 'shop.test', title: 'Tea & Co', description: 'Fresh tea', image: `data:image/png;base64,${PNG.toString('base64')}` });
    for (const { headers } of connected) expect(Object.keys(headers).map((k) => k.toLowerCase()).sort()).toEqual(['accept', 'accept-encoding', 'user-agent']);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it('falls back to <title> and the description tag, and to the site name alone', async () => {
    site['https://a.test/'] = { body: page('<title>Only title</title><meta name="description" content="Words">') };
    expect(await loadLinkPreview('https://a.test/')).toEqual({ site: 'a.test', title: 'Only title', description: 'Words', image: null });
    site['https://b.test/'] = { body: '<p>nothing' };
    expect(await loadLinkPreview('https://b.test/')).toEqual({ site: 'b.test', title: null, description: null, image: null });
  });

  it('returns plain text cut to 200 characters', async () => {
    site['https://a.test/'] = { body: page(`<svg><title>Icon</title></svg><!-- <meta property="og:title" content="Comment"> -->
      <title>&lt;script&gt;alert(1)&lt;/script&gt;Hi <b>there</b>&#x202e;&#7;</title><meta property="og:description" content="&lt;img src=x onerror=y&gt;${'é'.repeat(300)}">`) };
    const preview = await loadLinkPreview('https://a.test/');
    expect(preview!.title).toBe('alert(1) Hi there');
    expect(preview!.description).toBe('é'.repeat(200));
  });

  it('follows three redirects, each one looked up again, and refuses a fourth and a loop', async () => {
    for (let i = 0; i < 4; i++) site[`https://r.test/${i}`] = { status: 302, location: `/${i + 1}` };
    site['https://r.test/4'] = { body: page('<title>End</title>') };
    expect(await loadLinkPreview('https://r.test/1')).toMatchObject({ title: 'End' });
    expect(h.lookups).toHaveLength(4);
    connected = [];
    expect(await loadLinkPreview('https://r.test/0')).toBeNull();
    expect(urls()).toEqual([0, 1, 2, 3].map((i) => `https://r.test/${i}`));
    connected = [];
    site['https://loop.test/'] = { status: 301, location: 'https://loop.test/' };
    expect(await loadLinkPreview('https://loop.test/')).toBeNull();
    expect(connected).toHaveLength(4);
  });

  it.each([
    'http://127.0.0.1/', 'http://2130706433/', 'http://10.0.0.5/', 'http://192.168.1.1/', 'http://172.16.0.1/', 'http://169.254.169.254/latest/meta-data',
    'http://0.0.0.0/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:a00:5]/', 'http://[fe80::1]/', 'http://[fd00::1]/',
    'http://localhost/', 'http://web.railway.internal/', 'http://printer.local/', 'http://intranet/',
    'https://a.test:8443/', 'http://a.test:22/', 'https://user:pw@a.test/', 'ftp://a.test/', 'file:///etc/passwd', 'javascript:alert(1)',
    'not a link', '', `https://a.test/${'x'.repeat(2100)}`, undefined, null, 5, { href: 'https://a.test/' },
  ])('answers null for %s and never connects, as a link or as a redirect', async (url) => {
    expect(await loadLinkPreview(url)).toBeNull();
    expect(connected).toEqual([]);
    if (typeof url !== 'string' || !/^[a-z]+:/.test(url)) return;
    site['https://jump.test/'] = { status: 302, location: url };
    expect(await loadLinkPreview('https://jump.test/')).toBeNull();
    expect(urls()).toEqual(['https://jump.test/']);
  });

  it.each(['127.0.0.1', '10.1.2.3', '169.254.169.254', '::1', '::ffff:10.0.0.1', 'fe80::1', 'fd12::1'])('refuses a name that resolves to %s', async (address) => {
    h.dns['evil.test'] = [[PUBLIC, address]];
    expect(await loadLinkPreview('https://evil.test/')).toBeNull();
    expect(h.lookups).toEqual(['evil.test']);
    expect(connected).toEqual([]);
  });

  it('checks the address of every connection, so a name that changes to a private address is refused', async () => {
    h.dns['flip.test'] = [[PUBLIC], ['127.0.0.1']];
    site['https://flip.test/'] = { status: 302, location: '/again' };
    site['https://flip.test/again'] = { body: page('<title>Secret</title>') };
    expect(await loadLinkPreview('https://flip.test/')).toBeNull();
    expect(urls()).toEqual(['https://flip.test/']);

    h.dns['flip.test'] = [[PUBLIC], ['10.0.0.1']];
    connected = [];
    site['https://flip.test/'] = { body: page('<title>T</title><meta property="og:image" content="/p.png">') };
    site['https://flip.test/p.png'] = { body: PNG };
    expect(await loadLinkPreview('https://flip.test/')).toMatchObject({ title: 'T', image: null });
    expect(urls()).toEqual(['https://flip.test/']);
  });

  it('gives no picture for a private address, a redirect to one, a wrong type or more than 600 KB', async () => {
    site['https://jump.test/p'] = { status: 302, location: 'http://169.254.169.254/' };
    site['https://a.test/svg'] = { type: 'image/png', body: '<svg onload=alert(1)>' };
    site['https://a.test/gif'] = { type: 'image/png', body: 'GIF89a....' };
    site['https://a.test/pdf'] = { type: 'image/png', body: '%PDF-1.7' };
    site['https://a.test/big'] = { type: 'image/png', body: Buffer.concat([PNG, Buffer.alloc(600 * 1024)]) };
    for (const src of ['http://127.0.0.1/p.png', 'https://jump.test/p', '/svg', '/gif', '/pdf', '/big', '/missing', 'data:image/png;base64,AA', 'http://[']) {
      site['https://a.test/'] = { body: page(`<title>T</title><meta property="og:image" content="${src}">`) };
      expect(await loadLinkPreview('https://a.test/'), src).toEqual({ site: 'a.test', title: 'T', description: null, image: null });
    }
    expect(urls().some((u) => u.includes('127.0.0.1') || u.includes('169.254'))).toBe(false);
  });

  it('reads only the first 300 KB of a page', async () => {
    const filler = ' '.repeat(300 * 1024);
    site['https://a.test/'] = { body: `<title>Early</title>${filler}<meta property="og:title" content="Late">` };
    expect(await loadLinkPreview('https://a.test/')).toMatchObject({ title: 'Early' });
  });

  it('answers null for an error page and for anything that is not HTML', async () => {
    for (const reply of [{ status: 404 }, { status: 500 }, { status: 302 }, { type: 'application/json' }, { type: 'text/plain' }, { type: 'image/png' }]) {
      site['https://a.test/'] = { body: page('<title>T</title>'), ...reply };
      expect(await loadLinkPreview('https://a.test/')).toBeNull();
    }
  });

  it('stops after 5 seconds in all, picture included', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const timed = async (run: Promise<unknown>) => {
      let result: unknown = 'pending';
      void run.then((r) => { result = r; });
      const settle = () => new Promise((r) => setImmediate(r));
      for (let i = 0; i < 5; i++) await settle();
      await vi.advanceTimersByTimeAsync(4_900);
      for (let i = 0; i < 5; i++) await settle();
      expect(result).toBe('pending');
      await vi.advanceTimersByTimeAsync(200);
      for (let i = 0; i < 5; i++) await settle();
      return result;
    };
    site['https://slow.test/'] = { hang: true };
    expect(await timed(loadLinkPreview('https://slow.test/'))).toBeNull();
    site['https://slow.test/'] = { drip: true };
    expect(await timed(loadLinkPreview('https://slow.test/'))).toBeNull();
    site['https://slow.test/'] = { body: page('<title>T</title><meta property="og:image" content="/p.png">') };
    site['https://slow.test/p.png'] = { hang: true };
    expect(await timed(loadLinkPreview('https://slow.test/'))).toMatchObject({ title: 'T', image: null });
  });

  it('reads a hostile page in linear time', async () => {
    for (const flood of ['<meta ', '<title>', '<!--', '<script>', '<', '<meta content="']) {
      site['https://a.test/'] = { body: flood.repeat(Math.floor((300 * 1024) / flood.length)) };
      const t0 = performance.now();
      await loadLinkPreview('https://a.test/');
      expect(performance.now() - t0, flood).toBeLessThan(1_000);
    }
  });
});
