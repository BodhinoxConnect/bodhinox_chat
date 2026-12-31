import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// v1.4-g on PostgreSQL: the choice and the plan feature together decide, who may change it, whose branding a token opens, the campaign
// sender, and that a stored choice does nothing with the switch off. SMTP is a fake transport; nothing leaves this machine.
const mail = vi.hoisted(() => ({ send: vi.fn(), close: vi.fn() }));
vi.mock('@/lib/auth/email', () => ({ authEmailTransport: () => ({ sendMail: mail.send, close: mail.close }), sendAuthEmail: vi.fn() }));

import { PlanLimitError, getEntitlements } from '@/lib/billing/entitlements';
import { FEATURES } from '@/lib/billing/entitlements-catalogue';
import { ForbiddenError } from '@/lib/auth/errors';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { handleEmailSendJob } from './email-jobs';
import { unsubscribeToken } from './email-send';
import { loadPublicShopTx } from './public-shop';
import { brandingForOrderToken, brandingForUnsubscribeToken, saveShopBranding, shopUnbrandedTx } from './shop-branding';
import { getShopSite } from './shop-site';
import { issueSessionTx } from './storefront';
import { deriveStorefrontToken } from './storefront-token';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

type Staff = TenantContext & { userId: string };
const account = randomUUID(), other = randomUUID(), bare = randomUUID(), owner = randomUUID(), admin = randomUUID(), agent = randomUUID(), viewer = randomUUID();
const all = [account, other, bare];
const handle = `brand-${account.slice(0, 8)}`, otherHandle = `brand-${other.slice(0, 8)}`, MEDIA = randomUUID();
const contact = randomUUID(), second = randomUUID(), otherContact = randomUUID(), session = randomUUID(), otherSession = randomUUID(), gone = randomUUID();
const as = (role: TenantContext['role'], userId: string, accountId = account): Staff => ({ accountId, userId, role });
const asAdmin = as('admin', admin), asOther = as('owner', owner, other);
const BRANDED = { unbranded: false, iconUrl: null };
const UNKNOWN_SHOP = { unbranded: true, iconUrl: '/shop-icon.svg' };
let db: pg.Client;

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const work = <T,>(fn: (tx: TenantTransaction) => Promise<T>, accountId = account) => withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());
const allow = (on: boolean, accountId = account) => on
  ? q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email) VALUES ($1, '{"shop_unbranded": true}', '{}', 'shop branding test', 'ops@bodhinox.test')
      ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [accountId])
  : q('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [accountId]);
const stored = async (accountId = account) => (await q<{ hide_branding: boolean }>('SELECT hide_branding FROM shop_storefronts WHERE account_id=$1', [accountId]))[0].hide_branding;
const choose = (on: boolean, accountId = account) => q('UPDATE shop_storefronts SET hide_branding=$2 WHERE account_id=$1', [accountId, on]);
const audits = () => q<{ metadata: object }>("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='commerce.shop_branding_updated' ORDER BY created_at", [account]);
const publicShop = () => work((tx) => loadPublicShopTx(tx, account));
const token = (id: string) => deriveStorefrontToken(id, 1);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('no Bodhinox name on the shop, on PostgreSQL (v1.4-g)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q<{ name: string }>('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Branding', 'test-only-hash' FROM unnest($1::uuid[]) x", [[owner, admin, agent, viewer]]);
    for (const id of all) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Veda account',$2)", [id, owner]);
      await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [id]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, owner]);
    }
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent'),($1,$4,'viewer')", [account, admin, agent, viewer]);
    await q(`INSERT INTO shop_storefronts(account_id,handle,published,template,theme) VALUES($1,$2,true,'wellness',$3::jsonb),($4,$5,true,'wellness','{}')`,
      [account, handle, JSON.stringify({ logo: `media:${MEDIA}` }), other, otherHandle]);
    await q("INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps,checkout_enabled,storefront_title) VALUES($1,'INR',1800,true,'Veda Herbs')", [account]);
    for (const [id, ac, n] of [[contact, account, 1], [otherContact, other, 2], [second, account, 3]] as const)
      await q("INSERT INTO contacts(id,account_id,user_id,name,phone,email) VALUES($1,$2,$3,'Buyer',$4,'buyer@example.com')", [id, ac, owner, `+1415555010${n}`]);
    for (const [sessionId, ac, contactId] of [[session, account, contact], [gone, account, second], [otherSession, other, otherContact]] as const)
      await work((tx) => issueSessionTx(tx, ac, { sessionId, contactId, conversationId: null, whatsappConfigId: null, purpose: 'shop', source: 'shop', orderId: null, ttlHours: 24, createdBy: null }), ac);
  });

  beforeEach(async () => {
    vi.stubEnv('SHOP_WHITE_LABEL_ENABLED', 'true');
    vi.stubEnv('SMTP_URL', 'smtps://test.invalid');
    vi.stubEnv('AUTH_EMAIL_FROM', 'Platform <noreply@example.test>');
    mail.send.mockReset().mockResolvedValue({ accepted: ['x'] });
    for (const id of all) await allow(false, id);
    await q('UPDATE shop_storefronts SET hide_branding=false, published=true WHERE account_id=ANY($1::uuid[])', [all]);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  afterAll(async () => {
    if (db) {
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [all]);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [all]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [all]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[owner, admin, agent, viewer]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('adds the plan key to the database list, off on every plan and without a subscription', async () => {
    expect((await q<{ keys: string[] }>('SELECT crm_plan_feature_keys() AS keys'))[0].keys).toEqual([...FEATURES]);
    expect(await q("SELECT id FROM plans WHERE features ? 'shop_unbranded'")).toEqual([]);
    await q('DELETE FROM account_subscriptions WHERE account_id=$1', [bare]);
    expect((await work((tx) => getEntitlements(tx, bare), bare)).features.shop_unbranded).toBe(false);
    await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [bare]);
  });

  it('is refused without the plan feature, saved and audited with it, and gone again when the plan loses it', async () => {
    await expect(saveShopBranding(asAdmin, true)).rejects.toBeInstanceOf(PlanLimitError);
    expect([await stored(), await audits()]).toEqual([false, []]);
    expect((await getShopSite(asAdmin)).branding).toEqual({ hidden: false, allowed: false });

    await allow(true);
    expect(await saveShopBranding(asAdmin, true)).toEqual({ hidden: true, allowed: true });
    expect([await stored(), await audits()]).toEqual([true, [{ metadata: { hide_branding: true } }]]);
    expect((await publicShop())!.unbranded).toBe(true);
    expect((await getShopSite(as('agent', agent))).branding).toEqual({ hidden: true, allowed: true });

    await allow(false);
    expect(await stored()).toBe(true);
    expect(await publicShop()).not.toHaveProperty('unbranded');
    expect(await brandingForOrderToken(token(session))).toEqual(BRANDED);
    // Showing the name again needs no plan feature.
    expect(await saveShopBranding(asAdmin, false)).toEqual({ hidden: false, allowed: false });
    expect([await stored(), (await audits()).length]).toEqual([false, 2]);
  });

  it('may be changed by admins of this workspace only, and only once the shop exists', async () => {
    for (const id of all) await allow(true, id);
    const direct = (ctx: Staff) => withTenant(ctx, (tx) => tx.$executeRaw`UPDATE shop_storefronts SET hide_branding=true WHERE account_id=${account}::uuid`, getPrisma());
    // An agent may read the shop, so the refusal names the role; a viewer cannot even see it.
    await expect(saveShopBranding(as('agent', agent), true)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(saveShopBranding(as('viewer', viewer), true)).rejects.toMatchObject({ code: 'shop_not_set_up' });
    // Not through the app role's own UPDATE either.
    for (const ctx of [as('agent', agent), as('viewer', viewer)]) expect(await direct(ctx)).toBe(0);
    await expect(saveShopBranding(as('owner', owner, bare), true)).rejects.toMatchObject({ code: 'shop_not_set_up' });
    await saveShopBranding(asOther, true);
    expect(await direct(asOther)).toBe(0);
    expect(await withTenant(asOther, (tx) => tx.$queryRaw`SELECT hide_branding FROM shop_storefronts WHERE account_id=${account}::uuid`, getPrisma())).toEqual([]);
    expect([await stored(), await stored(other)]).toEqual([false, true]);
  });

  it('gives each token its own workspace’s branding, and an unknown, revoked or expired one the plain title and icon', async () => {
    await allow(true); await choose(true);
    const mine = { unbranded: true, iconUrl: `/api/public/store/${handle}/media/${MEDIA}` };
    expect(await brandingForOrderToken(token(session))).toEqual(mine);
    expect(await brandingForUnsubscribeToken(unsubscribeToken(account, contact))).toEqual(mine);
    expect(await brandingForOrderToken(token(otherSession))).toEqual(BRANDED);
    expect(await brandingForUnsubscribeToken(unsubscribeToken(other, otherContact))).toEqual(BRANDED);
    expect(await brandingForOrderToken(token(randomUUID()))).toEqual(UNKNOWN_SHOP);

    expect(await brandingForOrderToken(token(gone))).toEqual(mine);
    await q('UPDATE storefront_sessions SET revoked_at=now() WHERE id=$1', [gone]);
    expect(await brandingForOrderToken(token(gone))).toEqual(UNKNOWN_SHOP);
    await q("UPDATE storefront_sessions SET revoked_at=NULL, created_at=now() - interval '2 days', expires_at=now() - interval '1 day' WHERE id=$1", [gone]);
    expect(await brandingForOrderToken(token(gone))).toEqual(UNKNOWN_SHOP);

    // The logo of an unpublished shop does not load for the public.
    await q('UPDATE shop_storefronts SET published=false WHERE account_id=$1', [account]);
    expect(await brandingForOrderToken(token(session))).toEqual({ unbranded: true, iconUrl: '/shop-icon.svg' });
  });

  it('puts the shop’s name on a campaign without a sender name only when unbranded, and never sends twice', async () => {
    /** The sender on the one email of a new campaign whose job ran twice. */
    const sender = async (senderName: string | null) => {
      const campaignId = randomUUID();
      mail.send.mockClear();
      await q("INSERT INTO shop_marketing_settings(account_id,sender_name,sender_address) VALUES($1,$2,'12 Lake Road') ON CONFLICT (account_id) DO UPDATE SET sender_name=EXCLUDED.sender_name", [account, senderName]);
      await q("INSERT INTO shop_email_prefs(account_id,contact_id,opted_in_at,opt_in_source) VALUES($1,$2,now(),'checkout') ON CONFLICT DO NOTHING", [account, contact]);
      await q("INSERT INTO shop_email_campaigns(id,account_id,name,subject,body,status) VALUES($1,$2,'C','Offers','Hello.','sending')", [campaignId, account]);
      await q("INSERT INTO shop_email_recipients(account_id,campaign_id,contact_id,email,status) VALUES($1,$2,$3,'buyer@example.com','queued')", [account, campaignId, contact]);
      expect(await handleEmailSendJob(account, { campaignId, contactId: contact })).toBe('sent');
      await q("UPDATE shop_email_recipients SET status='queued', settled_at=NULL WHERE campaign_id=$1", [campaignId]);
      expect(await handleEmailSendJob(account, { campaignId, contactId: contact })).toBe('sent');
      expect(mail.send).toHaveBeenCalledTimes(1);
      const sent = mail.send.mock.calls[0][0] as { from: unknown; text: string };
      expect(sent.text).not.toMatch(/Veda Herbs/);
      return sent.from;
    };
    expect(await sender(null)).toBe('noreply@example.test');
    await allow(true); await choose(true);
    expect(await sender(null)).toEqual({ name: 'Veda Herbs', address: 'noreply@example.test' });
    expect(await sender('Asha')).toEqual({ name: 'Asha', address: 'noreply@example.test' });
    vi.stubEnv('SHOP_WHITE_LABEL_ENABLED', '');
    expect(await sender(null)).toBe('noreply@example.test');
  });

  it('does nothing with a stored choice while the switch is off', async () => {
    await allow(true); await choose(true);
    vi.stubEnv('SHOP_WHITE_LABEL_ENABLED', '');
    expect(await work((tx) => shopUnbrandedTx(tx, account))).toBe(false);
    expect(await publicShop()).not.toHaveProperty('unbranded');
    expect(await getShopSite(asAdmin)).not.toHaveProperty('branding');
    expect(await brandingForOrderToken(token(session))).toEqual(BRANDED);
    expect(await brandingForUnsubscribeToken(unsubscribeToken(account, contact))).toEqual(BRANDED);
  });
});
