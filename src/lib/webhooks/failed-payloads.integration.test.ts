// v1.3-o on PostgreSQL: failed webhook payloads are ciphertext only the worker reads, and one Resend queues one job.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { createAdminClient } from '@/lib/data/admin';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { decrypt } from '@/lib/whatsapp/encryption';
import { callRoute } from '@/test/tenancy/request-scope';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantFixture } from '@/test/tenancy/fixtures';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
const http = vi.hoisted(() => ({ status: 500, bodies: [] as string[] }));
vi.mock('@/lib/webhooks/ssrf', async (original) => ({ ...(await original<object>()), isDeliverableUrl: async () => true }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<object>()),
  safeFetch: async (_url: string, init: { body: string }) => { http.bodies.push(init.body); return { ok: true, status: http.status }; } }));

import { deliverQueuedWebhook } from './deliver';
import { GET as getDeliveries } from '@/app/api/account/webhooks/[id]/deliveries/route';
import { POST as postResend } from '@/app/api/account/webhooks/[id]/resend/route';
import { claimResendAndQueue, failedPayloadStates, loadFailedPayload, storedFailedDeliveries, storeFailedPayload } from './failed-payloads';

const databases = fixtureDatabaseUrls();
const body = (id: string) => JSON.stringify({ id, event: 'message.received', data: { text: 'नमस्ते secret-text' } });

