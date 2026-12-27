// Backlog 74 on PostgreSQL, through the real roles, row-level security, worker job, queue rows and routes: one campaign from
// several numbers. Only the call to Meta and the clock are replaced.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { Prisma } from '@prisma/client';
import { withJobScope } from '@/lib/jobs/scope';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import { campaignFunnel } from '@/lib/analytics/queries';
import { encrypt } from '@/lib/whatsapp/encryption';
import { markNumberTokenInvalid } from '@/lib/whatsapp/health-sync';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { disconnectNumber } from '@/lib/whatsapp/number-admin';
import { haltCampaigns } from '@/lib/whatsapp/send-refusals';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import type { AnalyticsRange } from '@/lib/analytics/range';
import { combinedReport } from './combined-report';
import { campaignReach, createCampaign } from './create-campaign';
import { loadCampaignDraft, saveCampaignDraft } from './drafts';
import { retryHasRoom } from './daily-limit';
import { moveCampaignNumber, numberForContactSql, readCampaignNumbers } from './number-choice';
import { pauseBroadcast } from './pause';
import { releaseAwaitingCampaigns } from './awaiting-template';
import { priceRefusedBefore } from './price-refusals';
import { broadcastWindowWait, localClock } from './send-window';
import { waitsOnSql } from './several-numbers';

const seed = String(Date.now()).slice(-5);
let phones = 0;
const phone = () => `+9198${seed}${String(phones++).padStart(3, '0')}`;

