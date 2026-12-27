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
/** The workspace the admin's own session is in. */
const SESSION_ACCOUNT = '88888888-8888-4888-8888-888888888888';

const h = vi.hoisted(() => ({
  session: null as null | { userId: string; sessionId: string; accountId?: string; user: { email: string } },
  mfa: { factor: true, mfa_verified_at: new Date() as Date | null },
  configured: true,
  assertMutation: vi.fn(async () => {}),
  db: {
    platformTenants: vi.fn(async () => []),
    platformTenant: vi.fn(async () => ({ account_id: '11111111-1111-4111-8111-111111111111' })),
    platformIntegrationHealth: vi.fn(async () => []),
    platformJobBacklog: vi.fn(async () => []),
    platformFailedJobs: vi.fn(async () => []),
    platformUnroutableWebhooks: vi.fn(async () => []),
    platformSlowQueries: vi.fn(async () => []),
    platformWhatsAppNumbers: vi.fn(async () => []),
    platformEmbeddedSignups: vi.fn(async () => []),
    platformEmbeddedSignupWeek: vi.fn(async () => 0),
    platformVoiceSummary: vi.fn(async () => ({ readTo: null, lastOkAt: null, lastError: null, lastErrorAt: null, liveNow: 0, week: {} })),
    platformVoiceProblems: vi.fn(async () => []),
    platformVoicePrices: vi.fn(async () => []),
    platformVoicePriceSet: vi.fn(async () => '99999999-9999-4999-8999-999999999999'),
    platformVoiceUsage: vi.fn(async () => []),
    platformVoiceWallet: vi.fn(async (): Promise<unknown> => ({ balancePaise: 0, entries: [], topups: [] })),
    platformVoiceWalletEntry: vi.fn(async () => ({ changed: true, balancePaise: 600 })),
    platformVoiceLines: vi.fn(async () => ({ requests: [], lines: [] })),
    platformVoiceLineRequestSet: vi.fn(async () => true),
    platformVoiceProviderLink: vi.fn(async () => true),
    platformVoiceDeclarationSet: vi.fn(async () => '99999999-9999-4999-8999-999999999999'),
    platformVoiceNumberPrices: vi.fn(async () => []),
    platformVoiceNumberPriceSet: vi.fn(async () => '99999999-9999-4999-8999-999999999999'),
    platformVoiceComplaints: vi.fn(async () => ({ total: 0, items: [] })),
    platformVoiceComplaintAdd: vi.fn(async () => '99999999-9999-4999-8999-999999999999'),
    platformVoiceComplaintClose: vi.fn(async () => true),
    platformVoiceDncRemove: vi.fn(async () => true),
    platformVoicePilot: vi.fn(async () => []),
    platformRequeueJob: vi.fn(async (): Promise<string> => 'requeued'),
    platformAuditList: vi.fn(async () => []),
    platformSupportGrants: vi.fn(async () => []),
    platformSupportRequest: vi.fn(async () => '33333333-3333-4333-8333-333333333333'),
    platformSupportDiagnostics: vi.fn(async () => ({ account_id: '11111111-1111-4111-8111-111111111111' })),
    platformSetLifecycle: vi.fn(async () => {}),
    platformOverview: vi.fn(async () => ({ total: 0 })),
    platformSetSubscription: vi.fn(async (): Promise<unknown> => ({ changed: true, before: null, after: { plan_id: 'pro', status: 'active' },
      archiveQueued: false, duplicate: false })),
    platformPlans: vi.fn(async () => []),
    platformPlanPrices: vi.fn(async () => []),
    platformReconciliationList: vi.fn(async () => []),
    platformBillingRefetch: vi.fn(async () => true),
    platformStaffList: vi.fn(async () => []),
    platformStaffAdd: vi.fn(async () => '55555555-5555-4555-8555-555555555555'),
    platformStaffSetRole: vi.fn(async () => true),
    platformStaffRemove: vi.fn(async () => {}),
    platformDemo: vi.fn(async () => null),
    platformDemoCreate: vi.fn(async () => '77777777-7777-4777-8777-777777777777'),
    platformDemoReset: vi.fn(async () => '77777777-7777-4777-8777-777777777777'),
    platformDeletionPreview: vi.fn(async () => ({ account_id: '11111111-1111-4111-8111-111111111111', name: 'Acme', is_demo: false, deletion_locked: false,
      live_subscription: false, ordered: false, members: 2, sole_members: 1, contacts: 5, conversations: 3, messages: 9, whatsapp_numbers: 1, instagram_accounts: 0 })),
    platformDeleteWorkspace: vi.fn(async () => ({ created: true })),
    platformResetMemberMfa: vi.fn(async () => ({ member: true, changed: true })),
    platformClearCustomRole: vi.fn(async () => ({ member: true, changed: true })),
    platformDisableIpAllowlist: vi.fn(async () => ({ changed: true })),
    platformDeletionOrders: vi.fn(async () => new Set<string>()),
    platformDbError: vi.fn((e: unknown) => { throw e; }),
    platformEntitlements: vi.fn(async (): Promise<unknown> => ({
      plan: { id: 'free', name: 'Free', version: 3, features: { contact_export: false }, limits: { segments: 5 } },
      addons: {}, usage: { segments: 4 }, override: null })),
    platformSetEntitlementOverrides: vi.fn(async () => ({ changed: true, archiveQueued: false })),
  },
  /** The replay-protected authenticator check (src/lib/auth/mfa.ts). */
  checkMfa: vi.fn(async (_tx: unknown, _userId: string, code?: string): Promise<boolean> => {
    const { AuthError } = await import('@/lib/auth/errors');
    if (!code) throw new AuthError('Enter your authenticator or recovery code', 401, 'mfa_required');
    if (code !== '123456') throw new AuthError('Invalid or already used authentication code', 401, 'mfa_invalid');
    return true;
  }),
  /** crm_platform_staff_role for the session email (not counted as reaching the console data). */
  staffRole: null as string | null,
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
  getAuthPrisma: () => ({ $queryRaw: async () => [h.mfa], $transaction: async (fn: (tx: unknown) => unknown) => fn({}) }),
  getPlatformPrisma: () => ({ $executeRaw: h.executeRaw }),
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }) }));
vi.mock('@/lib/platform/db', async (original) => ({ ...h.db, platformStaffRole: async () => h.staffRole,
  PlatformDbError: (await original<typeof import('@/lib/platform/db')>()).PlatformDbError }));
