/// <reference types="vite/client" />
// ie-g on a real PostgreSQL, with a stand-in for IndiaMART behind safeFetch: connecting, pulling, storing, backing off, disconnecting and
// tenancy. Nothing leaves this process.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

import { DELETE as eraseLead } from '@/app/api/integrations/indiamart/leads/[id]/route';
import { GET as listLeads } from '@/app/api/integrations/indiamart/leads/route';
import { DELETE, GET, POST } from '@/app/api/integrations/indiamart/route';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { eraseIndiamartLead, listUnlinkedIndiamartLeads } from './connection';
import { handleIndiamartPullJob } from './leads';
import { scheduleIndiamartPulls } from './schedule';

const KEY = `mRy1F7ps53/JSvei4XGO7l+${'a'.repeat(12)}==`, OTHER_KEY = `zQy9F7ps53/JSvei4XGO7l+${'b'.repeat(12)}==`;
const PATH = '/api/integrations/indiamart';
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
const reply = (body: unknown, status = 200) => ({ ok: true as const, status, body: JSON.stringify(body) });
const leads = (...rows: Record<string, unknown>[]) => reply({ CODE: 200, STATUS: 'SUCCESS', RESPONSE: rows });
const NONE = reply({ CODE: 204, RESPONSE: [] });
/** IndiaMART's own time format, in Indian time. */
const ist = (ms: number) => new Date(ms + 5.5 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
let next = Date.now() % 1e8;
const enquiry = (patch: Record<string, unknown> = {}) => ({
  UNIQUE_QUERY_ID: String(next++), QUERY_TYPE: 'W', QUERY_TIME: ist(Date.now() - MINUTE), SENDER_NAME: 'Asha Rao',
  SENDER_MOBILE: `+91-9${String(next).padStart(9, '0')}`, SENDER_EMAIL: '', SENDER_COMPANY: 'Rao Traders', SENDER_CITY: 'Pune', SENDER_COUNTRY_ISO: 'IN',
  QUERY_PRODUCT_NAME: 'Steel pipe', QUERY_MESSAGE: 'Need 10', ...patch,
});
/** The time range of call n, in milliseconds. */
const range = (n: number) => ['start_time', 'end_time'].map((name) => {
  const m = /^(\d{2})-(\w{3})-(\d{4})(\d{2}:\d{2}:\d{2})$/.exec(new URL(h.safeFetch.mock.calls[n][0]).searchParams.get(name)!)!;
  return Date.parse(`${m[1]} ${m[2]} ${m[3]} ${m[4]} GMT+0530`);
});
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
interface Conn {
  id: string; status: string; credentials_enc: string; last_error_code: string | null; failure_count: number; pulled_until: Date | null;
  wait: number; template_name: string | null;
}

describe.skipIf(!fixtureDatabaseUrls())('IndiaMART connection and pulls (ie-g, real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture, b: TenantFixture;
  const request = (t: TenantFixture, role: FixtureRole, method: string, body?: unknown) => signedRequest(t.users[role], method, PATH, body);
  const connect = async (t: TenantFixture, apiKey = KEY) => POST(await request(t, 'admin', 'POST', { apiKey }));
  /** wait: minutes until the next pull. */
  const conn = async (t: TenantFixture) => (await q<Conn>(`SELECT id::text AS id, status, credentials_enc, last_error_code, failure_count, pulled_until,
    template_name, round(extract(epoch FROM next_pull_at - now()) / 60)::int AS wait FROM indiamart_connections WHERE account_id=$1`, [t.accountId]))[0];
  const makeDue = (t: TenantFixture) => q("UPDATE indiamart_connections SET next_pull_at=now() - interval '1 second', last_pull_at=now() - interval '10 minutes' WHERE account_id=$1", [t.accountId]);
  /** One due pull that gets this answer; returns how many calls it made. */
  const pull = async (t: TenantFixture, answer: unknown) => {
    await makeDue(t);
    h.safeFetch.mockClear();
    h.safeFetch.mockResolvedValue(answer);
    await handleIndiamartPullJob(t.accountId);
    return h.safeFetch.mock.calls.length;
  };
  const stored = (t: TenantFixture, id?: string) => q<{ id: string; unique_query_id: string; status: string; contact_id: string | null; followup_status: string | null; message: string | null }>(
    'SELECT id::text, unique_query_id, status, contact_id::text, followup_status, message FROM indiamart_leads WHERE account_id=$1 AND ($2::text IS NULL OR unique_query_id=$2) ORDER BY received_at, unique_query_id',
    [t.accountId, id ?? null]);
  const n = async (from: string, values: unknown[]) => (await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${from}`, values))[0].n;

  beforeAll(async () => { pair = await createTenantPair({ label: 'ieg' }); ({ a, b } = pair); }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('INDIAMART_ENABLED', 'true');
    process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
    h.safeFetch.mockReset();
    h.safeFetch.mockResolvedValue(NONE);
    const accounts = [[a.accountId, b.accountId]];
    await q('DELETE FROM indiamart_leads WHERE account_id=ANY($1::uuid[])', accounts);
    await q('DELETE FROM indiamart_connections WHERE account_id=ANY($1::uuid[])', accounts);
    await q("DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[]) AND type LIKE 'indiamart.%'", accounts);
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('connects with one test call; the key is stored encrypted, worker-only, and never comes back', async () => {
    h.safeFetch.mockResolvedValue(leads(enquiry()));
    const response = await connect(a);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(KEY);
    expect(text).not.toMatch(/apiKey|credentials|fingerprint/i);
    expect(JSON.parse(text).connection).toMatchObject({ status: 'active', keyLast4: KEY.slice(-4), lastErrorCode: null });
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
    // The test call stores nothing; the first pull reads the last 24 hours.
    expect(await stored(a)).toEqual([]);
    const row = await conn(a);
    expect(row.credentials_enc).not.toContain(KEY);
    expect(decrypt(row.credentials_enc)).toBe(KEY);
    expect(row.wait).toBe(6);
    expect(Math.abs(Date.now() - DAY - row.pulled_until!.getTime())).toBeLessThan(MINUTE);
    const asOwner = { accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' as const };
    await expect(withTenant(asOwner, (tx) => tx.$queryRaw`SELECT credentials_enc FROM indiamart_connections`)).rejects.toThrow(/permission denied/);
    await expect(withTenant(asOwner, (tx) => tx.$executeRaw`UPDATE indiamart_connections SET status='active'`)).rejects.toThrow(/permission denied/);
    const [audit] = await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='integrations.indiamart_connect' ORDER BY created_at DESC LIMIT 1", [a.accountId]);
    expect(audit).toEqual({ metadata: { same_key: false } });
  });

  it('stores no key that IndiaMART refuses or cannot check', async () => {
    const codes: [unknown, number, string][] = [
      [reply({ CODE: 401 }), 400, 'invalid_key'], [reply({ CODE: 429, MESSAGE: 'once in every 5 minutes' }), 429, 'rate_limited'],
      [reply({ CODE: 500 }), 502, 'unreachable'], [{ ok: false, error: 'timeout' }, 502, 'unreachable'],
    ];
    for (const [answer, status, code] of codes) {
      h.safeFetch.mockResolvedValue(answer);
      const response = await connect(a);
      expect([response.status, (await response.json()).code]).toEqual([status, code]);
    }
    h.safeFetch.mockClear();
    expect((await connect(a, 'nope')).status).toBe(400);
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(await conn(a)).toBeUndefined();
  });

  it('keeps one key to one workspace, and does not call again within minutes of the last call', async () => {
    expect((await connect(a)).status).toBe(200);
    const other = await connect(b);
    expect([other.status, await other.json()]).toEqual([409, { code: 'key_in_use' }]);
    expect(await conn(b)).toBeUndefined();
    h.safeFetch.mockClear();
    expect((await connect(a)).status).toBe(429);
    expect(h.safeFetch).not.toHaveBeenCalled();
  });

  it('stores an enquiry once with one tagged contact, and fills only what the contact had empty', async () => {
    await connect(a);
    const [known] = await q<{ id: string; phone: string }>("UPDATE contacts SET company='Kept', city=NULL WHERE id=$1 RETURNING id::text, phone", [a.contactId]);
    const first = enquiry(), again = enquiry({ SENDER_MOBILE: first.SENDER_MOBILE }), old = enquiry({ SENDER_MOBILE: `+${known.phone}` });
    expect(await pull(a, leads(first, again, old, { UNIQUE_QUERY_ID: 'bad id!' }))).toBe(1);
    await pull(a, leads(first, again, old)); // the overlap
    const rows = await stored(a);
    expect(rows).toHaveLength(3);
    const contactId = (await stored(a, first.UNIQUE_QUERY_ID))[0].contact_id;
    expect((await stored(a, again.UNIQUE_QUERY_ID))[0].contact_id).toBe(contactId);
    expect((await stored(a, old.UNIQUE_QUERY_ID))[0].contact_id).toBe(known.id);
    expect(await q('SELECT name, company, city, opted_in_at FROM contacts WHERE id=$1', [contactId])).toEqual([{ name: 'Asha Rao', company: 'Rao Traders', city: 'Pune', opted_in_at: null }]);
    expect(await q('SELECT company, city FROM contacts WHERE id=$1', [known.id])).toEqual([{ company: 'Kept', city: 'Pune' }]);
    expect(await n("tags WHERE account_id=$1 AND name='IndiaMART'", [a.accountId])).toBe(1);
    expect(await n("contact_tags ct JOIN tags t ON t.id=ct.tag_id WHERE ct.account_id=$1 AND t.name='IndiaMART'", [a.accountId])).toBe(2);
    // No rule: nothing is queued, whoever wrote.
    expect(rows.every((r) => r.followup_status === null)).toBe(true);
    expect(await n("jobs WHERE tenant_id=$1 AND type='indiamart.lead_followup'", [a.accountId])).toBe(0);
  });

  it('does not bring back a deleted contact, nor an erased enquiry', async () => {
    await connect(a);
    const gone = enquiry(), erased = enquiry();
    await pull(a, leads(gone, erased));
    const [row] = await stored(a, gone.UNIQUE_QUERY_ID);
    await q('DELETE FROM contacts WHERE id=$1', [row.contact_id]);
    await q("UPDATE indiamart_leads SET status='erased', message=NULL, contact_id=NULL WHERE account_id=$1 AND unique_query_id=$2", [a.accountId, erased.UNIQUE_QUERY_ID]);
    const contacts = await n('contacts WHERE account_id=$1', [a.accountId]);
    await pull(a, leads(gone, erased));
    expect(await n('contacts WHERE account_id=$1', [a.accountId])).toBe(contacts);
    expect((await stored(a, gone.UNIQUE_QUERY_ID))[0].contact_id).toBeNull();
    expect((await stored(a, erased.UNIQUE_QUERY_ID))[0]).toMatchObject({ status: 'erased', message: null, contact_id: null });
  });

  it('lets an admin empty an enquiry no contact holds, for good', async () => {
    await connect(a);
    await connect(b, OTHER_KEY);
    const loose = enquiry(), kept = enquiry();
    await pull(a, leads(loose, kept));
    await pull(b, leads(loose));
    // Its contact was deleted, so erasing a contact can never reach it.
    const [row] = await stored(a, loose.UNIQUE_QUERY_ID);
    const [theirs] = await stored(b);
    await q('DELETE FROM contacts WHERE id=$1', [row.contact_id]);
    await q('DELETE FROM contacts WHERE id=$1', [theirs.contact_id]);
    const list = async (t: TenantFixture, role: FixtureRole = 'admin') => listLeads(await signedRequest(t.users[role], 'GET', `${PATH}/leads`));
    const erase = async (t: TenantFixture, role: FixtureRole, id: string) =>
      eraseLead(await signedRequest(t.users[role], 'DELETE', `${PATH}/leads/${id}`), { params: Promise.resolve({ id }) });
    const page = await (await list(a)).json();
    expect(page).toEqual({ next: null, leads: [expect.objectContaining({ id: row.id })] });
    expect((await list(a, 'agent')).status).toBe(403);
    expect((await erase(a, 'agent', row.id)).status).toBe(403);
    expect((await erase(a, 'admin', theirs.id)).status).toBe(404);
    expect((await erase(a, 'admin', 'nope')).status).toBe(404);
    vi.stubEnv('INDIAMART_ENABLED', '');
    expect((await list(a)).status).toBe(404);
    expect((await erase(a, 'admin', row.id)).status).toBe(200); // also while the switch is off
    vi.stubEnv('INDIAMART_ENABLED', 'true');
    expect((await erase(a, 'admin', row.id)).status).toBe(404);
    expect(await q(`SELECT status, sender_name, sender_phone, sender_email, sender_company, sender_city, sender_state, subject, product_name, message, contact_id
      FROM indiamart_leads WHERE id=$1`, [row.id])).toEqual([{ status: 'erased', sender_name: null, sender_phone: null, sender_email: null, sender_company: null,
      sender_city: null, sender_state: null, subject: null, product_name: null, message: null, contact_id: null }]);
    expect(await q("SELECT user_id::text AS user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='integrations.indiamart_lead_delete' AND resource_id=$2", [a.accountId, row.id]))
      .toEqual([{ user_id: a.users.admin.userId, metadata: expect.anything() }]);
    await pull(a, leads(loose, kept));
    expect((await stored(a, loose.UNIQUE_QUERY_ID))[0]).toMatchObject({ status: 'erased', message: null, contact_id: null });
    expect((await stored(a, kept.UNIQUE_QUERY_ID))[0].status).toBe('stored');
    expect((await stored(b))[0]).toMatchObject({ id: theirs.id, status: 'stored' });
  });

  it('lists every enquiry without a contact, a page at a time, also after the last one shown was deleted', async () => {
    await q(`INSERT INTO indiamart_leads(account_id,connection_id,unique_query_id,received_at) SELECT $1, gen_random_uuid(), 'p' || n, now() - (n/2) * interval '1 minute' FROM generate_series(1,45) n`, [a.accountId]);
    const actor = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
    const seen: string[] = [];
    let before: string | null = null;
    do {
      const page = await listUnlinkedIndiamartLeads(actor, before);
      seen.push(...page.leads.map((lead) => lead.id));
      before = page.next;
      if (before) expect(await eraseIndiamartLead(actor, before)).toBe(true);
    } while (before);
    expect([seen.length, new Set(seen).size]).toEqual([45, 45]);
    await expect(listUnlinkedIndiamartLeads(actor, 'x')).rejects.toMatchObject({ status: 400 });
  });

  it('waits longer each time IndiaMART says too soon, and the next good pull covers the gap', async () => {
    await connect(a);
    await pull(a, NONE);
    const before = (await conn(a)).pulled_until!;
    const throttled = reply({ CODE: 429, MESSAGE: 'It is advised to hit this API once in every 5 minutes' });
    await pull(a, throttled);
    expect(await conn(a)).toMatchObject({ status: 'active', last_error_code: 'rate_limited', failure_count: 1, wait: 6, pulled_until: before });
    // Not due: neither the scheduler nor a stray job calls.
    h.safeFetch.mockClear();
    await scheduleIndiamartPulls(Date.now(), true);
    expect(await n("jobs WHERE tenant_id=$1 AND type='indiamart.pull'", [a.accountId])).toBe(0);
    await handleIndiamartPullJob(a.accountId);
    expect(h.safeFetch).not.toHaveBeenCalled();
    await pull(a, throttled);
    expect(await conn(a)).toMatchObject({ failure_count: 2, wait: 12 });
    await pull(a, reply({ CODE: 429, MESSAGE: 'Too Many  Requests' }));
    expect(await conn(a)).toMatchObject({ failure_count: 3, wait: 20, pulled_until: before });

    await makeDue(a);
    await scheduleIndiamartPulls(Date.now(), true);
    expect(await n("jobs WHERE tenant_id=$1 AND type='indiamart.pull'", [a.accountId])).toBe(1);
    await pull(a, NONE);
    expect(Math.abs(range(0)[0] - (before.getTime() - 5 * MINUTE))).toBeLessThan(2000);
    expect(await conn(a)).toMatchObject({ last_error_code: null, failure_count: 0, wait: 10 });
    expect((await conn(a)).pulled_until!.getTime()).toBeGreaterThan(before.getTime());
  });

  it('stops on a refused key; a new key keeps the rule and the place it had reached', async () => {
    await connect(a);
    await pull(a, NONE);
    await q("UPDATE indiamart_connections SET template_name='hello' WHERE account_id=$1", [a.accountId]);
    const before = await conn(a);
    await pull(a, reply({ CODE: 401 }));
    expect(await conn(a)).toMatchObject({ status: 'key_invalid', last_error_code: 'key_invalid', pulled_until: before.pulled_until });
    expect(await pull(a, NONE)).toBe(0);
    h.safeFetch.mockResolvedValue(NONE);
    expect((await connect(a, OTHER_KEY)).status).toBe(200);
    expect(await conn(a)).toMatchObject({ id: before.id, status: 'active', last_error_code: null, failure_count: 0, pulled_until: before.pulled_until, template_name: 'hello' });
    await q("UPDATE indiamart_connections SET credentials_enc='broken' WHERE account_id=$1", [a.accountId]);
    expect(await pull(a, NONE)).toBe(0);
    expect(await conn(a)).toMatchObject({ status: 'key_invalid', last_error_code: 'key_unreadable' });
  });

  it('makes one call when two workers pull at the same time', async () => {
    await connect(a);
    await makeDue(a);
    h.safeFetch.mockClear();
    h.safeFetch.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(leads(enquiry())), 200)));
    await Promise.all([handleIndiamartPullJob(a.accountId), handleIndiamartPullJob(a.accountId)]);
    expect(h.safeFetch).toHaveBeenCalledTimes(1);
    expect(await stored(a)).toHaveLength(1);
  });

  it('catches up a long gap about a day at a time and never asks for more than 7 days', async () => {
    await connect(a);
    const at = (days: number) => q('UPDATE indiamart_connections SET pulled_until=now() - $2::int * interval \'1 day\' WHERE account_id=$1', [a.accountId, days]);
    await at(3);
    let calls = 1, end = 0;
    for (; calls < 7; calls++) {
      await pull(a, NONE);
      const [from, to] = range(0);
      expect(to - from).toBeLessThanOrEqual(DAY + 5 * MINUTE + 1000);
      if (end) expect(from).toBeLessThan(end); // no hole between two calls
      end = to;
      if (Date.now() - to < MINUTE) break;
      expect((await conn(a)).wait).toBe(6);
    }
    expect(calls).toBe(3);
    await at(30);
    await pull(a, NONE);
    expect(Date.now() - range(0)[0]).toBeLessThan(7 * DAY);
  });

  it('asks for half the time after an answer that was too large, and moves on only with what it stored', async () => {
    await connect(a);
    await q("UPDATE indiamart_connections SET pulled_until=now() - interval '3 days' WHERE account_id=$1", [a.accountId]);
    const before = (await conn(a)).pulled_until!;
    const hours = () => (range(0)[1] - range(0)[0] - 5 * MINUTE) / (60 * MINUTE);
    for (const [i, expected] of [24, 12, 6].entries()) {
      await pull(a, { ok: false, error: 'too_large' });
      expect(hours()).toBeCloseTo(expected, 2);
      expect(await conn(a)).toMatchObject({ status: 'active', last_error_code: 'too_many_at_once', failure_count: i + 1, wait: 6, pulled_until: before });
    }
    await q('UPDATE indiamart_connections SET failure_count=50 WHERE account_id=$1', [a.accountId]);
    await pull(a, leads(enquiry()));
    expect(hours()).toBeCloseTo(0.25, 2);
    expect(await conn(a)).toMatchObject({ last_error_code: null, failure_count: 0, wait: 6 });
    expect(Math.abs((await conn(a)).pulled_until!.getTime() - range(0)[1])).toBeLessThan(1000);
    expect(await stored(a)).toHaveLength(1);
  });

  it('stores the other enquiries when the database refuses one, shows the problem and reads the same time again', async () => {
    await connect(a);
    const before = (await conn(a)).pulled_until!;
    const bad = enquiry(), good = enquiry();
    await q(`ALTER TABLE indiamart_leads ADD CONSTRAINT ieg_test_refuse CHECK (unique_query_id <> '${bad.UNIQUE_QUERY_ID}') NOT VALID`);
    try {
      await expect(pull(a, leads(bad, good))).rejects.toThrow(/ieg_test_refuse/);
    } finally {
      await q('ALTER TABLE indiamart_leads DROP CONSTRAINT ieg_test_refuse');
    }
    expect((await stored(a)).map((r) => r.unique_query_id)).toEqual([good.UNIQUE_QUERY_ID]);
    expect(await conn(a)).toMatchObject({ status: 'active', last_error_code: 'not_stored', failure_count: 1, pulled_until: before });
    await pull(a, leads(bad, good));
    expect(await stored(a)).toHaveLength(2);
    expect(await conn(a)).toMatchObject({ last_error_code: null, failure_count: 0 });
  });

  it('does nothing while the switch is off, and a queued pull ends without a call', async () => {
    await connect(a);
    vi.stubEnv('INDIAMART_ENABLED', '');
    expect(await scheduleIndiamartPulls(Date.now(), true)).toBe(0);
    expect(await pull(a, leads(enquiry()))).toBe(0);
    expect(await stored(a)).toEqual([]);
    expect((await GET(await request(a, 'admin', 'GET'))).status).toBe(404);
    expect((await DELETE(await request(a, 'admin', 'DELETE'))).status).toBe(200);
    expect(await conn(a)).toBeUndefined();
  });

  it('keeps enquiries over a disconnect, imports none twice, and stores nothing for a workspace that disconnected meanwhile', async () => {
    await connect(a);
    const lead = enquiry();
    await pull(a, leads(lead));
    expect((await DELETE(await request(a, 'admin', 'DELETE'))).status).toBe(200);
    expect(await stored(a)).toHaveLength(1);
    await connect(a);
    await pull(a, leads(lead));
    expect(await stored(a)).toHaveLength(1);

    await makeDue(a);
    h.safeFetch.mockImplementation(async () => {
      await q('DELETE FROM indiamart_connections WHERE account_id=$1', [a.accountId]);
      return leads(enquiry());
    });
    await handleIndiamartPullJob(a.accountId);
    expect(await stored(a)).toHaveLength(1);
  });

  it('keeps workspaces and roles apart', async () => {
    await connect(a);
    await connect(b, OTHER_KEY);
    const lead = enquiry();
    await pull(a, leads(lead));
    await pull(b, leads(lead)); // the same id in another workspace is another enquiry
    expect(await stored(a)).toHaveLength(1);
    expect(await stored(b)).toHaveLength(1);
    const mine = await (await GET(await request(a, 'admin', 'GET'))).json();
    expect(mine.recent.map((r: { id: string }) => r.id)).toEqual([(await stored(a))[0].id]);
    expect(JSON.stringify(mine)).not.toContain('Need 10');
    expect((await GET(await request(a, 'agent', 'GET'))).status).toBe(403);
    const see = (role: 'admin' | 'agent') => withTenant({ accountId: a.accountId, userId: a.users[role].userId, role }, (tx) =>
      tx.$queryRaw<{ account_id: string }[]>`SELECT account_id::text AS account_id FROM indiamart_leads`, getPrisma());
    expect(await see('admin')).toEqual([{ account_id: a.accountId }]);
    expect(await see('agent')).toEqual([]);
    expect(await withTenant({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' }, (tx) =>
      tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM indiamart_connections`)).toEqual([{ id: (await conn(a)).id }]);
    // A job for a workspace that never connected does nothing.
    h.safeFetch.mockClear();
    await handleIndiamartPullJob(randomUUID());
    expect(h.safeFetch).not.toHaveBeenCalled();
  });
});
