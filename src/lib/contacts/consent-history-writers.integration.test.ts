// Wave 7 on PostgreSQL, on the real roles: the history trigger on contacts is always on, so whoever can change a
// contact's consent must also be able to write its contact_consent_events row (v1.1-i). consent-events.integration.test.ts
// covers import, bulk, website chat, flow and member paths; this one covers the role by column matrix, the whole inbound
// job with the v1.1-h workspace settings on WhatsApp and Instagram, and a contact made by the public API. All run with
// an endpoint subscribed to the v1.2-c contact events, whose triggers sit on the same table.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findOrCreateContact } from '@/lib/api/v1/contacts';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { databaseAdmin } from '@/lib/flows/admin-client';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { saveWhatsAppConsentSettings, DEFAULT_WHATSAPP_CONSENT_SETTINGS } from './consent-settings';

const databases = fixtureDatabaseUrls();
const q = async <T = Record<string, string>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
let a: TenantFixture, b: TenantFixture, n = 0, instagramAccount = '';
const phone = () => `9181${String(Date.now()).slice(-5)}${String(++n).padStart(3, '0')}`;
const contact = async () => (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Writer') RETURNING id",
  [a.accountId, a.users.owner.userId, phone()]))[0].id;
const history = async (id: string) => (await q('SELECT channel, kind, state, source FROM contact_consent_events WHERE contact_id=$1 ORDER BY created_at, channel', [id]))
  .map((e) => `${e.channel} ${e.kind} ${e.state} ${e.source}`);
const chat = async (contactId: string, channel: 'whatsapp' | 'instagram') => (await q(
  'INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,$4,$5) RETURNING id',
  [a.accountId, a.users.owner.userId, contactId, channel, channel === 'instagram' ? instagramAccount : null]))[0].id;