vi.mock('@/lib/platform/permissions', async (original) => {
  const real = await original<typeof import('@/lib/platform/permissions')>();
  return { ...real, platformCan: vi.fn(real.platformCan) };
});
vi.mock('@/lib/voice/wallet/rent', () => ({ queueRent: async () => {} }));
vi.mock('@/lib/billing/downgrade', () => ({ enforcePlanLimits: h.enforcePlanLimits }));
vi.mock('@/lib/auth/mfa', () => ({ checkMfa: h.checkMfa, mfaTransaction: async (fn: (tx: unknown) => unknown) => fn({}) }));

import { GET as tenantsGET } from './tenants/route';
import { DELETE as tenantDELETE, GET as tenantGET } from './tenants/[id]/route';
import { GET as deletionGET } from './tenants/[id]/deletion/route';
import { POST as mfaResetPOST } from './tenants/[id]/members/mfa-reset/route';
import { POST as customRolePOST } from './tenants/[id]/members/custom-role/route';
import { POST as ipOffPOST } from './tenants/[id]/ip-allowlist/disable/route';
import { GET as healthGET } from './health/route';
import { GET as whatsappGET } from './whatsapp/route';
import { GET as voiceGET } from './voice/route';
import { GET as voicePriceGET, POST as voicePricePOST } from './voice/price/route';
import { GET as voiceLinesGET, POST as voiceLinesPOST } from './voice/lines/route';
import { POST as voiceDeclarationPOST } from './voice/lines/declaration/route';
import { GET as voiceNumberPriceGET, POST as voiceNumberPricePOST } from './voice/lines/number-price/route';
import { GET as voiceComplaintsGET, POST as voiceComplaintsPOST } from './voice/complaints/route';
import { POST as voiceComplaintClosePOST } from './voice/complaints/[id]/close/route';
import { GET as voicePilotGET } from './voice/pilot/route';
import { GET as voiceUsageGET } from './voice/usage/route';
import { GET as voiceWalletGET, POST as voiceWalletPOST } from './tenants/[id]/voice-wallet/route';
import { POST as requeuePOST } from './health/jobs/[id]/requeue/route';
import { GET as auditGET } from './audit/route';
import { POST as lifecyclePOST } from './lifecycle/route';
import { GET as supportGET, POST as supportPOST } from './support/route';
import { GET as diagnosticsGET } from './support/[id]/diagnostics/route';
import { GET as overviewGET } from './overview/route';
import { PUT as subscriptionPUT } from './tenants/[id]/subscription/route';
import { GET as entitlementsGET, PUT as entitlementsPUT } from './tenants/[id]/entitlements/route';
import { GET as plansGET } from './plans/route';
import { GET as reconciliationGET } from './billing/reconciliation/route';
import { POST as refetchPOST } from './billing/refetch/route';
import { GET as teamGET, POST as teamPOST } from './team/route';
import { DELETE as staffDELETE, PATCH as staffPATCH } from './team/[id]/route';
import { GET as demoGET, POST as demoPOST } from './demo/route';
import { POST as demoResetPOST } from './demo/reset/route';
import * as ipAllowlist from '@/lib/auth/ip-allowlist';
import { platformCan, type PlatformPermission } from '@/lib/platform/permissions';

