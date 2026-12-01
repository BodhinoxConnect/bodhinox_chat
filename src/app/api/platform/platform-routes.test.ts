// Every /api/platform/* route answers 404 without PLATFORM_DATABASE_URL and to
// anyone who is not an allowlisted platform admin (signed out included), asks
// an admin for a recent MFA confirmation, and only then reaches the platform
// functions - with the session's email, never one from the request.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError, UnauthorizedError } from '@/lib/auth/errors';

const ADMIN = 'ops@bodhinox.test';
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const GRANT = '22222222-2222-4222-8222-222222222222';
const JOB = '44444444-4444-4444-8444-444444444444';

const h = vi.hoisted(() => ({
  session: null as null | { userId: string; sessionId: string; user: { email: string } },
  mfa: { factor: true, mfa_verified_at: new Date() as Date | null },
  configured: true,
  assertMutation: vi.fn(async () => {}),
  db: {
    platformTenants: vi.fn(async () => []),
    platformTenant: vi.fn(async () => ({ account_id: '11111111-1111-4111-8111-111111111111' })),
    platformIntegrationHealth: vi.fn(async () => []),
    platformJobBacklog: vi.fn(async () => []),
    platformFailedJobs: vi.fn(async () => []),
    platformRequeueJob: vi.fn(async (): Promise<string> => 'requeued'),
    platformAuditList: vi.fn(async () => []),
    platformSupportGrants: vi.fn(async () => []),
    platformSupportRequest: vi.fn(async () => '33333333-3333-4333-8333-333333333333'),
    platformSupportDiagnostics: vi.fn(async () => ({ account_id: '11111111-1111-4111-8111-111111111111' })),
    platformSetLifecycle: vi.fn(async () => {}),
    platformOverview: vi.fn(async () => ({ total: 0 })),
    platformSetSubscription: vi.fn(async (): Promise<unknown> => ({ changed: true, before: null, after: { plan_id: 'pro', status: 'active' } })),
    platformDbError: vi.fn((e: unknown) => { throw e; }),
  },
  executeRaw: vi.fn(async () => 1),
  enforcePlanLimits: vi.fn(async () => ({ segments: { archived: 2, restored: 0 } })),
}));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    if (!h.session) throw new UnauthorizedError();
    return h.session;
  },
  resolveSession: async () => h.session,
  assertMutation: h.assertMutation,
}));
vi.mock('@/lib/db/prisma', () => ({
  platformDatabaseConfigured: () => h.configured,
  getAuthPrisma: () => ({ $queryRaw: async () => [h.mfa] }),
  getPlatformPrisma: () => ({ $executeRaw: h.executeRaw }),
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }) }));
vi.mock('@/lib/platform/db', () => h.db);
vi.mock('@/lib/billing/downgrade', () => ({ enforcePlanLimits: h.enforcePlanLimits }));

import { GET as tenantsGET } from './tenants/route';
import { GET as tenantGET } from './tenants/[id]/route';
import { GET as healthGET } from './health/route';
import { POST as requeuePOST } from './health/jobs/[id]/requeue/route';
import { GET as auditGET } from './audit/route';
import { POST as lifecyclePOST } from './lifecycle/route';
import { GET as supportGET, POST as supportPOST } from './support/route';
import { GET as diagnosticsGET } from './support/[id]/diagnostics/route';
import { GET as overviewGET } from './overview/route';
import { PUT as subscriptionPUT } from './tenants/[id]/subscription/route';

