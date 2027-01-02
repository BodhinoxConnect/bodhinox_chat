// Backlog 262 and 267 on PostgreSQL, through the real worker job, queue rows and resume route: an Instagram campaign while Instagram
// limits one of its accounts. Only the call to Meta and the clock are replaced.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { disconnectDatabases } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { deliverInstagramBroadcast, IG_FAILURE } from './instagram';
import { cancelRemainingBroadcast, pauseBroadcast } from './pause';
import { broadcastWindowWait } from './send-window';

const ENV = { INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify',
  APP_URL: 'https://app.example.test', INSTAGRAM_LIMIT_PROTECTION_ENABLED: 'true' };
const seed = String(Date.now()).slice(-9);
const MINUTE = 60_000;
let made = 0;
const digits = (prefix: string) => `${prefix}${seed}${String(++made).padStart(4, '0')}`;

describe.skipIf(!fixtureDatabaseUrls())('Instagram campaign while an account is limited, on PostgreSQL', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  /** Two Instagram accounts of one workspace; Instagram limits the first. */
  let slow = { id: '', user: '' }, fine = { id: '', user: '' };
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  /** Everybody Meta was asked to send to, and everybody it accepted. */
  const asked: string[] = [], accepted: string[] = [];
  let refusing = false;

  type Person = { row: string; igsid: string };
  /** A sending campaign with its first job. The people of the limited account come first. */
  const create = async (counts: { slow: number; fine: number }, status = 'pending') => {
    const { accountId, users: { owner } } = pair.a;
    const [{ id }] = await q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,channel,message_text,status) VALUES($1,$2,'Sale','','instagram','Hello',$3) RETURNING id::text`,
      [accountId, owner.userId, status === 'failed' ? 'sent' : 'sending']);
    const people: { slow: Person[]; fine: Person[] } = { slow: [], fine: [] };
    for (const [key, account] of [['slow', slow], ['fine', fine]] as const) for (let i = 0; i < counts[key]; i++) {
      const igsid = digits('7');
      const [{ id: contact }] = await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'','Asha') RETURNING id", [accountId, owner.userId]);
      await q("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id) VALUES($1,$2,'instagram',$3,$4)", [accountId, contact, account.id, igsid]);
      const [{ id: chat }] = await q("INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4) RETURNING id", [accountId, owner.userId, contact, account.id]);
      await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','hi',$3,now())", [accountId, chat, `in.${randomUUID()}`]);
      const [{ id: row }] = await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,conversation_id,status,error_message,created_at)
        VALUES($1,$2,$3,$4,$5,$6,now() - interval '1 minute' + $7 * interval '1 second') RETURNING id::text`,
        [accountId, id, contact, chat, status, status === 'failed' ? 'before' : null, people.slow.length + people.fine.length]);
      people[key].push({ row, igsid });
    }
    if (status === 'pending') await q("INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at) VALUES('broadcast.dispatch',$1,$2::jsonb,$3,now() - interval '1 minute')",
      [accountId, JSON.stringify({ broadcastId: id, scope: 'pending' }), `broadcast:${id}:initial`]);
    return { id: id as string, ...people };
  };
  /** The worker at a moment: runs the due jobs of the campaign, and those they queue for a moment later, as the queue would. */
  const work = async (id: string, at = new Date()) => {
    for (let round = 0; round < 6; round++) {
      const now = new Date(at.getTime() + round * 3_000);
      vi.useFakeTimers({ toFake: ['Date'], now });
      try {
        const due = await q(`UPDATE jobs SET status='done' WHERE type='broadcast.dispatch' AND status='pending' AND payload->>'broadcastId'=$1 AND run_at <= $2
          RETURNING id::text, type, tenant_id::text, payload, attempts, max_attempts`, [id, now]);
        if (!due.length) return;
        for (const job of due) {
          await handleJob({ ...job, lease_token: randomUUID() });
          await q("UPDATE jobs SET updated_at=clock_timestamp() WHERE id=$1 AND status='done'", [job.id]);
        }
      } finally { vi.useRealTimers(); }
    }
  };
  const waiting = (id: string) => q("SELECT run_at, payload FROM jobs WHERE type='broadcast.dispatch' AND status='pending' AND payload->>'broadcastId'=$1 ORDER BY run_at", [id]);
  const campaign = async (id: string) => (await q('SELECT status, waiting_until, waiting_reason FROM broadcasts WHERE id=$1', [id]))[0];
  const states = async (people: Person[]) => (await q('SELECT status, error_message FROM broadcast_recipients WHERE id=ANY($1::uuid[]) ORDER BY created_at', [people.map((p) => p.row)]))
    .map((r) => (r.error_message ? `${r.status}: ${r.error_message}` : r.status));
  const limit = async (until: Date | null) => { await q('UPDATE instagram_accounts SET sends_paused_until=$2 WHERE id=$1', [slow.id, until]); return until; };
  const limitedUntil = async () => (await q('SELECT sends_paused_until AS until FROM instagram_accounts WHERE id=$1', [slow.id]))[0].until as Date;
  const resume = async (id: string, scope: 'pending' | 'failed') => {
    const { POST } = await import('@/app/api/whatsapp/broadcast/[id]/resume/route');
    return (await callRoute(POST, await signedRequest(pair.a.users.owner, 'POST', `/api/whatsapp/broadcast/${id}/resume`, { scope }), { id })).status;
  };
  const ids = (people: Person[]) => people.map((p) => p.igsid);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'iglimitwait' });
    const add = async () => {
      const user = digits('86');
      const [{ id }] = await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
        VALUES($1,$2,'shop',$3,ARRAY['instagram_business_basic','instagram_business_manage_messages'],$4) RETURNING id::text`, [pair.a.accountId, user, encrypt('test-only-ig-token'), pair.a.users.owner.userId]);
      return { id: id as string, user };
    };
    slow = await add(); fine = await add();
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    asked.length = 0; accepted.length = 0; refusing = false;
    await q('UPDATE instagram_accounts SET sends_paused_until=NULL, sends_paused_reason=NULL WHERE account_id=$1', [pair.a.accountId]);
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
      const to = JSON.parse(String(init?.body)).recipient.id as string;
      asked.push(to);
      if (refusing && String(url).includes(slow.user)) return Response.json({ error: { message: 'x', code: 80002 } }, { status: 400 });
      accepted.push(to);
      return Response.json({ recipient_id: to, message_id: `mid.${randomUUID()}` });
    }));
  });
  afterEach(() => {
    expect(new Set(accepted).size, 'nobody gets it twice').toBe(accepted.length);
    vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('refused in the middle of a pass: the other account goes on at once, the limited one by itself later', async () => {
    refusing = true;
    const { id, slow: a, fine: b } = await create({ slow: 3, fine: 2 });
    await work(id);
    // One refusal, then nobody else of that account is tried.
    expect(asked).toEqual([a[0].igsid, ...ids(b)]);
    expect(await states(b)).toEqual(['sent', 'sent']);
    expect(await states(a)).toEqual(['pending', 'pending', 'pending']);
    const until = await limitedUntil();
    expect((await waiting(id)).map((j) => j.run_at)).toEqual([until]);
    expect(await campaign(id)).toEqual({ status: 'sending', waiting_until: until, waiting_reason: 'retry' });
    refusing = false;
    await work(id, new Date(until.getTime() + 1000));
    expect(accepted).toEqual([...ids(b), ...ids(a)]);
    expect(await campaign(id)).toEqual({ status: 'sent', waiting_until: null, waiting_reason: null });
    expect(await waiting(id)).toEqual([]);
  });

  it('people of a limited account never take the places of the others in a short pass, and nobody of another workspace is touched', async () => {
    await limit(new Date(Date.now() + 10 * MINUTE));
    const { id, slow: a, fine: b } = await create({ slow: 2, fine: 2 });
    // Out of time after the first person.
    const pass = await deliverInstagramBroadcast(pair.a.accountId, id, 'pending', { assertLease: () => undefined, paceMs: 0, deadline: 1 });
    expect(pass).toMatchObject({ sent: 1, remaining: 3 });
    expect(pass.heldUntil).toBeUndefined();
    expect(asked).toEqual([b[0].igsid]);
    expect(await deliverInstagramBroadcast(pair.b.accountId, id, 'pending', { assertLease: () => undefined, paceMs: 0 })).toMatchObject({ sent: 0, remaining: 0, held: [] });
    expect(await deliverInstagramBroadcast(pair.a.accountId, id, 'pending', { assertLease: () => undefined, paceMs: 0 })).toMatchObject({ sent: 1, remaining: 2, held: a.map((p) => p.row), heldUntil: expect.any(Date) });
  });

  it('window closed or opted out while the account is still limited: they fail at once and the campaign ends', async () => {
    const until = await limit(new Date(Date.now() + 10 * MINUTE));
    const { id, slow: a } = await create({ slow: 3, fine: 0 });
    await work(id);
    expect(await states(a)).toEqual(['pending', 'pending', 'pending']);
    // Limited again at the wake-up. One window has closed and one person said STOP; the third still waits.
    await q("UPDATE messages SET created_at=now() - interval '25 hours' WHERE conversation_id=(SELECT conversation_id FROM broadcast_recipients WHERE id=$1)", [a[0].row]);
    await q('UPDATE contacts SET instagram_opted_out_at=now() WHERE id=(SELECT contact_id FROM broadcast_recipients WHERE id=$1)', [a[1].row]);
    const again = await limit(new Date(until!.getTime() + 60 * MINUTE));
    await work(id, new Date(until!.getTime() + 1000));
    expect(await states(a)).toEqual([`failed: ${IG_FAILURE.windowClosed}`, `failed: ${IG_FAILURE.optedOut}`, 'pending']);
    expect((await campaign(id)).status).toBe('sending');
    await q("UPDATE messages SET created_at=now() - interval '25 hours' WHERE conversation_id=(SELECT conversation_id FROM broadcast_recipients WHERE id=$1)", [a[2].row]);
    await limit(new Date(again!.getTime() + 60 * MINUTE));
    await work(id, new Date(again!.getTime() + 1000));
    expect(asked).toEqual([]);
    expect((await campaign(id)).status).not.toBe('sending');
    expect(await waiting(id)).toEqual([]);
  });

  it('who completed the form while the account is limited fails at once and holds nobody up (backlog 180)', async () => {
    const until = await limit(new Date(Date.now() + 10 * MINUTE));
    const { id, slow: a } = await create({ slow: 2, fine: 0 });
    const [{ id: form }] = await q(`INSERT INTO whatsapp_forms(account_id,user_id,name,category,definition,status) VALUES($1,$2,$3,'OTHER','{"version":1,"screens":[]}','published') RETURNING id::text`,
      [pair.a.accountId, pair.a.users.owner.userId, randomUUID()]);
    await q('UPDATE broadcasts SET audience_filter=$2 WHERE id=$1', [id, JSON.stringify({ type: 'segment', skipIfFormCompleted: { ids: [form], ever: true } })]);
    await q(`INSERT INTO whatsapp_form_sessions(account_id,flow_token,form_id,contact_id,created_at,sent_at,expires_at,whatsapp_message_id,completed_at)
      SELECT account_id,$2,$3,contact_id,now(),now(),now()+interval '1 day',$4,now() FROM broadcast_recipients WHERE id=$1`,
    [a[0].row, randomUUID().replaceAll('-', '').repeat(2), form, `wamid.${randomUUID()}`]);
    await work(id);
    expect(await states(a)).toEqual(['failed: Already completed the form', 'pending']);
    expect(await campaign(id)).toMatchObject({ status: 'sending', waiting_until: until });
    await work(id, new Date(until!.getTime() + 1000));
    expect(accepted).toEqual([a[1].igsid]);
    expect((await campaign(id)).status).toBe('sent');
    // "Retry failed" has nobody left.
    expect(await deliverInstagramBroadcast(pair.a.accountId, id, 'failed', { assertLease: () => undefined, paceMs: 0 })).toMatchObject({ sent: 0, failed: 0, remaining: 0, held: [] });
  });

  it('a pass that is out of time checks nobody else of a limited account: they wait for its wake-up', async () => {
    const until = await limit(new Date(Date.now() + 10 * MINUTE));
    const { id, slow: a } = await create({ slow: 3, fine: 0 });
    await q("UPDATE messages SET created_at=now() - interval '25 hours' WHERE conversation_id IN (SELECT conversation_id FROM broadcast_recipients WHERE broadcast_id=$1)", [id]);
    expect(await deliverInstagramBroadcast(pair.a.accountId, id, 'pending', { assertLease: () => undefined, paceMs: 0, deadline: 1 }))
      .toMatchObject({ failed: 1, remaining: 2, held: [a[1].row, a[2].row], heldUntil: until });
    expect(await states(a)).toEqual([`failed: ${IG_FAILURE.windowClosed}`, 'pending', 'pending']);
  });

  it('a wake-up at night does not wait for the morning', async () => {
    const { id } = await create({ slow: 1, fine: 0 });
    // 23:00 in India.
    const night = new Date('2027-06-01T17:30:00Z');
    for (const until of [new Date(night.getTime() - MINUTE), new Date(night.getTime() + MINUTE)]) {
      await q("UPDATE broadcasts SET waiting_until=$2, waiting_reason='retry' WHERE id=$1", [id, until]);
      expect(await broadcastWindowWait(pair.a.accountId, id, night)).toBeNull();
    }
  });

  it('"Retry failed" waits for the limited account, sends to the others now, and tries only its own people later', async () => {
    const until = await limit(new Date(Date.now() + 10 * MINUTE));
    const { id, slow: a, fine: b } = await create({ slow: 2, fine: 1 }, 'failed');
    expect(await resume(id, 'failed')).toBe(202);
    await work(id);
    expect(asked).toEqual(ids(b));
    expect(await states(a)).toEqual(['failed: before', 'failed: before']);
    expect(await campaign(id)).toEqual({ status: 'sending', waiting_until: until, waiting_reason: 'retry' });
    // Pressed again: still one wake-up.
    expect(await resume(id, 'failed')).toBe(202);
    await work(id);
    const jobs = await waiting(id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].payload).toMatchObject({ scope: 'failed', recipientIds: a.map((p) => p.row).sort() });
    // Somebody who failed for another reason since is not part of it.
    await q("UPDATE broadcast_recipients SET status='failed', error_message='later' WHERE id=$1", [b[0].row]);
    await q("UPDATE outbound_intents SET status='failed', result=NULL WHERE account_id=$1 AND idempotency_key LIKE $2", [pair.a.accountId, `%${b[0].row}%`]);
    await work(id, new Date(until!.getTime() + 1000));
    expect(accepted).toEqual([...ids(b), ...ids(a)]);
    expect([await states(a), await states(b)]).toEqual([['sent', 'sent'], ['failed: later']]);
    expect(await campaign(id)).toEqual({ status: 'sent', waiting_until: null, waiting_reason: null });
  });

  it('a "Retry failed" that Instagram refuses for the limit leaves the person as they were and goes on later', async () => {
    refusing = true;
    const { id, slow: a } = await create({ slow: 2, fine: 0 }, 'failed');
    expect(await resume(id, 'failed')).toBe(202);
    await work(id);
    expect(asked).toEqual([a[0].igsid]);
    expect(await states(a)).toEqual(['failed: before', 'failed: before']);
    refusing = false;
    await work(id, new Date((await limitedUntil()).getTime() + 1000));
    expect(accepted).toEqual(ids(a));
    expect((await campaign(id)).status).toBe('sent');
  });

  it('a retry of the other account does not hide that the rest still waits', async () => {
    const until = await limit(new Date(Date.now() + 10 * MINUTE));
    const { id, fine: b } = await create({ slow: 1, fine: 1 });
    await work(id);
    await q("UPDATE broadcast_recipients SET status='failed', whatsapp_message_id=NULL WHERE id=$1", [b[0].row]);
    await q('DELETE FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2', [pair.a.accountId, `%${b[0].row}%`]);
    accepted.length = 0;
    expect(await resume(id, 'failed')).toBe(202);
    await work(id);
    expect(accepted).toEqual(ids(b));
    expect(await campaign(id)).toEqual({ status: 'sending', waiting_until: until, waiting_reason: 'retry' });
  });

  it('paused during the wait: nothing goes out at its time; Resume sends to everybody left once', async () => {
    const until = await limit(new Date(Date.now() + 10 * MINUTE));
    const { id, slow: a } = await create({ slow: 2, fine: 0 });
    await work(id);
    expect(asked).toEqual([]);
    expect(await pauseBroadcast(pair.a.users.owner.context, id)).toBe(true);
    await work(id, new Date(until!.getTime() + 1000));
    expect(asked).toEqual([]);
    expect(await states(a)).toEqual(['pending', 'pending']);
    await limit(null);
    expect(await resume(id, 'pending')).toBe(202);
    await work(id);
    expect(accepted).toEqual(ids(a));
    expect(await campaign(id)).toEqual({ status: 'sent', waiting_until: null, waiting_reason: null });
  });

  it('paused and resumed before the limit ends: it waits again with one wake-up', async () => {
    const until = await limit(new Date(Date.now() + 10 * MINUTE));
    const { id, slow: a } = await create({ slow: 1, fine: 0 });
    await work(id);
    await pauseBroadcast(pair.a.users.owner.context, id);
    expect(await resume(id, 'pending')).toBe(202);
    await work(id);
    // The same while it waits: a request through the API is no way around the limit.
    expect(await resume(id, 'pending')).toBe(202);
    await work(id);
    expect(asked).toEqual([]);
    expect(await waiting(id)).toHaveLength(1);
    expect(await campaign(id)).toEqual({ status: 'sending', waiting_until: until, waiting_reason: 'retry' });
    await work(id, new Date(until!.getTime() + 1000));
    expect(accepted).toEqual(ids(a));
  });

  it('a waiting "Retry failed" survives Pause and Resume', async () => {
    const until = await limit(new Date(Date.now() + 10 * MINUTE));
    const { id, slow: a } = await create({ slow: 1, fine: 0 }, 'failed');
    await resume(id, 'failed');
    await work(id);
    await pauseBroadcast(pair.a.users.owner.context, id);
    await work(id, new Date(until!.getTime() + 1000));
    expect(asked).toEqual([]);
    await limit(null);
    expect(await resume(id, 'pending')).toBe(202);
    await work(id);
    expect(accepted).toEqual(ids(a));
    expect((await campaign(id)).status).toBe('sent');
  });

  it('cancelled during the wait: nobody left gets it', async () => {
    const until = await limit(new Date(Date.now() + 10 * MINUTE));
    const { id, slow: a } = await create({ slow: 2, fine: 1 });
    await work(id);
    expect(await cancelRemainingBroadcast(pair.a.users.owner.context, id)).toEqual({ cancelled: 2, heldForReview: 0 });
    expect(await waiting(id)).toEqual([]);
    await limit(null);
    await work(id, new Date(until!.getTime() + 1000));
    expect(asked).toHaveLength(1);
    expect(await states(a)).toEqual(['cancelled', 'cancelled']);
    expect((await campaign(id)).status).toBe('cancelled');
  });

  it('switch off: as before, a refusal fails the person, nobody waits and an old limit counts for nothing', async () => {
    vi.stubEnv('INSTAGRAM_LIMIT_PROTECTION_ENABLED', '');
    await limit(new Date(Date.now() + 10 * MINUTE));
    refusing = true;
    const { id, slow: a, fine: b } = await create({ slow: 2, fine: 1 });
    await work(id);
    expect(asked).toEqual([...ids(a), ...ids(b)]);
    expect(await states(a)).toEqual([`failed: ${IG_FAILURE.rejected}`, `failed: ${IG_FAILURE.rejected}`]);
    expect(await campaign(id)).toEqual({ status: 'sent', waiting_until: null, waiting_reason: null });
    expect(await waiting(id)).toEqual([]);
  });
});
