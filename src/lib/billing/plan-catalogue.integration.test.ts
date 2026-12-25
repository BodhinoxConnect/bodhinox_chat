// The pricing-page plan catalogue (migration 20261216000000_plan_catalogue_pricing) on PostgreSQL:
// the per-item limit gates at their real write paths, tenancy of the counts, version pinning of
// existing subscribers, and the new add-on kinds raising a limit only inside their window.
import { randomInt, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { buildQuery } from '@/lib/data/builder';
import { executeQuery } from '@/lib/repositories/crm';
import { createSequence } from '@/lib/sequences/store';
import { createLocation, updateLocation } from '@/lib/appointments/config';
import { createCustomField } from '@/lib/contacts/custom-fields';
import { createForm, duplicateForm } from '@/lib/whatsapp/forms/service';
import { archiveProduct, duplicateProduct, upsertProduct } from '@/lib/commerce/catalogue/products';
import { createAgent } from '@/lib/ai/agents';
import { createWidget } from '@/lib/webchat/widgets';
import { createVoiceLine } from '@/lib/voice/lines';
import { getEntitlements, PlanLimitError } from './entitlements';
import { FEATURES } from './entitlements-catalogue';
import type { ItemLimit } from './limits';
import { currentUsage } from './usage';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), PINNED = randomUUID(), LIVE = randomUUID(), ADDON = randomUUID();
const users = { A: randomUUID(), B: randomUUID(), PINNED: randomUUID(), LIVE: randomUUID(), ADDON: randomUUID() };
const plan = `cat_${randomUUID().slice(0, 8)}`;
const ctxA: TenantContext = { accountId: A, userId: users.A, role: 'owner' };
const NOTE = 'Pricing page catalogue (migration 20261216000000_plan_catalogue_pricing)';
let owner: pg.Client;

const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await owner.query(sql, args)).rows as T[];
const n = async (sql: string, args: unknown[]) => (await q<{ n: number }>(sql, args))[0].n;
/** Resolves to 'refused' for a 402 plan_limit refusal, else rethrows. */
const outcome = (work: Promise<unknown>) => work.then(() => 'created', (error) => {
  if (error instanceof PlanLimitError) { expect(error.status).toBe(402); return 'refused'; }
  if (error?.code === 'plan_limit') return 'refused';
  throw error;
});

