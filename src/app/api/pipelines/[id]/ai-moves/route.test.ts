import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'admin', limited: false, save: vi.fn(), read: vi.fn(), can: vi.fn() }));
vi.mock('@/lib/auth/account', async (original) => {
  const { hasMinRole } = await import('@/lib/auth/roles');
  const actual = await original<typeof import('@/lib/auth/account')>();
  return { ...actual, requireRole: async (min: 'admin') => {
    if (!hasMinRole(h.role as 'admin', min)) throw new actual.ForbiddenError('no');
    return { accountId: 'acc', userId: 'user', role: h.role };
  } };
});
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: h.can }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock('@/lib/pipelines/ai-moves', async (original) => ({ ...(await original<typeof import('@/lib/pipelines/ai-moves')>()), readDealMoves: h.read, saveDealMoves: h.save }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: !h.limited, limit: 1, remaining: 0, reset: Date.now() }) }));

import { areaOfPath } from '@/lib/auth/route-areas';
import { BoardError } from '@/lib/pipelines/board';
import { GET, PUT } from './route';

const ID = '00000000-0000-4000-8000-000000000001';
const move = { from_stage_id: '00000000-0000-4000-8000-000000000002', to_stage_id: '00000000-0000-4000-8000-000000000003', when: 'asks for the price' };
const context = { params: Promise.resolve({ id: ID }) };
const url = `https://x.test/api/pipelines/${ID}/ai-moves`;
const get = () => GET(new Request(url), context);
const put = (body: unknown) => PUT(new Request(url, { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body) }), context);

beforeEach(() => {
  h.role = 'admin'; h.limited = false;
  h.save.mockReset(); h.can.mockReset(); h.read.mockReset().mockResolvedValue([move]);
  vi.stubEnv('AI_DEAL_STAGES_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/pipelines/[id]/ai-moves', () => {
  it('any member reads, also with the switch off', async () => {
    h.role = 'viewer';
    const response = await get();
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ available: true, moves: [move] });
    vi.stubEnv('AI_DEAL_STAGES_ENABLED', '1');
    expect(await (await get()).json()).toEqual({ available: false, moves: [move] });
    h.read.mockRejectedValue(new BoardError('not_found', 404));
    expect((await get()).status).toBe(404);
  });

  it('an admin with the AI settings saves the whole list', async () => {
    expect((await put({ moves: [move] })).status).toBe(200);
    expect(h.save).toHaveBeenCalledWith({}, { accountId: 'acc', userId: 'user' }, ID, [move]);
    expect(h.can).toHaveBeenCalledWith(expect.anything(), 'ai.settings');
  });

  it('400, 403, 429 and 404 while off save nothing', async () => {
    for (const body of ['{', { moves: [{ ...move, status: 'won' }] }, { moves: Array(21).fill(move) }]) expect((await put(body)).status).toBe(400);
    for (const role of ['agent', 'viewer']) { h.role = role; expect((await put({ moves: [] })).status).toBe(403); }
    h.role = 'owner'; h.limited = true;
    expect((await put({ moves: [] })).status).toBe(429);
    h.limited = false;
    vi.stubEnv('AI_DEAL_STAGES_ENABLED', '');
    expect((await put({ moves: [] })).status).toBe(404);
    expect(h.save).not.toHaveBeenCalled();
  });

  it('belongs to the deals area', () => { expect(areaOfPath(`/api/pipelines/${ID}/ai-moves`)).toBe('deals'); });
});
