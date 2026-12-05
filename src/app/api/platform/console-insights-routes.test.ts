// The console insight routes (revenue, trial extension, workspace notes, job dismissal, subscribers export) behave
// like every other /api/platform route: 404 to non-admins, 401 signed out, MFA first, each its own permission
// (revenue 'billing', trial 'subscriptions', dismiss 'health', notes and export every role), the CSRF / origin check
// on every write, and malformed input refused before the database. The export is formula-safe CSV, audited, and
// has its own per-admin limit.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError, UnauthorizedError } from '@/lib/auth/errors';

const ADMIN = 'ops@bodhinox.test';
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const NOTE = '33333333-3333-4333-8333-333333333333';
const JOB = '44444444-4444-4444-8444-444444444444';

const h = vi.hoisted(() => ({
  session: null as null | { userId: string; sessionId: string; accountId?: string; user: { email: string } },
  mfa: { factor: true, mfa_verified_at: new Date() as Date | null },
  staffRole: null as string | null,
  badOrigin: false,
  exportLimited: false,
  db: {
    platformRevenue: vi.fn(async (): Promise<unknown> => ({ pricesSet: false, mrrMinor: {} })),
    platformExtendTrial: vi.fn(async (): Promise<unknown> => ({ changed: true, after: null })),
    platformNotes: vi.fn(async (): Promise<unknown[]> => [{ id: '33333333-3333-4333-8333-333333333333', authorEmail: 'ops@bodhinox.test', body: 'Hi', createdAt: 'x' }]),
    platformNoteAdd: vi.fn(async (): Promise<unknown> => ({ id: '33333333-3333-4333-8333-333333333333', authorEmail: 'ops@bodhinox.test', body: 'Hi', createdAt: 'x' })),
    platformNoteDelete: vi.fn(async (): Promise<boolean> => true),
    platformDismissJob: vi.fn(async (): Promise<string> => 'dismissed'),
    platformTenants: vi.fn(async (): Promise<unknown[]> => []),
    platformPlans: vi.fn(async (): Promise<unknown[]> => [{ id: 'pro', name: 'Growth' }]),
  },
  audit: vi.fn(async () => 'audit-id'),
}));

vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => {
    if (!h.session) throw new UnauthorizedError();
    return h.session;
  },
  resolveSession: async () => h.session,
  assertMutation: async () => {
    if (h.badOrigin) throw new ForbiddenError('Invalid origin');
  },
}));
vi.mock('@/lib/db/prisma', () => ({
  platformDatabaseConfigured: () => true,
  getAuthPrisma: () => ({ $queryRaw: async () => [h.mfa] }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: (key: string) => ({ success: !(key.startsWith('platform:export:') && h.exportLimited) }),
}));
vi.mock('@/lib/platform/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/platform/db')>();
  return { PlatformDbError: actual.PlatformDbError, ...h.db, platformStaffRole: async () => h.staffRole };
});
vi.mock('@/lib/platform/audit', () => ({ recordPlatformAudit: h.audit, hashRequestIp: () => 'ip-hash' }));

import { GET as revenueGET } from './revenue/route';
import { POST as trialPOST } from './tenants/[id]/trial/route';
import { GET as notesGET, POST as notesPOST } from './tenants/[id]/notes/route';
import { DELETE as noteDELETE } from './tenants/[id]/notes/[noteId]/route';
import { POST as dismissPOST } from './health/jobs/[id]/dismiss/route';
import { POST as exportPOST } from './tenants/export/route';