describe.skipIf(!databases)('[SEC-03][TEN-01] failed webhook payloads and Resend', () => {
  let a: TenantFixture, b: TenantFixture;
  const q = (sql: string, params: unknown[] = []) => fixtureOwnerPool().query(sql, params);
  const stored = async (t: TenantFixture) => (await q('SELECT * FROM webhook_failed_payloads WHERE account_id=$1 ORDER BY created_at, id', [t.accountId])).rows;
  const jobs = async (t: TenantFixture) => (await q("SELECT id::text AS id, payload, status, max_attempts, dedupe_key FROM jobs WHERE tenant_id=$1 AND type='webhook.delivery' AND payload ? 'failedPayloadId' ORDER BY created_at", [t.accountId])).rows;
  const store = (t: TenantFixture, id: string) => storeFailedPayload(t.accountId, t.webhookEndpointId, id, 'message.received', body(id));
  const deliver = (t: TenantFixture, job: Record<string, unknown>, last: boolean) =>
    deliverQueuedWebhook(createAdminClient({ accountId: t.accountId, role: 'owner' }), t.accountId, job, last ? 10 : 1, last);

  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'whfail' })); }, 60000);
  afterAll(async () => {
    if (a) {
      await q("DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])", [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60000);
  beforeEach(async () => {
    vi.stubEnv('API_LOGS_ENABLED', 'true');
    http.status = 500;
    http.bodies = [];
    const both = [[a.accountId, b.accountId]];
    await q('DELETE FROM webhook_failed_payloads WHERE account_id = ANY($1::uuid[])', both);
    await q("DELETE FROM jobs WHERE type='webhook.delivery' AND tenant_id = ANY($1::uuid[])", both);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('keeps ciphertext after the last attempt only, then sends the same bytes again once and forgets them', async () => {
    const first = { endpointId: a.webhookEndpointId, event: 'message.received', payload: body('evt-1') };
    await expect(deliver(a, first, false)).rejects.toThrow();
    expect(await stored(a)).toEqual([]);
    await expect(deliver(a, first, true)).rejects.toThrow();
    const [row] = await stored(a);
    expect(row).toMatchObject({ endpoint_id: a.webhookEndpointId, delivery_id: 'evt-1', event: 'message.received', resend_count: 0, resend_requested_at: null });
    expect(row.payload_encrypted).not.toContain('secret-text');
    expect(decrypt(row.payload_encrypted)).toBe(first.payload);

    expect(await claimResendAndQueue(a.accountId, a.webhookEndpointId, 'evt-1')).toBe('queued');
    const [job] = await jobs(a);
    expect(job).toMatchObject({ payload: { endpointId: a.webhookEndpointId, event: 'message.received', failedPayloadId: row.id }, status: 'pending', max_attempts: 5 });
    http.status = 200;
    await deliver(a, job.payload, false);
    expect(http.bodies.at(-1)).toBe(first.payload);
    expect(await stored(a)).toEqual([]);
    // The job running twice (a lost lease) finds nothing to send.
    const sent = http.bodies.length;
    await deliver(a, job.payload, false);
    expect(http.bodies).toHaveLength(sent);
  }, 60000);

  it('keeps a delivery cut short when a day of failures switched its endpoint off, not one an admin switched off', async () => {
    const db = createAdminClient({ accountId: a.accountId, role: 'owner' });
    const attempt = (id: string, n: number) =>
      deliverQueuedWebhook(db, a.accountId, { endpointId: a.webhookEndpointId, event: 'message.received', payload: body(id) }, n, false);
    const off = (reason: string | null) => q('UPDATE webhook_endpoints SET is_active=false, disabled_at=now(), disabled_reason=$2 WHERE id=$1', [a.webhookEndpointId, reason]);
    try {
      await off(null);
      await attempt('evt-admin', 4);
      await off('receiver_gone');
      await attempt('evt-gone', 4);
      await off('sustained_failure');
      await attempt('evt-untried', 1);
      vi.stubEnv('API_LOGS_ENABLED', '');
      await attempt('evt-off', 4);
      vi.stubEnv('API_LOGS_ENABLED', 'true');
      await attempt('evt-cut', 4);
      expect((await stored(a)).map((r) => r.delivery_id)).toEqual(['evt-cut']);
      expect(http.bodies).toEqual([]);
    } finally {
      await q('UPDATE webhook_endpoints SET is_active=true, disabled_at=NULL, disabled_reason=NULL WHERE id=$1', [a.webhookEndpointId]);
    }
  }, 60000);

  it('stores nothing while off, for a payload too large, or without an event id', async () => {
    await storeFailedPayload(a.accountId, a.webhookEndpointId, null, 'message.received', body('x'));
    await storeFailedPayload(a.accountId, a.webhookEndpointId, 'big', 'message.received', 'x'.repeat(256_001));
    vi.stubEnv('API_LOGS_ENABLED', '');
    await store(a, 'off');
    expect(await stored(a)).toEqual([]);
    vi.stubEnv('API_LOGS_ENABLED', 'true');
    // The largest one kept, in a script of three bytes a character, still fits the column.
    await storeFailedPayload(a.accountId, a.webhookEndpointId, 'max', 'message.received', 'न'.repeat(256_000));
    expect((await stored(a)).map((r) => r.delivery_id)).toEqual(['max']);
  }, 60000);

  it('keeps the newest 200 per endpoint, and one row per delivery whose second failure frees the button', async () => {
    await q(`INSERT INTO webhook_failed_payloads(account_id,endpoint_id,delivery_id,event,payload_encrypted,created_at)
      SELECT $1,$2,'old-'||g,'message.received','x',now()-make_interval(mins=>g) FROM generate_series(1,200) g`, [a.accountId, a.webhookEndpointId]);
    await store(b, 'evt-b');
    await store(a, 'evt-new');
    const ids = (await stored(a)).map((r) => r.delivery_id);
    expect(ids).toHaveLength(200);
    expect(ids).toContain('evt-new');
    expect(ids).not.toContain('old-200');
    expect(await stored(b)).toHaveLength(1);

    expect(await claimResendAndQueue(a.accountId, a.webhookEndpointId, 'evt-new')).toBe('queued');
    const before = (await stored(a)).find((r) => r.delivery_id === 'evt-new');
    await store(a, 'evt-new');
    const after = (await stored(a)).filter((r) => r.delivery_id === 'evt-new');
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: before.id, resend_requested_at: null, created_at: before.created_at });
  }, 60000);

  it('lets no app role read the ciphertext, and only admins of the workspace the rest', async () => {
    await store(a, 'evt-1');
    for (const read of [
      () => withTenant(a.users.owner.context, (tx) => tx.$queryRaw`SELECT payload_encrypted FROM webhook_failed_payloads`),
      () => withTenant(a.users.owner.context, (tx) => tx.$queryRaw`SELECT * FROM webhook_failed_payloads`),
      () => withTenant(a.users.owner.context, (tx) => tx.$executeRaw`DELETE FROM webhook_failed_payloads`),
      () => withTenant(a.users.owner.context, (tx) => tx.$executeRaw`UPDATE webhook_failed_payloads SET resend_requested_at=NULL`),
    ]) await expect(read()).rejects.toThrow(/permission denied/);
    const states = (t: TenantFixture, role: 'admin' | 'agent') =>
      withTenant(t.users[role].context, (tx) => failedPayloadStates(tx, t.accountId, a.webhookEndpointId));
    expect([...(await states(a, 'admin'))]).toEqual([['evt-1', 'available']]);
    expect((await states(a, 'agent')).size).toBe(0);
    expect((await states(b, 'admin')).size).toBe(0);
  }, 60000);

  it('a stored failure with more than 100 later attempts is still listed, and can be resent once', async () => {
    await expect(deliver(a, { endpointId: a.webhookEndpointId, event: 'message.received', payload: body('evt-old') }, true)).rejects.toThrow();
    await q("UPDATE webhook_deliveries SET created_at=now()-interval '1 hour' WHERE endpoint_id=$1", [a.webhookEndpointId]);
    await q("UPDATE webhook_failed_payloads SET created_at=now()-interval '1 hour' WHERE endpoint_id=$1", [a.webhookEndpointId]);
    await q(`INSERT INTO webhook_deliveries(account_id,endpoint_id,event,delivery_id,attempt,outcome)
      SELECT $1,$2,'message.received','later-'||g,1,'failed' FROM generate_series(1,105) g`, [a.accountId, a.webhookEndpointId]);
    await store(a, 'later-105');
    await store(a, 'evt-newer');
    const params = { id: a.webhookEndpointId };
    const url = `/api/account/webhooks/${a.webhookEndpointId}`;
    const list = async (user: 'admin' | 'agent', from = a) => {
      const res = await callRoute(getDeliveries, await signedRequest(from.users[user], 'GET', `${url}/deliveries`), params);
      return { status: res.status, text: await res.text() };
    };
    try {
      const first = await list('admin');
      const json = JSON.parse(first.text) as { deliveries: { delivery_id: string }[]; stored: { delivery_id: string; resend: string }[] };
      expect(json.deliveries).toHaveLength(100);
      expect(json.deliveries.some((d) => d.delivery_id === 'evt-old')).toBe(false);
      const inLog = json.deliveries.some((d) => d.delivery_id === 'later-105');
      expect(json.stored.map((d) => [d.delivery_id, d.resend])).toEqual([['evt-newer', 'available'], ...(inLog ? [] : [['later-105', 'available']]), ['evt-old', 'available']]);
      expect(Object.keys(json.stored[0]).sort()).toEqual(['created_at', 'delivery_id', 'event', 'resend']);
      expect(first.text).not.toContain('secret-text');

      const resend = async () => (await callRoute(postResend, await signedRequest(a.users.admin, 'POST', `${url}/resend`, { delivery_id: 'evt-old' }), params)).status;
      expect([await resend(), await resend()]).toEqual([202, 409]);
      expect(await jobs(a)).toHaveLength(1);
      expect((JSON.parse((await list('admin')).text) as typeof json).stored.at(-1)).toMatchObject({ delivery_id: 'evt-old', resend: 'queued' });

      expect((await list('agent')).status).toBe(403);
      expect((await list('admin', b)).status).toBe(404);
      expect(await storedFailedDeliveries(a.users.agent.context, a.webhookEndpointId, [])).toEqual([]);
      expect(await storedFailedDeliveries(b.users.admin.context, a.webhookEndpointId, [])).toEqual([]);
      vi.stubEnv('API_LOGS_ENABLED', '');
      expect(JSON.parse((await list('admin')).text)).not.toHaveProperty('stored');
    } finally {
      await q('DELETE FROM webhook_deliveries WHERE endpoint_id=$1', [a.webhookEndpointId]);
    }
  }, 60000);

  it("cannot reach another workspace's stored payload", async () => {
    await store(b, 'evt-b');
    const [row] = await stored(b);
    expect(await loadFailedPayload(a.accountId, row.id)).toBeNull();
    expect(await claimResendAndQueue(a.accountId, b.webhookEndpointId, 'evt-b')).toBe('not_found');
    expect(await stored(b)).toEqual([row]);
    expect([await jobs(a), await jobs(b)]).toEqual([[], []]);
  }, 60000);

  it('queues one job for two clicks, again only once that job is over and its claim freed or an hour old', async () => {
    await store(a, 'evt-1');
    const claim = () => claimResendAndQueue(a.accountId, a.webhookEndpointId, 'evt-1');
    expect((await Promise.all([claim(), claim(), claim()])).sort()).toEqual(['already_queued', 'already_queued', 'queued']);
    expect(await claim()).toBe('already_queued');
    expect(await jobs(a)).toHaveLength(1);
    // An old claim whose job can still run is not taken over.
    await q("UPDATE webhook_failed_payloads SET resend_requested_at=now()-interval '61 minutes' WHERE account_id=$1", [a.accountId]);
    expect(await claim()).toBe('already_queued');
    await q("UPDATE jobs SET status='failed' WHERE id=$1", [(await jobs(a))[0].id]);
    expect(await claim()).toBe('queued');
    const queued = await jobs(a);
    expect(queued).toHaveLength(2);
    expect(new Set(queued.map((j) => j.dedupe_key)).size).toBe(2);
    // Its last attempt fails: the button comes back.
    await expect(deliver(a, queued[1].payload, true)).rejects.toThrow();
    expect((await stored(a))[0]).toMatchObject({ resend_requested_at: null, resend_count: 2 });
    expect(await claimResendAndQueue(a.accountId, a.webhookEndpointId, 'missing')).toBe('not_found');
    await q("UPDATE webhook_failed_payloads SET created_at=now()-interval '8 days' WHERE account_id=$1", [a.accountId]);
    expect(await claim()).toBe('not_found');
    expect(await loadFailedPayload(a.accountId, (await stored(a))[0].id)).toBeNull();
  }, 60000);

  it('goes with its endpoint, and with the erasure of any contact of the workspace', async () => {
    await store(a, 'evt-1');
    await store(b, 'evt-b');
    const contact = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Erase me') RETURNING id::text AS id",
      [a.accountId, a.users.owner.userId, `+9197${String(Date.now()).slice(-8)}`])).rows[0].id;
    expect(await runContactErasure(a.accountId, { contactId: contact })).toMatchObject({ webhookFailedPayloads: 1 });
    expect(await stored(a)).toEqual([]);
    expect(await stored(b)).toHaveLength(1);
    await q('DELETE FROM webhook_endpoints WHERE id=$1', [b.webhookEndpointId]);
    expect(await stored(b)).toEqual([]);
  }, 60000);
});
