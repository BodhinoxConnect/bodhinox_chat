import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ persist: vi.fn() }));
vi.mock('@/lib/meta-ads/leads', () => ({ persistPageWebhook: h.persist }));
/** v2.3-f: the Messenger part writes through the worker client. */
const db = vi.hoisted(() => ({ live: [] as unknown[], writes: [] as { sql: string; values: unknown[] }[], fail: false }));
vi.mock('@/lib/db/prisma', () => {
  const run = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (db.fail) throw new Error('db down');
    const sql = strings.join('?');
    if (sql.includes('crm_resolve_messenger_page')) return db.live;
    db.writes.push({ sql, values });
    return [{ id: 'receipt-m' }];
  };
  return { getWorkerPrisma: () => ({ $queryRaw: run, $transaction: (work: (tx: unknown) => unknown) => work({ $queryRaw: run, $executeRaw: run }) }) };
});

import { GET, POST } from './route';

const SECRET = 'app-secret';
const env = { META_ADS_ENABLED: 'true', META_APP_ID: '1', META_APP_SECRET: SECRET, META_ADS_LOGIN_CONFIG_ID: '2', META_PAGE_WEBHOOK_VERIFY_TOKEN: 'verify-me' };
const enable = () => { for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v); };
const sign = (body: string) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
const post = (body: string, signature: string | null = sign(body)) =>
  POST(new Request('http://localhost/api/meta/page-webhook', {
    method: 'POST', body, headers: signature ? { 'x-hub-signature-256': signature } : {},
  }));
const verify = (qs: string) => GET(new Request(`http://localhost/api/meta/page-webhook?${qs}`));
const PAGE = JSON.stringify({ object: 'page', entry: [{ id: '111', changes: [{ field: 'leadgen', value: { leadgen_id: '9', page_id: '111' } }] }] });

beforeEach(() => {
  vi.clearAllMocks();
  h.persist.mockResolvedValue('receipt-1');
});
afterEach(() => vi.unstubAllEnvs());

describe('GET verify', () => {
  it('echoes the challenge only for the configured token', async () => {
    enable();
    const ok = await verify('hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=abc123');
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('abc123');
    expect((await verify('hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc123')).status).toBe(403);
    expect((await verify('hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=%3Cscript%3E')).status).toBe(403);
    expect((await verify(`hub.mode=subscribe&hub.verify_token=${'a'.repeat(513)}&hub.challenge=1`)).status).toBe(403);
  });

  it('refuses while the feature is off or the token is not set', async () => {
    enable();
    vi.stubEnv('META_PAGE_WEBHOOK_VERIFY_TOKEN', '');
    expect((await verify('hub.mode=subscribe&hub.verify_token=&hub.challenge=1')).status).toBe(403);
    enable();
    vi.stubEnv('META_ADS_ENABLED', '');
    expect((await verify('hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=1')).status).toBe(403);
  });
});

describe('POST', () => {
  it('rejects a bad signature before parsing, even while off', async () => {
    vi.stubEnv('META_APP_SECRET', SECRET);
    expect((await post(PAGE, 'sha256=00')).status).toBe(401);
    expect((await post(PAGE, null)).status).toBe(401);
    expect(h.persist).not.toHaveBeenCalled();
  });

  it('rejects payloads that are not Page webhooks', async () => {
    enable();
    const wa = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
    expect((await post(wa)).status).toBe(400);
    expect((await post('not json')).status).toBe(400);
    const many = JSON.stringify({ object: 'page', entry: Array.from({ length: 101 }, () => ({ changes: [] })) });
    expect((await post(many)).status).toBe(400);
    expect(h.persist).not.toHaveBeenCalled();
  });

  it('acknowledges and stores nothing while the feature is off', async () => {
    vi.stubEnv('META_APP_SECRET', SECRET);
    const res = await post(PAGE);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ignored' });
    expect(h.persist).not.toHaveBeenCalled();
  });

  it('persists a signed delivery, and asks Meta to retry when storage fails', async () => {
    enable();
    const res = await post(PAGE);
    expect(await res.json()).toEqual({ status: 'received', receipt_id: 'receipt-1' });
    expect(h.persist).toHaveBeenCalledWith(PAGE, JSON.parse(PAGE));
    h.persist.mockRejectedValueOnce(new Error('db down'));
    expect((await post(PAGE)).status).toBe(503);
  });

  it('caps the body at 2 MB', async () => {
    enable();
    const big = JSON.stringify({ object: 'page', entry: [], pad: 'x'.repeat(2 * 1024 * 1024) });
    expect((await post(big)).status).toBe(413);
    expect(h.persist).not.toHaveBeenCalled();
  });
});

