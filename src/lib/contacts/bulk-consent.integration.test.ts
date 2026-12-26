// S7a on PostgreSQL, through the real session, membership and row rules: opt in, opt out, block and unblock for many contacts.
// Every changed contact gets its consent event and timeline row, a customer's own STOP is never cleared, another workspace is
// never touched, a wrong count changes nothing, and thousands of contacts take several short transactions.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair }
  from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let n = 0;
const phone = () => `+9192${String(Date.now()).slice(-5)}${String(++n).padStart(3, '0')}`;

describe.skipIf(!fixtureDatabaseUrls())('bulk opt-in and block', { timeout: 180_000 }, () => {
  let pair: TenantPair;

  async function bulk(user: FixtureUser, type: string, scope: unknown, expected: number) {
    const { POST } = await import('@/app/api/contacts/bulk/route');
    const response = await callRoute(POST, await signedRequest(user, 'POST', '/api/contacts/bulk', { scope, action: { type }, expected }));
    return { status: response.status, body: await response.json() };
  }
  /** A contact; `set` is fixed SQL written by this test. */
  const contact = async (tenant: 'a' | 'b' = 'a', set = '') => {
    const { accountId, users } = pair[tenant];
    const [{ id }] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Asha') RETURNING id",
      [accountId, users.owner.userId, phone()]);
    if (set) await q(`UPDATE contacts SET ${set} WHERE id=$1`, [id]);
    return id;
  };
  const state = async (id: string) => (await q(`SELECT opted_out_at IS NOT NULL AS out, opted_in_at IS NOT NULL AS "in", blocked_at IS NOT NULL AS blocked,
    opt_out_source FROM contacts WHERE id=$1`, [id]))[0];
  const events = async (id: string, source = 'bulk') => (await q<{ line: string }>(`SELECT channel||' '||state||' '||(actor_user_id IS NOT NULL) AS line
    FROM contact_consent_events WHERE contact_id=$1 AND source=$2 ORDER BY created_at`, [id, source])).map((r) => r.line);
  const timeline = async (id: string) => q('SELECT kind, actor_id::text, detail FROM contact_activity WHERE contact_id=$1 ORDER BY created_at', [id]);

  beforeAll(async () => { pair = await createTenantPair({ label: 'bulk-consent' }); });
  beforeEach(() => vi.stubEnv('CONTACT_BULK_CONSENT_ENABLED', 'true'));
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 120_000);

  it('switched off, the four actions answer like an unknown one and change nothing', async () => {
    vi.stubEnv('CONTACT_BULK_CONSENT_ENABLED', '');
    const id = await contact();
    const unknown = await bulk(pair.a.users.agent, 'no_such_action', { contactIds: [id] }, 1);
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toMatch(/^Invalid /);
    for (const type of ['opt_in', 'opt_out', 'block', 'unblock'])
      expect(await bulk(pair.a.users.agent, type, { contactIds: [id] }, 1)).toEqual({ status: 400, body: { error: expect.stringMatching(/^Invalid /) } });
    expect(await state(id)).toMatchObject({ out: false, in: false, blocked: false });
  });

  it('opts out and in with one consent event and one timeline row per changed contact, and one audit row', async () => {
    const { agent } = pair.a.users;
    const ids = [await contact(), await contact()];
    expect(await bulk(agent, 'opt_out', { contactIds: ids }, 2)).toEqual({ status: 200, body: { matched: 2, changed: 2 } });
    // Again: nothing left to change, no second event.
    expect((await bulk(agent, 'opt_out', { contactIds: ids }, 2)).body).toEqual({ matched: 2, changed: 0 });
    expect((await bulk(agent, 'opt_in', { contactIds: ids }, 2)).body).toEqual({ matched: 2, changed: 2, kept_opted_out: 0 });
    for (const id of ids) {
      expect(await state(id)).toMatchObject({ out: false, in: true, opt_out_source: null });
      expect(await events(id)).toEqual(['whatsapp opted_out true', 'whatsapp opted_in true']);
      expect(await timeline(id)).toEqual(['opted_out', 'opted_in'].map((s) => ({ kind: 'consent_changed', actor_id: agent.userId, detail: { channel: 'whatsapp', state: s } })));
    }
    const audit = await q("SELECT user_id::text, metadata FROM audit_logs WHERE account_id=$1 AND action='contacts.bulk_consent' ORDER BY created_at", [pair.a.accountId]);
    expect(audit).toHaveLength(3);
    expect(audit[2]).toEqual({ user_id: agent.userId, metadata: { change: 'opt_in', matched: 2 } });
  });

  it('an opt-in keeps everyone opted out whose opt-out no member recorded', async () => {
    const said = await contact('a', "opted_out_at=now(), opt_out_source='keyword'");
    const flow = await contact('a', 'opted_out_at=now()');
    const file = await contact('a', "opted_out_at=now(), opt_out_source='import'");
    const member = await contact('a', "opted_out_at=now(), opt_out_source='agent'");
    expect((await bulk(pair.a.users.agent, 'opt_in', { contactIds: [said, flow, file, member] }, 4)).body).toEqual({ matched: 4, changed: 1, kept_opted_out: 3 });
    for (const id of [said, flow, file]) {
      expect(await state(id)).toMatchObject({ out: true, in: false });
      expect(await events(id)).toEqual([]);
    }
    expect(await state(member)).toMatchObject({ out: false, in: true });
  });

  it('blocks and unblocks like the contact page: consent stays, a waiting automation run ends', async () => {
    const { agent, owner } = pair.a.users;
    const id = await contact('a', "opted_out_at=now(), opt_out_source='keyword'");
    const [{ id: automation }] = await q<{ id: string }>(`INSERT INTO automations(account_id,user_id,name,trigger_type) VALUES($1,$2,'Wait','new_contact_created') RETURNING id`,
      [pair.a.accountId, owner.userId]);
    const [{ id: log }] = await q<{ id: string }>(`INSERT INTO automation_logs(account_id,user_id,automation_id,contact_id,trigger_event,status)
      VALUES($1,$2,$3,$4,'new_contact_created','partial') RETURNING id`, [pair.a.accountId, owner.userId, automation, id]);
    await q(`INSERT INTO automation_pending_executions(account_id,user_id,automation_id,contact_id,log_id,next_step_position,run_at,status)
      VALUES($1,$2,$3,$4,$5,1,now()+interval '1 day','pending')`, [pair.a.accountId, owner.userId, automation, id, log]);
    expect((await bulk(agent, 'block', { contactIds: [id] }, 1)).body).toEqual({ matched: 1, changed: 1 });
    expect(await state(id)).toMatchObject({ blocked: true, out: true, opt_out_source: 'keyword' });
    expect(await q('SELECT status FROM automation_pending_executions WHERE contact_id=$1', [id])).toEqual([{ status: 'expired' }]);
    expect((await bulk(agent, 'unblock', { contactIds: [id] }, 1)).body).toEqual({ matched: 1, changed: 1 });
    expect(await state(id)).toMatchObject({ blocked: false, out: true });
    expect((await timeline(id)).map((r) => r.kind)).toEqual(['blocked', 'unblocked']);
    expect(await events(id)).toEqual([]);
  });

  it('a count that changed, a viewer and another workspace change nothing', async () => {
    const mine = await contact(), theirs = await contact('b');
    expect(await bulk(pair.a.users.agent, 'block', { contactIds: [mine] }, 2)).toMatchObject({ status: 409, body: { matched: 1 } });
    expect((await bulk(pair.a.users.viewer, 'block', { contactIds: [mine] }, 1)).status).toBe(403);
    expect(await bulk(pair.a.users.agent, 'block', { contactIds: [mine, theirs] }, 2)).toMatchObject({ status: 409, body: { matched: 1 } });
    expect((await bulk(pair.a.users.agent, 'opt_out', { contactIds: [mine, theirs] }, 1)).body).toEqual({ matched: 1, changed: 1 });
    expect(await state(mine)).toMatchObject({ blocked: false, out: true });
    expect(await state(theirs)).toMatchObject({ blocked: false, out: false });
    expect(await events(theirs)).toEqual([]);
  });

  it('a masked member can use it on a whole view, and the answer holds counts only', async () => {
    const { agent, owner } = pair.b.users;
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [pair.b.accountId, agent.userId]);
    const [{ total }] = await q<{ total: number }>('SELECT count(*)::int AS total FROM contacts WHERE account_id=$1', [owner.context.accountId]);
    const result = await bulk(agent, 'block', {}, total);
    expect(Object.keys(result.body)).toEqual(['matched', 'changed']);
    expect(result.body.matched).toBe(total);
  });

  it('BULK_CONSENT_ROWS contacts (5,000 unless set) keep one event each', async () => {
    const rows = Number(process.env.BULK_CONSENT_ROWS ?? 5_000);
    const { accountId, users } = pair.a;
    await q(`INSERT INTO contacts(account_id,user_id,phone,name,company) SELECT $1,$2,'+9193'||lpad(i::text,8,'0'),'Many','Load' FROM generate_series(1,$3::int) i`,
      [accountId, users.owner.userId, rows]);
    const [{ id: segment }] = await q<{ id: string }>(`INSERT INTO segments(account_id,user_id,name,filter) VALUES($1,$2,'Load',$3) RETURNING id`,
      [accountId, users.owner.userId, JSON.stringify({ conditions: [{ field: 'company', op: 'contains', value: 'Load' }] })]);
    for (const type of ['opt_out', 'opt_in', 'block']) {
      const started = Date.now();
      expect((await bulk(users.agent, type, { segmentId: segment }, rows)).body).toMatchObject({ matched: rows, changed: rows });
      if (process.env.BULK_CONSENT_ROWS) console.info(`${type}: ${rows} contacts in ${Date.now() - started} ms`);
    }
    const [counts] = await q(`SELECT count(*)::int AS events, count(DISTINCT e.created_at)::int AS batches FROM contact_consent_events e JOIN contacts c ON c.id=e.contact_id
      WHERE c.account_id=$1 AND c.company='Load' AND e.source='bulk' AND e.state='opted_out'`, [accountId]);
    expect(counts).toEqual({ events: rows, batches: Math.ceil(rows / 2_000) });
  });
});
