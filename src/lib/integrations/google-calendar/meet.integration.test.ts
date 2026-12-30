/// <reference types="vite/client" />
// Backlog 330 c, Google Meet links for bookings, on a real PostgreSQL. Google is a fake in memory (fetch is stubbed): it adds a
// room to an event when asked with conferenceDataVersion=1, ignores a request id it has seen on that event, and can stay
// pending, refuse, or do the work and lose the answer. `rooms` counts every room it ever made, so a second one shows.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as MEETING } from '@/app/api/appointments/[id]/meeting/route';
import { GET as SERVICES, POST as NEW_SERVICE } from '@/app/api/appointments/services/route';
import { bookAppointment, cancelAppointment, rescheduleAppointment } from '@/lib/appointments/booking';
import { setHours, setOfferings, updateService, updateStaff } from '@/lib/appointments/config';
import { getAppointmentDetail } from '@/lib/appointments/listing';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import { backfillMeetingSyncTx } from '@/lib/meetings/jobs';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { encrypt } from '@/lib/whatsapp/encryption';
import { eventId } from './api';
import { calendarWorker, forgetCalendarAccessToken, getCalendarConnection } from './connection';
import { meetRequestId, meetStaffAction } from './meet';
import { CalendarSyncRetry, handleCalendarSyncJob, type CalendarSyncPayload } from './sync';

const databases = fixtureDatabaseUrls();
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const DAY = 86_400_000, HOUR = 3_600_000;
const OWN = 'https://rooms.example/own';

interface Conference { requestId: string; status: 'pending' | 'success' | 'failure'; link: string | null; readsLeft: number }
interface FakeEvent { id: string; status: string; start: number; conference?: Conference; other?: string }
type Call = { method: string; path: string; token: string; conference: boolean };
const google = {
  calendars: new Map<string, Map<string, FakeEvent>>(),
  calls: [] as Call[], bodies: [] as string[], rooms: [] as string[], withdrawn: new Set<string>(),
  /** How many reads a new room stays pending; `failure` = Google says it cannot. */
  pendingReads: 0 as number | 'failure',
  hook: undefined as ((call: Call) => Promise<Response | 'after-timeout' | undefined> | Response | 'after-timeout' | undefined) | undefined,
};
const calendar = (token: string) => google.calendars.get(token) ?? google.calendars.set(token, new Map()).get(token)!;
const asked = () => google.calls.filter((c) => c.conference).length;

async function fakeGoogle(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const method = init?.method ?? 'GET';
  if (url.pathname.endsWith('/token')) {
    const refresh = String(new URLSearchParams(String(init?.body)).get('refresh_token'));
    return google.withdrawn.has(refresh) ? json(400, { error: 'invalid_grant' }) : json(200, { access_token: `at:${refresh}`, expires_in: 3600, scope: '' });
  }
  if (url.host !== 'www.googleapis.com') throw new Error(`unexpected host ${url.host}`);
  const token = String((init?.headers as Record<string, string>).Authorization).replace('Bearer at:', '');
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, never> : {} as Record<string, never>;
  const call: Call = { method, path: url.pathname.replace('/calendar/v3', ''), token, conference: 'conferenceData' in body };
  google.calls.push(call);
  if (init?.body) google.bodies.push(String(init.body));
  const special = await google.hook?.(call);
  if (special instanceof Response) return special;
  const answer = answerFor(calendar(token), call, body, url.searchParams.get('conferenceDataVersion') === '1');
  if (special === 'after-timeout') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  return answer;
}

function answerFor(events: Map<string, FakeEvent>, call: Call, body: Record<string, never>, withConference: boolean): Response {
  if (call.path === '/calendars/primary/events') {
    const id = String(body.id);
    if (events.has(id)) return json(409, { error: { errors: [{ reason: 'duplicate' }] } });
    events.set(id, { id, status: 'confirmed', start: Date.parse((body.start as { dateTime: string }).dateTime) });
    return json(200, { id, status: 'confirmed' });
  }
  const event = events.get(call.path.split('/').pop() as string);
  if (!event) return json(404, { error: { errors: [{ reason: 'notFound' }] } });
  if (call.method === 'DELETE') {
    if (event.status === 'cancelled') return json(410, {});
    event.status = 'cancelled';
    return new Response(null, { status: 204 });
  }
  if (call.method === 'PATCH' && 'start' in body) event.start = Date.parse((body.start as { dateTime: string }).dateTime);
  const request = (body.conferenceData as { createRequest: { requestId: string } } | undefined)?.createRequest;
  // Without the version, or with an id Google already had for this event, the request is ignored.
  if (request && withConference && event.conference?.requestId !== request.requestId) {
    const link = google.pendingReads === 'failure' ? null : `https://meet.google.com/room-${google.rooms.length}-${randomUUID().slice(0, 4)}`;
    if (link) google.rooms.push(link);
    event.conference = { requestId: request.requestId, link, status: link ? 'pending' : 'failure', readsLeft: Number(google.pendingReads) || 0 };
  } else if (event.conference?.status === 'pending' && event.conference.readsLeft > 0) event.conference.readsLeft--;
  const c = event.conference;
  if (c?.status === 'pending' && c.readsLeft === 0) c.status = 'success';
  const points = event.other ? [{ entryPointType: 'video', uri: event.other }]
    : c?.status === 'success' ? [{ entryPointType: 'phone', uri: 'tel:+1-000' }, { entryPointType: 'video', uri: c.link }] : undefined;
  return json(200, { id: event.id, status: event.status, ...((c || event.other) && { conferenceData: {
    ...(c && { createRequest: { requestId: c.requestId, conferenceSolutionKey: { type: 'hangoutsMeet' }, status: { statusCode: c.status } } }), ...(points && { entryPoints: points }) } }) });
}

const BASE = Math.floor(Date.now() / DAY) * DAY + 3 * DAY + 5.5 * HOUR;
let dayCounter = 0;
const nextDay = () => new Date(BASE + (dayCounter++) * DAY);
const plus = (d: Date, ms: number) => new Date(d.getTime() + ms);