describe.skipIf(!fixtureDatabaseUrls())('A campaign from several numbers, on PostgreSQL (backlog 74)', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  /** Three numbers of one WhatsApp account, one of another account, one of the other workspace. */
  let A = '', B = '', C = '', elsewhere = '', foreign = '', template = '';
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  /** Every request to Meta and every accepted message: who, and from which number. */
  const calls: { to: string; from: string }[] = [], accepted: { to: string; from: string }[] = [];
  let answer: (to: string, from: string) => Response | Promise<Response>;
  const accept = () => Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });
  const refuse = (code: number, status = 400) => Response.json({ error: { message: `(#${code}) no`, code } }, { status });
  const owner = () => pair.a.users.owner.context;
  const worker = <T>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId: pair.a.accountId, role: 'owner' }, work, getWorkerPrisma());

  const addNumber = async (tenant: TenantPair['a'], name: string, waba: string, isDefault = false) => (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default,display_name,display_phone_number)
    VALUES($1,$2,$3,$4,$5,'connected',$6,$7,$8) RETURNING id::text`, [tenant.accountId, tenant.users.owner.userId, `${name}-${tenant.accountId}`, `${waba}-${tenant.accountId}`, encrypt('test-only-token'), isDefault, name, `9199${name.charCodeAt(0)}`]))[0].id as string;
  /** People with one tag; `chats` gives a person a chat on these numbers, the last one the newest. */
  const people = async (n: number, chats: Record<number, string[]> = {}) => {
    const { accountId, users } = pair.a;
    const [{ id: tag }] = await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text', [accountId, users.owner.userId, randomUUID()]);
    const contacts: string[] = [], targets: string[] = [];
    for (let i = 0; i < n; i++) {
      const to = phone();
      const [{ id }] = await q('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id::text', [accountId, users.owner.userId, to, to]);
      await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [accountId, id, tag]);
      for (const [age, number] of (chats[i] ?? []).entries())
        await q(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,last_message_at) VALUES($1,$2,$3,$4,now() - interval '9 days' + $5 * interval '1 day')`, [accountId, users.owner.userId, id, number, age]);
      contacts.push(id);
      targets.push(to.slice(1));
    }
    return { audience: { type: 'tags' as const, tagIds: [tag as string] }, contacts, targets };
  };
  type Input = Parameters<typeof createCampaign>[1];
  const split = (...ids: string[]) => ({ mode: 'split' as const, ids });
  const create = async (n: number, over: Record<string, unknown> = {}, chats?: Record<number, string[]>) => {
    const who = await people(n, chats);
    const { id } = await createCampaign(owner(), { name: `Several ${randomUUID()}`, templateId: template, audience: who.audience, variables: {}, whatsappConfigId: A, numbers: split(A, B), ...over } as Input);
    return { id: id as string, ...who };
  };
  /** Runs the campaign's jobs that are due, until none is due any more. */
  const work = async (id: string, at = new Date()) => {
    for (let i = 0; i < 20; i++) {
      // The follow-up pass runs two seconds later.
      const due = await q(`UPDATE jobs SET status='done' WHERE type='broadcast.dispatch' AND status='pending' AND payload->>'broadcastId'=$1 AND run_at <= $2::timestamptz + interval '1 minute'
        RETURNING id::text, type, tenant_id::text, payload, attempts, max_attempts`, [id, at]);
      if (!due.length) return;
      vi.useFakeTimers({ toFake: ['Date'], now: at });
      try { for (const job of due) await handleJob({ ...job, lease_token: randomUUID() }); } finally { vi.useRealTimers(); }
    }
    throw new Error('It never comes to rest');
  };
  const jobs = (id: string) => q("SELECT run_at, payload FROM jobs WHERE type='broadcast.dispatch' AND status='pending' AND payload->>'broadcastId'=$1 ORDER BY run_at", [id]);
  const campaign = async (id: string) => (await q('SELECT status, pause_reason, waiting_reason, number_mode, whatsapp_config_id::text AS number FROM broadcasts WHERE id=$1', [id]))[0];
  /** Who has which number, and how it stands with them. */
  const rows = (id: string): Promise<{ to: string; number: string; status: string; unclear: boolean; id: string; contact: string }[]> => q(`SELECT ltrim(c.phone,'+') AS to, r.whatsapp_config_id::text AS number, r.status,
    r.outcome_uncertain_at IS NOT NULL AS unclear, r.id::text AS id, r.contact_id::text AS contact FROM broadcast_recipients r JOIN contacts c ON c.id=r.contact_id WHERE r.broadcast_id=$1 ORDER BY r.created_at, r.id`, [id]);
  const byNumber = async (id: string) => Object.fromEntries((await rows(id)).map((r) => [r.to, r.number]));
  const sentFrom = () => Object.fromEntries(accepted.map((a) => [a.to, a.from]));
  const limit = (number: string, perDay: number) => q('INSERT INTO campaign_number_limits(account_id,whatsapp_config_id,per_day) VALUES($1,$2,$3)', [pair.a.accountId, number, perDay]);
  const call = async (user: FixtureUser, method: 'GET' | 'POST', id: string, body?: unknown) => {
    const route = await import('@/app/api/broadcasts/[id]/numbers/route');
    const response = await callRoute(route[method], await signedRequest(user, method, `/api/broadcasts/${id}/numbers`, body), { id });
    return { status: response.status, body: await response.json() };
  };
  const resume = async (id: string, scope = 'pending') => {
    const { POST } = await import('@/app/api/whatsapp/broadcast/[id]/resume/route');
    const response = await callRoute(POST, await signedRequest(pair.a.users.owner, 'POST', `/api/whatsapp/broadcast/${id}/resume`, { scope }), { id });
    return { status: response.status, body: await response.json() };
  };
  /** Limits the agent to these numbers. */
  const only = async (...numbers: string[]) => {
    const { accountId, users } = pair.a;
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [accountId, users.agent.userId]);
    for (const number of numbers) await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [accountId, users.agent.userId, number]);
  };
  const says = async (contact: string, number: string) => {
    const { accountId, users } = pair.a;
    const conversationId = (await q(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4)
      ON CONFLICT DO NOTHING RETURNING id::text`, [accountId, users.owner.userId, contact, number]))[0]?.id
      ?? (await q('SELECT id::text FROM conversations WHERE contact_id=$1 AND whatsapp_config_id=$2', [contact, number]))[0].id;
    const metaMessageId = `wamid.${randomUUID()}`;
    const [{ id: messageId }] = await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer','text','hello',$3) RETURNING id::text`, [accountId, conversationId, metaMessageId]);
    await withJobScope({ accountId, role: 'owner' }, () => processInboundActions({ kind: 'message', accountId, userId: users.owner.userId, conversationId, contactId: contact, messageId, metaMessageId,
      interactiveReplyId: null, contentType: 'text', contentText: 'hello', wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false }));
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'numbers' });
    await q('DELETE FROM whatsapp_config WHERE account_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
    A = await addNumber(pair.a, 'A', 'waba', true);
    B = await addNumber(pair.a, 'B', 'waba');
    C = await addNumber(pair.a, 'C', 'waba');
    elsewhere = await addNumber(pair.a, 'E', 'other');
    foreign = await addNumber(pair.b, 'F', 'waba', true);
    template = (await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,waba_id)
      VALUES($1,$2,'several','en','Utility','APPROVED','Our sale is on',$3) RETURNING id::text`, [pair.a.accountId, pair.a.users.owner.userId, `waba-${pair.a.accountId}`]))[0].id;
  });
  beforeEach(async () => {
    vi.stubEnv('CAMPAIGN_MULTI_NUMBER_ENABLED', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    calls.length = 0;
    accepted.length = 0;
    answer = accept;
    await q("UPDATE whatsapp_config SET status='connected', access_token=$2, health_error=NULL WHERE account_id=$1", [pair.a.accountId, encrypt('test-only-token')]);
    for (const table of ['campaign_number_days', 'campaign_number_limits', 'member_channel_grants', 'member_channel_scopes']) await q(`DELETE FROM ${table} WHERE account_id=$1`, [pair.a.accountId]);
    await q("UPDATE broadcast_recipients SET sent_at=sent_at - interval '400 days' WHERE account_id=$1 AND sent_at IS NOT NULL", [pair.a.accountId]);
    // Campaigns of earlier tests take no part in this one.
    await q("UPDATE broadcasts SET status='cancelled' WHERE account_id=$1 AND status IN ('sending','paused','scheduled')", [pair.a.accountId]);
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
      const parts = String(url).split('/');
      if (!['messages', 'marketing_messages'].includes(parts.pop()!)) throw new Error('unexpected request');
      const from = { A, B, C }[parts.pop()![0]]!;
      const { to } = JSON.parse(String(init?.body));
      calls.push({ to, from });
      const response = await answer(to, from);
      if (response.ok) accepted.push({ to, from });
      return response;
    }));
  });
  afterEach(() => {
    expect(new Set(accepted.map((a) => a.to)).size, 'nobody gets it twice').toBe(accepted.length);
    vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 120_000);

  it('splits evenly, sends each person from their own number, and the message is in the chat of that number', async () => {
    const { id } = await create(7, { numbers: split(A, B, C) });
    const numbers = await byNumber(id);
    expect([A, B, C].map((n) => Object.values(numbers).filter((x) => x === n).length)).toEqual([3, 2, 2]);
    await work(id);
    expect(sentFrom()).toEqual(numbers);
    expect(await campaign(id)).toMatchObject({ status: 'sent', number_mode: 'split', number: A });
    const chats = await q(`SELECT ltrim(ct.phone,'+') AS to, c.whatsapp_config_id::text AS number FROM messages m JOIN conversations c ON c.id=m.conversation_id JOIN contacts ct ON ct.id=c.contact_id
      WHERE m.account_id=$1 AND ltrim(ct.phone,'+') = ANY($2::text[]) AND m.content_type='template'`, [pair.a.accountId, Object.keys(numbers)]);
    expect(Object.fromEntries(chats.map((c) => [c.to, c.number]))).toEqual(numbers);
  });

  it('a person on two rows of a file gets one number; A/B versions and numbers are independent', async () => {
    const twice = phone(), others = [phone(), phone(), phone()];
    const { id } = await createCampaign(owner(), { name: 'File', templateId: template, variables: {}, whatsappConfigId: A, numbers: split(A, B),
      audience: { type: 'csv', consentConfirmed: true, allowDuplicates: true, csvContacts: [twice, ...others, twice].map((p) => ({ phone: p })) } } as Input);
    expect(new Set((await rows(id)).filter((r) => r.to === twice.slice(1)).map((r) => r.number)).size).toBe(1);
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', 'true');
    const second = (await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,waba_id)
      VALUES($1,$2,'several_b','en','Utility','APPROVED','The sale ends soon',$3) RETURNING id::text`, [pair.a.accountId, pair.a.users.owner.userId, `waba-${pair.a.accountId}`]))[0].id;
    const test = await create(40, { abTest: { templateId: second, variables: {} } });
    const groups = await q('SELECT count(*)::int AS n FROM broadcast_recipients WHERE broadcast_id=$1 GROUP BY variant_id, whatsapp_config_id', [test.id]);
    expect(groups).toHaveLength(4);
    const held = await create(20, { abTest: { templateId: second, variables: {}, holdout: { percent: 50, metric: 'read', waitHours: 1 } } });
    expect(await q("SELECT count(*)::int AS n FROM broadcast_recipients WHERE broadcast_id=$1 AND status='held' AND whatsapp_config_id IS NOT NULL", [held.id])).toEqual([{ n: 10 }]);
  });

  it('own number: the newest chat on a number that may send, else the main one', async () => {
    const { id, targets } = await create(5, { numbers: { mode: 'own' } }, { 0: [A, B], 1: [B, C], 2: [B, elsewhere], 3: [elsewhere] });
    expect(await byNumber(id)).toEqual({ [targets[0]]: B, [targets[1]]: C, [targets[2]]: B, [targets[3]]: A, [targets[4]]: A });
    await work(id);
    expect(sentFrom()).toEqual(await byNumber(id));
    // Not a number the member may not use, nor one that cannot send.
    await only(A, B);
    await q("UPDATE whatsapp_config SET health_error='token' WHERE id=$1", [B]);
    const who = await people(3, { 0: [B], 1: [C], 2: [A] });
    const made = await createCampaign(pair.a.users.agent.context, { name: 'Own', templateId: template, audience: who.audience, variables: {}, whatsappConfigId: A, numbers: { mode: 'own' } } as Input);
    expect(new Set(Object.values(await byNumber(made.id)))).toEqual(new Set([A]));
  });

  it('own number, with many chats in the workspace: counting, the limit check and creating are quick', async () => {
    const { accountId, users } = pair.a;
    const { audience, contacts } = await people(1);
    const tag = audience.tagIds[0];
    await q(`SET session_replication_role = replica;
      WITH c AS (INSERT INTO contacts(account_id,user_id,name,phone) SELECT '${accountId}','${users.owner.userId}','many','+9197${seed}' || lpad(n::text,5,'0') FROM generate_series(1,30000) n RETURNING id, phone),
      v AS (INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,last_message_at) SELECT '${accountId}','${users.owner.userId}',c.id,'${B}',now() FROM c)
      INSERT INTO contact_tags(account_id,contact_id,tag_id) SELECT '${accountId}',c.id,'${tag}' FROM c WHERE right(c.phone,5) <= '02000';
      RESET session_replication_role; ANALYZE contacts; ANALYZE conversations; ANALYZE contact_tags`);
    try {
      await limit(B, 5000);
      const quick = async <R,>(work: () => Promise<R>) => { const began = performance.now(); const result = await work(); expect(performance.now() - began).toBeLessThan(6_000); return result; };
      const numbers = { mode: 'own' as const };
      expect((await quick(() => campaignReach(owner(), { audience, whatsappConfigId: A, numbers }))).numbers).toEqual([
        { id: A, people: 1, ownLimit: null }, { id: B, people: 2000, ownLimit: { perDay: 5000, usedToday: 0 } }]);
      const { id } = await quick(() => createCampaign(owner(), { name: 'Many chats', templateId: template, audience, variables: {}, whatsappConfigId: A, numbers } as Input));
      expect(await q('SELECT whatsapp_config_id::text AS number, count(*)::int AS n FROM broadcast_recipients WHERE broadcast_id=$1 GROUP BY 1 ORDER BY 2', [id])).toEqual([{ number: A, n: 1 }, { number: B, n: 2000 }]);
      const [plan] = await withTenant(owner(), (tx) => tx.$queryRaw<unknown[]>(Prisma.sql`EXPLAIN (FORMAT JSON) SELECT ${numberForContactSql(accountId, 'own', [A, B], '')} FROM contacts c WHERE c.id=${contacts[0]}::uuid`));
      expect(JSON.stringify(plan)).toContain('idx_conversations_wa_contact_number');
    } finally {
      await q(`SET session_replication_role = replica;
        DELETE FROM broadcast_recipients r USING contacts c WHERE r.contact_id=c.id AND c.name='many' AND c.account_id='${accountId}';
        DELETE FROM contact_tags t USING contacts c WHERE t.contact_id=c.id AND c.name='many' AND c.account_id='${accountId}';
        DELETE FROM conversations v USING contacts c WHERE v.contact_id=c.id AND c.name='many' AND c.account_id='${accountId}';
        DELETE FROM contacts WHERE name='many' AND account_id='${accountId}'; RESET session_replication_role`);
    }
  });

  it('refuses what may not be chosen: switch off, other account, other workspace, not connected, without the main number, not granted', async () => {
    const attempt = (over: Record<string, unknown>) => create(2, over).then(() => 'made', (error) => error.message as string);
    for (const [numbers, reason] of [[split(A, elsewhere), /same WhatsApp account/], [split(A, foreign), /same WhatsApp account/], [split(B, C), /main number/],
      [split(A), /Invalid/], [split(A, A), /Invalid/], [{ mode: 'moved' }, /Invalid/]] as const) expect(await attempt({ numbers })).toMatch(reason);
    for (const [column, value] of [['status', 'disconnected'], ['health_error', 'token']]) {
      await q(`UPDATE whatsapp_config SET ${column}=$2 WHERE id=$1`, [B, value]);
      expect(await attempt({})).toMatch(/connected numbers/);
      await q("UPDATE whatsapp_config SET status='connected', health_error=NULL WHERE id=$1", [B]);
    }
    await only(A, C);
    const agent = pair.a.users.agent.context, { audience } = await people(2);
    const byAgent = (main: string, numbers: unknown) => createCampaign(agent, { name: 'Agent', templateId: template, audience, variables: {}, whatsappConfigId: main, numbers } as Input);
    await expect(byAgent(A, split(A, B))).rejects.toThrow(/you can send from/);
    await expect(byAgent(B, split(A, B))).rejects.toMatchObject({ status: 403, code: 'number_not_allowed' });
    await expect(byAgent(B, { mode: 'own' })).rejects.toMatchObject({ status: 403, code: 'number_not_allowed' });
    await expect(byAgent(A, split(A, C))).resolves.toHaveProperty('id');
    vi.stubEnv('CAMPAIGN_MULTI_NUMBER_ENABLED', 'TRUE');
    expect(await attempt({})).toMatch(/not available/);
    const one = await create(2, { numbers: undefined });
    expect(await campaign(one.id)).toMatchObject({ number_mode: null, number: A });
    expect(Object.values(await byNumber(one.id))).toEqual([null, null]);
    await work(one.id);
    expect(new Set(Object.values(sentFrom()))).toEqual(new Set([A]));
  });

  it('a number of another workspace, a deleted one or none at all holds the campaign, whoever wrote it; an unknown setting is refused', async () => {
    const { id } = await create(2);
    await expect(q("UPDATE broadcasts SET number_mode='two' WHERE id=$1", [id])).rejects.toThrow(/broadcasts_number_mode_check/);
    for (const wrong of [foreign, randomUUID(), null]) {
      await q("UPDATE broadcast_recipients SET whatsapp_config_id=$2 WHERE broadcast_id=$1", [id, wrong]);
      await q("INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at) VALUES('broadcast.dispatch',$1,$2,$3,now())", [pair.a.accountId, { broadcastId: id, scope: 'pending' }, randomUUID()]);
      await work(id).catch((error) => expect(error.message).toMatch(/number missing|not connected/i));
      expect((await rows(id)).map((r) => r.status)).toEqual(['pending', 'pending']);
    }
    expect(calls).toEqual([]);
  });

  it('the wizard hears how many people each number gets and its limit; a draft keeps the choice and drops it while the switch is off', async () => {
    await limit(B, 5);
    const { audience } = await people(5, { 0: [B], 1: [B], 2: [C] });
    expect((await campaignReach(owner(), { audience, whatsappConfigId: A, numbers: split(A, B) })).numbers).toEqual([{ id: A, people: 3, ownLimit: null }, { id: B, people: 2, ownLimit: { perDay: 5, usedToday: 0 } }]);
    expect((await campaignReach(owner(), { audience, whatsappConfigId: A, numbers: { mode: 'own' } })).numbers).toEqual([
      { id: A, people: 2, ownLimit: null }, { id: B, people: 2, ownLimit: { perDay: 5, usedToday: 0 } }, { id: C, people: 1, ownLimit: null }]);
    expect(await campaignReach(owner(), { audience, whatsappConfigId: A })).not.toHaveProperty('numbers');
    // Not a round number: what the wizard says is what each number gets.
    const uneven = await create(5, { numbers: split(C, A, B) });
    const said = (await campaignReach(owner(), { audience: uneven.audience, whatsappConfigId: A, numbers: split(C, A, B) })).numbers!;
    const got = (await rows(uneven.id)).map((r) => r.number);
    expect(said.map((n) => n.people)).toEqual([2, 2, 1]);
    expect(said.map((n) => got.filter((number) => number === n.id).length)).toEqual([2, 2, 1]);
    const csv = { type: 'csv', csvContacts: [{ phone: phone() }, { phone: phone() }] };
    expect((await campaignReach(owner(), { audience: csv, whatsappConfigId: A, numbers: { mode: 'own' } })).numbers).toEqual([{ id: A, people: 2, ownLimit: null }]);
    // 200 people would need 40 days on B alone: each number is checked by itself.
    await q('UPDATE campaign_number_limits SET per_day=1 WHERE whatsapp_config_id=$1', [B]);
    await expect(create(64)).rejects.toThrow(/32 days/);
    const { id } = await saveCampaignDraft(owner(), { name: 'Draft', channel: 'whatsapp', templateId: template, variables: {}, audience, whatsappConfigId: A, numbers: split(A, B) } as never) as { id: string };
    expect(await loadCampaignDraft(owner(), id)).toMatchObject({ numbers: split(A, B) });
    vi.stubEnv('CAMPAIGN_MULTI_NUMBER_ENABLED', '');
    expect(await loadCampaignDraft(owner(), id)).not.toHaveProperty('numbers');
  });

  it('a number at its daily limit holds only its own people, who get it the next day; the others go on', async () => {
    await limit(B, 1);
    const { id } = await create(8);
    const numbers = await byNumber(id);
    await work(id);
    const sent = sentFrom();
    expect(Object.values(sent).filter((n) => n === A)).toHaveLength(4);
    expect(Object.values(sent).filter((n) => n === B)).toHaveLength(1);
    expect(await campaign(id)).toMatchObject({ status: 'sending', waiting_reason: 'daily_limit' });
    expect((await rows(id)).filter((r) => r.status === 'pending').map((r) => r.number)).toEqual([B, B, B]);
    expect(await jobs(id)).toHaveLength(1);
    // "Go on now" says that it is full, and going on without room sends nobody.
    expect((await resume(id)).body).toMatchObject({ code: 'daily_limit' });
    for (let day = 0; day < 3; day++) await work(id, (await jobs(id))[0].run_at);
    expect(sentFrom()).toEqual(numbers);
    expect(await campaign(id)).toMatchObject({ status: 'sent' });
  });

  it('a limit set later the same day counts who already got something from that number, whatever the main number of the campaign', async () => {
    await work((await create(4)).id);
    await limit(B, 2);
    const { id } = await create(2);
    accepted.length = 0;
    await work(id);
    expect(accepted.map((a) => a.from)).toEqual([A]);
    expect(await campaign(id)).toMatchObject({ status: 'sending', waiting_reason: 'daily_limit' });
  });

  it('the people of a full number do not keep the others from their turn, however many they are', async () => {
    await limit(B, 1);
    const { id } = await create(4);
    // 1,500 older people of the full number; a pass takes the 1,000 oldest.
    await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,status,whatsapp_config_id,created_at) SELECT $1,$2,'pending',$3,now() - interval '1 day' FROM generate_series(1,1500)`, [pair.a.accountId, id, B]);
    await q('INSERT INTO campaign_number_days(account_id,whatsapp_config_id,day,taken) SELECT $1,$2,(now() AT TIME ZONE z)::date + d,1 FROM generate_series(-1,1) d, (SELECT COALESCE((SELECT timezone FROM workspace_inbox_settings WHERE account_id=$1),$3) AS z) s', [pair.a.accountId, B, 'Asia/Kolkata']);
    await work(id);
    expect(accepted.map((a) => a.from)).toEqual([A, A]);
    expect(await campaign(id)).toMatchObject({ status: 'sending', waiting_reason: 'daily_limit' });
    await q('DELETE FROM broadcast_recipients WHERE broadcast_id=$1 AND contact_id IS NULL', [id]);
  });

  it('Retry failed: people of a full number are tried the next day, the others at once', async () => {
    const { id } = await create(4);
    answer = () => refuse(131000);
    await work(id);
    expect((await rows(id)).map((r) => r.status)).toEqual(['failed', 'failed', 'failed', 'failed']);
    answer = accept;
    await limit(B, 1);
    expect((await resume(id, 'failed')).status).toBe(202);
    await work(id);
    expect(accepted.map((a) => a.from).sort()).toEqual([A, A, B].sort());
    const [next] = await jobs(id);
    expect(next.payload).toMatchObject({ scope: 'failed', recipientIds: [expect.any(String)] });
    await work(id, next.run_at);
    expect(sentFrom()).toEqual(await byNumber(id));
  });

  it('Retry failed does not wait for the next day with a campaign whose other number is full', async () => {
    await limit(B, 1);
    const { id } = await create(4);
    answer = (_to, from) => (from === A ? refuse(131000) : accept());
    await work(id);
    const waiting = async () => (await q('SELECT status, waiting_reason, waiting_until FROM broadcasts WHERE id=$1', [id]))[0];
    const before = await waiting(), queued = await jobs(id);
    expect(before).toMatchObject({ status: 'sending', waiting_reason: 'daily_limit' });
    expect(queued).toHaveLength(1);
    expect(accepted.map((a) => a.from)).toEqual([B]);
    answer = accept;
    // Asked for by a member who may use only the full number, or by another workspace: no room.
    const now = new Date();
    expect(await broadcastWindowWait(pair.a.accountId, id, now)).toEqual(before.waiting_until);
    expect(await broadcastWindowWait(pair.a.accountId, id, now, { allowed: [B] })).toEqual(before.waiting_until);
    expect(await broadcastWindowWait(pair.a.accountId, id, now, { allowed: [A] })).toBeNull();
    expect(await retryHasRoom(pair.b.accountId, id)).toBe(false);
    // Its own hours still count.
    const zone = 'Asia/Kolkata', minute = localClock(now, zone);
    await q('UPDATE broadcasts SET send_window_start=$2, send_window_end=$3, send_window_time_zone=$4 WHERE id=$1', [id, (minute + 60) % 1440, (minute + 120) % 1440, zone]);
    expect((await broadcastWindowWait(pair.a.accountId, id, now, {}))!.getTime()).toBeLessThan(now.getTime() + 61 * 60_000);
    await q('UPDATE broadcasts SET send_window_start=NULL, send_window_end=NULL, send_window_time_zone=NULL WHERE id=$1', [id]);
    expect((await resume(id, 'failed')).status).toBe(202);
    await work(id);
    expect(accepted.map((a) => a.from).sort()).toEqual([A, A, B].sort());
    // The person of the full number still waits, with the same job, and the page still says so.
    expect(await waiting()).toEqual(before);
    expect(await jobs(id)).toEqual(queued);
    await work(id, queued[0].run_at);
    expect(sentFrom()).toEqual(await byNumber(id));
    expect(await campaign(id)).toMatchObject({ status: 'sent' });
  });

  /** `number` has sent all it may today. */
  const fill = async (number: string) => {
    await limit(number, 1);
    await work((await create(1, { numbers: undefined, whatsappConfigId: number })).id);
    calls.length = accepted.length = 0;
  };

  it('one number is full and nobody on the others can be sent to any more: the campaign waits for the next day and does not stop', async () => {
    await fill(A);
    const { id } = await create(4);
    await q('UPDATE contacts SET opted_out_at=now() WHERE id IN (SELECT contact_id FROM broadcast_recipients WHERE broadcast_id=$1 AND whatsapp_config_id=$2)', [id, B]);
    await work(id);
    expect(calls).toEqual([]);
    expect(await campaign(id)).toMatchObject({ status: 'sending', waiting_reason: 'daily_limit' });
    expect(await jobs(id)).toHaveLength(1);
    for (let day = 0; day < 2; day++) await work(id, (await jobs(id))[0].run_at);
    expect(accepted.map((a) => a.from)).toEqual([A, A]);
    expect(await campaign(id)).toMatchObject({ status: 'sent' });
  });

  it('Retry failed on a full number: its people wait for the next day, those who still wait on another number do not', async () => {
    await fill(B);
    const { id } = await create(4);
    await q("UPDATE broadcast_recipients SET status='failed', error_code=131000 WHERE broadcast_id=$1 AND whatsapp_config_id=$2", [id, B]);
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
    await q("UPDATE jobs SET run_at=now() + interval '10 minutes' WHERE payload->>'broadcastId'=$1", [id]);
    expect((await resume(id, 'failed')).status).toBe(202);
    await work(id);
    expect(calls).toEqual([]);
    expect(await campaign(id)).toMatchObject({ status: 'sending', waiting_reason: null });
    // The pass of the waiting people comes the same day.
    await q("UPDATE jobs SET run_at=now() WHERE payload->>'broadcastId'=$1 AND payload->>'scope' IS DISTINCT FROM 'failed'", [id]);
    await work(id);
    expect(accepted.map((a) => a.from)).toEqual([A, A]);
    for (let day = 0; day < 2; day++) await work(id, (await jobs(id))[0].run_at);
    expect(sentFrom()).toEqual(await byNumber(id));
    expect(await campaign(id)).toMatchObject({ status: 'sent' });
  });

  it('Retry failed leaves out the people of a number that cannot send, and says how many; people refused for good do not count', async () => {
    const failed = async (number: string, code: number) => {
      const { id } = await create(4);
      await q("UPDATE broadcasts SET status='sent' WHERE id=$1", [id]);
      await q("UPDATE jobs SET status='done' WHERE payload->>'broadcastId'=$1", [id]);
      await q("UPDATE broadcast_recipients SET status='failed', error_code=CASE WHEN whatsapp_config_id=$2 THEN $3::int ELSE 131000 END, whatsapp_message_id='wamid.' || id WHERE broadcast_id=$1", [id, number, code]);
      return id;
    };
    const off = (number: string) => q("UPDATE whatsapp_config SET status='disconnected', access_token='' WHERE id=$1", [number]);
    const messages = (id: string, number: string) => q('SELECT count(whatsapp_message_id)::int AS n FROM broadcast_recipients WHERE broadcast_id=$1 AND whatsapp_config_id=$2 AND status=$3', [id, number, 'failed']);
    const [final, out, token, none] = [await failed(B, 131026), await failed(B, 131000), await failed(B, 131000), await failed(B, 131000)];
    await off(B);
    const refused = await resume(final, 'failed');
    expect(refused).toMatchObject({ status: 202, body: { resuming: 2 } });
    expect(refused.body).not.toHaveProperty('number_not_working');
    await work(final);
    expect(accepted.map((a) => a.from)).toEqual([A, A]);
    expect(await resume(out, 'failed')).toMatchObject({ status: 202, body: { resuming: 2, number_not_working: 2 } });
    await work(out);
    expect(accepted.map((a) => a.from)).toEqual([A, A, A, A]);
    // Not tried, so a late answer of Meta still finds them.
    expect(await messages(out, B)).toEqual([{ n: 2 }]);
    await q("UPDATE whatsapp_config SET status='connected', access_token=$2, health_error='token' WHERE id=$1", [B, encrypt('test-only-token')]);
    expect(await resume(token, 'failed')).toMatchObject({ status: 202, body: { resuming: 2, number_not_working: 2 } });
    await work(token);
    expect(accepted).toHaveLength(6);
    await off(A); await off(B);
    expect(await resume(none, 'failed')).toMatchObject({ status: 409, body: { code: 'whatsapp_number_disconnected' } });
    // A person without a number of their own has the main one.
    await q("UPDATE whatsapp_config SET status='connected', access_token=$2, health_error=NULL WHERE account_id=$1", [pair.a.accountId, encrypt('test-only-token')]);
    const { id } = await create(3, { numbers: undefined });
    await q("UPDATE broadcast_recipients SET status='failed', error_code=131000 WHERE id=(SELECT id FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY id LIMIT 1)", [id]);
    await moveCampaignNumber(owner(), id, A, C);
    await q("UPDATE broadcast_recipients SET status='failed', error_code=131000 WHERE broadcast_id=$1", [id]);
    await q("UPDATE broadcasts SET status='sent' WHERE id=$1", [id]);
    await q("UPDATE jobs SET status='done' WHERE payload->>'broadcastId'=$1", [id]);
    await off(A);
    expect(await resume(id, 'failed')).toMatchObject({ status: 202, body: { resuming: 2, number_not_working: 1 } });
    accepted.length = 0;
    await work(id);
    expect(accepted.map((a) => a.from)).toEqual([C, C]);
  });

  it('works with a time per person: a full number waits, the others get it at their time', async () => {
    vi.stubEnv('CAMPAIGN_LOCAL_TIME_ENABLED', 'true');
    await limit(B, 1);
    const { id } = await create(6, { sendTime: { mode: 'local', start: 600, latest: 1200 } });
    await q("UPDATE broadcasts SET created_at='2027-06-01T00:00:00Z' WHERE id=$1", [id]);
    await q("UPDATE jobs SET run_at='2027-06-01T00:00:00Z' WHERE payload->>'broadcastId'=$1", [id]);
    for (const day of [1, 2, 3]) await work(id, new Date(`2027-06-0${day}T04:30:00Z`)).catch(() => {});
    for (let i = 0; i < 6 && (await jobs(id)).length; i++) await work(id, (await jobs(id))[0].run_at);
    expect(sentFrom()).toEqual(await byNumber(id));
    expect(await campaign(id)).toMatchObject({ status: 'sent' });
  });

  describe('moving the remaining people', () => {
    /** Meta limits B at its first person: the campaign is paused. */
    const paused = async (n = 6) => {
      const made = await create(n);
      answer = (_to, from) => from === B ? refuse(131048) : accept();
      await work(made.id);
      answer = accept;
      expect(await campaign(made.id)).toMatchObject({ status: 'paused', pause_reason: 'spam_limit' });
      return made;
    };

    it('everybody still gets it once, from the new number; who was sent to keeps theirs, and the campaign its main number', async () => {
      const { id } = await paused();
      const before = await rows(id), done = before.filter((r) => r.status === 'sent');
      const view = await call(pair.a.users.owner, 'GET', id);
      expect(view.body).toMatchObject({ mode: 'split', targets: [A, B, C] });
      expect(view.body.numbers.find((n: { id: string }) => n.id === B)).toMatchObject({ people: 3, waiting: 3, works: true });
      expect(await call(pair.a.users.owner, 'POST', id, { from: B, to: C })).toEqual({ status: 200, body: { moved: 3, review: 0 } });
      expect(calls.filter((c) => c.from === C)).toEqual([]);
      expect((await resume(id)).status).toBe(202);
      await work(id);
      expect(await campaign(id)).toMatchObject({ status: 'sent', number: A });
      expect(accepted).toHaveLength(6);
      expect(sentFrom()).toEqual(Object.fromEntries(before.map((r) => [r.to, r.number === B ? C : A])));
      const after = await rows(id);
      for (const row of done) expect(after.find((r) => r.id === row.id)!.number).toBe(row.number);
      expect(await q("SELECT metadata FROM audit_logs WHERE action='campaigns.number_moved' AND resource_id=$1", [id])).toEqual([{ metadata: { broadcast_id: id, from: B, to: C, moved: 3, needs_review: 0 } }]);
      // Moving a person writes no live event of its own.
      expect(await q("SELECT count(*)::int AS n FROM outbox_events WHERE event_type='broadcast_recipients.UPDATE' AND payload->'new'->>'broadcast_id'=$1 AND payload->'new'->>'status'='pending'", [id])).toEqual([{ n: 0 }]);
    });

    it('a person whose send is unclear, under any way of writing the number, stays with the old number and is never sent to again', async () => {
      const { id } = await paused(8);
      const waiting = (await rows(id)).filter((r) => r.number === B && r.status === 'pending');
      const intent = (row: string, variant: string, status: string) => q(`INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,$3)
        ON CONFLICT (idempotency_key) DO UPDATE SET status=EXCLUDED.status`, [pair.a.accountId, `${pair.a.accountId}:broadcast:${id}:${row}:${variant}`, status]);
      const refused = calls.find((c) => c.from === B)!.to;
      const [one, two, three] = waiting.filter((r) => r.to !== refused);
      // The first way was clearly refused, the second is unclear.
      await intent(one.id, one.to, 'failed');
      await intent(one.id, `0${one.to}`, 'unknown');
      await intent(two.id, `${two.to}:retry1`, 'dispatching');
      await intent(three.id, three.to, 'accepted');
      expect(await moveCampaignNumber(owner(), id, B, A)).toEqual({ moved: 1, review: 3 });
      const after = await rows(id);
      for (const row of [one, two, three]) expect(after.find((r) => r.id === row.id)).toMatchObject({ number: B, status: 'failed', unclear: true });
      await resume(id);
      await work(id);
      const reached = accepted.map((a) => a.to);
      for (const row of [one, two, three]) expect(reached).not.toContain(row.to);
      expect(sentFrom()[refused]).toBe(A);
      expect((await resume(id, 'failed')).status).toBe(202);
      await work(id);
      expect(accepted).toHaveLength(5);
    });

    it('not while a pass runs; a pass that lost its lock stops instead of sending from the old number', async () => {
      const { id } = await create(6);
      let moved: unknown;
      answer = async (_to, from) => {
        if (from === B && !moved) moved = await moveCampaignNumber(owner(), id, B, C).catch((error) => error.message);
        return accept();
      };
      await q("UPDATE broadcast_recipients SET created_at=now() - interval '1 hour' WHERE broadcast_id=$1 AND whatsapp_config_id=$2", [id, B]);
      await work(id);
      expect(moved).toMatch(/sending right now/);
      expect(sentFrom()).toEqual(await byNumber(id));

      const again = await create(6);
      calls.length = accepted.length = 0;
      moved = undefined;
      await q("UPDATE broadcast_recipients SET created_at=now() - interval '1 hour' WHERE broadcast_id=$1 AND whatsapp_config_id=$2", [again.id, B]);
      answer = async (_to, from) => {
        if (from === B && !moved) {
          await q("UPDATE broadcasts SET delivery_locked_at=now() - interval '31 minutes' WHERE id=$1", [again.id]);
          moved = await moveCampaignNumber(owner(), again.id, B, C);
        }
        return accept();
      };
      await work(again.id);
      // The person being sent to is unclear at that moment; the two others are moved, and the running pass does not send to them from B.
      expect(moved).toEqual({ moved: 2, review: 1 });
      expect(calls.filter((c) => c.from === B)).toHaveLength(1);
      await q('UPDATE broadcasts SET delivery_locked_at=NULL WHERE id=$1', [again.id]);
      await resume(again.id);
      await work(again.id);
      expect(accepted.filter((a) => a.from === C)).toHaveLength(2);
      expect(accepted).toHaveLength(6);
    });

    it('a pass planned with one number that lost its lock stops after the move, with and without a daily limit', async () => {
      for (const limited of [false, true]) {
        if (limited) await limit(A, 100);
        const { id } = await create(4, { numbers: undefined });
        calls.length = accepted.length = 0;
        let moved: unknown;
        answer = async () => {
          if (!moved) {
            await q("UPDATE broadcasts SET delivery_locked_at=now() - interval '31 minutes' WHERE id=$1", [id]);
            moved = await moveCampaignNumber(owner(), id, A, C);
          }
          return accept();
        };
        await work(id);
        expect(moved).toEqual({ moved: 3, review: 1 });
        expect(calls.map((c) => c.from)).toEqual([A]);
        await q('UPDATE broadcasts SET delivery_locked_at=NULL WHERE id=$1', [id]);
        await resume(id);
        await work(id);
        expect(calls.map((c) => c.from)).toEqual([A, C, C, C]);
      }
    });

    it('the page hears whether the campaign sends right now, waits, or stopped part-way', async () => {
      const { id } = await create(4);
      const active = async () => (await call(pair.a.users.owner, 'GET', id)).body.active;
      expect(await campaign(id)).toMatchObject({ status: 'sending' });
      expect(await active()).toBe(true);
      // It waits for the next day, or its send window.
      await q("UPDATE jobs SET run_at=now() + interval '1 hour' WHERE payload->>'broadcastId'=$1", [id]);
      expect(await active()).toBe(false);
      await q('UPDATE broadcasts SET delivery_locked_at=now() WHERE id=$1', [id]);
      expect(await active()).toBe(true);
      // An old stall: a job nobody took, or no pass and no job.
      await q("UPDATE broadcasts SET delivery_locked_at=NULL WHERE id=$1", [id]);
      await q("UPDATE jobs SET run_at=now() - interval '1 hour' WHERE payload->>'broadcastId'=$1", [id]);
      expect(await active()).toBe(false);
      await q("UPDATE broadcasts SET delivery_locked_at=now() - interval '2 hours' WHERE id=$1", [id]);
      await q("UPDATE jobs SET status='failed' WHERE payload->>'broadcastId'=$1", [id]);
      expect(await active()).toBe(false);
    });

    it('a campaign with one number can be moved as a whole and goes on, also with the old number disconnected', async () => {
      const { id } = await create(3, { numbers: undefined });
      let first = true;
      answer = () => { if (first) { first = false; return accept(); } return refuse(131048); };
      await work(id);
      answer = accept;
      await q("UPDATE whatsapp_config SET status='disconnected', access_token='' WHERE id=$1", [A]);
      expect((await resume(id)).body).toMatchObject({ code: 'whatsapp_number_disconnected' });
      // Its own number is not usable any more; it still names the WhatsApp account.
      expect(await moveCampaignNumber(owner(), id, A, B)).toEqual({ moved: 2, review: 0 });
      expect((await resume(id)).status).toBe(202);
      await work(id);
      expect(accepted.map((a) => a.from)).toEqual([A, B, B]);
      expect(await campaign(id)).toEqual({ status: 'sent', pause_reason: null, waiting_reason: null, number_mode: 'moved', number: A });
      expect((await rows(id)).map((r) => r.number).sort()).toEqual([B, B, null].sort());
    });

    it('nobody moves people to a number they may not use, in another workspace, or of another account', async () => {
      const { id } = await paused();
      const before = await rows(id);
      const { agent, viewer } = pair.a.users;
      await only(A, B);
      expect((await call(agent, 'GET', id)).body).toMatchObject({ targets: [A, B] });
      expect(await call(agent, 'POST', id, { from: B, to: C })).toMatchObject({ status: 400, body: { code: 'whatsapp_number_unavailable' } });
      for (const to of [elsewhere, foreign, B, randomUUID()]) expect((await call(pair.a.users.owner, 'POST', id, { from: B, to })).status).toBe(400);
      expect((await call(pair.a.users.owner, 'POST', id, { from: C, to: A })).status).toBe(409);
      for (const body of [null, {}, { from: B }, { from: B, to: 'x' }, { from: B, to: A, all: true }]) expect((await call(pair.a.users.owner, 'POST', id, body)).status).toBe(400);
      expect((await call(viewer, 'POST', id, { from: B, to: A })).status).toBe(403);
      expect((await call(pair.b.users.owner, 'GET', id)).status).toBe(404);
      expect((await call(pair.b.users.owner, 'POST', id, { from: B, to: foreign })).status).toBe(404);
      await q('DELETE FROM member_channel_grants WHERE account_id=$1 AND whatsapp_config_id=$2', [pair.a.accountId, B]);
      // Numbers they may not use are shown together, without saying which; their people are not theirs to move.
      const { body: seen } = await call(agent, 'GET', id);
      const own = before.filter((r) => r.number === A), other = before.filter((r) => r.number === B);
      const waits = (list: typeof before) => list.filter((r) => r.status === 'pending').length;
      expect(seen).toMatchObject({ targets: [A], numbers: [{ id: A, people: own.length, waiting: waits(own) }], others: { people: other.length, waiting: waits(other) } });
      expect(JSON.stringify(seen)).not.toContain(B);
      expect(await call(agent, 'POST', id, { from: B, to: A })).toMatchObject({ status: 403, body: { code: 'number_not_allowed' } });
      expect(await rows(id), 'nobody was moved').toEqual(before);
      expect((await call(pair.a.users.owner, 'GET', id)).body.others).toBeUndefined();
      expect((await call(pair.a.users.owner, 'POST', id, { from: B, to: A })).status).toBe(200);
    });

    it('with the switch off: nothing for a campaign with one number, a campaign that has several goes on and can still be moved', async () => {
      const { id } = await paused();
      const one = await create(2, { numbers: undefined });
      vi.stubEnv('CAMPAIGN_MULTI_NUMBER_ENABLED', '');
      expect(await call(pair.a.users.owner, 'GET', one.id)).toMatchObject({ status: 200, body: { mode: null, numbers: [], targets: [] } });
      expect((await call(pair.a.users.owner, 'POST', one.id, { from: A, to: B })).status).toBe(404);
      expect((await call(pair.a.users.owner, 'POST', id, { from: B, to: C })).status).toBe(200);
      await resume(id);
      await work(id);
      expect(new Set(Object.values(sentFrom()))).toEqual(new Set([A, C]));
      expect(await campaign(id)).toMatchObject({ status: 'sent' });
    });
  });

  it('a problem on a number stops the campaign only while somebody waits on it', async () => {
    const { id } = await create(4);
    const waits = async (number: string) => (await q('SELECT 1')).length && (await worker((tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM broadcasts WHERE id=${id}::uuid AND ${waitsOnSql([number])}`)).length === 1;
    expect([await waits(A), await waits(B), await waits(C)]).toEqual([true, true, false]);
    await q('UPDATE broadcasts SET status=$2 WHERE id=$1', [id, 'sending']);
    const token = (configId: string) => worker((tx) => markNumberTokenInvalid(tx, { accountId: pair.a.accountId, configId, now: new Date() }));
    await token(C);
    expect((await campaign(id)).status).toBe('sending');
    // A late refusal of a number nobody waits on any more.
    const late = (whatsappConfigId: string) => worker((tx) => haltCampaigns(tx, pair.a.accountId, { broadcastId: id, reason: 'spam_limit', whatsappConfigId, late: true }));
    await late(C);
    expect((await campaign(id)).status).toBe('sending');
    await late(B);
    expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'spam_limit' });
    await q('UPDATE broadcasts SET status=$2, pause_reason=NULL WHERE id=$1', [id, 'sending']);
    await token(B);
    expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'token_invalid' });
    // Another campaign that only has its people on A is not touched by B's limit, one that waits on B is.
    const [onA, onB] = [await create(2, { numbers: undefined }), await create(2, { numbers: undefined, whatsappConfigId: B })];
    await worker((tx) => haltCampaigns(tx, pair.a.accountId, { broadcastId: id, reason: 'spam_limit', whatsappConfigId: B }));
    expect([(await campaign(onA.id)).status, (await campaign(onB.id)).status]).toEqual(['sending', 'paused']);
  });

  it('one disconnected number holds the whole campaign and nobody moves to another by itself; disconnecting names it', async () => {
    const { id } = await create(4);
    await withTenant(owner(), (tx) => disconnectNumber(tx, pair.a.accountId, B, pair.a.users.owner.userId)).catch(() => null);
    expect(await q("SELECT count(*)::int AS n FROM audit_logs WHERE action='broadcast.held' AND resource_id=$1", [id])).toEqual([{ n: 1 }]);
    await work(id);
    expect(calls).toEqual([]);
    expect((await resume(id)).body).toMatchObject({ code: 'whatsapp_number_disconnected' });
    expect((await rows(id)).map((r) => r.number).sort()).toEqual([A, A, B, B].sort());
  });

  it('the maximum price: what one number is refused is not made good by another that Meta accepts', async () => {
    vi.stubEnv('CAMPAIGN_PRICE_REFUSALS_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', 'true');
    await q("UPDATE whatsapp_config SET marketing_api_enabled=true, marketing_api_status='ONBOARDED' WHERE id=ANY($1)", [[A, B]]);
    await q("UPDATE message_templates SET category='Marketing' WHERE id=$1", [template]);
    try {
      answer = (_to, from) => (from === A ? refuse(131061) : accept());
      const { id } = await create(6);
      // A, B, A, B, ...: the second refusal of A in a row pauses, although B was accepted in between.
      await q(`UPDATE broadcast_recipients r SET created_at=now() - interval '1 hour' + o.n * interval '1 second' FROM (
        SELECT id, 2 * row_number() OVER (PARTITION BY whatsapp_config_id ORDER BY id) + (whatsapp_config_id=$2)::int AS n FROM broadcast_recipients WHERE broadcast_id=$1) o WHERE o.id=r.id`, [id, B]);
      await work(id);
      expect(calls.map((c) => c.from)).toEqual([A, B, A]);
      expect(await campaign(id)).toMatchObject({ status: 'paused', pause_reason: 'max_price' });
      // The same in the next pass, which reads it from the database. The clock stood still in this one: B was accepted after A's refusal.
      await q("UPDATE broadcast_recipients SET sent_at=now() WHERE broadcast_id=$1 AND status='sent'", [id]);
      const before = async (number: string) => worker((tx) => priceRefusedBefore(tx, pair.a.accountId, { broadcastId: id, recipientId: waiting.find((r) => r.number === number)!.id, late: false }));
      const waiting = (await rows(id)).filter((r) => r.status === 'pending');
      expect([await before(A), await before(B)]).toEqual([true, false]);
    } finally {
      await q('UPDATE whatsapp_config SET marketing_api_enabled=false, marketing_api_status=NULL WHERE account_id=$1', [pair.a.accountId]);
      await q("UPDATE message_templates SET category='Utility' WHERE id=$1", [template]);
    }
  });

  it('a campaign that waits for its template starts only when all its numbers are connected', async () => {
    vi.stubEnv('TEMPLATE_APPROVAL_AUTOSEND_ENABLED', 'true');
    await q("UPDATE message_templates SET status='PENDING' WHERE id=$1", [template]);
    try {
      const { id } = await create(2, { whenApproved: true });
      await q("UPDATE message_templates SET status='APPROVED' WHERE id=$1", [template]);
      const release = () => worker((tx) => releaseAwaitingCampaigns(tx, pair.a.accountId, template));
      await q("UPDATE whatsapp_config SET status='disconnected' WHERE id=$1", [B]);
      expect((await release()).holdReason).toBe('number');
      await q("UPDATE whatsapp_config SET status='connected' WHERE id=$1", [B]);
      await release();
      await work(id);
      expect(accepted.map((a) => a.from).sort()).toEqual([A, B].sort());
    } finally { await q("UPDATE message_templates SET status='APPROVED' WHERE id=$1", [template]); }
  });

  it('a campaign with products goes only from numbers that have them', async () => {
    vi.stubEnv('PRODUCT_TEMPLATES_ENABLED', 'true');
    const { accountId } = pair.a;
    const [{ id: catalog }] = await q('INSERT INTO whatsapp_catalogs(account_id,whatsapp_config_id,catalog_id) VALUES($1,$2,$3) RETURNING id', [accountId, A, `7${Date.now()}`]);
    await q("INSERT INTO products(account_id,catalog_row_id,retailer_id,name,is_hidden,price_minor,currency) VALUES($1,$2,'TEE','Tee',false,100,'INR')", [accountId, catalog]);
    await q("UPDATE message_templates SET template_kind='product' WHERE id=$1", [template]);
    try {
      const sendExtras = { products: { sections: [{ productRetailerIds: ['TEE'] }] } };
      await expect(create(2, { sendExtras })).rejects.toThrow(/same catalogue/);
      // Own numbers: a person of a number without them gets it from the main one.
      const { id } = await create(2, { sendExtras, numbers: { mode: 'own' } }, { 0: [B] });
      expect((await rows(id)).map((r) => r.number)).toEqual([A, A]);
      await pauseBroadcast(owner(), id);
      expect((await call(pair.a.users.owner, 'POST', id, { from: A, to: B })).body.code).toBe('products_unavailable');
      expect((await rows(id)).map((r) => r.number)).toEqual([A, A]);
    } finally {
      await q('DELETE FROM whatsapp_catalogs WHERE id=$1', [catalog]);
      await q("UPDATE message_templates SET template_kind='standard' WHERE id=$1", [template]);
    }
  });

  it('a reply counts for the campaign only in the chat of the number the person got it from, in the page and in the reports', async () => {
    const { id } = await create(4);
    await work(id);
    const [a, , ] = (await rows(id)).filter((r) => r.number === A), [b, b2] = (await rows(id)).filter((r) => r.number === B);
    const status = async (row: { id: string }) => (await rows(id)).find((r) => r.id === row.id)!.status;
    await says(b.contact, B);
    await says(a.contact, A);
    // The campaign's own number, but not the one this person was written to from.
    await says(b2.contact, A);
    expect([await status(b), await status(a), await status(b2)]).toEqual(['replied', 'replied', 'sent']);
    expect((await withTenant(owner(), (tx) => campaignFunnel(tx, pair.a.accountId, { broadcastId: id }))).totals).toMatchObject({ sent: 4, replied: 2 });
    const { audience } = await people(0);
    expect(audience.type).toBe('tags');
  });

  it('the combined report shows a limited member only campaigns whose numbers they all may see', async () => {
    const { id } = await create(4), one = await create(2, { numbers: undefined });
    const seen = async () => {
      const report = await withTenant(pair.a.users.agent.context, (tx) => combinedReport(tx, pair.a.accountId, { ids: [id, one.id] }));
      return JSON.stringify(report);
    };
    await only(A);
    expect(await seen()).toContain(one.id);
    expect(await seen()).not.toContain(id);
    await only(B);
    expect(await seen()).toContain(id);
  });

  it('the figures of a campaign: a limited member sees one only when all its numbers are theirs, alone, compared and by name', async () => {
    const split = await create(4), one = await create(2, { numbers: undefined }), moved = await create(2, { numbers: undefined }), part = await create(4, { numbers: undefined });
    await moveCampaignNumber(owner(), moved.id, A, B);
    // Two got it from A before the rest was moved.
    await q("UPDATE broadcast_recipients SET status='sent', sent_at=now() WHERE id IN (SELECT id FROM broadcast_recipients WHERE broadcast_id=$1 LIMIT 2)", [part.id]);
    await moveCampaignNumber(owner(), part.id, A, B);
    const all = [split.id, one.id, moved.id, part.id];
    const range = { from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 3_600_000) } as AnalyticsRange;
    const seen = async (user: FixtureUser) => {
      const ids = (scope: Parameters<typeof campaignFunnel>[2]) => withTenant(user.context, async (tx) => (await campaignFunnel(tx, pair.a.accountId, scope)).broadcasts.map((b) => b.id).filter((id) => all.includes(id)).sort());
      const alone = (await Promise.all(all.map((broadcastId) => ids({ broadcastId })))).flat().sort();
      expect([await ids({ ids: all }), await ids({ range })]).toEqual([alone, alone]);
      return alone;
    };
    const { agent, owner: boss } = pair.a.users;
    expect(await seen(boss)).toEqual([...all].sort());
    expect(await seen(agent)).toEqual([...all].sort());
    await only(A);
    expect(await seen(agent)).toEqual([one.id]);
    await q('DELETE FROM member_channel_grants WHERE account_id=$1', [pair.a.accountId]);
    await only(B);
    expect(await seen(agent)).toEqual([moved.id]);
    await only(A);
    expect(await seen(agent)).toEqual([...all].sort());
  });

  it('50,000 people on two numbers: planning, moving and the waiting check are quick, with the rights of the worker and no scan of the table', async () => {
    const { id, targets } = await create(2);
    const other = await create(2);
    const quickly = (sql: string) => q(`SET session_replication_role = replica; ${sql}; RESET session_replication_role;`);
    await quickly(`INSERT INTO broadcast_recipients(account_id,broadcast_id,status,whatsapp_config_id) SELECT '${pair.a.accountId}','${id}','pending','${B}' FROM generate_series(1,49998);
      INSERT INTO broadcast_recipients(account_id,broadcast_id,status,sent_at,whatsapp_config_id) SELECT '${pair.a.accountId}','${other.id}','sent',now() - interval '30 days','${A}' FROM generate_series(1,50000)`);
    await q('ANALYZE broadcast_recipients');
    await pauseBroadcast(owner(), id);
    const began = performance.now();
    expect((await moveCampaignNumber(owner(), id, B, C)).moved).toBe(49_999);
    expect(performance.now() - began).toBeLessThan(20_000);
    const reading = performance.now();
    expect((await readCampaignNumbers(owner(), id))!.numbers).toHaveLength(2);
    expect(performance.now() - reading).toBeLessThan(3_000);
    const plans = await worker(async (tx) => {
      const [who] = await tx.$queryRaw<{ bypass: boolean }[]>`SELECT rolbypassrls OR rolsuper AS bypass FROM pg_roles WHERE rolname=current_user`;
      expect(who.bypass, 'not the owner').toBe(false);
      const out: string[] = [];
      for (const sql of [
        Prisma.sql`SELECT id FROM broadcasts WHERE account_id=${pair.a.accountId}::uuid AND ${waitsOnSql([B])} AND status='sending'`,
        Prisma.sql`SELECT COALESCE(r.whatsapp_config_id,b.whatsapp_config_id), count(*) FROM broadcast_recipients r JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
          WHERE r.account_id=${pair.a.accountId}::uuid AND r.broadcast_id=${id}::uuid AND r.status = ANY(${['pending']}::text[]) AND r.outcome_uncertain_at IS NULL GROUP BY 1`,
      ]) out.push(JSON.stringify(await tx.$queryRaw(Prisma.sql`EXPLAIN (FORMAT JSON) ${sql}`)));
      return out;
    });
    for (const plan of plans) expect(plan).not.toMatch(/"Node Type":"Seq Scan"[^}]*"Relation Name":"broadcast_recipients"/);
    // Moving the last two of a campaign with one number does not touch the others.
    const single = await create(2, { numbers: undefined });
    await quickly(`INSERT INTO broadcast_recipients(account_id,broadcast_id,status,sent_at) SELECT '${pair.a.accountId}','${single.id}','sent',now() - interval '30 days' FROM generate_series(1,49998)`);
    await pauseBroadcast(owner(), single.id);
    const first = performance.now();
    expect((await moveCampaignNumber(owner(), single.id, A, C)).moved).toBe(2);
    expect(performance.now() - first).toBeLessThan(3_000);
    await quickly(`DELETE FROM broadcast_recipients WHERE broadcast_id IN ('${id}','${other.id}','${single.id}') AND contact_id IS NULL`);
    await resume(id);
    await work(id);
    expect(accepted.map((a) => a.to).sort()).toEqual([...targets].sort());
  });
});
