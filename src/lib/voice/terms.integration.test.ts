// ca3-d1 on PostgreSQL through the real route, sessions and roles: only the owner accepts the AI calling terms, once, and only the version that counts
// at that moment. What an accepted version does for a line is in line-onboarding.integration.test.ts.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { setRouteHeader } from '@/lib/auth/route-header';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, signedRequest, type FixtureUser, type SignedRequestOptions, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { q } from '@/test/tenancy/voice';
import { acceptVoiceTerms } from './terms';

const terms = vi.hoisted(() => ({ text: '# Invented terms' as string | null }));
vi.mock('./terms-text', () => ({ callingTermsText: () => terms.text }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

describe.skipIf(!fixtureDatabaseUrls())('accepting the AI calling terms on PostgreSQL (ca3-d1)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;

  async function ask(user: FixtureUser, method: 'GET' | 'POST', body?: unknown, options?: SignedRequestOptions) {
    const request = await signedRequest(user, method, '/api/voice/terms', body, options);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const response = await callRoute((await import('@/app/api/voice/terms/route') as unknown as Record<string, Parameters<typeof callRoute>[0]>)[method], request, {});
    return { status: response.status, body: await response.json() as { code?: string; terms?: { version: string | null; accepted_at: string | null } } };
  }
  const accept = (version: string, user = a.users.owner, options?: SignedRequestOptions) => ask(user, 'POST', { version }, options);
  const stored = (t = a) => q<{ version: string; accepted_by: string }>('SELECT version, accepted_by::text FROM voice_terms_acceptances WHERE account_id = $1 ORDER BY accepted_at, version', [t.accountId]);
  const audits = () => q("SELECT user_id::text, resource_id, metadata FROM audit_logs WHERE account_id = $1 AND action = 'voice.terms.accepted' ORDER BY created_at, id", [a.accountId]);

  beforeAll(async () => { ({ a, b } = await createTenantPair({ label: 'voiceterms' })); }, 120_000);
  beforeEach(async () => {
    terms.text = '# Invented terms';
    for (const [name, value] of Object.entries({ VOICE_AGENT_ENABLED: 'true', VOICE_LINES_ENABLED: 'true', VOICE_TERMS_VERSION: '2027-01' })) vi.stubEnv(name, value);
    const both = [[a.accountId, b.accountId]];
    await q('DELETE FROM voice_terms_acceptances WHERE account_id = ANY($1::uuid[])', both);
    await q("DELETE FROM audit_logs WHERE account_id = ANY($1::uuid[]) AND action = 'voice.terms.accepted'", both);
    await q('DELETE FROM role_permission_restrictions WHERE account_id = ANY($1::uuid[])', both);
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('the owner accepts, also twice at once, and the first time stays; an admin sees when', async () => {
    expect((await ask(a.users.admin, 'GET')).body).toEqual({ terms: { version: '2027-01', accepted_at: null } });
    const [one, two] = await Promise.all([accept('2027-01'), accept('2027-01')]);
    expect([one.status, two.status]).toEqual([200, 200]);
    expect(one.body).toEqual({ terms: { version: '2027-01', accepted_at: expect.any(String) } });
    expect(two.body).toEqual(one.body);
    expect((await accept('2027-01')).body).toEqual(one.body);
    expect((await ask(a.users.admin, 'GET')).body).toEqual(one.body);
    expect(await stored()).toEqual([{ version: '2027-01', accepted_by: a.users.owner.userId }]);
    expect(await audits()).toEqual([{ user_id: a.users.owner.userId, resource_id: null, metadata: { version: '2027-01' } }]);
    expect((await ask(b.users.admin, 'GET')).body).toEqual({ terms: { version: '2027-01', accepted_at: null } });
  });

  it('takes only the version that counts now: a page that was open for long, or a guess, is refused', async () => {
    await accept('2027-01');
    vi.stubEnv('VOICE_TERMS_VERSION', '2027-02');
    expect((await ask(a.users.owner, 'GET')).body).toEqual({ terms: { version: '2027-02', accepted_at: null } });
    for (const version of ['2027-01', '2027-03', '2027-02 ']) expect(await accept(version), version).toEqual({ status: 409, body: { error: 'terms_changed', code: 'terms_changed' } });
    expect((await accept('2027-02')).status).toBe(200);
    expect((await stored()).map((row) => row.version)).toEqual(['2027-01', '2027-02']);
  });

  it.each<[string, () => void]>([
    ['no version is set', () => { vi.stubEnv('VOICE_TERMS_VERSION', ''); }],
    ['there is no text', () => { terms.text = null; }],
  ])('nothing can be accepted while %s', async (_name, take) => {
    take();
    expect((await ask(a.users.owner, 'GET')).body).toEqual({ terms: { version: null, accepted_at: null } });
    expect(await accept('2027-01')).toMatchObject({ status: 409, body: { code: 'terms_changed' } });
    expect((await accept('')).status).toBe(400);
    expect(await stored()).toEqual([]);
  });

  it('nobody but the owner accepts, not past the route either', async () => {
    for (const role of ['admin', 'agent', 'viewer'] as const) {
      expect((await accept('2027-01', a.users[role])).status, role).toBe(403);
      await expect(acceptVoiceTerms({ accountId: a.accountId, userId: a.users[role].userId, role }, '2027-01'), role).rejects.toThrow(/row-level security/);
    }
    // Nor in the name of the owner, nor for another workspace.
    await expect(acceptVoiceTerms({ accountId: a.accountId, userId: b.users.owner.userId, role: 'admin' }, '2027-01')).rejects.toThrow();
    for (const options of [{ omitCsrf: true }, { origin: 'https://other.example' }]) expect((await accept('2027-01', a.users.owner, options)).status).toBe(403);
    for (const role of ['agent', 'viewer'] as const) expect((await ask(a.users[role], 'GET')).status, role).toBe(403);
    vi.stubEnv('VOICE_LINES_ENABLED', '');
    for (const answer of [await accept('2027-01'), await ask(a.users.owner, 'GET')]) expect(answer).toMatchObject({ status: 404, body: { code: 'not_found' } });
    expect([await stored(), await stored(b), await audits()]).toEqual([[], [], []]);
  });
});
