import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  send: vi.fn(async () => [{ phone: '1', ok: true }]),
  gate: vi.fn<(...args: unknown[]) => Promise<'team' | 'deleting' | null>>(async () => null),
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({ accountId: 'acct-1', userId: 'user-1', role: 'agent' }),
  toErrorResponse: () => new Response(null, { status: 500 }),
}));
vi.mock('@/lib/audience/http', () => ({ tenantOf: (c: unknown) => c }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: async () => ({ success: true }), rateLimitResponse: vi.fn(), RATE_LIMITS: {} }));
vi.mock('@/lib/broadcasts/test-send', () => ({ sendCampaignTest: h.send }));
vi.mock('@/lib/whatsapp/template-team-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/template-team-gate')>()),
  templateSendRefusalFor: h.gate,
}));
import { POST } from './route';

const member = { accountId: 'acct-1', userId: 'user-1', role: 'agent' };
const body = { templateId: randomUUID(), phones: ['919800000001'], variables: {} };
const post = (input: unknown) => POST(new Request('http://localhost/api/broadcasts/test', { method: 'POST', body: JSON.stringify(input) }));

describe('POST /api/broadcasts/test', () => {
  beforeEach(() => vi.clearAllMocks());

  it('sends the test with the body as given', async () => {
    expect((await post(body)).status).toBe(200);
    expect(h.send).toHaveBeenCalledWith(member, body);
  });

  it.each([['team', 403, 'template_team_restricted'], ['deleting', 409, 'template_being_deleted']] as const)(
    'sends nothing for a template the gate answers %s for', async (refusal, status, code) => {
      h.gate.mockResolvedValueOnce(refusal);
      const res = await post(body);
      expect(res.status).toBe(status);
      expect((await res.json()).code).toBe(code);
      expect(h.gate).toHaveBeenCalledWith(member, { id: body.templateId });
      expect(h.send).not.toHaveBeenCalled();
    });

  it('checks version B too', async () => {
    const b = randomUUID();
    h.gate.mockResolvedValueOnce(null).mockResolvedValueOnce('team');
    expect((await post({ ...body, abTest: { templateId: b } })).status).toBe(403);
    expect(h.gate).toHaveBeenLastCalledWith(member, { id: b });
    expect(h.send).not.toHaveBeenCalled();
  });
});
