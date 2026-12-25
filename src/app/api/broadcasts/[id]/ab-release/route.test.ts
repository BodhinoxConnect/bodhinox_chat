import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthError } from '@/lib/auth/errors';

const h = vi.hoisted(() => ({ session: vi.fn(), mutation: vi.fn(), role: vi.fn(), permission: vi.fn(), plan: vi.fn(), choose: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.session, assertMutation: h.mutation }));
vi.mock('@/lib/auth/account', async (original) => ({ ...(await original<object>()), requireRole: h.role }));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: h.permission }));
vi.mock('@/lib/billing/feature-gate', () => ({ requirePlanFeature: h.plan }));
vi.mock('@/lib/broadcasts/ab-winner', () => ({ chooseAbWinner: h.choose }));
import { POST } from './route';

const accountId = randomUUID(), userId = randomUUID(), id = randomUUID();
const post = (body: unknown = { version: 'B' }, campaign: string = id) => POST(
  new Request(`http://localhost/api/broadcasts/${campaign}/ab-release`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }),
  { params: Promise.resolve({ id: campaign }) });

describe('POST /api/broadcasts/[id]/ab-release', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', 'true');
    h.session.mockResolvedValue({ accountId, userId, role: 'agent' });
    h.role.mockResolvedValue({ accountId, userId, role: 'agent' });
    h.choose.mockResolvedValue(40);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('releases the chosen version as the signed-in member', async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, winner: 'B', released: 40 });
    expect(h.mutation).toHaveBeenCalledOnce();
    expect(h.permission).toHaveBeenCalledWith(expect.objectContaining({ accountId, userId }), 'campaigns.send');
    expect(h.plan).toHaveBeenCalledWith(expect.objectContaining({ accountId }), 'broadcasts');
    expect(h.choose).toHaveBeenCalledWith(expect.objectContaining({ accountId, userId, role: 'agent' }), id, 'B');
  });

  it('releases nothing without a session, the CSRF proof, the role, the permission or the plan', async () => {
    for (const [gate, status] of [[h.session, 401], [h.mutation, 403], [h.role, 403], [h.permission, 403], [h.plan, 402]] as const) {
      gate.mockRejectedValueOnce(new AuthError('no', status));
      expect((await post()).status).toBe(status);
    }
    expect(h.choose).not.toHaveBeenCalled();
  });

  it('answers 400 for anything but A or B, and 404 for a bad id or with the switch off', async () => {
    for (const body of ['{', {}, { version: 'C' }, { version: 'A', force: true }]) expect((await post(body)).status).toBe(400);
    expect((await post({ version: 'A' }, 'x')).status).toBe(404);
    vi.stubEnv('CAMPAIGN_AB_TEST_ENABLED', '');
    expect((await post()).status).toBe(404);
    expect(h.choose).not.toHaveBeenCalled();
  });

  it('passes a refusal on with its code', async () => {
    h.choose.mockRejectedValueOnce(new AuthError('gone', 409, 'already_released'));
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'already_released' });
  });
});
