// v2.2-f website pop-ups on PostgreSQL: a visitor's click makes a code, the first WhatsApp sender of that code is the lead, the
// opt-in is recorded once and the owner's reply goes out once. Tenancy, roles, limits, replays, contact merge, deletes and
// retention. Meta is never called.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const meta = vi.hoisted(() => ({ text: vi.fn() }));
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()),
  sendTextMessage: (...args: unknown[]) => meta.text(...args),
}));

import { POST as makeCode } from '@/app/api/public/webchat/[key]/popups/[popupId]/code/route';
import { GET as listPublic } from '@/app/api/public/webchat/[key]/popups/route';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { handlePopupCode, popupReplyKey } from './popup-claim';
import { clearPublicPopupsCache, mintPopupCode, newPopupCode, sweepPopupCodes } from './popup-codes';
import { createPopup, deletePopup, getPopup, listPopupLeads, listPopupNumbers, listPopups, updatePopup } from './popup-store';
import type { PopupInput } from './popups';
import { clearWidgetGateCache } from './public-config';

const databases = fixtureDatabaseUrls();
const SITE = 'https://shop.example.com';
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const one = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await q<T>(sql, values))[0];

let a: TenantFixture, b: TenantFixture;
let widgetA = { id: '', key: '' }, widgetB = { id: '', key: '' };
const accountIds: string[] = [];
let ip = 0, phones = 0;

const input = (t: TenantFixture, over: Partial<PopupInput> = {}): PopupInput => ({
  name: 'Offer', kind: 'coupon', enabled: true, whatsapp_config_id: t.whatsappConfigId,
  content: { headline: '10% off', body: '', button_label: '', badge: '10% OFF', fine_print: '', collect_phone: true },
  rules: { pages: { mode: 'all', patterns: [] }, devices: 'all', after_seconds: 5, scroll_percent: null, repeat_days: 7 },
  message_text: 'Hi, my coupon please', reply_text: 'Your code is SAVE10', ...over,
});
const actor = (t: TenantFixture) => ({ accountId: t.accountId, userId: t.users.owner.userId });
const as = <T,>(ctx: TenantContext, fn: Parameters<typeof withTenant<T>>[1]) => withTenant(ctx, fn);

async function widget(t: TenantFixture) {
  const key = `wk_${randomBytes(18).toString('base64url')}`;
  const { id } = await one<{ id: string }>('INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,$2,$3,$4) RETURNING id::text AS id',
    [t.accountId, `P ${randomUUID().slice(0, 8)}`, key, ['shop.example.com']]);
  return { id, key };
}
const popupOn = async (t: TenantFixture, w: { id: string }, over: Partial<PopupInput> = {}) =>
  (await as(t.users.owner.context, (tx) => createPopup(tx, actor(t), w.id, input(t, over)))).popup;
/** A widget of its own with one pop-up, so the ten-per-widget limit never gets in the way. */
async function own(t: TenantFixture, over: Partial<PopupInput> = {}) {
  const w = await widget(t);
  return { w, popup: await popupOn(t, w, over) };
}

const deleteWidget = (w: { id: string }) => q('UPDATE web_widgets SET deleted_at=now() WHERE id=$1', [w.id]);

