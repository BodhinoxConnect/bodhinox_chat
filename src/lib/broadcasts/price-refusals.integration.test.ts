// Backlog 95 on PostgreSQL, through the real roles, row-level security, worker job and Resume route: what Meta's answers about a
// maximum price do to a campaign, at once and later as a status. Only the call to Meta is replaced.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { Prisma } from '@prisma/client';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import { encrypt } from '@/lib/whatsapp/encryption';
import { applyProviderStatus } from '@/lib/whatsapp/ingest';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { createCampaign } from './create-campaign';
import { priceRefusedBefore } from './price-refusals';

const seed = String(Date.now()).slice(-6);
let phones = 0;

describe.skipIf(!fixtureDatabaseUrls())("Meta's answers about a maximum price on PostgreSQL (backlog 95)", { timeout: 180_000 }, () => {
  let pair: TenantPair;
  let number = '', template = '', utility = '';
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;

  /** Every request Meta received, in order: who, and on which route. */
  const calls: { to: string; route: string; template: string }[] = [];
  type Call = (typeof calls)[number];
  let answer: (call: Call) => Response | Promise<Response>;
  const accept = () => Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });
  const refuse = (code: number, status = 400) => Response.json({ error: { message: `(#${code}) no`, code } }, { status });

  /** People in sending order; 'user' has no phone number, only WhatsApp's own ID. */
  const create = async (kinds: ('phone' | 'user')[], templateId = template, over: Record<string, unknown> = {}) => {
    const { accountId, users: { owner } } = pair.a;
    const [{ id: tag }] = await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text', [accountId, owner.userId, randomUUID()]);
    const targets: string[] = [], contacts: string[] = [];
    for (const kind of kinds) {
      const n = String(phones++).padStart(3, '0');
      const [phone, user] = kind === 'phone' ? [`+919${seed}${n}`, null] : [null, `IN.${seed}${n}000000`];
      const [{ id }] = await q('INSERT INTO contacts(account_id,user_id,name,phone,wa_user_id) VALUES($1,$2,$3,$4,$5) RETURNING id::text', [accountId, owner.userId, `P${n}`, phone ?? '', user]);
      await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [accountId, id, tag]);
      targets.push(phone?.slice(1) ?? user!);
      contacts.push(id);
    }
    const { id } = await createCampaign(owner.context, { name: `Price ${randomUUID()}`, templateId, audience: { type: 'tags', tagIds: [tag] }, variables: {}, whatsappConfigId: number, ...over } as Parameters<typeof createCampaign>[1]);
    // The order of the pass, as given.
    for (const [i, contact] of contacts.entries())
      await q("UPDATE broadcast_recipients SET created_at=now() - interval '1 hour' + $3 * interval '1 second' WHERE broadcast_id=$1 AND contact_id=$2", [id, contact, i]);
    return { id: id as string, targets, contacts };
  };
  const pass = (broadcastId: string, payload: Record<string, unknown> = {}) => handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: pair.a.accountId,
    payload: { broadcastId, ...payload }, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
  const campaign = async (id: string) => { const [r] = await q('SELECT status, pause_reason FROM broadcasts WHERE id=$1', [id]); return [r.status, r.pause_reason]; };
  const people = (id: string) => q('SELECT id::text, status, error_code, error_message, outcome_uncertain_at, whatsapp_message_id FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY created_at', [id]);
  const states = async (id: string) => (await people(id)).map((r) => (r.error_code === null ? r.status : `${r.status} ${r.error_code}`));
  /** The Resume and Retry failed buttons: the real route with a real session. */
  const press = async (id: string, scope: 'pending' | 'failed') => {
    const { POST } = await import('@/app/api/whatsapp/broadcast/[id]/resume/route');
    const response = await callRoute(POST, await signedRequest(pair.a.users.owner, 'POST', `/api/whatsapp/broadcast/${id}/resume`, { scope }), { id });
    const body = await response.json();
    return { status: response.status, resuming: body.resuming };
  };
  /** Press the button, then run the pass it queued. */
  const pressAndRun = async (id: string, scope: 'pending' | 'failed') => {
    const pressed = await press(id, scope);
    const [job] = await q("SELECT payload FROM jobs WHERE type='broadcast.dispatch' AND payload->>'broadcastId'=$1 AND payload->>'scope'=$2 ORDER BY created_at DESC, updated_at DESC LIMIT 1", [id, scope]);
    await pass(id, job.payload);
    return pressed;
  };
  const alerts = (id: string) => q("SELECT DISTINCT title, body FROM notifications WHERE account_id=$1 AND link=$2 AND title LIKE 'Campaign paused%'", [pair.a.accountId, `/broadcasts/${id}`]);
  const route = (on: boolean) => q(`UPDATE whatsapp_config SET marketing_api_enabled=$2, marketing_api_status=$3, marketing_api_refused_at=NULL WHERE id=$1`, [number, on, on ? 'ONBOARDED' : null]);
  const later = async (messageId: string, status: string, code?: number, account = pair.a.accountId) => applyProviderStatus(account,
    { id: messageId, status, timestamp: String(Math.floor(Date.now() / 1000)), ...(code ? { errors: [{ code, title: 'no' }] } : {}) } as Parameters<typeof applyProviderStatus>[1]);
  /** Nobody was accepted by Meta twice. */
  const accepted: string[] = [];

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'maxprice' });
    await q('DELETE FROM whatsapp_config WHERE account_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
    const add = async (t: TenantPair['a']) => (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,$5,'connected',true) RETURNING id::text`, [t.accountId, t.users.owner.userId, `price-${t.accountId}`, `waba-${t.accountId}`, encrypt('test-only-token')]))[0].id as string;
    number = await add(pair.a);
    await add(pair.b);
    const tpl = async (name: string, category: string) => (await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,waba_id)
      VALUES($1,$2,$3,'en',$4,'APPROVED','Our sale is on',$5) RETURNING id::text`, [pair.a.accountId, pair.a.users.owner.userId, name, category, `waba-${pair.a.accountId}`]))[0].id as string;
    template = await tpl('price_promo', 'Marketing');
    await tpl('price_other', 'Marketing');
    utility = await tpl('price_update', 'Utility');
  });
  beforeEach(async () => {
    vi.stubEnv('CAMPAIGN_PRICE_REFUSALS_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_MARKETING_API_ENABLED', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    calls.length = 0;
    accepted.length = 0;
    answer = accept;
    await route(true);
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
      const path = String(url).split('/').pop()!;
      if (path !== 'messages' && path !== 'marketing_messages') throw new Error('unexpected request');
      const body = JSON.parse(String(init?.body));
      const call = { to: String(body.to ?? body.recipient), route: path, template: body.template.name };
      calls.push(call);
      const response = await answer(call);
      if (response.ok) accepted.push(call.to);
      return response;
    }));
  });
  afterEach(() => {
    expect(new Set(accepted).size, 'nobody is accepted twice').toBe(accepted.length);
    vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('off the marketing route: pauses at the first answer, says what to do, and Resume sends everyone once', async () => {
    await route(false);
    answer = () => refuse(131061);
    const { id, targets } = await create(['phone', 'phone', 'phone']);
    const bystander = await create(['phone']);
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [bystander.id]);
    await pass(id);
    expect(calls).toHaveLength(1);
    expect(await campaign(id)).toEqual(['paused', 'max_price']);
    expect(await campaign(bystander.id)).toEqual(['sending', null]);
    expect(await states(id)).toEqual(['pending', 'pending', 'pending']);
    const [alert, ...more] = await alerts(id);
    expect(more).toEqual([]);
    expect(alert.title).toBe('Campaign paused: maximum price at Meta');
    expect(alert.body).toMatch(/131061.*remove the maximum price/);
    // Still the same: one more request, paused again, nobody lost.
    await pressAndRun(id, 'pending');
    expect(calls).toHaveLength(2);
    expect(await states(id)).toEqual(['pending', 'pending', 'pending']);
    // The price was removed at Meta.
    answer = accept;
    expect(await pressAndRun(id, 'pending')).toMatchObject({ status: 202, resuming: 3 });
    await pass(id);
    expect(accepted).toEqual(targets);
    expect(await campaign(id)).toEqual(['sent', null]);
  });

  it('on the route, a person without a phone number fails and does not stop the campaign, also as the first one; Retry failed reaches them once the price is gone', async () => {
    // Real Meta: only the normal route refuses.
    answer = (call) => (call.route === 'messages' ? refuse(131061) : accept());
    const { id, targets } = await create(['user', 'phone', 'user', 'phone']);
    await pass(id);
    expect(calls.map((c) => c.route)).toEqual(['messages', 'marketing_messages', 'messages', 'marketing_messages']);
    expect(await states(id)).toEqual(['failed -131062', 'sent', 'failed -131062', 'sent']);
    expect((await people(id))[0].error_message).toMatch(/has not shared a phone number/);
    expect(await campaign(id)).toEqual(['sent', null]);
    expect(await alerts(id)).toEqual([]);
    // The maximum price was removed at Meta.
    answer = accept;
    expect((await pressAndRun(id, 'failed')).resuming).toBe(2);
    expect(await states(id)).toEqual(['sent', 'sent', 'sent', 'sent']);
    expect(accepted).toEqual([targets[1], targets[3], targets[0], targets[2]]);
  });

  it('off the route, a person without a phone number as the first one pauses the campaign instead of being lost', async () => {
    await route(false);
    answer = () => refuse(131061);
    const { id } = await create(['user', 'phone']);
    await pass(id);
    expect(await campaign(id)).toEqual(['paused', 'max_price']);
    expect(await states(id)).toEqual(['pending', 'pending']);
    // The number joins the route: now it is about that person only.
    await route(true);
    answer = (call) => (call.route === 'messages' ? refuse(131061) : accept());
    await pressAndRun(id, 'pending');
    expect(await states(id)).toEqual(['failed -131062', 'sent']);
  });

  it("a utility template never takes the route, so the answer pauses although the number is on it", async () => {
    answer = () => refuse(131061);
    const { id } = await create(['phone', 'phone'], utility);
    await pass(id);
    expect(calls.map((c) => c.route)).toEqual(['messages']);
    expect(await campaign(id)).toEqual(['paused', 'max_price']);
  });

  it('Meta refuses the template or the endpoint on the route: the fallback answer pauses, not one failed person after the other', async () => {
    for (const first of [() => refuse(134101), () => refuse(10, 403)]) {
      await route(true);
      calls.length = 0;
      answer = (call) => (call.route === 'messages' ? refuse(131061) : first());
      const { id } = await create(['phone', 'phone', 'phone']);
      await pass(id);
      expect(calls.map((c) => c.route)).toEqual(['marketing_messages', 'messages']);
      expect(await campaign(id)).toEqual(['paused', 'max_price']);
      expect(await states(id)).toEqual(['pending', 'pending', 'pending']);
    }
  });

  it('Meta itself sends the route to normal delivery: one phone number fails, the second in a row pauses, nobody is lost', async () => {
    answer = () => refuse(131061);
    const { id, targets } = await create(['phone', 'phone', 'phone', 'phone']);
    await pass(id);
    expect(calls).toHaveLength(2);
    expect(await campaign(id)).toEqual(['paused', 'max_price']);
    expect(await states(id)).toEqual(['failed -131061', 'pending', 'pending', 'pending']);
    answer = accept;
    await pressAndRun(id, 'pending');
    expect(await campaign(id)).toEqual(['sent', null]);
    expect(await pressAndRun(id, 'failed')).toMatchObject({ status: 202, resuming: 1 });
    expect(await states(id)).toEqual(['sent', 'sent', 'sent', 'sent']);
    expect([...accepted].sort()).toEqual([...targets].sort());
  });

  it('single phone numbers refused on the route never stop the campaign', async () => {
    const refusedOnes = new Set<string>();
    answer = (call) => (refusedOnes.has(call.to) ? refuse(131061) : accept());
    const { id, targets } = await create(['phone', 'phone', 'phone', 'phone']);
    refusedOnes.add(targets[0]).add(targets[2]);
    await pass(id);
    expect(await states(id)).toEqual(['failed -131061', 'sent', 'failed -131061', 'sent']);
    expect(await campaign(id)).toEqual(['sent', null]);
  });

  it('people without a phone number before the first phone number are not lost when Meta then refuses the template on the route', async () => {
    answer = (call) => (call.route === 'messages' ? refuse(131061) : refuse(134101));
    const { id, targets } = await create(['user', 'user', 'phone', 'user']);
    await pass(id);
    expect(await states(id)).toEqual(['failed -131062', 'failed -131062', 'pending', 'pending']);
    expect(await campaign(id)).toEqual(['paused', 'max_price']);
    answer = accept;
    await pressAndRun(id, 'pending');
    await pressAndRun(id, 'failed');
    expect([...accepted].sort()).toEqual([...targets].sort());
  });

  // Measured without the index search: seconds per refused person on a large table, only with the worker's rights, never as the owner.
  it('the question "refused before?" searches the index on send intents under row-level security', async () => {
    answer = () => refuse(131061);
    const { id } = await create(['phone', 'phone', 'phone']);
    await pass(id);
    // Like a real workspace: many finished sends of its own. On a tiny table any index is as good as another.
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) SELECT $1::uuid, $1::text||':broadcast:other:'||n, 'accepted' FROM generate_series(1,5000) n", [pair.a.accountId]);
    await q('ANALYZE outbound_intents', []);
    const [first, second] = await people(id);
    let plan = '';
    const before = await withTenant({ accountId: pair.a.accountId, role: 'owner' }, async (tx) => {
      const [who] = await tx.$queryRaw<{ bypass: boolean }[]>`SELECT rolbypassrls OR rolsuper AS bypass FROM pg_roles WHERE rolname=current_user`;
      expect(who.bypass, 'not the owner').toBe(false);
      await tx.$executeRaw`SET LOCAL enable_seqscan=off`;
      const explaining = { $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        plan = JSON.stringify(await tx.$queryRaw(Prisma.sql([`EXPLAIN (FORMAT JSON) ${strings[0]}`, ...strings.slice(1)], ...values)));
        return tx.$queryRaw(strings, ...values);
      } } as unknown as TenantTransaction;
      return priceRefusedBefore(explaining, pair.a.accountId, { broadcastId: id, recipientId: second.id, late: false });
    }, getWorkerPrisma());
    expect(first.error_code).toBe(-131061);
    expect(before).toBe(true);
    expect(plan).toMatch(/"Index Cond":"[^"]*idempotency_key ~>=~ o[_0-9]*\.lo[^"]*idempotency_key ~<~ o[_0-9]*\.hi/);
  });

  it('two in a row also counts across passes, for an API campaign that adds one person per request; Resume starts anew', async () => {
    let bad = true;
    answer = () => (bad ? refuse(131061) : accept());
    const { id } = await create(['phone', 'phone', 'phone', 'phone', 'phone', 'phone', 'phone']);
    const ids = (await people(id)).map((r) => r.id);
    await q("UPDATE broadcasts SET kind='api' WHERE id=$1", [id]);
    await q("UPDATE broadcast_recipients SET status='held' WHERE broadcast_id=$1", [id]);
    const next = async (i: number) => { await q("UPDATE broadcast_recipients SET status='pending' WHERE id=$1", [ids[i]]); await pass(id); };
    await next(0);
    // Someone is reached in between: the count starts again. The next pass comes at least a second later in real life.
    bad = false;
    await new Promise((done) => setTimeout(done, 1100));
    await next(1);
    bad = true;
    await new Promise((done) => setTimeout(done, 1100));
    await next(2);
    expect((await campaign(id))[0]).not.toBe('paused');
    await next(3);
    expect(await campaign(id)).toEqual(['paused', 'max_price']);
    expect((await states(id)).slice(0, 4)).toEqual(['failed -131061', 'sent', 'failed -131061', 'pending']);
    // One person at a time cannot block it: after Resume the first refusal is again about that person.
    await pressAndRun(id, 'pending');
    expect((await states(id))[3]).toBe('failed -131061');
    expect((await campaign(id))[0]).not.toBe('paused');
    await next(4);
    expect(await campaign(id)).toEqual(['paused', 'max_price']);
  });

  it('no phone number, country, price or quality: this person only, a clear reason, the last two not tried again', async () => {
    // The other way a failed person is stored.
    vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', 'true');
    const { id, targets } = await create(['user', 'phone', 'phone', 'phone']);
    const by = new Map([[targets[0], 131062], [targets[1], 131065], [targets[2], 131066]]);
    answer = (call) => (by.has(call.to) ? refuse(by.get(call.to)!) : accept());
    await pass(id);
    expect(await states(id)).toEqual(['failed -131062', 'failed -131065', 'failed -131066', 'sent']);
    const texts = (await people(id)).map((r) => r.error_message);
    expect(texts[1]).toMatch(/country/);
    expect(texts[2]).toMatch(/price or the quality/);
    expect(await campaign(id)).toEqual(['sent', null]);
    calls.length = 0;
    expect((await press(id, 'failed')).resuming).toBe(1);
    await pass(id, { scope: 'failed', retryId: randomUUID() });
    expect(calls.map((c) => c.to)).toEqual([targets[0]]);
  });

  it('an unclear send goes to Needs review whatever code it carries, and is never sent again', async () => {
    await route(false);
    const { id, targets } = await create(['phone', 'phone', 'phone']);
    answer = (call) => (call.to === targets[0] ? refuse(131061, 500) : call.to === targets[1] ? Promise.reject(new DOMException('timed out', 'TimeoutError')) : accept());
    await pass(id);
    const rows = await people(id);
    expect(rows.map((r) => [r.status, r.error_code, r.outcome_uncertain_at !== null])).toEqual([['failed', null, true], ['failed', null, true], ['sent', null, false]]);
    expect(await campaign(id)).toEqual(['sent', null]);
    // The same after a pause for the price, Resume and Retry failed.
    calls.length = 0;
    answer = () => refuse(131061);
    const second = await create(['phone', 'phone']);
    answer = (call) => (call.to === second.targets[0] ? refuse(131061, 500) : refuse(131061));
    await pass(second.id);
    expect(await campaign(second.id)).toEqual(['paused', 'max_price']);
    answer = accept;
    await pressAndRun(second.id, 'pending');
    await pass(second.id, { scope: 'failed', retryId: randomUUID() });
    expect(calls.filter((c) => c.to === second.targets[0])).toHaveLength(1);
    expect(accepted).toEqual([targets[2], second.targets[1]]);
  });

  it('switch off: every answer fails one person with Meta\'s own code, nothing pauses, and Retry failed takes them all', async () => {
    vi.stubEnv('CAMPAIGN_PRICE_REFUSALS_ENABLED', '');
    await route(false);
    const { id, targets } = await create(['phone', 'user', 'phone', 'phone']);
    const by = new Map([[targets[0], 131061], [targets[1], 131062], [targets[2], 131065], [targets[3], 131066]]);
    answer = (call) => refuse(by.get(call.to)!);
    await pass(id);
    expect(await states(id)).toEqual(['failed 131061', 'failed 131062', 'failed 131065', 'failed 131066']);
    expect((await people(id))[0].error_message).toBe('(#131061) no');
    expect(await campaign(id)).toEqual(['failed', null]);
    expect((await press(id, 'failed')).resuming).toBe(4);
    // Later statuses too.
    answer = accept;
    const late = await create(['phone', 'phone']);
    await pass(late.id);
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [late.id]);
    const [first, second] = await people(late.id);
    await later(first.whatsapp_message_id, 'failed', 131061);
    await later(second.whatsapp_message_id, 'failed', 131066);
    expect(await states(late.id)).toEqual(['failed 131061', 'failed 131066']);
    expect((await people(late.id))[0].error_message).toBe('[131061] no');
    expect(await campaign(late.id)).toEqual(['sending', null]);
  });

  describe('the answer comes later as a status', () => {
    /** A campaign Meta accepted for these people, still sending to a last pending person. */
    const underWay = async (kinds: ('phone' | 'user')[], templateId = template) => {
      const made = await create([...kinds, 'phone'], templateId);
      const last = made.targets.at(-1);
      answer = (call) => (call.to === last ? refuse(131056) : accept());
      await pass(made.id);
      answer = accept;
      expect(await campaign(made.id)).toEqual(['sending', null]);
      return { ...made, rows: await people(made.id) };
    };

    it('off the route: the first one pauses the campaign once; Resume and Retry failed reach everyone', async () => {
      await route(false);
      const { id, rows, targets } = await underWay(['phone', 'phone']);
      await later(rows[0].whatsapp_message_id, 'failed', 131061);
      expect(await campaign(id)).toEqual(['paused', 'max_price']);
      expect(await states(id)).toEqual(['failed -131061', 'sent', 'pending']);
      expect(await alerts(id)).toHaveLength(1);
      // Fixed at Meta: the pending person, then the refused one, whose message Meta said it did not deliver.
      await pressAndRun(id, 'pending');
      expect(accepted).toEqual(targets);
      // Meta repeats the old status: the resumed campaign does not pause again.
      await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [id]);
      await later(rows[0].whatsapp_message_id, 'failed', 131061);
      expect(await campaign(id)).toEqual(['sending', null]);
      accepted.length = 0;
      await pass(id, { scope: 'failed', retryId: randomUUID() });
      expect(accepted).toEqual([targets[0]]);
      expect(await states(id)).toEqual(['sent', 'sent', 'sent']);
    });

    it('sent before the last Resume: the person fails, the campaign is not paused again; sent after it, it is', async () => {
      await route(false);
      const { id, rows } = await underWay(['phone', 'phone', 'phone']);
      await later(rows[0].whatsapp_message_id, 'failed', 131061);
      expect(await campaign(id)).toEqual(['paused', 'max_price']);
      await press(id, 'pending');
      await later(rows[1].whatsapp_message_id, 'failed', 131061);
      expect(await campaign(id)).toEqual(['sending', null]);
      expect(await states(id)).toEqual(['failed -131061', 'failed -131061', 'sent', 'pending']);
      await q("UPDATE broadcast_recipients SET sent_at=now() + interval '1 second' WHERE id=$1", [rows[2].id]);
      await later(rows[2].whatsapp_message_id, 'failed', 131061);
      expect(await campaign(id)).toEqual(['paused', 'max_price']);
    });

    it('on the route: a person without a phone number fails, the campaign goes on', async () => {
      const { id, rows } = await underWay(['user', 'phone']);
      await later(rows[0].whatsapp_message_id, 'failed', 131061);
      expect(await campaign(id)).toEqual(['sending', null]);
      expect(await states(id)).toEqual(['failed -131062', 'sent', 'pending']);
    });

    it('on the route: a second phone number refused with nobody reached in between pauses, one after a delivery does not', async () => {
      const { id, rows } = await underWay(['phone', 'phone', 'phone', 'phone']);
      await later(rows[0].whatsapp_message_id, 'failed', 131061);
      expect(await campaign(id)).toEqual(['sending', null]);
      await later(rows[1].whatsapp_message_id, 'delivered');
      await later(rows[2].whatsapp_message_id, 'failed', 131061);
      expect(await campaign(id)).toEqual(['sending', null]);
      await later(rows[3].whatsapp_message_id, 'failed', 131061);
      expect(await campaign(id)).toEqual(['paused', 'max_price']);
      expect(await states(id)).toEqual(['failed -131061', 'delivered', 'failed -131061', 'failed -131061', 'pending']);
    });

    it('country, price or quality: this person only, and a campaign that has finished stays finished', async () => {
      const { id, rows } = await underWay(['phone', 'phone']);
      await later(rows[0].whatsapp_message_id, 'failed', 131065);
      await later(rows[1].whatsapp_message_id, 'failed', 131066);
      expect(await states(id)).toEqual(['failed -131065', 'failed -131066', 'pending']);
      expect(await campaign(id)).toEqual(['sending', null]);

      await route(false);
      const done = await create(['phone', 'phone']);
      await pass(done.id);
      await later((await people(done.id))[0].whatsapp_message_id, 'failed', 131061);
      expect(await campaign(done.id)).toEqual(['sent', null]);
      expect((await press(done.id, 'failed')).resuming).toBe(1);
    });

    it("another workspace's status changes nothing here", async () => {
      await route(false);
      const { id, rows } = await underWay(['phone']);
      await expect(later(rows[0].whatsapp_message_id, 'failed', 131061, pair.b.accountId)).rejects.toThrow();
      expect(await states(id)).toEqual(['sent', 'pending']);
      expect(await campaign(id)).toEqual(['sending', null]);
      expect((await q('SELECT count(*)::int AS n FROM notifications WHERE account_id=$1 AND title LIKE $2', [pair.b.accountId, 'Campaign paused%']))[0].n).toBe(0);
    });
  });

  it('an A/B test: only the version with the price counts towards the pause', async () => {
    answer = (call) => (call.template === 'price_promo' ? refuse(131061) : accept());
    const { id } = await create(['phone', 'phone', 'phone', 'phone']);
    const variants: string[] = [];
    for (const [position, name] of ['price_promo', 'price_other'].entries())
      variants.push((await q(`INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name,template_language) VALUES($1,$2,$3,$4,'en') RETURNING id::text`, [pair.a.accountId, id, position, name]))[0].id);
    for (const [i, row] of (await people(id)).entries()) await q('UPDATE broadcast_recipients SET variant_id=$2 WHERE id=$1', [row.id, variants[i % 2]]);
    await pass(id);
    // A refused, B sent, A refused again: B's delivery does not hide that nobody can get A.
    expect(await states(id)).toEqual(['failed -131061', 'sent', 'pending', 'pending']);
    expect(await campaign(id)).toEqual(['paused', 'max_price']);
  });
});
