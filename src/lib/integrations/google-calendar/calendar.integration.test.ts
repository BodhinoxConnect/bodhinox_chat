/// <reference types="vite/client" />
// v2.2-g Google Calendar on a real PostgreSQL. Google is a fake in memory (fetch is stubbed), one calendar per refresh token:
// it answers free/busy with what is in the calendar, keeps deleted events as 'cancelled' the way Google does, and can fail,
// time out after doing the work, or wait until the test lets it go on.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as APPOINTMENT_SLOTS } from '@/app/api/appointments/slots/route';
import { POST as BOOK } from '@/app/api/appointments/route';
import { DELETE, GET } from '@/app/api/integrations/google-calendar/route';
import { POST as CONNECT } from '@/app/api/integrations/google-calendar/connect/route';
import { listSlots } from '@/lib/appointments/availability';
import {
  bookAppointment, cancelAppointment, confirmHold, confirmPaidHold, rescheduleAppointment, type BookInput,
} from '@/lib/appointments/booking';
import { setHours, setOfferings, updateStaff } from '@/lib/appointments/config';
import { sourceRefs } from '@/lib/appointments/keys';
import { getAppointmentDetail } from '@/lib/appointments/listing';
import type { AppointmentRow } from '@/lib/appointments/types';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { encrypt } from '@/lib/whatsapp/encryption';
import { eventId } from './api';
import { loadExternalBusy, refreshCalendarBusy } from './busy';
import {
  disconnectCalendar, finishCalendarConnect, forgetCalendarAccessToken, getCalendarConnection, startCalendarConnect,
} from './connection';
import { CalendarSyncRetry, handleCalendarSyncJob, type CalendarSyncPayload } from './sync';

const databases = fixtureDatabaseUrls();
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const timeout = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });
const DAY = 86_400_000, HOUR = 3_600_000, MIN = 60_000;

interface FakeEvent { id: string; status: string; summary: string; start: number; end: number; raw: Record<string, unknown> }
interface FakeCalendar { events: Map<string, FakeEvent>; busy: [number, number][] }
type Hook = (call: { method: string; path: string; token: string }) => Promise<Response | 'after-timeout' | undefined> | Response | 'after-timeout' | undefined;
const google = {
  calendars: new Map<string, FakeCalendar>(),
  calls: [] as { method: string; path: string; token: string }[],
  revoked: [] as string[],
  /** Refresh tokens Google no longer accepts. */
  withdrawn: new Set<string>(),
  /** The server's own client secret is wrong. */
  badClient: false,
  hook: undefined as Hook | undefined,
  grant: {} as Record<string, unknown>,
  bodies: [] as string[],
};
const calendar = (refresh: string): FakeCalendar => {
  let c = google.calendars.get(refresh);
  if (!c) google.calendars.set(refresh, c = { events: new Map(), busy: [] });
  return c;
};
const live = (refresh: string) => [...calendar(refresh).events.values()].filter((e) => e.status !== 'cancelled');
const count = (method: string, part: string) => google.calls.filter((c) => c.method === method && c.path.includes(part)).length;
const eventCalls = () => google.calls.filter((c) => c.path.includes('/events')).map((c) => c.method);

async function fakeGoogle(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const method = init?.method ?? 'GET';
  if (url.pathname.endsWith('/token')) {
    const form = new URLSearchParams(String(init?.body));
    google.calls.push({ method, path: '/token', token: '' });
    if (form.get('grant_type') === 'authorization_code') return json(200, google.grant);
    if (google.badClient) return json(401, { error: 'invalid_client' });
    const refresh = String(form.get('refresh_token'));
    if (google.withdrawn.has(refresh)) return json(400, { error: 'invalid_grant' });
    return json(200, { access_token: `at:${refresh}`, expires_in: 3600, scope: '' });
  }
  if (url.pathname.endsWith('/revoke')) { google.revoked.push(String(new URLSearchParams(String(init?.body)).get('token') ?? url.searchParams.get('token'))); return json(200, {}); }
  const token = String((init?.headers as Record<string, string>).Authorization).replace('Bearer at:', '');
  const call = { method, path: url.pathname.replace('/calendar/v3', ''), token };
  google.calls.push(call);
  if (init?.body) google.bodies.push(String(init.body));
  const special = await google.hook?.(call);
  if (special instanceof Response) return special;
  const answer = fakeCalendarAnswer(calendar(token), call, init?.body ? JSON.parse(String(init.body)) : {});
  // Google did the work, but its answer never arrived.
  if (special === 'after-timeout') throw timeout();
  return answer;
}

function fakeCalendarAnswer(c: FakeCalendar, call: { method: string; path: string }, body: Record<string, unknown>): Response {
  if (call.path === '/freeBusy') {
    const busy = [...c.busy, ...[...c.events.values()].filter((e) => e.status !== 'cancelled').map((e): [number, number] => [e.start, e.end])]
      .sort((a, b) => a[0] - b[0]);
    const min = Date.parse(String(body.timeMin)), max = Date.parse(String(body.timeMax));
    if (max - min > 60 * DAY) return json(400, {});
    // Google merges touching and overlapping blocks, and answers for the asked range only.
    const merged: [number, number][] = [];
    for (const [s, e] of busy.filter((b) => b[1] > min && b[0] < max)) {
      const last = merged.at(-1);
      if (last && s <= last[1]) last[1] = Math.max(last[1], e); else merged.push([s, e]);
    }
    return json(200, { calendars: { primary: { busy: merged.map(([s, e]) => ({ start: new Date(s).toISOString(), end: new Date(e).toISOString() })) } } });
  }
  const times = () => ({ start: Date.parse((body.start as { dateTime: string }).dateTime), end: Date.parse((body.end as { dateTime: string }).dateTime) });
  if (call.path === '/calendars/primary/events') {
    const id = String(body.id);
    if (c.events.has(id)) return json(409, { error: { errors: [{ reason: 'duplicate' }] } });
    const event: FakeEvent = { id, status: 'confirmed', summary: String(body.summary), ...times(), raw: body };
    c.events.set(id, event);
    return json(200, { id, status: event.status });
  }
  const event = c.events.get(call.path.split('/').pop() as string);
  if (!event) return json(404, { error: { errors: [{ reason: 'notFound' }] } });
  if (call.method === 'DELETE') {
    if (event.status === 'cancelled') return json(410, { error: { errors: [{ reason: 'deleted' }] } });
    event.status = 'cancelled';
    return new Response(null, { status: 204 });
  }
  if (call.method === 'PATCH') Object.assign(event, times());
  return json(200, { id: event.id, status: event.status });
}

/** Tomorrow plus two at 05:30 UTC (11:00 in Kolkata); each test takes its own day. */
const BASE = Math.floor(Date.now() / DAY) * DAY + 3 * DAY + 5.5 * HOUR;
let dayCounter = 0;
const nextDay = () => new Date(BASE + (dayCounter++) * DAY);
const plus = (d: Date, ms: number) => new Date(d.getTime() + ms);

