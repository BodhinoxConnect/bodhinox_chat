import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  create: vi.fn(), role: vi.fn(),
  gate: vi.fn<(...args: unknown[]) => Promise<'team' | 'deleting' | null>>(),
}));
vi.mock('@/lib/auth/account', async (original) => ({ ...(await original<typeof import('@/lib/auth/account')>()), requireRole: h.role }));
vi.mock('@/lib/broadcasts/api-campaign', () => ({ createApiCampaign: h.create }));
vi.mock('@/lib/whatsapp/template-team-gate', async (original) => ({ ...(await original<typeof import('@/lib/whatsapp/template-team-gate')>()), templateSendRefusalFor: h.gate }));
import { ForbiddenError } from '@/lib/auth/errors';
import { POST } from './route';

const body = { name: 'API', templateId: 'tpl' };
const post = () => POST(new Request('http://localhost/api/broadcasts/api-campaigns', { method: 'POST', body: JSON.stringify(body) }));

describe('POST /api/broadcasts/api-campaigns', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    h.role.mockResolvedValue({ userId: 'u', accountId: 'a', role: 'agent' });
    h.create.mockResolvedValue({ id: 'c1' });
    h.gate.mockResolvedValue(null);
  });

  it('creates the campaign from the body once the template may be sent', async () => {
    const res = await post();
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: 'c1' });
    expect(h.gate).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'a', userId: 'u', role: 'agent' }), { id: 'tpl' });
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'a', userId: 'u', role: 'agent' }), body);
  });

  it.each([['team', 403, 'template_team_restricted'], ['deleting', 409, 'template_being_deleted']] as const)(
    'creates nothing from a template refused as %s', async (refusal, status, code) => {
      h.gate.mockResolvedValue(refusal);
      const res = await post();
      expect(res.status).toBe(status);
      expect((await res.json()).code).toBe(code);
      expect(h.create).not.toHaveBeenCalled();
    });

  it('refuses a viewer before the template is looked at', async () => {
    h.role.mockRejectedValue(new ForbiddenError('Insufficient workspace role'));
    expect((await post()).status).toBe(403);
    expect(h.gate).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });
});
