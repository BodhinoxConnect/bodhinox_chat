/// <reference types="vite/client" />
// Backlog 327 on PostgreSQL as the app role, through the route: one line per send and source, refused beside sent, the reasons, the cost
// with a missing price and two currencies, the switch, workspaces apart, and who sees what.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { GET } from '@/app/api/analytics/template-details/route';
import { setRouteHeader } from '@/lib/auth/route-header';
import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { runAnalytics, templateDaily } from './queries';
import { parseRange } from './range';
import { upsertRateCards } from './rate-card';
import type { TemplateFigures, TemplateReport } from './template-report';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true }) }));

const DAYS = { from: '2026-10-01', to: '2026-10-07' };
// XTS and XXX are ISO 4217 codes that are no currency; the prices are made up.
const PRICES = [{ category: 'marketing' as const, countryCode: 'ZW', currency: 'XTS' }, { category: 'marketing' as const, countryCode: 'ZM', currency: 'XXX' }];
const PROMO = 'tr_promo', OTHER = 'tr_other';

describe.skipIf(!fixtureDatabaseUrls())('template report on PostgreSQL', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  let A = '', B = '', main = '', second = '', campaign = '', later = '', promo = '', promoHindi = '', other = '', foreign = '';
  let owner: FixtureUser, admin: FixtureUser, agent: FixtureUser, viewer: FixtureUser;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const id = async (sql: string, values: unknown[]) => (await q(`${sql} RETURNING id::text AS id`, values))[0].id as string;
  const ask = async (user: FixtureUser, query: string, days = DAYS) => {
    const request = await signedRequest(user, 'GET', `/api/analytics/template-details?${query}&preset=custom&from=${days.from}&to=${days.to}`);
    setRouteHeader(request.headers, '/api/analytics/template-details');
    const response = await callRoute(GET, request);
    const text = await response.text();
    return { status: response.status, text, report: (JSON.parse(text) as { report: TemplateReport }).report };
  };
  const first = async (user: FixtureUser): Promise<TemplateFigures> => (await ask(user, `templateId=${promo}`)).report.templates[0];
  const daily = async (name: string) => {
    const rows = await runAnalytics(owner.context, (tx) => templateDaily(tx, A, parseRange(DAYS, 'Asia/Kolkata'), name));
    return Object.fromEntries((['sent', 'delivered', 'read', 'replied', 'clicked', 'failed'] as const).map((key) => [key, rows.reduce((n, r) => n + r[key], 0)]));
  };
  const chats = new Map<string, { contact: string; chat: string }>();
  /** A new person with a chat on a number. */
  const person = async (phone: string, number: string) => {
    const contact = await id("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'P',$3)", [A, owner.userId, phone]);
    const chat = await id('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4)', [A, owner.userId, contact, number]);
    chats.set(contact, { contact, chat });
    return { contact, chat };
  };
  let tick = 0;
  const message = (chat: string, m: { template?: string; sender?: string; by?: string | null; status?: string; mid?: string; ai?: boolean; payload?: object | null; price?: [string, boolean] | null; code?: number }) =>
    q(`INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,content_type,template_name,status,created_at,message_id,ai_generated,interactive_payload,pricing_category,pricing_type,pricing_billable,error_code)
      VALUES($1,$2,$3,$4,'template',$5,$6,'2026-10-03T10:00:00Z'::timestamptz + $7 * interval '1 second',$8,$9,$10,$11,$12,$13,$14)`,
    [A, chat, m.sender ?? 'bot', m.by ?? null, m.template ?? PROMO, m.status ?? 'delivered', ++tick, m.mid ?? null, m.ai ?? false, m.payload ? JSON.stringify(m.payload) : null,
      m.price?.[0] ?? null, m.price ? (m.price[1] ? 'regular' : 'free_customer_service') : null, m.price?.[1] ?? null, m.code ?? null]);
  const recipient = async (broadcast: string, contact: string, r: { sent?: boolean; status: string; mid?: string; code?: number | null; note?: string; unclear?: boolean }) => {
    await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,delivered_at,whatsapp_message_id,error_code,error_message,outcome_uncertain_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [A, broadcast, contact, r.status, r.sent ? '2026-10-02T10:00:00Z' : null,
      r.status === 'delivered' ? '2026-10-02T10:01:00Z' : null, r.mid ?? null, r.code ?? null, r.note ?? null, r.unclear ? '2026-10-02T10:00:00Z' : null]);
  };

  beforeAll(async () => {
    vi.stubEnv('TEMPLATE_REPORTS_ENABLED', 'true');
    vi.stubEnv('CUSTOM_ROLES_ENABLED', 'true');
    pair = await createTenantPair({ label: 'template-report' });
    A = pair.a.accountId; B = pair.b.accountId;
    ({ owner, admin, agent, viewer } = pair.a.users);
    main = pair.a.whatsappConfigId;
    const number = (n: string) => id("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'unused','connected')", [A, owner.userId, `${n}${Date.now()}`]);
    second = await number('72');
    const template = (account: string, user: string, name: string, language = 'en_US') => id(`INSERT INTO message_templates(account_id,user_id,name,category,language,body_text,status)
      VALUES($1,$2,$3,'Marketing',$4,'Hello','APPROVED')`, [account, user, name, language]);
    promo = await template(A, owner.userId, PROMO);
    promoHindi = await template(A, owner.userId, PROMO, 'hi');
    other = await template(A, owner.userId, OTHER);
    foreign = await template(B, pair.b.users.owner.userId, PROMO);
    await upsertRateCards([{ ...PRICES[0], priceMinor: 50 }, { ...PRICES[1], priceMinor: 7.5 }]);

    // The workspace's days are India's: the first campaign starts in the last moment of the range, the second after it.
    const broadcast = (number: string, startedAt: string) => id(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,started_at,created_at,whatsapp_config_id)
      VALUES($1,$2,'C',$3,'sent',$4,'2026-09-20T00:00:00Z',$5)`, [A, owner.userId, PROMO, startedAt, number]);
    campaign = await broadcast(main, '2026-10-07T18:29:59.900Z');
    later = await broadcast(main, '2026-10-07T18:30:00Z');
    const onSecond = await broadcast(second, '2026-10-02T09:00:00Z');
    const mark = (broadcastId: string) => ({ broadcast_id: broadcastId });
    /** An accepted campaign send and the message it writes into the chat. */
    const accepted = async (broadcastId: string, on: string, phone: string, mid: string, m: Parameters<typeof message>[1], status = 'delivered') => {
      const p = await person(phone, on);
      await recipient(broadcastId, p.contact, { sent: true, status, mid, code: m.code });
      await message(p.chat, { mid, payload: mark(broadcastId), ...m });
      return p;
    };
    const tag = randomUUID();
    await accepted(campaign, main, '263770000001', `w1.${tag}`, { price: ['marketing', true] });
    await accepted(campaign, main, '260970000002', `w2.${tag}`, { price: ['marketing_lite', true] });
    await accepted(campaign, main, '263770000003', `w3.${tag}`, { status: 'failed', code: 131049 }, 'failed');
    await accepted(onSecond, second, '263770000004', `w4.${tag}`, {});
    // "Retry failed" took the Meta id away: the person stands for the failed message in the chat.
    const retried = await person('263770000005', main);
    await recipient(campaign, retried.contact, { sent: true, status: 'failed', code: 131026 });
    await message(retried.chat, { mid: `w5.${tag}`, payload: mark(campaign), status: 'failed', code: 131026 });
    // Staff marked an unclear send as sent.
    const settled = await person('263770000006', main);
    await recipient(campaign, settled.contact, { sent: true, status: 'sent' });

    const refusedPhones = 263770000100;
    const refusals: [string, Parameters<typeof recipient>[2]][] = [
      [campaign, { status: 'failed', code: 131049 }], [campaign, { status: 'failed', code: 131050 }], [campaign, { status: 'failed', code: -131061 }],
      [onSecond, { status: 'failed', code: 131050 }],
      // The day after the range.
      [later, { status: 'failed', code: 131050 }],
      // Not refused by Meta: our skips with and without a code, and a result nobody knows.
      [campaign, { status: 'failed', code: -4701 }], [campaign, { status: 'failed', note: 'Weekly marketing limit reached for this contact' }],
      [campaign, { status: 'failed', unclear: true }], [campaign, { status: 'pending' }],
    ];
    for (const [i, [broadcastId, r]] of refusals.entries()) await recipient(broadcastId, (await person(String(refusedPhones + i), main)).contact, r);

    // A deleted campaign: only its chat message is left. No price for this country.
    await message((await person('4479460000001', main)).chat, { payload: mark(randomUUID()), price: ['marketing', true] });
    const chat = (await person('263770000007', main)).chat;
    await message(chat, { mid: `seq.${tag}`, price: ['marketing', false] });
    await message(chat, { price: ['utility', true] });
    await message(chat, { ai: true, status: 'read', price: ['marketing', false] });
    await message(chat, { sender: 'agent', payload: { sent_via: 'api' }, price: ['marketing', false] });
    await message(chat, { sender: 'agent', by: agent.userId, price: ['marketing', false] });
    await message(chat, { sender: 'agent', price: ['marketing', false] });
    await message(chat, { template: OTHER, sender: 'agent', by: agent.userId, price: ['marketing', true] });
    const flow = pair.a.ids.flows;
    const sequence = await id("INSERT INTO sequences(account_id,channel,name) VALUES($1,'whatsapp','S')", [A]);
    const step = await id("INSERT INTO sequence_messages(account_id,sequence_id,position,delay_amount,delay_unit,flow_id) VALUES($1,$2,0,1,'days',$3)", [A, sequence, flow]);
    const contact = [...chats.values()].find((p) => p.chat === chat)!.contact;
    const subscription = await id("INSERT INTO sequence_subscriptions(account_id,sequence_id,contact_id) VALUES($1,$2,$3)", [A, sequence, contact]);
    await q(`INSERT INTO sequence_message_sends(account_id,subscription_id,round_started_at,sequence_id,sequence_message_id,contact_id,status,channel_message_id,created_at,updated_at)
      VALUES($1,$6,'2026-10-01',$2,$3,$4,'sent',$5,'2026-10-03','2026-10-03')`, [A, sequence, step, contact, `seq.${tag}`, subscription]);
    // The same template name in the other workspace.
    await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,template_name,status,created_at) VALUES($1,$2,'bot','template',$3,'delivered','2026-10-03')`, [B, pair.b.conversationId, PROMO]);
  }, 180_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await upsertRateCards(PRICES.map((card) => ({ ...card, priceMinor: null })));
    if (pair) await cleanupTenants([A, B]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('puts every send under one source, and the sources add up to the figures of the present report', async () => {
    const f = await first(owner);
    expect(Object.fromEntries(f.sources.map((s) => [s.source, s.sent]))).toEqual({ campaign: 7, sequence: 1, automation: 1, ai: 1, api: 1, team: 1, system: 1 });
    expect(f.sources.reduce((n, s) => n + s.sent, 0)).toBe(f.sent);
    const { sent, delivered, read, replied, clicked, failed } = f;
    expect({ sent, delivered, read, replied, clicked, failed }).toEqual(await daily(PROMO));
    expect([sent, failed]).toEqual([13, 2]);
  });

  it('counts what Meta refused beside the sends, with the reasons, on the day the campaign started', async () => {
    const f = await first(owner);
    expect(f.refused).toBe(4);
    expect(Object.fromEntries(f.reasons.map((r) => [r.reason, [r.refused, r.failed]]))).toEqual({
      marketing_limit: [1, 1], marketing_opt_out: [2, 0], cannot_receive: [0, 1], campaign_price_route: [1, 0],
    });
  });

  it('prices what Meta reported as charged, one amount per currency, and counts the rest beside it', async () => {
    // Charged: Zimbabwe (campaign), Zambia (marketing_lite), the United Kingdom (no price) and a utility message (no price).
    // Not reported: the campaign on the second number.
    expect((await first(owner)).cost).toEqual({
      amounts: [{ currency: 'XTS', minor: 50 }, { currency: 'XXX', minor: 7.5 }], charged: 4, free: 5, unpriced: 2, unreported: 1,
    });
  });

  it('compares templates, one of each name, and refuses more than five', async () => {
    const both = await ask(owner, `templateId=${promo}&with=${other},${promoHindi}`);
    expect(both.report.templates.map((f) => [f.name, f.sent, f.refused, f.cost?.amounts])).toEqual([
      [PROMO, 13, 4, expect.anything()], [OTHER, 1, 0, [{ currency: 'XTS', minor: 50 }]]]);
    expect(both.report.choices.find((c) => c.name === OTHER)?.id).toBe(other);
    expect(both.report.choices.some((c) => c.name === PROMO)).toBe(false);
    expect((await ask(owner, `templateId=${promo}&with=${Array(5).fill(other).join(',')}`)).status).toBe(400);
    expect((await ask(owner, `templateId=${promo}&with=x`)).status).toBe(400);
    expect((await ask(owner, 'with=')).status).toBe(400);
  });

  it('keeps the campaign sends when the campaign is deleted', async () => {
    const before = await first(owner);
    const copy = await id(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,started_at,whatsapp_config_id) VALUES($1,$2,'Gone',$3,'sent','2026-10-04',$4)`, [A, owner.userId, PROMO, main]);
    const p = await person('263770000900', main);
    await recipient(copy, p.contact, { sent: true, status: 'delivered', mid: `gone.${copy}` });
    await message(p.chat, { mid: `gone.${copy}`, payload: { broadcast_id: copy }, price: ['marketing', true] });
    const campaigns = (f: TemplateFigures) => f.sources.find((s) => s.source === 'campaign')!.sent;
    const during = await first(owner);
    await q('DELETE FROM broadcasts WHERE id=$1', [copy]);
    const after = await first(owner);
    expect([campaigns(during), campaigns(after), after.sent, after.cost]).toEqual([campaigns(before) + 1, campaigns(before) + 1, before.sent + 1, during.cost]);
    await q('DELETE FROM messages WHERE message_id=$1', [`gone.${copy}`]);
  });

  it('takes the full range for one template and at most 90 days for a comparison', async () => {
    const days = { from: '2026-07-10', to: '2026-10-08' };
    expect((await ask(owner, `templateId=${promo}`, days)).report.templates[0].sent).toBe(13);
    const long = await ask(owner, `templateId=${promo}&with=${other}`, days);
    expect([long.status, JSON.parse(long.text)]).toEqual([400, expect.objectContaining({ code: 'range_too_long', days: 90 })]);
    expect((await ask(owner, `templateId=${promo}&with=${other}`, { ...days, from: '2026-07-11' })).status).toBe(200);
  });

  /** A campaign that is removed with its chat messages after `run`. */
  const during = async (template: string, run: (broadcastId: string) => Promise<void>) => {
    const broadcastId = await id(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,started_at,whatsapp_config_id) VALUES($1,$2,'X',$3,'sent','2026-10-04',$4)`, [A, owner.userId, template, main]);
    try { await run(broadcastId); } finally {
      await q('DELETE FROM broadcasts WHERE id=$1', [broadcastId]);
      await q("DELETE FROM messages WHERE account_id=$1 AND interactive_payload->>'broadcast_id'=$2", [A, broadcastId]);
    }
  };
  const report = async (template: string) => (await ask(owner, `templateId=${template === PROMO ? promo : other}`)).report.templates[0];
  const reasonsOf = (f: TemplateFigures) => Object.fromEntries(f.reasons.filter((r) => r.refused + r.failed > 0).map((r) => [r.reason, [r.refused, r.failed]]));

  it('names messages Meta held and then dropped (backlog 70 b)', () => during(OTHER, async (broadcastId) => {
    for (const [phone, code] of [['263770000701', 132015], ['263770000702', 135000]] as const) {
      const p = await person(phone, main);
      const mid = `h.${phone}.${broadcastId}`;
      await message(p.chat, { template: OTHER, mid, payload: { broadcast_id: broadcastId }, status: 'failed', code });
      await recipient(broadcastId, p.contact, { sent: true, status: 'failed', mid, code: -code });
    }
    expect(reasonsOf(await report(OTHER))).toEqual({ campaign_held_template: [0, 1], campaign_held_business: [0, 1] });
  }));

  it('tells the failure of a message from the refusal of its retry', () => during(OTHER, async (broadcastId) => {
    const failedThen = async (phone: string, first: number, r: Partial<Parameters<typeof recipient>[2]>) => {
      const p = await person(phone, main);
      await message(p.chat, { template: OTHER, mid: `r.${phone}.${broadcastId}`, payload: { broadcast_id: broadcastId }, status: 'failed', code: first });
      await recipient(broadcastId, p.contact, { sent: true, status: 'failed', ...r });
    };
    const before = await report(OTHER);
    await failedThen('263770000801', 131042, { code: 131049 });
    expect(reasonsOf(await report(OTHER))).toEqual({ payment_method: [0, 1], marketing_limit: [1, 0] });
    // Our own skip on the retry, a price answer (its negative is stored on the person), an unclear retry, and one that never went out.
    await failedThen('263770000802', 131042, { code: -4702 });
    await failedThen('263770000803', 131061, { code: -131061 });
    await failedThen('263770000804', 131042, { unclear: true });
    await failedThen('263770000805', 131026, { code: 131026 });
    const f = await report(OTHER);
    expect(reasonsOf(f)).toEqual({ payment_method: [0, 3], marketing_limit: [1, 0], campaign_price_route: [0, 1], cannot_receive: [0, 1] });
    expect([f.sent, f.failed, f.refused]).toEqual([before.sent + 5, 5, 1]);
    expect(await daily(OTHER)).toMatchObject({ sent: f.sent, failed: f.failed });
  }));

  it('counts each version of an A/B test under its own template', () => during(PROMO, async (broadcastId) => {
    const before = [await report(PROMO), await report(OTHER)];
    const version = (position: number, name: string) => id('INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name) VALUES($1,$2,$3,$4)', [A, broadcastId, position, name]);
    const versions = [await version(0, PROMO), await version(1, OTHER)];
    for (const [i, versionId] of versions.entries()) for (const status of i ? ['delivered', 'delivered', 'failed'] : ['delivered']) {
      const { contact } = await person(`26377000${7000 + tick++}`, main);
      await recipient(broadcastId, contact, status === 'failed' ? { status, code: 131050 } : { sent: true, status, mid: randomUUID() });
      await q('UPDATE broadcast_recipients SET variant_id=$1 WHERE broadcast_id=$2 AND contact_id=$3', [versionId, broadcastId, contact]);
    }
    const after = [await report(PROMO), await report(OTHER)];
    expect(after.map((f, i) => [f.sent - before[i].sent, f.refused - before[i].refused])).toEqual([[1, 0], [2, 1]]);
  }));

  it('counts sends by the days of the workspace, and a deleted contact as delivered without a price report', () => during(OTHER, async (broadcastId) => {
    const before = await report(OTHER);
    const sendAt = async (phone: string, at: string) => {
      const p = await person(phone, main);
      await recipient(broadcastId, p.contact, { sent: true, status: 'delivered', mid: `d.${phone}.${broadcastId}` });
      await message(p.chat, { template: OTHER, mid: `d.${phone}.${broadcastId}`, payload: { broadcast_id: broadcastId }, price: ['marketing', true] });
      await q('UPDATE broadcast_recipients SET sent_at=$1 WHERE broadcast_id=$2 AND contact_id=$3', [at, broadcastId, p.contact]);
      await q('UPDATE messages SET created_at=$1 WHERE message_id=$2', [at, `d.${phone}.${broadcastId}`]);
      return p;
    };
    // The days are India's (5:30 ahead): the last moment before the range, its first and last ones, and the first after it.
    await sendAt('263770000811', '2026-09-30T18:29:59.900Z');
    const firstMoment = await sendAt('263770000812', '2026-09-30T18:30:00Z');
    await sendAt('263770000813', '2026-10-07T18:29:59.900Z');
    await sendAt('263770000814', '2026-10-07T18:30:00Z');
    const f = await report(OTHER);
    expect([f.sent - before.sent, f.cost!.charged - before.cost!.charged, f.cost!.unreported]).toEqual([2, 2, 0]);
    await q('DELETE FROM contacts WHERE id=$1', [firstMoment.contact]);
    const after = await report(OTHER);
    expect([after.sent, after.cost!.charged - before.cost!.charged, after.cost!.unreported]).toEqual([f.sent, 1, 1]);
  }));

  it('never mixes workspaces', async () => {
    expect((await ask(owner, `templateId=${foreign}`)).status).toBe(404);
    const mixed = await ask(owner, `templateId=${promo}&with=${foreign}`);
    expect(mixed.report.templates.map((f) => f.name)).toEqual([PROMO]);
    expect(mixed.text).not.toContain(foreign);
    const theirs = (await ask(pair.b.users.owner, `templateId=${foreign}`)).report;
    expect([theirs.templates[0].sent, theirs.templates[0].refused, theirs.choices.some((c) => c.name === OTHER)]).toEqual([1, 0, false]);
  });

  it('gives the cost to owners and admins only', async () => {
    expect((await first(admin)).cost).toBeDefined();
    for (const user of [agent, viewer]) {
      const f = await first(user);
      expect([f.sent, f.refused, 'cost' in f]).toEqual([13, 4, false]);
    }
    const custom = async (access: Record<string, string>) => {
      await setCustomRole(agent, { base: 'admin', access });
      return ask(agent, `templateId=${promo}`);
    };
    try {
      // Reports without Campaigns, Chats and Templates sees the counts, as in the present report.
      expect('cost' in (await custom({ reports: 'admin', campaigns: 'none', chats: 'none', templates: 'none', billing: 'none' })).report.templates[0]).toBe(false);
      expect('cost' in (await custom({ reports: 'viewer', billing: 'admin' })).report.templates[0]).toBe(false);
      expect('cost' in (await custom({ reports: 'admin', billing: 'admin' })).report.templates[0]).toBe(true);
      expect((await custom({ reports: 'none', templates: 'admin', campaigns: 'admin' })).status).toBe(403);
    } finally {
      await setCustomRole(agent, null);
    }
  });

  it('gives a member with some numbers the figures of these numbers', async () => {
    const grant = (number: string) => q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, agent.userId, number]);
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, agent.userId]);
    try {
      const none = await ask(agent, `templateId=${promo}`);
      expect([none.report.limited, none.report.templates[0].sent, none.report.templates[0].refused]).toEqual([true, 0, 0]);
      await grant(second);
      const f = await first(agent);
      expect([f.sent, f.refused, f.sources]).toEqual([1, 1, [{ source: 'campaign', sent: 1 }]]);
      expect(f.reasons.find((r) => r.reason === 'marketing_opt_out')?.refused).toBe(1);
      await grant(main);
      expect((await first(agent)).sent).toBe(13);
    } finally {
      await q('DELETE FROM member_channel_scopes WHERE account_id=$1', [A]);
    }
    expect((await ask(agent, `templateId=${promo}`)).report.limited).toBe(false);
  });
});
