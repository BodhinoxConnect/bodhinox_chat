// v2.4-f: the staff web form routes: switch off 404 before the session, roles, rate limit. Real RLS: drafts.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222', ID = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ role: 'admin', requireRole: vi.fn(), limit: vi.fn(), list: vi.fn(), create: vi.fn(), get: vi.fn(), update: vi.fn(), remove: vi.fn(), drafts: vi.fn(), settings: vi.fn(), saveSettings: vi.fn() }));
vi.mock('@/lib/auth/account', async () => {
  const { hasMinRole } = await import('@/lib/auth/roles');
  return {
    requireRole: h.requireRole.mockImplementation(async (minimum: Parameters<typeof hasMinRole>[1]) => {
      if (!hasMinRole(h.role as Parameters<typeof hasMinRole>[0], minimum)) throw Object.assign(new Error('role'), { status: 403 });
      return { accountId: ACCOUNT, userId: USER, role: h.role };
    }),
    toErrorResponse: (error: { status?: number }) => Response.json({ error: 'auth' }, { status: error?.status ?? 500 }),
  };
});
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit }));
vi.mock('@/lib/web-forms/service', async (original) => ({
  ...(await original<typeof import('@/lib/web-forms/service')>()),
  listWebForms: h.list, createWebForm: h.create, getWebForm: h.get, updateWebForm: h.update, deleteWebForm: h.remove, listWebFormDrafts: h.drafts,
  getWebFormSettings: h.settings, updateWebFormSettings: h.saveSettings,
}));

import { WebFormError } from '@/lib/web-forms/service';
import { GET as list, POST as create } from './route';
import { DELETE as remove, GET as get, PATCH as patch } from './[id]/route';
import { GET as responses } from './[id]/responses/route';
import { GET as settings, PATCH as saveSettings } from './settings/route';

const params = { params: Promise.resolve({ id: ID }) };
const req = (method: string, body?: unknown, path = `/api/web-forms/${ID}`) =>
  new Request(`http://x${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const FORM = { id: ID, public_key: 'abcdefghijkl', name: 'F' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WEB_FORMS_ENABLED', 'true');
  vi.stubEnv('APP_URL', 'https://app.example.test');
  h.role = 'admin';
  h.limit.mockResolvedValue({ success: true, limit: 10, remaining: 9, reset: 0 });
  h.list.mockResolvedValue([]);
  h.create.mockResolvedValue(FORM);
  h.get.mockResolvedValue(FORM);
  h.update.mockResolvedValue(FORM);
  h.remove.mockResolvedValue(true);
  h.drafts.mockResolvedValue({ drafts: [], next: null });
  h.settings.mockResolvedValue({ answer_retention_days: 180 });
  h.saveSettings.mockResolvedValue({ answer_retention_days: 90 });
});
afterEach(() => vi.unstubAllEnvs());

describe('staff web form routes', () => {
  it.each(['', 'TRUE'])('answer 404 with the switch %j, before the session', async (value) => {
    vi.stubEnv('WEB_FORMS_ENABLED', value);
    for (const res of [await list(), await create(req('POST', { name: 'x' }, '/api/web-forms')), await get(req('GET'), params),
      await patch(req('PATCH', {}), params), await remove(req('DELETE'), params), await responses(req('GET'), params),
      await settings(), await saveSettings(req('PATCH', { answer_retention_days: 90 }))]) expect(res.status).toBe(404);
    expect(h.requireRole).not.toHaveBeenCalled();
  });

  it('left-c: the list carries the public address of each form', async () => {
    h.list.mockResolvedValue([{ ...FORM, status: 'live' }]);
    expect(await (await list()).json()).toEqual({ forms: [{ ...FORM, status: 'live', url: 'https://app.example.test/f/abcdefghijkl' }] });
  });

  it('let a viewer read and refuse viewer writes with 403', async () => {
    h.role = 'viewer';
    expect((await list()).status).toBe(200);
    const one = await get(req('GET'), params);
    expect(await one.json()).toEqual({ form: FORM, url: 'https://app.example.test/f/abcdefghijkl' });
    expect((await responses(req('GET', undefined, `/api/web-forms/${ID}/responses?status=open`), params)).status).toBe(200);
    expect(h.drafts).toHaveBeenCalledWith(expect.objectContaining({ accountId: ACCOUNT, role: 'viewer' }), ID, { status: 'open', cursor: null });
    for (const res of [await create(req('POST', { name: 'x' }, '/api/web-forms')), await patch(req('PATCH', { name: 'y' }), params), await remove(req('DELETE'), params)]) {
      expect(res.status).toBe(403);
    }
    expect(h.create).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('let an admin create, update and delete, each under the admin-action rate limit', async () => {
    expect((await create(req('POST', { name: 'x' }, '/api/web-forms'))).status).toBe(201);
    expect((await patch(req('PATCH', { name: 'y' }), params)).status).toBe(200);
    expect((await remove(req('DELETE'), params)).status).toBe(200);
    expect(h.limit).toHaveBeenCalledTimes(3);
    expect(h.limit).toHaveBeenCalledWith(`webforms:write:${USER}`, expect.anything());
    h.limit.mockResolvedValue({ success: false, limit: 10, remaining: 0, reset: Date.now() + 1000 });
    expect((await create(req('POST', { name: 'x' }, '/api/web-forms'))).status).toBe(429);
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it('settings: every member reads, only an admin saves, under the admin-action limit', async () => {
    const save = () => saveSettings(req('PATCH', { answer_retention_days: 90 }, '/api/web-forms/settings'));
    h.role = 'viewer';
    expect(await (await settings()).json()).toEqual({ answer_retention_days: 180 });
    h.role = 'agent';
    expect((await save()).status).toBe(403);
    expect(h.saveSettings).not.toHaveBeenCalled();
    h.role = 'admin';
    const saved = await save();
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ answer_retention_days: 90 });
    expect(h.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ accountId: ACCOUNT, role: 'admin' }), { answer_retention_days: 90 });
    h.saveSettings.mockRejectedValueOnce(new WebFormError('invalid_retention', 400));
    const bad = await save();
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ code: 'invalid_retention' });
    h.limit.mockResolvedValue({ success: false, limit: 10, remaining: 0, reset: Date.now() + 1000 });
    expect((await save()).status).toBe(429);
    expect(h.saveSettings).toHaveBeenCalledTimes(2);
  });

  it('map service errors to code-only answers and unknown ids to 404', async () => {
    h.create.mockRejectedValueOnce(new WebFormError('limit', 409));
    const res = await create(req('POST', { name: 'x' }, '/api/web-forms'));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: 'limit' });
    h.get.mockResolvedValueOnce(null);
    expect((await get(req('GET'), params)).status).toBe(404);
    h.remove.mockResolvedValueOnce(false);
    expect((await remove(req('DELETE'), params)).status).toBe(404);
    expect((await responses(req('GET', undefined, `/api/web-forms/${ID}/responses?status=bad`), params)).status).toBe(400);
  });
});
