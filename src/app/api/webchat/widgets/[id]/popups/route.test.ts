// v2.2-f: the admin pop-up routes: 404 while either switch is off (before the session), admins and owners only, Origin + CSRF
// and a rate limit on writes, 400 for a bad body, and every write drops the widget's cached gate and pop-ups. The real
// tenancy and RLS: src/lib/webchat/popups.integration.test.ts and src/app/api/cross-tenant.routes.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const WIDGET = '33333333-3333-4333-8333-333333333333';
const POPUP = '44444444-4444-4444-8444-444444444444';
const h = vi.hoisted(() => ({
  role: 'admin', rateOk: true, session: vi.fn(), mutation: vi.fn(), tenant: vi.fn(), gate: vi.fn(), cache: vi.fn(),
  store: { listPopups: vi.fn(), listPopupNumbers: vi.fn(), getPopup: vi.fn(), createPopup: vi.fn(), updatePopup: vi.fn(), deletePopup: vi.fn(), listPopupLeads: vi.fn() },
}));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.session, resolveSession: async () => null, resolveEnrollmentSession: async () => null, assertMutation: h.mutation }));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: h.rateOk, limit: 30, remaining: 0, reset: Date.now() + 1000 }),
}));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (ctx: unknown, fn: (tx: unknown) => unknown) => { h.tenant(ctx); return fn({}); } }));
vi.mock('@/lib/webchat/popup-store', () => h.store);
vi.mock('@/lib/webchat/popup-codes', () => ({ forgetPublicPopups: h.cache }));
vi.mock('@/lib/webchat/public-config', () => ({ forgetWidgetGate: h.gate }));

import { ForbiddenError, UnauthorizedError } from '@/lib/auth/errors';
import { WebchatError } from '@/lib/webchat/widgets';
import * as list from './route';
import * as one from './[popupId]/route';
import * as leads from './[popupId]/leads/route';

const input = { name: 'Offer', kind: 'timed', enabled: true, whatsapp_config_id: POPUP,
  content: { headline: 'Hello', body: '', button_label: '', badge: '', fine_print: '', collect_phone: false },
  rules: { pages: { mode: 'all', patterns: [] }, devices: 'all', after_seconds: 5, scroll_percent: null, repeat_days: 7 }, message_text: 'Hi', reply_text: 'Thanks' };
const request = (method: string, body?: unknown) => new Request('http://localhost/x', { method, body: body === undefined ? undefined : JSON.stringify(body) });
const at = (id = WIDGET, popupId = POPUP) => ({ params: Promise.resolve({ id, popupId }) });
const reads = () => [() => list.GET(request('GET'), at()), () => one.GET(request('GET'), at()), () => leads.GET(request('GET'), at())];
const writes = () => [() => list.POST(request('POST', input), at()), () => one.PATCH(request('PATCH', { enabled: false }), at()), () => one.DELETE(request('DELETE'), at())];
const touched = () => Object.values(h.store).some((fn) => fn.mock.calls.length > 0);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WEBCHAT_ENABLED', 'true');
  vi.stubEnv('WEBCHAT_POPUPS_ENABLED', 'true');
  h.role = 'admin';
  h.rateOk = true;
  h.session.mockImplementation(async () => ({ userId: USER, accountId: ACCOUNT, role: h.role, sessionId: 's' }));
  h.mutation.mockResolvedValue(undefined);
  const written = { popup: { id: POPUP }, publicKey: 'wk_x' };
  h.store.listPopups.mockResolvedValue([{ id: POPUP }]);
  h.store.listPopupNumbers.mockResolvedValue([{ id: 'n', phone: '+91 98' }]);
  h.store.getPopup.mockResolvedValue({ id: POPUP });
  h.store.createPopup.mockResolvedValue(written);
  h.store.updatePopup.mockResolvedValue(written);
  h.store.deletePopup.mockResolvedValue({ publicKey: 'wk_x' });
  h.store.listPopupLeads.mockResolvedValue([{ status: 'waiting' }]);
});
afterEach(() => vi.unstubAllEnvs());

it.each(['WEBCHAT_ENABLED', 'WEBCHAT_POPUPS_ENABLED'])('every route answers 404 before the session while %s is off', async (name) => {
  vi.stubEnv(name, '');
  for (const call of [...reads(), ...writes()]) expect((await call()).status).toBe(404);
  expect(h.session).not.toHaveBeenCalled();
  expect(touched()).toBe(false);
});

describe('access', () => {
  it('needs a session', async () => {
    h.session.mockRejectedValue(new UnauthorizedError());
    for (const call of [...reads(), ...writes()]) expect((await call()).status).toBe(401);
    expect(touched()).toBe(false);
  });

  it.each(['viewer', 'agent'])('refuses a %s with 403', async (role) => {
    h.role = role;
    for (const call of [...reads(), ...writes()]) expect((await call()).status).toBe(403);
    expect(touched()).toBe(false);
  });

  it('checks Origin + CSRF on every write and on no read', async () => {
    h.mutation.mockRejectedValue(new ForbiddenError('Invalid CSRF token'));
    for (const call of writes()) expect((await call()).status).toBe(403);
    expect(touched()).toBe(false);
    for (const call of reads()) expect((await call()).status).toBe(200);
  });

  it('answers 429 when rate-limited', async () => {
    h.rateOk = false;
    for (const call of writes()) expect((await call()).status).toBe(429);
    expect(touched()).toBe(false);
  });
});

describe('what they do', () => {
  it('list answers the pop-ups and the numbers, leads the newest codes', async () => {
    expect(await (await list.GET(request('GET'), at())).json()).toEqual({ popups: [{ id: POPUP }], numbers: [{ id: 'n', phone: '+91 98' }] });
    expect(await (await leads.GET(request('GET'), at())).json()).toEqual({ leads: [{ status: 'waiting' }] });
    expect(h.store.getPopup).toHaveBeenCalledWith({}, ACCOUNT, WIDGET, POPUP);
    expect(h.tenant).toHaveBeenCalledWith({ accountId: ACCOUNT, userId: USER, role: 'admin' });
  });

  it('every write drops the cached gate and pop-ups', async () => {
    const statuses = [];
    for (const call of writes()) statuses.push((await call()).status);
    expect(statuses).toEqual([201, 200, 200]);
    expect(h.gate.mock.calls).toEqual([['wk_x'], ['wk_x'], ['wk_x']]);
    expect(h.cache.mock.calls).toEqual([[WIDGET], [WIDGET], [WIDGET]]);
  });

  it('refuses a bad body with 400 and a malformed id with 404', async () => {
    expect((await list.POST(request('POST', { ...input, extra: 1 }), at())).status).toBe(400);
    expect((await one.PATCH(request('PATCH', {}), at())).status).toBe(400);
    expect((await list.GET(request('GET'), at('nope'))).status).toBe(404);
    expect((await one.DELETE(request('DELETE'), at(WIDGET, 'nope'))).status).toBe(404);
    expect((await leads.GET(request('GET'), at(WIDGET, 'nope'))).status).toBe(404);
    expect(touched()).toBe(false);
  });

  it.each([['popup_limit', 409], ['number_not_found', 400], ['not_found', 404]] as const)('passes %s on as %i', async (code, status) => {
    h.store.createPopup.mockRejectedValue(new WebchatError(code));
    const response = await list.POST(request('POST', input), at());
    expect(response.status).toBe(status);
    expect((await response.json()).error).toBe(code);
    expect(h.gate).not.toHaveBeenCalled();
  });
});
