// Backlog 280: number health, WhatsApp charges, plan and AI credit use and pipeline numbers on the public API, against the real database.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases } from '@/lib/db/prisma';
import { generateApiKey } from '@/lib/api-keys/keys';
import { REPORT_SCOPES } from '@/lib/api-keys/scopes';
import {
  apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture,
} from '@/test/tenancy/fixtures';
import { GET as charges } from './charges/route';
import { GET as health } from './numbers/health/route';
import { GET as pipeline } from './pipelines/[id]/route';
import { GET as pipelines } from './pipelines/route';
import { GET as usage } from './usage/route';

const q = (text: string, values: unknown[] = []) => fixtureOwnerPool().query(text, values);
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

describe.skipIf(!fixtureDatabaseUrls())('public API account reports (backlog 280)', () => {
  let a: TenantFixture, b: TenantFixture;
  const fetchSpy = vi.fn(async () => { throw new Error('no network'); });
  const key = async (t: TenantFixture, scopes: readonly string[], createdBy: string | null = t.users.owner.userId) => {
    const made = generateApiKey();
    await q("INSERT INTO api_keys(account_id,created_by,name,key_prefix,key_hash,scopes) VALUES($1,$2,'b280',$3,$4,$5)",
      [t.accountId, createdBy, made.prefix, made.hash, [...scopes]]);
    return made.plaintext;
  };
  const all = (secret: string, id = a.ids.pipelines) => ({
    health: () => health(apiKeyRequest(secret, 'GET', '/api/v1/numbers/health')),
    charges: (query = '') => charges(apiKeyRequest(secret, 'GET', `/api/v1/charges${query}`)),
    usage: () => usage(apiKeyRequest(secret, 'GET', '/api/v1/usage')),
    pipelines: () => pipelines(apiKeyRequest(secret, 'GET', '/api/v1/pipelines')),
    pipeline: () => pipeline(apiKeyRequest(secret, 'GET', `/api/v1/pipelines/${id}`), { params: Promise.resolve({ id }) }),
  });
  const statuses = async (secret: string) => {
    const calls = all(secret), out: Record<string, number> = {};
    for (const [name, run] of Object.entries(calls)) out[name] = (await run()).status;
    return out;
  };

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'b280' }));
    for (const [t, cost, tier] of [[a, 12.5, 'TIER_10K'], [b, 999, 'TIER_UNLIMITED']] as const) {
      await q("UPDATE whatsapp_config SET waba_id=$2, status='connected', quality_rating='YELLOW', messaging_limit_tier=$3, health_checked_at=now() WHERE id=$1",
        [t.whatsappConfigId, `9${String(t === a ? 1 : 2)}${Date.now()}`, tier]);
      const waba = (await q('SELECT waba_id FROM whatsapp_config WHERE id=$1', [t.whatsappConfigId])).rows[0].waba_id;
      await q('INSERT INTO whatsapp_cost_reads(account_id,waba_id,day,complete,known,own_numbers_only) VALUES($1,$2,$3,true,true,false)', [t.accountId, waba, ago(3)]);
      await q(`INSERT INTO whatsapp_message_costs(account_id,waba_id,day,category,pricing_type,country,volume,cost,currency)
        VALUES($1,$2,$3,'marketing','regular','IN',10,$4,'INR')`, [t.accountId, waba, ago(3), cost]);
    }
    await q("UPDATE deals SET value=500, currency='INR' WHERE id=$1", [a.ids.deals]);
    await q("INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,title,value,currency,status,closed_at) VALUES($1,$2,$3,$4,'secret title',70,'USD','won',now())",
      [a.accountId, a.users.owner.userId, a.ids.pipelines, a.ids.pipeline_stages]);
  }, 60_000);
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubEnv('API_V1_REPORTS_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', 'true');
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    vi.unstubAllGlobals();
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('switch off: every route is a 404, also for a key with the scopes; charges also follow the spend report', async () => {
    const secret = await key(a, REPORT_SCOPES);
    vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', '');
    expect(await statuses(secret)).toEqual({ health: 200, charges: 404, usage: 200, pipelines: 200, pipeline: 200 });
    vi.stubEnv('API_V1_REPORTS_ENABLED', '1');
    expect(new Set(Object.values(await statuses(secret)))).toEqual(new Set([404]));
  }, 30_000);

  it('each route needs its own scope; an existing key with every older scope gets nothing', async () => {
    const old = await key(a, ['messages:send', 'messages:read', 'contacts:read', 'conversations:read', 'broadcasts:send']);
    expect(await statuses(old)).toEqual({ health: 403, charges: 403, usage: 403, pipelines: 403, pipeline: 403 });
    expect(await statuses(await key(a, ['health:read']))).toEqual({ health: 200, charges: 403, usage: 403, pipelines: 403, pipeline: 403 });
    expect(await statuses('wacrm_live_unknown')).toEqual({ health: 401, charges: 401, usage: 401, pipelines: 401, pipeline: 401 });
  }, 30_000);

  it('number health: state, quality and limit as stored, no Meta id, no token, no call to Meta', async () => {
    const response = await all(await key(a, ['health:read'])).health();
    const text = await response.text();
    expect(JSON.parse(text).data).toEqual([expect.objectContaining({
      id: a.whatsappConfigId, status: 'connected', quality_rating: 'YELLOW', sending_limit: { unlimited: false, per_day: 10_000 }, needs_reconnect: false,
    })]);
    const [row] = (await q('SELECT phone_number_id, waba_id, access_token FROM whatsapp_config WHERE id=$1', [a.whatsappConfigId])).rows;
    for (const secret of [row.phone_number_id, row.waba_id, row.access_token, b.whatsappConfigId]) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/phone_number_id|waba_id|token/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('charges: the amounts of the spend page, only this workspace; a wrong period is a 400', async () => {
    const calls = all(await key(a, ['charges:read']));
    const { data } = await (await calls.charges(`?from=${ago(10)}&to=${ago(1)}`)).json();
    expect(data).toMatchObject({ approximate: true, from: ago(10), to: ago(1),
      totals: [{ currency: 'INR', charged_messages: 10, free_messages: 0, amount: 12.5, messages_without_amount: 0 }],
      countries: [{ country: 'IN', amount: 12.5 }], categories: [{ category: 'marketing', amount: 12.5 }] });
    expect(JSON.stringify(data)).not.toMatch(/999|estimate|credits/);
    // The screen's notes: days of the period that nobody read yet are missing in the totals.
    expect(data).toMatchObject({ incomplete: true, no_amounts: false, days_never_read: 0, incomplete_days: [], numbers_days_not_read_yet: 1, own_numbers_only: false });
    expect(data.days_not_read_yet).toBeGreaterThan(0);
    expect((await (await calls.charges(`?from=${ago(3)}&to=${ago(3)}`)).json()).data).toMatchObject({ incomplete: false, days_not_read_yet: 0, totals: [{ amount: 12.5 }] });
    const wrong = await calls.charges('?from=2026-13-01&to=2026-01-01');
    expect([wrong.status, (await wrong.json()).error.code]).toEqual([400, 'bad_request']);
  });

  it('usage: plan, limits, use and credits; no key, model, price or provider', async () => {
    const { data } = await (await all(await key(a, ['usage:read'])).usage()).json();
    expect(data.plan).toMatchObject({ id: expect.any(String), name: expect.any(String) });
    expect(data.usage.whatsapp_numbers ?? data.usage.seats ?? 0).toEqual(expect.any(Number));
    expect(data.ai.credits).toMatchObject({ used: 0, packs: 0 });
    expect(data.limits.ai_messages).toBe(data.ai.credits.limit);
    expect(JSON.stringify(data)).not.toMatch(/cost|margin|price|provider|model|by_model|customer_id/i);
  });

  it('pipelines: numbers per currency and stage, no deal title, contact or person; another workspace is a 404', async () => {
    const secret = await key(a, ['deals:read']);
    const list = await (await all(secret).pipelines()).json();
    expect(list.data).toEqual([expect.objectContaining({ id: a.ids.pipelines, name: 'Pipeline' })]);
    const text = await (await all(secret).pipeline()).text();
    expect(JSON.parse(text).data).toMatchObject({ id: a.ids.pipelines, open: { count: 1, totals: [{ currency: 'INR', count: 1, total: 500 }] },
      won: { count: 1, this_month: 1, totals: [{ currency: 'USD', count: 1, total: 70 }] }, lost: { count: 0 }, win_rate: 100,
      stages: [{ id: a.ids.pipeline_stages, name: 'Stage', open_count: 1 }] });
    expect(text).not.toContain('secret title');
    expect(text).not.toContain(a.ids.contacts);
    for (const id of [b.ids.pipelines, randomUUID(), 'no-id']) expect((await all(secret, id).pipeline()).status).toBe(404);
  });

  it("the creator's role now: demoted, limited by a custom role, gone", async () => {
    const admin = a.users.admin.userId;
    const secret = await key(a, REPORT_SCOPES, admin), orphan = await key(a, REPORT_SCOPES, null);
    const open = { health: 200, charges: 200, usage: 200, pipelines: 200, pipeline: 200 };
    expect(await statuses(secret)).toEqual(open);
    const member = (set: string, values: unknown[] = []) => q(`UPDATE account_memberships SET ${set} WHERE account_id=$1 AND user_id=$2`, [a.accountId, admin, ...values]);
    const role = (access: object) => q("INSERT INTO account_roles(account_id,name,base_role,access) VALUES($1,$2,'admin',$3) RETURNING id", [a.accountId, randomUUID().slice(0, 8), access]);
    try {
      await member("role='agent'");
      expect(await statuses(secret)).toEqual({ ...open, charges: 403, usage: 403 });
      // Reports without Billing, and no deals.
      await member("role='agent', custom_role_id=$3", [(await role({ reports: 'admin', ai: 'admin', deals: 'none' })).rows[0].id]);
      expect(await statuses(secret)).toEqual({ ...open, charges: 403, usage: 403, pipelines: 403, pipeline: 403 });
      await member('custom_role_id=$3', [(await role({ reports: 'admin', billing: 'admin', ai: 'admin', deals: 'viewer' })).rows[0].id]);
      expect(await statuses(secret)).toEqual(open);
    } finally {
      await member("role='admin', custom_role_id=NULL");
    }
    // Nobody to ask: what only admins see is refused.
    expect(await statuses(orphan)).toEqual({ ...open, charges: 403, usage: 403 });
  }, 60_000);

  it('the reports have a budget of their own per key', async () => {
    const calls = all(await key(a, ['deals:read']));
    const seen: number[] = [];
    for (let i = 0; i < 31; i++) seen.push((await calls.pipeline()).status);
    expect(seen.filter((s) => s === 200)).toHaveLength(30);
    expect(seen.at(-1)).toBe(429);
    expect((await calls.pipelines()).status).toBe(200);
  }, 60_000);
});