const req = (path: string, body?: unknown) =>
  new Request(`https://crm.test${path}`, body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const put = (path: string, body: unknown) => new Request(`https://crm.test${path}`, { method: 'PUT', body: JSON.stringify(body) });
const SUBSCRIPTION = { plan: 'pro', status: 'active', trialEndsAt: null, currentPeriodEnd: '2099-01-31T23:59:59.000Z', reason: 'Paid by bank transfer',
  payment: { amountMinor: 118000, currency: 'INR', paidAt: '2026-11-30T12:00:00.000Z', reference: 'NEFT 123' } };

const calls: [string, () => Promise<Response>][] = [
  ['tenants', () => tenantsGET(req('/api/platform/tenants'))],
  ['tenant', () => tenantGET(req(`/api/platform/tenants/${ACCOUNT}`), params(ACCOUNT))],
  ['health', () => healthGET(req('/api/platform/health'))],
  ['audit', () => auditGET(req('/api/platform/audit'))],
  ['requeue job', () => requeuePOST(req(`/api/platform/health/jobs/${JOB}/requeue`, { reason: 'Storage outage is over' }), params(JOB))],
  ['lifecycle', () => lifecyclePOST(req('/api/platform/lifecycle', { accountId: ACCOUNT, status: 'admin_suspended', blockManual: true, reason: 'Abuse report filed' }))],
  ['support list', () => supportGET(req('/api/platform/support'))],
  ['support request', () => supportPOST(req('/api/platform/support', { accountId: ACCOUNT, reason: 'Customer reports failures', minutes: 60 }))],
  ['diagnostics', () => diagnosticsGET(req(`/api/platform/support/${GRANT}/diagnostics`), params(GRANT))],
  ['overview', () => overviewGET(req('/api/platform/overview'))],
  ['set subscription', () => subscriptionPUT(put(`/api/platform/tenants/${ACCOUNT}/subscription`, SUBSCRIPTION), params(ACCOUNT))],
];

function reachedDatabase(): boolean {
  return Object.values(h.db).some((fn) => fn.mock.calls.length > 0) || h.executeRaw.mock.calls.length > 0;
}

beforeEach(() => {
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', ADMIN);
  h.configured = true;
  h.session = { userId: 'u1', sessionId: 's1', user: { email: 'Ops@Bodhinox.test' } };
  h.mfa = { factor: true, mfa_verified_at: new Date() };
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe('platform console routes', () => {
  it.each(calls)('%s: 404 without PLATFORM_DATABASE_URL, even for an admin', async (_name, call) => {
    h.configured = false;
    expect((await call()).status).toBe(404);
    expect(reachedDatabase()).toBe(false);
  });

  it.each(calls)('%s: 404 for a signed-in non-admin; 401 for a signed-out visitor (so an expired session refreshes)', async (_name, call) => {
    h.session = { userId: 'u2', sessionId: 's2', user: { email: 'owner@customer.example' } };
    expect((await call()).status).toBe(404);
    h.session = null;
    expect((await call()).status).toBe(401);
    expect(reachedDatabase()).toBe(false);
  });

  it.each(calls)('%s: asks an admin without a factor or a recent confirmation for MFA', async (_name, call) => {
    h.mfa = { factor: false, mfa_verified_at: null };
    let response = await call();
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe('mfa_enrollment_required');
    h.mfa = { factor: true, mfa_verified_at: new Date(Date.now() - 13 * 3_600_000) };
    response = await call();
    expect((await response.json()).code).toBe('mfa_step_up_required');
    expect(reachedDatabase()).toBe(false);
  });

  it.each(calls)('%s: serves a verified admin', async (_name, call) => {
    expect((await call()).status).toBeLessThan(300);
    expect(reachedDatabase()).toBe(true);
  });

  it('checks the origin on mutations and uses the session email, not the body', async () => {
    await supportPOST(req('/api/platform/support', { accountId: ACCOUNT, reason: 'Customer reports failures', minutes: 60 }));
    expect(h.assertMutation).toHaveBeenCalledTimes(1);
    expect(h.db.platformSupportRequest).toHaveBeenCalledWith({ accountId: ACCOUNT, reason: 'Customer reports failures', minutes: 60, adminEmail: ADMIN });
    expect((await supportPOST(req('/api/platform/support', { accountId: ACCOUNT, reason: 'x', minutes: 60, adminEmail: 'evil@x.y' }))).status).toBe(400);
    await lifecyclePOST(req('/api/platform/lifecycle', { accountId: ACCOUNT, status: 'active', reason: 'Review finished, all clear' }));
    expect(h.assertMutation).toHaveBeenCalledTimes(3);
    expect(h.db.platformSetLifecycle).toHaveBeenCalledWith({ accountId: ACCOUNT, status: 'active', blockManual: false, reason: 'Review finished, all clear', adminEmail: ADMIN });
    await diagnosticsGET(req(`/api/platform/support/${GRANT}/diagnostics`), params(GRANT));
    expect(h.db.platformSupportDiagnostics).toHaveBeenCalledWith(GRANT, ADMIN);
  });

  it('[audit-38] requeues a failed job with the session email and refuses what must not re-run', async () => {
    const res = await requeuePOST(req(`/api/platform/health/jobs/${JOB}/requeue`, { reason: ' Storage outage is over ', adminEmail: 'evil@x.y' }), params(JOB));
    expect(res.status).toBe(200);
    expect(h.assertMutation).toHaveBeenCalledTimes(1);
    expect(h.db.platformRequeueJob).toHaveBeenCalledWith(JOB, ADMIN, 'Storage outage is over');
    for (const [outcome, status] of [['needs_reconciliation', 409], ['not_failed', 409], ['not_found', 404]] as const) {
      h.db.platformRequeueJob.mockResolvedValueOnce(outcome);
      const refused = await requeuePOST(req(`/api/platform/health/jobs/${JOB}/requeue`, { reason: 'Storage outage is over' }), params(JOB));
      expect(refused.status).toBe(status);
      expect((await refused.json()).code).toBe(outcome);
    }
  });

  it('sets a subscription with the session email after the origin check, and archives only when the limits switch', async () => {
    const res = await subscriptionPUT(put(`/api/platform/tenants/${ACCOUNT.toUpperCase()}/subscription`, SUBSCRIPTION), params(ACCOUNT.toUpperCase()));
    expect(res.status).toBe(200);
    expect(h.assertMutation).toHaveBeenCalledTimes(1);
    expect(h.db.platformSetSubscription).toHaveBeenCalledWith({
      accountId: ACCOUNT, adminEmail: ADMIN, reason: 'Paid by bank transfer', plan: 'pro', status: 'active', trialEndsAt: null,
      currentPeriodEnd: new Date('2099-01-31T23:59:59.000Z'),
      payment: { amountMinor: 118000, currency: 'INR', paidAt: new Date('2026-11-30T12:00:00.000Z'), reference: 'NEFT 123' },
    });
    // A first subscription row is not a switch (nothing it runs is archived for it).
    expect(h.enforcePlanLimits).not.toHaveBeenCalled();
    h.db.platformSetSubscription.mockResolvedValueOnce({ changed: true, before: { plan_id: 'pro', status: 'active' }, after: { plan_id: 'pro', status: 'cancelled' } });
    const cancelled = await subscriptionPUT(put(`/api/platform/tenants/${ACCOUNT}/subscription`, { ...SUBSCRIPTION, status: 'cancelled', payment: null }), params(ACCOUNT));
    expect(await cancelled.json()).toMatchObject({ changed: true, archived: 2, archiveFailed: false });
    expect(h.enforcePlanLimits).toHaveBeenCalledWith(ACCOUNT);
  });

  it('refuses a subscription change that fails the origin/CSRF check', async () => {
    h.assertMutation.mockRejectedValueOnce(new ForbiddenError());
    expect((await subscriptionPUT(put(`/api/platform/tenants/${ACCOUNT}/subscription`, SUBSCRIPTION), params(ACCOUNT))).status).toBe(403);
    expect(reachedDatabase()).toBe(false);
  });

  it('takes only the exact subscription body', async () => {
    const call = (body: unknown, id = ACCOUNT) => subscriptionPUT(put(`/api/platform/tenants/${id}/subscription`, body), params(id));
    for (const body of [
      { ...SUBSCRIPTION, adminEmail: 'evil@x.y' },
      { ...SUBSCRIPTION, providerSubscriptionId: 'sub_x' },
      { ...SUBSCRIPTION, status: 'paused' },
      { ...SUBSCRIPTION, plan: 'Pro' },
      { ...SUBSCRIPTION, reason: '  x ' },
      { ...SUBSCRIPTION, reason: 'x'.repeat(501) },
      { ...SUBSCRIPTION, currentPeriodEnd: 'next month' },
      { ...SUBSCRIPTION, payment: { ...SUBSCRIPTION.payment, currency: 'inr' } },
      { ...SUBSCRIPTION, payment: { ...SUBSCRIPTION.payment, amountMinor: 0 } },
      { ...SUBSCRIPTION, payment: { ...SUBSCRIPTION.payment, amountMinor: 1.5 } },
      { ...SUBSCRIPTION, payment: { ...SUBSCRIPTION.payment, reference: 'r'.repeat(201) } },
      { ...SUBSCRIPTION, payment: { ...SUBSCRIPTION.payment, extra: true } },
      Object.fromEntries(Object.entries(SUBSCRIPTION).filter(([key]) => key !== 'reason')),
      null,
    ]) expect((await call(body)).status, JSON.stringify(body)?.slice(0, 80)).toBe(400);
    expect((await call(SUBSCRIPTION, 'nope')).status).toBe(404);
    expect(reachedDatabase()).toBe(false);
  });

  it('refuses malformed input before the database', async () => {
    expect((await requeuePOST(req(`/api/platform/health/jobs/${JOB}/requeue`, { reason: 'x' }), params(JOB))).status).toBe(400);
    expect((await requeuePOST(req('/api/platform/health/jobs/nope/requeue', { reason: 'Storage outage is over' }), params('nope'))).status).toBe(404);
    expect((await tenantsGET(req('/api/platform/tenants?limit=500'))).status).toBe(400);
    expect((await tenantsGET(req('/api/platform/tenants?state=everything'))).status).toBe(400);
    expect((await tenantsGET(req('/api/platform/tenants?plan=DROP%20TABLE'))).status).toBe(400);
    expect((await auditGET(req('/api/platform/audit?accountId=nope'))).status).toBe(400);
    expect((await tenantGET(req('/api/platform/tenants/nope'), params('nope'))).status).toBe(404);
    expect((await diagnosticsGET(req('/api/platform/support/nope/diagnostics'), params('nope'))).status).toBe(403);
    expect((await lifecyclePOST(req('/api/platform/lifecycle', { accountId: ACCOUNT, status: 'closing', reason: 'Owner asked to delete' }))).status).toBe(400);
    expect(reachedDatabase()).toBe(false);
  });
});
