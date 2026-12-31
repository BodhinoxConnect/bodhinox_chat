// A07 (152) on PostgreSQL: archiving and restoring contacts, one and many, through the real routes; and what brings a contact back: a
// customer's message on every channel (never when blocked, Spam or ignored), a merge with an active contact, an import that updates.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
// More than 10 bulk requests a minute; the limit itself: app/api/contacts/bulk/route.test.ts.
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true, limit: 1, remaining: 1, reset: 0 }) }));

import { POST as archiveRoute } from '@/app/api/contacts/[id]/archive/route';
import { POST as bulkRoute } from '@/app/api/contacts/bulk/route';
import { mergeContacts, previewMerge } from '@/lib/contacts/merge';
import { importContactBatch } from '@/lib/contacts/import';
import { disconnectDatabases } from '@/lib/db/prisma';
import { ingestWebchatMessage, openSession } from '@/lib/webchat/ingest';
import { parsePageUrl } from '@/lib/webchat/page-url';
import { visitorTokenHash } from '@/lib/webchat/visitor-token';
import { encrypt } from '@/lib/whatsapp/encryption';
import { ingestInboundMessage } from '@/lib/whatsapp/ingest';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

const databases = fixtureDatabaseUrls();
const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
const answer = async (response: Response) => ({ status: response.status, body: await response.json() });

