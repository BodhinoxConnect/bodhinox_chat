// V1.2 website chat, wave 2: the five anonymous /api/public/webchat routes end to end on PostgreSQL
// (real widget lookup, real rate limits, real writes): a visit, a message, polling, read marks, the
// cross-widget and cross-workspace refusals, the switch, and responses that never carry internal ids.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// File storage is not part of the test environment; the row lookup in front of it is real.
vi.mock('@/lib/storage/server', async (original) => ({
  ...(await original<typeof import('@/lib/storage/server')>()),
  getMedia: async () => ({ contentType: 'image/png', object: { Body: { transformToWebStream: () => new Blob(['picture']).stream() } } }),
}));

import { disconnectDatabases } from '@/lib/db/prisma';
import { __resetRateLimitForTests, RATE_LIMITS, rateLimitStorageKey } from '@/lib/rate-limit';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture,
} from '@/test/tenancy/fixtures';
import { GET as asset } from '@/app/api/public/webchat/[key]/asset/[mediaId]/route';
import { GET as config } from '@/app/api/public/webchat/[key]/config/route';
import { GET as poll, POST as message } from '@/app/api/public/webchat/[key]/messages/route';
import { POST as read } from '@/app/api/public/webchat/[key]/read/route';
import { POST as session } from '@/app/api/public/webchat/[key]/session/route';
import { DEFAULT_DISPLAY_RULES, publicDisplay } from './display-rules';
import { clearWidgetGateCache } from './public-config';
import { visitorTokenHash } from './visitor-token';

const databases = fixtureDatabaseUrls();
const APP = 'https://app.webchat.test';
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const key = () => `wk_${randomBytes(18).toString('base64url')}`;
const params = (k: string) => ({ params: Promise.resolve({ key: k }) });
let ip = 0;
const headers = (token?: string, extra: Record<string, string> = {}) => ({
  origin: APP, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-forwarded-for': `203.0.113.${ip}`,
  ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra,
});
const req = (path: string, method: string, body?: unknown, token?: string, extra: Record<string, string> = {}) =>
  new Request(`${APP}/api/public/webchat/${path}`, { method, headers: headers(token, extra), body: body === undefined ? undefined : JSON.stringify(body) });

let a: TenantFixture, b: TenantFixture;
let keyA = '', keyA2 = '', keyB = '';
const accountIds: string[] = [];

async function widget(t: TenantFixture): Promise<string> {
  const k = key();
  await q('INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,$2,$3,$4)',
    [t.accountId, `R ${randomUUID().slice(0, 8)}`, k, ['shop.example.com']]);
  return k;
}
async function visit(k: string): Promise<string> {
  const response = await session(req(`${k}/session`, 'POST', { page_url: 'https://shop.example.com/' }), params(k));
  expect(response.status).toBe(201);
  return (await response.json()).visitor_token;
}
const say = (k: string, token: string, text: string, id: string = randomUUID()) =>
  message(req(`${k}/messages`, 'POST', { text, client_message_id: id }, token), params(k));

