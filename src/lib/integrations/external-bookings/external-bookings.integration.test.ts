// Bookings from Calendly and Zoho Bookings on PostgreSQL with the constrained roles: signed post -> one read-only
// appointment, its history and its jobs, in any delivery order and under concurrency. Also the settings routes, the
// read-only guards, tenancy and the database rules. Calendly's API is a stubbed fetch and Meta is never called.
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sends = vi.hoisted(() => ({ text: vi.fn(), template: vi.fn(), interactive: vi.fn() }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/automations/meta-send', async (original) => ({
  ...(await original<typeof import('@/lib/automations/meta-send')>()),
  engineSendText: sends.text, engineSendTemplate: sends.template, engineSendInteractive: sends.interactive,
}));

import { GET as LIST, POST as CREATE } from '@/app/api/appointments/external-connections/route';
import { DELETE, PATCH } from '@/app/api/appointments/external-connections/[id]/route';
import { PATCH as CHANGE } from '@/app/api/appointments/[id]/route';
import { POST as HOOK } from '@/app/api/hooks/bookings/[provider]/[token]/route';
import { cancelAppointment } from '@/lib/appointments/booking';
import { lockKeys } from '@/lib/appointments/keys';
import { handleReminderAction, reminderActionId } from '@/lib/appointments/reminder-actions';
import { handleAppointmentReminderJob } from '@/lib/appointments/reminders';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { hashHookToken } from '@/lib/integrations/incoming-hooks/token';
import { decrypt } from '@/lib/whatsapp/encryption';
import { callRoute } from '@/test/tenancy/request-scope';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture,
} from '@/test/tenancy/fixtures';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const BASE = 'https://crm.tenancy.test/api/appointments/external-connections';
const API = 'https://api.calendly.com';
const phone = () => `+9197${randomInt(10_000_000, 99_999_999)}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** One base for the whole run: read again in each call, two equal times would differ across a minute boundary. */
const THIS_MINUTE = Math.floor(Date.now() / 60_000) * 60_000;
/** A whole-minute moment some days ahead. */
const ahead = (days: number, hours = 0) => new Date(THIS_MINUTE + days * DAY + hours * HOUR);
const calendlyFetch = vi.fn<typeof fetch>();
const realFetch = globalThis.fetch;
let a: TenantFixture, b: TenantFixture;
/** Who the Calendly token belongs to: somebody new for each connection, unless a test says otherwise. */
const somebody = () => ({ user: `${API}/users/${randomUUID()}`, organization: `${API}/organizations/${randomUUID()}`, admin: true });
let tokenOwner = somebody;

async function api(user: FixtureUser, handler: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>, method: string, id = '', body?: unknown) {
  return callRoute<{ id: string }>(handler, await signedRequest(user, method, id ? `${BASE}/${id}` : BASE, body), { id });
}
interface Connection { id: string; token: string; key: string }
const target = (t: TenantFixture) => ({ service_id: t.ids.appointment_services, location_id: t.ids.appointment_locations });

async function connect(provider: 'calendly' | 'zoho_bookings', over: Record<string, unknown> = {}, t = a): Promise<Connection> {
  const res = await api(t.users.owner, CREATE, 'POST', '', {
    provider, name: 'Bookings', ...target(t), ...(provider === 'calendly' ? { access_token: 'calendly-token-value-0001' } : {}), ...over });
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(201);
  if (provider === 'zoho_bookings') return { id: body.connection.id, token: body.url.split('/').pop(), key: '' };
  expect(body.url).toBeUndefined();
  const sent = calendlyFetch.mock.calls.filter(([, init]) => init?.method === 'POST').at(-1)!;
  const { url, signing_key } = JSON.parse(sent[1]!.body as string);
  return { id: body.connection.id, token: url.split('/').pop(), key: signing_key };
}

function deliver(app: string, c: Connection, body: unknown, over: { key?: string } = {}) {
  const raw = JSON.stringify(body);
  const t = Math.floor(Date.now() / 1000);
  return HOOK(new Request(`https://crm.tenancy.test/api/hooks/bookings/${app}/${c.token}`, { method: 'POST', body: raw, headers: {
    'content-type': 'application/json',
    ...(app === 'calendly' ? { 'calendly-webhook-signature': `t=${t},v1=${createHmac('sha256', over.key ?? c.key).update(`${t}.${raw}`).digest('hex')}` } : {}),
  } }), { params: Promise.resolve({ provider: app, token: c.token }) });
}
const invitee = () => `${API}/scheduled_events/${randomUUID()}/invitees/${randomUUID()}`;
const created = (uri: string, start: Date | string | null, over: Record<string, unknown> = {}, end?: Date) => ({
  event: 'invitee.created',
  payload: { uri, name: 'Asha', email: 'asha@example.com', text_reminder_number: '+919812345678',
    scheduled_event: { name: 'Intro call', start_time: start instanceof Date ? start.toISOString() : start,
      end_time: end?.toISOString(), location: { join_url: 'https://zoom.us/j/1' } }, ...over },
});
const canceled = (uri: string, rescheduled = false) => ({ event: 'invitee.canceled', payload: { uri, rescheduled } });
const zoho = (event: string, id: string, start: Date | null, over: Record<string, unknown> = {}) => ({
  event, booking: { booking_id: id, service_name: 'Consultation', customer_name: 'Ravi', customer_contact_no: '+919812345679',
    iso_start_time: start?.toISOString(), ...over } });