describe.skipIf(!databases)('[TEN-01][SEC-03] archived contacts (A07)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  let owner: FixtureUser, agent: FixtureUser, viewer: FixtureUser;
  let instagram = '', widget = '', page = '', sequence = '';
  let n = 0;
  const logs: unknown[] = [];

  type Channel = 'whatsapp' | 'instagram' | 'webchat' | 'messenger';
  const phone = () => `9177${String(Date.now()).slice(-4)}${1000 + ++n}`;
  async function contact(archived = false, t = a): Promise<string> {
    return (await q(`INSERT INTO contacts(account_id,user_id,phone,name,archived_at,archived_by) VALUES($1,$2,$3,'secret-words',$4,$5) RETURNING id::text`,
      [t.accountId, t.users.owner.userId, `+${phone()}`, archived ? '2026-12-01T00:00:00Z' : null, archived ? t.users.agent.userId : null]))[0].id;
  }
  async function chat(contactId: string, channel: Channel = 'whatsapp'): Promise<string> {
    return (await q(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,instagram_account_id,web_widget_id,messenger_page_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id::text`, [a.accountId, owner.userId, contactId, channel, channel === 'whatsapp' ? a.whatsappConfigId : null,
      channel === 'instagram' ? instagram : null, channel === 'webchat' ? widget : null, channel === 'messenger' ? page : null]))[0].id;
  }
  const receive = (contactId: string, conversationId: string, metaMessageId = `wamid.${randomUUID()}`, contentText = 'secret-words') =>
    ingestInboundMessage({ accountId: a.accountId, userId: owner.userId, contactId, conversationId, metaMessageId, contentType: 'text', contentText,
      mediaUrl: null, mediaType: null, interactiveReplyId: null, replyToMessageId: null, createdAt: new Date(), wasContactCreated: false, wasConversationCreated: false });
  const row = async (id: string) => (await q('SELECT archived_at, archived_by::text, updated_at, blocked_at FROM contacts WHERE id=$1', [id]))[0];
  const archived = async (id: string) => (await row(id)).archived_at !== null;
  const audits = (id: string | null) => q(`SELECT user_id::text, action, metadata FROM audit_logs WHERE account_id=$1 AND action LIKE 'contacts.%'
    AND resource_id IS NOT DISTINCT FROM $2 ORDER BY created_at, id`, [a.accountId, id]);
  const subscribe = (contactId: string, status = 'active') => q(`INSERT INTO sequence_subscriptions(account_id,sequence_id,contact_id,status,next_due_at,claimed_at)
    VALUES($1,$2,$3,$4,now()+interval '1 day',$5)`, [a.accountId, sequence, contactId, status, status === 'sending' ? new Date() : null]);
  const subscription = async (contactId: string) => (await q('SELECT status, next_due_at FROM sequence_subscriptions WHERE contact_id=$1', [contactId]))[0];
  const set = async (id: string, body: unknown = { archived: true }, user = agent) =>
    answer(await callRoute(archiveRoute, await signedRequest(user, 'POST', `/api/contacts/${id}/archive`, body), { id }));
  const bulk = async (type: string, contactIds: string[], expected = contactIds.length, user = agent) =>
    answer(await callRoute(bulkRoute, await signedRequest(user, 'POST', '/api/contacts/bulk', { scope: { contactIds }, action: { type }, expected })));

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'archive' }));
    ({ owner, agent, viewer } = a.users);
    instagram = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop',$3,ARRAY['instagram_business_basic'],$4) RETURNING id::text`, [a.accountId, `84${String(Date.now()).slice(-9)}`, encrypt('test-only-ig-token'), owner.userId]))[0].id;
    widget = (await q('INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,$2,$3,$4) RETURNING id::text',
      [a.accountId, 'Archive', `wk_${randomBytes(18).toString('base64url')}`, ['shop.example.com']]))[0].id;
    page = (await q(`INSERT INTO messenger_pages(account_id,page_id,page_name,page_token_enc,connected_by_user_id) VALUES($1,$2,'Archive','test-only',$3) RETURNING id::text`,
      [a.accountId, `85${String(Date.now()).slice(-9)}`, owner.userId]))[0].id;
    sequence = (await q("INSERT INTO sequences(account_id,channel,name,status) VALUES($1,'whatsapp','Care','active') RETURNING id::text", [a.accountId]))[0].id;
    await q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email) VALUES($1,'{"web_chat":true}','{}','archive test','ops@example.invalid')
      ON CONFLICT(account_id) DO UPDATE SET features=EXCLUDED.features`, [a.accountId]);
  }, 120_000);
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });
  beforeEach(async () => {
    vi.stubEnv('CONTACT_ARCHIVE_ENABLED', 'true');
    logs.length = 0;
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(...args); });
    await q("DELETE FROM audit_logs WHERE account_id=$1 AND action LIKE 'contacts.%'", [a.accountId]);
  });
  afterEach(async () => {
    expect(JSON.stringify([logs, await q("SELECT * FROM audit_logs WHERE account_id=$1 AND action LIKE 'contacts.%'", [a.accountId])])).not.toMatch(/secret-words|9177\d{8}/);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('by a member', () => {
    it('an agent archives and restores; sequences end and do not start again; repeating it changes nothing', async () => {
      const id = await contact(), other = await contact(), c = await chat(id);
      await subscribe(id);
      await subscribe(other);
      const first = await set(id);
      expect(first).toMatchObject({ status: 200, body: { contact: { id, archived_by: agent.userId }, sequences_ended: 1 } });
      expect(first.body.contact.archived_at).toBe((await row(id)).archived_at.toISOString());
      expect([(await subscription(id)).status, (await subscription(other)).status]).toEqual(['unsubscribed', 'active']);
      // Again, by somebody else: the first time and person stay.
      const again = await set(id, { archived: true }, owner);
      expect(again.body).toEqual({ contact: first.body.contact, sequences_ended: 0 });
      expect((await q('SELECT status FROM conversations WHERE id=$1', [c]))[0].status).toBe('open');
      expect(await set(id, { archived: false })).toMatchObject({ status: 200, body: { contact: { archived_at: null, archived_by: null }, sequences_ended: 0 } });
      expect(await subscription(id)).toMatchObject({ status: 'unsubscribed', next_due_at: null });
      await set(id, { archived: false });
      expect(await audits(id)).toEqual([
        { user_id: agent.userId, action: 'contacts.archived', metadata: { sequences_ended: 1 } }, { user_id: agent.userId, action: 'contacts.restored', metadata: {} }]);
    });

    it('refuses a viewer, a missing CSRF proof, other bodies and unknown ids, and masks the number for a masked member', async () => {
      const id = await contact();
      expect((await set(id, { archived: true }, viewer)).status).toBe(403);
      expect((await bulk('archive', [id], 1, viewer)).status).toBe(403);
      const bare = await signedRequest(agent, 'POST', `/api/contacts/${id}/archive`, { archived: true });
      for (const name of [...bare.headers.keys()]) if (/csrf/i.test(name)) bare.headers.delete(name);
      expect((await callRoute(archiveRoute, bare, { id })).status).toBe(403);
      for (const body of [{}, { archived: 'true' }, [], null]) expect((await set(id, body)).status).toBe(400);
      for (const unknown of ['abc', randomUUID()]) expect(await set(unknown)).toMatchObject({ status: 404, body: { code: 'not_found' } });
      expect(await archived(id)).toBe(false);
      await q('UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND user_id=$2', [a.accountId, agent.userId]);
      try {
        const { contact: shown } = (await set(id)).body;
        expect(shown.archived_at).not.toBeNull();
        expect(shown.phone).not.toMatch(/9177\d{8}/);
      } finally {
        await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1 AND user_id=$2', [a.accountId, agent.userId]);
      }
    });

    it("another workspace's contact is not found, alone and among own ones", async () => {
      const mine = await contact(), theirs = await contact(false, b), away = await contact(true, b);
      expect((await set(theirs)).status).toBe(404);
      expect((await set(away, { archived: false })).status).toBe(404);
      expect(await bulk('archive', [mine, theirs])).toMatchObject({ status: 409, body: { matched: 1 } });
      expect([await archived(mine), await archived(theirs), await archived(away)]).toEqual([false, false, true]);
    });

    it('archives and restores many, once each, and only the number shown', async () => {
      const ids = [await contact(), await contact(), await contact(true)];
      await subscribe(ids[0]);
      await subscribe(ids[1], 'sending');
      expect(await bulk('archive', ids, 4)).toMatchObject({ status: 409, body: { matched: 3 } });
      expect(await archived(ids[0])).toBe(false);
      expect(await bulk('archive', ids)).toEqual({ status: 200, body: { matched: 3, changed: 2 } });
      expect((await row(ids[2])).archived_at.toISOString()).toBe('2026-12-01T00:00:00.000Z');
      expect(await Promise.all(ids.slice(0, 2).map(async (id) => (await subscription(id)).status))).toEqual(['unsubscribed', 'unsubscribed']);
      expect((await bulk('archive', ids)).body).toEqual({ matched: 3, changed: 0 });
      expect((await bulk('restore', ids)).body).toEqual({ matched: 3, changed: 3 });
      expect(await Promise.all(ids.map(archived))).toEqual([false, false, false]);
      expect((await subscription(ids[0])).status).toBe('unsubscribed');
      expect(await audits(null)).toEqual([
        { user_id: agent.userId, action: 'contacts.archived', metadata: { contacts: 2, sequences_ended: 2 } },
        { user_id: agent.userId, action: 'contacts.restored', metadata: { contacts: 3 } }]);
      // Neither starts a flow or sends a contact webhook.
      expect(await q("SELECT type FROM jobs WHERE tenant_id=$1 AND payload::text LIKE '%'||$2||'%'", [a.accountId, ids[0]])).toEqual([]);
    });

    it('is refused while the switch is off', async () => {
      const id = await contact(), away = await contact(true);
      vi.stubEnv('CONTACT_ARCHIVE_ENABLED', '');
      expect(await set(id)).toMatchObject({ status: 404, body: { code: 'not_found' } });
      expect((await set(away, { archived: false })).status).toBe(404);
      expect((await bulk('archive', [id])).status).toBe(400);
      expect((await bulk('restore', [away])).status).toBe(400);
      expect([await archived(id), await archived(away)]).toEqual([false, true]);
    });
  });

  describe("a customer's message", () => {
    it.each(['whatsapp', 'instagram', 'webchat', 'messenger'] as const)('on %s brings the contact back, with the switch on and off', async (channel) => {
      for (const value of ['true', '']) {
        vi.stubEnv('CONTACT_ARCHIVE_ENABLED', value);
        const id = await contact(true), other = await contact(true);
        await subscribe(id, 'active');
        await receive(id, await chat(id, channel));
        expect(await row(id)).toMatchObject({ archived_at: null, archived_by: null });
        expect(await archived(other)).toBe(true);
        expect(await audits(id)).toEqual([{ user_id: null, action: 'contacts.restored', metadata: { by_message: true } }]);
      }
    });

    it('from the website widget itself brings its visitor back', async () => {
      vi.stubEnv('WEBCHAT_ENABLED', 'true');
      const ref = { accountId: a.accountId, widgetId: widget };
      const opened = await openSession({ ...ref, tokenHash: null, page: parsePageUrl('https://shop.example.com/')!, referrerHost: null });
      const tokenHash = visitorTokenHash(opened.visitorToken!);
      const send = () => ingestWebchatMessage({ ...ref, tokenHash, clientMessageId: randomUUID(), text: 'hello' });
      await send();
      const id = (await q('SELECT contact_id::text AS id FROM web_visitors WHERE token_hash=$1', [tokenHash]))[0].id;
      await set(id);
      await send();
      expect(await archived(id)).toBe(false);
    });

    it('delivered twice brings back once: an archiving in between stays', async () => {
      const id = await contact(true), c = await chat(id), message = `wamid.${randomUUID()}`;
      expect((await receive(id, c, message)).inserted).toBe(true);
      expect(await archived(id)).toBe(false);
      await set(id);
      expect((await receive(id, c, message)).inserted).toBe(false);
      expect(await archived(id)).toBe(true);
    });

    it('does not bring back when blocked, in Spam or ignored by a rule', async () => {
      const blocked = await contact(true), spam = await contact(true), rejected = await contact(true), ignored = await contact(true);
      await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [blocked]);
      await receive(blocked, await chat(blocked));

      vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
      const inSpam = await chat(spam);
      await q("UPDATE conversations SET spam_at=now(),spam_reason='link' WHERE id=$1", [inSpam]);
      await receive(spam, inSpam);
      await q(`INSERT INTO workspace_spam_settings(account_id,detect_links,detect_repeats,blocked_words) VALUES($1,false,false,ARRAY['lottery'])
        ON CONFLICT(account_id) DO UPDATE SET blocked_words=EXCLUDED.blocked_words`, [a.accountId]);
      // The spam rules look at people we know only from their messages.
      await q('UPDATE contacts SET inbound_created_meta_id=$2 WHERE id=$1', [rejected, `wamid.${randomUUID()}`]);
      const caught = await chat(rejected);
      await receive(rejected, caught, undefined, 'lottery');
      expect((await q('SELECT spam_at FROM conversations WHERE id=$1', [caught]))[0].spam_at).not.toBeNull();

      vi.stubEnv('INBOX_RULES_ENABLED', 'true');
      const tag = (await q('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text', [a.accountId, owner.userId, `Ignore ${++n}`]))[0].id;
      await q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [a.accountId, ignored, tag]);
      await q("INSERT INTO inbox_rules(account_id,name,position,enabled,conditions,result) VALUES($1,'Ignore',1,true,$2,'ignore')", [a.accountId, JSON.stringify({ tags_any: [tag] })]);
      await receive(ignored, await chat(ignored));

      expect(await Promise.all([blocked, spam, rejected, ignored].map(archived))).toEqual([true, true, true, true]);
      expect(await q("SELECT id FROM audit_logs WHERE account_id=$1 AND action='contacts.restored'", [a.accountId])).toEqual([]);
    });

    it('while an archiving is under way waits for it and then brings the contact back', async () => {
      const id = await contact(), c = await chat(id);
      const member = await fixtureOwnerPool().connect();
      try {
        await member.query('BEGIN');
        await member.query('SELECT 1 FROM contacts WHERE id=$1 FOR UPDATE', [id]);
        await member.query('UPDATE contacts SET archived_at=now() WHERE id=$1', [id]);
        let saved = false;
        const message = receive(id, c).then(() => { saved = true; });
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(saved).toBe(false);
        await member.query('COMMIT');
        await message;
      } finally {
        await member.query('ROLLBACK').catch(() => undefined);
        member.release();
      }
      expect(await archived(id)).toBe(false);
    });

    it('at the same moment as archiving, one or many: both succeed, and the later one decides', async () => {
      for (let round = 0; round < 8; round++) {
        const ids = [await contact(), await contact()];
        const chats = await Promise.all(ids.map((id) => chat(id)));
        const [done] = await Promise.all([round % 2 ? bulk('archive', ids) : set(ids[0]), ...ids.map((id, i) => receive(id, chats[i]))]);
        expect(done.status).toBe(200);
        for (const id of round % 2 ? ids : ids.slice(0, 1)) {
          // Archived at the end only when the message was saved before the archiving, so nothing after it was missed.
          const steps = (await q(`SELECT action FROM audit_logs WHERE account_id=$1 AND resource_id=$2`, [a.accountId, id])).map((r) => r.action);
          expect(await archived(id)).toBe(!steps.includes('contacts.restored'));
        }
      }
    });
  });

  describe('merge', () => {
    const admin = () => ({ accountId: a.accountId, userId: owner.userId, role: 'owner' as const });
    // Two numbers are never merged.
    const second = async (archived = false) => {
      const id = await contact(archived);
      await q("UPDATE contacts SET phone='' WHERE id=$1", [id]);
      return id;
    };
    it.each([[true, false, false], [false, true, false], [true, true, true], [false, false, false]])('kept archived %s, other archived %s: kept archived %s', async (keep, other, result) => {
      const kept = await contact(keep), merged = await second(other);
      await previewMerge(admin(), kept, merged);
      expect([await archived(kept), await archived(merged)]).toEqual([keep, other]);
      await mergeContacts(admin(), kept, merged);
      expect(await archived(kept)).toBe(result);
      if (!result) expect((await row(kept)).archived_by).toBeNull();
      expect(await row(merged)).toBeUndefined();
    });

    it('a refused merge brings nobody back', async () => {
      const kept = await contact(true), merged = await second();
      const visitor = (id: string) => q('INSERT INTO web_visitors(account_id,web_widget_id,token_hash,contact_id) VALUES($1,$2,$3,$4)', [a.accountId, widget, visitorTokenHash(randomUUID()), id]);
      await visitor(kept);
      await visitor(merged);
      await expect(mergeContacts(admin(), kept, merged)).rejects.toMatchObject({ code: 'identity_conflict' });
      expect(await archived(kept)).toBe(true);
    });
  });

  describe('import', () => {
    const digits = async (id: string) => (await q('SELECT phone_normalized FROM contacts WHERE id=$1', [id]))[0].phone_normalized as string;
    it('brings back with "update existing", also when nothing else changes, and leaves the contact archived without it', async () => {
      const [same, changed, active] = [await contact(true), await contact(true), await contact()];
      const rows = [{ phone: await digits(same) }, { phone: await digits(changed), city: 'Pune' }, { phone: await digits(active) }];
      const ctx = { accountId: a.accountId, userId: agent.userId, role: 'agent' as const };
      expect(await importContactBatch(ctx, { rows })).toMatchObject({ imported: 0, updated: 0, skipped: 3 });
      expect([await archived(same), await archived(changed)]).toEqual([true, true]);
      expect(await importContactBatch(ctx, { rows, updateExisting: true })).toMatchObject({ imported: 0, updated: 2, skipped: 1 });
      expect([await archived(same), await archived(changed)]).toEqual([false, false]);
      expect(await audits(null)).toEqual([{ user_id: agent.userId, action: 'contacts.restored', metadata: { contacts: 2, by_import: true } }]);
    });
  });
});
