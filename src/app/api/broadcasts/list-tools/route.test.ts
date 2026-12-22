import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ session: vi.fn(), tenant: vi.fn(), query: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.session }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: h.tenant }));
import { GET } from './route';

const scope = { accountId: randomUUID(), userId: randomUUID(), role: 'agent' as const };
const request = () => new Request('http://localhost/api/broadcasts/list-tools');

describe('GET /api/broadcasts/list-tools', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('CAMPAIGN_LIST_TOOLS_ENABLED', 'true');
    h.session.mockResolvedValue(scope);
    h.tenant.mockImplementation((_scope: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: h.query }));
    h.query.mockResolvedValue([{ display_phone_number: '+91 98765 43210' }]);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('is a plain 404 before the session while the switch is off', async () => {
    vi.stubEnv('CAMPAIGN_LIST_TOOLS_ENABLED', '');
    expect((await GET(request())).status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
  });

  it('suggests the country code of this workspace\'s default number, read as the member', async () => {
    const response = await GET(request());
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ default_country_code: '91', paste_limit: 500 });
    expect(h.tenant.mock.calls[0][0]).toEqual(scope);
    expect(h.query.mock.calls[0].slice(1)).toEqual([scope.accountId]);
  });

  it('suggests nothing without a connected number, and refuses viewers', async () => {
    h.query.mockResolvedValueOnce([]);
    expect(await (await GET(request())).json()).toEqual({ default_country_code: null, paste_limit: 500 });
    h.session.mockResolvedValueOnce({ ...scope, role: 'viewer' });
    expect((await GET(request())).status).toBe(403);
  });
});
