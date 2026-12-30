// Backlog 347 on PostgreSQL, through the real roles, row-level security, route and worker job: who is in which payment
// group after a campaign, the segment made from a group, and the follow-up that checks again right before each send.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => ({ whatsapp: vi.fn(), instagram: vi.fn() }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({ ...(await original<object>()), sendTemplateMessage: sent.whatsapp }));
vi.mock('@/lib/channels/sender', async (original) => ({ ...(await original<object>()), sendInstagramText: sent.instagram }));

vi.mock('@/lib/instagram/config', async (original) => ({ ...(await original<object>()), instagramConfig: () => ({ humanAgentEnabled: false, ctdWindowEnabled: false }) }));

import { AudienceFilterError } from '@/lib/audience/filter';
import { contactInSegment } from '@/lib/audience/membership';
import { PAYMENT_GROUPS, type PaymentGroup } from '@/lib/audience/outcomes';
import { createSegment, deleteSegment, previewAudience, segmentCards, segmentContacts, updateSegment } from '@/lib/audience/segments';
import { scopeContacts } from '@/lib/contacts/bulk';
import { mergeContacts } from '@/lib/contacts/merge';
import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import { segmentRecipients } from '@/lib/jobs/scheduled-audience';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { setRouteHeader } from '@/lib/auth/route-header';
import { broadcastIntentKey, deliverBroadcast } from '@/lib/whatsapp/broadcast-core';
import { planBroadcastResume } from '@/lib/whatsapp/broadcast-resume';
import { encrypt } from '@/lib/whatsapp/encryption';
import { chooseAbWinner } from './ab-winner';
import { createCampaign } from './create-campaign';
import { createInstagramBroadcast, deliverInstagramBroadcast } from './instagram';
import { paymentGroupCounts } from './payment-groups';
import { createResultSegment } from './result-segment';

const HOUR = 3_600_000, DAY = 24 * HOUR;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const seed = String(Date.now()).slice(-6);
let phones = 0;