const save = async (app: string, c: Connection, body: unknown) => expect((await deliver(app, c, body)).status).toBe(200);

interface Row { id: string; status: string; source: string; version: number; start_at: Date; end_at: Date; contact_id: string | null; service_name: string; meeting_url: string | null; timezone: string }
const saved = (c: Connection) => q<Row>(`SELECT * FROM appointments WHERE source_ref LIKE 'ext:' || $1 || ':%' ORDER BY created_at`, [c.id]);
const jobs = async (id: string) => (await q<{ dedupe_key: string }>(
  `SELECT dedupe_key FROM jobs WHERE dedupe_key LIKE 'appt-%:' || $1 || ':%' ORDER BY dedupe_key`, [id])).map((j) => j.dedupe_key.replace(`:${id}`, ''));
const history = async (id: string) => (await q<{ kind: string }>('SELECT kind FROM appointment_events WHERE appointment_id=$1 ORDER BY version', [id])).map((e) => e.kind);
const state = async (c: Connection) => (await q<{ last_problem: string | null; last_received_at: Date | null; last_saved_at: Date | null }>(
  'SELECT last_problem, last_received_at, last_saved_at FROM external_booking_connections WHERE id=$1', [c.id]))[0];
const setFeature = (t: TenantFixture, features: Record<string, boolean>, limits: Record<string, number> = {}) => q(
  `INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email) VALUES($1,$2,$3,'test','t@example.invalid')
   ON CONFLICT (account_id) DO UPDATE SET features=EXCLUDED.features, limits=EXCLUDED.limits`, [t.accountId, JSON.stringify(features), JSON.stringify(limits)]);

