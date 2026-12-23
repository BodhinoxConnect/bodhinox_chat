// The public address of booking apps: switch, limits, answers and what is never logged. The database side is in
// external-bookings.integration.test.ts.
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ resolve: vi.fn(), settings: vi.fn(), process: vi.fn(), problem: vi.fn(), limit: vi.fn(), localLimit: vi.fn() }));
vi.mock('@/lib/integrations/external-bookings/receive', () => ({
  resolveConnectionByToken: h.resolve, loadDeliverySettings: h.settings, processExternalBooking: h.process, recordProblem: h.problem,
}));
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()), checkRateLimit: h.limit, checkLocalRateLimit: h.localLimit,
}));

import { POST } from './route';

const TOKEN = `bhk_${'a'.repeat(43)}`;
const KEY = 'signing-key';
const ok = { success: true, limit: 1, remaining: 1, reset: Date.now() + 60_000 };
const over = { ...ok, success: false, remaining: 0 };
const CALENDLY = JSON.stringify({ event: 'invitee.created', payload: { uri: 'https://api.calendly.com/scheduled_events/E/invitees/I',
  text_reminder_number: '+919876543210', scheduled_event: { start_time: '2027-03-20T04:30:00Z' } } });
const ZOHO = JSON.stringify({ event: 'booked', booking: { booking_id: 'SM-1', iso_start_time: '2027-03-20T10:00:00+05:30' } });
const sign = (raw: string, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac('sha256', KEY).update(`${t}.${raw}`).digest('hex')}`;

function post(app: string, body: BodyInit, headers: Record<string, string> = {}, token = TOKEN) {
  return POST(new Request(`https://crm.test/api/hooks/bookings/${app}/${token}`,
    { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers }, duplex: 'half' } as RequestInit),
  { params: Promise.resolve({ provider: app, token }) });
}
const calendly = (raw = CALENDLY, headers: Record<string, string> = {}) => post('calendly', raw, { 'calendly-webhook-signature': sign(raw), ...headers });
const connection = (provider: string, over_: Record<string, unknown> = {}) =>
  ({ connectionId: 'c1', accountId: 'a1', provider, enabled: true, hourlyCap: 500, ...over_ });