describe.skipIf(!databases)('website chat public routes on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    process.env.WEBCHAT_ENABLED = 'true';
    process.env.APP_URL = APP;
    ({ a, b } = await createTenantPair({ label: 'webchat-routes' }));
    accountIds.push(a.accountId, b.accountId);
    for (const t of [a, b]) await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
      VALUES ($1, '{"web_chat":true}'::jsonb, '{}'::jsonb, 'web chat routes test', 'ops@bodhinox.test')
      ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [t.accountId]);
    keyA = await widget(a);
    keyA2 = await widget(a);
    keyB = await widget(b);
  });

  beforeEach(() => {
    ip += 1;
    __resetRateLimitForTests();
    clearWidgetGateCache();
    process.env.WEBCHAT_ENABLED = 'true';
  });

  afterAll(async () => {
    delete process.env.WEBCHAT_ENABLED;
    if (databases) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [accountIds]).catch(() => undefined);
      await q("DELETE FROM auth_rate_limits WHERE key LIKE 'webchat:%'").catch(() => undefined);
      await cleanupTenants(accountIds);
      await closeFixture();
    }
    await disconnectDatabases();
  });

  it('config, session, message, poll and read work end to end and leak no internal id', async () => {
    const cfg = await config(req(`${keyA}/config`, 'GET'), params(keyA));
    expect(cfg.status).toBe(200);
    const token = await visit(keyA);
    expect(token).toMatch(/^wv_/);
    const again = await session(req(`${keyA}/session`, 'POST', { page_url: 'https://shop.example.com/' }, token), params(keyA));
    expect(await again.json()).toEqual({ has_chat: false });
    const clientId = randomUUID();
    const sent = await say(keyA, token, 'Hello from the site', clientId);
    expect(sent.status).toBe(201);
    const stored = await sent.json();
    const duplicate = await say(keyA, token, 'Hello from the site', clientId);
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ ...stored, duplicate: true });
    const [{ conversation_id: conversationId }] = await q<{ conversation_id: string }>('SELECT conversation_id FROM messages WHERE id=$1', [stored.id]);
    await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status)
      VALUES($1,$2,'agent','text','We do ship','sent')`, [a.accountId, conversationId]);
    const polled = await poll(req(`${keyA}/messages`, 'GET', undefined, token), params(keyA));
    const body = await polled.json();
    expect(body.messages.map((m: { from: string; text: string }) => [m.from, m.text]))
      .toEqual([['visitor', 'Hello from the site'], ['team', 'We do ship']]);
    expect((await (await read(req(`${keyA}/read`, 'POST', {}, token), params(keyA))).json())).toEqual({ ok: true });
    expect((await q<{ status: string }>("SELECT status FROM messages WHERE conversation_id=$1 AND sender_type='agent'", [conversationId]))[0].status).toBe('read');
    const resumed = await session(req(`${keyA}/session`, 'POST', { page_url: 'https://shop.example.com/' }, token), params(keyA));
    expect(await resumed.json()).toEqual({ has_chat: true });
    const text = JSON.stringify([body, stored]);
    for (const internal of [a.accountId, conversationId, a.users.owner.userId]) expect(text).not.toContain(internal);
  });

  it('[v1.2-w6] serves only the pictures the widget names, and never another workspace\'s', async () => {
    const image = async (t: TenantFixture) => (await q<{ id: string }>(`INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size,in_library)
      VALUES($1,'chat-media',$2,'image/png',100,true) RETURNING id::text`, [t.accountId, `account-${t.accountId}/library/${randomUUID()}`]))[0].id;
    const [launcher, other, foreign] = [await image(a), await image(a), await image(b)];
    // Written straight into the table: the admin API would refuse B's picture.
    await q('UPDATE web_widgets SET appearance=$2::jsonb WHERE public_key=$1', [keyA2, JSON.stringify({ launcher_image: launcher, avatar: foreign })]);
    const get = (k: string, mediaId: string) => asset(req(`${k}/asset/${mediaId}`, 'GET'), { params: Promise.resolve({ key: k, mediaId }) });
    const served = await get(keyA2, launcher);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe('picture');
    expect(served.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    for (const [k, id] of [[keyA2, other], [keyA2, foreign], [keyA, launcher], [keyB, foreign], [keyB, launcher]]) {
      const response = await get(k, id);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ code: 'not_found' });
    }
    const cfg = await (await config(req(`${keyA2}/config`, 'GET'), params(keyA2))).json();
    expect(cfg.launcher.image).toBe(`/api/public/webchat/${keyA2}/asset/${launcher}`);
    expect(JSON.stringify(cfg)).not.toMatch(new RegExp(`${a.accountId}|${foreign}|library`));
    process.env.WEBCHAT_ENABLED = 'false';
    expect((await get(keyA2, launcher)).status).toBe(404);
  });

  it('[v1.2-w7] config carries the stored display rules, and off_hours outside the working hours', async () => {
    const k = await widget(a);
    const rules = { ...DEFAULT_DISPLAY_RULES, pages: { mode: 'except' as const, patterns: ['/cart'] }, schedule: 'working_hours' as const };
    await q('UPDATE web_widgets SET display_rules=$2::jsonb WHERE public_key=$1', [k, JSON.stringify(rules)]);
    const display = async () => (await (await config(req(`${k}/config`, 'GET'), params(k))).json()).display;
    expect(await display()).toEqual(publicDisplay(rules, { away: false, teaserText: '' }));
    // Open for one minute on another day of the week: away now.
    const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][(new Date().getUTCDay() + 3) % 7];
    await q(`INSERT INTO workspace_inbox_settings(account_id,timezone,working_hours) VALUES($1,'UTC',$2::jsonb)
      ON CONFLICT (account_id) DO UPDATE SET timezone='UTC', working_hours=EXCLUDED.working_hours`, [a.accountId, JSON.stringify({ [day]: [{ start: '00:00', end: '00:01' }] })]);
    clearWidgetGateCache();
    expect(await display()).toEqual(publicDisplay(rules, { away: true, teaserText: '' }));
    process.env.WEBCHAT_ENABLED = '';
    expect((await config(req(`${k}/config`, 'GET'), params(k))).status).toBe(404);
  });

  it('stores device, browser and country on a new visit, never the user-agent or an IP (v1.2-w8)', async () => {
    const PHONE = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
    const EDGE = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
    const open = (extra: Record<string, string>, token?: string) =>
      session(req(`${keyA}/session`, 'POST', { page_url: 'https://shop.example.com/' }, token, extra), params(keyA));
    const rows = (token: string) => q<Record<string, unknown>>(`SELECT s.* FROM web_chat_sessions s JOIN web_visitors v ON v.id=s.web_visitor_id
      WHERE v.token_hash=$1`, [visitorTokenHash(token)]);
    const opened = async (extra: Record<string, string>) => {
      const response = await open(extra);
      expect(response.status).toBe(201);
      return (await response.json()).visitor_token as string;
    };
    try {
      process.env.GEO_COUNTRY_HEADER = 'CF-IPCountry';
      const token = await opened({ 'user-agent': PHONE, 'cf-ipcountry': 'in' });
      expect(await rows(token)).toMatchObject([{ device: 'mobile', browser: 'chrome', country: 'IN' }]);
      // A visit resumed within 30 minutes keeps its first values.
      expect((await open({ 'user-agent': EDGE, 'cf-ipcountry': 'us' }, token)).status).toBe(200);
      const stored = await rows(token);
      expect(stored).toMatchObject([{ device: 'mobile', browser: 'chrome', country: 'IN' }]);
      expect(JSON.stringify(stored)).not.toMatch(/Mozilla|203\.0\.113/);
      const junk = await opened({ 'user-agent': 'x', 'cf-ipcountry': "IN'; DROP" });
      expect(await rows(junk)).toMatchObject([{ device: 'desktop', browser: 'other', country: null }]);
      delete process.env.GEO_COUNTRY_HEADER;
      const unset = await opened({ 'cf-ipcountry': 'IN' });
      expect(await rows(unset)).toMatchObject([{ country: null }]);
      // left-c: the device's time zone gives the country, and is itself never stored.
      const zoned = (await (await session(req(`${keyA}/session`, 'POST', { page_url: 'https://shop.example.com/', time_zone: 'Asia/Calcutta' }), params(keyA))).json()).visitor_token as string;
      const zonedRows = await rows(zoned);
      expect(zonedRows).toMatchObject([{ country: 'IN' }]);
      expect(JSON.stringify(zonedRows)).not.toMatch(/Calcutta|Kolkata/);
      const count = async () => (await q<{ n: number }>('SELECT count(*)::int AS n FROM web_chat_sessions WHERE account_id=$1', [a.accountId]))[0].n;
      const before = await count();
      process.env.WEBCHAT_ENABLED = 'false';
      expect((await open({ 'user-agent': PHONE })).status).toBe(404);
      expect(await count()).toBe(before);
    } finally {
      delete process.env.GEO_COUNTRY_HEADER;
    }
  });

  it('a token is unknown on another widget of the same workspace and on another workspace', async () => {
    const token = await visit(keyA);
    await say(keyA, token, 'mine');
    for (const k of [keyA2, keyB]) {
      expect((await poll(req(`${k}/messages`, 'GET', undefined, token), params(k))).status).toBe(401);
      expect((await say(k, token, 'cross')).status).toBe(401);
      expect((await read(req(`${k}/read`, 'POST', {}, token), params(k))).status).toBe(401);
    }
    expect(await q("SELECT 1 FROM messages WHERE content_text='cross'")).toHaveLength(0);
  });

  it('switch off, unknown key and a disallowed page answer without writing', async () => {
    const before = await q<{ n: number }>('SELECT count(*)::int AS n FROM web_visitors');
    process.env.WEBCHAT_ENABLED = 'false';
    expect((await session(req(`${keyA}/session`, 'POST', { page_url: 'https://shop.example.com/' }), params(keyA))).status).toBe(404);
    // Every public route (the public/ prefix is exempt from cross-tenant.routes; covered here) is a plain 404 while off.
    const token = `wv_${randomBytes(32).toString('base64url')}`;
    for (const response of [
      await config(req(`${keyA}/config`, 'GET'), params(keyA)),
      await poll(req(`${keyA}/messages`, 'GET', undefined, token), params(keyA)),
      await say(keyA, token, 'off'),
      await read(req(`${keyA}/read`, 'POST', {}, token), params(keyA)),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ code: 'not_found' });
    }
    process.env.WEBCHAT_ENABLED = 'true';
    const unknown = key();
    expect((await session(req(`${unknown}/session`, 'POST', { page_url: 'https://shop.example.com/' }), params(unknown))).status).toBe(404);
    expect((await session(req(`${keyA}/session`, 'POST', { page_url: 'https://evil.test/' }), params(keyA))).status).toBe(403);
    expect((await session(req(`${keyA}/session`, 'POST', { page_url: 'https://shop.example.com/' }, undefined,
      { origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' }), params(keyA))).status).toBe(403);
    expect(await q<{ n: number }>('SELECT count(*)::int AS n FROM web_visitors')).toEqual(before);
  });

  it('the per-visitor message budget answers 429 with Retry-After and stores nothing more', async () => {
    const token = await visit(keyA);
    let last: Response | null = null;
    for (let i = 0; i < 21; i++) last = await say(keyA, token, `n${i}`);
    expect(last!.status).toBe(429);
    expect(Number(last!.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await q("SELECT 1 FROM messages WHERE content_text='n20'")).toHaveLength(0);
  });

  it('500 messages with made-up tokens answer 401, spend no widget budget and write only the per-IP counters', async () => {
    const [{ id: widgetId }] = await q<{ id: string }>('SELECT id::text AS id FROM web_widgets WHERE public_key=$1', [keyA]);
    const widgetKey = rateLimitStorageKey(`webchat:message-widget:${widgetId}:widget`, RATE_LIMITS.webchatMessageWidget.windowMs);
    const widgetBefore = await q<{ attempts: number }>('SELECT attempts FROM auth_rate_limits WHERE key=$1', [widgetKey]);
    const [{ n: rowsBefore }] = await q<{ n: number }>('SELECT count(*)::int AS n FROM auth_rate_limits');
    const ips = Array.from({ length: 5 }, (_, i) => `198.51.100.${(ip % 50) * 5 + i}`);
    for (let i = 0; i < 500; i++) {
      const fake = `wv_${randomBytes(32).toString('base64url')}`;
      const response = await message(req(`${keyA}/messages`, 'POST', { text: 'spam', client_message_id: randomUUID() }, fake,
        { 'x-forwarded-for': ips[i % ips.length] }), params(keyA));
      expect(response.status).toBe(401);
    }
    expect(await q<{ attempts: number }>('SELECT attempts FROM auth_rate_limits WHERE key=$1', [widgetKey])).toEqual(widgetBefore);
    const [{ n: rowsAfter }] = await q<{ n: number }>('SELECT count(*)::int AS n FROM auth_rate_limits');
    expect(rowsAfter - rowsBefore).toBeLessThanOrEqual(ips.length);
    expect(await q("SELECT 1 FROM messages WHERE content_text='spam'")).toHaveLength(0);
  });
});
