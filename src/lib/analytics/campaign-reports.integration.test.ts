/// <reference types="vite/client" />
// Backlog 312 on PostgreSQL as the app role, through the routes: the pause history, reactions, opt-outs after a campaign, a line per
// A/B version, messages outside campaigns by tag against the inbox report, the switch, workspaces apart, and who sees what.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { GET as campaignsRoute } from '@/app/api/analytics/campaigns/route';
import { GET as detailsRoute } from '@/app/api/analytics/campaign-details/route';
import { GET as tagsRoute } from '@/app/api/analytics/messages-by-tag/route';
import { GET as retriesRoute } from '@/app/api/broadcasts/[id]/retries/route';
import { setRouteHeader } from '@/lib/auth/route-header';
import { pauseBroadcast } from '@/lib/broadcasts/pause';
import { mergeContacts } from '@/lib/contacts/merge';
import { setWhatsAppConsent } from '@/lib/contacts/whatsapp-consent';
import { disconnectDatabases } from '@/lib/db/prisma';
import { applyProviderStatus } from '@/lib/whatsapp/ingest';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, setCustomRole, signedRequest, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import type { CampaignDetails, MessagesByTag } from './campaign-reports';
import { inboxReport } from './inbox-reports';
import { runAnalytics, type CampaignFunnel } from './queries';
import { parseRange } from './range';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true }) }));

const DAYS = 'preset=custom&from=2026-10-01&to=2026-10-07';
const HOUR = 3_600_000;
const SENT = Date.parse('2026-10-02T10:00:00Z');
const at = (hours: number) => new Date(SENT + hours * HOUR).toISOString();

