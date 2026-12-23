import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthError } from '@/lib/auth/errors';

const h = vi.hoisted(() => ({ session: vi.fn(), mutation: vi.fn(), limit: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.session, assertMutation: h.mutation }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: h.limit, rateLimitResponse: () => new Response(null, { status: 429 }), RATE_LIMITS: { adminAction: {} },
}));
const lib = vi.hoisted(() => ({
  archiveTemplates: vi.fn(), unarchiveTemplates: vi.fn(), setTemplateTeams: vi.fn(), requestTemplateDeletes: vi.fn(),
  readTemplateUsage: vi.fn(), listHiddenTemplates: vi.fn(), listTeamLimits: vi.fn(),
}));
vi.mock('@/lib/whatsapp/template-organise', async (importOriginal) => {
  const { ORGANISE_LIMITS, UnknownTeamError } = await importOriginal<typeof import('@/lib/whatsapp/template-organise')>();
  return { ORGANISE_LIMITS, UnknownTeamError, ...lib };
});
import { UnknownTeamError } from '@/lib/whatsapp/template-organise';
import { GET, POST } from './route';

const member = { accountId: randomUUID(), userId: randomUUID(), role: 'admin' };
const id = randomUUID(), other = randomUUID(), team = randomUUID();
const url = 'http://localhost/api/whatsapp/templates/organise';
const post = (body: unknown) => POST(new Request(url, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }));
const get = () => GET(new Request(url));
const untouched = () => Object.values(lib).every((fn) => fn.mock.calls.length === 0);

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', 'true');
  h.session.mockResolvedValue(member);
  h.limit.mockResolvedValue({ success: true });
  lib.archiveTemplates.mockResolvedValue([id]);
  lib.unarchiveTemplates.mockResolvedValue([id]);
  lib.setTemplateTeams.mockResolvedValue([id]);
  lib.requestTemplateDeletes.mockResolvedValue([{ id, result: 'queued' }]);
  lib.readTemplateUsage.mockResolvedValue({ [id]: { flows: 1, automations: 0, sequences: 0, blocking: 0 } });
  lib.listHiddenTemplates.mockResolvedValue([]);
  lib.listTeamLimits.mockResolvedValue([]);
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/whatsapp/templates/organise', () => {
  it('does not exist while the switch is off', async () => {
    vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', '');
    expect((await get()).status).toBe(404);
    expect((await post({ action: 'archive', ids: [id] })).status).toBe(404);
    expect(h.session).not.toHaveBeenCalled();
    expect(untouched()).toBe(true);
  });

  it.each(['agent', 'viewer'])('refuses a %s', async (role) => {
    h.session.mockResolvedValue({ ...member, role });
    expect((await get()).status).toBe(403);
    expect((await post({ action: 'delete', ids: [id] })).status).toBe(403);
    expect(untouched()).toBe(true);
  });

  it('refuses a request without its CSRF proof, and one over the rate limit', async () => {
    h.mutation.mockRejectedValueOnce(new AuthError('Invalid CSRF proof', 403));
    expect((await post({ action: 'delete', ids: [id] })).status).toBe(403);
    h.limit.mockResolvedValueOnce({ success: false });
    expect((await post({ action: 'delete', ids: [id] })).status).toBe(429);
    expect(untouched()).toBe(true);
  });

  it.each<[string, unknown]>([
    ['an unknown action', { action: 'purge', ids: [id] }],
    ['no ids', { action: 'archive', ids: [] }],
    ['101 ids', { action: 'archive', ids: Array.from({ length: 101 }, () => randomUUID()) }],
    ['a repeated id', { action: 'archive', ids: [id, id.toUpperCase()] }],
    ['an id that is not one', { action: 'archive', ids: ['x'] }],
    ['21 teams', { action: 'set_teams', ids: [id], team_ids: Array.from({ length: 21 }, () => randomUUID()) }],
    ['teams left out', { action: 'set_teams', ids: [id] }],
    ['an unknown field', { action: 'archive', ids: [id], account_id: other }],
    ['broken JSON', '{'],
    ['more than 16 KB', JSON.stringify({ action: 'archive', ids: [id] }) + ' '.repeat(16_384)],
  ])('refuses %s', async (_name, body) => {
    expect((await post(body)).status).toBe(400);
    expect(untouched()).toBe(true);
  });

  it('runs each action for the session\'s workspace and answers per template', async () => {
    const archived = await post({ action: 'archive', ids: [id, other] });
    expect(archived.status).toBe(200);
    expect(await archived.json()).toEqual({ results: [{ id, result: 'done' }, { id: other, result: 'not_found' }] });
    expect(lib.archiveTemplates).toHaveBeenCalledWith(member, [id, other]);
    expect((await post({ action: 'unarchive', ids: [id] })).status).toBe(200);
    expect(lib.unarchiveTemplates).toHaveBeenCalledWith(member, [id]);
    expect((await post({ action: 'set_teams', ids: [id], team_ids: [team] })).status).toBe(200);
    expect(lib.setTemplateTeams).toHaveBeenCalledWith(member, [id], [team]);
    expect(await (await post({ action: 'delete', ids: [id] })).json()).toEqual({ results: [{ id, result: 'queued' }] });
    expect(lib.requestTemplateDeletes).toHaveBeenCalledWith(member, [id]);
  });

  it('only reads for "usage"', async () => {
    const answer = await (await post({ action: 'usage', ids: [id, other] })).json();
    expect(answer).toEqual({
      results: [{ id, result: 'done' }, { id: other, result: 'not_found' }],
      usage: { [id]: { flows: 1, automations: 0, sequences: 0, blocking: 0 } },
    });
    expect(lib.requestTemplateDeletes).not.toHaveBeenCalled();
  });

  it('names a team that is not this workspace\'s', async () => {
    lib.setTemplateTeams.mockRejectedValueOnce(new UnknownTeamError());
    const res = await post({ action: 'set_teams', ids: [id], team_ids: [team] });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('unknown_team');
  });

  it('lists the hidden templates and the limits', async () => {
    lib.listTeamLimits.mockResolvedValueOnce([{ template_id: id, team_ids: [team] }]);
    const res = await get();
    expect(await res.json()).toEqual({ hidden: [], limits: [{ template_id: id, team_ids: [team] }] });
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(lib.listHiddenTemplates).toHaveBeenCalledWith(member);
  });
});
