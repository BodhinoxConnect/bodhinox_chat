// Backlog 70 b on PostgreSQL, through the real roles, row-level security, worker job and Resume route: campaign messages Meta holds to
// check the reactions, and later releases or drops. Only Meta is replaced: each request waits until the test answers it.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

// What the default slots and 5 under way need (parallel-sends.ts). The pool is made on first use, so before everything else.
process.env.DB_POOL_SIZE = '17';

import { disconnectDatabases } from '@/lib/db/prisma';
import { handleJob } from '@/lib/jobs/handlers';
import { encrypt } from '@/lib/whatsapp/encryption';
import { applyProviderStatus } from '@/lib/whatsapp/ingest';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { createCampaign } from './create-campaign';
import { heldSummary } from './held-messages';
import { cancelRemainingBroadcast, unpauseBroadcast } from './pause';

const seed = String(Date.now()).slice(-5);
let phones = 0;
const phone = () => `+9196${seed}${String(phones++).padStart(3, '0')}`;

interface Call { to: string; done: boolean; reply: (response: Response) => void }

describe.skipIf(!fixtureDatabaseUrls())('Campaign messages Meta holds, on PostgreSQL (backlog 70 b)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  /** A and B share a WhatsApp account; C has another one; `foreign` is in the other workspace, on the same WhatsApp account as A and B. */
  let A = '', B = '', C = '', foreign = '';
  const templates: Record<string, string> = {};
  const q = async (sql: string, params?: unknown[]) => (await fixtureOwnerPool().query(sql, params)).rows;
  const answerOf = (status?: string) => () => Response.json({ messages: [{ id: `wamid.${randomUUID()}`, ...(status ? { message_status: status } : {}) }] });
  const held = answerOf('held_for_quality_assessment'), accepted = answerOf('accepted'), silent = answerOf();

  /** Every request to Meta in order. `auto`: how it is answered at once; null: the test answers. */
  const calls: Call[] = [];
  let auto: ((call: Call) => Response) | null = null;
  const until = async (what: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 15_000; !(await what());) {
      if (Date.now() > end) throw new Error(`Waited too long: ${what}`);
      await new Promise((done) => setTimeout(done, 5));
    }
  };
  /** Long enough for a wrong next send to reach Meta. */
  const quiet = () => new Promise((done) => setTimeout(done, 250));

  const create = async (n: number, over: Record<string, unknown> = {}, tenant = pair.a, number = tenant === pair.a ? A : foreign) => {
    const { accountId, users: { owner } } = tenant;
    const [{ id: tag }] = await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text', [accountId, owner.userId, randomUUID()]);
    const list = Array.from({ length: n }, phone);
    for (const to of list) {
      const [{ id }] = await q('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$3) RETURNING id::text', [accountId, owner.userId, to]);
      await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [accountId, id, tag]);
    }
    const { id } = await createCampaign(owner.context, { name: `Held ${randomUUID()}`, templateId: templates[number], audience: { type: 'tags', tagIds: [tag] },
      variables: {}, whatsappConfigId: number, ...over } as Parameters<typeof createCampaign>[1]);
    for (const [i, to] of list.entries())
      await q(`UPDATE broadcast_recipients r SET created_at=now() - interval '1 hour' + $3 * interval '1 second' FROM contacts c
        WHERE r.broadcast_id=$1 AND c.id=r.contact_id AND c.phone=$2`, [id, to, i]);
    return { id: id as string, targets: list.map((to) => to.slice(1)) };
  };
  const pass = (broadcastId: string, payload: Record<string, unknown> = {}) => handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: pair.a.accountId,
    payload: { broadcastId, ...payload }, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
  const campaign = async (id: string) => { const [r] = await q('SELECT status, pause_reason FROM broadcasts WHERE id=$1', [id]); return [r.status, r.pause_reason]; };
  const people = (id: string) => q('SELECT id::text, status, error_code, error_message, held_at, whatsapp_message_id AS mid FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY created_at, id', [id]);
  const states = async (id: string) => (await people(id)).map((r) => `${r.status}${r.error_code === null ? '' : ` ${r.error_code}`}${r.held_at ? ', held' : ''}`);
  const report = (mid: string, status: string, code?: number | string, at = new Date()) => applyProviderStatus(pair.a.accountId,
    { id: mid, status, timestamp: String(Math.floor(at.getTime() / 1000)), ...(code ? { errors: [{ code, title: 'no' }] } : {}) });
  const press = async (id: string, scope: 'pending' | 'failed') => {
    const { POST } = await import('@/app/api/whatsapp/broadcast/[id]/resume/route');
    const response = await callRoute(POST, await signedRequest(pair.a.users.owner, 'POST', `/api/whatsapp/broadcast/${id}/resume`, { scope }), { id });
    return { status: response.status, body: await response.json() };
  };
  const notices = () => q("SELECT DISTINCT title, body, link FROM notifications WHERE account_id=$1 AND title LIKE '%Meta dropped held messages'", [pair.a.accountId]);
  /** A campaign that is still sending, with people waiting. */
  const sending = async (number = A, tenant = pair.a) => {
    const { id } = await create(2, {}, tenant, number);
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
    return id;
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'held' });
    const both = [pair.a.accountId, pair.b.accountId];
    await q('DELETE FROM whatsapp_config WHERE account_id=ANY($1::uuid[])', [both]);
    const shared = `waba-${pair.a.accountId}`;
    const add = async (tenant: TenantPair['a'], name: string, waba: string, main: boolean) => {
      const { accountId, users: { owner } } = tenant;
      const [{ id }] = await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default,display_name)
        VALUES($1,$2,$3,$4,$5,'connected',$6,$7) RETURNING id::text`, [accountId, owner.userId, `${name}-${accountId}`, waba, encrypt('test-only-token'), main, name]);
      const [known] = await q('SELECT id::text FROM message_templates WHERE account_id=$1 AND waba_id=$2', [accountId, waba]);
      templates[id] = known?.id ?? (await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,waba_id)
        VALUES($1,$2,$3,'en','Marketing','APPROVED','Our sale is on',$4) RETURNING id::text`, [accountId, owner.userId, `held_${name.toLowerCase()}`, waba]))[0].id;
      return id as string;
    };
    A = await add(pair.a, 'A', shared, true);
    B = await add(pair.a, 'B', shared, false);
    C = await add(pair.a, 'C', `other-${pair.a.accountId}`, false);
    foreign = await add(pair.b, 'F', `other-${pair.b.accountId}`, true);
    // One WhatsApp account in two workspaces is refused today, but older rows may have it: put there without the trigger.
    await q(`BEGIN; SET LOCAL session_replication_role=replica; UPDATE whatsapp_config SET waba_id='${shared}' WHERE id='${foreign}';
      UPDATE message_templates SET waba_id='${shared}' WHERE id='${templates[foreign]}'; COMMIT`);
    expect(await q('SELECT DISTINCT account_id FROM whatsapp_config WHERE waba_id=$1', [shared])).toHaveLength(2);
  });
  beforeEach(async () => {
    vi.stubEnv('CAMPAIGN_HELD_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_BULK_SENDS_PER_SECOND', '80');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    calls.length = 0;
    auto = held;
    const both = [pair.a.accountId, pair.b.accountId];
    await q("UPDATE broadcasts SET status='cancelled' WHERE account_id=ANY($1::uuid[]) AND status IN ('sending','paused','scheduled')", [both]);
    await q('DELETE FROM notifications WHERE account_id=ANY($1::uuid[])', [both]);
    // A pause of an earlier test must not count as "already told".
    await q("UPDATE broadcasts SET whatsapp_config_id=NULL WHERE account_id=$1 AND status='cancelled'", [pair.a.accountId]);
    await q("UPDATE message_templates SET status='APPROVED' WHERE account_id=$1", [pair.a.accountId]);
    vi.stubGlobal('fetch', vi.fn((url: unknown, init?: RequestInit) => {
      if (!['messages', 'marketing_messages'].includes(String(url).split('/').pop()!)) throw new Error('unexpected request');
      const { to } = JSON.parse(String(init?.body));
      return new Promise<Response>((resolve) => {
        const call: Call = { to, done: false, reply: (response) => { if (!call.done) { call.done = true; resolve(response); } } };
        calls.push(call);
        if (auto) call.reply(auto(call));
      });
    }));
  });
  afterEach(() => {
    for (const call of calls) call.reply(silent());
    vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('marks only a held person, with the message number; they stay "sent" and no later pass sends to them', async () => {
    const answers = [held, accepted, silent, answerOf('something_new')];
    auto = () => answers[(calls.length - 1) % 4]();
    const { id } = await create(4);
    const before = Date.now();
    await pass(id);
    expect(await states(id)).toEqual(['sent, held', 'sent', 'sent', 'sent']);
    const [first] = await people(id);
    expect(first.mid).toMatch(/^wamid\./);
    expect(first.held_at.getTime()).toBeGreaterThanOrEqual(before);
    expect(await campaign(id)).toEqual(['sent', null]);
    const saved = await q("SELECT result FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2", [pair.a.accountId, `%:broadcast:${id}:%`]);
    expect(saved.map((r) => r.result.heldAt).filter(Boolean)).toEqual([first.held_at.toISOString()]);
    expect(saved.some((r) => 'held' in r.result)).toBe(false);
    for (const payload of [{}, { scope: 'pending' }, { scope: 'failed', retryId: randomUUID() }, { scope: 'all' }]) await pass(id, payload).catch(() => {});
    expect((await press(id, 'failed')).body.resuming).toBe(0);
    expect(calls).toHaveLength(4);
  });

  it.each([1, 5])('a job repeated after a crash says the same, without a second message (%i under way at once)', async (places) => {
    vi.stubEnv('CAMPAIGN_PARALLEL_SENDS', String(places));
    const { id, targets } = await create(7);
    await pass(id);
    const before = await people(id);
    expect(before.every((r) => r.held_at)).toBe(true);
    // The worker stopped after Meta's answer was saved and before the people were.
    await q("UPDATE broadcast_recipients SET status='pending', sent_at=NULL, held_at=NULL, whatsapp_message_id=NULL WHERE broadcast_id=$1", [id]);
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
    await pass(id);
    expect((await people(id)).map((r) => [r.mid, r.held_at.getTime(), r.status])).toEqual(before.map((r) => [r.mid, r.held_at.getTime(), 'sent']));
    expect(calls.map((c) => c.to).sort()).toEqual([...targets].sort());
  });

  it('every report ends the hold, in any order, also when the person wrote to us meanwhile', async () => {
    const { id } = await create(5);
    await pass(id);
    const rows = await people(id);
    await q("UPDATE broadcast_recipients SET status='replied' WHERE id=ANY($1::uuid[])", [[rows[3].id, rows[4].id]]);
    await report(rows[0].mid, 'sent');
    await report(rows[1].mid, 'delivered');
    await report(rows[1].mid, 'sent');
    await report(rows[2].mid, 'read');
    await report(rows[3].mid, 'sent');
    expect(await states(id)).toEqual(['sent', 'delivered', 'read', 'replied', 'replied, held']);
    // Dropped although they had written: they never got it.
    await report(rows[4].mid, 'failed', 132015);
    expect((await states(id))[4]).toBe('failed -132015');
    // Released first, then a failure: the general meaning, and nobody else stops.
    const other = await sending();
    await report(rows[0].mid, 'failed', 135000);
    expect((await states(id))[0]).toBe('failed 135000');
    expect(await campaign(other)).toEqual(['sending', null]);
  });

  it('dropped with 132015: the reason, this campaign pauses as today, and Retry failed sends once more when the template may be sent', async () => {
    const { id, targets } = await create(2);
    await pass(id);
    const [first] = await people(id);
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
    await report(first.mid, 'failed', 132015);
    const [dropped] = await people(id);
    expect(dropped).toMatchObject({ status: 'failed', error_code: -132015, held_at: null });
    expect(dropped.error_message).toMatch(/poor reactions to the template/);
    expect(await campaign(id)).toEqual(['paused', 'template_unavailable']);
    await q("UPDATE broadcasts SET status='sent', pause_reason=NULL WHERE id=$1", [id]);
    await q("UPDATE message_templates SET status='PAUSED' WHERE id=$1", [templates[A]]);
    expect((await press(id, 'failed')).status).not.toBe(202);
    await q("UPDATE message_templates SET status='APPROVED' WHERE id=$1", [templates[A]]);
    auto = silent;
    expect(await press(id, 'failed')).toMatchObject({ status: 202, body: { resuming: 1 } });
    await pass(id, { scope: 'failed', retryId: randomUUID() });
    expect(calls.map((c) => c.to)).toEqual([...targets, targets[0]]);
    // The new message is not held, so the old mark is gone.
    expect(await states(id)).toEqual(['sent', 'sent, held']);
  });

  it('dropped with 135000: every sending campaign of the WhatsApp account pauses, in this workspace only, with one notice; never sent again', async () => {
    const { id } = await create(3);
    await pass(id);
    const [same, sibling, otherAccount, otherWorkspace] = [await sending(A), await sending(B), await sending(C), await sending(foreign, pair.b)];
    const rows = await people(id);
    for (const row of rows) await report(row.mid, 'failed', 135000);
    await report(rows[0].mid, 'failed', 135000);
    expect(await states(id)).toEqual(['failed -135000', 'failed -135000', 'failed -135000']);
    expect(await campaign(same)).toEqual(['paused', 'held_dropped']);
    expect(await campaign(sibling)).toEqual(['paused', 'held_dropped']);
    // The pause history has one line per campaign, with the reason and nobody's name.
    for (const campaignId of [same, sibling]) expect(await q('SELECT state, reason, user_id FROM broadcast_state_events WHERE broadcast_id=$1', [campaignId]))
      .toEqual([{ state: 'paused', reason: 'held_dropped', user_id: null }]);
    expect(await campaign(otherAccount)).toEqual(['sending', null]);
    expect(await campaign(otherWorkspace)).toEqual(['sending', null]);
    const told = await notices();
    expect(told).toHaveLength(1);
    expect(told[0].body).toMatch(/2 campaigns paused.*WhatsApp Manager/);
    expect(await q("SELECT 1 FROM notifications WHERE account_id=$1", [pair.b.accountId])).toEqual([]);
    // Final for this campaign.
    calls.length = 0;
    expect((await press(id, 'failed')).body.resuming).toBe(0);
    await pass(id, { scope: 'failed', retryId: randomUUID() }).catch(() => {});
    expect(calls).toEqual([]);
  });

  it("a report of the other workspace's message number changes nothing there", async () => {
    const { id } = await create(1);
    await pass(id);
    const [row] = await people(id);
    const own = await sending(foreign, pair.b);
    await applyProviderStatus(pair.b.accountId, { id: row.mid, status: 'failed', timestamp: '1000000000', errors: [{ code: 135000, title: 'no' }] });
    expect(await states(id)).toEqual(['sent, held']);
    expect(await campaign(own)).toEqual(['sending', null]);
  });

  it('a late report from before Resume does not pause again; a new drop does', async () => {
    const { id } = await create(3);
    await pass(id);
    const waiting = await sending(B);
    const rows = await people(id);
    const reported = new Date(Date.now() - 5_000);
    await report(rows[0].mid, 'failed', 135000, reported);
    expect(await campaign(waiting)).toEqual(['paused', 'held_dropped']);
    expect(await unpauseBroadcast(pair.a.users.owner.context, waiting)).toBe(true);
    await report(rows[1].mid, 'failed', 135000, reported);
    expect(await campaign(waiting)).toEqual(['sending', null]);
    expect(await notices()).toHaveLength(1);
    await report(rows[2].mid, 'failed', 135000, new Date(Date.now() + 2_000));
    expect(await campaign(waiting)).toEqual(['paused', 'held_dropped']);
  });

  it('nothing left to pause: the admins still get one notice', async () => {
    const { id } = await create(3);
    await pass(id);
    for (const row of await people(id)) await report(row.mid, 'failed', 135000);
    expect(await campaign(id)).toEqual(['sent', null]);
    const told = await notices();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ title: 'Meta dropped held messages', link: `/broadcasts/${id}` });
    expect(told[0].body).not.toMatch(/paused/);
  });

  it('a mark saved while the report is being read still counts', async () => {
    const { id } = await create(1);
    await pass(id);
    const [{ id: row, mid }] = await people(id);
    await q('UPDATE broadcast_recipients SET held_at=NULL WHERE id=$1', [row]);
    const other = await fixtureOwnerPool().connect();
    try {
      // The report has asked for the row and waits at the chat message; the sender saves its mark meanwhile.
      await other.query('BEGIN');
      expect((await other.query('SELECT 1 FROM messages WHERE account_id=$1 AND message_id=$2 FOR UPDATE', [pair.a.accountId, mid])).rowCount).toBe(1);
      const { rows: [{ pid }] } = await other.query('SELECT pg_backend_pid() AS pid');
      const done = report(mid, 'failed', 135000);
      await expect.poll(async () => (await q('SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid]))[0].n, { timeout: 10_000 }).toBe(1);
      await q('UPDATE broadcast_recipients SET held_at=now() WHERE id=$1', [row]);
      await other.query('COMMIT');
      await done;
    } finally {
      await other.query('ROLLBACK').catch(() => {});
      other.release();
    }
    expect(await states(id)).toEqual(['failed -135000']);
    expect(await notices()).toHaveLength(1);
  });

  it("reads Meta's code as text too, as its reference shows it", async () => {
    const { id } = await create(3);
    await pass(id);
    const rows = await people(id);
    await report(rows[0].mid, 'failed', '132015');
    await report(rows[1].mid, 'failed', '135000');
    await report(rows[2].mid, 'failed', 'soon');
    expect(await states(id)).toEqual(['failed -132015', 'failed -135000', 'failed']);
    expect((await q('SELECT error_code FROM messages WHERE account_id=$1 AND message_id=ANY($2) ORDER BY array_position($2::text[], message_id)', [pair.a.accountId, rows.map((r) => r.mid)]))
      .map((r) => r.error_code)).toEqual([132015, 135000, null]);
  });

  it('135000 without a hold stays the general error of one person', async () => {
    auto = accepted;
    const { id } = await create(2);
    await pass(id);
    const other = await sending();
    const [row] = await people(id);
    await report(row.mid, 'failed', 135000);
    expect(await states(id)).toEqual(['failed 135000', 'sent']);
    expect(await campaign(other)).toEqual(['sending', null]);
    expect(await notices()).toEqual([]);
    // As an answer to the request itself too.
    auto = () => Response.json({ error: { message: '(#135000) no', code: 135000 } }, { status: 400 });
    const second = await create(1);
    await pass(second.id);
    expect(await states(second.id)).toEqual(['failed 135000']);
    expect(await press(id, 'failed')).toMatchObject({ status: 202, body: { resuming: 1 } });
  });

  it('five under way: a drop stops new sends, those under way are saved with their hold, and Resume reaches the rest once', async () => {
    vi.stubEnv('CAMPAIGN_PARALLEL_SENDS', '5');
    auto = null;
    const { id, targets } = await create(12);
    const running = pass(id);
    await until(() => calls.length === 5);
    calls[1].reply(held());
    await until(() => calls.length === 6);
    await until(async () => (await states(id))[1] === 'sent, held');
    await report((await people(id))[1].mid, 'failed', 135000);
    expect(await campaign(id)).toEqual(['paused', 'held_dropped']);
    // Under way: held, accepted, and Meta's own refusal; each is saved as what it is.
    calls[0].reply(held());
    calls[2].reply(accepted());
    calls[3].reply(held());
    calls[4].reply(silent());
    calls[5].reply(held());
    await running;
    await quiet();
    expect(calls).toHaveLength(6);
    expect(await states(id)).toEqual(['sent, held', 'failed -135000', 'sent', 'sent, held', 'sent', 'sent, held', ...Array(6).fill('pending')]);
    expect(await campaign(id)).toEqual(['paused', 'held_dropped']);
    auto = accepted;
    expect((await press(id, 'pending')).status).toBe(202);
    await pass(id, { scope: 'pending' });
    expect(calls.map((c) => c.to).sort()).toEqual([...targets].sort());
    expect(await campaign(id)).toEqual(['sent', null]);
  });

  /** The backup SMS (v2.3-d) saves the answer of Meta in a transaction of its own. */
  const backupSms = () => { for (const name of ['SMS_ENABLED', 'SMS_CAMPAIGNS_ENABLED', 'SEND_FALLBACK_ENABLED']) vi.stubEnv(name, 'true'); };

  it('with the backup SMS on: the hold is kept too; a drop starts no backup, any other failure of a held message does', async () => {
    backupSms();
    const { id } = await create(4);
    await q('UPDATE broadcasts SET fallback_rule=$2::jsonb, fallback_max=10 WHERE id=$1', [id, JSON.stringify({ steps: [{ channel: 'sms', template_id: randomUUID(), values: {} }], on_marketing_limit: false, marketing: false })]);
    await pass(id);
    expect(await states(id)).toEqual(Array(4).fill('sent, held'));
    const rows = await people(id);
    await report(rows[0].mid, 'failed', 131026);
    await report(rows[1].mid, 'failed', '132015');
    await report(rows[2].mid, 'failed', 135000);
    await report(rows[3].mid, 'delivered');
    expect(await states(id)).toEqual(['failed 131026', 'failed -132015', 'failed -135000', 'delivered']);
    expect(await q(`SELECT source_key FROM message_fallbacks WHERE source_id=$1`, [id])).toEqual([{ source_key: expect.stringContaining(rows[0].id) }]);
  });

  it.each(['off', 'on'])('a save repeated after a deadlock with a cancel keeps the hold, with the same time as the saved answer (backup SMS %s)', async (backup) => {
    if (backup === 'on') backupSms();
    auto = null;
    const { id } = await create(1);
    const [{ id: person }] = await people(id);
    const running = pass(id);
    await until(() => calls.length === 1);
    // The cancel holds the campaign and wants the person; it looks for a deadlock late, so PostgreSQL ends the save.
    const cancel = await fixtureOwnerPool().connect();
    try {
      await cancel.query("BEGIN; SET LOCAL deadlock_timeout='20s'");
      await cancel.query("UPDATE broadcasts SET status='cancelled' WHERE id=$1", [id]);
      calls[0].reply(held());
      const { rows: [{ pid }] } = await cancel.query('SELECT pg_backend_pid() AS pid');
      await until(async () => (await q('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).length > 0);
      expect((await cancel.query("UPDATE broadcast_recipients SET status='cancelled' WHERE id=$1 AND status='pending'", [person])).rowCount, 'the save lost').toBe(1);
      await cancel.query('COMMIT');
    } finally {
      await cancel.query('ROLLBACK').catch(() => {});
      cancel.release();
    }
    await running;
    expect(calls).toHaveLength(1);
    const [row] = await people(id);
    expect([row.status, row.error_code, row.mid]).toEqual(['sent', null, expect.stringMatching(/^wamid\./)]);
    const [{ result }] = await q("SELECT result FROM outbound_intents WHERE account_id=$1 AND status='accepted' AND idempotency_key LIKE '%'||$2||'%'", [pair.a.accountId, person]);
    expect(result).toMatchObject({ messageId: row.mid, heldAt: row.held_at.toISOString() });
    // The hold ends as for anyone else.
    await report(row.mid, 'delivered');
    expect(await states(id)).toEqual(['delivered']);
  });

  it('"Cancel remaining" leaves held people as they are, and a release afterwards still counts', async () => {
    const { id } = await create(3);
    await pass(id);
    const rows = await people(id);
    await q("UPDATE broadcast_recipients SET status='pending', held_at=NULL, whatsapp_message_id=NULL WHERE id=$1", [rows[2].id]);
    await q('DELETE FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2', [pair.a.accountId, `%${rows[2].id}%`]);
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
    await cancelRemainingBroadcast(pair.a.users.owner.context, id);
    expect(await states(id)).toEqual(['sent, held', 'sent, held', 'cancelled']);
    await report(rows[0].mid, 'delivered');
    expect(await states(id)).toEqual(['delivered', 'sent, held', 'cancelled']);
    expect((await campaign(id))[0]).toBe('cancelled');
  });

  it('an A/B test: people held back for the winner and messages held by Meta are two things', async () => {
    const { id } = await create(4);
    const ids = (await people(id)).map((r) => r.id);
    await q("UPDATE broadcast_recipients SET status='held' WHERE id=ANY($1::uuid[])", [ids.slice(2)]);
    await q("UPDATE broadcasts SET kind='api' WHERE id=$1", [id]);
    await pass(id).catch(() => {});
    expect(await states(id)).toEqual(['sent, held', 'sent, held', 'held', 'held']);
    expect(await heldSummary(pair.a.users.viewer.context, id)).toMatchObject({ count: 2 });
    // The winner is chosen: only those who waited for it are sent to.
    await q("UPDATE broadcast_recipients SET status='pending' WHERE broadcast_id=$1 AND status='held'", [id]);
    await pass(id);
    expect(calls).toHaveLength(4);
  });

  it('switch off: nothing is marked or saved, and a drop fails one person as before', async () => {
    vi.stubEnv('CAMPAIGN_HELD_ENABLED', '');
    const { id } = await create(2);
    await pass(id);
    expect(await states(id)).toEqual(['sent', 'sent']);
    const saved = await q("SELECT result FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2", [pair.a.accountId, `%:broadcast:${id}:%`]);
    expect(saved.map((r) => Object.keys(r.result))).toEqual([['messageId'], ['messageId']]);
    // Marked while it was on, dropped after it was switched off.
    const [row] = await people(id);
    await q('UPDATE broadcast_recipients SET held_at=now() WHERE id=$1', [row.id]);
    const other = await sending();
    await report(row.mid, 'failed', 135000);
    expect(await states(id)).toEqual(['failed 135000', 'sent']);
    expect(await campaign(other)).toEqual(['sending', null]);
    expect(await notices()).toEqual([]);
  });

  it('the campaign page: how many and since when, for this workspace only and only with the switch on', async () => {
    const { GET } = await import('@/app/api/broadcasts/[id]/held/route');
    const get = async (tenant: TenantPair['a'], id: string) => {
      const response = await callRoute(GET, await signedRequest(tenant.users.viewer, 'GET', `/api/broadcasts/${id}/held`), { id });
      return { status: response.status, body: await response.json() };
    };
    const { id } = await create(3);
    expect(await get(pair.a, id)).toEqual({ status: 200, body: { count: 0, since: null } });
    await pass(id);
    const rows = await people(id);
    await q("UPDATE broadcast_recipients SET held_at='2026-12-01T10:00:00Z' WHERE id=$1", [rows[1].id]);
    await report(rows[0].mid, 'delivered');
    expect(await get(pair.a, id)).toEqual({ status: 200, body: { count: 2, since: '2026-12-01T10:00:00.000Z' } });
    expect((await get(pair.b, id)).status).toBe(404);
    expect((await get(pair.a, 'nonsense')).status).toBe(404);
    vi.stubEnv('CAMPAIGN_HELD_ENABLED', '');
    expect((await get(pair.a, id)).status).toBe(404);
  });

  it('the database takes the new pause reason beside every older one, and has a usable index', async () => {
    const id = await sending();
    for (const reason of ['spam_limit', 'payment_issue', 'template_unavailable', 'token_invalid', 'awaiting_template', 'template_changed', 'cost_cap',
      'products_unavailable', 'max_price', 'offer_ended', 'plan_limit', 'not_sending', 'held_dropped', null])
      await q("UPDATE broadcasts SET pause_reason=$2 WHERE id=$1", [id, reason]);
    await expect(q("UPDATE broadcasts SET pause_reason='made_up' WHERE id=$1", [id])).rejects.toThrow(/broadcasts_pause_reason_check/);
    expect(await q("SELECT convalidated FROM pg_constraint WHERE conname='broadcasts_pause_reason_check'")).toEqual([{ convalidated: true }]);
    expect(await q("SELECT indisvalid FROM pg_index WHERE indexrelid='broadcast_recipients_held_idx'::regclass")).toEqual([{ indisvalid: true }]);
  });
});