/** A person whose WhatsApp message just arrived. */
async function person(t: TenantFixture, over: { number?: string; optedOut?: boolean; wrote?: string } = {}) {
  const phone = `+9198${String(Date.now() % 100_000).padStart(5, '0')}${String(phones++).padStart(3, '0')}`;
  const { id: contactId } = await one<{ id: string }>('INSERT INTO contacts(account_id,user_id,name,phone,opted_out_at) VALUES($1,$2,$3,$4,$5) RETURNING id::text AS id',
    [t.accountId, t.users.owner.userId, 'Popup visitor', phone, over.optedOut ? new Date() : null]);
  const { id: conversationId } = await one<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4)
    RETURNING id::text AS id`, [t.accountId, t.users.owner.userId, contactId, over.number ?? t.whatsappConfigId]);
  const metaMessageId = `wamid.popup.${randomUUID()}`;
  const { id: messageId } = await one<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at)
    VALUES($1,$2,'customer','text','hi',$3,now()-$4::interval) RETURNING id::text AS id`, [t.accountId, conversationId, metaMessageId, over.wrote ?? '1 minute']);
  return { contactId, conversationId, messageId, metaMessageId };
}
type Person = Awaited<ReturnType<typeof person>>;
/** The same person writing again: a new message in the same conversation. */
async function writesAgain(t: TenantFixture, who: Person): Promise<Person> {
  const metaMessageId = `wamid.popup.${randomUUID()}`;
  const { id: messageId } = await one<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
    VALUES($1,$2,'customer','text','hi',$3) RETURNING id::text AS id`, [t.accountId, who.conversationId, metaMessageId]);
  return { ...who, messageId, metaMessageId };
}

async function code(t: TenantFixture, popupId: string, over: { expires?: string; phone?: string } = {}) {
  const value = newPopupCode();
  await q("INSERT INTO web_popup_codes(account_id,popup_id,code,typed_phone,expires_at,whatsapp_config_id) VALUES($1,$2,$3,$4,now()+$5::interval,$6)",
    [t.accountId, popupId, value, over.phone ?? null, over.expires ?? '24 hours', t.whatsappConfigId]);
  return value;
}
const claim = (t: TenantFixture, who: Person, value: string, number = t.whatsappConfigId) =>
  handlePopupCode({ accountId: t.accountId, contactId: who.contactId, conversationId: who.conversationId, messageId: who.messageId, whatsappConfigId: number, code: value });
/** The whole inbound job for the message that carries the code. */
const inbound = (t: TenantFixture, who: Person, value: string) => processInboundActions({ kind: 'message', accountId: t.accountId, userId: t.users.owner.userId,
  conversationId: who.conversationId, contactId: who.contactId, messageId: who.messageId, metaMessageId: who.metaMessageId, interactiveReplyId: null, contentType: 'text',
  contentText: `Hi, my coupon please CODE ${value}`, whatsappConfigId: t.whatsappConfigId, wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false });
const row = (value: string) => one('SELECT contact_id::text AS contact_id, conversation_id::text AS conversation_id, claimed_at, duplicate, typed_phone FROM web_popup_codes WHERE code=$1', [value]);
const consents = (contactId: string) => q('SELECT channel, state, source, actor_user_id FROM contact_consent_events WHERE contact_id=$1', [contactId]);
const intents = (key: string) => q<{ status: string }>("SELECT status FROM outbound_intents WHERE idempotency_key LIKE '%' || $1", [key]);

const params = (key: string, popupId = '') => ({ params: Promise.resolve({ key, popupId }) });
const get = (key: string) => listPublic(new Request(`https://app.test/api/public/webchat/${key}/popups`, { headers: { origin: SITE, 'x-forwarded-for': `203.0.113.${ip}` } }), params(key));
const post = (key: string, popupId: string, body: unknown = {}, origin = SITE, from = `203.0.113.${ip}`) =>
  makeCode(new Request(`https://app.test/api/public/webchat/${key}/popups/${popupId}/code`, { method: 'POST', body: JSON.stringify(body),
    headers: { origin, 'content-type': 'text/plain', 'x-forwarded-for': from } }), params(key, popupId));

describe.skipIf(!databases)('website pop-ups on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    vi.stubEnv('WEBCHAT_POPUPS_ENABLED', 'true');
    ({ a, b } = await createTenantPair({ label: 'web-popups' }));
    accountIds.push(a.accountId, b.accountId);
    for (const t of [a, b]) {
      await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
        VALUES ($1, '{"web_chat":true}'::jsonb, '{}'::jsonb, 'web pop-ups test', 'ops@bodhinox.test')
        ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [t.accountId]);
      await q("UPDATE whatsapp_config SET display_phone_number='919800000000' WHERE id=$1", [t.whatsappConfigId]);
    }
    widgetA = await widget(a);
    widgetB = await widget(b);
  });
  beforeEach(() => {
    ip += 1;
    __resetRateLimitForTests();
    clearWidgetGateCache();
    clearPublicPopupsCache();
    meta.text.mockReset().mockImplementation(async () => ({ messageId: `wamid.sent.${randomUUID()}` }));
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (databases) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [accountIds]).catch(() => undefined);
      await q("DELETE FROM auth_rate_limits WHERE key LIKE 'webchat:%'").catch(() => undefined);
      await cleanupTenants(accountIds);
      await closeFixture();
    }
    await disconnectDatabases();
  });

  describe('a click', () => {
    it('stores one code with the path and a valid typed number, and answers the pop-up\'s own number', async () => {
      const { w, popup } = await own(a);
      const response = await post(w.key, popup.id, { path: '/shop?utm=1#x', phone: '+91 98000-11111', number: '+15550000000' });
      expect(response.status).toBe(201);
      const { url } = await response.json();
      expect(url).toMatch(/^https:\/\/wa\.me\/919800000000\?text=/);
      const value = decodeURIComponent(url.split('text=')[1]).replace('Hi, my coupon please CODE ', '');
      expect(await one('SELECT page_path, typed_phone, contact_id, claimed_at, extract(epoch FROM expires_at-created_at)::int AS ttl FROM web_popup_codes WHERE code=$1', [value]))
        .toEqual({ page_path: '/shop', typed_phone: '+919800011111', contact_id: null, claimed_at: null, ttl: 86_400 });
      expect(meta.text).not.toHaveBeenCalled();
      await post(w.key, popup.id, { path: 'javascript:1', phone: 'call me' });
      expect(await q('SELECT page_path, typed_phone FROM web_popup_codes WHERE popup_id=$1 AND code<>$2', [popup.id, value])).toEqual([{ page_path: null, typed_phone: null }]);
    });

    it('a refusal stores nothing: another site, a pop-up of another widget, one that is off, and the eleventh in a minute', async () => {
      const { w, popup } = await own(a);
      const count = async () => (await q('SELECT 1 FROM web_popup_codes WHERE popup_id=$1', [popup.id])).length;
      expect((await post(w.key, popup.id, {}, 'https://evil.test')).status).toBe(403);
      expect((await post(widgetA.key, popup.id)).status).toBe(404);
      expect((await post(widgetB.key, popup.id)).status).toBe(404);
      await as(a.users.owner.context, (tx) => updatePopup(tx, actor(a), w.id, popup.id, { enabled: false }));
      expect((await post(w.key, popup.id)).status).toBe(404);
      expect(await count()).toBe(0);
      await as(a.users.owner.context, (tx) => updatePopup(tx, actor(a), w.id, popup.id, { enabled: true }));
      // From an address of its own, so its ten a minute are all still there.
      const statuses = [];
      for (let i = 0; i < 11; i++) statuses.push((await post(w.key, popup.id, {}, SITE, '198.51.100.77')).status);
      expect(statuses).toEqual([...Array(10).fill(201), 429]);
      expect(await count()).toBe(10);
    });

    it('the widget\'s hourly limit refuses before the row is written', async () => {
      const { w, popup } = await own(a);
      const mint = (limitWidget: () => Promise<void>) => mintPopupCode({ accountId: a.accountId, widgetId: w.id, popupId: popup.id, path: '/', typedPhone: null, limitWidget });
      await expect(mint(async () => { throw new Error('full'); })).rejects.toThrow('full');
      expect(await q('SELECT 1 FROM web_popup_codes WHERE popup_id=$1', [popup.id])).toHaveLength(0);
    });

    it('the list has only enabled pop-ups with a usable number, at most five, in order', async () => {
      const w = await widget(a);
      const made: { id: string }[] = [];
      for (let i = 0; i < 8; i++) made.push(await popupOn(a, w, { name: `P${i}`, content: { ...input(a).content, headline: `H${i}` }, enabled: i !== 1 }));
      await as(a.users.owner.context, (tx) => deletePopup(tx, actor(a), w.id, made[2].id));
      const headlines = async () => { clearPublicPopupsCache(); return (await (await get(w.key)).json()).popups.map((p: { headline: string }) => p.headline); };
      expect(await headlines()).toEqual(['H0', 'H3', 'H4', 'H5', 'H6']);
      await q('UPDATE whatsapp_config SET display_phone_number=NULL WHERE id=$1', [a.whatsappConfigId]);
      try { expect(await headlines()).toEqual([]); }
      finally { await q("UPDATE whatsapp_config SET display_phone_number='919800000000' WHERE id=$1", [a.whatsappConfigId]); }
    });
  });

  describe('the WhatsApp message', () => {
    it('claims the code, records the opt-in once and sends the reply once, also when the job runs again', async () => {
      const { popup } = await own(a);
      const who = await person(a);
      const value = await code(a, popup.id, { phone: '+919800022222' });
      await inbound(a, who, value);
      expect(await row(value)).toMatchObject({ contact_id: who.contactId, conversation_id: who.conversationId, duplicate: false, typed_phone: null, claimed_at: expect.any(Date) });
      expect(await one('SELECT opted_in_at IS NOT NULL AS opted_in, opted_out_at, opt_in_source FROM contacts WHERE id=$1', [who.contactId]))
        .toEqual({ opted_in: true, opted_out_at: null, opt_in_source: null });
      expect(await consents(who.contactId)).toEqual([{ channel: 'whatsapp', state: 'opted_in', source: 'popup', actor_user_id: null }]);
      expect(meta.text).toHaveBeenCalledTimes(1);
      expect(meta.text.mock.calls[0][0]).toMatchObject({ text: 'Your code is SAVE10' });
      expect(await intents(popupReplyKey(popup.id, who.contactId))).toEqual([{ status: 'accepted' }]);
      expect(await q("SELECT 1 FROM messages WHERE conversation_id=$1 AND sender_type='bot'", [who.conversationId])).toHaveLength(1);

      await inbound(a, who, value);
      // Also past the inbound checkpoint, the reply's own intent stops a second send.
      expect(await claim(a, who, value)).toEqual({ handled: true, outcome: 'claimed' });
      expect(meta.text).toHaveBeenCalledTimes(1);
      expect(await consents(who.contactId)).toHaveLength(1);
      expect(await q("SELECT 1 FROM messages WHERE conversation_id=$1 AND sender_type='bot'", [who.conversationId])).toHaveLength(1);
    });

    it('is nobody else\'s, and not valid once expired', async () => {
      const { popup } = await own(a);
      const [first, second] = [await person(a), await person(a)];
      const value = await code(a, popup.id);
      await claim(a, first, value);
      expect(await claim(a, second, value)).toEqual({ handled: false, outcome: 'code_unknown' });
      expect((await row(value)).contact_id).toBe(first.contactId);
      const old = await code(a, popup.id, { expires: '-1 minute' });
      expect(await claim(a, second, old)).toEqual({ handled: false, outcome: 'code_unknown' });
      expect((await row(old)).claimed_at).toBeNull();
      expect(meta.text).toHaveBeenCalledTimes(1);
      expect(await consents(second.contactId)).toEqual([]);
    });

    it('eight people at once: one of them gets it', async () => {
      const { popup } = await own(a);
      const people = await Promise.all(Array.from({ length: 8 }, () => person(a)));
      const value = await code(a, popup.id);
      const results = await Promise.all(people.map((who) => claim(a, who, value)));
      expect(results.filter((result) => result.handled)).toHaveLength(1);
      expect(meta.text).toHaveBeenCalledTimes(1);
    });

    it('a second code of the same pop-up is used up without a second reply; two at once give one reply', async () => {
      const { popup } = await own(a);
      const who = await person(a);
      await claim(a, who, await code(a, popup.id));
      const again = await code(a, popup.id);
      expect(await claim(a, who, again)).toEqual({ handled: false, outcome: 'duplicate' });
      expect(await row(again)).toMatchObject({ duplicate: true, contact_id: who.contactId });
      // The replay of that message stays without a reply.
      expect(await claim(a, who, again)).toEqual({ handled: false, outcome: 'duplicate' });
      expect(meta.text).toHaveBeenCalledTimes(1);
      const other = await person(a);
      const both = await Promise.all([await code(a, popup.id), await code(a, popup.id)].map((value) => claim(a, other, value)));
      expect(both.map((result) => result.outcome).sort()).toEqual(['claimed', 'duplicate']);
      expect(meta.text).toHaveBeenCalledTimes(2);
    });

    it('not on another number of the workspace, nor for a deleted pop-up or widget; a switched-off one still honours its codes', async () => {
      const { w, popup } = await own(a);
      const { id: secondNumber } = await one<{ id: string }>(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,is_default)
        SELECT account_id,user_id,$2,access_token,'connected',false FROM whatsapp_config WHERE id=$1 RETURNING id::text AS id`, [a.whatsappConfigId, `pn-${randomUUID()}`]);
      const who = await person(a);
      const value = await code(a, popup.id), later = await code(a, popup.id);
      expect((await claim(a, who, value, secondNumber)).handled).toBe(false);
      expect((await row(value)).claimed_at).toBeNull();
      await as(a.users.owner.context, (tx) => updatePopup(tx, actor(a), w.id, popup.id, { enabled: false }));
      expect((await claim(a, who, value)).outcome).toBe('claimed');
      await as(a.users.owner.context, (tx) => deletePopup(tx, actor(a), w.id, popup.id));
      expect(await claim(a, await person(a), later)).toEqual({ handled: false, outcome: 'code_unknown' });
      const gone = await own(a);
      const unused = await code(a, gone.popup.id);
      await deleteWidget(gone.w);
      expect(await claim(a, await person(a), unused)).toEqual({ handled: false, outcome: 'code_unknown' });
      expect((await row(unused)).claimed_at).toBeNull();
    });

    it('a code made before the pop-up moved to another number still works on the number its link opened, and only there', async () => {
      const { w, popup } = await own(a);
      const { id: secondNumber } = await one<{ id: string }>(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,is_default,display_phone_number)
        SELECT account_id,user_id,$2,access_token,'connected',false,'919800000001' FROM whatsapp_config WHERE id=$1 RETURNING id::text AS id`, [a.whatsappConfigId, `pn-${randomUUID()}`]);
      const click = async () => decodeURIComponent((await (await post(w.key, popup.id)).json()).url);
      const before = await click();
      await as(a.users.owner.context, (tx) => updatePopup(tx, actor(a), w.id, popup.id, { whatsapp_config_id: secondNumber }));
      const after = await click();
      expect([before, after]).toEqual([expect.stringContaining('wa.me/919800000000?'), expect.stringContaining('wa.me/919800000001?')]);
      const [oldCode, newCode] = [before.slice(-8), after.slice(-8)];
      const who = await person(a);
      expect((await claim(a, who, oldCode, secondNumber)).outcome).toBe('code_unknown');
      expect(await claim(a, who, oldCode)).toEqual({ handled: true, outcome: 'claimed' });
      expect(meta.text).toHaveBeenCalledTimes(1);
      const other = await person(a, { number: secondNumber });
      expect((await claim(a, other, newCode)).outcome).toBe('code_unknown');
      expect((await claim(a, other, newCode, secondNumber)).outcome).toBe('claimed');
      // The other tests expect one number a pop-up can open.
      await q('UPDATE whatsapp_config SET display_phone_number=NULL WHERE id=$1', [secondNumber]);
    });

    it('after ten wrong codes no code of that person is looked up', async () => {
      const { popup } = await own(a);
      const who = await person(a);
      for (let i = 0; i < 10; i++) expect((await claim(a, who, newPopupCode())).outcome).toBe('code_unknown');
      const value = await code(a, popup.id);
      expect(await claim(a, who, value)).toEqual({ handled: false, outcome: 'rate_limited' });
      expect((await row(value)).claimed_at).toBeNull();
    });

    it('someone who opted out stays opted out; with the strongest opt-out setting they get no reply', async () => {
      const { popup } = await own(a);
      const who = await person(a, { optedOut: true });
      const before = await consents(who.contactId);
      expect((await claim(a, who, await code(a, popup.id))).handled).toBe(true);
      expect(await one('SELECT opted_in_at, opted_out_at IS NOT NULL AS out FROM contacts WHERE id=$1', [who.contactId])).toEqual({ opted_in_at: null, out: true });
      expect(await consents(who.contactId)).toEqual(before);
      expect(meta.text).toHaveBeenCalledTimes(1);
      vi.stubEnv('CONSENT_STATUS_V2_ENABLED', 'true');
      await q("INSERT INTO consent_settings(account_id,opt_out_blocks) VALUES($1,'all_automated') ON CONFLICT(account_id) DO UPDATE SET opt_out_blocks='all_automated'", [a.accountId]);
      try {
        expect((await claim(a, await person(a, { optedOut: true }), await code(a, popup.id))).handled).toBe(true);
        expect(meta.text).toHaveBeenCalledTimes(1);
      } finally {
        vi.stubEnv('CONSENT_STATUS_V2_ENABLED', '');
        await q('DELETE FROM consent_settings WHERE account_id=$1', [a.accountId]);
      }
    });

    it('no reply, no error and no retry: outside the 24 hours, a blocked contact, a suspended workspace, a provider refusal', async () => {
      const { popup } = await own(a);
      const late = await person(a, { wrote: '25 hours' });
      expect((await claim(a, late, await code(a, popup.id))).handled).toBe(true);
      const blocked = await person(a);
      await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [blocked.contactId]);
      expect((await claim(a, blocked, await code(a, popup.id))).handled).toBe(true);
      await q(`INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,'basic','suspended') ON CONFLICT(account_id) DO UPDATE SET status='suspended'`, [a.accountId]);
      try { expect((await claim(a, await person(a), await code(a, popup.id))).handled).toBe(true); }
      finally { await q("UPDATE account_subscriptions SET status='active' WHERE account_id=$1", [a.accountId]); }
      expect(meta.text).not.toHaveBeenCalled();
      // WhatsApp itself refuses: one attempt, the claim stands.
      meta.text.mockRejectedValue(new MetaApiError('refused', { code: 131026, httpStatus: 400 }));
      expect((await claim(a, await person(a), await code(a, popup.id))).handled).toBe(true);
      expect(meta.text).toHaveBeenCalledTimes(1);
    });

    it('an unclear send is held for review and never sent again', async () => {
      const { popup } = await own(a);
      const who = await person(a);
      const value = await code(a, popup.id);
      meta.text.mockRejectedValue(new Error('socket hang up'));
      await expect(inbound(a, who, value)).rejects.toThrow();
      expect(await intents(popupReplyKey(popup.id, who.contactId))).toEqual([{ status: 'unknown' }]);
      expect(await one("SELECT status FROM inbound_action_steps WHERE message_id=$1 AND stage='web_popup_reply'", [who.messageId])).toEqual({ status: 'uncertain' });
      meta.text.mockResolvedValue({ messageId: 'wamid.again' });
      await expect(inbound(a, who, value)).rejects.toThrow();
      expect(meta.text).toHaveBeenCalledTimes(1);
    });
  });

  describe('the same text sent again', () => {
    const sentAgain = async (popupId: string, who: Person, value: string) => {
      meta.text.mockClear();
      const again = await writesAgain(a, who);
      const before = await one('SELECT last_message_text, last_message_at FROM conversations WHERE id=$1', [who.conversationId]);
      await inbound(a, again, value);
      expect(await claim(a, again, value)).toEqual({ handled: false, outcome: 'duplicate' });
      expect(meta.text).not.toHaveBeenCalled();
      expect(await q("SELECT 1 FROM inbound_action_steps WHERE message_id=$1 AND (stage='web_popup_reply' OR status='uncertain')", [again.messageId])).toEqual([]);
      expect(await one('SELECT last_message_text, last_message_at FROM conversations WHERE id=$1', [who.conversationId])).toEqual(before);
      expect(await intents(popupReplyKey(popupId, who.contactId))).toHaveLength(1);
      // Not a wrong code: the sender's other codes still work.
      for (let i = 0; i < 10; i++) expect((await claim(a, again, value)).outcome).toBe('duplicate');
    };

    it.each([
      ['answered', 'accepted', undefined],
      ['refused by WhatsApp', 'failed', new MetaApiError('refused', { code: 131026, httpStatus: 400 })],
      ['held for review', 'unknown', new Error('socket hang up')],
    ])('is ordinary text once the first reply was %s: no second send, nothing more to review', async (_name, status, error) => {
      const { popup } = await own(a);
      const who = await person(a);
      const value = await code(a, popup.id);
      if (error) meta.text.mockRejectedValueOnce(error);
      if (status === 'unknown') await expect(inbound(a, who, value)).rejects.toThrow();
      else await inbound(a, who, value);
      expect(await intents(popupReplyKey(popup.id, who.contactId))).toEqual([{ status }]);
      await sentAgain(popup.id, who, value);
    });
  });

  describe('[SEC-01] tenancy and roles', () => {
    it('another workspace cannot list, read, change or delete a pop-up, nor claim its code', async () => {
      const { w, popup } = await own(a);
      const value = await code(a, popup.id);
      const asB = b.users.owner.context;
      const notFound = { code: 'not_found' };
      await expect(as(asB, (tx) => listPopups(tx, b.accountId, w.id))).rejects.toMatchObject(notFound);
      await expect(as(asB, (tx) => getPopup(tx, b.accountId, w.id, popup.id))).rejects.toMatchObject(notFound);
      await expect(as(asB, (tx) => updatePopup(tx, actor(b), w.id, popup.id, { enabled: false }))).rejects.toMatchObject(notFound);
      await expect(as(asB, (tx) => deletePopup(tx, actor(b), w.id, popup.id))).rejects.toMatchObject(notFound);
      await expect(as(asB, (tx) => createPopup(tx, actor(b), widgetB.id, input(a)))).rejects.toMatchObject({ code: 'number_not_found' });
      // Even with the other workspace's id in the query, the row-level policy hides every row.
      expect(await as(asB, (tx) => tx.$queryRaw`SELECT id FROM web_popups WHERE account_id=${a.accountId}::uuid`)).toEqual([]);
      expect(await as(asB, (tx) => tx.$queryRaw`SELECT id FROM web_popup_codes WHERE account_id=${a.accountId}::uuid`)).toEqual([]);
      expect(await as(asB, (tx) => tx.$executeRaw`UPDATE web_popups SET enabled=false WHERE id=${popup.id}::uuid`)).toBe(0);
      expect(await claim(b, await person(b), value)).toEqual({ handled: false, outcome: 'code_unknown' });
      expect((await row(value)).claimed_at).toBeNull();
    });

    it('agents and viewers write no pop-up and read no code; nobody writes codes from the app', async () => {
      const { w, popup } = await own(a);
      await code(a, popup.id, { phone: '+919800033333' });
      for (const role of ['agent', 'viewer'] as const) {
        const ctx = a.users[role].context;
        expect(await as(ctx, (tx) => listPopupLeads(tx, a.accountId, popup.id))).toEqual([]);
        expect(await as(ctx, (tx) => tx.$executeRaw`UPDATE web_popups SET enabled=false WHERE id=${popup.id}::uuid`)).toBe(0);
        await expect(as(ctx, (tx) => createPopup(tx, { accountId: a.accountId, userId: a.users[role].userId }, w.id, input(a)))).rejects.toThrow();
      }
      const admin = a.users.owner.context;
      expect(await as(admin, (tx) => listPopupLeads(tx, a.accountId, popup.id))).toMatchObject([{ status: 'waiting', typed_phone: '+919800033333', contact_id: null }]);
      await expect(as(admin, (tx) => tx.$executeRaw`INSERT INTO web_popup_codes(account_id,popup_id,whatsapp_config_id,code,expires_at)
        VALUES(${a.accountId}::uuid,${popup.id}::uuid,${a.whatsappConfigId}::uuid,'ABCD2345',now())`)).rejects.toThrow('permission denied');
      await expect(as(admin, (tx) => tx.$executeRaw`UPDATE web_popup_codes SET claimed_at=now() WHERE popup_id=${popup.id}::uuid`)).rejects.toThrow();
    });

    it('ten per widget, usable numbers only, and an audit row without any text', async () => {
      const w = await widget(a);
      const made = await popupOn(a, w);
      for (let i = 1; i < 10; i++) await popupOn(a, w);
      await expect(popupOn(a, w)).rejects.toMatchObject({ code: 'popup_limit' });
      expect(await as(a.users.owner.context, (tx) => listPopupNumbers(tx, a.accountId))).toEqual([{ id: a.whatsappConfigId, phone: '+919800000000' }]);
      await as(a.users.owner.context, (tx) => updatePopup(tx, actor(a), w.id, made.id, { reply_text: 'Changed SECRET', position: 0 }));
      const audits = await q<{ action: string; metadata: unknown }>('SELECT action, metadata FROM audit_logs WHERE resource_id=$1 ORDER BY created_at', [made.id]);
      expect(audits).toEqual([{ action: 'webchat.popup_created', metadata: { widget_id: w.id, enabled: true } },
        { action: 'webchat.popup_updated', metadata: { widget_id: w.id, fields: ['reply_text'], enabled: true } }]);
    });
  });

  describe('later', () => {
    const merge = (keep: string, gone: string) => as(a.users.owner.context, (tx) => tx.$queryRaw<{ result: { error?: string } }[]>`SELECT crm_merge_contacts(${keep}::uuid, ${gone}::uuid, true) AS result`);

    it('a contact merge moves the claims, also when both had one of the same pop-up', async () => {
      const { popup } = await own(a);
      const [keep, gone] = [await person(a), await person(a)];
      const [first, second] = [await code(a, popup.id), await code(a, popup.id)];
      await claim(a, keep, first);
      await claim(a, gone, second);
      // Two different numbers are never merged: the second contact has none on file.
      await q("UPDATE contacts SET phone='' WHERE id=$1", [gone.contactId]);
      expect((await merge(keep.contactId, gone.contactId))[0].result.error).toBeUndefined();
      expect([(await row(first)).contact_id, (await row(second)).contact_id]).toEqual([keep.contactId, keep.contactId]);
    });

    it('deleting the contact unlinks the code, which stays used; deleting the widget removes everything', async () => {
      const { w, popup } = await own(a);
      const who = await person(a);
      const value = await code(a, popup.id);
      await claim(a, who, value);
      await q('DELETE FROM contacts WHERE id=$1', [who.contactId]);
      expect(await row(value)).toMatchObject({ contact_id: null, claimed_at: expect.any(Date) });
      expect((await claim(a, await person(a), value)).handled).toBe(false);
      await q('DELETE FROM web_widgets WHERE id=$1', [w.id]);
      expect(await row(value)).toBeUndefined();
    });

    it('erasing a contact clears their number from the codes nobody sent, not another number or another workspace\'s', async () => {
      const [mine, theirs] = [await own(a), await own(b)];
      const who = await person(a);
      const { phone } = await one<{ phone: string }>('SELECT phone FROM contacts WHERE id=$1', [who.contactId]);
      const typed = await code(a, mine.popup.id, { phone }), old = await code(a, mine.popup.id, { phone, expires: '-2 days' });
      const longer = await code(a, mine.popup.id, { phone: `${phone}1` }), foreign = await code(b, theirs.popup.id, { phone });
      expect(await runContactErasure(a.accountId, { contactId: who.contactId, requestedBy: a.users.owner.userId })).toMatchObject({ popupPhones: 2, contacts: 1 });
      expect([(await row(typed)).typed_phone, (await row(old)).typed_phone]).toEqual([null, null]);
      expect([(await row(longer)).typed_phone, (await row(foreign)).typed_phone]).toEqual([`${phone}1`, phone]);
    });

    it('retention removes unclaimed codes 30 days after they expired, never a claimed one or another workspace\'s', async () => {
      const [mine, theirs] = [await own(a), await own(b)];
      const old = await code(a, mine.popup.id, { expires: '-31 days' }), recent = await code(a, mine.popup.id, { expires: '-29 days' });
      const used = await code(a, mine.popup.id), foreign = await code(b, theirs.popup.id, { expires: '-31 days' });
      await claim(a, await person(a), used);
      await q("UPDATE web_popup_codes SET expires_at=now()-interval '60 days' WHERE code=$1", [used]);
      expect(await withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => sweepPopupCodes(tx, a.accountId, 30, 500), getWorkerPrisma())).toBe(1);
      expect(await row(old)).toBeUndefined();
      for (const value of [recent, used, foreign]) expect(await row(value)).toBeDefined();
    });
  });
});