/** The customer writes `text`: the stored message and the whole job the webhook queues for it. */
async function says(contactId: string, conversationId: string, text: string): Promise<void> {
  const metaMessageId = `wamid.${randomUUID()}`;
  const [{ id }] = await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
    VALUES($1,$2,'customer','text',$3,$4) RETURNING id`, [a.accountId, conversationId, text, metaMessageId]);
  await processInboundActions({ kind: 'message', accountId: a.accountId, userId: a.users.owner.userId, conversationId, contactId, messageId: id, metaMessageId,
    interactiveReplyId: null, contentType: 'text', contentText: text, wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false });
}

describe.skipIf(!databases)('everyone who can change consent can write its history (wave 7)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'consent-writers' }));
    instagramAccount = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop','test-only',$3,$4) RETURNING id`, [a.accountId, `18${Date.now()}`, ['instagram_business_basic'], a.users.owner.userId]))[0].id;
    await q(`INSERT INTO webhook_endpoints(account_id,url,secret,events,is_active) VALUES($1,'https://hooks.example.com/w7','test-only',$2,true)`,
      [a.accountId, ['contact.created', 'contact.updated']]);
  });
  beforeEach(() => {
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
    vi.stubEnv('CONSENT_STATUS_V2_ENABLED', 'true');
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', 'true');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no network in this test'); }));
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('only the app and worker roles can write contacts at all', async () => {
    expect(await q(`SELECT rolname FROM pg_roles r WHERE rolname LIKE 'bodhinox%' AND (has_any_column_privilege(r.oid,'contacts','UPDATE')
      OR has_any_column_privilege(r.oid,'contacts','INSERT')) ORDER BY 1`)).toEqual([{ rolname: 'bodhinox_app' }, { rolname: 'bodhinox_worker' }]);
  });

  it.each([['app', 'owner'], ['app', 'admin'], ['app', 'agent'], ['worker', 'owner']] as const)('%s role as %s: every consent column, on update and on insert', async (role, member) => {
    const run = <T>(work: Parameters<typeof withTenant<T>>[1]) => role === 'app'
      ? withTenant<T>(a.users[member].context, work, getPrisma())
      : withTenant<T>({ accountId: a.accountId, role: 'owner' }, work, getWorkerPrisma());
    expect(await run((tx) => tx.$queryRaw`SELECT current_user::text AS role`)).toEqual([{ role: `bodhinox_${role}` }]);
    const changed = await contact();
    // The name changes too, so the v1.2-c webhook trigger fires in the same statement.
    await run((tx) => tx.$executeRaw`UPDATE contacts SET name='Changed', opted_out_at=now(), instagram_opted_out_at=now(), sms_opted_out_at=now(),
      privacy_consent_at=now(), privacy_policy_version='v1' WHERE id=${changed}::uuid`);
    const all = ['all privacy opted_in system', 'instagram marketing opted_out system', 'sms marketing opted_out system', 'whatsapp marketing opted_out system'];
    expect((await history(changed)).sort()).toEqual(all);
    const number = phone();
    await run((tx) => tx.$executeRaw`INSERT INTO contacts(account_id,user_id,phone,name,opted_out_at,instagram_opted_out_at,sms_opted_out_at,privacy_consent_at,privacy_policy_version)
      VALUES (${a.accountId}::uuid, ${a.users.owner.userId}::uuid, ${number}, 'New', now(), now(), now(), now(), 'v1')`);
    const [{ id: added }] = await q('SELECT id FROM contacts WHERE account_id=$1 AND phone=$2', [a.accountId, number]);
    expect((await history(added)).sort()).toEqual(all);
    const queued = await q("SELECT payload->>'event' AS event FROM jobs WHERE tenant_id=$1 AND type='webhooks.record_event' AND payload->>'contactId' = ANY($2) ORDER BY 1",
      [a.accountId, [changed, added]]);
    expect(queued.map((job) => job.event)).toEqual(expect.arrayContaining(['contact.created', 'contact.updated']));
  });

  it.each(['whatsapp', 'instagram'] as const)("%s: STOP, START and the workspace's own words through the whole inbound job, for this channel and for every channel", async (channel) => {
    const words = { ...DEFAULT_WHATSAPP_CONSENT_SETTINGS, opt_out_keywords: ['basta'], opt_in_keywords: ['volver'] };
    await saveWhatsAppConsentSettings(a.users.admin.context, words);
    const one = await contact(), oneChat = await chat(one, channel);
    await says(one, oneChat, 'STOP');
    await says(one, oneChat, 'START');
    expect(await history(one)).toEqual([`${channel} marketing opted_out keyword`, `${channel} marketing opted_in keyword`]);

    await saveWhatsAppConsentSettings(a.users.admin.context, { ...words, all_channels: true });
    const every = await contact(), everyChat = await chat(every, channel);
    // The v1.1-h words are WhatsApp's; Instagram keeps its own list, so it uses the built-in ones here.
    await says(every, everyChat, channel === 'whatsapp' ? 'basta' : 'STOP');
    expect(await history(every)).toEqual(['instagram', 'messenger', 'whatsapp'].map((name) => `${name} marketing opted_out keyword`));
    await says(every, everyChat, channel === 'whatsapp' ? 'volver' : 'START');
    expect((await history(every)).slice(3)).toEqual(['instagram', 'messenger', 'whatsapp'].map((name) => `${name} marketing opted_in keyword`));
  });

  it('a contact made by the public API: no history until its first STOP, then one row', async () => {
    const { id, created } = await findOrCreateContact(databaseAdmin(), a.accountId, a.users.owner.userId, { phone: `+${phone()}` }, { enforceLimit: true });
    expect(created).toBe(true);
    expect(await history(id)).toEqual([]);
    await saveWhatsAppConsentSettings(a.users.admin.context, DEFAULT_WHATSAPP_CONSENT_SETTINGS);
    await says(id, await chat(id, 'whatsapp'), 'STOP');
    expect(await history(id)).toEqual(['whatsapp marketing opted_out keyword']);
  });
});
