import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { UnauthorizedError } from '@/lib/auth/errors';

const h = vi.hoisted(() => ({ account: vi.fn() }));
vi.mock('@/lib/auth/account', async (original) => ({ ...(await original<typeof import('@/lib/auth/account')>()), getCurrentAccount: h.account }));

import { AUTOMATION_TOOL_IDS, RECOMMENDED_SCOPES } from '@/lib/integrations/automation-tools/config';
import { GET } from './route';

beforeEach(() => {
  vi.stubEnv('AUTOMATION_TOOLS_ENABLED', 'true');
  vi.stubEnv('AUTOMATION_TOOL_LINKS', '');
  vi.stubEnv('APP_URL', 'https://crm.test');
  h.account.mockResolvedValue({ accountId: 'a1', userId: 'u1', role: 'agent', account: { id: 'a1', name: 'Private name' } });
});
afterEach(() => vi.unstubAllEnvs());

describe('GET /api/account/automation-tools', () => {
  it('answers 404 before looking at the caller while the switch is off', async () => {
    vi.stubEnv('AUTOMATION_TOOLS_ENABLED', '');
    expect((await GET()).status).toBe(404);
    expect(h.account).not.toHaveBeenCalled();
  });

  it('needs a session', async () => {
    h.account.mockRejectedValue(new UnauthorizedError('Unauthorized'));
    expect((await GET()).status).toBe(401);
  });

  it('gives any member the tools, the API address and the scopes, and nothing else', async () => {
    vi.stubEnv('AUTOMATION_TOOL_LINKS', JSON.stringify({ zapier: 'https://zapier.example.com/app', make: 'http://make.example.com', other: 'https://other.example.com' }));
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toEqual({
      tools: AUTOMATION_TOOL_IDS.map((id) => ({ id, url: id === 'zapier' ? 'https://zapier.example.com/app' : null })),
      apiBaseUrl: 'https://crm.test/api/v1',
      scopes: [...RECOMMENDED_SCOPES],
    });
  });
});