describe.skipIf(!fixtureDatabaseUrls())('bookings from Calendly and Zoho Bookings on PostgreSQL', { timeout: 120_000 }, () => {
  let calendly: Connection, zohoApp: Connection;

  beforeAll(async () => {
    process.env.EXTERNAL_BOOKINGS_ENABLED = 'true';
    process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);
    process.env.APP_URL ||= 'https://crm.tenancy.test';
    vi.stubGlobal('fetch', ((input: RequestInfo | URL, init?: RequestInit) =>
      new URL(input instanceof Request ? input.url : input).origin === API ? calendlyFetch(input, init) : realFetch(input, init)) as typeof fetch);
    calendlyFetch.mockImplementation(async (input, init) => {
      if (init?.body && !tokenOwner().admin && JSON.parse(init.body as string).scope === 'organization') return new Response('{}', { status: 403 });
      const { user, organization } = tokenOwner();
      const resource = String(input).endsWith('/users/me') ? { uri: user, current_organization: organization }
        : { uri: `${API}/webhook_subscriptions/${randomUUID()}` };
      return new Response(JSON.stringify({ resource }), { status: init?.method === 'POST' ? 201 : 200 });
    });
    ({ a, b } = await createTenantPair({ label: 'extbk' }));
    for (const t of [a, b]) await setFeature(t, { appointments: true });
    calendly = await connect('calendly');
    zohoApp = await connect('zoho_bookings');
  }, 120_000);

  beforeEach(() => {
    for (const mock of Object.values(sends)) mock.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.x' });
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    delete process.env.EXTERNAL_BOOKINGS_ENABLED;
    if (a && b) {
      for (const t of [a, b]) {
        await q('DELETE FROM outbound_intents WHERE account_id=$1', [t.accountId]);
        await q('DELETE FROM jobs WHERE tenant_id=$1', [t.accountId]);
      }
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });

  describe('Calendly', () => {
    it('saves a booking as a confirmed appointment with its customer, history and jobs', async () => {
      const start = ahead(5), number = phone();
      await save('calendly', calendly, created(invitee(), start, { text_reminder_number: number }, new Date(start.getTime() + 45 * 60_000)));
      const row = (await saved(calendly)).at(-1)!;
      expect(row).toMatchObject({ status: 'confirmed', source: 'calendly', version: 1, start_at: start, end_at: new Date(start.getTime() + 45 * 60_000),
        service_name: 'Intro call', meeting_url: 'https://zoom.us/j/1', timezone: 'Asia/Kolkata' });
      expect((await q('SELECT name FROM contacts WHERE id=$1 AND account_id=$2 AND phone_normalized=$3', [row.contact_id, a.accountId, number.slice(1)]))).toEqual([{ name: 'Asha' }]);
      expect(await history(row.id)).toEqual(['confirmed']);
      expect(await jobs(row.id)).toEqual(expect.arrayContaining(['appt-evt:v1:confirmed', 'appt-ntf:v1:confirmation', 'appt-rem:v1:24h', 'appt-rem:v1:2h']));
      expect((await jobs(row.id)).filter((k) => k.startsWith('appt-mtg'))).toEqual([]);
      expect(await state(calendly)).toMatchObject({ last_problem: null, last_received_at: expect.any(Date), last_saved_at: expect.any(Date) });
    });

    it('makes one appointment from eight deliveries at once, and a redelivery writes nothing', async () => {
      const before = (await saved(calendly)).length;
      const body = created(invitee(), ahead(6), { text_reminder_number: phone() });
      const answers = await Promise.all(Array.from({ length: 8 }, () => deliver('calendly', calendly, body)));
      expect(answers.map((r) => r.status)).toEqual(Array(8).fill(200));
      const rows = await saved(calendly);
      expect(rows).toHaveLength(before + 1);
      const row = rows.at(-1)!, queued = await jobs(row.id);
      await save('calendly', calendly, body);
      expect(await jobs(row.id)).toEqual(queued);
      expect(await history(row.id)).toEqual(['confirmed']);
    });

    it.each([['cancel first', true], ['new booking first', false]])('moves the same appointment on a reschedule (%s)', async (_n, cancelFirst) => {
      const c = await connect('calendly', { name: `Move ${cancelFirst}` });
      const [first, second] = [invitee(), invitee()];
      const old = created(first, ahead(4), { text_reminder_number: phone() });
      await save('calendly', c, old);
      const moved = created(second, ahead(7), { old_invitee: first, text_reminder_number: phone() });
      for (const body of cancelFirst ? [canceled(first, true), moved] : [moved, canceled(first, true)]) await save('calendly', c, body);
      const [row, ...rest] = await saved(c);
      expect(rest).toEqual([]);
      expect(row).toMatchObject({ status: 'confirmed', version: 2, start_at: ahead(7) });
      expect(await history(row.id)).toEqual(['confirmed', 'rescheduled']);
      expect(await jobs(row.id)).toEqual(expect.arrayContaining(['appt-ntf:v2:rescheduled', 'appt-rem:v2:24h', 'appt-rem:v2:2h']));
      // The first booking delivered again, late, does not move it back.
      await save('calendly', c, old);
      expect((await saved(c))[0]).toMatchObject({ version: 2, start_at: ahead(7) });
      await save('calendly', c, canceled(second));
      expect((await saved(c))[0]).toMatchObject({ status: 'cancelled', version: 3 });
    });

    it('makes one appointment when the reschedule arrives before the booking it replaces', async () => {
      const c = await connect('calendly', { name: 'Early move' });
      const [first, second] = [invitee(), invitee()];
      await save('calendly', c, created(second, ahead(7), { old_invitee: first }));
      await save('calendly', c, created(first, ahead(4)));
      expect(await saved(c)).toEqual([expect.objectContaining({ version: 1, start_at: ahead(7) })]);
    });

    it('saves a reschedule with its customer when the old booking is cancelled here while it waits its turn', async () => {
      const c = await connect('calendly', { name: 'Race' });
      const [first, second] = [invitee(), invitee()];
      const number = phone();
      await save('calendly', c, created(first, ahead(4), { text_reminder_number: number }));
      const staff = await fixtureOwnerPool().connect();
      let answer: Promise<Response>;
      try {
        await staff.query('BEGIN');
        await staff.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKeys.externalConnection(a.accountId, c.id)]);
        answer = deliver('calendly', c, created(second, ahead(7), { old_invitee: first, text_reminder_number: number }));
        await vi.waitFor(async () => expect(await q("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted")).toHaveLength(1), { timeout: 15_000, interval: 50 });
        await staff.query("UPDATE appointments SET status='cancelled', cancel_reason='other', version=version+1 WHERE source_ref LIKE 'ext:' || $1 || ':%'", [c.id]);
        await staff.query('COMMIT');
      } finally {
        staff.release(true);
      }
      expect((await answer).status).toBe(200);
      const [old, fresh, ...rest] = await saved(c);
      expect(rest).toEqual([]);
      expect(old.status).toBe('cancelled');
      expect(fresh).toMatchObject({ status: 'confirmed', start_at: ahead(7), contact_id: old.contact_id });
      expect(await jobs(fresh.id)).toEqual(expect.arrayContaining(['appt-ntf:v1:confirmation', 'appt-rem:v1:24h']));
    });

    it.each([
      ['the last one first', ['A', 'C', 'B', '-A', '-B']],
      ['all backwards', ['C', 'B', 'A', '-B', '-A']],
      ['cancels first', ['-A', '-B', 'C', 'B', 'A']],
      ['a cancel before its own booking', ['A', '-B', 'B', 'C', '-A']],
    ])('ends with one appointment at the last time after two reschedules: %s', async (_n, order) => {
      const c = await connect('calendly', { name: 'Chain' }, b);
      const [A, B, C] = [invitee(), invitee(), invitee()];
      const number = phone();
      const bodies: Record<string, unknown> = {
        A: created(A, ahead(3), { text_reminder_number: number }), B: created(B, ahead(5), { old_invitee: A, text_reminder_number: number }),
        C: created(C, ahead(7), { old_invitee: B, text_reminder_number: number }), '-A': canceled(A, true), '-B': canceled(B, true),
      };
      for (const step of [...order, ...order]) await save('calendly', c, bodies[step]);
      const rows = await saved(c);
      const open = rows.filter((r) => r.status === 'confirmed');
      expect(open).toEqual([expect.objectContaining({ start_at: ahead(7) })]);
      for (const row of rows) {
        // The customer is never told of a cancel, and a retired appointment has no job left for its current version but its event.
        expect((await jobs(row.id)).filter((k) => k.endsWith(':cancelled') && k.startsWith('appt-ntf'))).toEqual([]);
        if (row.status !== 'confirmed') expect((await jobs(row.id)).filter((k) => k.includes(`:v${row.version}:`))).toEqual([`appt-evt:v${row.version}:cancelled`]);
      }
      expect(await q('SELECT DISTINCT appointment_id::text AS id FROM external_booking_refs WHERE connection_id=$1', [c.id])).toEqual([{ id: open[0].id }]);
      await save('calendly', c, canceled(C));
      expect((await saved(c)).filter((r) => r.status === 'confirmed')).toEqual([]);
      expect((await api(b.users.owner, DELETE, 'DELETE', c.id)).status).toBe(200);
    });

    it('makes nothing when a cancelled booking arrives before the one it replaced', async () => {
      const c = await connect('calendly', { name: 'Late first' }, b);
      const [first, second] = [invitee(), invitee()];
      await save('calendly', c, canceled(second));
      await save('calendly', c, created(second, ahead(6), { old_invitee: first }));
      await save('calendly', c, created(first, ahead(4)));
      expect(await saved(c)).toEqual([]);
      expect((await api(b.users.owner, DELETE, 'DELETE', c.id)).status).toBe(200);
    });

    it('cancels once, and tells the customer', async () => {
      const uri = invitee();
      await save('calendly', calendly, created(uri, ahead(8), { text_reminder_number: phone() }));
      await save('calendly', calendly, canceled(uri));
      await save('calendly', calendly, canceled(uri));
      const row = (await saved(calendly)).at(-1)!;
      expect(row).toMatchObject({ status: 'cancelled', version: 2, cancel_reason: 'other' });
      expect(await jobs(row.id)).toContain('appt-ntf:v2:cancelled');
      expect(await history(row.id)).toEqual(['confirmed', 'cancelled']);
    });

    it('makes nothing from a booking whose cancel arrived first, and cancels the one it replaced', async () => {
      const c = await connect('calendly', { name: 'Tombstone' });
      const [first, second] = [invitee(), invitee()];
      await save('calendly', c, created(first, ahead(4)));
      await save('calendly', c, canceled(second));
      await save('calendly', c, created(second, ahead(6), { old_invitee: first }));
      expect(await saved(c)).toEqual([expect.objectContaining({ status: 'cancelled', version: 2 })]);
      const lone = invitee();
      await save('calendly', c, canceled(lone));
      await save('calendly', c, created(lone, ahead(6)));
      expect(await saved(c)).toHaveLength(1);
    });

    it('refuses a delivery signed with another key and saves nothing', async () => {
      const before = (await saved(calendly)).length;
      expect((await deliver('calendly', calendly, created(invitee(), ahead(5)), { key: 'x'.repeat(64) })).status).toBe(401);
      expect(await saved(calendly)).toHaveLength(before);
    });
  });

  describe('Zoho Bookings', () => {
    it('saves, moves and cancels one appointment by its booking id, with the length of our service when no end is given', async () => {
      const id = `SM-${randomUUID()}`;
      await save('zoho', zohoApp, zoho('booked', id, ahead(5)));
      const first = (await saved(zohoApp)).at(-1)!;
      expect(first).toMatchObject({ source: 'zoho_bookings', service_name: 'Consultation', end_at: new Date(ahead(5).getTime() + 30 * 60_000) });
      await save('zoho', zohoApp, zoho('booked', id, ahead(5)));
      await save('zoho', zohoApp, zoho('rescheduled', id, ahead(6)));
      await save('zoho', zohoApp, zoho('rescheduled', id, ahead(6)));
      // A repeated "booked" does not move it back.
      await save('zoho', zohoApp, zoho('booked', id, ahead(5)));
      // Only the end changed: the row follows, and the customer is not told of a new time.
      await save('zoho', zohoApp, zoho('rescheduled', id, ahead(6), { iso_end_time: ahead(6, 1).toISOString() }));
      const moved = (await saved(zohoApp)).find((r) => r.id === first.id)!;
      expect(moved).toMatchObject({ version: 3, start_at: ahead(6), end_at: ahead(6, 1) });
      expect((await jobs(first.id)).filter((k) => k.startsWith('appt-ntf'))).toEqual(['appt-ntf:v1:confirmation', 'appt-ntf:v2:rescheduled']);
      await save('zoho', zohoApp, zoho('cancelled', id, null));
      await save('zoho', zohoApp, zoho('rescheduled', id, ahead(9)));
      expect((await saved(zohoApp)).filter((r) => r.id === first.id)).toEqual([expect.objectContaining({ status: 'cancelled', version: 4 })]);
    });
  });

  describe('bookings that need attention', () => {
    it('saves a booking without a usable number and messages nobody', async () => {
      for (const [number, problem] of [[null, 'no_phone'], ['call me', 'invalid_phone']] as const) {
        await save('calendly', calendly, created(invitee(), ahead(5), { text_reminder_number: number }));
        const row = (await saved(calendly)).at(-1)!;
        expect(row.contact_id).toBeNull();
        expect(await jobs(row.id)).toEqual(['appt-evt:v1:confirmed']);
        expect((await state(calendly)).last_problem).toBe(problem);
      }
    });

    it('saves a past booking without queueing any message', async () => {
      await save('calendly', calendly, created(invitee(), ahead(-2), { text_reminder_number: phone() }));
      const row = (await saved(calendly)).at(-1)!;
      expect(row.contact_id).not.toBeNull();
      expect(await jobs(row.id)).toEqual(['appt-evt:v1:confirmed']);
    });

    it('does not save a time it cannot trust, and says why', async () => {
      const before = (await saved(calendly)).length;
      for (const [body, problem] of [
        [created(invitee(), null), 'no_time'], [created(invitee(), '2027-05-01T10:00:00'), 'no_time'],
        [created(invitee(), ahead(5), {}, ahead(5)), 'bad_time'], [created(invitee(), ahead(5), {}, ahead(5, 9)), 'bad_time'],
        [created('nope', ahead(5)), 'no_id'],
      ] as const) {
        await save('calendly', calendly, body);
        expect((await state(calendly)).last_problem).toBe(problem);
      }
      expect(await saved(calendly)).toHaveLength(before);
    });

    it('on a locked plan or an archived service saves nothing new, but still moves and cancels', async () => {
      const id = `SM-${randomUUID()}`;
      await save('zoho', zohoApp, zoho('booked', id, ahead(5)));
      const { id: appointment } = (await saved(zohoApp)).at(-1)!;
      const before = (await saved(zohoApp)).length;
      const find = async () => (await saved(zohoApp)).find((r) => r.id === appointment);
      const stranger = phone();
      try {
        await setFeature(a, { appointments: false });
        await save('zoho', zohoApp, zoho('booked', `SM-${randomUUID()}`, ahead(5), { customer_contact_no: stranger }));
        expect((await state(zohoApp)).last_problem).toBe('plan_locked');
        await save('zoho', zohoApp, zoho('rescheduled', id, ahead(6)));
        expect(await find()).toMatchObject({ version: 2, start_at: ahead(6) });
        await setFeature(a, { appointments: true });
        await q('UPDATE appointment_services SET archived_at=now() WHERE id=$1', [a.ids.appointment_services]);
        await save('zoho', zohoApp, zoho('booked', `SM-${randomUUID()}`, ahead(5), { customer_contact_no: stranger }));
        expect((await state(zohoApp)).last_problem).toBe('target_missing');
        await save('zoho', zohoApp, zoho('cancelled', id, null));
        expect(await find()).toMatchObject({ status: 'cancelled' });
      } finally {
        await setFeature(a, { appointments: true });
        await q('UPDATE appointment_services SET archived_at=NULL WHERE id=$1', [a.ids.appointment_services]);
      }
      expect(await saved(zohoApp)).toHaveLength(before);
      // A booking that is not saved makes no contact either.
      expect(await q('SELECT 1 FROM contacts WHERE account_id=$1 AND phone_normalized=$2', [a.accountId, stranger.slice(1)])).toEqual([]);
    });

    it('saves the booking without its customer when the plan has no room for a contact', async () => {
      try {
        await setFeature(a, { appointments: true }, { contacts: 1 });
        await save('zoho', zohoApp, zoho('booked', `SM-${randomUUID()}`, ahead(5), { customer_contact_no: phone() }));
      } finally {
        await setFeature(a, { appointments: true });
      }
      expect((await saved(zohoApp)).at(-1)).toMatchObject({ status: 'confirmed', contact_id: null });
      expect((await state(zohoApp)).last_problem).toBe('contact_limit');
    });
  });

  describe('read-only here', () => {
    it('refuses to reschedule, refuses a cancel by the customer, records the outcome, and never offers reminder buttons', async () => {
      const uri = invitee();
      await save('calendly', calendly, created(uri, ahead(3), { text_reminder_number: phone() }));
      const row = (await saved(calendly)).at(-1)!;
      const change = async (body: Record<string, unknown>) => {
        const res = await callRoute<{ id: string }>(CHANGE, await signedRequest(a.users.admin, 'PATCH', `https://crm.tenancy.test/api/appointments/${row.id}`, body), { id: row.id });
        return [res.status, (await res.json()).code];
      };
      await expect(withTenant({ accountId: a.accountId, role: 'owner' }, (tx) => cancelAppointment(tx, { accountId: a.accountId,
        appointmentId: row.id, reason: 'customer', expectedVersion: 1, actor: 'customer' }), getWorkerPrisma())).rejects.toMatchObject({ code: 'external_read_only' });
      expect(await change({ action: 'reschedule', start_at: ahead(4).toISOString(), expected_version: 1 })).toEqual([409, 'external_read_only']);

      const [{ id: conversationId }] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id`,
        [a.accountId, a.users.owner.userId, row.contact_id, a.whatsappConfigId]);
      const [{ id: messageId }] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','hi') RETURNING id`,
        [a.accountId, conversationId]);
      await handleAppointmentReminderJob(a.accountId, { appointmentId: row.id, version: 1, kind: '24h' });
      expect(sends.interactive).not.toHaveBeenCalled();
      expect(sends.template).not.toHaveBeenCalled();
      expect(sends.text).toHaveBeenCalledTimes(1);
      expect(await handleReminderAction({ accountId: a.accountId, contactId: row.contact_id!, conversationId, messageId, replyId: reminderActionId('cancel', row.id, 1) }))
        .toEqual({ handled: false, outcome: 'ignored' });
      expect((await saved(calendly)).at(-1)).toMatchObject({ status: 'confirmed', version: 1 });

      await q(`UPDATE appointments SET start_at=now()-interval '1 hour', end_at=now()-interval '30 minutes' WHERE id=$1`, [row.id]);
      expect((await change({ action: 'outcome', outcome: 'completed', expected_version: 1 }))[0]).toBe(200);
      expect((await jobs(row.id)).filter((k) => /appt-(fbk|rbk)/.test(k))).toEqual([]);
    });
  });

  it('lets staff cancel a booking whose connection is gone, so its reminders stop', async () => {
    const c = await connect('zoho_bookings', { name: 'Removed' });
    const id = `SM-${randomUUID()}`;
    await save('zoho', c, zoho('booked', id, ahead(5), { customer_contact_no: phone() }));
    const [row] = await saved(c);
    expect((await api(a.users.owner, DELETE, 'DELETE', c.id)).status).toBe(200);
    expect((await deliver('zoho', c, zoho('cancelled', id, null))).status).toBe(404);
    const res = await callRoute<{ id: string }>(CHANGE, await signedRequest(a.users.admin, 'PATCH', `https://crm.tenancy.test/api/appointments/${row.id}`,
      { action: 'cancel', reason: 'customer', expected_version: 1 }), { id: row.id });
    expect(res.status).toBe(200);
    expect(await saved(c)).toEqual([expect.objectContaining({ status: 'cancelled', version: 2 })]);
    await handleAppointmentReminderJob(a.accountId, { appointmentId: row.id, version: 1, kind: '24h' });
    for (const mock of Object.values(sends)) expect(mock).not.toHaveBeenCalled();
  });

  describe('settings and tenancy', () => {
    it('stores the address as a hash and the signing key encrypted, and returns neither', async () => {
      const [row] = await q<{ token_hash: string; signing_key_enc: string; calendly_scope: string }>(
        'SELECT token_hash, signing_key_enc, calendly_scope FROM external_booking_connections WHERE id=$1', [calendly.id]);
      expect(row.token_hash).toBe(hashHookToken(calendly.token));
      expect(decrypt(row.signing_key_enc)).toBe(calendly.key);
      const everything = JSON.stringify([await (await api(a.users.owner, LIST, 'GET')).json(),
        await q('SELECT * FROM external_booking_connections WHERE account_id=$1', [a.accountId]), await q('SELECT * FROM audit_logs WHERE account_id=$1', [a.accountId])]);
      for (const secret of [calendly.token, zohoApp.token, calendly.key, 'calendly-token-value-0001']) expect(everything).not.toContain(secret);
    });

    it('refuses another workspace: its service, its connection and its list', async () => {
      const foreign = await api(b.users.owner, CREATE, 'POST', '', { provider: 'zoho_bookings', name: 'X', ...target(a) });
      expect([foreign.status, (await foreign.json()).code]).toEqual([422, 'service_not_found']);
      expect((await api(b.users.owner, PATCH, 'PATCH', calendly.id, { enabled: false })).status).toBe(404);
      expect((await api(b.users.owner, DELETE, 'DELETE', calendly.id)).status).toBe(404);
      expect(await (await api(b.users.owner, LIST, 'GET')).json()).toEqual({ connections: [] });
      expect((await api(a.users.agent, LIST, 'GET')).status).toBe(403);
    });

    it('keeps the booking ids of two workspaces apart', async () => {
      const theirs = await connect('zoho_bookings', {}, b);
      const id = `SM-${randomUUID()}`;
      await save('zoho', zohoApp, zoho('booked', id, ahead(5)));
      await save('zoho', theirs, zoho('booked', id, ahead(5)));
      await save('zoho', theirs, zoho('cancelled', id, null));
      expect((await saved(zohoApp)).at(-1)).toMatchObject({ status: 'confirmed', account_id: a.accountId });
      expect(await saved(theirs)).toEqual([expect.objectContaining({ status: 'cancelled', account_id: b.accountId })]);
    });

    it('saves nothing new while switched off but still moves and cancels, and answers 410 once removed; saved bookings stay', async () => {
      const c = await connect('calendly', { name: 'Short-lived' });
      const [first, second] = [invitee(), invitee()];
      const stranger = phone();
      await save('calendly', c, created(first, ahead(5), { text_reminder_number: phone() }));
      expect((await api(a.users.owner, PATCH, 'PATCH', c.id, { enabled: false })).status).toBe(200);
      await save('calendly', c, created(invitee(), ahead(5), { text_reminder_number: stranger }));
      expect(await q('SELECT 1 FROM contacts WHERE account_id=$1 AND phone_normalized=$2', [a.accountId, stranger.slice(1)])).toEqual([]);
      expect(await saved(c)).toHaveLength(1);
      await save('calendly', c, created(second, ahead(6), { old_invitee: first }));
      expect(await saved(c)).toEqual([expect.objectContaining({ version: 2, start_at: ahead(6) })]);
      await save('calendly', c, canceled(second));
      const [row] = await saved(c);
      expect(row).toMatchObject({ status: 'cancelled', version: 3 });
      expect((await jobs(row.id)).filter((k) => k.startsWith('appt-rem:v3'))).toEqual([]);
      expect((await api(a.users.owner, DELETE, 'DELETE', c.id)).status).toBe(200);
      expect((await deliver('calendly', c, created(invitee(), ahead(5)))).status).toBe(410);
      expect(await saved(c)).toHaveLength(1);
      expect(await q('SELECT 1 FROM external_booking_refs WHERE connection_id=$1', [c.id])).toEqual([]);
    });

    it('undoes the Calendly subscription when the connection cannot be saved', async () => {
      const count = async () => (await q('SELECT 1 FROM external_booking_connections WHERE account_id=$1', [b.accountId])).length;
      const before = await count();
      const make = calendlyFetch.getMockImplementation()!;
      calendlyFetch.mockImplementation(async (input, init) => {
        // The service is archived while Calendly answers.
        if (init?.method === 'POST') await q('UPDATE appointment_services SET archived_at=now() WHERE id=$1', [b.ids.appointment_services]);
        return make(input, init);
      });
      calendlyFetch.mockClear();
      try {
        const res = await api(b.users.owner, CREATE, 'POST', '', { provider: 'calendly', name: 'X', ...target(b), access_token: 'calendly-token-value-0001' });
        expect(res.status).toBe(422);
      } finally {
        calendlyFetch.mockImplementation(make);
        await q('UPDATE appointment_services SET archived_at=NULL WHERE id=$1', [b.ids.appointment_services]);
      }
      expect(calendlyFetch.mock.calls.filter(([url, init]) => init?.method === 'DELETE' && String(url).startsWith(`${API}/webhook_subscriptions/`))).toHaveLength(1);
      expect(await count()).toBe(before);
    });

    describe('a second connection for the same Calendly bookings', () => {
      const ask = (t = b) => api(t.users.owner, CREATE, 'POST', '', { provider: 'calendly', name: 'Again', ...target(t), access_token: 'calendly-token-value-0001' });
      const undone = () => calendlyFetch.mock.calls.filter(([, init]) => init?.method === 'DELETE').length;
      afterEach(async () => {
        tokenOwner = somebody;
        await q('DELETE FROM external_booking_connections WHERE account_id=$1', [b.accountId]);
      });

      it.each([
        ['the organization twice', true, true, false, 409],
        ['a member after the organization', true, false, false, 409],
        ['the organization after a member', false, true, false, 409],
        ['the same member twice', false, false, true, 409],
        ['two members', false, false, false, 201],
      ])('%s', async (_n, firstAdmin, secondAdmin, sameUser, status) => {
        const { user, organization } = somebody();
        tokenOwner = () => ({ user, organization, admin: firstAdmin });
        const first = await connect('calendly', { enabled: true }, b);
        // A connection that is switched off still moves and cancels, so it counts too.
        expect((await api(b.users.owner, PATCH, 'PATCH', first.id, { enabled: false })).status).toBe(200);
        const other = somebody().user;
        tokenOwner = () => ({ user: sameUser ? user : other, organization, admin: secondAdmin });
        calendlyFetch.mockClear();
        const res = await ask();
        expect([res.status, (await res.json()).code]).toEqual([status, status === 409 ? 'calendly_connected' : undefined]);
        expect(undone()).toBe(status === 409 ? 1 : 0);
        expect(await q("SELECT 1 FROM external_booking_connections WHERE account_id=$1 AND provider='calendly'", [b.accountId])).toHaveLength(status === 409 ? 1 : 2);
      });

      it('refuses one of two made at once, and leaves another workspace alone', async () => {
        const same = somebody();
        tokenOwner = () => same;
        calendlyFetch.mockClear();
        expect((await Promise.all([ask(), ask()])).map((r) => r.status).sort()).toEqual([201, 409]);
        expect(undone()).toBe(1);
        const theirs = await connect('calendly', { name: 'Other workspace' }, a);
        expect((await api(a.users.owner, DELETE, 'DELETE', theirs.id)).status).toBe(200);
      });
    });

    it('on a locked plan only switches off', async () => {
      try {
        await setFeature(a, { appointments: false });
        for (const patch of [{ name: 'Renamed' }, { enabled: true }, { enabled: false, name: 'Renamed' }])
          expect((await api(a.users.owner, PATCH, 'PATCH', zohoApp.id, patch)).status).toBe(402);
        expect((await api(a.users.owner, PATCH, 'PATCH', zohoApp.id, { enabled: false })).status).toBe(200);
      } finally {
        await setFeature(a, { appointments: true });
      }
      const res = await api(a.users.owner, PATCH, 'PATCH', zohoApp.id, { enabled: true });
      expect([res.status, (await res.json()).connection]).toEqual([200, expect.objectContaining({ enabled: true, name: 'Bookings' })]);
    });

    it('stops at 10 connections, also when they are made at once', async () => {
      const make = () => api(b.users.owner, CREATE, 'POST', '', { provider: 'zoho_bookings', name: 'Many', ...target(b) });
      const statuses = (await Promise.all(Array.from({ length: 12 }, make))).map((r) => r.status);
      expect(new Set(statuses)).toEqual(new Set([201, 409]));
      expect(await q('SELECT 1 FROM external_booking_connections WHERE account_id=$1', [b.accountId])).toHaveLength(10);
    });

    it('lets the database itself refuse what the code should never do', async () => {
      const admin = a.users.admin.context, agent = a.users.agent.context;
      await expect(withTenant(admin, (tx) => tx.$queryRaw`SELECT token_hash FROM external_booking_connections`)).rejects.toThrow(/permission denied/);
      await expect(withTenant(admin, (tx) => tx.$queryRaw`SELECT signing_key_enc FROM external_booking_connections`)).rejects.toThrow(/permission denied/);
      await expect(withTenant(admin, (tx) => tx.$executeRaw`DELETE FROM external_booking_refs`)).rejects.toThrow(/permission denied/);
      expect(await withTenant(agent, (tx) => tx.$executeRaw`UPDATE external_booking_connections SET enabled=false`)).toBe(0);
      expect(await withTenant(b.users.owner.context, (tx) => tx.$executeRaw`DELETE FROM external_booking_connections WHERE id=${calendly.id}::uuid`)).toBe(0);
      await expect(getPrisma().$queryRaw`SELECT * FROM resolve_external_booking_connection('x')`).rejects.toThrow(/permission denied/);
      expect(await getWorkerPrisma().$queryRaw`SELECT id FROM external_booking_connections`).toEqual([]);
      await expect(q("INSERT INTO appointments(account_id,service_id,location_id,start_at,end_at,timezone,status,source,service_name) SELECT account_id,service_id,location_id,start_at,end_at,timezone,status,'acuity',service_name FROM appointments WHERE id=$1",
        [a.appointmentId])).rejects.toThrow(/appointments_source_check/);
    });

    it('answers 404 everywhere and saves nothing while the switch is off', async () => {
      const before = (await saved(calendly)).length;
      delete process.env.EXTERNAL_BOOKINGS_ENABLED;
      try {
        expect((await deliver('calendly', calendly, created(invitee(), ahead(5)))).status).toBe(404);
        expect((await api(a.users.owner, LIST, 'GET')).status).toBe(404);
      } finally {
        process.env.EXTERNAL_BOOKINGS_ENABLED = 'true';
      }
      expect(await saved(calendly)).toHaveLength(before);
    });
  });
});