const req = (path: string, body?: unknown) =>
  new Request(`https://crm.test${path}`, body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const put = (path: string, body: unknown) => new Request(`https://crm.test${path}`, { method: 'PUT', body: JSON.stringify(body) });
const send = (method: string, path: string, body: unknown) => new Request(`https://crm.test${path}`, { method, body: JSON.stringify(body) });
const STAFF = '66666666-6666-4666-8666-666666666666';
const SUBSCRIPTION = { plan: 'pro', status: 'active', trialEndsAt: null, currentPeriodEnd: '2099-01-31T23:59:59.000Z', reason: 'Paid by bank transfer',
  payment: { amountMinor: 118000, currency: 'INR', paidAt: '2026-11-30T12:00:00.000Z', reference: 'NEFT 123' } };
const ENTITLEMENTS = { features: { contact_export: true }, limits: { segments: 2, contacts: null }, expiresAt: '2099-01-31T23:59:59.000Z',
  reason: 'Pilot for a partner' };
const DELETION = { confirmName: 'Acme', reason: 'Customer asked us to erase it', mfaCode: '123456' };
const IP_OFF = { reason: 'Owner called back, locked out' };
const MFA_RESET = { userId: STAFF, reason: 'Lost the phone, checked by call' };

const PRICE = { paise: 600, validFrom: null, reason: 'First price for calls' };
const CREDIT = { action: 'credit', paise: 600, requestId: GRANT, reason: 'Free minutes for a pilot' };

const LINE = '77777777-7777-4777-8777-777777777777';
const STEP = { action: 'request', requestId: GRANT, status: 'rejected', reasonCode: 'not_possible', reason: 'Not possible for this one' };
const LINK = { action: 'link', accountId: ACCOUNT, subaccountId: 'SATEST0001', complianceId: null, reason: 'New sub-account was made' };
const DECLARE = { action: 'declare', lineId: LINE, declaredOn: '2026-01-05', reference: 'REF-1', reason: 'Entered from the form' };
const COMPLAINT = { action: 'record', accountId: ACCOUNT, kind: 'unwanted_call', source: 'operator', phone: '+91 90000 12345', reason: 'Letter from the operator' };
const ALLOW = { action: 'allow_number', accountId: ACCOUNT, phone: '+91 90000 12345', reason: 'Asked for calls in a letter' };
const CLOSE = { accountId: ACCOUNT, result: 'solved', reason: 'Answered the person' };

const calls: [string, () => Promise<Response>][] = [
  ['tenants', () => tenantsGET(req('/api/platform/tenants'))],
  ['tenant', () => tenantGET(req(`/api/platform/tenants/${ACCOUNT}`), params(ACCOUNT))],
  ['health', () => healthGET(req('/api/platform/health'))],
  ['whatsapp accounts', () => whatsappGET(req('/api/platform/whatsapp?status=disconnected&problem=1&failures=1'))],
  ['voice health', () => voiceGET(req('/api/platform/voice'))],
  ['voice price', () => voicePriceGET(req('/api/platform/voice/price'))],
  ['set voice price', () => voicePricePOST(req('/api/platform/voice/price', PRICE))],
  ['voice usage', () => voiceUsageGET(req('/api/platform/voice/usage?from=2026-12-01&to=2026-12-07'))],
  ['voice lines', () => voiceLinesGET(req('/api/platform/voice/lines'))],
  ['move line request', () => voiceLinesPOST(req('/api/platform/voice/lines', STEP))],
  ['link line provider', () => voiceLinesPOST(req('/api/platform/voice/lines', LINK))],
  ['declare line', () => voiceDeclarationPOST(req('/api/platform/voice/lines/declaration', DECLARE))],
  ['withdraw declaration', () => voiceDeclarationPOST(req('/api/platform/voice/lines/declaration', { action: 'withdraw', lineId: LINE, reason: 'Filed for the wrong line' }))],
  ['number price', () => voiceNumberPriceGET(req('/api/platform/voice/lines/number-price'))],
  ['set number price', () => voiceNumberPricePOST(req('/api/platform/voice/lines/number-price', PRICE))],
  ['voice complaints', () => voiceComplaintsGET(req('/api/platform/voice/complaints'))],
  ['record complaint', () => voiceComplaintsPOST(req('/api/platform/voice/complaints', COMPLAINT))],
  ['allow number', () => voiceComplaintsPOST(req('/api/platform/voice/complaints', ALLOW))],
  ['close complaint', () => voiceComplaintClosePOST(req(`/api/platform/voice/complaints/${GRANT}/close`, CLOSE), params(GRANT))],
  ['voice pilot', () => voicePilotGET(req('/api/platform/voice/pilot?days=28'))],
  ['voice wallet', () => voiceWalletGET(req(`/api/platform/tenants/${ACCOUNT}/voice-wallet`), params(ACCOUNT))],
  ['voice wallet entry', () => voiceWalletPOST(req(`/api/platform/tenants/${ACCOUNT}/voice-wallet`, CREDIT), params(ACCOUNT))],
  ['audit', () => auditGET(req('/api/platform/audit'))],
  ['requeue job', () => requeuePOST(req(`/api/platform/health/jobs/${JOB}/requeue`, { reason: 'Storage outage is over' }), params(JOB))],
  ['lifecycle', () => lifecyclePOST(req('/api/platform/lifecycle', { accountId: ACCOUNT, status: 'admin_suspended', blockManual: true, reason: 'Abuse report filed' }))],
  ['support list', () => supportGET(req('/api/platform/support'))],
  ['support request', () => supportPOST(req('/api/platform/support', { accountId: ACCOUNT, reason: 'Customer reports failures', minutes: 60 }))],
  ['diagnostics', () => diagnosticsGET(req(`/api/platform/support/${GRANT}/diagnostics`), params(GRANT))],
  ['overview', () => overviewGET(req('/api/platform/overview'))],
  ['set subscription', () => subscriptionPUT(put(`/api/platform/tenants/${ACCOUNT}/subscription`, SUBSCRIPTION), params(ACCOUNT))],
  ['plans', () => plansGET(req('/api/platform/plans'))],
  ['reconciliation', () => reconciliationGET(req('/api/platform/billing/reconciliation'))],
  ['team list', () => teamGET(req('/api/platform/team'))],
  ['team add', () => teamPOST(req('/api/platform/team', { email: 'New.Person@Bodhinox.test', role: 'support', reason: 'Joins support' }))],
  ['team role', () => staffPATCH(send('PATCH', `/api/platform/team/${STAFF}`, { role: 'billing', reason: 'Moves to billing' }), params(STAFF))],
  ['team remove', () => staffDELETE(send('DELETE', `/api/platform/team/${STAFF}`, { reason: 'Left the company' }), params(STAFF))],
  ['demo', () => demoGET(req('/api/platform/demo'))],
  ['demo create', () => demoPOST(req('/api/platform/demo', { reason: 'Prepare a sales demonstration' }))],
  ['demo reset', () => demoResetPOST(req('/api/platform/demo/reset', { reason: 'Sales demo tomorrow morning' }))],
  ['deletion preview', () => deletionGET(req(`/api/platform/tenants/${ACCOUNT}/deletion`), params(ACCOUNT))],
  ['delete workspace', () => tenantDELETE(send('DELETE', `/api/platform/tenants/${ACCOUNT}`, DELETION), params(ACCOUNT))],
  ['reset two-step login', () => mfaResetPOST(req(`/api/platform/tenants/${ACCOUNT}/members/mfa-reset`, MFA_RESET), params(ACCOUNT))],
  ['remove custom role', () => customRolePOST(req(`/api/platform/tenants/${ACCOUNT}/members/custom-role`, MFA_RESET), params(ACCOUNT))],
  ['turn off address list', () => ipOffPOST(req(`/api/platform/tenants/${ACCOUNT}/ip-allowlist/disable`, IP_OFF), params(ACCOUNT))],
  ['entitlements', () => entitlementsGET(req(`/api/platform/tenants/${ACCOUNT}/entitlements`), params(ACCOUNT))],
  ['set entitlements', () => entitlementsPUT(put(`/api/platform/tenants/${ACCOUNT}/entitlements`, ENTITLEMENTS), params(ACCOUNT))],
];

/** The permission each route family needs (src/lib/platform/permissions.ts). */
const NEEDS: Record<string, PlatformPermission> = {
  tenants: 'read', tenant: 'read', overview: 'read', audit: 'read',
  health: 'health', 'whatsapp accounts': 'health', 'voice health': 'health', 'voice price': 'billing', 'set voice price': 'billing', 'voice usage': 'billing',
  'voice lines': 'voice_lines', 'move line request': 'voice_lines', 'link line provider': 'voice_lines',
  'declare line': 'voice_declaration', 'withdraw declaration': 'voice_declaration', 'number price': 'billing', 'set number price': 'billing',
  'voice pilot': 'health', 'voice complaints': 'health', 'record complaint': 'voice_lines', 'allow number': 'voice_lines', 'close complaint': 'voice_lines',
  'voice wallet': 'billing', 'voice wallet entry': 'billing', 'requeue job': 'health', lifecycle: 'lifecycle',
  'support list': 'support', 'support request': 'support', diagnostics: 'support',
  'set subscription': 'subscriptions', plans: 'plans', reconciliation: 'billing', refetch: 'billing',
  'team list': 'team', 'team add': 'team', 'team role': 'team', 'team remove': 'team',
  demo: 'demo', 'demo create': 'demo', 'demo reset': 'demo',
  'deletion preview': 'delete_workspace', 'delete workspace': 'delete_workspace', 'reset two-step login': 'delete_workspace',
  'remove custom role': 'delete_workspace',
  'turn off address list': 'delete_workspace',
  entitlements: 'read', 'set entitlements': 'entitlements',
};
const ROLE_CAN: Record<string, PlatformPermission[]> = {
  billing: ['read', 'subscriptions', 'plans', 'billing'],
  support: ['read', 'lifecycle', 'health', 'support', 'voice_lines'],
};
const roleCalls: [string, () => Promise<Response>][] = [...calls,
  ['refetch', () => refetchPOST(req('/api/platform/billing/refetch', { accountId: ACCOUNT, reason: 'Provider says paid' }))]];

function reachedDatabase(): boolean {
  return Object.values(h.db).some((fn) => fn.mock.calls.length > 0) || h.executeRaw.mock.calls.length > 0 || h.checkMfa.mock.calls.length > 0;
}

beforeEach(() => {
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', ADMIN);
  vi.stubEnv('MFA_TEAM_ENFORCEMENT_ENABLED', 'true');
  vi.stubEnv('IP_ALLOWLIST_ENABLED', 'true');
  vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', 'true');
  h.configured = true;
  h.session = { userId: 'u1', sessionId: 's1', accountId: SESSION_ACCOUNT, user: { email: 'Ops@Bodhinox.test' } };
  h.mfa = { factor: true, mfa_verified_at: new Date() };
  h.staffRole = null;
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
    // blockManual not sent: kept as it is (null), never cleared.
    expect(h.db.platformSetLifecycle).toHaveBeenCalledWith({ accountId: ACCOUNT, status: 'active', blockManual: null, reason: 'Review finished, all clear', adminEmail: ADMIN });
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

  it('ca3-a: a price and a balance change pass the origin check, use the session email, and keep the refusals of the database', async () => {
    expect((await voicePricePOST(req('/api/platform/voice/price', PRICE))).status).toBe(201);
    expect(h.db.platformVoicePriceSet).toHaveBeenCalledWith({ paise: 600, validFrom: null, adminEmail: ADMIN, reason: PRICE.reason });
    const wallet = (body: unknown, id = ACCOUNT) => voiceWalletPOST(req(`/api/platform/tenants/${id}/voice-wallet`, body), params(id));
    expect((await wallet(CREDIT, ACCOUNT.toUpperCase())).status).toBe(200);
    expect(h.db.platformVoiceWalletEntry).toHaveBeenCalledWith({ accountId: ACCOUNT, kind: 'credit', paise: 600, topupId: null, requestId: GRANT,
      fromCredit: false, adminEmail: ADMIN, reason: CREDIT.reason });
    expect(h.assertMutation).toHaveBeenCalledTimes(2);
    const { PlatformDbError } = await vi.importActual<typeof import('@/lib/platform/db')>('@/lib/platform/db');
    for (const [code, status] of [['wallet_request_reused', 409], ['wallet_balance_too_low', 409], ['unknown_topup', 404], ['unknown_account', 404]] as const) {
      h.db.platformVoiceWalletEntry.mockRejectedValueOnce(new PlatformDbError(code));
      const refused = await wallet(CREDIT);
      expect([refused.status, (await refused.json()).code]).toEqual([status, code]);
    }
    vi.clearAllMocks();
    h.assertMutation.mockRejectedValueOnce(new ForbiddenError()).mockRejectedValueOnce(new ForbiddenError());
    expect((await wallet(CREDIT)).status).toBe(403);
    expect((await voicePricePOST(req('/api/platform/voice/price', PRICE))).status).toBe(403);
    expect((await wallet(CREDIT, 'nope')).status).toBe(404);
    expect(reachedDatabase()).toBe(false);
  });

  it('ca3-b: changes about lines pass the origin check, use the session email, and only the session says who is an owner', async () => {
    const lines = (body: unknown) => voiceLinesPOST(req('/api/platform/voice/lines', body));
    const declaration = (body: unknown) => voiceDeclarationPOST(req('/api/platform/voice/lines/declaration', body));
    expect((await lines(STEP)).status).toBe(200);
    expect(h.db.platformVoiceLineRequestSet).toHaveBeenCalledWith({ requestId: GRANT, status: 'rejected', reasonCode: 'not_possible', adminEmail: ADMIN, reason: STEP.reason });
    expect((await lines(LINK)).status).toBe(200);
    expect(h.db.platformVoiceProviderLink).toHaveBeenCalledWith({ accountId: ACCOUNT, subaccountId: 'SATEST0001', complianceId: null, adminEmail: ADMIN, reason: LINK.reason });
    expect((await declaration(DECLARE)).status).toBe(200);
    const declared = { lineId: LINE, declared: { on: '2026-01-05', reference: 'REF-1' }, reason: DECLARE.reason };
    expect(h.db.platformVoiceDeclarationSet).toHaveBeenLastCalledWith({ ...declared, adminEmail: ADMIN, actorIsOwner: true });
    expect((await voiceNumberPricePOST(req('/api/platform/voice/lines/number-price', PRICE))).status).toBe(201);
    expect(h.db.platformVoiceNumberPriceSet).toHaveBeenCalledWith({ paise: 600, validFrom: null, adminEmail: ADMIN, reason: PRICE.reason });
    expect(h.assertMutation).toHaveBeenCalledTimes(4);
    // A super admin of the staff list is not an owner, whatever the browser says.
    h.session = { userId: 'u5', sessionId: 's5', user: { email: 'boss@bodhinox.test' } };
    h.staffRole = 'super_admin';
    expect((await declaration({ ...DECLARE, actorIsOwner: true })).status).toBe(400);
    expect((await declaration(DECLARE)).status).toBe(200);
    expect(h.db.platformVoiceDeclarationSet).toHaveBeenLastCalledWith({ ...declared, adminEmail: 'boss@bodhinox.test', actorIsOwner: false });
    vi.clearAllMocks();
    h.assertMutation.mockRejectedValue(new ForbiddenError());
    for (const run of [() => lines(STEP), () => lines(LINK), () => declaration(DECLARE), () => voiceNumberPricePOST(req('/api/platform/voice/lines/number-price', PRICE))])
      expect((await run()).status).toBe(403);
    h.assertMutation.mockReset();
    expect(reachedDatabase()).toBe(false);
  });

  it.each(roleCalls)('%s: asks for its own permission', async (name, call) => {
    await call();
    expect(vi.mocked(platformCan).mock.calls[0]).toEqual(['super_admin', NEEDS[name]]);
  });

  it('ca3-d1: no answer about complaints may be kept by a browser, a refusal neither', async () => {
    for (const [name, call] of calls.filter(([n]) => ['voice complaints', 'record complaint', 'allow number', 'close complaint'].includes(n))) {
      expect((await call()).headers.get('cache-control'), name).toBe('no-store');
      h.staffRole = 'billing';
      h.session = { userId: 'u3', sessionId: 's3', user: { email: 'staff@bodhinox.test' } };
      const refused = await call();
      expect([refused.status, refused.headers.get('cache-control')], name).toEqual([403, 'no-store']);
      h.session = { userId: 'u1', sessionId: 's1', user: { email: 'Ops@Bodhinox.test' } };
    }
    const unknown = await voiceComplaintClosePOST(req('/api/platform/voice/complaints/nope/close', CLOSE), params('nope'));
    expect([unknown.status, unknown.headers.get('cache-control')]).toEqual([404, 'no-store']);
  });

  it('ca3-f: the pilot figures are for 7, 14 or 28 days, 14 when none are named, and no browser keeps them', async () => {
    const pilot = (query: string) => voicePilotGET(req(`/api/platform/voice/pilot${query}`));
    for (const [query, days] of [['', 14], ['?days=7', 7], ['?days=14', 14], ['?days=28', 28]] as const) {
      const response = await pilot(query);
      expect([response.status, response.headers.get('cache-control')], query).toEqual([200, 'no-store']);
      expect(await response.json()).toEqual({ linesOn: false, days: String(days), workspaces: [] });
      expect(h.db.platformVoicePilot).toHaveBeenLastCalledWith(days);
    }
    vi.clearAllMocks();
    for (const query of ['?days=', '?days=8', '?days=07', '?days=14.0', '?days=365', '?days=all']) {
      const response = await pilot(query);
      expect([response.status, (await response.json()).code], query).toEqual([400, 'invalid']);
    }
    expect(reachedDatabase()).toBe(false);
  });

  it('ca3-d1: changes about complaints pass the origin check, use the session email and the workspace named, and an unknown id is not looked up', async () => {
    const send = (body: unknown) => voiceComplaintsPOST(req('/api/platform/voice/complaints', body));
    const close = (body: unknown, id = GRANT) => voiceComplaintClosePOST(req(`/api/platform/voice/complaints/${id}/close`, body), params(id));
    expect((await send(COMPLAINT)).status).toBe(200);
    expect(h.db.platformVoiceComplaintAdd).toHaveBeenCalledWith({ accountId: ACCOUNT, kind: 'unwanted_call', source: 'operator', phone: '919000012345', adminEmail: ADMIN, reason: COMPLAINT.reason });
    expect((await send(ALLOW)).status).toBe(200);
    expect(h.db.platformVoiceDncRemove).toHaveBeenCalledWith({ accountId: ACCOUNT, phone: '919000012345', adminEmail: ADMIN, reason: ALLOW.reason });
    expect((await close(CLOSE, GRANT.toUpperCase())).status).toBe(200);
    expect(h.db.platformVoiceComplaintClose).toHaveBeenCalledWith({ id: GRANT, accountId: ACCOUNT, result: 'solved', adminEmail: ADMIN, reason: CLOSE.reason });
    expect(h.assertMutation).toHaveBeenCalledTimes(3);
    vi.clearAllMocks();
    expect((await close(CLOSE, 'nope')).status).toBe(404);
    for (const response of [await send(null), await send({ ...COMPLAINT, adminEmail: 'evil@x.y' }), await close({ ...CLOSE, adminEmail: 'evil@x.y' }), await close(null)])
      expect([response.status, (await response.json()).code]).toEqual([400, 'invalid']);
    h.assertMutation.mockRejectedValue(new ForbiddenError());
    for (const run of [() => send(COMPLAINT), () => send(ALLOW), () => close(CLOSE)]) expect((await run()).status).toBe(403);
    h.assertMutation.mockReset();
    expect(reachedDatabase()).toBe(false);
  });

  it('sets a subscription with the session email after the origin check; the clean-up is queued in SQL, never run here', async () => {
    const res = await subscriptionPUT(put(`/api/platform/tenants/${ACCOUNT.toUpperCase()}/subscription`, SUBSCRIPTION), params(ACCOUNT.toUpperCase()));
    expect(res.status).toBe(200);
    expect(h.assertMutation).toHaveBeenCalledTimes(1);
    expect(h.db.platformSetSubscription).toHaveBeenCalledWith({
      accountId: ACCOUNT, adminEmail: ADMIN, reason: 'Paid by bank transfer', plan: 'pro', status: 'active', trialEndsAt: null,
      currentPeriodEnd: new Date('2099-01-31T23:59:59.000Z'),
      payment: { amountMinor: 118000, currency: 'INR', paidAt: new Date('2026-11-30T12:00:00.000Z'), reference: 'NEFT 123' },
      acknowledgeProviderSubscription: false,
    });
    expect(await res.json()).toMatchObject({ archived: null, archiveFailed: false, archiveQueued: false });
    h.db.platformSetSubscription.mockResolvedValueOnce({ changed: true, before: { plan_id: 'pro', status: 'active' }, after: { plan_id: 'pro', status: 'cancelled' },
      archiveQueued: true, duplicate: false });
    const cancelled = await subscriptionPUT(put(`/api/platform/tenants/${ACCOUNT}/subscription`,
      { ...SUBSCRIPTION, status: 'cancelled', payment: null, acknowledgeProviderSubscription: true }), params(ACCOUNT));
    expect(await cancelled.json()).toMatchObject({ changed: true, archived: null, archiveFailed: false, archiveQueued: true });
    expect(h.db.platformSetSubscription).toHaveBeenLastCalledWith(expect.objectContaining({ acknowledgeProviderSubscription: true }));
    expect(h.enforcePlanLimits).not.toHaveBeenCalled();
    // The database's refusals keep their codes and statuses.
    const { PlatformDbError } = await vi.importActual<typeof import('@/lib/platform/db')>('@/lib/platform/db');
    for (const [code, status] of [['provider_subscription_live', 409], ['paid_until_required', 400]] as const) {
      h.db.platformSetSubscription.mockRejectedValueOnce(new PlatformDbError(code));
      const refused = await subscriptionPUT(put(`/api/platform/tenants/${ACCOUNT}/subscription`, SUBSCRIPTION), params(ACCOUNT));
      expect(refused.status, code).toBe(status);
      expect((await refused.json()).code).toBe(code);
    }
    expect((await subscriptionPUT(put(`/api/platform/tenants/${ACCOUNT}/subscription`, { ...SUBSCRIPTION, acknowledgeProviderSubscription: 'yes' }),
      params(ACCOUNT))).status).toBe(400);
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

  describe.each(['billing', 'support'])('staff with the %s role', (role) => {
    beforeEach(() => {
      h.session = { userId: 'u5', sessionId: 's5', user: { email: `${role}@bodhinox.test` } };
      h.staffRole = role;
    });

    it.each(roleCalls)('%s: allowed or 403 platform_forbidden by role, never 404', async (name, call) => {
      const response = await call();
      const body = await response.json();
      if (ROLE_CAN[role].includes(NEEDS[name])) {
        expect(response.status, name).not.toBe(404);
        expect(body.code, name).not.toBe('platform_forbidden');
      } else {
        expect(response.status, name).toBe(403);
        expect(body.code, name).toBe('platform_forbidden');
        expect(reachedDatabase(), name).toBe(false);
        expect(h.assertMutation).not.toHaveBeenCalled();
      }
    });
  });

  it('a removed staff member (no active role) gets 404 everywhere', async () => {
    h.session = { userId: 'u6', sessionId: 's6', user: { email: 'former@bodhinox.test' } };
    for (const [name, call] of roleCalls) expect((await call()).status, name).toBe(404);
    expect(reachedDatabase()).toBe(false);
  });

  it('team: session email as the actor, exact bodies, owners refused', async () => {
    expect((await teamPOST(req('/api/platform/team', { email: ' New.Person@Bodhinox.test ', role: 'support', reason: ' Joins support ' }))).status).toBe(201);
    expect(h.db.platformStaffAdd).toHaveBeenCalledWith({ adminEmail: ADMIN, email: 'new.person@bodhinox.test', role: 'support', reason: 'Joins support' });
    expect(h.db.platformStaffList).not.toHaveBeenCalled();
    await teamGET(req('/api/platform/team'));
    expect(h.db.platformStaffList).toHaveBeenCalledWith([ADMIN]);
    await staffPATCH(send('PATCH', `/api/platform/team/${STAFF.toUpperCase()}`, { role: 'billing', reason: 'Moves to billing' }), params(STAFF.toUpperCase()));
    // Owner flags come from PLATFORM_ADMIN_EMAILS on the server, never from the body.
    expect(h.db.platformStaffSetRole).toHaveBeenCalledWith({ adminEmail: ADMIN, actorIsOwner: true, envOwner: true, id: STAFF, role: 'billing', reason: 'Moves to billing' });
    await staffDELETE(send('DELETE', `/api/platform/team/${STAFF}`, { reason: 'Left the company' }), params(STAFF));
    expect(h.db.platformStaffRemove).toHaveBeenCalledWith({ adminEmail: ADMIN, actorIsOwner: true, envOwner: true, id: STAFF, reason: 'Left the company' });
    expect(h.assertMutation).toHaveBeenCalledTimes(3);
    vi.clearAllMocks();

    const owner = await teamPOST(req('/api/platform/team', { email: 'OPS@bodhinox.test', role: 'billing', reason: 'Owner as staff' }));
    expect(owner.status).toBe(409);
    expect((await owner.json()).code).toBe('staff_is_owner');
    for (const body of [
      { email: 'a@b.co', role: 'owner', reason: 'Bad role' },
      { email: 'not-an-email', role: 'support', reason: 'Bad email' },
      { email: 'a@b.co', role: 'support', reason: 'x' },
      { email: 'a@b.co', role: 'support', reason: 'Fine', adminEmail: 'evil@x.y' },
      { email: 'a@b.co', role: 'support' },
      null,
    ]) expect((await teamPOST(req('/api/platform/team', body))).status, JSON.stringify(body)).toBe(400);
    expect((await staffPATCH(send('PATCH', `/api/platform/team/${STAFF}`, { role: 'billing', reason: 'Fine', id: STAFF }), params(STAFF))).status).toBe(400);
    expect((await staffPATCH(send('PATCH', '/api/platform/team/nope', { role: 'billing', reason: 'Fine' }), params('nope'))).status).toBe(404);
    expect((await staffDELETE(send('DELETE', `/api/platform/team/${STAFF}`, {}), params(STAFF))).status).toBe(400);
    expect(reachedDatabase()).toBe(false);
  });

  it('demo: created for the session user and email after the origin check; bodies carry only a reason', async () => {
    expect((await demoPOST(req('/api/platform/demo', { reason: ' Prepare a sales demonstration ' }))).status).toBe(201);
    expect(h.db.platformDemoCreate).toHaveBeenCalledWith(ADMIN, 'u1', 'Prepare a sales demonstration');
    expect((await demoResetPOST(req('/api/platform/demo/reset', { reason: 'Sales demo tomorrow morning' }))).status).toBe(202);
    expect(h.db.platformDemoReset).toHaveBeenCalledWith(ADMIN, 'Sales demo tomorrow morning');
    expect(h.assertMutation).toHaveBeenCalledTimes(2);
    vi.clearAllMocks();
    for (const body of [{}, { reason: 'too short' }, { reason: 42 }, { reason: 'x'.repeat(501) }]) {
      const res = await demoPOST(req('/api/platform/demo', body));
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('reason_required');
      expect((await (await demoResetPOST(req('/api/platform/demo/reset', body))).json()).code).toBe('reason_required');
    }
    expect((await demoPOST(req('/api/platform/demo', { reason: 'Prepare a sales demonstration', ownerUserId: 'u2' }))).status).toBe(400);
    expect((await demoResetPOST(req('/api/platform/demo/reset', { reason: 'Sales demo tomorrow morning', accountId: ACCOUNT }))).status).toBe(400);
    expect((await demoPOST(new Request('https://crm.test/api/platform/demo', { method: 'POST' }))).status).toBe(400);
    expect(reachedDatabase()).toBe(false);
  });

  it('delete workspace: MFA first, then one call with the session email, user and workspace (never the body)', async () => {
    const res = await tenantDELETE(send('DELETE', `/api/platform/tenants/${ACCOUNT.toUpperCase()}`, DELETION), params(ACCOUNT.toUpperCase()));
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ created: true });
    expect(h.assertMutation).toHaveBeenCalledTimes(1);
    expect(h.checkMfa).toHaveBeenCalledWith({}, 'u1', '123456');
    expect(h.db.platformDeleteWorkspace).toHaveBeenCalledWith({ accountId: ACCOUNT, adminEmail: ADMIN, adminUserId: 'u1',
      adminAccountId: SESSION_ACCOUNT, confirmName: 'Acme', reason: 'Customer asked us to erase it' });
    // The preview says whether this is the admin's own current workspace.
    const preview = await (await deletionGET(req(`/api/platform/tenants/${SESSION_ACCOUNT}/deletion`), params(SESSION_ACCOUNT))).json();
    expect(preview.preview.own_workspace).toBe(false);
    h.db.platformDeletionPreview.mockResolvedValueOnce({ ...(await h.db.platformDeletionPreview()), account_id: SESSION_ACCOUNT });
    expect((await (await deletionGET(req(`/api/platform/tenants/${SESSION_ACCOUNT}/deletion`), params(SESSION_ACCOUNT))).json()).preview.own_workspace).toBe(true);
  });

  it('delete workspace: refuses a missing or wrong code and malformed bodies before the database', async () => {
    const call = (body: unknown, id = ACCOUNT) => tenantDELETE(send('DELETE', `/api/platform/tenants/${id}`, body), params(id));
    for (const [code, expected] of [['', 'mfa_required'], ['000000', 'mfa_invalid']] as const) {
      const res = await call({ ...DELETION, mfaCode: code });
      expect(res.status).toBe(401);
      expect((await res.json()).code).toBe(expected);
    }
    expect(h.db.platformDeleteWorkspace).not.toHaveBeenCalled();
    vi.clearAllMocks();
    for (const body of [
      { ...DELETION, adminEmail: 'evil@x.y' },
      { ...DELETION, accountId: SESSION_ACCOUNT },
      { ...DELETION, reason: 'too short' },
      { ...DELETION, reason: 'x'.repeat(1001) },
      { ...DELETION, confirmName: '' },
      { confirmName: 'Acme', reason: 'Customer asked us to erase it' },
      null,
    ]) expect((await call(body)).status, JSON.stringify(body)?.slice(0, 80)).toBe(400);
    expect((await call(DELETION, 'nope')).status).toBe(404);
    expect(reachedDatabase()).toBe(false);
    h.assertMutation.mockRejectedValueOnce(new ForbiddenError());
    expect((await call(DELETION)).status).toBe(403);
    expect(reachedDatabase()).toBe(false);
  });

  it('delete workspace: a wrong name or a refused workspace is answered before the one-time code is used', async () => {
    const call = () => tenantDELETE(send('DELETE', `/api/platform/tenants/${ACCOUNT}`, DELETION), params(ACCOUNT));
    const base = await h.db.platformDeletionPreview();
    vi.clearAllMocks();
    for (const [preview, code, status] of [
      [{ ...base, name: 'Acme Ltd' }, 'name_mismatch', 400],
      [{ ...base, is_demo: true }, 'demo_workspace', 409],
      [{ ...base, deletion_locked: true }, 'locked_workspace', 409],
      [{ ...base, account_id: SESSION_ACCOUNT }, 'own_workspace', 409],
      [{ ...base, live_subscription: true }, 'live_subscription', 409],
      [null, 'unknown_account', 404],
    ] as const) {
      h.db.platformDeletionPreview.mockResolvedValueOnce(preview as never);
      const res = await call();
      expect(res.status, code).toBe(status);
      expect((await res.json()).code).toBe(code);
    }
    expect(h.checkMfa).not.toHaveBeenCalled();
    expect(h.db.platformDeleteWorkspace).not.toHaveBeenCalled();
    // An existing order is no refusal: the database answers created=false after the code check.
    h.db.platformDeletionPreview.mockResolvedValueOnce({ ...base, ordered: true, name: 'Renamed since' } as never);
    expect((await call()).status).toBe(200);
    expect(h.checkMfa).toHaveBeenCalledTimes(1);
  });

  it('delete workspace: passes the database refusals through with their codes', async () => {
    const { PlatformDbError } = await vi.importActual<typeof import('@/lib/platform/db')>('@/lib/platform/db');
    for (const [code, status] of [['demo_workspace', 409], ['own_workspace', 409], ['live_subscription', 409], ['name_mismatch', 400],
      ['unknown_account', 404], ['reason_required', 400], ['locked_workspace', 409]] as const) {
      h.db.platformDeleteWorkspace.mockRejectedValueOnce(new PlatformDbError(code));
      const res = await tenantDELETE(send('DELETE', `/api/platform/tenants/${ACCOUNT}`, DELETION), params(ACCOUNT));
      expect(res.status, code).toBe(status);
      expect((await res.json()).code).toBe(code);
    }
    h.db.platformDeletionPreview.mockResolvedValueOnce(null as never);
    expect((await deletionGET(req(`/api/platform/tenants/${ACCOUNT}/deletion`), params(ACCOUNT))).status).toBe(404);
  });

  it('entitlements: the plan, override and effective values per key', async () => {
    const res = await entitlementsGET(req(`/api/platform/tenants/${ACCOUNT.toUpperCase()}/entitlements`), params(ACCOUNT.toUpperCase()));
    expect(res.status).toBe(200);
    expect(h.db.platformEntitlements).toHaveBeenCalledWith(ACCOUNT);
    const body = await res.json();
    expect(body.plan).toEqual({ id: 'free', name: 'Free', version: 3 });
    expect(body.override).toBeNull();
    expect(body.features.find((f: { key: string }) => f.key === 'contact_export')).toEqual({ key: 'contact_export', plan: false, override: null, effective: false });
    expect(body.limits.find((l: { key: string }) => l.key === 'segments')).toEqual({ key: 'segments', plan: 5, addon: 0, effective: 5, used: 4 });
    h.db.platformEntitlements.mockResolvedValueOnce(null);
    expect((await entitlementsGET(req(`/api/platform/tenants/${ACCOUNT}/entitlements`), params(ACCOUNT))).status).toBe(404);
  });

  it('set entitlements: session email after the origin check, exact body; the clean-up is queued in SQL, never run here', async () => {
    const res = await entitlementsPUT(put(`/api/platform/tenants/${ACCOUNT}/entitlements`, ENTITLEMENTS), params(ACCOUNT));
    expect(res.status).toBe(200);
    expect(h.assertMutation).toHaveBeenCalledTimes(1);
    expect(h.db.platformSetEntitlementOverrides).toHaveBeenCalledWith({ accountId: ACCOUNT, features: { contact_export: true },
      limits: { segments: 2, contacts: null }, expiresAt: new Date('2099-01-31T23:59:59.000Z'), adminEmail: ADMIN, reason: 'Pilot for a partner' });
    expect(await res.json()).toMatchObject({ archived: null, archiveFailed: false, archiveQueued: false });
    const lowered = { plan: { id: 'free', name: 'Free', version: 3, features: {}, limits: { segments: 5 } }, addons: {}, usage: { segments: 4 },
      override: { features: {}, limits: { segments: 2 }, reason: 'Pilot for a partner', set_by_email: ADMIN, updated_at: '2026-12-04T00:00:00.000Z', expires_at: null } };
    h.db.platformEntitlements.mockResolvedValueOnce(await h.db.platformEntitlements()).mockResolvedValueOnce(lowered);
    h.db.platformSetEntitlementOverrides.mockResolvedValueOnce({ changed: true, archiveQueued: true });
    const changed = await (await entitlementsPUT(put(`/api/platform/tenants/${ACCOUNT}/entitlements`, ENTITLEMENTS), params(ACCOUNT))).json();
    expect(h.enforcePlanLimits).not.toHaveBeenCalled();
    expect(changed).toMatchObject({ archived: null, archiveFailed: false, archiveQueued: true, override: { setByEmail: ADMIN, expiresAt: null } });
    expect(changed.limits.find((l: { key: string }) => l.key === 'segments')).toMatchObject({ plan: 5, override: 2, effective: 2 });
    vi.clearAllMocks();

    const call = (body: unknown, id = ACCOUNT) => entitlementsPUT(put(`/api/platform/tenants/${id}/entitlements`, body), params(id));
    for (const body of [
      { ...ENTITLEMENTS, adminEmail: 'evil@x.y' },
      { ...ENTITLEMENTS, features: { contact_export: 'yes' } },
      { ...ENTITLEMENTS, features: { 'Bad Key': true } },
      { ...ENTITLEMENTS, limits: { segments: -1 } },
      { ...ENTITLEMENTS, limits: { segments: 1.5 } },
      { ...ENTITLEMENTS, limits: { segments: '5' } },
      { ...ENTITLEMENTS, expiresAt: 'next month' },
      { ...ENTITLEMENTS, reason: '  x ' },
      { ...ENTITLEMENTS, reason: 'x'.repeat(501) },
      Object.fromEntries(Object.entries(ENTITLEMENTS).filter(([key]) => key !== 'expiresAt')),
      null,
    ]) expect((await call(body)).status, JSON.stringify(body)?.slice(0, 80)).toBe(400);
    expect((await call(ENTITLEMENTS, 'nope')).status).toBe(404);
    expect(reachedDatabase()).toBe(false);
    h.assertMutation.mockRejectedValueOnce(new ForbiddenError());
    expect((await call(ENTITLEMENTS)).status).toBe(403);
    expect(reachedDatabase()).toBe(false);
  });

  it('set entitlements: passes the database refusals through with their codes', async () => {
    const { PlatformDbError } = await vi.importActual<typeof import('@/lib/platform/db')>('@/lib/platform/db');
    for (const [code, status] of [['invalid_entitlement_override', 400], ['invalid_override_expiry', 400], ['reason_required', 400]] as const) {
      h.db.platformSetEntitlementOverrides.mockRejectedValueOnce(new PlatformDbError(code));
      const res = await entitlementsPUT(put(`/api/platform/tenants/${ACCOUNT}/entitlements`, ENTITLEMENTS), params(ACCOUNT));
      expect(res.status, code).toBe(status);
      expect((await res.json()).code).toBe(code);
    }
  });

  it('team: refuses a change that fails the origin/CSRF check', async () => {
    h.assertMutation.mockRejectedValueOnce(new ForbiddenError());
    expect((await teamPOST(req('/api/platform/team', { email: 'a@b.co', role: 'support', reason: 'Joins support' }))).status).toBe(403);
    expect(reachedDatabase()).toBe(false);
  });
});

describe("resetting a member's two-step login (v1.4-q)", () => {
  const reset = (body: unknown, id = ACCOUNT) => mfaResetPOST(req(`/api/platform/tenants/${id}/members/mfa-reset`, body), params(id));
  it('passes the session email, never one from the request', async () => {
    const response = await reset(MFA_RESET);
    expect(await response.json()).toEqual({ changed: true });
    expect(h.db.platformResetMemberMfa).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: STAFF, adminEmail: ADMIN, reason: MFA_RESET.reason });
    expect(h.assertMutation).toHaveBeenCalled();
  });
  it('refuses a bad body, an unknown workspace id and someone who is not a member', async () => {
    for (const body of [{}, { ...MFA_RESET, reason: 'short' }, { ...MFA_RESET, userId: 'x' }, { ...MFA_RESET, adminEmail: 'a@b.test' }])
      expect((await reset(body)).status).toBe(400);
    expect((await reset(MFA_RESET, 'nope')).status).toBe(404);
    expect(h.db.platformResetMemberMfa).not.toHaveBeenCalled();
    h.db.platformResetMemberMfa.mockResolvedValueOnce({ member: false, changed: false });
    const missing = await reset(MFA_RESET);
    expect([missing.status, (await missing.json()).code]).toEqual([404, 'not_member']);
  });
  it('is 404 with the switch off, even for an admin', async () => {
    vi.stubEnv('MFA_TEAM_ENFORCEMENT_ENABLED', '');
    expect((await reset(MFA_RESET)).status).toBe(404);
    expect(h.db.platformResetMemberMfa).not.toHaveBeenCalled();
  });
});

