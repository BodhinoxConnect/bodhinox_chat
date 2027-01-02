import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Backlog 276 on PostgreSQL. CleverTap is never called: safeFetch answers as its public pages say. The flow engine is a fake.
const h = vi.hoisted(() => ({ safeFetch: vi.fn(), startFlow: vi.fn(), resolveChat: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));
vi.mock('@/lib/flows/engine', () => ({ startFlowById: h.startFlow }));
vi.mock('@/lib/whatsapp/resolve-conversation', () => ({ resolveConversationByPhone: h.resolveChat }));

const gate = vi.hoisted(() => ({ locked: false }));
vi.mock('@/lib/billing/feature-gate', async (original) => {
  const real = await original<typeof import('@/lib/billing/feature-gate')>();
  return { ...real, planIncludes: async (...args: Parameters<typeof real.planIncludes>) => !gate.locked && real.planIncludes(...args) };
});

import { POST as HOOK } from '@/app/api/hooks/clevertap/[key]/route';
import { DELETE, GET, PATCH, POST } from '@/app/api/integrations/clevertap/route';
import { POST as ROTATE } from '@/app/api/integrations/clevertap/secret/route';
import { POST as SEND_ALL } from '@/app/api/integrations/clevertap/send-all/route';
import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases } from '@/lib/db/prisma';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { handleClevertapPush, scheduleClevertapPushes } from './push';
import { handleClevertapReceive } from './receive';

const AUTH = { region: 'in1', projectId: 'W9R-486-4W5Z', passcode: 'AAE-BOD-CXUL' };
const BASE = '/api/integrations/clevertap';
const OK = { status: 200, body: { status: 'success', processed: 1, unprocessed: [] as unknown[] } };
type Reply = { status: number; body: unknown } | 'timeout';
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];

interface Call { path: string; body: { d?: { identity: string; type: string; evtName?: string; profileData?: Record<string, unknown>; evtData?: Record<string, unknown> }[]; identity?: string[] } }
let calls: Call[] = [];
let replies: Reply[] = [];