describe('[v2.3-f] Messenger on the same callback', () => {
  const APP = '1', LIVE = '111', OTHER = '222', PSID = '9001';
  const message = (page: string, part: Record<string, unknown> = { mid: 'm_1', text: 'secret words' }) =>
    ({ sender: { id: PSID }, recipient: { id: page }, timestamp: 1_800_000_000_000, message: part });
  const lead = { field: 'leadgen', value: { leadgen_id: '9', page_id: LIVE } };
  const delivery = (...entry: unknown[]) => JSON.stringify({ object: 'page', entry });
  /** What the receipts hold, and the job of each. */
  const stored = () => db.writes.filter((w) => w.sql.includes('webhook_receipts')).map((w) => [w.values[1], JSON.parse(w.values[2] as string)]);
  const messengerOnly = () => { vi.stubEnv('META_APP_SECRET', SECRET); vi.stubEnv('META_APP_ID', APP); vi.stubEnv('MESSENGER_ENABLED', 'true'); vi.stubEnv('META_PAGE_WEBHOOK_VERIFY_TOKEN', 'verify-me'); };
  beforeEach(() => Object.assign(db, { live: [{ page_id: LIVE, messenger_page_id: 'row-1' }], writes: [], fail: false }));

  it('answers the verify step with ads off, only for the token', async () => {
    messengerOnly();
    expect((await verify('hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=abc123')).status).toBe(200);
    expect((await verify('hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc123')).status).toBe(403);
    vi.stubEnv('META_PAGE_WEBHOOK_VERIFY_TOKEN', '');
    expect((await verify('hub.mode=subscribe&hub.verify_token=&hub.challenge=abc123')).status).toBe(403);
  });

  it('checks the signature and the size before anything else', async () => {
    messengerOnly();
    expect((await post(delivery({ id: LIVE, messaging: [message(LIVE)] }), 'sha256=00')).status).toBe(401);
    expect((await post(JSON.stringify({ object: 'page', entry: [], pad: 'x'.repeat(2 * 1024 * 1024) }))).status).toBe(413);
    expect(db.writes).toEqual([]);
  });

  it('with ads off keeps a connected Page\'s messages and taps only, one receipt with its job per Page', async () => {
    messengerOnly();
    const body = delivery(
      { id: LIVE, time: 1, messaging: [message(LIVE), { sender: { id: PSID }, recipient: { id: LIVE }, timestamp: 1, read: { watermark: 1 } }, message(OTHER)] },
      { id: OTHER, messaging: [message(OTHER, { mid: 'm_2', text: 'not connected' })] },
      { id: LIVE, messaging: [message(LIVE, { mid: 'm_3', text: 'a\0b' })], changes: [lead], standby: [message(LIVE)] });
    const response = await post(body);
    expect([response.status, await response.json()]).toEqual([200, { status: 'received' }]);
    expect(h.persist).not.toHaveBeenCalled();
    expect(stored()).toEqual([[expect.stringMatching(/^meta_messenger:[0-9a-f]{64}:111$/), { messengerPageId: 'row-1', pageId: LIVE,
      events: [message(LIVE), message(LIVE, { mid: 'm_3', text: 'ab' })] }]]);
    expect(db.writes.filter((w) => w.sql.includes('INSERT INTO jobs')).map((w) => w.values.slice(0, 3)))
      .toEqual([['messenger.webhook', JSON.stringify({ receiptId: 'receipt-m' }), 'msgrwebhook:receipt-m']]);
  });

  it('splits a mixed delivery: the lead part without a message, the messages without the lead', async () => {
    enable();
    vi.stubEnv('MESSENGER_ENABLED', 'true');
    const body = delivery({ id: LIVE, time: 5, changes: [lead], messaging: [message(LIVE)] }, { id: OTHER, messaging: [message(OTHER)] });
    expect(await (await post(body)).json()).toEqual({ status: 'received', receipt_id: 'receipt-1' });
    expect(h.persist.mock.calls).toEqual([[body, { object: 'page', entry: [{ id: LIVE, time: 5, changes: [lead] }] }]]);
    expect(stored()).toHaveLength(1);
    // Neither alone writes for the other.
    vi.clearAllMocks();
    db.writes = [];
    await post(delivery({ id: LIVE, messaging: [message(LIVE)] }));
    expect([h.persist.mock.calls, stored().length]).toEqual([[], 1]);
    db.writes = [];
    await post(PAGE);
    expect([h.persist.mock.calls, db.writes]).toEqual([[[PAGE, JSON.parse(PAGE)]], []]);
  });

  it('a mixed delivery whose messages cannot be stored is asked for again, whole, with the same receipt key', async () => {
    enable();
    vi.stubEnv('MESSENGER_ENABLED', 'true');
    const body = delivery({ id: LIVE, time: 5, changes: [lead], messaging: [message(LIVE)] });
    db.fail = true;
    expect((await post(body)).status).toBe(503);
    expect([h.persist.mock.calls.length, stored()]).toEqual([1, []]);
    db.fail = false;
    expect((await post(body)).status).toBe(200);
    // The lead part is the same call: persistPageWebhook finds its first receipt by the raw body.
    expect(h.persist.mock.calls[1]).toEqual(h.persist.mock.calls[0]);
    expect(stored()).toHaveLength(1);
  });

  it('keeps only the fields that are read: odd keys and depth never reach the database', async () => {
    messengerOnly();
    const deep = '['.repeat(20_000) + ']'.repeat(20_000);
    const odd = JSON.stringify({ mid: 'm_1', text: 'hi', nlp: { 'a\0b': 1 }, '\ud800': 2, attachments: [{ type: 'image', title: 'secret title', payload: { url: 'https://a.test/x', extra: 1 } }] });
    const event = `{"sender":{"id":"${PSID}","user_ref":"r"},"recipient":{"id":"${LIVE}"},"timestamp":5,"message":${odd.slice(0, -1)},"deep":${deep}}}`;
    expect((await post(`{"object":"page","entry":[{"id":"${LIVE}","messaging":[${event}]}]}`)).status).toBe(200);
    expect(stored()[0][1].events).toEqual([{ sender: { id: PSID }, recipient: { id: LIVE }, timestamp: 5,
      message: { mid: 'm_1', text: 'hi', attachments: [{ type: 'image', payload: { url: 'https://a.test/x' } }] } }]);
  });

  it('answers 200 and stores nothing for a Page without a live connection, for our own echo, and with both switches off', async () => {
    messengerOnly();
    db.live = [];
    const body = delivery({ id: LIVE, messaging: [message(LIVE)] });
    const ignored = async (raw: string) => { const r = await post(raw); return [r.status, await r.json()]; };
    expect(await ignored(body)).toEqual([200, { status: 'ignored' }]);
    db.live = [{ page_id: LIVE, messenger_page_id: 'row-1' }];
    expect(await ignored(delivery({ id: LIVE, messaging: [{ sender: { id: LIVE }, recipient: { id: PSID }, message: { is_echo: true, app_id: 1, mid: 'm_4', text: 'ours' } }] })))
      .toEqual([200, { status: 'ignored' }]);
    for (const messaging of [null, 'x', [null, 7, {}]]) expect(await ignored(delivery({ id: LIVE, messaging }))).toEqual([200, { status: 'ignored' }]);
    vi.stubEnv('MESSENGER_ENABLED', 'TRUE');
    db.fail = true; // Not even asked.
    expect(await ignored(body)).toEqual([200, { status: 'ignored' }]);
    // Ads on, Messenger off: a message is not kept in the lead receipt either.
    enable();
    expect(await ignored(body)).toEqual([200, { status: 'ignored' }]);
    expect([h.persist.mock.calls, db.writes]).toEqual([[], []]);
  });

  it('asks Meta to send again only when the database fails, and takes the up to 1,000 updates of one delivery', async () => {
    messengerOnly();
    db.fail = true;
    expect((await post(delivery({ id: LIVE, messaging: [message(LIVE)] }))).status).toBe(503);
    db.fail = false;
    const many = (n: number) => delivery(...Array.from({ length: n }, (_, i) => ({ id: LIVE, messaging: [message(LIVE, { mid: `m_${i}`, text: 'x' })] })));
    expect((await post(many(1000))).status).toBe(200);
    expect(stored()[0][1].events).toHaveLength(1000);
    expect((await post(many(1001))).status).toBe(400);
  });
});