const req = (path: string, body?: unknown, method = 'POST') => new Request(`https://crm.test${path}`,
  body === undefined ? undefined : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const trialBody = { days: 7, reason: 'Owner asked for one more week', trialEndsAt: '2026-12-10T10:00:00.123Z' };

type Call = [name: string, run: () => Promise<Response>, allowed: string[], write: boolean];
const calls: Call[] = [
  ['revenue', () => revenueGET(req('/api/platform/revenue')), ['billing'], false],
  ['trial', () => trialPOST(req(`/api/platform/tenants/${ACCOUNT}/trial`, trialBody), params(ACCOUNT)), ['billing'], true],
  ['notes list', () => notesGET(req(`/api/platform/tenants/${ACCOUNT}/notes`), params(ACCOUNT)), ['billing', 'support'], false],
  ['note add', () => notesPOST(req(`/api/platform/tenants/${ACCOUNT}/notes`, { body: 'Hi' }), params(ACCOUNT)), ['billing', 'support'], true],
  ['note delete', () => noteDELETE(req(`/api/platform/tenants/${ACCOUNT}/notes/${NOTE}`, {}, 'DELETE'),
    { params: Promise.resolve({ id: ACCOUNT, noteId: NOTE }) }), ['billing', 'support'], true],
  ['dismiss', () => dismissPOST(req(`/api/platform/health/jobs/${JOB}/dismiss`, { reason: 'Known outage' }), params(JOB)), ['support'], true],
  ['export', () => exportPOST(req('/api/platform/tenants/export', {})), ['billing', 'support'], true],
];

const reachedDatabase = () => Object.values(h.db).some((fn) => fn.mock.calls.length > 0);

beforeEach(() => {
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', ADMIN);
  h.session = { userId: 'u1', sessionId: 's1', user: { email: 'Ops@Bodhinox.test' } };
  h.mfa = { factor: true, mfa_verified_at: new Date() };
  h.staffRole = null;
  h.badOrigin = false;
  h.exportLimited = false;
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe('platform console insight routes', () => {
  it.each(calls)('%s: 404 for a non-admin, 401 signed out, MFA first', async (_name, call) => {
    h.session = { userId: 'u2', sessionId: 's2', user: { email: 'owner@customer.example' } };
    expect((await call()).status).toBe(404);
    h.session = null;
    expect((await call()).status).toBe(401);
    h.session = { userId: 'u1', sessionId: 's1', user: { email: ADMIN } };
    h.mfa = { factor: true, mfa_verified_at: new Date(Date.now() - 13 * 3_600_000) };
    expect((await (await call()).json()).code).toBe('mfa_step_up_required');
    expect(reachedDatabase()).toBe(false);
  });

  it.each(calls)('%s: serves only the roles with its permission, and checks the origin of a write', async (_name, call, allowed, write) => {
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'someone-else@bodhinox.test');
    for (const role of ['billing', 'support']) {
      h.staffRole = role;
      const res = await call();
      if (allowed.includes(role)) expect(res.status, role).toBe(200);
      else expect([res.status, (await res.json()).code], role).toEqual([403, 'platform_forbidden']);
    }
    if (!write) return;
    vi.clearAllMocks();
    h.staffRole = allowed[0];
    h.badOrigin = true;
    expect((await call()).status).toBe(403);
    expect(reachedDatabase()).toBe(false);
  });

  it('refuses malformed trial extensions, notes and dismissals before the database', async () => {
    for (const body of [{ ...trialBody, days: 30 }, { ...trialBody, reason: 'too short' }, { ...trialBody, trialEndsAt: 'soon' }, { ...trialBody, extra: 1 }, null])
      expect((await trialPOST(req(`/api/platform/tenants/${ACCOUNT}/trial`, body), params(ACCOUNT))).status).toBe(400);
    expect((await trialPOST(req('/api/platform/tenants/x/trial', trialBody), params('x'))).status).toBe(404);
    for (const body of [{ body: '' }, { body: '   ' }, { body: 'x'.repeat(2001) }, { body: 'ok', author: 'x' }, {}])
      expect((await notesPOST(req(`/api/platform/tenants/${ACCOUNT}/notes`, body), params(ACCOUNT))).status).toBe(400);
    expect((await dismissPOST(req(`/api/platform/health/jobs/${JOB}/dismiss`, { reason: 'x' }), params(JOB))).status).toBe(400);
    expect((await dismissPOST(req(`/api/platform/health/jobs/${JOB}/dismiss`, { reason: 'x'.repeat(501) }), params(JOB))).status).toBe(400);
    expect((await noteDELETE(req(`/api/platform/tenants/${ACCOUNT}/notes/x`, {}, 'DELETE'), { params: Promise.resolve({ id: ACCOUNT, noteId: 'x' }) })).status).toBe(404);
    expect(reachedDatabase()).toBe(false);
  });

  it('passes the seen trial end, trims notes, marks your own, and answers 404 for a note you did not write', async () => {
    await trialPOST(req(`/api/platform/tenants/${ACCOUNT.toUpperCase()}/trial`, trialBody), params(ACCOUNT.toUpperCase()));
    expect(h.db.platformExtendTrial).toHaveBeenCalledWith({ accountId: ACCOUNT, adminEmail: ADMIN, days: 7,
      reason: trialBody.reason, expectedTrialEndsAt: new Date(trialBody.trialEndsAt) });
    const added = await (await notesPOST(req(`/api/platform/tenants/${ACCOUNT}/notes`, { body: '  Hi  ' }), params(ACCOUNT))).json();
    expect(h.db.platformNoteAdd).toHaveBeenCalledWith(ACCOUNT, ADMIN, 'Hi');
    expect(added.note.mine).toBe(true);
    h.db.platformNoteDelete.mockResolvedValueOnce(false);
    expect((await noteDELETE(req(`/api/platform/tenants/${ACCOUNT}/notes/${NOTE}`, {}, 'DELETE'), { params: Promise.resolve({ id: ACCOUNT, noteId: NOTE }) })).status)
      .toBe(404);
  });

  it('answers 409 for an uncertain send and accepts a repeat dismissal', async () => {
    h.db.platformDismissJob.mockResolvedValueOnce('needs_reconciliation');
    const res = await dismissPOST(req(`/api/platform/health/jobs/${JOB}/dismiss`, { reason: 'Looks fine' }), params(JOB));
    expect([res.status, (await res.json()).code]).toEqual([409, 'needs_reconciliation']);
    h.db.platformDismissJob.mockResolvedValueOnce('already_dismissed');
    expect((await dismissPOST(req(`/api/platform/health/jobs/${JOB}/dismiss`, { reason: 'Looks fine' }), params(JOB))).status).toBe(200);
  });

  it('exports formula-safe CSV with customer plan names, audits it first, and limits each admin', async () => {
    h.db.platformTenants.mockResolvedValueOnce([{ accountId: ACCOUNT, name: '=cmd|"/c calc"!A1', slug: null, ownerName: '@owner', ownerEmail: 'o@x.test',
      planId: 'pro', planVersion: 1, subscriptionStatus: 'active', subscriptionState: 'paid', trialEndsAt: null, currentPeriodEnd: null,
      createdAt: '2026-12-01T00:00:00.000Z', lastSignInAt: null, whatsappNumbers: 1, instagramAccounts: 0, memberCount: 2, cursorAt: 'x' }]);
    const res = await exportPOST(req('/api/platform/tenants/export', { search: ' Acme ', state: 'paid', plan: null }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="bodhinox-subscribers-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(res.headers.get('x-export-truncated')).toBe('0');
    const text = await res.text();
    expect(text).toContain(`"'=cmd|""/c calc""!A1"`);
    expect(text).toContain(`"'@owner"`);
    expect(text).toContain('"Growth"');
    expect(text).not.toContain('cursorAt');
    expect(h.db.platformTenants).toHaveBeenCalledWith({ search: 'Acme', cursor: null, limit: 100, state: 'paid', plan: null });
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'tenants.exported',
      detail: { rows: 1, truncated: false, state: 'paid', plan: null, search: true } }));

    for (const body of [{ state: 'everything' }, { plan: 'Bad Plan' }, { search: 'x', limit: 5 }])
      expect((await exportPOST(req('/api/platform/tenants/export', body))).status).toBe(400);
    h.exportLimited = true;
    vi.clearAllMocks();
    const limited = await exportPOST(req('/api/platform/tenants/export', {}));
    expect([limited.status, (await limited.json()).code]).toEqual([429, 'rate_limited']);
    expect(h.audit).not.toHaveBeenCalled();
    expect(reachedDatabase()).toBe(false);
  });

  it('returns no file when the export cannot be audited', async () => {
    h.audit.mockRejectedValueOnce(new Error('audit down'));
    expect((await exportPOST(req('/api/platform/tenants/export', {}))).status).toBe(500);
  });
});