describe("removing a member's custom role (v3.2-a)", () => {
  const clear = (body: unknown, id = ACCOUNT) => customRolePOST(req(`/api/platform/tenants/${id}/members/custom-role`, body), params(id));
  it('works with the switch off, passes the session email and says whether there was one', async () => {
    vi.stubEnv('CUSTOM_ROLES_ENABLED', '');
    expect(await (await clear(MFA_RESET)).json()).toEqual({ changed: true });
    expect(h.db.platformClearCustomRole).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: STAFF, adminEmail: ADMIN, reason: MFA_RESET.reason });
    expect(h.assertMutation).toHaveBeenCalled();
    h.db.platformClearCustomRole.mockResolvedValueOnce({ member: true, changed: false });
    expect(await (await clear(MFA_RESET)).json()).toEqual({ changed: false });
  });
  it('refuses a bad body, an unknown workspace id and someone who is not a member', async () => {
    for (const body of [{}, { ...MFA_RESET, reason: 'short' }, { ...MFA_RESET, reason: 'x'.repeat(501) }, { ...MFA_RESET, adminEmail: 'a@b.test' }])
      expect((await clear(body)).status).toBe(400);
    expect((await clear(MFA_RESET, 'nope')).status).toBe(404);
    expect(h.db.platformClearCustomRole).not.toHaveBeenCalled();
    h.db.platformClearCustomRole.mockResolvedValueOnce({ member: false, changed: false });
    const missing = await clear(MFA_RESET);
    expect([missing.status, (await missing.json()).code]).toEqual([404, 'not_member']);
  });
});