describe.skipIf(!fixtureDatabaseUrls())('campaign reports on PostgreSQL', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  let A = '', main = '', second = '';
  let owner: FixtureUser, admin: FixtureUser, agent: FixtureUser, viewer: FixtureUser;
  let phones = 0;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const id = async (sql: string, values: unknown[]) => (await q(`${sql} RETURNING id::text AS id`, values))[0].id as string;
  const ask = async <T>(route: (request: Request) => Promise<Response>, user: FixtureUser, path: string) => {
    const request = await signedRequest(user, 'GET', `/api/analytics/${path}`);
    setRouteHeader(request.headers, `/api/analytics/${path.split('?')[0]}`);
    const response = await callRoute(route, request);
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as T };
  };
  const details = (user: FixtureUser, campaign: string) => ask<{ details: CampaignDetails }>(detailsRoute, user, `campaign-details?campaignId=${campaign}`);
  const byTag = (user: FixtureUser, query = DAYS) => ask<{ report: MessagesByTag; code?: string }>(tagsRoute, user, `messages-by-tag?${query}`);
  const optOuts = async (campaign: string) => (await details(owner, campaign)).body.details.optOuts;

  const campaign = (over: { number?: string | null; channel?: string; mode?: string; account?: TenantPair['a'] } = {}) => {
    const account = over.account ?? pair.a;
    return id(`INSERT INTO broadcasts(account_id,user_id,name,template_name,status,created_at,whatsapp_config_id,channel,number_mode) VALUES($1,$2,'C','t','sending','2026-10-02T09:00:00Z',$3,$4,$5)`,
      [account.accountId, account.users.owner.userId, over.number === undefined ? main : over.number, over.channel ?? 'whatsapp', over.mode ?? null]);
  };
  const person = async (number = main, instagram: string | null = null) => {
    const contact = await id("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'P',$3)", [A, owner.userId, `9199${String(Date.now()).slice(-6)}${String(phones++).padStart(3, '0')}`]);
    const chat = await id('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,channel,instagram_account_id) VALUES($1,$2,$3,$4,$5,$6)',
      [A, owner.userId, contact, instagram ? null : number, instagram ? 'instagram' : 'whatsapp', instagram]);
    return { contact, chat };
  };
  type Person = Awaited<ReturnType<typeof person>>;
  /** A person of a campaign and, unless `inChat` is false, the message in their chat. Returns the message. */
  const send = async (broadcast: string, p: Person, over: { sent?: number; delivered?: number | null; status?: string; variant?: string; number?: string; inChat?: boolean } = {}) => {
    const mid = `cr.${randomUUID()}`, sent = over.sent ?? 0;
    await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,delivered_at,whatsapp_message_id,variant_id,whatsapp_config_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [A, broadcast, p.contact, over.status ?? 'delivered', at(sent), over.delivered === null ? null : at(over.delivered ?? sent), mid, over.variant ?? null, over.number ?? null]);
    return over.inChat === false ? '' : message(p, { mid, at: sent, campaign: broadcast });
  };
  const message = (p: Person, m: { mid?: string; at?: number; campaign?: string; sender?: string; status?: string }) =>
    id(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,status,created_at,message_id,interactive_payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [A, p.chat, m.sender ?? 'bot', 'text', m.status ?? 'delivered', at(m.at ?? 0), m.mid ?? null, m.campaign ? JSON.stringify({ broadcast_id: m.campaign }) : null]);
  const react = (messageId: string, p: Person, emoji: string, actor: 'customer' | 'agent' = 'customer') =>
    q(`INSERT INTO message_reactions(account_id,message_id,conversation_id,actor_type,actor_id,emoji) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (message_id,actor_type,actor_id) DO UPDATE SET emoji=EXCLUDED.emoji`,
      [A, messageId, p.chat, actor, actor === 'customer' ? p.contact : agent.userId, emoji]);
  /** The customer's STOP: the trigger on contacts writes the history, whose time is then set. */
  const optOut = async (p: Person, hours: number, column = 'opted_out_at') => {
    const [{ before }] = await q('SELECT count(*)::int AS before FROM contact_consent_events WHERE contact_id=$1', [p.contact]);
    await q(`UPDATE contacts SET ${column}=$2${column === 'opted_out_at' ? ", opt_out_source='keyword'" : ''} WHERE id=$1`, [p.contact, at(hours)]);
    const written = await q(`UPDATE contact_consent_events SET created_at=$2 WHERE id=(SELECT id FROM contact_consent_events WHERE contact_id=$1 ORDER BY created_at DESC LIMIT 1) RETURNING id`, [p.contact, at(hours)]);
    expect(written).toHaveLength(1);
    return before as number;
  };
  const tag = (name: string, account = pair.a) => id('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3)', [account.accountId, account.users.owner.userId, name]);
  const label = (p: Person, tagId: string) => q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [A, p.contact, tagId]);
  const limit = async (user: FixtureUser, numbers: string[] | null) => {
    await q('DELETE FROM member_channel_grants WHERE account_id=$1 AND user_id=$2', [A, user.userId]);
    await q('DELETE FROM member_channel_scopes WHERE account_id=$1 AND user_id=$2', [A, user.userId]);
    if (!numbers) return;
    await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, user.userId]);
    for (const number of numbers) await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [A, user.userId, number]);
  };

  beforeAll(async () => {
    vi.stubEnv('CAMPAIGN_REPORTS_ENABLED', 'true');
    vi.stubEnv('CUSTOM_ROLES_ENABLED', 'true');
    pair = await createTenantPair({ label: 'campaign-reports' });
    await q("INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,'Asia/Kolkata') ON CONFLICT (account_id) DO UPDATE SET timezone=EXCLUDED.timezone", [pair.a.accountId]);
    A = pair.a.accountId;
    ({ owner, admin, agent, viewer } = pair.a.users);
    main = pair.a.whatsappConfigId;
    second = await id("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'unused','connected')", [A, owner.userId, `73${Date.now()}`]);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('lists when a campaign was paused and by whom, newest first, and since when that is known', async () => {
    const old = await campaign();
    await pauseBroadcast(owner.context, old);
    await q("UPDATE broadcasts SET status='sending' WHERE id=$1", [old]);
    await q("UPDATE broadcasts SET status='paused', pause_reason='payment_issue' WHERE id=$1", [old]);
    const [{ name }] = await q('SELECT full_name AS name FROM profiles WHERE user_id=$1', [owner.userId]);
    const { pauses } = (await details(viewer, old)).body.details;
    expect(pauses.lines.map(({ state, reason, person }) => ({ state, reason, person }))).toEqual([
      { state: 'paused', reason: 'payment_issue', person: null }, { state: 'sending', reason: null, person: null }, { state: 'paused', reason: null, person: name }]);
    expect(pauses.lines.map((line) => line.former)).toEqual([false, false, false]);
    expect(pauses.more).toBe(false);
    // Made before the history: "since". Made after it: everything is known.
    expect(Date.parse(pauses.since!)).toBeGreaterThan(SENT);
    // A member who left: no name can be read, and the page can say why.
    await q('UPDATE broadcast_state_events SET user_id=$2 WHERE broadcast_id=$1 AND user_id IS NOT NULL', [old, pair.b.users.owner.userId]);
    expect((await details(viewer, old)).body.details.pauses.lines.at(-1)).toMatchObject({ state: 'paused', person: null, former: true });
    // Recorded for longer than the lines are kept: known since then only.
    const [{ source }] = await q("SELECT pg_get_functiondef('broadcast_state_history_since'::regproc) AS source");
    try {
      await q("CREATE OR REPLACE FUNCTION broadcast_state_history_since() RETURNS timestamptz LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$SELECT now() - interval '900 days'$$");
      const between = await campaign();
      await q("UPDATE broadcasts SET created_at=now() - interval '500 days' WHERE id=$1", [between]);
      const { since } = (await details(owner, between)).body.details.pauses;
      expect(Math.round((Date.now() - Date.parse(since!)) / 86_400_000)).toBe(400);
    } finally {
      await q(source);
    }
    const fresh = await campaign();
    await q("UPDATE broadcasts SET created_at=now() + interval '1 day' WHERE id=$1", [fresh]);
    expect((await details(owner, fresh)).body.details.pauses).toEqual({ since: null, lines: [], more: false });
    await q(`INSERT INTO broadcast_state_events(account_id,broadcast_id,state) SELECT $1, $2, 'paused' FROM generate_series(1, 101)`, [A, fresh]);
    const many = (await details(owner, fresh)).body.details.pauses;
    expect([many.lines.length, many.more]).toEqual([100, true]);
  });

  it('counts people by the reaction their message has now, and says how many messages are known', async () => {
    const c = await campaign(), other = await campaign();
    const all = await Promise.all(['A', 'A', 'B', 'C', 'D', 'E', 'F'].map(() => person()));
    for (const [i, emoji] of ['👍', '👍', '❤️', '😂', '😮', '🙏', '😡'].entries()) {
      const p = all[i], m = await send(c, p);
      await react(m, p, i === 0 ? '😡' : emoji);
      if (i === 0) await react(m, p, emoji); // changed
      if (i === 1) await react(m, p, '❤️', 'agent');
    }
    const gone = await person(), m = await send(c, gone);
    await react(m, gone, '👍');
    await q('DELETE FROM message_reactions WHERE message_id=$1', [m]);
    // The same person's reaction on another campaign, and on an ordinary message.
    await react(await send(other, all[0], { sent: 1 }), all[0], '❤️');
    await react(await message(all[1], { at: 2 }), all[1], '❤️');
    await send(c, await person(), { inChat: false });
    await send(c, await person(), { status: 'failed' });
    const { reactions } = (await details(owner, c)).body.details;
    expect(reactions).toMatchObject({ people: 7, sent: 9, known: 8 });
    expect(reactions!.top).toHaveLength(5);
    expect(reactions!.top[0]).toEqual({ emoji: '👍', people: 2 });
    expect((await details(owner, other)).body.details.reactions).toEqual({ people: 1, sent: 1, known: 1, top: [{ emoji: '❤️', people: 1 }] });
  });

  it('counts an opt-out within 72 hours of the message, as for a reply', async () => {
    const c = await campaign();
    const cases: [hours: number, over: Parameters<typeof send>[2]][] = [
      [1, {}], [72, {}], [73, { delivered: 2 }], // in time; the last one counts from the delivery
    ];
    const outside: typeof cases = [[73, {}], [-1, {}], [1, { status: 'failed' }]];
    for (const [hours, over] of [...cases, ...outside]) { const p = await person(); await send(c, p, over); await optOut(p, hours); }
    const instagram = await person(); await send(c, instagram); await optOut(instagram, 1, 'instagram_opted_out_at');
    await send(c, await person());
    // Opted in meanwhile, or opted out in an import, a bulk change or by the system.
    const event = (p: Person, state: string, source: string) => q("INSERT INTO contact_consent_events(account_id,contact_id,channel,kind,state,source,created_at) VALUES($1,$2,'whatsapp','marketing',$3,$4,$5)", [A, p.contact, state, source, at(1)]);
    for (const [state, source] of [['opted_in', 'keyword'], ['unknown', 'agent'], ['opted_out', 'import'], ['opted_out', 'bulk'], ['opted_out', 'system']]) { const p = await person(); await send(c, p); await event(p, state, source); }
    expect(await optOuts(c)).toBe(3);
    for (const source of ['keyword', 'agent', 'api']) { const p = await person(); await send(c, p); await event(p, 'opted_out', source); }
    expect(await optOuts(c)).toBe(6);
    // Back in: it happened all the same.
    await q('UPDATE contacts SET opted_out_at=NULL WHERE account_id=$1', [A]);
    expect(await optOuts(c)).toBe(6);
    // Opted out before the history was kept: only the contact says so.
    const early = await person(); await send(c, early); await optOut(early, 5);
    const imported = await person(); await send(c, imported); await optOut(imported, 5);
    await q("UPDATE contacts SET opt_out_source='import' WHERE id=$1", [imported.contact]);
    await q('DELETE FROM contact_consent_events WHERE contact_id=$1', [imported.contact]);
    await q('DELETE FROM contact_consent_events WHERE contact_id=$1', [early.contact]);
    expect(await optOuts(c)).toBe(7);
  });

  it('gives an opt-out after two campaigns to the latest one that reached the person, whoever may see it', async () => {
    const [first, latest, failed, instagram] = [await campaign(), await campaign({ number: second }), await campaign(), await campaign({ channel: 'instagram', number: null })];
    const p = await person();
    await send(first, p); await send(latest, p, { sent: 10 }); await send(failed, p, { sent: 20, status: 'failed' }); await send(instagram, p, { sent: 21 });
    await optOut(p, 24);
    // Sent after the opt-out.
    const later = await campaign(); await send(later, p, { sent: 30 });
    const count = async () => [await optOuts(first), await optOuts(latest), await optOuts(failed), await optOuts(later)];
    expect(await count()).toEqual([0, 1, 0, 0]);
    expect((await details(owner, instagram)).body.details).toMatchObject({ reactions: null, optOuts: null });
    await limit(agent, [main]);
    expect((await details(agent, first)).body.details.optOuts).toBe(0);
    expect((await details(agent, latest)).status).toBe(404);
    await limit(agent, null);
    // The later message fits no more: the first one is the only one left within its 72 hours (delivered late).
    const slow = await person(), a = await campaign(), b = await campaign();
    await send(a, slow, { sent: 0, delivered: 40 }); await send(b, slow, { sent: 10, delivered: null, status: 'sent' });
    await optOut(slow, 90);
    expect([await optOuts(a), await optOuts(b)]).toEqual([1, 0]);
  });

  it('does not count an older opt-out that a merge or an undone link writes down again', async () => {
    const now = (Date.now() - SENT) / HOUR, old = now - 60 * 24;
    const actor = { accountId: A, userId: owner.userId, role: 'owner' as const };
    const events = async (p: Person) => (await q("SELECT created_at AS at FROM contact_consent_events WHERE contact_id=$1 AND channel='whatsapp' AND state='opted_out' ORDER BY created_at", [p.contact])).map((row) => (row.at.getTime() - SENT) / HOUR);
    const sent = async () => { const c = await campaign(), p = await person(); await send(c, p, { sent: now - 2 }); return { c, p }; };
    // The duplicate opted out 60 days ago; the merge gives the contact who got the campaign an event of today.
    const merged = await sent(), duplicate = await person();
    await q("UPDATE contacts SET phone='' WHERE id=$1", [duplicate.contact]);
    await optOut(duplicate, old);
    await mergeContacts(actor, merged.p.contact, duplicate.contact);
    expect((await events(merged.p)).map((hours) => hours > now - 1)).toEqual([false, true]);
    // The statement of an undone contact link (restoreOptOut in identity-link.ts): the old time, an event of today.
    const unlinked = await sent();
    await q("UPDATE contacts SET opted_out_at=$2, opt_out_source='keyword' WHERE id=$1", [unlinked.p.contact, at(old)]);
    expect((await events(unlinked.p)).map((hours) => hours > now - 1)).toEqual([true]);
    expect([await optOuts(merged.c), await optOuts(unlinked.c)]).toEqual([0, 0]);
    // Real ones count, also after opting in again.
    const real = await sent();
    await setWhatsAppConsent(actor, real.p.contact, 'opted_out');
    expect(await optOuts(real.c)).toBe(1);
    await setWhatsAppConsent(actor, real.p.contact, 'opted_in');
    expect(await optOuts(real.c)).toBe(1);
  });

  it('gives an opt-out to a message Meta still holds only once it is delivered', async () => {
    const [first, held] = [await campaign(), await campaign()], p = await person();
    await send(first, p); await send(held, p, { sent: 10, delivered: null, status: 'sent' });
    await q('UPDATE broadcast_recipients SET held_at=sent_at WHERE broadcast_id=$1', [held]);
    await optOut(p, 24);
    const count = async () => [await optOuts(first), await optOuts(held)];
    expect(await count()).toEqual([1, 0]);
    // Held, and they wrote to us meanwhile: still not received.
    await q("UPDATE broadcast_recipients SET status='replied' WHERE broadcast_id=$1", [held]);
    expect(await count()).toEqual([1, 0]);
    await q("UPDATE broadcast_recipients SET status='sent' WHERE broadcast_id=$1", [held]);
    const [{ mid }] = await q('SELECT whatsapp_message_id AS mid FROM broadcast_recipients WHERE broadcast_id=$1', [held]);
    await applyProviderStatus(A, { id: mid, status: 'delivered', timestamp: String(Date.parse(at(12)) / 1000) });
    expect(await count()).toEqual([0, 1]);
  });

  it('gives a line per version that adds up to the campaign, only with the switch on', async () => {
    const c = await campaign();
    const version = (position: number, name: string) => id(`INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name,template_language,template_variables) VALUES($1,$2,$3,$4,'en_US','{}')`, [A, c, position, name]);
    const [a, b] = [await version(0, 'first'), await version(1, 'second')];
    const p = await person();
    await send(c, p, { variant: a, status: 'read' });
    await message(p, { sender: 'customer', at: 3 });
    await send(c, await person(), { variant: a });
    await send(c, await person(), { variant: b, status: 'failed' });
    await send(c, await person());
    const funnel = async (user = owner) => (await ask<{ funnel: CampaignFunnel }>(campaignsRoute, user, `campaigns?broadcast=${c}`)).body.funnel;
    const { versions, totals } = await funnel();
    expect(versions!.map((v) => [v.position, v.templateName, v.recipients, v.sent, v.replied, v.failed])).toEqual([[0, 'first', 2, 2, 1, 0], [1, 'second', 1, 1, 0, 1], [null, null, 1, 1, 0, 0]]);
    for (const key of ['recipients', 'sent', 'delivered', 'read', 'replied', 'clicked', 'failed'] as const)
      expect(versions!.reduce((n, v) => n + v[key], 0), key).toBe(totals[key]);
    const plain = await campaign(); await send(plain, await person());
    expect((await ask<{ funnel: CampaignFunnel }>(campaignsRoute, owner, `campaigns?broadcast=${plain}`)).body.funnel.versions).toBeNull();
    await limit(agent, [second]);
    expect(await funnel(agent)).toMatchObject({ versions: null, broadcasts: [] });
    await limit(agent, null);
    vi.stubEnv('CAMPAIGN_REPORTS_ENABLED', '');
    expect(await funnel()).not.toHaveProperty('versions');
    vi.stubEnv('CAMPAIGN_REPORTS_ENABLED', 'true');
  });

  it('adds messages outside campaigns up by today\'s tags, and to the inbox report', async () => {
    const [vip, fresh, unused] = [await tag('=VIP'), await tag('New'), await tag('Unused')];
    await tag('Foreign', pair.b);
    const account = await id("INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id) VALUES($1,$2,'shop','unused',$3)", [A, `1784${Date.now()}`, owner.userId]);
    const [both, one, none, other, insta] = [await person(), await person(), await person(), await person(second), await person(main, account)];
    await label(both, vip); await label(both, fresh); await label(one, vip); await label(other, vip); await label(insta, fresh);
    const c = await campaign();
    const before = (await byTag(owner)).body.report;
    for (const [p, n] of [[both, 2], [one, 2], [none, 4], [other, 1], [insta, 5]] as const) for (let i = 0; i < n; i++) await message(p, { at: i, sender: i % 2 ? 'agent' : 'bot' });
    // The last day ends at midnight in India, 18:30 UTC: one message before it, one after.
    await message(both, { at: 5 * 24 + 8.49 }); await message(both, { at: 5 * 24 + 8.5 });
    // Not sent, received, a campaign's, or outside the days.
    await message(both, { status: 'failed' }); await message(both, { sender: 'customer' });
    await send(c, both); await message(both, { at: 24 * 10 });
    const { report } = (await byTag(viewer)).body;
    expect(report.messages - before.messages).toBe(15);
    expect(report.customers - before.customers).toBe(5);
    expect(report.untagged.messages - before.untagged.messages).toBe(4);
    expect(report.tags).toEqual([{ id: fresh, name: 'New', messages: 8, customers: 2 }, { id: vip, name: '=VIP', messages: 6, customers: 3 }]);
    expect(report).toMatchObject({ limited: false, more: 0 });
    expect(JSON.stringify(report)).not.toContain(unused);
    for (const filters of [{}, { channel: 'instagram' as const }, { channel: 'whatsapp' as const, whatsappConfigId: main }]) {
      const range = parseRange({ from: '2026-10-01', to: '2026-10-07' }, 'Asia/Kolkata');
      const { sent } = await runAnalytics(owner.context, (tx) => inboxReport(tx, A, range, filters));
      const query = new URLSearchParams(Object.entries({ channel: 'channel' in filters ? filters.channel : '', number: 'whatsappConfigId' in filters ? filters.whatsappConfigId : '' }).filter(([, v]) => v) as [string, string][]);
      expect((await byTag(owner, `${DAYS}&${query}`)).body.report.messages).toBe(sent.total - sent.kinds.campaign);
    }
    // Only the member's channels, and no question about another number.
    await limit(agent, [second]);
    const mine = await byTag(agent);
    expect(mine.body.report).toEqual({ limited: true, messages: 1, customers: 1, untagged: { messages: 0, customers: 0 }, tags: [{ id: vip, name: '=VIP', messages: 1, customers: 1 }], more: 0 });
    expect((await byTag(agent, `${DAYS}&number=${main}`)).status).toBe(403);
    await limit(agent, null);
    const foreign = (await byTag(pair.b.users.owner)).body.report;
    expect(foreign.tags).toEqual([]);
    // At most 90 days.
    expect(await byTag(owner, 'preset=custom&from=2026-07-09&to=2026-10-07')).toMatchObject({ status: 400, body: { code: 'range_too_long', days: 90 } });
    expect((await byTag(owner, 'preset=custom&from=2026-07-10&to=2026-10-07')).status).toBe(200);
  });

  it('a campaign from several numbers is for members who may use all of them', async () => {
    const c = await campaign({ mode: 'split' });
    await send(c, await person(), { number: main }); await send(c, await person(second), { number: second });
    for (const [numbers, status] of [[[main], 404], [[second], 404], [[main, second], 200], [null, 200]] as const) {
      await limit(agent, numbers as string[] | null);
      expect((await details(agent, c)).status, String(numbers?.length)).toBe(status);
    }
    await limit(agent, null);
  });

  it('refuses other workspaces, unknown ids, and custom roles without the second area', async () => {
    const c = await campaign(), theirs = await campaign({ account: pair.b, number: pair.b.whatsappConfigId });
    const hint = async (user: FixtureUser) => {
      const request = await signedRequest(user, 'GET', `/api/broadcasts/${c}/retries`);
      setRouteHeader(request.headers, `/api/broadcasts/${c}/retries`);
      return (await (await callRoute((r: Request) => retriesRoute(r, { params: Promise.resolve({ id: c }) }), request)).json()) as { reports?: boolean };
    };
    const unknown = await details(owner, randomUUID());
    expect(unknown.status).toBe(404);
    expect(await details(owner, theirs)).toEqual(unknown);
    for (const bad of ['', 'x', `${c}'`]) expect((await details(owner, bad)).status).toBe(400);
    expect((await hint(viewer)).reports).toBe(true);
    const areas = { reports: 'viewer', campaigns: 'viewer', contacts: 'viewer' };
    const statuses = async () => [(await details(admin, c)).status, (await byTag(admin)).status];
    const list = async () => (await ask<{ reports?: boolean }>(campaignsRoute, admin, `campaigns?${DAYS}`)).body.reports;
    for (const [access, expected, inList, onPage] of [
      [areas, [200, 200], true, true], [{ ...areas, campaigns: 'none' }, [403, 403], undefined, undefined],
      [{ ...areas, contacts: 'none' }, [200, 403], true, true], [{ ...areas, reports: 'none' }, [403, 403], undefined, undefined],
    ] as const) {
      await setCustomRole(admin, { base: 'viewer', access });
      expect(await statuses(), JSON.stringify(access)).toEqual(expected);
      expect(await list()).toBe(inList);
      expect((await hint(admin)).reports).toBe(onPage);
    }
    await setCustomRole(admin, null);
    for (const value of ['', 'TRUE', '1']) {
      vi.stubEnv('CAMPAIGN_REPORTS_ENABLED', value);
      expect([(await details(owner, c)).status, (await byTag(owner)).status]).toEqual([404, 404]);
      expect(await list()).toBeUndefined();
      expect(await hint(owner)).toEqual({ retried: 0, recovered: 0 });
    }
    // Without a session it is 404 too: the switch comes first.
    for (const [route, path] of [[detailsRoute, 'campaign-details'], [tagsRoute, 'messages-by-tag']] as const) {
      const nobody = () => route(new Request(`http://localhost/api/analytics/${path}?${DAYS}`));
      expect((await callRoute(nobody, new Request('http://localhost'))).status).toBe(404);
      vi.stubEnv('CAMPAIGN_REPORTS_ENABLED', 'true');
      expect((await callRoute(nobody, new Request('http://localhost'))).status).toBe(401);
      vi.stubEnv('CAMPAIGN_REPORTS_ENABLED', '');
    }
    vi.stubEnv('CAMPAIGN_REPORTS_ENABLED', 'true');
  });
});