/** Per key: create through the real write path, seed a row directly, and count what the workspace keeps. */
const CASES: Record<ItemLimit, { create: (i: number) => Promise<unknown>; seed: (account: string, user: string, i: number) => Promise<unknown>; table: string; kept: string }> = {
  sequences: {
    create: (i) => createSequence(ctxA, `Seq ${i}`, 'whatsapp'),
    seed: (a, _u, i) => q("INSERT INTO sequences(account_id,channel,name) VALUES($1,'whatsapp',$2)", [a, `Seed seq ${i}`]),
    table: 'sequences', kept: "status<>'archived'",
  },
  pipelines: {
    create: async (i) => buildQuery('pipelines', (spec) => executeQuery(spec, ctxA, true)).insert({ account_id: A, user_id: users.A, name: `Pipe ${i}` }).select('id')
      .then(({ error }) => { if (error) throw Object.assign(new Error(error.message), { code: error.code }); }),
    seed: (a, u, i) => q('INSERT INTO pipelines(account_id,user_id,name) VALUES($1,$2,$3)', [a, u, `Seed pipe ${i}`]),
    table: 'pipelines', kept: 'true',
  },
  appointment_locations: {
    create: (i) => withTenant(ctxA, (tx) => createLocation(tx, A, users.A, { name: `Place ${i}`, timezone: 'Asia/Kolkata' })),
    seed: (a, _u, i) => q("INSERT INTO appointment_locations(account_id,name,timezone) VALUES($1,$2,'Asia/Kolkata')", [a, `Seed place ${i}`]),
    table: 'appointment_locations', kept: 'archived_at IS NULL',
  },
  custom_fields: {
    create: (i) => createCustomField(ctxA, { name: `Field ${i}`, type: 'text' }),
    seed: (a, u, i) => q('INSERT INTO custom_fields(account_id,user_id,field_name) VALUES($1,$2,$3)', [a, u, `Seed field ${i}`]),
    table: 'custom_fields', kept: 'true',
  },
  whatsapp_forms: {
    create: (i) => createForm(ctxA, { name: `Form ${i}`, category: 'OTHER' }),
    seed: (a, u, i) => q("INSERT INTO whatsapp_forms(account_id,user_id,name,category,definition) VALUES($1,$2,$3,'OTHER','{}')", [a, u, `Seed form ${i}`]),
    table: 'whatsapp_forms', kept: 'true',
  },
  products: {
    create: (i) => withTenant(ctxA, (tx) => upsertProduct(tx, A, users.A, null, { name: `Product ${i}` })),
    seed: (a, _u, i) => q('INSERT INTO shop_products(account_id,name,slug) VALUES($1,$2,$3)', [a, `Seed product ${i}`, `seed-product-${i}-${randomUUID().slice(0, 6)}`]),
    table: 'shop_products', kept: "status<>'archived'",
  },
  ai_agents: {
    create: (i) => createAgent(ctxA, { name: `Agent ${i}` } as Parameters<typeof createAgent>[1]),
    seed: (a, _u, i) => q('INSERT INTO ai_agents(account_id,name,position) VALUES($1,$2,$3)', [a, `Seed agent ${i}`, 100 + i]),
    table: 'ai_agents', kept: 'true',
  },
  web_widgets: {
    create: (i) => withTenant(ctxA, (tx) => createWidget(tx, { accountId: A, userId: users.A }, { name: `Widget ${i}`, allowed_domains: [] })),
    seed: (a, _u, i) => q('INSERT INTO web_widgets(account_id,name,public_key) VALUES($1,$2,$3)',
      [a, `Seed widget ${i}`, `wk_${randomUUID().replace(/-/g, '').slice(0, 24)}`]),
    table: 'web_widgets', kept: 'deleted_at IS NULL',
  },
  voice_lines: {
    create: (i) => createVoiceLine({ accountId: A, userId: users.A }, { label: `Line ${i}`, phoneNumber: lineNumber() }),
    seed: (a, _u, i) => q('INSERT INTO voice_lines(account_id,label,phone_number) VALUES($1,$2,$3)', [a, `Seed line ${i}`, lineNumber()]),
    table: 'voice_lines', kept: 'deleted_at IS NULL',
  },
};
/** A number no other test row has: a live line's number is unique across workspaces. */
function lineNumber() { return `9${randomInt(10 ** 11, 10 ** 12)}`; }
const KEYS = Object.keys(CASES) as ItemLimit[];
const kept = (key: ItemLimit, account: string) => n(`SELECT count(*)::int AS n FROM ${CASES[key].table} WHERE account_id=$1 AND ${CASES[key].kept}`, [account]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('pricing-page plan catalogue on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q<{ name: string }>('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    const ids = Object.values(users);
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Catalogue test', 'test-only-hash' FROM unnest($1::uuid[]) x", [ids]);
    const accounts: [string, string][] = [[A, users.A], [B, users.B], [PINNED, users.PINNED], [LIVE, users.LIVE], [ADDON, users.ADDON]];
    for (const [account, user] of accounts) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Catalogue',$2)", [account, user]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, user]);
    }
    // A has a limit of 2 on every per-item key (3 for AI agents: the default agent counts); B has no subscription (unlimited).
    await q("INSERT INTO plans(id,name,features,limits) VALUES($1,'Catalogue test',$2,$3)", [plan,
      JSON.stringify(Object.fromEntries(FEATURES.map((f) => [f, true]))),
      JSON.stringify({ ...Object.fromEntries(KEYS.map((k) => [k, 2])), ai_agents: 3, instagram_accounts: 1, appointment_staff: 1, storage_bytes: 100 })]);
    await q("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active'),($3,$2,'active')", [A, plan, ADDON]);
  });

  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B, PINNED, LIVE, ADDON]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [Object.values(users)]);
      await q('DELETE FROM plans WHERE id=$1', [plan]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it.each(KEYS)('%s: the next item past the limit is refused with 402, existing items are kept, other workspaces never count', async (key) => {
    const c = CASES[key];
    // Another workspace holding more than A's whole limit changes nothing for A.
    for (let i = 0; i < 4; i++) await c.seed(B, users.B, i);
    // Two creates fill the limit (ai_agents: the default agent, made with the first, plus two fill its limit of 3).
    const results: string[] = [];
    for (let i = 0; i < 3; i++) results.push(await outcome(c.create(i)));
    expect(results).toEqual(['created', 'created', 'refused']);
    const limit = key === 'ai_agents' ? 3 : 2;
    expect(await kept(key, A)).toBe(limit);
    // A workspace already over a lowered limit keeps everything; only additions are refused.
    await c.seed(A, users.A, 99);
    expect(await outcome(c.create(9))).toBe('refused');
    expect(await kept(key, A)).toBe(limit + 1);
    expect(await kept(key, B)).toBe(4);
    // The usage meter counts the same items.
    expect((await withTenant(ctxA, (tx) => currentUsage(tx, A)))[key]).toBe(limit + 1);
    expect((await q<{ v: string }>('SELECT crm_platform_usage_value($1,$2)::text AS v', [A, key]))[0].v).toBe(String(limit + 1));
  });

  it('restoring an archived location or product, or copying a form or product, is an addition too', async () => {
    const [location] = await q<{ id: string }>("INSERT INTO appointment_locations(account_id,name,timezone,archived_at) VALUES($1,'Old place','Asia/Kolkata',now()) RETURNING id", [A]);
    await expect(withTenant(ctxA, (tx) => updateLocation(tx, A, users.A, location.id, { archived: false }))).rejects.toBeInstanceOf(PlanLimitError);
    // Archiving two frees a place (3 -> 1 kept), so the old one can come back; then the next restore is refused again.
    const live = await q<{ id: string }>('SELECT id FROM appointment_locations WHERE account_id=$1 AND archived_at IS NULL ORDER BY created_at LIMIT 2', [A]);
    for (const row of live) await withTenant(ctxA, (tx) => updateLocation(tx, A, users.A, row.id, { archived: true }));
    await withTenant(ctxA, (tx) => updateLocation(tx, A, users.A, live[0].id, { name: 'Renamed while archived' }));
    expect(await outcome(withTenant(ctxA, (tx) => updateLocation(tx, A, users.A, location.id, { archived: false })))).toBe('created');
    expect(await outcome(withTenant(ctxA, (tx) => updateLocation(tx, A, users.A, live[0].id, { archived: false })))).toBe('refused');
    expect(await kept('appointment_locations', A)).toBe(2);

    const [product] = await q<{ id: string }>("SELECT id FROM shop_products WHERE account_id=$1 AND status<>'archived' LIMIT 1", [A]);
    expect(await outcome(withTenant(ctxA, (tx) => duplicateProduct(tx, A, users.A, product.id)))).toBe('refused');
    await withTenant(ctxA, (tx) => archiveProduct(tx, A, users.A, product.id, true));
    await withTenant(ctxA, (tx) => archiveProduct(tx, A, users.A, product.id, true)); // archiving is never refused
    expect(await outcome(withTenant(ctxA, (tx) => archiveProduct(tx, A, users.A, product.id, false)))).toBe('refused');
    const [form] = await q<{ id: string }>('SELECT id FROM whatsapp_forms WHERE account_id=$1 LIMIT 1', [A]);
    expect(await outcome(duplicateForm(ctxA, form.id))).toBe('refused');
  });

  it('a subscription pinned before the new versions keeps its old terms; an unpinned one gets the published ones', async () => {
    for (const id of ['basic', 'pro']) {
      const [published] = await q<{ version: number; features: Record<string, unknown>; limits: Record<string, unknown> }>(
        'SELECT version, features, limits FROM plan_versions WHERE plan_id=$1 AND note=$2', [id, NOTE]);
      const [previous] = await q<{ id: string; features: Record<string, unknown>; limits: Record<string, unknown> }>(
        'SELECT id, features, limits FROM plan_versions WHERE plan_id=$1 AND version=$2', [id, published.version - 1]);
      // Every key the pricing page does not set keeps the earlier version's value.
      for (const key of ['messages_monthly', 'monthly_active_contacts', 'integrations', 'ai_tokens_monthly'])
        expect(published.limits[key], `${id}.${key}`).toEqual(previous.limits[key]);
      expect(published.features).toEqual(id === 'basic' ? { ...previous.features, click_tracking: true } : previous.features);

      await q('DELETE FROM account_subscriptions WHERE account_id = ANY($1::uuid[])', [[PINNED, LIVE]]);
      await q("INSERT INTO account_subscriptions(account_id,plan_id,status,plan_version_id) VALUES($1,$2,'active',$3)", [PINNED, id, previous.id]);
      await q("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active')", [LIVE, id]);
      const pinned = await withTenant({ accountId: PINNED, userId: users.PINNED, role: 'owner' }, (tx) => getEntitlements(tx, PINNED));
      const live = await withTenant({ accountId: LIVE, userId: users.LIVE, role: 'owner' }, (tx) => getEntitlements(tx, LIVE));
      const value = (v: unknown) => (typeof v === 'number' ? v : null);
      for (const key of ['seats', 'segments', 'lists', 'sequences', 'products', 'contacts'] as const) {
        expect(pinned.limits[key], `${id} pinned ${key}`).toBe(value(previous.limits[key]));
        expect(live.limits[key], `${id} live ${key}`).toBe(value(published.limits[key]));
      }
      expect(pinned.planName).toBe(id === 'basic' ? 'Starter' : 'Growth');
    }
    const [basic] = await q<{ limits: Record<string, unknown> }>('SELECT limits FROM plans WHERE id=$1', ['basic']);
    expect(basic.limits).toMatchObject({ seats: 3, sequences: 2, pipelines: 1, products: 100, storage_bytes: 2147483648, whatsapp_forms: 2 });
    const [pro] = await q<{ limits: Record<string, unknown> }>('SELECT limits FROM plans WHERE id=$1', ['pro']);
    expect(pro.limits).toMatchObject({ seats: 8, contacts: 100000, whatsapp_forms: null, products: 2000, storage_bytes: 10737418240 });
    const [scale] = await q<{ name: string; sort: number; features: Record<string, unknown>; limits: Record<string, unknown> }>(
      "SELECT p.name, p.sort, v.features, v.limits FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=1 WHERE p.id='scale'");
    expect(scale).toMatchObject({ name: 'Scale', sort: 3, limits: { seats: 20, active_flows: 100, ai_agents: 10, segments: null, storage_bytes: 53687091200 } });
    // Version 1 has every feature that existed then (the keys before the feature locks of 20261229000000), plus link_page_plus and
    // link_page, which 20270303100020_link_page_plus_all_plans and 20270309300100_link_page_all_plans added to every earlier version.
    expect(scale.features).toEqual({ ...Object.fromEntries(FEATURES.slice(0, FEATURES.indexOf('broadcasts')).map((f) => [f, true])), link_page_plus: true, link_page: true });
    expect((await q<{ sort: number }>("SELECT sort FROM plans WHERE id='enterprise'"))[0].sort).toBeGreaterThan(3);
  });

  it('Instagram, practitioner and storage add-ons raise their limit only inside their window', async () => {
    const ctx: TenantContext = { accountId: ADDON, userId: users.ADDON, role: 'owner' };
    const limits = async () => (await withTenant(ctx, (tx) => getEntitlements(tx, ADDON))).limits;
    expect(await limits()).toMatchObject({ instagram_accounts: 1, appointment_staff: 1, storage_bytes: 100 });
    await withTenant(ctx, (tx) => tx.$executeRaw`INSERT INTO add_ons(account_id,kind,quantity,status,starts_at,ends_at) VALUES
      (${ADDON}::uuid,'extra_instagram_accounts',2,'active',now() - interval '1 hour',now() + interval '1 hour'),
      (${ADDON}::uuid,'extra_instagram_accounts',5,'active',now() - interval '2 hours',now() - interval '1 hour'),
      (${ADDON}::uuid,'extra_instagram_accounts',7,'active',now() + interval '1 hour',now() + interval '2 hours'),
      (${ADDON}::uuid,'extra_instagram_accounts',11,'pending',now() - interval '1 hour',now() + interval '1 hour'),
      (${ADDON}::uuid,'extra_staff',3,'active',now() - interval '1 hour',now() + interval '1 hour'),
      (${ADDON}::uuid,'extra_storage',10737418240,'active',now() - interval '1 hour',now() + interval '1 hour')`, getWorkerPrisma());
    expect(await limits()).toMatchObject({ instagram_accounts: 3, appointment_staff: 4, storage_bytes: 100 + 10737418240 });
    // Another workspace's add-ons never raise this one's limits, and storage is capped at 1 TiB per row.
    expect((await withTenant(ctxA, (tx) => getEntitlements(tx, A))).limits.instagram_accounts).toBe(1);
    await expect(withTenant(ctx, (tx) => tx.$executeRaw`INSERT INTO add_ons(account_id,kind,quantity,status)
      VALUES (${ADDON}::uuid,'extra_staff',1000001,'active')`, getWorkerPrisma())).rejects.toThrow(/add_ons_quantity_check/);
    await expect(withTenant(ctx, (tx) => tx.$executeRaw`INSERT INTO add_ons(account_id,kind,quantity,status)
      VALUES (${ADDON}::uuid,'extra_storage',1099511627777,'active')`, getWorkerPrisma())).rejects.toThrow(/add_ons_quantity_check/);
    // Once its window ends, the limit falls back.
    expect(await withTenant(ctx, (tx) => tx.$executeRaw`UPDATE add_ons SET starts_at = now() - interval '2 hours', ends_at = now() - interval '1 second'
      WHERE account_id=${ADDON}::uuid AND kind='extra_instagram_accounts' AND quantity=2`, getWorkerPrisma())).toBe(1);
    expect((await limits()).instagram_accounts).toBe(1);
  });
});