describe.skipIf(!fixtureDatabaseUrls())('CleverTap (backlog 276, real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture, b: TenantFixture;
  let phone = Math.floor(Math.random() * 800_000) + 100_000;
  const request = (t: TenantFixture, role: FixtureRole, method: string, path = '', body?: unknown, options = {}) => signedRequest(t.users[role], method, `${BASE}${path}`, body, options);
  const connect = async (t = a, body: unknown = AUTH) => (await POST(await request(t, 'admin', 'POST', '', body))).json() as Promise<{ settings: { connection: { webhook_url: string } }; secret: string | null }>;
  const choose = async (over: object = {}) => PATCH(await request(a, 'admin', 'PATCH', '', { fields: ['name', 'phone', 'tags', 'opt_in'], events: [], take_opt_outs: false, ...over }));
  const settings = async (t = a) => (await GET(await request(t, 'admin', 'GET'))).json();
  const outbox = (t = a) => q<{ kind: string; state: string; event: string | null; contact_id: string | null }>('SELECT kind, state, event, contact_id::text AS contact_id FROM clevertap_outbox WHERE account_id=$1 ORDER BY id', [t.accountId]);
  const person = async (t = a, over: { name?: string | null; out?: boolean; blocked?: boolean } = {}) => {
    const id: string = randomUUID(), number = `+9198${String(++phone).padStart(8, '0')}`;
    await q(`INSERT INTO contacts(id,account_id,user_id,name,phone,opted_out_at,blocked_at) VALUES($1,$2,$3,$4,$5,CASE WHEN $6 THEN now() END,CASE WHEN $7 THEN now() END)`,
      [id, t.accountId, t.users.owner.userId, over.name === undefined ? 'Asha' : over.name, number, over.out === true, over.blocked === true]);
    return { id, phone: number };
  };
  const clear = () => q('DELETE FROM clevertap_outbox WHERE account_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);
  const push = async (t = a) => { await q('UPDATE clevertap_connections SET next_push_at=now() WHERE account_id=$1', [t.accountId]); await handleClevertapPush(t.accountId); };
  const post = async (url: string, secret: string | null, body: unknown, headers: Record<string, string> = {}) => {
    const key = url.split('/').pop()!;
    return HOOK(new Request(url, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(secret === null ? {} : { 'X-Bodhinox-Secret': secret }), ...headers } }), { params: Promise.resolve({ key }) });
  };
  /** Runs the jobs the webhook queued, each twice, as a repeated job would. */
  const work = async (t = a) => {
    for (const { payload } of await q<{ payload: Record<string, unknown> }>("DELETE FROM jobs WHERE tenant_id=$1 AND type='clevertap.receive' RETURNING payload", [t.accountId])) {
      await handleClevertapReceive(t.accountId, payload);
      await handleClevertapReceive(t.accountId, payload);
    }
  };
  const receipts = async (t = a) => (await q<{ status: string; reason: string | null; fields: unknown }>('SELECT status, reason, fields FROM clevertap_receipts WHERE account_id=$1 ORDER BY received_at, id', [t.accountId]));
  const contact = async (id: string) => (await q<{ name: string | null; email: string | null; opted_out_at: Date | null; opted_in_at: Date | null; opt_out_source: string | null }>(
    'SELECT name, email, opted_out_at, opted_in_at, opt_out_source FROM contacts WHERE id=$1', [id]))[0];

  beforeAll(async () => { pair = await createTenantPair({ label: 'ct276' }); ({ a, b } = pair); }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('CLEVERTAP_ENABLED', 'true');
    process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
    calls = []; replies = [];
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(async (url: string, init: { body: string }) => {
      const u = new URL(url);
      if (u.search === '?dryRun=1') return { ok: true, status: init.body ? 200 : 400, body: JSON.stringify(OK.body) };
      calls.push({ path: u.pathname, body: JSON.parse(init.body) });
      const next = replies.shift() ?? OK;
      return next === 'timeout' ? { ok: false, error: 'timeout' } : { ok: true, status: next.status, body: JSON.stringify(next.body) };
    });
    h.startFlow.mockReset(); h.startFlow.mockResolvedValue({ outcome: 'started' });
    h.resolveChat.mockReset(); h.resolveChat.mockResolvedValue({ conversationId: randomUUID() });
    for (const table of ['clevertap_connections', 'clevertap_outbox', 'clevertap_deletions', 'clevertap_receipts'])
      await q(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [[a.accountId, b.accountId]]);
    await q("DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[]) AND type LIKE 'clevertap.%'", [[a.accountId, b.accountId]]);
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    // Also proves that a whole workspace with a connection can be deleted.
    if (pair) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('switched off: every address is 404 except disconnect, and the worker does nothing', async () => {
    const { settings: s, secret } = await connect();
    await person();
    vi.stubEnv('CLEVERTAP_ENABLED', '');
    expect((await GET(await request(a, 'admin', 'GET'))).status).toBe(404);
    expect((await POST(await request(a, 'admin', 'POST', '', AUTH))).status).toBe(404);
    expect((await choose()).status).toBe(404);
    expect((await ROTATE(await request(a, 'admin', 'POST', '/secret'))).status).toBe(404);
    expect((await SEND_ALL(await request(a, 'admin', 'POST', '/send-all'))).status).toBe(404);
    expect((await post(s.connection.webhook_url, secret, { profiles: [] })).status).toBe(404);
    await push();
    expect(await scheduleClevertapPushes(Date.now(), true)).toBe(0);
    expect(calls).toEqual([]);
    expect((await DELETE(await request(a, 'admin', 'DELETE'))).status).toBe(200);
    expect(await outbox()).toEqual([]);
  });

  it('collects nothing for a workspace that is not connected', async () => {
    const { id } = await person();
    await q('DELETE FROM contacts WHERE id=$1', [id]);
    expect(await outbox()).toEqual([]);
    expect(await q('SELECT 1 FROM clevertap_deletions WHERE account_id=$1', [a.accountId])).toEqual([]);
  });

  it('only admins, with proof of origin; passcode and secret are stored sealed and never come back', async () => {
    for (const role of ['agent', 'viewer'] as const) {
      expect((await GET(await request(a, role, 'GET'))).status).toBe(403);
      expect((await POST(await request(a, role, 'POST', '', AUTH))).status).toBe(403);
      expect((await DELETE(await request(a, role, 'DELETE'))).status).toBe(403);
    }
    for (const options of [{ omitCsrf: true }, { origin: 'https://evil.example' }])
      expect((await POST(await request(a, 'admin', 'POST', '', AUTH, options))).status).toBe(403);
    const first = await connect();
    expect(first.secret).toMatch(/^bct_/);
    const [row] = await q<{ passcode_enc: string; hook_secret_hash: string }>('SELECT passcode_enc, hook_secret_hash FROM clevertap_connections WHERE account_id=$1', [a.accountId]);
    expect(decrypt(row.passcode_enc)).toBe(AUTH.passcode);
    expect(row.hook_secret_hash).not.toContain(first.secret!);
    const text = JSON.stringify(await settings());
    for (const hidden of [AUTH.passcode, first.secret!, row.passcode_enc, row.hook_secret_hash]) expect(text).not.toContain(hidden);
    const audit = JSON.stringify(await q("SELECT * FROM audit_logs WHERE account_id=$1 AND action LIKE 'integrations.clevertap%'", [a.accountId]));
    expect(audit).toContain('clevertap_connect');
    for (const hidden of [AUTH.passcode, first.secret!]) expect(audit).not.toContain(hidden);
    // The same project again keeps the address and the secret; another one starts again.
    const again = await connect();
    expect(again.secret).toBeNull();
    expect(again.settings.connection.webhook_url).toBe(first.settings.connection.webhook_url);
    const moved = await connect(a, { ...AUTH, projectId: 'OTHER-1' });
    expect(moved.secret).toMatch(/^bct_/);
    expect(moved.settings.connection.webhook_url).not.toBe(first.settings.connection.webhook_url);
    // Another workspace sees none of it.
    expect(await settings(b)).toEqual({ connection: null, receipts: [] });
    expect((await SEND_ALL(await request(b, 'admin', 'POST', '/send-all'))).status).toBe(404);
  });

  it('the settings routes read and change the own workspace only', async () => {
    await connect(a);
    const other = await connect(b);
    const gone = await person(b);
    await q('DELETE FROM contacts WHERE id=$1', [gone.id]);
    await person(b);
    const row = async () => JSON.stringify([await q('SELECT * FROM clevertap_connections WHERE account_id=$1', [b.accountId]), await outbox(b),
      await q('SELECT * FROM clevertap_deletions WHERE account_id=$1', [b.accountId])]);
    const before = await row();
    const own = await settings(a);
    expect(own.connection.webhook_url).not.toBe(other.settings.connection.webhook_url);
    expect(own.connection).toMatchObject({ waiting: 0, deletions: 0 });
    expect((await settings(b)).connection).toMatchObject({ waiting: 1, deletions: 1 });
    expect((await choose({ take_opt_outs: true, events: ['order'] })).status).toBe(200);
    expect((await ROTATE(await request(a, 'admin', 'POST', '/secret'))).status).toBe(200);
    expect((await SEND_ALL(await request(a, 'admin', 'POST', '/send-all'))).status).toBe(200);
    expect((await DELETE(await request(a, 'admin', 'DELETE'))).status).toBe(200);
    expect((await settings(a)).connection).toBeNull();
    // With no connection of its own, a change finds none: the other workspace's is never taken.
    expect((await choose()).status).toBe(404);
    expect((await ROTATE(await request(a, 'admin', 'POST', '/secret'))).status).toBe(404);
    expect((await SEND_ALL(await request(a, 'admin', 'POST', '/send-all'))).status).toBe(404);
    expect(await row()).toBe(before);
  });

  it('a refused passcode stores nothing; wrong input is refused before any call', async () => {
    h.safeFetch.mockResolvedValue({ ok: true, status: 401, body: '{}' });
    const refused = await POST(await request(a, 'admin', 'POST', '', AUTH));
    expect([refused.status, await refused.json()]).toEqual([400, { code: 'invalid_key' }]);
    h.safeFetch.mockClear();
    expect((await POST(await request(a, 'admin', 'POST', '', { ...AUTH, region: 'evil.example' }))).status).toBe(400);
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect((await settings()).connection).toBeNull();
  });

  it('sends a changed contact once as it is now, with the opt-out, and only the chosen fields', async () => {
    await connect(); await choose();
    const { id, phone: number } = await person(a, { out: true });
    const other = await person(b);
    const [tag] = await q<{ id: string }>("INSERT INTO tags(account_id,user_id,name,color) VALUES($1,$2,$3,'#fff') RETURNING id", [a.accountId, a.users.owner.userId, `T ${id.slice(0, 6)}`]);
    await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [a.accountId, id, tag.id]);
    await push();
    expect(calls).toEqual([{ path: '/1/upload', body: { d: [{ identity: id, type: 'profile', profileData: {
      'Bodhinox Contact': 'yes', Name: 'Asha', Phone: number, 'Bodhinox Tags': `T ${id.slice(0, 6)}`, 'Bodhinox Opt In': 'opted_out', 'MSG-whatsapp': false } }] } }]);
    expect(JSON.stringify(calls)).not.toContain(other.id);
    expect(await outbox()).toEqual([]);
    await push();
    expect(calls).toHaveLength(1);
  });

  it('an unclear profile upload goes again later; an unclear event never does; a busy answer repeats both', async () => {
    await connect(); await choose({ events: ['order', 'form'] });
    const { id } = await person();
    const order = (type: string) => q("INSERT INTO domain_events(account_id,type,subject_kind,subject_id,contact_id,data) VALUES($1,$2,'order',gen_random_uuid(),$3,$4)",
      [a.accountId, type, id, JSON.stringify({ order_id: 'o1', total_minor: 5_000, currency: 'INR', note: 'secret words' })]);
    replies = ['timeout'];
    await push();
    expect(await outbox()).toMatchObject([{ kind: 'profile', state: 'queued' }]);
    // It waits before the next call.
    await handleClevertapPush(a.accountId);
    expect(calls).toHaveLength(1);
    await push();
    expect(await outbox()).toEqual([]);

    await order('order.created');
    replies = [{ status: 429, body: {} }];
    await push();
    expect(await outbox()).toMatchObject([{ kind: 'event', state: 'queued' }]);
    replies = ['timeout'];
    await push();
    expect(await outbox()).toMatchObject([{ kind: 'event', state: 'unclear', event: 'order.created' }]);
    const before = calls.length;
    await push();
    expect(calls).toHaveLength(before);
    expect((await settings()).connection).toMatchObject({ unclear: 1, waiting: 0, last_error_code: 'unreachable' });
    await order('order.paid');
    await order('cart.abandoned');
    await push();
    expect(calls.at(-1)!.body.d).toMatchObject([{ identity: id, type: 'event', evtName: 'Bodhinox Order Paid', evtData: { 'Order ID': 'o1', Amount: 50, Currency: 'INR' } }]);
    expect(JSON.stringify(calls)).not.toContain('secret words');
  });

  it('a worker that stopped in the middle: the profile goes again, the event waits for a person', async () => {
    await connect(); await choose({ events: ['form'] });
    const { id } = await person();
    await q("INSERT INTO domain_events(account_id,type,subject_kind,subject_id,contact_id,data) VALUES($1,'form.submitted','form_response',gen_random_uuid(),$2,'{}')", [a.accountId, id]);
    await q("UPDATE clevertap_outbox SET state='sending', claimed_at=now() WHERE account_id=$1", [a.accountId]);
    await push();
    expect(calls).toEqual([]);
    await q("UPDATE clevertap_outbox SET claimed_at=now()-interval '20 minutes' WHERE account_id=$1", [a.accountId]);
    await push();
    expect(calls.map((c) => c.body.d![0].type)).toEqual(['profile']);
    expect(await outbox()).toMatchObject([{ kind: 'event', state: 'unclear' }]);
  });

  it('message events carry direction, state and channel, never the text', async () => {
    await connect(); await choose({ events: ['message_in', 'message_status'] });
    const { id } = await person();
    const [chat] = await q<{ id: string }>('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id', [a.accountId, a.users.owner.userId, id]);
    await clear();
    const say = (sender: string, status: string) => q<{ id: string }>(
      "INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status) VALUES($1,$2,$3,'text','private words',$4) RETURNING id", [a.accountId, chat.id, sender, status]);
    await say('customer', 'delivered');
    const [out] = await say('agent', 'sent');
    for (const status of ['delivered', 'delivered', 'read']) await q('UPDATE messages SET status=$2 WHERE id=$1', [out.id, status]);
    await push();
    expect(calls.flatMap((c) => c.body.d!.filter((d) => d.type === 'event').map((d) => [d.identity, d.evtName, d.evtData]))).toEqual(
      ['Received', 'Sent', 'Delivered', 'Read'].map((n) => [id, `Bodhinox Message ${n}`, { Channel: 'whatsapp' }]));
    expect(JSON.stringify(calls)).not.toContain('private words');
  });

  it('a refused passcode stops the sending; refused records are counted, not repeated', async () => {
    await connect(); await choose();
    await person();
    replies = [{ status: 200, body: { status: 'partial', processed: 0, unprocessed: [{ code: 516 }] } }];
    await push();
    expect((await settings()).connection).toMatchObject({ refused_count: 1, last_error_code: 'refused', waiting: 0 });
    await q('UPDATE clevertap_connections SET backfilled_at=now() WHERE account_id=$1', [a.accountId]);
    await person();
    replies = [{ status: 401, body: {} }];
    await push();
    expect((await settings()).connection.status).toBe('key_invalid');
    const before = calls.length;
    await push();
    expect(calls).toHaveLength(before);
    // Nothing is collected meanwhile, so a new passcode sends all contacts again.
    await connect();
    expect((await settings()).connection).toMatchObject({ status: 'active', backfill_running: true });
  });

  it('sends all contacts of a big workspace in batches, and goes on after a failure where it was', async () => {
    await connect(); await choose();
    await q(`INSERT INTO contacts(account_id,user_id,name,phone) SELECT $1,$2,'Bulk','+9177' || lpad(n::text, 8, '0') FROM generate_series(1,2300) n`, [a.accountId, a.users.owner.userId]);
    await clear();
    const [{ n }] = await q<{ n: number }>('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1', [a.accountId]);
    expect((await SEND_ALL(await request(a, 'admin', 'POST', '/send-all'))).status).toBe(200);
    replies = [OK, 'timeout'];
    await push();
    expect((await settings()).connection.backfill_running).toBe(true);
    await push();
    const sent = calls.map((c) => c.body.d!.map((d) => d.identity));
    expect(sent.every((batch) => batch.length <= 1_000)).toBe(true);
    expect(new Set(sent.flat()).size).toBe(n);
    // Only the batch without an answer went twice.
    expect(sent.flat()).toHaveLength(n + 1_000);
    expect((await settings()).connection).toMatchObject({ backfill_running: false, backfilled_at: expect.any(String) });
    await q("DELETE FROM contacts WHERE account_id=$1 AND name='Bulk'", [a.accountId]);
  });

  it('an erased, deleted or merged contact: nothing more is sent about it, and CleverTap is asked to delete the profile until it accepts', async () => {
    await connect(); await choose();
    const erased = await person(), deleted = await person(), kept = await person(), merged = await person();
    // An Instagram contact without a number: two different numbers are never merged.
    await q("UPDATE contacts SET phone='' WHERE id=$1", [merged.id]);
    await clear();
    await q('UPDATE contacts SET name=$2 WHERE id=$1', [erased.id, 'Changed']);
    await runContactErasure(a.accountId, { contactId: erased.id, requestedBy: a.users.admin.userId });
    await q('DELETE FROM contacts WHERE id=$1', [deleted.id]);
    await mergeContacts({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' }, kept.id, merged.id);
    expect((await outbox()).filter((r) => [erased.id, deleted.id, merged.id].includes(r.contact_id!))).toEqual([]);
    replies = [{ status: 503, body: {} }];
    await push();
    expect((await settings()).connection.deletions).toBe(3);
    await push();
    const asked = calls.filter((c) => c.path === '/1/delete/profiles.json');
    expect(asked).toHaveLength(2);
    for (const c of asked) expect([...c.body.identity!].sort()).toEqual([erased.id, deleted.id, merged.id].sort());
    expect(JSON.stringify(asked)).not.toContain(erased.phone.slice(1));
    expect(calls.flatMap((c) => c.body.d ?? []).some((d) => d.identity === erased.id)).toBe(false);
    expect((await settings()).connection.deletions).toBe(0);
  });

  it('a refused delete request is set aside and shown, holds up nothing, and is asked for again after connecting again', async () => {
    for (const status of [400, 403]) {
      await connect();
      const gone = await person();
      await q('DELETE FROM contacts WHERE id=$1', [gone.id]);
      const { id } = await person();
      replies = [{ status, body: {} }];
      await push();
      expect(calls.at(-1)!.body.d!.map((d) => d.identity)).toContain(id);
      expect((await settings()).connection).toMatchObject({ status: 'active', deletions: 1, deletions_refused: 1, waiting: 0 });
      const before = calls.length;
      await push();
      expect(calls).toHaveLength(before);
      await connect();
      await push();
      expect(calls.at(-1)!.body.identity).toEqual([gone.id]);
      expect((await settings()).connection).toMatchObject({ deletions: 0, deletions_refused: 0 });
    }
  });

  it('webhook: a plan without API access applies nothing', async () => {
    const { settings: s, secret } = await connect();
    await q("UPDATE account_subscriptions SET plan_id='basic' WHERE account_id=$1", [a.accountId]);
    const { id } = await person(a, { name: null });
    await post(s.connection.webhook_url, secret, { targetId: 1, profiles: [{ identity: id, name: 'Ravi' }] });
    gate.locked = true;
    await work();
    gate.locked = false;
    expect(await receipts()).toEqual([{ status: 'skipped', reason: 'plan_locked', fields: null }]);
    expect((await contact(id)).name).toBeNull();
  });

  it('the scheduler queues one job a minute for a workspace with work, none for the others', async () => {
    await connect(); await connect(b);
    await clear();
    await person();
    const now = Date.now();
    await scheduleClevertapPushes(now, true); await scheduleClevertapPushes(now, true);
    expect(await q("SELECT tenant_id::text AS t, lane_key FROM jobs WHERE type='clevertap.push' AND tenant_id=ANY($1::uuid[])", [[a.accountId, b.accountId]]))
      .toEqual([{ t: a.accountId, lane_key: `clevertap:${a.accountId}` }]);
  });

  it('webhook: wrong address, wrong or missing secret and another workspace\'s secret answer alike; rotation ends the old secret', async () => {
    const mine = await connect(), theirs = await connect(b);
    const url = mine.settings.connection.webhook_url, body = { profiles: [{ identity: 'x' }] };
    const answers = await Promise.all([post(url, 'wrong', body), post(url, null, body), post(url, theirs.secret, body),
      post(`${url.slice(0, -4)}AAAA`, mine.secret, body), post(`${url}/..%2f`, mine.secret, body)]);
    for (const r of answers) expect([r.status, await r.text()]).toEqual([404, '{"error":"Not found"}']);
    expect(await receipts()).toEqual([]);
    expect((await post(url, mine.secret, body)).status).toBe(200);
    const { secret } = await (await ROTATE(await request(a, 'admin', 'POST', '/secret'))).json();
    expect((await post(url, mine.secret, body)).status).toBe(404);
    expect((await post(url, secret, body)).status).toBe(200);
  });

  it('webhook: too large, not JSON and too many people are refused; a test call and a flood store nothing', async () => {
    const { settings: s, secret } = await connect();
    const url = s.connection.webhook_url;
    expect((await post(url, secret, `{"x":"${'a'.repeat(1_048_600)}"}`)).status).toBe(413);
    expect((await post(url, secret, '{', {})).status).toBe(400);
    expect((await post(url, secret, { profiles: Array.from({ length: 1_001 }, (_, i) => ({ identity: String(i) })) })).status).toBe(400);
    const test = await post(url, secret, { is_test: true, targetId: 1, profiles: [{ Identity: 'UserId', Email: 'User@user.com' }] });
    expect([test.status, await test.json()]).toEqual([200, { ok: true, accepted: 0, test: true }]);
    expect(await receipts()).toEqual([]);
    let last = 200;
    for (let i = 0; i < 301 && last === 200; i++) last = (await post(url, secret, { profiles: [] }, { 'x-forwarded-for': `10.0.0.${i % 200}` })).status;
    expect(last).toBe(429);
  });

  it('webhook: a contact gets its missing values, the tag and one flow start per call, however often it is repeated', async () => {
    const { settings: s, secret } = await connect();
    const url = s.connection.webhook_url;
    await q("UPDATE account_subscriptions SET plan_id='pro' WHERE account_id=$1", [a.accountId]);
    const { id, phone: number } = await person(a, { name: null });
    const foreign = await person(b, { name: null });
    const tagName = `CT ${id.slice(0, 6)}`;
    await q("INSERT INTO tags(account_id,user_id,name,color) VALUES($1,$2,$3,'#fff')", [a.accountId, a.users.owner.userId, tagName]);
    const call = { targetId: 7, key_values: { bodhinox_tag: tagName.toLowerCase() }, profiles: [
      { identity: 'app-1', phone: number, name: 'Ravi', email: 'ravi@example.test' }, { identity: foreign.id, name: 'Nobody' }] };
    for (let i = 0; i < 3; i++) expect(await (await post(url, secret, call)).json()).toEqual({ ok: true, accepted: i ? 0 : 2 });
    await Promise.all([post(url, secret, call), post(url, secret, call)]);
    await work();
    expect(await contact(id)).toMatchObject({ name: 'Ravi', email: 'ravi@example.test', opted_in_at: null });
    expect(await q('SELECT count(*)::int AS n FROM contact_tags WHERE contact_id=$1', [id])).toEqual([{ n: 1 }]);
    // Another workspace's contact is unknown here and stays as it was.
    expect((await contact(foreign.id)).name).toBeNull();
    expect((await receipts()).map((r) => [r.status, r.reason, r.fields]).sort()).toEqual([['done', null, null], ['skipped', 'contact_unknown', null]]);
    // An existing name is never replaced.
    await post(url, secret, { targetId: 8, profiles: [{ identity: id, name: 'Other' }] });
    await work();
    expect((await contact(id)).name).toBe('Ravi');
    // A day later the same call is a new one.
    await q("UPDATE clevertap_receipts SET received_at=now()-interval '25 hours' WHERE account_id=$1", [a.accountId]);
    expect(await (await post(url, secret, call)).json()).toEqual({ ok: true, accepted: 2 });
  });

  it('webhook: never opts anybody in, takes an opt-out only when chosen, and starts no flow for an opted-out or blocked contact', async () => {
    const { settings: s, secret } = await connect();
    const url = s.connection.webhook_url;
    await q("UPDATE account_subscriptions SET plan_id='pro' WHERE account_id=$1", [a.accountId]);
    const flow = `Flow ${randomUUID().slice(0, 8)}`;
    await q("INSERT INTO flows(account_id,user_id,name,status,trigger_type,trigger_config) VALUES($1,$2,$3,'active','keyword','{}')", [a.accountId, a.users.owner.userId, flow]);
    await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,is_default) VALUES($1,$2,$3,'test-token','connected',true) ON CONFLICT DO NOTHING",
      [a.accountId, a.users.owner.userId, `pn-${randomUUID()}`]);
    const out = await person(a, { out: true }), blocked = await person(a, { blocked: true }), fine = await person();
    const [chat] = await q<{ id: string }>('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id', [a.accountId, a.users.owner.userId, fine.id]);
    h.resolveChat.mockResolvedValue({ conversationId: chat.id });
    const send = async (targetId: number, id: string, subscription: boolean, name = flow) => {
      await q('DELETE FROM clevertap_receipts WHERE account_id=$1', [a.accountId]);
      await post(url, secret, { targetId, key_values: { bodhinox_flow: name }, profiles: [{ identity: id, systemProfileData: { whatsappSubscription: subscription } }] });
      await work();
      return (await receipts()).map((r) => r.reason ?? r.status);
    };
    expect(await send(1, out.id, true)).toEqual(['contact_opted_out']);
    expect((await contact(out.id)).opted_out_at).not.toBeNull();
    expect(await send(2, blocked.id, true)).toEqual(['contact_blocked']);
    expect(h.startFlow).not.toHaveBeenCalled();
    // Not chosen: an opt-out in CleverTap changes nothing here.
    expect(await send(3, fine.id, false)).toEqual(['done']);
    expect((await contact(fine.id)).opted_out_at).toBeNull();
    expect(h.startFlow).toHaveBeenCalledTimes(1);
    expect(h.startFlow.mock.lastCall![0]).toMatchObject({ accountId: a.accountId, contactId: fine.id, entryLimit: true });
    expect(await send(4, fine.id, true, 'No such flow')).toEqual(['flow_unavailable']);
    h.startFlow.mockResolvedValue({ outcome: 'held' });
    expect(await send(5, fine.id, true)).toEqual(['flow_entry_limit']);
    h.startFlow.mockClear();
    await choose({ take_opt_outs: true });
    expect(await send(6, fine.id, false)).toEqual(['contact_opted_out']);
    expect(await contact(fine.id)).toMatchObject({ opted_out_at: expect.any(Date), opt_out_source: 'api', opted_in_at: null });
    expect(h.startFlow).not.toHaveBeenCalled();
  });

  it('webhook: a contact erased before its job ran leaves no value behind', async () => {
    const { settings: s, secret } = await connect();
    const { id, phone: number } = await person();
    await post(s.connection.webhook_url, secret, { targetId: 1, profiles: [{ identity: 'x', phone: number, name: 'Ravi' }] });
    await runContactErasure(a.accountId, { contactId: id, requestedBy: null });
    expect(await receipts()).toEqual([{ status: 'skipped', reason: 'contact_unknown', fields: null }]);
  });
});
