// Backlog 186: the alert settings of a WhatsApp form and of a web form share their routes (lib/whatsapp/forms/alerts-http).
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ requireRole: vi.fn(), get: vi.fn(), save: vi.fn() }));
vi.mock('@/lib/auth/account', async (original) => ({ ...(await original<typeof import('@/lib/auth/account')>()), requireRole: h.requireRole }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true }) }));
vi.mock('@/lib/whatsapp/forms/alerts', () => ({ getFormAlerts: h.get, saveFormAlerts: h.save }));

import { ForbiddenError } from '@/lib/auth/errors';
import * as web from '@/app/api/web-forms/[id]/alerts/route';
import * as whatsapp from './route';

const FORM = '33333333-3333-4333-8333-333333333333';
const alerts = { on: true, ratingField: null, ratingMax: null, fields: [] };
const params = (id = FORM) => ({ params: Promise.resolve({ id }) });
const get = (routes: typeof web = whatsapp, id?: string) => routes.GET(new Request('http://localhost/r'), params(id));
const put = (routes: typeof web = whatsapp) => routes.PUT(new Request('http://localhost/r', { method: 'PUT', body: '{"on":true}' }), params());

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('FORM_ALERTS_ENABLED', 'true');
  vi.stubEnv('WEB_FORMS_ENABLED', 'true');
  h.requireRole.mockResolvedValue({ userId: 'u', accountId: 'a', role: 'admin' });
  h.get.mockResolvedValue(alerts);
  h.save.mockResolvedValue(alerts);
});

it('answers 404 before the session while a switch is off and for an id that is none', async () => {
  vi.stubEnv('FORM_ALERTS_ENABLED', '');
  for (const res of [await get(), await put(), await get(web), await put(web)]) expect(res.status).toBe(404);
  vi.stubEnv('FORM_ALERTS_ENABLED', 'true');
  vi.stubEnv('WEB_FORMS_ENABLED', '');
  expect((await get(web)).status).toBe(404);
  expect((await get(whatsapp, 'nope')).status).toBe(404);
  expect(h.requireRole).not.toHaveBeenCalled();
});

it('lets members read and only admins write, each kind on its own table', async () => {
  expect((await get()).status).toBe(200);
  expect(h.requireRole).toHaveBeenLastCalledWith('viewer');
  expect((await put(web)).status).toBe(200);
  expect(h.requireRole).toHaveBeenLastCalledWith('admin');
  expect(h.get.mock.calls[0][1]).toBe('whatsapp');
  expect(h.save.mock.calls[0][1]).toBe('web');
  h.requireRole.mockRejectedValueOnce(new ForbiddenError('no'));
  expect((await put()).status).toBe(403);
  expect(h.save).toHaveBeenCalledTimes(1);
});

it('answers 404 for another workspace\'s form and 400 for wrong settings', async () => {
  h.get.mockResolvedValueOnce(null);
  h.save.mockResolvedValueOnce(null).mockResolvedValueOnce('invalid');
  expect((await get()).status).toBe(404);
  expect((await put()).status).toBe(404);
  expect((await put()).status).toBe(400);
});