describe.skipIf(!databases)('Google Meet links for bookings (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture;
  const ids = { location: randomUUID(), meet: randomUUID(), meetOwn: randomUUID(), auto: randomUUID(), s1: randomUUID(), s2: randomUUID(), s3: randomUUID() };
  const RT1 = `rt-agent-${randomUUID()}`, RT2 = `rt-admin-${randomUUID()}`;
  const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
  const agent = () => a.users.agent, admin = () => a.users.admin;
  const connect = async (user: FixtureUser, token: string) => (await q<{ id: string }>(`INSERT INTO calendar_connections(account_id,user_id,google_email,
    refresh_token_encrypted,status) VALUES($1,$2,'me@gmail.example',$3,'active') RETURNING id`, [a.accountId, user.userId, encrypt(token)]))[0].id;
  const disconnect = (user: FixtureUser) => q('DELETE FROM calendar_connections WHERE account_id=$1 AND user_id=$2', [a.accountId, user.userId]);
  type Row = { id: string; version: number; start_at: Date };
  const book = async (startAt: Date, serviceId = ids.meet, staffId = ids.s1): Promise<Row> => {
    const [contact] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone,email) VALUES($1,$2,'Secret Customer',$3,'secret@customer.example') RETURNING id",
      [a.accountId, a.users.owner.userId, `1415${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`]);
    return (await withTenant(agent().context, (tx) => bookAppointment(tx, { accountId: a.accountId, source: 'staff', serviceId, locationId: ids.location,
      staffId, startAt, contactId: contact.id }))).appointment;
  };
  const move = (row: Row, startAt: Date, staffId?: string) => withTenant(agent().context, (tx) => rescheduleAppointment(tx,
    { accountId: a.accountId, appointmentId: row.id, startAt, staffId, expectedVersion: row.version, actor: 'staff' }));
  const cancel = (row: Row) => withTenant(agent().context, (tx) => cancelAppointment(tx,
    { accountId: a.accountId, appointmentId: row.id, reason: 'staff', expectedVersion: row.version, actor: 'staff' }));
  const jobsOf = (id: string) => q<{ payload: CalendarSyncPayload }>(`SELECT payload FROM jobs WHERE type='appointments.calendar_sync'
    AND payload->>'appointmentId'=$1 ORDER BY created_at, (payload->>'version')::int`, [id]);
  /** Runs the newest queued job of the booking, as attempt number `attempts` of 5. */
  const sync = async (id: string, attempts = 1) => handleCalendarSyncJob(a.accountId, (await jobsOf(id)).at(-1)!.payload, { attempts, maxAttempts: 5 });
  const state = async (id: string) => (await q<{ meeting_url: string | null; meet_url: string | null; sync_state: string | null; meet_state: string | null;
    meet_error_code: string | null; claim_id: string | null; meet_attempt: number | null }>(`SELECT a.meeting_url, a.meet_url, e.sync_state, e.meet_state,
      e.meet_error_code, e.claim_id, e.meet_attempt FROM appointments a LEFT JOIN appointment_calendar_events e ON e.appointment_id=a.id WHERE a.id=$1`, [id]))[0];
  const tasks = async (id: string) => (await q<{ assigned_to: string | null }>("SELECT assigned_to FROM tasks WHERE appointment_id=$1 AND kind='meeting_sync' AND status='open'", [id]));
  const press = async (id: string, action: 'recreate' | 'use_link', user: FixtureUser = agent()) => {
    const response = await MEETING(await signedRequest(user, 'POST', `/api/appointments/${id}/meeting`, { action }), { params: Promise.resolve({ id }) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const sheet = async (id: string) => (await withTenant(agent().context, (tx) => getAppointmentDetail(tx, a.accountId, id))).meet;
  const setService = (id: string, body: Record<string, unknown>) => withTenant(admin().context, (tx) => updateService(tx, a.accountId, admin().userId, id, body));

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'b03c' });
    a = pair.a;
    for (const t of [pair.a, pair.b]) await q(`INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'pro')
      ON CONFLICT (account_id) DO UPDATE SET plan_id='pro'`, [t.accountId]);
    await withTenant(admin().context, async (tx) => {
      const by = admin().userId;
      await tx.$executeRaw`INSERT INTO appointment_settings(min_notice_minutes,horizon_days) VALUES(0,90)
        ON CONFLICT (account_id) DO UPDATE SET min_notice_minutes=0, horizon_days=90`;
      await tx.$executeRaw`INSERT INTO appointment_locations(id,name,timezone) VALUES(${ids.location}::uuid,'Online','Asia/Kolkata')`;
      await tx.$executeRaw`INSERT INTO appointment_services(id,name,mode,duration_minutes,slot_step_minutes,meeting_link_kind,meeting_url) VALUES
        (${ids.meet}::uuid,'Call','online',30,15,'google_meet',NULL),(${ids.meetOwn}::uuid,'Call with a link','online',30,15,'google_meet',${OWN}),
        (${ids.auto}::uuid,'Own room','online',30,15,'auto',${OWN})`;
      await tx.$executeRaw`INSERT INTO appointment_staff(id,display_name,user_id) VALUES(${ids.s1}::uuid,'One',${agent().userId}::uuid),
        (${ids.s2}::uuid,'Two',${by}::uuid),(${ids.s3}::uuid,'Three',NULL)`;
      const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [{ start: '00:00', end: '24:00' }]]));
      const staff = [ids.s1, ids.s2, ids.s3];
      for (const s of staff) await setHours(tx, a.accountId, by, { location_id: ids.location, staff_id: s, hours });
      for (const s of [ids.meet, ids.meetOwn, ids.auto]) await setOfferings(tx, a.accountId, by, { service_id: s, location_id: ids.location, pooled: false, staff_ids: staff });
    });
  }, 120_000);

  beforeEach(async () => {
    for (const [name, value] of Object.entries({ GOOGLE_MEET_LINKS_ENABLED: 'true', GOOGLE_CALENDAR_ENABLED: 'true', GOOGLE_CALENDAR_CLIENT_ID: 'test-client',
      GOOGLE_CALENDAR_CLIENT_SECRET: 'test-only-client-secret', GOOGLE_CALENDAR_REDIRECT_URI: '', APP_URL: 'https://crm.tenancy.test' })) vi.stubEnv(name, value);
    vi.stubGlobal('fetch', vi.fn(fakeGoogle));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const c of await q<{ id: string }>('SELECT id FROM calendar_connections')) forgetCalendarAccessToken(c.id);
    await q('DELETE FROM calendar_connections WHERE account_id = ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
    await q("UPDATE appointment_services SET meeting_link_kind='google_meet' WHERE id=ANY($1::uuid[])", [[ids.meet, ids.meetOwn]]);
    Object.assign(google, { calendars: new Map(), calls: [], bodies: [], rooms: [], withdrawn: new Set(), pendingReads: 0, hook: undefined });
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

  it('switched off: the service is as before, whatever was saved', async () => {
    vi.stubEnv('GOOGLE_MEET_LINKS_ENABLED', '1');
    await connect(agent(), RT1);
    const row = await book(nextDay(), ids.meetOwn);
    expect((await state(row.id)).meeting_url).toBe(OWN);
    await sync(row.id);
    expect([asked(), google.calls.map((c) => c.method)]).toEqual([0, ['POST']]);
    expect(await state(row.id)).toMatchObject({ meeting_url: OWN, meet_url: null, sync_state: 'active', meet_state: null });
    expect(await withTenant(agent().context, (tx) => getAppointmentDetail(tx, a.accountId, row.id))).not.toHaveProperty('meet');
    // Without a calendar there is no job either.
    expect(await jobsOf((await book(nextDay(), ids.meetOwn, ids.s3)).id)).toEqual([]);
    const list = await (await SERVICES(await signedRequest(admin(), 'GET', '/api/appointments/services'))).json() as { services: object[] };
    expect(list).not.toHaveProperty('google_meet_enabled');
    expect(list.services.some((s) => 'meeting_link_kind' in s)).toBe(false);
    // The field is unknown, so ignored; what was saved stays.
    await setService(ids.meetOwn, { meeting_link_kind: 'auto' });
    expect((await q<{ k: string }>('SELECT meeting_link_kind AS k FROM appointment_services WHERE id=$1', [ids.meetOwn]))[0].k).toBe('google_meet');
    expect((await press(row.id, 'recreate')).status).toBe(503); // Zoom's own answer, as before
  });

  it('makes one link after the event, keeps it when the time moves, and a repeated job calls nobody', async () => {
    await connect(agent(), RT1);
    const day = nextDay();
    let row: Row = await book(day);
    expect((await state(row.id)).meeting_url).toBeNull();
    await sync(row.id);
    expect(google.calls.map((c) => c.method)).toEqual(['POST', 'GET', 'PATCH']);
    const link = google.rooms[0];
    expect(await state(row.id)).toMatchObject({ meeting_url: link, meet_url: link, sync_state: 'active', meet_state: 'ready', claim_id: null });
    expect(await sheet(row.id)).toEqual({ state: 'ready', error_code: null, own_link: false });
    // The request asks for a room and says nothing else; no body names the customer.
    expect(JSON.parse(google.bodies[1])).toEqual({ conferenceData: { createRequest: { requestId: meetRequestId(eventId(row.id, 0), 0), conferenceSolutionKey: { type: 'hangoutsMeet' } } } });
    expect(google.bodies.join()).not.toMatch(/Secret|1415|secret@|attendees/);
    google.calls = [];
    await sync(row.id);
    expect(google.calls).toEqual([]);
    row = await move(row, plus(day, HOUR));
    await sync(row.id);
    expect(google.calls.map((c) => [c.method, c.conference])).toEqual([['PATCH', false]]);
    expect((await state(row.id)).meeting_url).toBe(link);
    expect(google.rooms).toEqual([link]);
    expect(await tasks(row.id)).toEqual([]);
  });

  it('an answer that is lost, and a crash before saving, end with the one link', async () => {
    await connect(agent(), RT1);
    const row = await book(nextDay());
    google.hook = (c) => (c.conference ? 'after-timeout' : undefined);
    await expect(sync(row.id)).rejects.toMatchObject({ reason: 'timeout' });
    // The event is right although the link is not known yet.
    expect(await state(row.id)).toMatchObject({ meeting_url: null, sync_state: 'active', meet_state: 'pending', meet_error_code: 'timeout', claim_id: null });
    google.hook = undefined;
    await sync(row.id, 2);
    expect([google.rooms.length, asked()]).toEqual([1, 1]);
    expect((await state(row.id)).meeting_url).toBe(google.rooms[0]);
    // Crashed after Google made it: nothing saved, the claim has run out.
    await q("UPDATE appointments SET meeting_url=NULL, meet_url=NULL WHERE id=$1", [row.id]);
    await q("UPDATE appointment_calendar_events SET meet_state='pending', claim_id=gen_random_uuid(), claimed_until=now() - interval '1 second' WHERE appointment_id=$1", [row.id]);
    await sync(row.id);
    expect([google.rooms.length, asked()]).toEqual([1, 1]);
    expect((await state(row.id)).meeting_url).toBe(google.rooms[0]);
  });

  it('two runs at once: the second waits its turn, one link', async () => {
    await connect(agent(), RT1);
    const row = await book(nextDay());
    let reached!: () => void, release!: () => void;
    const there = new Promise<void>((r) => { reached = r; }), go = new Promise<void>((r) => { release = r; });
    google.hook = async (c) => { if (c.conference) { reached(); await go; } return undefined; };
    const first = sync(row.id);
    await there;
    await expect(sync(row.id)).rejects.toMatchObject({ reason: 'busy' });
    expect((await press(row.id, 'recreate')).status).toBe(409);
    release();
    await first;
    expect(google.rooms).toHaveLength(1);
    expect((await state(row.id)).meet_state).toBe('ready');
  });

  it('pending is read again without asking again; pending until the end gives the team a task', async () => {
    await connect(agent(), RT1);
    google.pendingReads = 2;
    const row = await book(nextDay());
    for (const attempt of [1, 2]) await expect(sync(row.id, attempt)).rejects.toMatchObject({ reason: 'meet_pending' });
    expect((await sheet(row.id))?.state).toBe('pending');
    await sync(row.id, 3);
    expect(asked()).toBe(1);
    expect((await state(row.id)).meeting_url).toBe(google.rooms[0]);

    google.pendingReads = 99;
    const slow = await book(nextDay(), ids.meetOwn);
    await expect(sync(slow.id)).rejects.toBeInstanceOf(CalendarSyncRetry);
    expect(await tasks(slow.id)).toEqual([]);
    await sync(slow.id, 5);
    expect(await state(slow.id)).toMatchObject({ meeting_url: null, sync_state: 'active', meet_state: 'failed', meet_error_code: 'meet_pending', claim_id: null });
    expect(await tasks(slow.id)).toEqual([{ assigned_to: agent().userId }]);
    expect(await sheet(slow.id)).toEqual({ state: 'failed', error_code: 'meet_pending', own_link: true });
    // A pending link whose job is gone does not stay "Creating" for ever.
    await q('ALTER TABLE appointment_calendar_events DISABLE TRIGGER set_updated_at');
    await q("UPDATE appointment_calendar_events SET meet_state='pending', updated_at=now() - interval '2 hours' WHERE appointment_id=$1", [slow.id]);
    await q('ALTER TABLE appointment_calendar_events ENABLE TRIGGER set_updated_at');
    expect((await sheet(slow.id))?.state).toBe('failed');
  });

  it('Google cannot make it: the event stays, "Try again" is a new request, "Use my own link" is never overwritten', async () => {
    await connect(agent(), RT1);
    google.pendingReads = 'failure';
    const day = nextDay();
    const row = await book(day, ids.meetOwn);
    await sync(row.id);
    expect(await state(row.id)).toMatchObject({ meeting_url: null, sync_state: 'active', meet_state: 'failed', meet_error_code: 'meet_refused' });
    expect(await tasks(row.id)).toHaveLength(1);
    // The same request is not sent again by itself.
    await sync(row.id);
    expect(asked()).toBe(1);
    google.pendingReads = 0;
    expect((await press(row.id, 'recreate')).status).toBe(200);
    expect((await press(row.id, 'recreate')).body.code).toBe('conflict');
    await sync(row.id);
    expect([asked(), google.rooms.length]).toEqual([2, 1]);
    expect(await state(row.id)).toMatchObject({ meeting_url: google.rooms[0], meet_state: 'ready', meet_attempt: 1 });
    expect((await press(row.id, 'use_link')).body.code).toBe('conflict');

    google.pendingReads = 'failure';
    const typed: Row = await book(plus(day, HOUR), ids.meetOwn);
    await sync(typed.id);
    expect((await press(typed.id, 'use_link')).status).toBe(200);
    expect(await state(typed.id)).toMatchObject({ meeting_url: OWN, meet_url: null, meet_state: null });
    google.pendingReads = 0;
    const moved = await move(typed, plus(day, 2 * HOUR));
    await sync(typed.id);
    await move(moved, plus(day, 3 * HOUR), ids.s3);
    await sync(typed.id);
    expect((await state(typed.id)).meeting_url).toBe(OWN);
    expect(google.rooms).toHaveLength(1);
    expect((await q("SELECT 1 FROM audit_logs WHERE resource_id=$1 AND action='appointments.meet_use_link'", [typed.id]))).toHaveLength(1);
  });

  it('permission refused: no retries, the calendar goes on, and the card asks to connect again', async () => {
    await connect(agent(), RT1);
    google.hook = (c) => (c.conference ? json(403, { error: { status: 'PERMISSION_DENIED', errors: [{ reason: 'insufficientPermissions' }] } }) : undefined);
    const day = nextDay();
    let row: Row = await book(day);
    await sync(row.id);
    expect(await state(row.id)).toMatchObject({ sync_state: 'active', meet_state: 'failed', meet_error_code: 'meet_permission' });
    const card = () => getCalendarConnection({ accountId: a.accountId, userId: agent().userId, role: 'agent' });
    expect(await card()).toMatchObject({ connected: true, meet_permission_missing: true });
    row = await move(row, plus(day, HOUR));
    await sync(row.id);
    expect(asked()).toBe(1);
    expect(calendar(RT1).get(eventId(row.id, 0))?.start).toBe(day.getTime() + HOUR);
    // Connected again, now allowed: the event is found, the link made, and the card is quiet.
    google.hook = undefined;
    await disconnect(agent());
    await connect(agent(), RT1);
    await sync(row.id);
    expect((await state(row.id)).meeting_url).toBe(google.rooms[0]);
    expect(await card()).not.toHaveProperty('meet_permission_missing');
    expect(calendar(RT1).size).toBe(1);
  });

  it('cancelled while the link is being made: event gone, no link', async () => {
    await connect(agent(), RT1);
    const row = await book(nextDay());
    google.hook = async (c) => { if (c.conference) { google.hook = undefined; await cancel(row); } return undefined; };
    await sync(row.id);
    expect(await state(row.id)).toMatchObject({ meeting_url: null, meet_url: null, sync_state: 'deleted' });
    expect(calendar(RT1).get(eventId(row.id, 0))?.status).toBe('cancelled');
    // Cancelled later: event and link go too.
    const later = await book(nextDay());
    await sync(later.id);
    await cancel(later);
    await sync(later.id);
    expect(await state(later.id)).toMatchObject({ meeting_url: null, meet_url: null, sync_state: 'deleted' });
    expect(await tasks(row.id)).toEqual([]);
  });

  it('another practitioner: the old link goes, a new one is made in their calendar, or their own link is used', async () => {
    await connect(agent(), RT1);
    await connect(admin(), RT2);
    const day = nextDay();
    let row: Row = await book(day, ids.meetOwn);
    await sync(row.id);
    row = await move(row, day, ids.s2);
    await sync(row.id);
    expect(google.rooms).toHaveLength(2);
    expect(await state(row.id)).toMatchObject({ meeting_url: google.rooms[1], meet_url: google.rooms[1], meet_state: 'ready' });
    expect(calendar(RT2).size).toBe(1);
    // Nobody waits in the old room while Google cannot be reached.
    google.hook = (c) => (c.method === 'DELETE' ? json(503, {}) : undefined);
    row = await move(row, day, ids.s1);
    await expect(sync(row.id)).rejects.toBeInstanceOf(CalendarSyncRetry);
    expect((await state(row.id)).meeting_url).toBeNull();
    await sync(row.id, 5);
    expect(await state(row.id)).toMatchObject({ meet_state: 'failed', meet_error_code: 'calendar_error' });
    expect(await tasks(row.id)).toHaveLength(1);
    google.hook = undefined;
    await sync(row.id);
    expect((await state(row.id)).meeting_url).toBe(google.rooms[2]);
    // No calendar at all: the service's own link, and the task.
    await q("UPDATE tasks SET status='done' WHERE appointment_id=$1", [row.id]);
    row = await move(row, day, ids.s3);
    await sync(row.id);
    expect(await state(row.id)).toMatchObject({ meeting_url: OWN, meet_url: null, meet_state: 'failed', meet_error_code: 'no_calendar' });
    expect(await tasks(row.id)).toHaveLength(1);
    // A repeated job does not open again the task staff closed.
    await q("UPDATE tasks SET status='done' WHERE appointment_id=$1", [row.id]);
    await sync(row.id);
    expect(await tasks(row.id)).toEqual([]);
    expect((await press(row.id, 'recreate')).body.code).toBe('calendar_not_connected');
  });

  it('a former member who disconnected: their link does not stay on a colleague\'s booking', async () => {
    await connect(agent(), RT1);
    const day = nextDay();
    let row: Row = await book(day);
    await sync(row.id);
    const link = google.rooms[0];
    await disconnect(agent());
    row = await move(row, plus(day, HOUR));
    await sync(row.id);
    expect((await state(row.id)).meeting_url).toBe(link); // disconnecting leaves event and link
    row = await move(row, plus(day, HOUR), ids.s3);
    await sync(row.id);
    expect(await state(row.id)).toMatchObject({ meeting_url: null, meet_url: null, meet_error_code: 'no_calendar' });
    // The same when the practitioner becomes another member.
    await connect(agent(), RT1);
    const other = await book(nextDay());
    await sync(other.id);
    await disconnect(agent());
    const relink = (user: string | null) => withTenant(admin().context, (tx) => updateStaff(tx, a.accountId, admin().userId, ids.s1, { user_id: user }));
    await relink(null);
    await sync(other.id);
    expect((await state(other.id)).meeting_url).toBeNull();
    await relink(agent().userId);
  });

  it('connected again: the same link; with another Google account a new event and link', async () => {
    await connect(agent(), RT1);
    const day = nextDay();
    let row: Row = await book(day);
    await sync(row.id);
    const link = google.rooms[0];
    await disconnect(agent());
    await connect(agent(), RT1);
    row = await move(row, plus(day, HOUR));
    expect((await state(row.id)).meeting_url).toBe(link);
    await sync(row.id);
    expect([await state(row.id), google.rooms]).toMatchObject([{ meeting_url: link, meet_url: link, meet_state: 'ready' }, [link]]);
    expect(asked()).toBe(1);
    await disconnect(agent());
    await connect(agent(), RT2);
    row = await move(row, plus(day, 2 * HOUR));
    await sync(row.id);
    expect(await state(row.id)).toMatchObject({ meeting_url: google.rooms[1], meet_url: google.rooms[1] });
  });

  it('the person deleted the event, or put another meeting on it', async () => {
    await connect(agent(), RT1);
    const day = nextDay();
    let row: Row = await book(day);
    await sync(row.id);
    calendar(RT1).get(eventId(row.id, 0))!.status = 'cancelled';
    row = await move(row, plus(day, HOUR));
    await sync(row.id);
    expect(google.rooms).toHaveLength(2);
    expect(await state(row.id)).toMatchObject({ meeting_url: google.rooms[1], sync_state: 'active', meet_state: 'ready' });
    // Deleted between the event and its link.
    const quick = await book(plus(day, 2 * HOUR));
    google.hook = (c) => { if (c.method === 'GET') { google.hook = undefined; calendar(RT1).get(eventId(quick.id, 0))!.status = 'cancelled'; } return undefined; };
    await sync(quick.id);
    expect(await state(quick.id)).toMatchObject({ meeting_url: google.rooms[2], sync_state: 'active', meet_state: 'ready' });
    expect(calendar(RT1).get(eventId(quick.id, 1))?.status).toBe('confirmed');
    const theirs = await book(plus(day, 3 * HOUR));
    google.hook = (c) => { if (c.method === 'GET') calendar(RT1).get(eventId(theirs.id, 0))!.other = 'https://zoom.example/j/1'; return undefined; };
    await sync(theirs.id);
    expect(await state(theirs.id)).toMatchObject({ meeting_url: null, meet_state: 'failed', meet_error_code: 'other_meeting' });
    expect(google.rooms).toHaveLength(3);
  });

  it('a booking from before Meet was chosen keeps its link until staff ask for a Meet link', async () => {
    await connect(agent(), RT1);
    const day = nextDay();
    let row: Row = await book(day, ids.auto);
    await sync(row.id);
    await setService(ids.auto, { meeting_link_kind: 'google_meet' });
    row = await move(row, plus(day, HOUR));
    await sync(row.id);
    expect(await state(row.id)).toMatchObject({ meeting_url: OWN, meet_url: null });
    expect(await sheet(row.id)).toEqual({ state: 'none', error_code: null, own_link: false });
    expect((await press(row.id, 'recreate')).status).toBe(200);
    expect((await state(row.id)).meeting_url).toBe(OWN); // until the new one is there
    await sync(row.id);
    expect(await state(row.id)).toMatchObject({ meeting_url: google.rooms[0], meet_url: google.rooms[0], meet_state: 'ready' });
    // Back to the own link: a made Meet link keeps working, and goes with its event.
    await setService(ids.auto, { meeting_link_kind: 'auto' });
    await cancel(row);
    await sync(row.id);
    expect(await state(row.id)).toMatchObject({ meeting_url: OWN, meet_url: null });
  });

  it('withdrawn access: the team gets the task, and connecting again makes the link', async () => {
    await connect(agent(), RT1);
    const day = nextDay();
    google.withdrawn.add(RT1);
    const row = await book(day);
    await sync(row.id);
    expect(await state(row.id)).toMatchObject({ meeting_url: null, meet_state: 'failed' });
    expect(await tasks(row.id)).toHaveLength(1);
    google.withdrawn.clear();
    await disconnect(agent());
    await connect(agent(), RT1);
    await sync(row.id);
    expect((await state(row.id)).meeting_url).toBe(google.rooms[0]);
  });

  it('Zoom beside Meet: no Zoom job for Meet bookings, one with a Zoom meeting keeps it, others as before', async () => {
    for (const [name, value] of Object.entries({ ZOOM_ENABLED: 'true', ZOOM_CLIENT_ID: 'z', ZOOM_CLIENT_SECRET: 'z', ZOOM_WEBHOOK_SECRET_TOKEN: 'z' })) vi.stubEnv(name, value);
    const [zoom] = await q<{ id: string }>(`INSERT INTO meeting_connections(account_id,provider,status,zoom_account_id,access_token_enc,refresh_token_enc,
      token_expires_at,refresh_rotated_at,scopes,connected_at) VALUES($1,'zoom','active',$2,'x','x',now()+interval '1 hour',now(),'{}',now()) RETURNING id`,
      [a.accountId, `z${randomUUID().slice(0, 8)}`]);
    const zoomJobs = async (id: string) => (await q("SELECT 1 FROM jobs WHERE type='appointments.meeting_sync' AND payload->>'appointmentId'=$1", [id])).length;
    const backfill = () => calendarWorker(a.accountId, (tx) => backfillMeetingSyncTx(tx, a.accountId));
    try {
      await q("UPDATE appointments SET status='cancelled', cancel_reason='staff' WHERE account_id=$1 AND status='confirmed'", [a.accountId]);
      await connect(agent(), RT1);
      const day = nextDay();
      const meet = await book(day), auto = await book(plus(day, HOUR), ids.auto), both = await book(plus(day, 2 * HOUR));
      expect([await zoomJobs(meet.id), await zoomJobs(auto.id)]).toEqual([0, 1]);
      const giveZoom = async (id: string, ref: string, link: string) => {
        await q(`INSERT INTO appointment_meetings(account_id,appointment_id,connection_id,provider,meeting_ref,sync_state,external_meeting_id,join_url)
          VALUES($1,$2,$3,'zoom',$4,'active',$5,$6)`, [a.accountId, id, zoom.id, ref, String(81_000_000_000 + Math.floor(Math.random() * 1e8)), link]);
        await q('UPDATE appointments SET meeting_url=$2 WHERE id=$1', [id, link]);
      };
      await giveZoom(both.id, 'abcdefghij', 'https://zoom.example/j/2');
      await sync(meet.id);
      await sync(both.id);
      expect(google.rooms).toHaveLength(1);
      expect((await state(both.id)).meeting_url).toBe('https://zoom.example/j/2');
      expect(await sheet(both.id)).toBeUndefined();
      await backfill();
      expect(await zoomJobs(meet.id)).toBe(0);
      // A Zoom meeting that arrives while the Meet link is being made is not overwritten.
      const late = await book(plus(day, 4 * HOUR));
      google.hook = async (c) => { if (c.conference) { google.hook = undefined; await giveZoom(late.id, 'klmnopqrst', 'https://zoom.example/j/3'); } return undefined; };
      await sync(late.id);
      expect(await state(late.id)).toMatchObject({ meeting_url: 'https://zoom.example/j/3', meet_url: null });
      // Switched off again: a booking with its Meet link still gets no Zoom meeting beside it; one without a link does.
      const unmade = await book(plus(day, 3 * HOUR));
      vi.stubEnv('GOOGLE_MEET_LINKS_ENABLED', '');
      await backfill();
      expect([await zoomJobs(meet.id), await zoomJobs(unmade.id)]).toEqual([0, 1]);
      expect((await state(meet.id)).meeting_url).toBe(google.rooms[0]);
    } finally {
      await q('DELETE FROM appointment_meetings WHERE connection_id=$1', [zoom.id]);
      await q('DELETE FROM meeting_connections WHERE id=$1', [zoom.id]);
    }
  });

  /** Changes the service's kind of link and runs the job this queued, through the worker's own switchboard. */
  const changeKind = async (service: string, kind: 'auto' | 'google_meet') => {
    await q("DELETE FROM jobs WHERE type='appointments.service_links' AND tenant_id=$1", [a.accountId]);
    await setService(service, { meeting_link_kind: kind });
    const [job] = await q<{ id: string; payload: Record<string, unknown> }>("SELECT id, payload FROM jobs WHERE type='appointments.service_links' AND tenant_id=$1", [a.accountId]);
    const work = (tenant = a.accountId) => handleJob({ id: job.id, type: 'appointments.service_links', tenant_id: tenant, payload: job.payload, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
    // Another workspace's job, and one that runs after the switch went off, change nothing.
    const links = () => q('SELECT id, meeting_url, meet_url FROM appointments WHERE service_id=$1 ORDER BY id', [service]);
    const before = await links();
    await work(pair.b.accountId);
    vi.stubEnv('GOOGLE_MEET_LINKS_ENABLED', '');
    await work();
    vi.stubEnv('GOOGLE_MEET_LINKS_ENABLED', 'true');
    expect(await links()).toEqual(before);
    await work();
    return work;
  };

  it('back to the own link: coming bookings without a link get it, every other booking stays as it is', async () => {
    await connect(agent(), RT1);
    const day = nextDay();
    const ready = await book(day, ids.meetOwn);
    await sync(ready.id);
    google.pendingReads = 'failure';
    const without: Row[] = [];
    for (let i = 1; i <= 5; i++) without.push(await book(plus(day, i * HOUR), ids.meetOwn));
    const [failed, typed, past, gone, held] = without;
    await sync(failed.id);
    await q("UPDATE appointments SET meeting_url='https://typed.example/x' WHERE id=$1", [typed.id]);
    await q("UPDATE appointments SET start_at=start_at - interval '30 days', end_at=end_at - interval '30 days' WHERE id=$1", [past.id]);
    await cancel(gone);
    await q("UPDATE appointments SET status='held', confirmed_at=NULL, hold_expires_at=now() + interval '10 minutes' WHERE id=$1", [held.id]);
    // More than one batch.
    const many = await q<{ id: string }>(`INSERT INTO appointments(account_id,service_id,staff_id,location_id,start_at,end_at,timezone,status,source,confirmed_at,service_name)
      SELECT account_id,service_id,$2,location_id,start_at + n * interval '30 minutes',end_at + n * interval '30 minutes',timezone,'confirmed','staff',now(),service_name
      FROM appointments, generate_series(1,110) n WHERE id=$1 RETURNING id`, [ready.id, ids.s3]);
    try {
      const again = await changeKind(ids.meetOwn, 'auto');
      expect(await state(failed.id)).toMatchObject({ meeting_url: OWN, meet_url: null, meet_state: null, meet_error_code: null });
      const given = await q<{ n: number }>('SELECT count(*)::int AS n FROM appointments WHERE id=ANY($1::uuid[]) AND meeting_url=$2 AND meet_url IS NULL', [many.map((m) => m.id), OWN]);
      expect(given[0].n).toBe(110);
      expect((await state(held.id)).meeting_url).toBe(OWN);
      expect(await state(ready.id)).toMatchObject({ meet_url: google.rooms[0], meet_state: 'ready' });
      const links = async () => [(await state(ready.id)).meeting_url, (await state(typed.id)).meeting_url, (await state(past.id)).meeting_url, (await state(gone.id)).meeting_url];
      expect(await links()).toEqual([google.rooms[0], 'https://typed.example/x', null, null]);
      const calls = google.calls.length;
      await again();
      expect(await links()).toEqual([google.rooms[0], 'https://typed.example/x', null, null]);
      expect(google.calls).toHaveLength(calls);
      // Back to Meet: the own link they have now is not replaced.
      google.pendingReads = 0;
      await changeKind(ids.meetOwn, 'google_meet');
      await sync(failed.id);
      expect((await state(failed.id)).meeting_url).toBe(OWN);
    } finally {
      await q('DELETE FROM appointments WHERE id=ANY($1::uuid[])', [many.map((m) => m.id)]);
    }
  });

  it('Meet chosen: a coming booking still waiting for a link gets a Meet link, or the task without a calendar; once', async () => {
    await connect(agent(), RT1);
    await q("UPDATE appointment_services SET meeting_link_kind='auto' WHERE id=$1", [ids.meet]);
    const day = nextDay();
    const waiting = await book(day), nobody = await book(day, ids.meet, ids.s3);
    await sync(waiting.id);
    expect((await state(waiting.id)).meeting_url).toBeNull();
    const again = await changeKind(ids.meet, 'google_meet');
    const queued = (await jobsOf(waiting.id)).length;
    await again();
    expect(await jobsOf(waiting.id)).toHaveLength(queued);
    await sync(waiting.id);
    await sync(nobody.id);
    expect(await state(waiting.id)).toMatchObject({ meeting_url: google.rooms[0], meet_url: google.rooms[0], meet_state: 'ready' });
    expect(await state(nobody.id)).toMatchObject({ meeting_url: null, meet_state: 'failed', meet_error_code: 'no_calendar' });
    expect(await tasks(nobody.id)).toHaveLength(1);
  });

  it('back from Meet with Zoom connected: a booking without a link gets its Zoom job; saving without a change queues nothing', async () => {
    for (const [name, value] of Object.entries({ ZOOM_ENABLED: 'true', ZOOM_CLIENT_ID: 'z', ZOOM_CLIENT_SECRET: 'z', ZOOM_WEBHOOK_SECRET_TOKEN: 'z' })) vi.stubEnv(name, value);
    const [zoom] = await q<{ id: string }>(`INSERT INTO meeting_connections(account_id,provider,status,zoom_account_id,access_token_enc,refresh_token_enc,
      token_expires_at,refresh_rotated_at,scopes,connected_at) VALUES($1,'zoom','active',$2,'x','x',now()+interval '1 hour',now(),'{}',now()) RETURNING id`,
      [a.accountId, `z${randomUUID().slice(0, 8)}`]);
    const zoomJobs = async (id: string) => (await q("SELECT 1 FROM jobs WHERE type='appointments.meeting_sync' AND payload->>'appointmentId'=$1", [id])).length;
    try {
      const day = nextDay();
      const waiting = await book(day), other = await book(plus(day, HOUR), ids.meetOwn);
      await changeKind(ids.meet, 'auto');
      expect([await zoomJobs(waiting.id), await zoomJobs(other.id)]).toEqual([1, 0]);
      await q("DELETE FROM jobs WHERE type='appointments.service_links' AND tenant_id=$1", [a.accountId]);
      await setService(ids.meet, { meeting_link_kind: 'auto', duration_minutes: 30 });
      expect(await q("SELECT 1 FROM jobs WHERE type='appointments.service_links' AND tenant_id=$1", [a.accountId])).toEqual([]);
    } finally {
      await q('DELETE FROM meeting_connections WHERE id=$1', [zoom.id]);
    }
  });

  it('connecting a calendar: the job of a cancelled booking ends, and removes an event of any generation', async () => {
    await connect(admin(), RT2);
    const row = await book(nextDay(), ids.meet, ids.s2);
    await cancel(row);
    const swept: CalendarSyncPayload = { appointmentId: row.id, version: row.version + 1, sweep: true };
    google.calls = [];
    await handleCalendarSyncJob(a.accountId, swept, { attempts: 1, maxAttempts: 5 });
    expect(google.calls.map((c) => c.method)).toEqual(Array(5).fill('DELETE'));
    // The event of a booking that came from a colleague: no first generation in this calendar.
    calendar(RT2).set(eventId(row.id, 1), { id: eventId(row.id, 1), status: 'confirmed', start: 0 });
    await handleCalendarSyncJob(a.accountId, swept, { attempts: 1, maxAttempts: 5 });
    expect(calendar(RT2).get(eventId(row.id, 1))?.status).toBe('cancelled');
  });

  it('a booking that came from a colleague, whose new practitioner connects again: the same event and link, gone after a cancel', async () => {
    await connect(agent(), RT1);
    await connect(admin(), RT2);
    const day = nextDay();
    let row: Row = await book(day);
    await sync(row.id);
    row = await move(row, day, ids.s2);
    await sync(row.id);
    const link = google.rooms[1];
    const live = () => [...calendar(RT2).values()].filter((e) => e.status !== 'cancelled').map((e) => e.id);
    expect(live()).toEqual([eventId(row.id, 1)]);
    await disconnect(admin());
    await connect(admin(), RT2);
    row = await move(row, plus(day, HOUR), ids.s2);
    // Google goes away before the event was found, then right after: the next try finds it each time.
    google.hook = (c) => (c.method === 'GET' ? json(503, {}) : undefined);
    await expect(sync(row.id)).rejects.toBeInstanceOf(CalendarSyncRetry);
    google.hook = (c) => (c.method === 'PATCH' ? json(503, {}) : undefined);
    await expect(sync(row.id)).rejects.toBeInstanceOf(CalendarSyncRetry);
    google.hook = undefined;
    expect((await state(row.id)).meeting_url).toBe(link);
    await sync(row.id, 2);
    expect(await state(row.id)).toMatchObject({ meeting_url: link, meet_url: link, sync_state: 'active', meet_state: 'ready' });
    expect([live(), google.rooms.length]).toEqual([[eventId(row.id, 1)], 2]);
    expect(calendar(RT2).get(eventId(row.id, 1))?.start).toBe(day.getTime() + HOUR);
    await cancel(row);
    await sync(row.id);
    expect(live()).toEqual([]);
  });

  it('a booking from a colleague whose link was refused: connecting again finds its event, no second one', async () => {
    await connect(agent(), RT1);
    await connect(admin(), RT2);
    const day = nextDay();
    let row: Row = await book(day);
    await sync(row.id);
    row = await move(row, day, ids.s2);
    google.hook = (c) => (c.conference && c.token === RT2 ? json(403, { error: { errors: [{ reason: 'insufficientPermissions' }] } }) : undefined);
    await sync(row.id);
    expect(await state(row.id)).toMatchObject({ meet_url: null, meet_state: 'failed', meet_error_code: 'meet_permission' });
    google.hook = undefined;
    await disconnect(admin());
    await connect(admin(), RT2);
    await handleCalendarSyncJob(a.accountId, { appointmentId: row.id, version: row.version, sweep: true }, { attempts: 1, maxAttempts: 5 });
    const live = () => [...calendar(RT2).values()].filter((e) => e.status !== 'cancelled').map((e) => e.id);
    expect(live()).toEqual([eventId(row.id, 1)]);
    expect(await state(row.id)).toMatchObject({ meeting_url: google.rooms[1], meet_state: 'ready' });
    await cancel(row);
    await sync(row.id);
    expect(live()).toEqual([]);
  });

  it('a refusal that does not name the Meet link leaves the customer the link; the team gets the task', async () => {
    await connect(agent(), RT1);
    const day = nextDay();
    let row: Row = await book(day);
    await sync(row.id);
    const link = google.rooms[0];
    await disconnect(agent());
    await connect(agent(), RT1);
    row = await move(row, plus(day, HOUR));
    // The event is found and written; only the read that looks for the link afterwards is refused.
    let written = false;
    google.hook = (c) => {
      if (c.method === 'PATCH') written = true;
      return written && c.method === 'GET' ? json(403, { error: { errors: [{ reason: 'dailyLimitExceeded' }] } }) : undefined;
    };
    await sync(row.id);
    expect(await state(row.id)).toMatchObject({ meeting_url: link, meet_url: link, meet_state: 'failed', meet_error_code: 'http_403' });
    expect(await tasks(row.id)).toHaveLength(1);
  });

  it('an own link added after the change: Meet and back again gives it to bookings without a link', async () => {
    const row = await book(nextDay());
    await changeKind(ids.meet, 'auto');
    await setService(ids.meet, { meeting_url: OWN });
    expect((await state(row.id)).meeting_url).toBeNull();
    try {
      await setService(ids.meet, { meeting_link_kind: 'google_meet' });
      await changeKind(ids.meet, 'auto');
      expect(await state(row.id)).toMatchObject({ meeting_url: OWN, meet_url: null });
    } finally {
      await setService(ids.meet, { meeting_url: null });
    }
  });

  it('too many calls is no refusal: the next change makes the link', async () => {
    await connect(agent(), RT1);
    google.hook = (c) => (c.conference ? json(403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }) : undefined);
    const day = nextDay();
    let row: Row = await book(day);
    await expect(sync(row.id)).rejects.toMatchObject({ reason: 'rate_limited' });
    await sync(row.id, 5);
    expect(await state(row.id)).toMatchObject({ meet_state: 'failed', meet_error_code: 'rate_limited' });
    google.hook = undefined;
    row = await move(row, plus(day, HOUR));
    await sync(row.id);
    expect(await state(row.id)).toMatchObject({ meeting_url: google.rooms[0], meet_state: 'ready' });
  });

  it('another Google account that may not make links: the old account\'s room goes, the own link or none takes its place', async () => {
    const day = nextDay();
    for (const [service, own] of [[ids.meetOwn, OWN], [ids.meet, null]] as const) {
      const start = service === ids.meet ? plus(day, 4 * HOUR) : day;
      await connect(agent(), RT1);
      let row: Row = await book(start, service);
      await sync(row.id);
      const link = (await state(row.id)).meet_url;
      expect(link).toMatch(/^https:\/\/meet\.google\.com/);
      await disconnect(agent());
      await connect(agent(), RT2);
      row = await move(row, plus(start, HOUR));
      // Unclear answers leave the customer the link they have.
      google.hook = (c) => (c.conference ? json(503, {}) : undefined);
      await expect(sync(row.id)).rejects.toBeInstanceOf(CalendarSyncRetry);
      await sync(row.id, 5);
      expect(await state(row.id)).toMatchObject({ meeting_url: link, meet_url: link, meet_state: 'failed', meet_error_code: 'http_503' });
      google.hook = (c) => (c.conference ? json(403, { error: { errors: [{ reason: 'insufficientPermissions' }] } }) : undefined);
      await sync(row.id, 2);
      expect(await state(row.id)).toMatchObject({ meeting_url: own, meet_url: null, meet_state: 'failed', meet_error_code: 'meet_permission' });
      expect(await tasks(row.id)).toHaveLength(1);
      google.hook = undefined;
      await disconnect(agent());
    }
  });

  it('after a disconnect the own link can be used, and a cancelled booking keeps no link', async () => {
    await connect(agent(), RT1);
    google.pendingReads = 'failure';
    const day = nextDay();
    const failed = await book(day, ids.meetOwn);
    await sync(failed.id);
    google.pendingReads = 0;
    const ready = await book(plus(day, HOUR));
    await sync(ready.id);
    await disconnect(agent());
    expect(await sheet(failed.id)).toEqual({ state: 'none', error_code: null, own_link: true });
    expect((await press(failed.id, 'use_link')).status).toBe(200);
    expect((await state(failed.id)).meeting_url).toBe(OWN);
    await cancel(ready);
    await sync(ready.id);
    expect(await state(ready.id)).toMatchObject({ meeting_url: null, meet_url: null });
  });

  it('a new event Google does not know yet (404) is looked at again, never made twice', async () => {
    await connect(agent(), RT1);
    const row = await book(nextDay());
    google.hook = (c) => (c.method === 'GET' ? json(404, { error: { errors: [{ reason: 'notFound' }] } }) : undefined);
    await expect(sync(row.id)).rejects.toMatchObject({ reason: 'event_missing' });
    // The same when the event is to be moved at once.
    google.hook = (c) => (c.method === 'PATCH' ? json(404, { error: { errors: [{ reason: 'notFound' }] } }) : undefined);
    await move(row, plus(row.start_at, HOUR));
    await expect(sync(row.id, 2)).rejects.toMatchObject({ reason: 'event_missing' });
    google.hook = undefined;
    await sync(row.id, 3);
    expect([calendar(RT1).size, google.rooms.length]).toEqual([1, 1]);
    // Still unknown after the first tries: it is gone, and made anew.
    calendar(RT1).clear();
    const [now] = await q<Row>('SELECT id, version, start_at FROM appointments WHERE id=$1', [row.id]);
    await move(now, plus(now.start_at, HOUR));
    await sync(row.id, 3);
    expect(await state(row.id)).toMatchObject({ meeting_url: google.rooms[1], meet_state: 'ready' });
  });

  it('refuses Meet for a shared calendar and for group sessions, whichever comes first', async () => {
    const refusal = { field: expect.any(String), detail: 'meet_not_possible' };
    const pooled = (service: string) => withTenant(admin().context, (tx) => setOfferings(tx, a.accountId, admin().userId,
      { service_id: service, location_id: ids.location, pooled: true, staff_ids: [] }));
    const create = async (body: object) => NEW_SERVICE(await signedRequest(admin(), 'POST', '/api/appointments/services', { name: 'New', duration_minutes: 30, ...body }));
    const made = await create({ mode: 'online', meeting_link_kind: 'google_meet' });
    expect(made.status).toBe(201);
    const { item } = await made.json() as { item: { id: string; meeting_link_kind: string } };
    expect(item.meeting_link_kind).toBe('google_meet');
    await expect(pooled(item.id)).rejects.toMatchObject(refusal);
    await expect(setService(item.id, { capacity: 5 })).rejects.toMatchObject(refusal);
    await setService(item.id, { mode: 'offline' });
    await pooled(item.id);
    await expect(setService(item.id, { mode: 'online', meeting_link_kind: 'google_meet' })).rejects.toMatchObject(refusal);
    expect((await create({ mode: 'online', meeting_link_kind: 'teams' })).status).toBe(400);
  });

  it('another workspace, a viewer and the app role reach nothing', async () => {
    await connect(agent(), RT1);
    google.pendingReads = 'failure';
    const row = await book(nextDay(), ids.meetOwn);
    await sync(row.id);
    const before = await state(row.id);
    for (const action of ['recreate', 'use_link'] as const) {
      expect((await press(row.id, action, pair.b.users.admin)).status).toBe(404);
      expect((await press(row.id, action, a.users.viewer)).status).toBe(403);
    }
    // The service itself refuses too, whatever the route checked.
    await expect(meetStaffAction({ accountId: pair.b.accountId, userId: pair.b.users.admin.userId, role: 'admin' }, row.id, 'recreate')).rejects.toMatchObject({ code: 'not_found' });
    expect(await state(row.id)).toEqual(before);
    // The link and its state are written by the worker only; the service setting by admins of the workspace only.
    await expect(withTenant(admin().context, (tx) => tx.$executeRaw`UPDATE appointments SET meet_url=NULL WHERE id=${row.id}::uuid`)).rejects.toThrow();
    await expect(withTenant(admin().context, (tx) => tx.$executeRaw`UPDATE appointment_calendar_events SET meet_state=NULL WHERE appointment_id=${row.id}::uuid`)).rejects.toThrow();
    const change = (user: FixtureUser) => withTenant(user.context, (tx) => tx.$executeRaw`UPDATE appointment_services SET meeting_link_kind='auto' WHERE id=${ids.meetOwn}::uuid`);
    expect(await change(pair.b.users.admin)).toBe(0);
    expect(await change(agent()).catch(() => 0)).toBe(0);
    await expect(q("UPDATE appointments SET meet_url='https://evil.example/x' WHERE id=$1", [row.id])).rejects.toThrow(/meet_url_check/);
  });

  it('logs codes only: no link, token, event id or customer', async () => {
    const lines: string[] = [];
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(JSON.stringify(args)); });
    await connect(agent(), RT1);
    const row = await book(nextDay());
    google.hook = (c) => (c.conference ? 'after-timeout' : undefined);
    await expect(sync(row.id)).rejects.toBeInstanceOf(CalendarSyncRetry);
    google.hook = undefined;
    await sync(row.id, 2);
    expect(lines.join('\n')).toContain('timeout');
    expect(lines.join('\n')).not.toMatch(new RegExp(`meet\\.google|${RT1}|${eventId(row.id, 0)}|Secret|secret@`));
  });
});