beforeEach(() => {
  vi.stubEnv('EXTERNAL_BOOKINGS_ENABLED', 'true');
  h.resolve.mockResolvedValue(connection('calendly'));
  h.settings.mockResolvedValue({ signingKey: KEY, phoneField: null, defaultCountryCode: null });
  h.process.mockResolvedValue({ outcome: 'created' });
  h.limit.mockResolvedValue(ok);
  h.localLimit.mockReturnValue(ok);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe('POST /api/hooks/bookings/[provider]/[token]', () => {
  it('answers 404 without a limiter or database call while the switch is off', async () => {
    vi.stubEnv('EXTERNAL_BOOKINGS_ENABLED', '');
    expect((await calendly()).status).toBe(404);
    for (const mock of Object.values(h)) expect(mock).not.toHaveBeenCalled();
  });

  it('saves a signed Calendly booking', async () => {
    const res = await calendly();
    expect([res.status, await res.json()]).toEqual([200, { received: true }]);
    expect(h.process).toHaveBeenCalledWith({ accountId: 'a1', connectionId: 'c1', booking: expect.objectContaining({ kind: 'booked', phoneDigits: '919876543210' }) });
    expect(h.limit.mock.calls.map((c) => c[0])).toEqual(['bookingHookMin:c1', 'bookingHookHour:c1']);
  });

  it('answers 410 to Calendly for an unknown address, 404 to Zoho, and 404 for a malformed one or another app', async () => {
    h.resolve.mockResolvedValue(null);
    expect((await calendly()).status).toBe(410);
    expect((await post('zoho', ZOHO)).status).toBe(404);
    h.resolve.mockResolvedValue(connection('zoho_bookings'));
    expect((await calendly()).status).toBe(404);
    h.resolve.mockClear();
    expect((await post('calendly', CALENDLY, {}, 'nope')).status).toBe(404);
    expect((await post('acuity', CALENDLY)).status).toBe(404);
    expect((await post('constructor', CALENDLY)).status).toBe(404);
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.process).not.toHaveBeenCalled();
  });

  it('refuses a body over 256 KB, with or without a content length', async () => {
    expect((await calendly(CALENDLY, { 'content-length': '262145' })).status).toBe(413);
    const stream = new ReadableStream({ start(c) { for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(60_000)); c.close(); } });
    expect((await post('calendly', stream)).status).toBe(413);
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('answers 429 over the limit of the address, the minute and the hour', async () => {
    h.localLimit.mockReturnValueOnce(over);
    expect((await post('calendly', CALENDLY, {}, `bhk_${'b'.repeat(43)}`)).status).toBe(429);
    expect(h.resolve).not.toHaveBeenCalled();
    h.limit.mockResolvedValueOnce(over);
    expect((await calendly()).status).toBe(429);
    h.limit.mockResolvedValueOnce(ok).mockResolvedValueOnce(over);
    expect((await calendly()).status).toBe(429);
    expect(h.process).not.toHaveBeenCalled();
  });

  it('keeps taking the deliveries of a known address when guesses from the same IP used up its limit', async () => {
    expect((await calendly()).status).toBe(200);
    h.localLimit.mockImplementation((key: string) => (key.startsWith('bookingHookIp:') ? over : ok));
    expect((await calendly()).status).toBe(200);
    expect((await post('calendly', CALENDLY, {}, `bhk_${'c'.repeat(43)}`)).status).toBe(429);
    // Once removed, the address counts as a guess again.
    h.resolve.mockResolvedValue(null);
    expect((await calendly()).status).toBe(410);
    expect((await calendly()).status).toBe(429);
  });

  it('limits a known address per IP too, with a higher limit, before the body and the database', async () => {
    const { checkLocalRateLimit } = await vi.importActual<typeof import('@/lib/rate-limit')>('@/lib/rate-limit');
    h.localLimit.mockImplementation(checkLocalRateLimit);
    const ip = { 'x-forwarded-for': '203.0.113.77' };
    expect((await calendly(CALENDLY, { 'x-forwarded-for': '203.0.113.76' })).status).toBe(200);
    // Too large by its header, so each call stops right after the limiter.
    const large = { ...ip, 'content-length': '262145' };
    for (let i = 0; i < 3000; i++) expect((await post('calendly', '{}', large)).status).toBe(413);
    h.resolve.mockClear();
    h.limit.mockClear();
    const stream = new ReadableStream({ start(c) { for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(60_000)); c.close(); } });
    expect((await post('calendly', stream, ip)).status).toBe(429);
    expect((await post('calendly', '{}', large)).status).toBe(429);
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.limit).not.toHaveBeenCalled();
    // Another IP, and an address not known yet from the same IP, have their own counts.
    expect((await calendly(CALENDLY, { 'x-forwarded-for': '203.0.113.78' })).status).toBe(200);
    expect((await post('calendly', '{}', ip, `bhk_${'d'.repeat(43)}`)).status).not.toBe(429);
  });

  it('refuses a missing, wrong or old Calendly signature and processes nothing', async () => {
    for (const signature of ['', sign('{}'), sign(CALENDLY, 1_700_000_000)])
      expect((await calendly(CALENDLY, { 'calendly-webhook-signature': signature })).status).toBe(401);
    expect(h.process).not.toHaveBeenCalled();
    expect(h.problem).not.toHaveBeenCalled();
  });

  it('still checks and processes deliveries of a connection that is switched off, but records no problem for it', async () => {
    h.resolve.mockResolvedValue(connection('calendly', { enabled: false }));
    expect((await calendly(CALENDLY, { 'calendly-webhook-signature': sign('{}') })).status).toBe(401);
    expect((await calendly()).status).toBe(200);
    expect(h.process).toHaveBeenCalledTimes(1);
    expect((await calendly(JSON.stringify({ event: 'invitee.created', payload: {} }))).status).toBe(200);
    expect(h.problem).not.toHaveBeenCalled();
  });

  it('takes Zoho posts as JSON or as a form, with the event in the body or the address', async () => {
    h.resolve.mockResolvedValue(connection('zoho_bookings'));
    h.settings.mockResolvedValue({ signingKey: null, phoneField: null, defaultCountryCode: null });
    expect((await post('zoho', ZOHO)).status).toBe(200);
    const form = new URLSearchParams({ event: 'cancelled', booking: JSON.stringify({ booking_id: 'SM-1' }) }).toString();
    expect((await post('zoho', form, { 'content-type': 'application/x-www-form-urlencoded' })).status).toBe(200);
    expect(h.process.mock.calls.map(([c]) => c.booking.kind)).toEqual(['booked', 'cancelled']);
  });

  it('refuses other content types and bodies that are not an object', async () => {
    expect((await calendly(CALENDLY, { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await calendly(CALENDLY, { 'content-type': 'application/x-www-form-urlencoded' })).status).toBe(415);
    for (const raw of ['[]', 'null', '{', '"x"']) expect((await calendly(raw)).status).toBe(400);
  });

  it('records why a booking was skipped, and ignores other events', async () => {
    expect((await calendly(JSON.stringify({ event: 'invitee.created', payload: {} }))).status).toBe(200);
    expect(h.problem).toHaveBeenCalledWith('a1', 'c1', 'no_id');
    expect(await (await calendly(JSON.stringify({ event: 'other' }))).json()).toEqual({ received: true, ignored: true });
    expect(h.process).not.toHaveBeenCalled();
  });

  it('answers 503 when saving fails, and logs no token, body or phone number', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.process.mockRejectedValueOnce(new Error(`insert failed for ${TOKEN} +919876543210 ${CALENDLY}`));
    expect((await calendly()).status).toBe(503);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/bhk_|9876543210|calendly\.com/);
  });
});