describe.skipIf(!databases)('Google Calendar for Bookings (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture;
  const ids = { location: randomUUID(), service: randomUUID(), group: randomUUID(), s1: randomUUID(), s2: randomUUID(), s3: randomUUID(), page: randomUUID() };
  const RT1 = `rt-agent-${randomUUID()}`, RT2 = `rt-admin-${randomUUID()}`;
  const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
  const worker = <T>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId: a.accountId, role: 'owner' }, work, getWorkerPrisma());
  const agent = () => a.users.agent, admin = () => a.users.admin;
  const actorOf = (u: FixtureUser) => ({ accountId: a.accountId, userId: u.userId, role: u.role });

  const contact = async () => (await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Secret Customer',$3) RETURNING id",
    [a.accountId, a.users.owner.userId, `1415${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`]))[0].id;
  const connect = async (user: FixtureUser, token: string, status = 'active', email = 'me@gmail.example') => (await q<{ id: string }>(
    `INSERT INTO calendar_connections(account_id,user_id,google_email,refresh_token_encrypted,status) VALUES($1,$2,$5,$3,$4) RETURNING id`,
    [a.accountId, user.userId, encrypt(token), status, email]))[0].id;
  const book = async (startAt: Date, extra: Partial<BookInput> = {}): Promise<AppointmentRow> => {
    const contactId = extra.contactId ?? await contact();
    return (await withTenant(agent().context, (tx) => bookAppointment(tx, { accountId: a.accountId, source: 'staff', serviceId: ids.service,
      locationId: ids.location, staffId: ids.s1, startAt, ...extra, contactId }))).appointment;
  };
  /** Booking the way the routes do it: Google first, then the transaction. */
  const bookChecked = async (startAt: Date, extra: Partial<BookInput> = {}) => {
    const { unchecked } = await refreshCalendarBusy(a.accountId, { serviceId: ids.service, locationId: ids.location, staffId: ids.s1, startAt }, 'book');
    return book(startAt, { calendarUnchecked: unchecked, ...extra });
  };
  const move = (row: { id: string; version: number }, startAt: Date, staffId?: string) => withTenant(agent().context, (tx) => rescheduleAppointment(tx,
    { accountId: a.accountId, appointmentId: row.id, startAt, staffId, expectedVersion: row.version, actor: 'staff' }));
  const cancel = (row: { id: string; version: number }) => withTenant(agent().context, (tx) => cancelAppointment(tx,
    { accountId: a.accountId, appointmentId: row.id, reason: 'staff', expectedVersion: row.version, actor: 'staff' }));
  const jobsOf = (id: string) => q<{ key: string; payload: CalendarSyncPayload }>(`SELECT dedupe_key AS key, payload FROM jobs
    WHERE type='appointments.calendar_sync' AND payload->>'appointmentId'=$1 ORDER BY dedupe_key`, [id]);
  /** Runs the newest queued job of the appointment. */
  const sync = async (id: string, attempts = 1) => {
    const jobs = await jobsOf(id);
    const { payload } = jobs.sort((x, y) => x.payload.version - y.payload.version).at(-1)!;
    await handleCalendarSyncJob(a.accountId, payload, { attempts, maxAttempts: 5 });
  };
  const link = async (id: string) => (await q<{ sync_state: string; event_id: string | null; generation: number; last_error_code: string | null;
    claim_id: string | null; busy_unchecked_at: Date | null; synced_version: number | null }>(
    `SELECT sync_state, event_id, generation, last_error_code, claim_id, busy_unchecked_at, synced_version FROM appointment_calendar_events WHERE appointment_id=$1`, [id]))[0];
  const tasks = (id: string) => q<{ assigned_to: string }>("SELECT assigned_to FROM tasks WHERE appointment_id=$1 AND kind='calendar_check'", [id]);
  const slotsAt = async (startAt: Date, serviceId = ids.service, staffId: string = ids.s1) => {
    const { slots } = await withTenant(agent().context, (tx) => listSlots(tx, a.accountId, { serviceId, locationId: ids.location, staffId,
      fromDay: startAt.toISOString().slice(0, 10), days: 1 }));
    return slots.find((s) => s.startAt === startAt.toISOString());
  };
  const stale = () => q("UPDATE calendar_connections SET busy_fetched_at=NULL WHERE account_id=$1", [a.accountId]);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'v22g' });
    a = pair.a;
    for (const t of [pair.a, pair.b]) await q(`INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'pro')
      ON CONFLICT (account_id) DO UPDATE SET plan_id='pro'`, [t.accountId]);
    await withTenant(admin().context, async (tx) => {
      const owner = admin().userId;
      await tx.$executeRaw`INSERT INTO appointment_settings(min_notice_minutes,horizon_days,max_active_holds_per_page) VALUES(0,50,20)
        ON CONFLICT (account_id) DO UPDATE SET min_notice_minutes=0, horizon_days=50, max_active_holds_per_page=20`;
      await tx.$executeRaw`INSERT INTO appointment_locations(id,name,timezone) VALUES(${ids.location}::uuid,'Clinic','Asia/Kolkata')`;
      await tx.$executeRaw`INSERT INTO appointment_services(id,name,mode,duration_minutes,slot_step_minutes) VALUES(${ids.service}::uuid,'Consult','offline',30,15)`;
      await tx.$executeRaw`INSERT INTO appointment_services(id,name,mode,duration_minutes,capacity) VALUES(${ids.group}::uuid,'Group','offline',30,3)`;
      await tx.$executeRaw`INSERT INTO appointment_staff(id,display_name,user_id) VALUES(${ids.s1}::uuid,'Dr One',${agent().userId}::uuid),
        (${ids.s2}::uuid,'Dr Two',${owner}::uuid),(${ids.s3}::uuid,'Dr Three',NULL)`;
      const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [{ start: '00:00', end: '24:00' }]]));
      const staff = [ids.s1, ids.s2, ids.s3];
      for (const s of staff) await setHours(tx, a.accountId, owner, { location_id: ids.location, staff_id: s, hours });
      for (const s of [ids.service, ids.group]) await setOfferings(tx, a.accountId, owner, { service_id: s, location_id: ids.location, pooled: false, staff_ids: staff });
      await tx.$executeRaw`INSERT INTO booking_pages(id,slug,title) VALUES(${ids.page}::uuid,${`gcal-${a.accountId.slice(0, 8)}`},'Book')`;
      await tx.$executeRaw`INSERT INTO booking_page_services(page_id,service_id) VALUES(${ids.page}::uuid,${ids.service}::uuid)`;
    });
  }, 120_000);

  beforeEach(async () => {
    vi.stubEnv('GOOGLE_CALENDAR_ENABLED', 'true');
    vi.stubEnv('GOOGLE_CALENDAR_CLIENT_ID', 'test-client.apps.googleusercontent.com');
    vi.stubEnv('GOOGLE_CALENDAR_CLIENT_SECRET', 'test-only-client-secret');
    vi.stubEnv('GOOGLE_CALENDAR_REDIRECT_URI', '');
    vi.stubEnv('APP_URL', 'https://crm.tenancy.test');
    vi.stubGlobal('fetch', vi.fn(fakeGoogle));
    for (const c of await q<{ id: string }>('SELECT id FROM calendar_connections')) forgetCalendarAccessToken(c.id);
    await q('DELETE FROM calendar_connections WHERE account_id = ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
    Object.assign(google, { calendars: new Map(), calls: [], revoked: [], withdrawn: new Set(), badClient: false, hook: undefined, grant: {}, bodies: [] });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    if (pair) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
      await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('switched off: no job, no Google call, no blocked slot, nothing on the sheet', async () => {
    vi.stubEnv('GOOGLE_CALENDAR_ENABLED', '1');
    const connection = await connect(agent(), RT1);
    const day = nextDay();
    await q("UPDATE calendar_connections SET busy_blocks=$2, busy_fetched_at=now(), busy_to=now()+interval '50 days' WHERE id=$1",
      [connection, JSON.stringify([[day.getTime(), day.getTime() + HOUR]])]);
    expect(await slotsAt(day)).toBeDefined();
    const row = await bookChecked(day);
    const moved = await move(row, plus(day, HOUR));
    await cancel(moved);
    expect(await jobsOf(row.id)).toEqual([]);
    await handleCalendarSyncJob(a.accountId, { appointmentId: row.id, version: 1, unchecked: true }, { attempts: 1, maxAttempts: 5 });
    expect(google.calls).toEqual([]);
    expect(await link(row.id)).toBeUndefined();
    const query = vi.fn();
    expect(await loadExternalBusy({ $queryRaw: query } as unknown as TenantTransaction, a.accountId, [ids.s1], new Date())).toEqual([]);
    expect(query).not.toHaveBeenCalled();
    expect((await withTenant(agent().context, (tx) => getAppointmentDetail(tx, a.accountId, row.id))).calendar).toBeNull();
    expect(await (await GET(await signedRequest(agent(), 'GET', '/api/integrations/google-calendar'))).json())
      .toMatchObject({ available: false, connected: false, status: 'active' });
    expect((await CONNECT(await signedRequest(agent(), 'POST', '/api/integrations/google-calendar/connect', {}))).status).toBe(503);
  });

  it('makes one event, moves it and deletes it; a repeated job calls nobody', async () => {
    await connect(agent(), RT1);
    const day = nextDay();
    const row = await book(day);
    expect((await jobsOf(row.id)).map((j) => j.key)).toEqual([`appt-gcal:${row.id}:v1`]);
    await sync(row.id);
    expect(live(RT1)).toMatchObject([{ id: eventId(row.id, 0), summary: 'Consult', start: day.getTime(), end: day.getTime() + 30 * MIN }]);
    // Nothing about the customer reaches Google, and nobody is invited.
    expect(google.bodies.join()).not.toMatch(/Secret Customer|1415|attendees/);
    expect(await link(row.id)).toMatchObject({ sync_state: 'active', synced_version: 1, claim_id: null, last_error_code: null });
    expect((await withTenant(agent().context, (tx) => getAppointmentDetail(tx, a.accountId, row.id))).calendar).toEqual({ state: 'active', error_code: null });
    google.calls = [];
    await sync(row.id);
    expect(google.calls).toEqual([]);
    const moved = await move(row, plus(day, HOUR));
    await sync(row.id);
    expect(live(RT1)).toMatchObject([{ id: eventId(row.id, 0), start: day.getTime() + HOUR }]);
    await cancel(moved);
    await sync(row.id);
    expect(live(RT1)).toEqual([]);
    expect(eventCalls()).toEqual(['PATCH', 'DELETE']);
    expect((await link(row.id)).sync_state).toBe('deleted');
  });

  it('a create whose answer is lost never makes a second event', async () => {
    await connect(agent(), RT1);
    const row = await book(nextDay());
    google.hook = (c) => (c.method === 'POST' && c.path.endsWith('/events') ? 'after-timeout' : undefined);
    await expect(sync(row.id)).rejects.toBeInstanceOf(CalendarSyncRetry);
    expect(await link(row.id)).toMatchObject({ sync_state: 'pending', event_id: eventId(row.id, 0), last_error_code: 'timeout', claim_id: null });
    google.hook = undefined;
    google.calls = [];
    await sync(row.id, 2);
    expect(eventCalls()).toEqual(['GET', 'PATCH']);
    expect(calendar(RT1).events.size).toBe(1);
    // The same id already in the calendar (a reconnect removed our record of it): it is used, not doubled.
    await q('DELETE FROM appointment_calendar_events WHERE appointment_id=$1', [row.id]);
    google.calls = [];
    await sync(row.id);
    expect(eventCalls()).toEqual(['POST', 'GET', 'PATCH']);
    expect(calendar(RT1).events.size).toBe(1);
    expect(await link(row.id)).toMatchObject({ sync_state: 'active', generation: 0 });
  });

  it('an event the person deleted is made anew on the next change', async () => {
    await connect(agent(), RT1);
    const day = nextDay();
    let row: { id: string; version: number } = await book(day);
    await sync(row.id);
    calendar(RT1).events.get(eventId(row.id, 0))!.status = 'cancelled';
    row = await move(row, plus(day, HOUR));
    await sync(row.id);
    expect(live(RT1).map((e) => e.id)).toEqual([eventId(row.id, 1)]);
    calendar(RT1).events.delete(eventId(row.id, 1));
    row = await move(row, plus(day, 2 * HOUR));
    await sync(row.id);
    expect(live(RT1)).toMatchObject([{ id: eventId(row.id, 2), start: day.getTime() + 2 * HOUR }]);
    expect(await link(row.id)).toMatchObject({ sync_state: 'active', generation: 2 });
  });

  it('a cancel right after a create without an answer does not trust that the event is missing', async () => {
    await connect(agent(), RT1);
    const day = nextDay();
    const row = await book(day);
    // Google is still working on the insert when we stop waiting.
    google.hook = (c) => { if (c.method === 'POST' && c.path.endsWith('/events')) throw timeout(); return undefined; };
    await expect(sync(row.id)).rejects.toMatchObject({ reason: 'timeout' });
    google.hook = undefined;
    await cancel(row);
    await expect(sync(row.id)).rejects.toMatchObject({ reason: 'create_unclear' });
    const id = eventId(row.id, 0);
    calendar(RT1).events.set(id, { id, status: 'confirmed', summary: 'Consult', start: day.getTime(), end: day.getTime() + 30 * MIN, raw: {} });
    await sync(row.id, 2);
    expect(live(RT1)).toEqual([]);
    expect((await link(row.id)).sync_state).toBe('deleted');
    // One that was never made is let go after the third look.
    const never = await book(plus(day, HOUR));
    google.hook = (c) => { if (c.method === 'POST' && c.path.endsWith('/events')) throw timeout(); return undefined; };
    await expect(sync(never.id)).rejects.toBeInstanceOf(CalendarSyncRetry);
    await cancel(never);
    for (const attempt of [1, 2]) await expect(sync(never.id, attempt)).rejects.toMatchObject({ reason: 'create_unclear' });
    await sync(never.id, 3);
    expect((await link(never.id)).sync_state).toBe('deleted');
  });

  it('a delete that failed on every attempt is tried again hours later, three times at most', async () => {
    await connect(agent(), RT1);
    const row = await book(nextDay());
    await sync(row.id);
    await cancel(row);
    google.hook = (c) => (c.method === 'DELETE' ? json(503, {}) : undefined);
    await sync(row.id, 5);
    expect((await link(row.id)).sync_state).toBe('error');
    const late = () => q<{ payload: CalendarSyncPayload; hours: number }>(`SELECT payload, round(extract(epoch FROM run_at - now()) / 3600)::int AS hours FROM jobs
      WHERE dedupe_key LIKE $1 ORDER BY run_at`, [`appt-gcal:${row.id}:late:%`]);
    const run = (payload: CalendarSyncPayload) => handleCalendarSyncJob(a.accountId, payload, { attempts: 5, maxAttempts: 5 });
    expect(await late()).toEqual([{ payload: { appointmentId: row.id, version: 2, late: 1 }, hours: 1 }]);
    await run((await late())[0].payload);
    await run((await late())[1].payload);
    await run((await late())[2].payload);
    expect((await late()).map((j) => [j.payload.late, j.hours])).toEqual([[1, 1], [2, 6], [3, 24]]);
    google.hook = undefined;
    await run((await late())[2].payload);
    expect(live(RT1)).toEqual([]);
    expect((await link(row.id)).sync_state).toBe('deleted');
    // A refusal that another try cannot change queues nothing.
    const refused = await book(nextDay());
    google.hook = (c) => (c.path.includes('/events') ? json(403, { error: { errors: [{ reason: 'forbidden' }] } }) : undefined);
    await sync(refused.id, 5);
    expect(await jobsOf(refused.id)).toHaveLength(1);
  });

  it('another practitioner: the event leaves the first calendar and appears in the second, if there is one', async () => {
    await connect(agent(), RT1);
    await connect(admin(), RT2);
    const day = nextDay();
    let row: { id: string; version: number } = await book(day);
    await sync(row.id);
    row = await move(row, day, ids.s2);
    await sync(row.id);
    expect(live(RT1)).toEqual([]);
    expect(live(RT2)).toHaveLength(1);
    row = await move(row, day, ids.s3);
    await sync(row.id);
    expect(live(RT2)).toEqual([]);
    expect((await link(row.id)).sync_state).toBe('deleted');
    // Back to the first: the id used before is spent there, so a new one is made.
    await move(row, day, ids.s1);
    await sync(row.id);
    expect(live(RT1)).toHaveLength(1);
  });

  it('a cancel during the create still removes the event, and a second run waits its turn', async () => {
    await connect(agent(), RT1);
    const row = await book(nextDay());
    let entered = () => {}, letGo = () => {};
    const reached = new Promise<void>((r) => { entered = r; }), released = new Promise<void>((r) => { letGo = r; });
    google.hook = async (c) => {
      if (c.method === 'POST' && c.path.endsWith('/events')) { entered(); await released; }
      return undefined;
    };
    const first = sync(row.id);
    await reached;
    await cancel(row);
    const before = google.calls.length;
    await expect(sync(row.id)).rejects.toMatchObject({ reason: 'busy' });
    expect(google.calls).toHaveLength(before);
    letGo();
    await first;
    expect(live(RT1)).toEqual([]);
    expect((await link(row.id)).sync_state).toBe('deleted');
  });

  it('Google failing never holds back or repeats the customer messages', async () => {
    await connect(agent(), RT1);
    const row = await book(nextDay());
    google.hook = (c) => (c.path.includes('/events') ? json(500, {}) : undefined);
    for (const attempt of [1, 2]) await expect(sync(row.id, attempt)).rejects.toBeInstanceOf(CalendarSyncRetry);
    expect((await link(row.id)).sync_state).toBe('pending');
    await sync(row.id, 5);
    expect(await link(row.id)).toMatchObject({ sync_state: 'error', last_error_code: 'http_500', claim_id: null });
    const others = await q<{ key: string }>(`SELECT dedupe_key AS key FROM jobs WHERE payload->>'appointmentId'=$1 AND type<>'appointments.calendar_sync' ORDER BY 1`, [row.id]);
    expect(others.map((j) => j.key)).toEqual([`appt-evt:${row.id}:v1:confirmed`, `appt-ntf:${row.id}:v1:confirmation`,
      `appt-rem:${row.id}:v1:24h`, `appt-rem:${row.id}:v1:2h`]);
    // A refusal is final at once; the next change tries again and heals it.
    google.hook = (c) => (c.path.includes('/events') ? json(403, { error: { errors: [{ reason: 'forbidden' }] } }) : undefined);
    await sync(row.id, 1);
    expect(await link(row.id)).toMatchObject({ sync_state: 'error', last_error_code: 'http_403' });
    google.hook = (c) => (c.path.includes('/events') ? json(403, { error: { errors: [{ reason: 'rateLimitExceeded' }] } }) : undefined);
    await expect(sync(row.id, 1)).rejects.toBeInstanceOf(CalendarSyncRetry);
    google.hook = undefined;
    await sync(row.id);
    expect((await link(row.id)).sync_state).toBe('active');
    expect(live(RT1)).toHaveLength(1);
  });

  it('withdrawn access: the connection needs attention, bookings go on, and the practitioner is told once', async () => {
    const connection = await connect(agent(), RT1);
    const day = nextDay();
    const row = await book(day);
    await sync(row.id);
    forgetCalendarAccessToken(connection);
    google.withdrawn.add(RT1);
    const moved = await move(row, plus(day, HOUR));
    await sync(row.id);
    expect(await q('SELECT status FROM calendar_connections WHERE id=$1', [connection])).toEqual([{ status: 'error' }]);
    expect(await link(row.id)).toMatchObject({ sync_state: 'error', last_error_code: 'not_connected' });
    google.calls = [];
    const next = await bookChecked(plus(day, 3 * HOUR));
    expect((await jobsOf(next.id))[0].payload.unchecked).toBe(true);
    await sync(next.id);
    await sync(next.id);
    expect(await tasks(next.id)).toEqual([{ assigned_to: agent().userId }]);
    // One task a day while the connection needs attention, however many bookings come in.
    const another = await bookChecked(plus(day, 5 * HOUR));
    await sync(another.id);
    expect(await tasks(another.id)).toEqual([]);
    // A connection in 'error' is not called again.
    expect(google.calls).toEqual([]);
    expect(moved.version).toBe(2);
  });

  it('a wrong client secret on the server costs nobody their connection', async () => {
    const connection = await connect(agent(), RT1);
    const row = await book(nextDay());
    google.badClient = true;
    await expect(sync(row.id)).rejects.toMatchObject({ reason: 'token' });
    expect(await q('SELECT status FROM calendar_connections WHERE id=$1', [connection])).toEqual([{ status: 'active' }]);
    google.badClient = false;
    await sync(row.id, 2);
    expect(live(RT1)).toHaveLength(1);
  });

  it('reads Google as far ahead as bookings are taken', async () => {
    await connect(agent(), RT1);
    const far = new Date(BASE + 77 * DAY);
    await q('UPDATE appointment_settings SET horizon_days=90 WHERE account_id=$1', [a.accountId]);
    try {
      calendar(RT1).busy.push([far.getTime(), far.getTime() + HOUR]);
      const scope = { serviceId: ids.service, locationId: ids.location, staffId: ids.s1, startAt: far };
      expect(await refreshCalendarBusy(a.accountId, scope, 'book')).toEqual({ unchecked: [] });
      expect(count('POST', '/freeBusy')).toBe(2);
      expect(await slotsAt(far)).toBeUndefined();
      expect(await slotsAt(plus(far, HOUR))).toBeDefined();
      await expect(book(far)).rejects.toMatchObject({ code: 'slot_unavailable' });
    } finally {
      await q('UPDATE appointment_settings SET horizon_days=50 WHERE account_id=$1', [a.accountId]);
    }
  });

  it('a repeated job never opens again the task staff closed', async () => {
    await connect(agent(), RT1);
    google.hook = () => json(503, {});
    const row = await bookChecked(nextDay());
    await expect(sync(row.id)).rejects.toBeInstanceOf(CalendarSyncRetry);
    expect(await tasks(row.id)).toHaveLength(1);
    await q("UPDATE tasks SET status='done' WHERE appointment_id=$1", [row.id]);
    await expect(sync(row.id, 2)).rejects.toBeInstanceOf(CalendarSyncRetry);
    expect(await tasks(row.id)).toHaveLength(1);
  });

  it('an expired access token gets one new one and one repeat', async () => {
    await connect(agent(), RT1);
    const row = await book(nextDay());
    let refused = false;
    google.hook = (c) => (c.path.includes('/events') && !refused ? (refused = true, json(401, {})) : undefined);
    await sync(row.id);
    expect(count('POST', '/token')).toBe(2);
    expect(live(RT1)).toHaveLength(1);
  });

  it('a busy time in Google closes the slot for that practitioner only, for booking and rescheduling too', async () => {
    await connect(agent(), RT1);
    const day = nextDay();
    calendar(RT1).busy.push([day.getTime() + 10 * MIN, day.getTime() + 20 * MIN]);
    const list = async (staff: string) => {
      const response = await APPOINTMENT_SLOTS(await signedRequest(agent(), 'GET',
        `/api/appointments/slots?service_id=${ids.service}&location_id=${ids.location}&staff_id=${staff}&from=${day.toISOString().slice(0, 10)}&days=1`));
      expect(response.status).toBe(200);
      return (await response.text()).includes(`"startAt":"${day.toISOString()}"`);
    };
    expect(await list(ids.s1)).toBe(false);
    expect(await list(ids.s2)).toBe(true);
    expect(await slotsAt(plus(day, 30 * MIN))).toBeDefined();
    await expect(bookChecked(day)).rejects.toMatchObject({ code: 'slot_unavailable' });
    const row = await bookChecked(plus(day, HOUR));
    await expect(move(row, day)).rejects.toMatchObject({ code: 'slot_unavailable' });
    expect((await book(day, { staffId: ids.s2 })).status).toBe('confirmed');
    // "Any practitioner" passes over the busy one.
    expect((await book(plus(day, 2 * HOUR), { staffId: null })).staff_id).toBeTruthy();
  });

  it('writing an event keeps the other busy times until Google is read again, and opens the time it left', async () => {
    await connect(agent(), RT1);
    const day = nextDay();
    calendar(RT1).busy.push([day.getTime() + 4 * HOUR, day.getTime() + 5 * HOUR]);
    const scope = { serviceId: ids.service, locationId: ids.location, staffId: ids.s1 };
    const row = await book(day);
    // Never read: a write does not make it look read.
    await sync(row.id);
    expect(await q('SELECT busy_fetched_at AS at FROM calendar_connections WHERE account_id=$1', [a.accountId])).toEqual([{ at: null }]);
    await refreshCalendarBusy(a.accountId, scope, 'list');
    const moved = await move(row, plus(day, HOUR));
    await sync(row.id);
    // Nobody has read Google since: this is what a concurrent request sees.
    expect(await slotsAt(plus(day, 4 * HOUR))).toBeUndefined();
    await expect(book(plus(day, 4 * HOUR))).rejects.toMatchObject({ code: 'slot_unavailable' });
    expect(await slotsAt(day)).toBeDefined();
    const before = count('POST', '/freeBusy');
    await refreshCalendarBusy(a.accountId, scope, 'list');
    expect(count('POST', '/freeBusy')).toBe(before + 1);
    await cancel(moved);
    await sync(row.id);
    expect(await slotsAt(plus(day, HOUR))).toBeDefined();
    expect(await slotsAt(plus(day, 4 * HOUR))).toBeUndefined();
  });

  it('our own events are not counted twice', async () => {
    await connect(agent(), RT1);
    const day = nextDay();
    const seat = await book(day, { serviceId: ids.group });
    await sync(seat.id);
    await refreshCalendarBusy(a.accountId, { serviceId: ids.group, locationId: ids.location, staffId: ids.s1 }, 'list');
    expect(calendar(RT1).events.size).toBe(1);
    expect((await slotsAt(day, ids.group))?.remaining).toBe(2);
    // Moving an appointment by half its length is not blocked by its own old event.
    const later = plus(day, 4 * HOUR);
    const row = await book(later);
    await sync(row.id);
    await stale();
    const { unchecked } = await refreshCalendarBusy(a.accountId, { appointmentId: row.id, startAt: plus(later, 15 * MIN) }, 'book');
    expect(unchecked).toEqual([]);
    expect((await move(row, plus(later, 15 * MIN))).version).toBe(2);
  });

  const hold = (startAt: Date, calendarUnchecked: string[] = []) => worker((tx) => bookAppointment(tx, { accountId: a.accountId, source: 'public',
    serviceId: ids.service, locationId: ids.location, staffId: ids.s1, startAt, bookingPageId: ids.page,
    sourceRef: sourceRefs.public(ids.page, randomUUID()), calendarUnchecked })).then((r) => r.appointment);
  const confirm = async (row: AppointmentRow, contactId: string, now = new Date()) => worker((tx) => confirmHold(tx, { accountId: a.accountId,
    code: row.hold_code as string, contactId, messageAt: row.hold_expires_at as Date, whatsappConfigId: null, now }));

  it('a time already offered or paid is confirmed even when Google became busy, also after the hold ran out', async () => {
    await connect(agent(), RT1);
    const day = nextDay(), late = new Date(Date.now() + 31 * MIN);
    const byCode = await hold(day), paid = await hold(plus(day, 2 * HOUR));
    calendar(RT1).busy.push([day.getTime(), day.getTime() + 8 * HOUR]);
    await stale();
    await refreshCalendarBusy(a.accountId, { serviceId: ids.service, locationId: ids.location, staffId: ids.s1 }, 'book');
    await expect(hold(plus(day, 4 * HOUR))).rejects.toMatchObject({ code: 'slot_unavailable' });
    expect((await confirm(byCode, await contact(), late)).status).toBe('confirmed');
    await q("UPDATE appointments SET payment_status='pending', price_minor=50000, currency='INR', contact_id=$2 WHERE id=$1", [paid.id, await contact()]);
    expect(await worker((tx) => confirmPaidHold(tx, { accountId: a.accountId, appointmentId: paid.id, paymentId: randomUUID(), amountMinor: 50000,
      currency: 'INR', now: late }))).toEqual({ kind: 'confirmed' });
    for (const row of [byCode, paid]) await sync(row.id);
    expect(live(RT1)).toHaveLength(2);
  });

  it('a public hold keeps the warning until the customer confirms', async () => {
    await connect(agent(), RT1);
    google.hook = (c) => (c.path === '/freeBusy' ? json(503, {}) : undefined);
    const day = nextDay();
    const { unchecked } = await refreshCalendarBusy(a.accountId, { serviceId: ids.service, locationId: ids.location, staffId: ids.s1, startAt: day }, 'book');
    expect(unchecked).toEqual([ids.s1]);
    const row = await hold(day, unchecked);
    await sync(row.id);
    expect(await tasks(row.id)).toEqual([]);
    expect((await link(row.id)).busy_unchecked_at).not.toBeNull();
    expect(live(RT1)).toEqual([]);
    await confirm(row, await contact());
    await sync(row.id);
    await sync(row.id);
    expect(await tasks(row.id)).toEqual([{ assigned_to: agent().userId }]);
    expect((await link(row.id)).busy_unchecked_at).toBeNull();
    expect(live(RT1)).toHaveLength(1);
    // A hold whose calendar was read needs no job at all.
    expect(await jobsOf((await hold(plus(day, HOUR))).id)).toEqual([]);
  });

  it('the booking route goes ahead when Google cannot be read, and queues the warning', async () => {
    await connect(agent(), RT1);
    google.hook = (c) => { if (c.path === '/freeBusy') throw timeout(); return undefined; };
    const day = nextDay();
    const response = await BOOK(await signedRequest(agent(), 'POST', '/api/appointments', { service_id: ids.service, location_id: ids.location,
      staff_id: ids.s1, start_at: day.toISOString(), contact_id: await contact() }));
    expect(response.status).toBeLessThan(300);
    const [row] = await q<{ id: string }>('SELECT id FROM appointments WHERE account_id=$1 AND staff_id=$2 AND start_at=$3', [a.accountId, ids.s1, day]);
    expect((await jobsOf(row.id))[0].payload.unchecked).toBe(true);
    expect(await q('SELECT last_read_error_code AS code, busy_claimed_until AS claim FROM calendar_connections WHERE account_id=$1', [a.accountId]))
      .toEqual([{ code: 'timeout', claim: null }]);
  });

  it('reads Google only when what is saved is too old', async () => {
    const connection = await connect(agent(), RT1);
    const scope = { serviceId: ids.service, locationId: ids.location, staffId: ids.s1 };
    const aged = (seconds: number) => q("UPDATE calendar_connections SET busy_fetched_at=now()-$2*interval '1 second' WHERE id=$1", [connection, seconds]);
    const reads = async (mode: 'list' | 'book') => {
      const before = count('POST', '/freeBusy');
      await refreshCalendarBusy(a.accountId, scope, mode);
      return count('POST', '/freeBusy') - before;
    };
    // Slot lists at the same time make one call, also when one ends before another asks for its turn.
    for (let round = 1; round <= 5; round++) {
      await stale();
      await Promise.all(Array.from({ length: 4 }, () => refreshCalendarBusy(a.accountId, scope, 'list')));
      expect(count('POST', '/freeBusy')).toBe(round);
    }
    await aged(240);
    expect(await reads('list')).toBe(0);
    await aged(360);
    expect(await reads('list')).toBe(1);
    await aged(10);
    expect(await reads('book')).toBe(0);
    await aged(30);
    expect(await reads('book')).toBe(1);
    // Older than half an hour is not used at all.
    const day = nextDay();
    const busy = () => withTenant(agent().context, (tx) => loadExternalBusy(tx, a.accountId, [ids.s1], new Date()));
    await q('UPDATE calendar_connections SET busy_blocks=$2 WHERE id=$1', [connection, JSON.stringify([[day.getTime(), day.getTime() + HOUR]])]);
    expect(await busy()).toHaveLength(1);
    await aged(31 * 60);
    expect(await busy()).toEqual([]);
    // After a failure a slot list leaves Google alone for a minute; a booking still tries.
    google.hook = () => json(500, {});
    expect([await reads('list'), await reads('list'), await reads('book')]).toEqual([1, 0, 1]);
    // A time beyond what was read counts as unchecked.
    google.hook = undefined;
    expect((await refreshCalendarBusy(a.accountId, { ...scope, startAt: new Date(Date.now() + 70 * DAY) }, 'book')).unchecked).toEqual([ids.s1]);
  });

  it('bookings from Calendly and Zoho never get a job or an event', async () => {
    await connect(agent(), RT1);
    const row = await book(nextDay());
    await q("UPDATE appointments SET source='calendly' WHERE id=$1", [row.id]);
    await sync(row.id);
    expect(google.calls).toEqual([]);
    expect(await link(row.id)).toBeUndefined();
  });

  const SCOPES = 'openid email https://www.googleapis.com/auth/calendar.events.owned https://www.googleapis.com/auth/calendar.freebusy';
  const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email, email_verified: true })).toString('base64url')}.x`;
  const finish = async (user: FixtureUser, refresh: string) => {
    google.grant = { access_token: `at:${refresh}`, refresh_token: refresh, expires_in: 3600, scope: SCOPES, id_token: idToken('me@gmail.example') };
    const { authorizeUrl, cookie } = startCalendarConnect(actorOf(user));
    return finishCalendarConnect(actorOf(user), { code: 'code', state: new URL(authorizeUrl).searchParams.get('state')!, cookie });
  };

  it('connects, puts coming appointments in the calendar, replaces, and disconnects', async () => {
    const day = nextDay();
    const row = await book(day), other = await book(day, { staffId: ids.s2 });
    expect(await finish(agent(), RT1)).toMatchObject({ connected: true, google_email: 'me@gmail.example', is_practitioner: true });
    const [first] = await q<{ id: string; token: string }>('SELECT id, refresh_token_encrypted AS token FROM calendar_connections WHERE user_id=$1', [agent().userId]);
    expect(first.token).not.toContain(RT1);
    expect((await jobsOf(row.id)).map((j) => j.key)).toEqual([`appt-gcal:${row.id}:connect:${first.id}`]);
    expect(await jobsOf(other.id)).toEqual([]);
    await sync(row.id);
    expect(live(RT1).some((e) => e.id === eventId(row.id, 0))).toBe(true);
    await finish(agent(), RT1);
    const [second] = await q<{ id: string }>('SELECT id FROM calendar_connections WHERE account_id=$1', [a.accountId]);
    expect(second.id).not.toBe(first.id);
    // Disconnecting works while the switch is off, revokes at Google and leaves the events.
    vi.stubEnv('GOOGLE_CALENDAR_ENABLED', '');
    const response = await DELETE(await signedRequest(agent(), 'DELETE', '/api/integrations/google-calendar'));
    expect(await response.json()).toMatchObject({ connected: false, status: null });
    expect(google.revoked).toEqual([RT1]);
    expect(live(RT1).length).toBeGreaterThan(0);
    const audit = await q<{ row: string }>("SELECT to_jsonb(l)::text AS row FROM audit_logs l WHERE account_id=$1 AND action LIKE 'integrations.google_calendar%'", [a.accountId]);
    expect(audit).toHaveLength(3);
    expect(audit.map((r) => r.row).join()).not.toMatch(/gmail|rt-agent/);
  });

  it('a cancel while there was no access: connecting again removes the left event and opens the time', async () => {
    const day = nextDay();
    await finish(agent(), RT1);
    const lost = await book(day), gone = await book(plus(day, HOUR)), again = await book(plus(day, 2 * HOUR));
    for (const row of [lost, gone, again]) await sync(row.id);
    // The person deleted one event before: its successor has another id.
    calendar(RT1).events.get(eventId(again.id, 0))!.status = 'cancelled';
    const moved = await move(again, plus(day, 3 * HOUR));
    await sync(again.id);
    // Cancelled while Google had withdrawn the access.
    const [{ id }] = await q<{ id: string }>('SELECT id FROM calendar_connections WHERE account_id=$1', [a.accountId]);
    forgetCalendarAccessToken(id);
    google.withdrawn.add(RT1);
    await refreshCalendarBusy(a.accountId, { serviceId: ids.service, locationId: ids.location, staffId: ids.s1 }, 'list');
    await cancel(lost);
    await sync(lost.id);
    expect((await link(lost.id)).sync_state).toBe('deleted');
    // And two while nothing was connected at all.
    await disconnectCalendar(actorOf(agent()));
    await cancel(gone);
    await cancel(moved);
    google.withdrawn.clear();
    expect(live(RT1)).toHaveLength(3);
    await finish(agent(), RT1);
    for (const row of [lost, gone, again]) {
      const connected = (await jobsOf(row.id)).filter((j) => j.payload.sweep).at(-1)!;
      expect(connected).toBeDefined();
      await handleCalendarSyncJob(a.accountId, connected.payload, { attempts: 1, maxAttempts: 5 });
    }
    expect(live(RT1)).toEqual([]);
    await refreshCalendarBusy(a.accountId, { serviceId: ids.service, locationId: ids.location, staffId: ids.s1 }, 'list');
    for (const at of [day, plus(day, HOUR), plus(day, 3 * HOUR)]) expect(await slotsAt(at)).toBeDefined();
  });

  it('connecting again after an event was made anew keeps the one that is there', async () => {
    const day = nextDay();
    await finish(agent(), RT1);
    const row = await book(day);
    await sync(row.id);
    calendar(RT1).events.get(eventId(row.id, 0))!.status = 'cancelled';
    await move(row, plus(day, HOUR));
    await sync(row.id);
    await disconnectCalendar(actorOf(agent()));
    await finish(agent(), RT1);
    await sync(row.id);
    expect(live(RT1).map((e) => e.id)).toEqual([eventId(row.id, 1)]);
  });

  it('linking a practitioner to another member moves the coming events', async () => {
    await connect(agent(), RT1);
    await connect(admin(), RT2);
    const row = await book(nextDay(), { staffId: ids.s3 });
    expect(await jobsOf(row.id)).toEqual([]);
    const relink = (userId: string | null) => withTenant(admin().context, (tx) => updateStaff(tx, a.accountId, admin().userId, ids.s3, { user_id: userId }));
    const run = async () => {
      const jobs = await q<{ payload: CalendarSyncPayload }>(`SELECT payload FROM jobs WHERE type='appointments.calendar_sync'
        AND payload->>'appointmentId'=$1 ORDER BY created_at DESC LIMIT 1`, [row.id]);
      await handleCalendarSyncJob(a.accountId, jobs[0].payload, { attempts: 1, maxAttempts: 5 });
    };
    const mine = (token: string) => live(token).filter((e) => e.id.startsWith(row.id.replace(/-/g, ''))).length;
    try {
      await relink(agent().userId);
      await run();
      expect([mine(RT1), mine(RT2)]).toEqual([1, 0]);
      await relink(admin().userId);
      await run();
      expect([mine(RT1), mine(RT2)]).toEqual([0, 1]);
      await relink(admin().userId);
      expect(await jobsOf(row.id)).toHaveLength(2);
      await relink(null);
      await run();
      expect([mine(RT1), mine(RT2)]).toEqual([0, 0]);
      vi.stubEnv('GOOGLE_CALENDAR_ENABLED', '');
      await relink(agent().userId);
      expect(await jobsOf(row.id)).toHaveLength(3);
    } finally {
      await relink(null);
    }
  });

  it('another Google account: the old grant is withdrawn, the same account keeps it', async () => {
    await connect(agent(), 'rt-old');
    await finish(agent(), RT1);
    expect(google.revoked).toEqual([]);
    await q("UPDATE calendar_connections SET google_email='other@gmail.example' WHERE account_id=$1", [a.accountId]);
    await finish(agent(), 'rt-new');
    expect(google.revoked).toEqual([RT1]);
  });

  it('a Google account another connection still uses keeps its grant', async () => {
    const scopes = async (user: FixtureUser, scope: string) => {
      google.grant = { access_token: 'at:part', refresh_token: 'part', expires_in: 3600, scope, id_token: idToken('me@gmail.example') };
      const { authorizeUrl, cookie } = startCalendarConnect(actorOf(user));
      return finishCalendarConnect(actorOf(user), { code: 'code', state: new URL(authorizeUrl).searchParams.get('state')!, cookie });
    };
    // The same person in another workspace.
    const [other] = await q<{ id: string }>(`INSERT INTO calendar_connections(account_id,user_id,google_email,refresh_token_encrypted)
      VALUES($1,$2,'me@gmail.example',$3) RETURNING id`, [pair.b.accountId, pair.b.users.admin.userId, encrypt('rt-other')]);
    await finish(agent(), RT1);
    await disconnectCalendar(actorOf(agent()));
    expect(google.revoked).toEqual([]);
    // One permission unticked while a connection of that account is stored.
    await expect(scopes(agent(), 'openid email')).rejects.toMatchObject({ code: 'missing_scopes' });
    expect(google.revoked).toEqual([]);
    // Changing to another Google account.
    await finish(agent(), RT1);
    google.grant = {};
    await q("UPDATE calendar_connections SET google_email='old@gmail.example' WHERE account_id = ANY($1::uuid[])", [[pair.a.accountId, pair.b.accountId]]);
    await finish(agent(), 'rt-new');
    expect(google.revoked).toEqual([]);
    // One that lost its access does not count, and the last one ends the grant.
    await q("UPDATE calendar_connections SET google_email='me@gmail.example', status='error' WHERE id=$1", [other.id]);
    await disconnectCalendar(actorOf(agent()));
    expect(google.revoked).toEqual(['rt-new']);
  });

  it('a plan without appointments never sends the member to Google, and a grant that cannot be saved is given back', async () => {
    await q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email) VALUES($1,'{"appointments":false}','{}','test','t@example.invalid')
      ON CONFLICT (account_id) DO UPDATE SET features=EXCLUDED.features`, [a.accountId]);
    try {
      const refused = await CONNECT(await signedRequest(agent(), 'POST', '/api/integrations/google-calendar/connect', {}));
      expect(refused.status).toBe(402);
      expect(refused.headers.get('set-cookie')).toBeNull();
      await expect(finish(agent(), 'rt-unsaved')).rejects.toMatchObject({ status: 402 });
      expect(google.revoked).toEqual(['rt-unsaved']);
      // The connection stored before uses the same grant: it is still there, so the grant is too.
      const stored = await connect(agent(), RT1);
      await expect(finish(agent(), 'rt-again')).rejects.toMatchObject({ status: 402 });
      expect(google.revoked).toEqual(['rt-unsaved']);
      expect(await q('SELECT id FROM calendar_connections WHERE account_id=$1', [a.accountId])).toEqual([{ id: stored }]);
    } finally {
      await q('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [a.accountId]);
    }
  });

  it('a member who became a viewer can still remove their own connection', async () => {
    const viewer = a.users.viewer;
    const mine = await connect(viewer, 'rt-viewer', 'active', 'viewer@gmail.example'), other = await connect(agent(), RT1);
    expect((await DELETE(await signedRequest(viewer, 'DELETE', '/api/integrations/google-calendar'))).status).toBe(200);
    expect(await q('SELECT id FROM calendar_connections WHERE id = ANY($1::uuid[])', [[mine, other]])).toEqual([{ id: other }]);
    expect(google.revoked).toEqual(['rt-viewer']);
  });

  it('refuses a connection without both calendar permissions or for another member', async () => {
    google.grant = { access_token: 'at:x', refresh_token: 'x', expires_in: 3600, scope: SCOPES.replace(/ \S+$/, ''), id_token: idToken('me@gmail.example') };
    const { authorizeUrl, cookie } = startCalendarConnect(actorOf(agent()));
    const state = new URL(authorizeUrl).searchParams.get('state')!;
    await expect(finishCalendarConnect(actorOf(agent()), { code: 'code', state, cookie })).rejects.toMatchObject({ code: 'missing_scopes' });
    expect(google.revoked).toEqual(['x']);
    await expect(finishCalendarConnect(actorOf(admin()), { code: 'code', state, cookie })).rejects.toMatchObject({ code: 'invalid_state' });
    expect(await q('SELECT 1 FROM calendar_connections WHERE account_id=$1', [a.accountId])).toEqual([]);
  });

  it('a member sees and changes only their own connection, viewers none, other workspaces nothing', async () => {
    const connection = await connect(agent(), RT1);
    const own = await GET(await signedRequest(agent(), 'GET', '/api/integrations/google-calendar'));
    const text = await own.text();
    expect(JSON.parse(text)).toMatchObject({ connected: true, google_email: 'me@gmail.example' });
    expect(text).not.toMatch(/rt-agent|token|busy/);
    expect(await getCalendarConnection(actorOf(admin()))).toMatchObject({ connected: false, google_email: null });
    expect(await getCalendarConnection({ accountId: pair.b.accountId, userId: pair.b.users.agent.userId, role: 'agent' })).toMatchObject({ google_email: null });
    await disconnectCalendar(actorOf(admin()));
    // Row security, not only the WHERE clause: a colleague's or another workspace's row cannot be deleted.
    for (const user of [admin(), a.users.viewer, pair.b.users.owner])
      expect(await withTenant(user.context, (tx) => tx.$executeRaw`DELETE FROM calendar_connections WHERE id=${connection}::uuid`)).toBe(0);
    await expect(withTenant(admin().context, (tx) => tx.$executeRaw`INSERT INTO calendar_connections(user_id,google_email,refresh_token_encrypted)
      VALUES(${a.users.owner.userId}::uuid,'x@y.example','x')`)).rejects.toThrow(/row-level security|42501/);
    await expect(withTenant(agent().context, (tx) => tx.$queryRaw`SELECT refresh_token_encrypted FROM calendar_connections`, getPrisma())).rejects.toThrow(/permission denied|42501/);
    for (const handler of [() => signedRequest(a.users.viewer, 'POST', '/api/integrations/google-calendar/connect', {}).then(CONNECT),
      () => signedRequest(agent(), 'POST', '/api/integrations/google-calendar/connect', {}, { omitCsrf: true }).then(CONNECT),
      () => signedRequest(agent(), 'DELETE', '/api/integrations/google-calendar', undefined, { omitCsrf: true }).then(DELETE)]) expect((await handler()).status).toBe(403);
    expect(await q('SELECT 1 FROM calendar_connections WHERE id=$1', [connection])).toHaveLength(1);
    const started = await CONNECT(await signedRequest(agent(), 'POST', '/api/integrations/google-calendar/connect', {}));
    expect(started.headers.get('set-cookie')).toMatch(/bx_gcal_oauth=.*HttpOnly/i);
  });

  it('leaving the workspace removes the connection', async () => {
    const connection = await connect(pair.b.users.agent, 'rt-b').catch(() => null);
    // A connection can only be made for a member of that workspace.
    expect(connection).toBeNull();
    const [mine] = await q<{ id: string }>(`INSERT INTO calendar_connections(account_id,user_id,google_email,refresh_token_encrypted) VALUES($1,$2,'b@gmail.example','x') RETURNING id`,
      [pair.b.accountId, pair.b.users.agent.userId]);
    await q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [pair.b.accountId, pair.b.users.agent.userId]);
    expect(await q('SELECT 1 FROM calendar_connections WHERE id=$1', [mine.id])).toEqual([]);
  });

  it('logs codes only', async () => {
    const lines: unknown[] = [];
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args); });
    const connection = await connect(agent(), RT1);
    const day = nextDay();
    google.hook = () => json(500, { error: { message: 'me@gmail.example is busy' } });
    const row = await bookChecked(day);
    await expect(sync(row.id)).rejects.toBeInstanceOf(CalendarSyncRetry);
    forgetCalendarAccessToken(connection);
    google.withdrawn.add(RT1);
    await sync(row.id);
    const text = JSON.stringify(lines);
    expect(lines.length).toBeGreaterThan(2);
    for (const secret of [RT1, 'gmail', 'Secret Customer', eventId(row.id, 0), day.toISOString(), 'test-only-client-secret']) expect(text).not.toContain(secret);
  });
});