describe.skipIf(!fixtureDatabaseUrls())('payment groups of a campaign on PostgreSQL (backlog 347)', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  type Side = 'a' | 'b';
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  const contact = async (side: Side = 'a') => (await q('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id::text',
    [pair[side].accountId, pair[side].users.owner.userId, `P${phones}`, `+9198${seed}${String(phones++).padStart(3, '0')}`]))[0].id as string;
  const campaign = async (side: Side = 'a', name: string = randomUUID()) => (await q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,created_at)
    VALUES($1,$2,$3,'promo','sent',now()-interval '30 days') RETURNING id::text`, [pair[side].accountId, pair[side].users.owner.userId, name]))[0].id as string;
  const reach = (broadcastId: string, contactId: string, days: number, status = 'delivered', side: Side = 'a') => q(
    'INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,delivered_at) VALUES($1,$2,$3,$4,$5,$6)',
    [pair[side].accountId, broadcastId, contactId, status, status === 'failed' ? null : ago(days), ['failed', 'sent'].includes(status) ? null : ago(days)]);
  const order = async (contactId: string, days: number, status: string, over: { method?: string; paid?: number; conversation?: string } = {}, side: Side = 'a') => (await q(
    `INSERT INTO orders(account_id,source,contact_id,conversation_id,currency,subtotal_minor,total_minor,status,payment_method,paid_at,created_at)
     VALUES($1,'manual',$2,$7,'INR',5000,5000,$3,$4,$5,$6) RETURNING id::text`,
    [pair[side].accountId, contactId, status, over.method ?? 'online', over.paid === undefined ? null : ago(over.paid), ago(days), over.conversation ?? null]))[0].id as string;
  const link = async (contactId: string, days: number, status: string, over: { failed?: boolean; paid?: number; order?: string } = {}) => (await q(
    `INSERT INTO payment_links(account_id,provider,reference_id,amount_minor,currency,contact_id,order_id,status,paid_at,last_failed_at,created_at)
     VALUES($1,'razorpay',$2,5000,'INR',$3,$4,$5,$6,$7,$8) RETURNING id::text`,
    [pair.a.accountId, `pl_${randomUUID().replace(/-/g, '')}`, contactId, over.order ?? null, status, over.paid === undefined ? null : ago(over.paid), over.failed ? ago(days) : null, ago(days)]))[0].id as string;
  /** A WhatsApp Pay request; `review`: the money arrived that many days ago and waits for a person (settle.ts review()). */
  const waPay = (contactId: string, over: { paid?: number; review?: number; failed?: number; order?: string } = {}) => q(
    `INSERT INTO whatsapp_pay_requests(account_id,reference_id,whatsapp_config_id,configuration_name,goods_type,currency,amount_minor,subtotal_minor,items,body_text,contact_id,order_id,status,paid_at,failure_code,last_event_at)
     SELECT $1,'wp_'||replace(gen_random_uuid()::text,'-',''),id,'x','digital-goods','INR',5000,5000,'[{}]','Pay',$2,$3,$4,$5,$6,$7 FROM whatsapp_config WHERE account_id=$1`,
    [pair.a.accountId, contactId, over.order ?? null, over.paid === undefined ? 'sent' : 'paid', over.paid === undefined ? null : ago(over.paid),
      over.review !== undefined ? 'payment_review' : over.failed !== undefined ? 'attempt_failed' : null, ago(over.review ?? over.failed ?? over.paid ?? 0)]);
  /** A link whose payment waits in the exception queue, never marked paid itself. */
  const heldLink = async (contactId: string, status: 'open' | 'resolved') => q(
    `INSERT INTO payment_exceptions(account_id,kind,subject_key,payment_link_id,status,resolution,resolved_at,created_at)
     VALUES($1,'merchant_changed','link:'||$2,$2::uuid,$3,CASE WHEN $3='resolved' THEN 'dismissed' END,CASE WHEN $3='resolved' THEN now() END,$4)`,
    [pair.a.accountId, await link(contactId, 3, 'created'), status, ago(2)]);
  const pay = (contactId: string) => link(contactId, 0, 'paid', { paid: 0 });
  const owner = (side: Side = 'a') => pair[side].users.owner.context;
  const members = async (broadcastId: string, group: PaymentGroup, side: Side = 'a') => {
    const segment = await createSegment(owner(side), { name: randomUUID(), filter: { conditions: [{ field: 'campaign', broadcastId, op: group }] } });
    return (await segmentContacts(owner(side), segment.id, { offset: 0, limit: 200 })).contacts.map((c) => c.id as string);
  };
  /** Every contact's group by the segments; fails when somebody is in two. */
  const groups = async (broadcastId: string) => {
    const found: Record<string, PaymentGroup> = {};
    for (const group of PAYMENT_GROUPS) for (const id of await members(broadcastId, group)) {
      expect(found[id], `${id} in ${found[id]} and ${group}`).toBeUndefined();
      found[id] = group;
    }
    return found;
  };
  const counts = (broadcastId: string, side: Side = 'a') => withTenant(owner(side), (tx) => paymentGroupCounts(tx, pair[side].accountId, broadcastId));
  const get = async (user: FixtureUser, broadcastId: string, query = '') => {
    const { GET } = await import('@/app/api/broadcasts/[id]/payment-groups/route');
    const request = await signedRequest(user, 'GET', `/api/broadcasts/${broadcastId}/payment-groups${query}`);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    return callRoute(GET, request, { id: broadcastId });
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'paygroups' });
    // The follow-ups below need a plan with segments, retargeting and scheduling, a number and a template.
    await q('DELETE FROM whatsapp_config WHERE account_id=$1', [pair.a.accountId]);
    await q("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,$4,'connected')",
      [pair.a.accountId, pair.a.users.owner.userId, `test-${pair.a.accountId}`, encrypt('test-only-token')]);
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES
      ($1,$2,'pay_reminder','en','Marketing','APPROVED','Finish your order'),($1,$2,'pay_reminder_b','en','Marketing','APPROVED','Still want it?')`, [pair.a.accountId, pair.a.users.owner.userId]);
  });
  beforeEach(() => {
    vi.stubEnv('CAMPAIGN_PAYMENT_RESULTS_ENABLED', 'true');
    sent.whatsapp.mockReset().mockImplementation(async () => ({ messageId: `wamid.${randomUUID()}` }));
    sent.instagram.mockReset().mockImplementation(async () => ({ messageId: `mid.${randomUUID()}` }));
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('goes by the campaigns level of a custom role, with masked numbers for a role without contacts', async () => {
    const { agent } = pair.a.users;
    const id = await campaign();
    await reach(id, await contact(), 3);
    const status = async (access: Record<string, string>) => {
      await setCustomRole(agent, { base: 'agent', access });
      return (await get(agent, id)).status;
    };
    try {
      expect(await status({ campaigns: 'none', shop: 'agent', contacts: 'agent' })).toBe(403);
      expect(await status({ campaigns: 'viewer', shop: 'agent', contacts: 'agent' })).toBe(403);
      expect(await status({ campaigns: 'agent', chats: 'none', contacts: 'agent' })).toBe(200);
      const open = (await (await get(agent, id, '?group=did_not_buy')).json()).contacts[0].phone;
      expect(open).toMatch(/^\+?\d+$/);
      expect(await status({ campaigns: 'agent', chats: 'none', contacts: 'none' })).toBe(200);
      const masked = (await (await get(agent, id, '?group=did_not_buy')).json()).contacts[0].phone;
      expect(masked).not.toBe(open);
      expect(masked).not.toMatch(/^\+?\d+$/);
    } finally { await setCustomRole(agent, null); }
  });

  it('puts each person in the one group that fits, or in none', async () => {
    const id = await campaign();
    const cases: [string, PaymentGroup | undefined, (c: string) => Promise<unknown>, string?][] = [
      ['paid order', 'paid', (c) => order(c, 3, 'paid', { paid: 3 })],
      ['paid order and an open one', 'paid', async (c) => { await order(c, 3, 'paid', { paid: 3 }); await order(c, 2, 'awaiting_payment'); }],
      ['waiting order', 'payment_pending', (c) => order(c, 3, 'awaiting_payment')],
      ['expired order', 'payment_pending', (c) => order(c, 3, 'expired')],
      ['open link', 'payment_pending', (c) => link(c, 3, 'created')],
      ['expired link', 'payment_pending', (c) => link(c, 3, 'expired')],
      ['failed attempt', 'payment_failed', (c) => link(c, 3, 'created', { failed: true })],
      ['failed attempt on an expired link', 'payment_failed', (c) => link(c, 3, 'expired', { failed: true })],
      ['failed attempt on the order link', 'payment_failed', async (c) => link(c, 3, 'created', { failed: true, order: await order(c, 3, 'awaiting_payment') })],
      ['nothing', 'did_not_buy', async () => undefined],
      ['nothing, delivery not confirmed', 'did_not_buy', async () => undefined, 'sent'],
      // An open cash-on-delivery order made after the message: they bought.
      ['cash on delivery, new', undefined, (c) => order(c, 3, 'new', { method: 'cod' })],
      ['cash on delivery, confirmed', undefined, (c) => order(c, 3, 'confirmed', { method: 'cod' })],
      ['cash on delivery, after the 7 days', undefined, (c) => order(c, 1, 'confirmed', { method: 'cod' })],
      ['cash on delivery and an open online order', undefined, async (c) => { await order(c, 3, 'confirmed', { method: 'cod' }); await order(c, 3, 'awaiting_payment'); }],
      ['cash on delivery and a failed attempt', undefined, async (c) => { await order(c, 3, 'confirmed', { method: 'cod' }); await link(c, 3, 'created', { failed: true }); }],
      ['cash on delivery, shipped', 'paid', (c) => order(c, 3, 'dispatched', { method: 'cod' })],
      ['cash on delivery, cancelled', 'did_not_buy', (c) => order(c, 3, 'cancelled', { method: 'cod' })],
      ['cash on delivery, cancelled, and an open online order', 'payment_pending', async (c) => { await order(c, 3, 'cancelled', { method: 'cod' }); await order(c, 3, 'awaiting_payment'); }],
      ['cash on delivery before the message', 'did_not_buy', (c) => order(c, 12, 'confirmed', { method: 'cod' })],
      ['link offered on a cash on delivery order', undefined, async (c) => link(c, 3, 'created', { order: await order(c, 3, 'confirmed', { method: 'cod' }) })],
      ['cancelled order', 'did_not_buy', (c) => order(c, 3, 'cancelled')],
      ['link of a cancelled order', 'did_not_buy', async (c) => link(c, 3, 'created', { failed: true, order: await order(c, 3, 'cancelled') })],
      ['cancelled link', 'did_not_buy', (c) => link(c, 3, 'cancelled', { failed: true })],
      ['link that was never made', 'did_not_buy', (c) => link(c, 3, 'failed')],
      ['order before the message', 'did_not_buy', (c) => order(c, 12, 'awaiting_payment')],
      ['order after the 7 days', 'did_not_buy', (c) => order(c, 1, 'awaiting_payment')],
      // Any payment since the message: never asked again.
      ['old order paid since', undefined, (c) => order(c, 20, 'paid', { paid: 2 })],
      ['paid link without an order', undefined, async (c) => { await link(c, 3, 'paid', { paid: 3 }); await order(c, 3, 'awaiting_payment'); }],
      ['paid after the 7 days', undefined, async (c) => { await order(c, 1, 'paid', { paid: 1 }); await link(c, 3, 'expired', { failed: true }); }],
      ['payment in review', undefined, (c) => order(c, 3, 'payment_review')],
      ['WhatsApp Pay', undefined, (c) => waPay(c, { paid: 2 })],
      ['WhatsApp Pay under review', undefined, async (c) => waPay(c, { review: 2, order: await order(c, 3, 'awaiting_payment') })],
      ['WhatsApp Pay under review since before the message', 'payment_pending', async (c) => { await waPay(c, { review: 12 }); await order(c, 3, 'awaiting_payment'); }],
      ['WhatsApp Pay attempt that failed', 'payment_pending', async (c) => waPay(c, { failed: 2, order: await order(c, 3, 'awaiting_payment') })],
      ['link payment under review', undefined, (c) => heldLink(c, 'open')],
      ['link payment reviewed and dismissed', 'payment_pending', (c) => heldLink(c, 'resolved')],
      ['paid link, its order not credited', undefined, async (c) => link(c, 3, 'paid', { paid: 2, order: await order(c, 3, 'awaiting_payment') })],
      ['paid only before the message', 'did_not_buy', (c) => order(c, 20, 'paid', { paid: 20 })],
      ['message failed', undefined, async () => undefined, 'failed'],
    ];
    const expected: Record<string, PaymentGroup> = {}, names: Record<string, string> = {};
    for (const [name, group, make, status] of cases) {
      const c = await contact();
      await reach(id, c, 9, status);
      await make(c);
      names[c] = name;
      if (group) expected[c] = group;
    }
    const named = (found: Record<string, PaymentGroup>) => Object.fromEntries(Object.entries(found).map(([c, g]) => [names[c] ?? c, g]));
    expect(named(await groups(id))).toEqual(named(expected));
    const tally = Object.fromEntries(PAYMENT_GROUPS.map((g) => [g, Object.values(expected).filter((x) => x === g).length]));
    expect(await counts(id)).toEqual(tally);
  });

  it('gives an order to the latest campaign, and a payment takes the person out of both', async () => {
    const [first, second] = [await campaign(), await campaign()];
    const c = await contact();
    await reach(first, c, 6);
    await reach(second, c, 4);
    await order(c, 3, 'awaiting_payment');
    expect((await groups(first))[c]).toBe('did_not_buy');
    expect((await groups(second))[c]).toBe('payment_pending');
    await pay(c);
    expect((await groups(first))[c]).toBeUndefined();
    expect((await groups(second))[c]).toBeUndefined();
  });

  it('keeps the group when the chat is deleted, and counts a person with two rows once', async () => {
    const id = await campaign(), c = await contact();
    await reach(id, c, 5);
    await reach(id, c, 4, 'read');
    const [{ id: chat }] = await q('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id::text', [pair.a.accountId, pair.a.users.owner.userId, c]);
    await order(c, 3, 'awaiting_payment', { conversation: chat });
    await q('DELETE FROM conversations WHERE id=$1', [chat]);
    expect(await groups(id)).toEqual({ [c]: 'payment_pending' });
    expect(await counts(id)).toEqual({ paid: 0, payment_pending: 1, payment_failed: 0, did_not_buy: 0 });
  });

  it('serves counts and lists that match the segment, masked, to agents of this workspace only', async () => {
    const id = await campaign(), c = await contact();
    await reach(id, c, 5);
    await order(c, 3, 'awaiting_payment');
    const { agent, viewer } = pair.a.users;
    const res = await get(agent, id);
    expect([res.status, await res.json()]).toEqual([200, { groups: { paid: 0, payment_pending: 1, payment_failed: 0, did_not_buy: 0 } }]);
    const list = await (await get(agent, id, '?group=payment_pending')).json();
    expect(list).toEqual({ contacts: [{ id: c, name: expect.any(String), phone: expect.stringMatching(/^\+9198/) }], total: 1 });
    await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, agent.userId]);
    expect((await (await get(agent, id, '?group=payment_pending')).json()).contacts[0].phone).not.toBe(list.contacts[0].phone);
    await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, agent.userId]);
    expect((await get(agent, id, '?group=everyone')).status).toBe(400);
    expect((await get(agent, id, '?group=paid&offset=-1')).status).toBe(400);
    expect((await get(viewer, id)).status).toBe(403);
    expect((await get(pair.b.users.owner, id)).status).toBe(404);
    expect(await counts(id, 'b')).toEqual({ paid: 0, payment_pending: 0, payment_failed: 0, did_not_buy: 0 });
    await expect(members(id, 'payment_pending', 'b')).rejects.toThrow(AudienceFilterError);
  });

  it('refuses a viewer, who cannot read orders, instead of showing a wrong number', async () => {
    const id = await campaign(), c = await contact();
    await reach(id, c, 5);
    await order(c, 3, 'paid', { paid: 2 });
    const segment = await createResultSegment(owner(), id, 'did_not_buy');
    const older = await createResultSegment(owner(), id, 'read_not_replied');
    const viewer = pair.a.users.viewer.context, agent = pair.a.users.agent.context;
    const page = { offset: 0, limit: 10 }, refusal = 'Only agents and above can see this segment';
    const card = async (who: typeof viewer, segmentId: string) => (await segmentCards(who)).find((s) => s.id === segmentId);
    await expect(previewAudience(viewer, { segmentId: segment.id })).rejects.toThrow(refusal);
    await expect(previewAudience(viewer, { filter: segment.filter })).rejects.toThrow(refusal);
    await expect(segmentContacts(viewer, segment.id, page)).rejects.toThrow(refusal);
    await expect(scopeContacts(viewer, { segmentId: segment.id }, page)).rejects.toThrow(refusal);
    expect(await card(viewer, segment.id)).toMatchObject({ total: null, sendable: null, sample: [], unavailable: true, agents_only: true });
    // Agents, and a viewer on a segment without a payment group, see what they saw before.
    expect((await previewAudience(agent, { segmentId: segment.id })).total).toBe(0);
    expect((await scopeContacts(agent, { segmentId: segment.id }, page)).total).toBe(0);
    expect((await card(agent, segment.id))?.total).toBe(0);
    expect((await card(viewer, older.id))?.total).toEqual(expect.any(Number));
    vi.stubEnv('CAMPAIGN_PAYMENT_RESULTS_ENABLED', '');
    expect((await segmentContacts(viewer, segment.id, page)).total).toBe(0);
    await expect(previewAudience(viewer, { segmentId: segment.id })).rejects.toThrow('switched off');
  });

  it('switched off: the route is gone, new values are refused, and a saved segment matches nobody', async () => {
    const id = await campaign('a', 'Sale'), c = await contact();
    await reach(id, c, 5);
    const segment = await createResultSegment(owner(), id, 'did_not_buy');
    expect(segment.name).toBe('Sale – Did not buy');
    const member = () => withTenant(owner(), (tx) => contactInSegment(tx, pair.a.accountId, segment.id, c));
    expect(await member()).toBe(true);
    vi.stubEnv('CAMPAIGN_PAYMENT_RESULTS_ENABLED', '');
    expect((await get(pair.a.users.owner, id)).status).toBe(404);
    await expect(createResultSegment(owner(), id, 'did_not_buy')).rejects.toThrow('Choose a campaign result');
    await expect(createSegment(owner(), { name: randomUUID(), filter: segment.filter })).rejects.toThrow('switched off');
    await expect(updateSegment(owner(), segment.id, { filter: segment.filter })).rejects.toThrow('switched off');
    await expect(previewAudience(owner(), { segmentId: segment.id })).rejects.toThrow('switched off');
    expect((await segmentContacts(owner(), segment.id, { offset: 0, limit: 10 })).total).toBe(0);
    expect(await member()).toBeNull();
    await expect(followUp(segment.id)).rejects.toThrow('switched off');
    // The results that existed before still work.
    expect((await createResultSegment(owner(), id, 'read_not_replied')).name).toBe('Sale – Read, no reply');
  });

  const followUp = async (segmentId: string, over: Record<string, unknown> = {}) => {
    const [{ id: templateId }] = await q("SELECT id::text FROM message_templates WHERE account_id=$1 AND name='pay_reminder'", [pair.a.accountId]);
    return (await createCampaign(owner(), { name: 'Reminder', templateId, audience: { type: 'segment', segmentId }, variables: {}, ...over })).id;
  };
  const pass = (broadcastId: string, payload: Record<string, unknown> = {}) => handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: pair.a.accountId,
    payload: { broadcastId, ...payload }, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
  const people = async (broadcastId: string) => Object.fromEntries((await q('SELECT contact_id::text AS c, status, error_message AS m, error_code AS e FROM broadcast_recipients WHERE broadcast_id=$1', [broadcastId]))
    .map((r) => [r.c, [r.status, r.m, r.e]]));
  const SKIPPED = ['failed', 'Already paid or ordered', -4703], SENT = ['sent', null, null];
  /** A campaign that `n` people got and nobody paid for, and the segment of them. */
  const unpaid = async (n: number) => {
    const id = await campaign();
    const contacts: string[] = [];
    for (let i = 0; i < n; i++) { contacts.push(await contact()); await reach(id, contacts[i], 5); }
    return { id, contacts, segment: (await createResultSegment(owner(), id, 'did_not_buy')).id };
  };

  it('skips who paid between scheduling and sending, whatever happened to the segment, the first campaign or the switch', async () => {
    const { id, contacts: [paid, not], segment } = await unpaid(2);
    const reminder = await followUp(segment, { scheduledAt: new Date(Date.now() + HOUR).toISOString() });
    expect((await q('SELECT audience_filter FROM broadcasts WHERE id=$1', [reminder]))[0].audience_filter).toEqual({ type: 'segment', segmentId: segment, skipIfPaidSince: [id] });
    await updateSegment(owner(), segment, { filter: { conditions: [{ field: 'whatsapp', op: 'has_number' }] } });
    await deleteSegment(owner(), segment);
    await q('DELETE FROM broadcasts WHERE id=$1', [id]);
    vi.stubEnv('CAMPAIGN_PAYMENT_RESULTS_ENABLED', '');
    await pay(paid);
    await q('UPDATE broadcasts SET scheduled_at=now() WHERE id=$1', [reminder]);
    await pass(reminder);
    expect(await people(reminder)).toEqual({ [paid]: SKIPPED, [not]: SENT });
    expect(sent.whatsapp).toHaveBeenCalledTimes(1);
    expect((await q('SELECT status, total_recipients, sent_count, failed_count FROM broadcasts WHERE id=$1', [reminder]))[0])
      .toEqual({ status: 'sent', total_recipients: 2, sent_count: 1, failed_count: 1 });
  });

  it('skips who has a payment under review', async () => {
    const { contacts: [review, held, not], segment } = await unpaid(3);
    const reminder = await followUp(segment);
    await waPay(review, { review: 0 });
    await heldLink(held, 'open');
    await q('UPDATE payment_exceptions SET created_at=now() WHERE account_id=$1', [pair.a.accountId]);
    await pass(reminder);
    expect(await people(reminder)).toEqual({ [review]: SKIPPED, [held]: SKIPPED, [not]: SENT });
  });

  it('finds the payment of a person whose contacts were merged while the campaign was sending', async () => {
    const { contacts: [first, merged], segment } = await unpaid(2);
    const reminder = await followUp(segment);
    await q("UPDATE broadcast_recipients SET created_at=created_at + interval '1 second' WHERE broadcast_id=$1 AND contact_id=$2", [reminder, merged]);
    const kept = await contact();
    // Known from Instagram only: two contacts with different numbers are never merged.
    await q("UPDATE contacts SET phone='' WHERE id=$1", [kept]);
    // The pass has planned both people before the first message goes out.
    sent.whatsapp.mockImplementationOnce(async () => {
      await pay(merged);
      await mergeContacts({ accountId: pair.a.accountId, userId: pair.a.users.owner.userId, role: 'owner' }, kept, merged);
      return { messageId: `wamid.${randomUUID()}` };
    });
    await pass(reminder);
    expect(await people(reminder)).toEqual({ [first]: SENT, [kept]: SKIPPED });
    expect(sent.whatsapp).toHaveBeenCalledTimes(1);
  });

  it('leaves a payer pending when the campaign is paused during their check', async () => {
    const { contacts: [c], segment } = await unpaid(1);
    const reminder = await followUp(segment);
    await pay(c);
    const { accountId } = pair.a;
    const db = createAdminClient({ accountId, role: 'owner' });
    const { plan } = await planBroadcastResume(db, accountId, reminder, 'pending');
    let checks = 0;
    const run = (shouldStop: () => Promise<boolean>) => deliverBroadcast(db, plan, { accountId, assertLease: () => undefined, attemptId: randomUUID(), shouldStop });
    // Not paused when their turn starts, paused once the payment was found.
    expect(await run(async () => ++checks > 1)).toMatchObject({ sent: 0, stopped: true });
    expect(await people(reminder)).toEqual({ [c]: ['pending', null, null] });
    await run(async () => false);
    expect(await people(reminder)).toEqual({ [c]: SKIPPED });
  });

  it('keeps a skipped payer out of the Failed and Did not receive segments', async () => {
    const { contacts: [payer, broken, away], segment } = await unpaid(3);
    const reminder = await followUp(segment);
    await q('DELETE FROM broadcast_recipients WHERE broadcast_id=$1 AND contact_id=$2', [reminder, away]);
    await pay(payer);
    const { MetaApiError } = await import('@/lib/whatsapp/meta-api');
    sent.whatsapp.mockImplementation(async () => { throw new MetaApiError('refused', { code: 131000, httpStatus: 400 }); });
    await pass(reminder);
    expect(await people(reminder)).toMatchObject({ [payer]: SKIPPED, [broken]: ['failed', expect.any(String), 131000] });
    const inOutcome = async (op: 'failed' | 'not_received', contactId: string) => {
      const { id } = await createSegment(owner(), { name: randomUUID(), filter: { conditions: [{ field: 'campaign', broadcastId: reminder, op }] } });
      return withTenant(owner(), (tx) => contactInSegment(tx, pair.a.accountId, id, contactId));
    };
    for (const op of ['failed', 'not_received'] as const)
      expect([await inOutcome(op, payer), await inOutcome(op, broken)], op).toEqual([false, true]);
    expect([await inOutcome('failed', away), await inOutcome('not_received', away)]).toEqual([false, true]);
  });

  it('gives a scheduled flow or rule on the segment the same people', async () => {
    const { contacts: [paid, not], segment } = await unpaid(2);
    await pay(paid);
    expect(await segmentRecipients(pair.a.accountId, segment)).toEqual([{ id: not }]);
  });

  it('counts a payment the store reports late, dated before the reminder was made', async () => {
    const { contacts: [c], segment } = await unpaid(1);
    const reminder = await followUp(segment);
    await order(c, 4, 'paid', { paid: 1 });
    await pass(reminder);
    expect(await people(reminder)).toEqual({ [c]: SKIPPED });
    expect(sent.whatsapp).not.toHaveBeenCalled();
  });

  it('skips who ordered with cash on delivery in between, but not when that order was cancelled', async () => {
    const { contacts: [ordered, cancelled], segment } = await unpaid(2);
    const reminder = await followUp(segment);
    await order(ordered, 0, 'confirmed', { method: 'cod' });
    await order(cancelled, 0, 'cancelled', { method: 'cod' });
    await pass(reminder);
    expect(await people(reminder)).toEqual({ [ordered]: SKIPPED, [cancelled]: SENT });
  });

  it('checks again on Resume and on Retry failed, and never tries a payer again', async () => {
    const { contacts: [a, b, c], segment } = await unpaid(3);
    const reminder = await followUp(segment);
    await q("UPDATE broadcasts SET status='paused', paused_at=now() WHERE id=$1", [reminder]);
    await pay(a);
    await q("UPDATE broadcasts SET status='sending', paused_at=NULL WHERE id=$1", [reminder]);
    const { MetaApiError } = await import('@/lib/whatsapp/meta-api');
    sent.whatsapp.mockImplementation(async () => { throw new MetaApiError('refused', { code: 131000, httpStatus: 400 }); });
    await pass(reminder);
    expect(await people(reminder)).toMatchObject({ [a]: SKIPPED, [b]: ['failed', expect.any(String), 131000], [c]: ['failed', expect.any(String), 131000] });
    const tried = sent.whatsapp.mock.calls.length;
    await pay(b);
    sent.whatsapp.mockImplementation(async () => ({ messageId: `wamid.${randomUUID()}` }));
    await pass(reminder, { scope: 'failed', retryId: randomUUID() });
    expect(await people(reminder)).toEqual({ [a]: SKIPPED, [b]: SKIPPED, [c]: SENT });
    expect(sent.whatsapp.mock.calls.length - tried).toBe(1);
  });

  it('keeps the result of a message that went out before the person paid', async () => {
    const { contacts: [c], segment } = await unpaid(1);
    const reminder = await followUp(segment);
    const [{ id: row }] = await q('SELECT id::text FROM broadcast_recipients WHERE broadcast_id=$1', [reminder]);
    const [{ phone }] = await q('SELECT phone_normalized AS phone FROM contacts WHERE id=$1', [c]);
    // The worker stopped between Meta's answer and saving it.
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status,result) VALUES($1::uuid,$2,'accepted',$3)",
      [pair.a.accountId, `${pair.a.accountId}:${broadcastIntentKey(reminder, row, phone)}`, JSON.stringify({ messageId: `wamid.${row}` })]);
    await pay(c);
    await pass(reminder);
    expect(await people(reminder)).toEqual({ [c]: SENT });
    expect(sent.whatsapp).not.toHaveBeenCalled();
  });

  it('checks both versions of an A/B test, and people held back by it', async () => {
    const { contacts, segment } = await unpaid(4);
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', 'true');
    const [{ id: templateId }] = await q("SELECT id::text FROM message_templates WHERE account_id=$1 AND name='pay_reminder_b'", [pair.a.accountId]);
    const reminder = await followUp(segment, { abTest: { templateId, variables: {}, holdout: { percent: 50, metric: 'read', waitHours: 1 } } });
    const held = (await q("SELECT contact_id::text AS c FROM broadcast_recipients WHERE broadcast_id=$1 AND status='held'", [reminder])).map((r) => r.c);
    const tested = contacts.filter((c) => !held.includes(c));
    expect([held.length, tested.length]).toEqual([2, 2]);
    await pay(tested[0]);
    await pass(reminder);
    expect(await people(reminder)).toMatchObject({ [tested[0]]: SKIPPED, [tested[1]]: SENT });
    await pay(held[0]);
    await chooseAbWinner(owner(), reminder, 'A');
    await pass(reminder);
    expect(await people(reminder)).toMatchObject({ [held[0]]: SKIPPED, [held[1]]: SENT });
  });

  it('leaves other campaigns alone: no unpaid group, or one of several "any" reasons', async () => {
    const { id, contacts: [c, d], segment } = await unpaid(2);
    await pay(c);
    const plain = await createSegment(owner(), { name: randomUUID(), filter: { conditions: [{ field: 'campaign', broadcastId: id, op: 'received' }] } });
    const all = await followUp(plain.id);
    expect((await q('SELECT audience_filter FROM broadcasts WHERE id=$1', [all]))[0].audience_filter).toEqual({ type: 'segment', segmentId: plain.id });
    await pass(all);
    expect(await people(all)).toEqual({ [c]: SENT, [d]: SENT });
    // c is in for another reason and paid before this campaign was made; d pays after it.
    await updateSegment(owner(), segment, { filter: { match: 'any', conditions: [{ field: 'campaign', broadcastId: id, op: 'did_not_buy' }, { field: 'campaign', broadcastId: id, op: 'received' }] } });
    await q('UPDATE payment_links SET paid_at=now()-interval \'1 day\' WHERE contact_id=$1', [c]);
    const any = await followUp(segment);
    await q('UPDATE payment_links SET paid_at=now()-interval \'1 day\' WHERE contact_id=$1', [c]);
    await pay(d);
    await pass(any);
    expect(await people(any)).toEqual({ [c]: SENT, [d]: SKIPPED });
  });

  it('checks before each Instagram message too', async () => {
    const { id, contacts: [c] } = await unpaid(1);
    const [{ id: reminder }] = await q(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,channel,message_text,audience_filter)
      VALUES($1,$2,'IG','','sending','instagram','Hi',$3) RETURNING id::text`, [pair.a.accountId, pair.a.users.owner.userId, JSON.stringify({ type: 'segment', skipIfPaidSince: [id] })]);
    await q("INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,template_params) VALUES($1,$2,$3,'pending','[\"P\"]')", [pair.a.accountId, reminder, c]);
    await pay(c);
    await deliverInstagramBroadcast(pair.a.accountId, reminder, 'pending', { assertLease: () => undefined, paceMs: 0 });
    expect(await people(reminder)).toEqual({ [c]: SKIPPED });
    // "Retry failed" does not take them up again, not even when the payment is gone.
    await q('DELETE FROM payment_links WHERE contact_id=$1', [c]);
    expect(await deliverInstagramBroadcast(pair.a.accountId, reminder, 'failed', { assertLease: () => undefined, paceMs: 0 })).toMatchObject({ sent: 0, failed: 0, remaining: 0 });
    expect(await people(reminder)).toEqual({ [c]: SKIPPED });
    expect(sent.instagram).not.toHaveBeenCalled();
  });

  it('makes an Instagram follow-up to a WhatsApp campaign that remembers what to check, and refuses Instagram campaigns as the source', async () => {
    const { id, contacts: [c], segment } = await unpaid(1);
    const { accountId, users: { owner: { userId } } } = pair.a;
    const [{ id: account }] = await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop',$3,ARRAY['instagram_business_basic','instagram_business_manage_messages'],$4) RETURNING id::text`, [accountId, `83${seed}`, encrypt('test-only-ig-token'), userId]);
    const [{ id: chat }] = await q("INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4) RETURNING id::text", [accountId, userId, c, account]);
    await q('INSERT INTO contact_channel_identities(account_id,contact_id,instagram_account_id,external_id) VALUES($1,$2,$3,$4)', [accountId, c, account, `93${seed}`]);
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','hi',now()-interval '1 hour')", [accountId, chat]);
    const make = (segmentId: string) => createInstagramBroadcast(owner(), { name: 'IG', text: 'Still want it?', audience: { type: 'segment', segmentId } });
    const made = await make(segment);
    expect(made.recipients).toBe(1);
    expect((await q('SELECT audience_filter FROM broadcasts WHERE id=$1', [made.id]))[0].audience_filter).toEqual({ type: 'segment', segmentId: segment, skipIfPaidSince: [id] });

    // That Instagram campaign has no delivery times: no payment groups, by page, button, segment or campaign.
    expect((await get(pair.a.users.owner, made.id)).status).toBe(404);
    expect((await get(pair.a.users.owner, made.id, '?group=did_not_buy')).status).toBe(404);
    const refused = 'WhatsApp campaigns only';
    const filter = { conditions: [{ field: 'campaign', broadcastId: made.id, op: 'did_not_buy' }] };
    await expect(createResultSegment(owner(), made.id, 'did_not_buy')).rejects.toThrow(refused);
    await expect(createSegment(owner(), { name: randomUUID(), filter })).rejects.toThrow(refused);
    await expect(updateSegment(owner(), segment, { filter })).rejects.toThrow(refused);
    await expect(previewAudience(owner(), { filter })).rejects.toThrow(refused);
    const [{ id: stored }] = await q('INSERT INTO segments(account_id,user_id,name,filter) VALUES($1,$2,$3,$4) RETURNING id::text', [accountId, userId, randomUUID(), JSON.stringify(filter)]);
    await expect(make(stored)).rejects.toThrow(refused);
    await expect(followUp(stored)).rejects.toThrow(refused);
    expect((await createResultSegment(owner(), made.id, 'failed')).name).toBe('IG – Failed');

    vi.stubEnv('CAMPAIGN_PAYMENT_RESULTS_ENABLED', '');
    await expect(make(segment)).rejects.toThrow('switched off');
  });
});