describe("turning off a workspace's list of allowed addresses (v1.4-s)", () => {
  const turnOff = (body: unknown, id = ACCOUNT) => ipOffPOST(req(`/api/platform/tenants/${id}/ip-allowlist/disable`, body), params(id));
  it('passes the session email, drops the cached list and says whether it was on', async () => {
    const forget = vi.spyOn(ipAllowlist, 'forgetIpAllowlist');
    expect(await (await turnOff(IP_OFF)).json()).toEqual({ changed: true });
    expect(h.db.platformDisableIpAllowlist).toHaveBeenCalledWith({ accountId: ACCOUNT, adminEmail: ADMIN, reason: IP_OFF.reason });
    expect(h.assertMutation).toHaveBeenCalled();
    expect(forget).toHaveBeenCalledWith(ACCOUNT);
    h.db.platformDisableIpAllowlist.mockResolvedValueOnce({ changed: false });
    expect(await (await turnOff(IP_OFF)).json()).toEqual({ changed: false });
  });
  it('refuses a bad body or id, and is 404 with the switch off', async () => {
    for (const body of [{}, { reason: 'short' }, { ...IP_OFF, adminEmail: 'a@b.test' }]) expect((await turnOff(body)).status).toBe(400);
    expect((await turnOff(IP_OFF, 'nope')).status).toBe(404);
    vi.stubEnv('IP_ALLOWLIST_ENABLED', '');
    expect((await turnOff(IP_OFF)).status).toBe(404);
    expect(h.db.platformDisableIpAllowlist).not.toHaveBeenCalled();
  });
});
