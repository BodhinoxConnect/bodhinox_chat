import { beforeEach, expect, it, vi } from 'vitest';

const FORM = '33333333-3333-4333-8333-333333333333';
const h = vi.hoisted(() => ({ session: {} as Record<string, unknown>, requireSession: vi.fn(), formReport: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireSession: h.requireSession }));
vi.mock('@/lib/rate-limit', async (original) => ({ ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: async () => ({ success: true }) }));
vi.mock('@/lib/analytics/queries', async (original) => ({ ...(await original<typeof import('@/lib/analytics/queries')>()),
  runAnalytics: (_context: unknown, run: (tx: unknown, zone: string) => unknown) => run({}, 'Asia/Kolkata') }));
vi.mock('@/lib/whatsapp/forms/report', () => ({ formReport: h.formReport }));

import { UnauthorizedError } from '@/lib/auth/errors';
import { GET } from './route';

const get = (query = '', id = FORM) => GET(new Request(`http://localhost/r${query}`), { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('FORM_REPORTS_ENABLED', 'true');
  h.requireSession.mockResolvedValue({ userId: 'u', accountId: 'a', role: 'agent' });
  h.formReport.mockResolvedValue({ sent: 1, limited: false });
});

it('answers 404 before the session while the switch is off or not exactly true, and for an id that is none', async () => {
  for (const value of ['', 'false', 'TRUE', '1']) {
    vi.stubEnv('FORM_REPORTS_ENABLED', value);
    expect((await get()).status).toBe(404);
  }
  vi.stubEnv('FORM_REPORTS_ENABLED', 'true');
  expect((await get('', 'nope')).status).toBe(404);
  expect(h.requireSession).not.toHaveBeenCalled();
});

it('needs a session, and answers 404 for a form of another workspace', async () => {
  h.requireSession.mockRejectedValueOnce(new UnauthorizedError());
  expect((await get()).status).toBe(401);
  h.formReport.mockResolvedValueOnce(null);
  expect((await get()).status).toBe(404);
});

it('takes at most 90 days', async () => {
  const res = await get('?from=2026-01-01&to=2026-06-30');
  expect(res.status).toBe(400);
  expect((await res.json()).code).toBe('range_too_long');
  const ok = await get('?preset=90d');
  expect(ok.status).toBe(200);
  expect((await ok.json()).range).toMatchObject({ days: 90, timezone: 'Asia/Kolkata' });
});

it('offers segments only to agents and above in Contacts who see every chat', async () => {
  const segments = async () => (await (await get()).json()).segments;
  expect(await segments()).toBe(true);
  h.requireSession.mockResolvedValueOnce({ userId: 'u', accountId: 'a', role: 'viewer' });
  expect(await segments()).toBe(false);
  h.formReport.mockResolvedValueOnce({ sent: 1, limited: true });
  expect(await segments()).toBe(false);
  h.requireSession.mockResolvedValueOnce({ userId: 'u', accountId: 'a', role: 'admin',
    customRole: { id: 'r', name: 'No contacts', baseRole: 'admin', access: { automation: 'admin', contacts: 'none' } } });
  expect(await segments()).toBe(false);
});
