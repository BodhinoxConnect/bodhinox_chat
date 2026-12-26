import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { localMidnight } from '@/lib/analytics/range';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { settlePaymentTx, type VerifiedPayment } from '@/lib/payments/settle';
import { listSlots } from './availability';
import {
  bookAppointment, cancelAppointment, confirmHold, confirmPaidHold, getAppointment, markOutcome, rescheduleAppointment, takeLocks, type BookInput,
} from './booking';
import { createService, setHours, setOfferings, updateService } from './config';
import { lockKeys } from './keys';
import { addDays, localDay, zonedWallToUtc } from './time';

// Backlog 330 a on PostgreSQL: the last place of a day is given once, whoever asks and at whatever time of that day.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);

const account = randomUUID(), other = randomUUID();
const owner = randomUUID(), otherOwner = randomUUID();
const asAdmin: TenantContext = { accountId: account, userId: owner, role: 'admin' };
const asOther: TenantContext = { accountId: other, userId: otherOwner, role: 'owner' };
const contacts = Array.from({ length: 40 }, () => randomUUID());
const ids = { kolkata: randomUUID(), second: randomUUID(), london: randomUUID(), s1: randomUUID(), s2: randomUUID(), page: randomUUID() };
const PRICE = 50000;
let service = '';
/** Paid in advance, one booking a day. */
let paidService = '';
let db: pg.Client;
let contactNo = 0;
let dayNo = 5;

const worker = <T>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId: account, role: 'owner' }, work, getWorkerPrisma());
const contact = () => contacts[contactNo++ % contacts.length];
/** A new day for each test, so no test sees another's bookings. */
const newDay = () => addDays(localDay(new Date(), 'Asia/Kolkata'), dayNo += 3);
const at = (day: string, hhmm: string, zone = 'Asia/Kolkata') => zonedWallToUtc(day, hhmm, zone) as Date;
const book = (startAt: Date, extra: Partial<BookInput> = {}) => worker((tx) => bookAppointment(tx, {
  accountId: account, source: 'flow', serviceId: service, locationId: ids.kolkata, contactId: contact(), startAt, ...extra,
})).then((r) => r.appointment);
const staffBook = (startAt: Date, extra: Partial<BookInput> = {}) => withTenant(asAdmin, (tx) => bookAppointment(tx, {
  accountId: account, source: 'staff', serviceId: service, locationId: ids.kolkata, contactId: contact(), startAt, actorUserId: owner, ...extra,
})).then((r) => r.appointment);
const hold = (startAt: Date, extra: Partial<BookInput> = {}) => book(startAt, { source: 'public', contactId: null, bookingPageId: ids.page,
  sourceRef: `public:${ids.page}:${randomUUID()}`, ...extra });
const confirm = (code: string | null, messageAt = new Date()) => worker((tx) => confirmHold(tx, {
  accountId: account, code: code as string, contactId: contact(), messageAt, whatsappConfigId: null }));
const limit = (daily_limit: number | null) => withTenant(asAdmin, (tx) => updateService(tx, account, owner, service, { daily_limit }));
const refused = { code: 'slot_unavailable' };
/** One got it and every other was told the time is gone: a deadlock or a timeout is a failure here, not a lost race. */
const oneWins = (results: PromiseSettledResult<unknown>[]) => {
  const lost = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
  expect(lost).toEqual(Array.from({ length: results.length - 1 }, () => expect.objectContaining(refused)));
};
/** Ran out just after the customer's message, which is only read now: a late code. */
const lapse = (id: string, messageAt: Date) => db.query("UPDATE appointments SET hold_expires_at=$2::timestamptz + interval '1 ms' WHERE id=$1", [id, messageAt]);
const active = async (day: string) => Number((await db.query(`SELECT count(*) FROM appointments WHERE account_id=$1 AND service_id=$2 AND location_id=$3
  AND local_date=$4::date AND (status='confirmed' OR (status='held' AND hold_expires_at > now()))`, [account, service, ids.kolkata, day])).rows[0].count);
const daysOf = (slots: { localDate: string }[]) => new Set(slots.map((s) => s.localDate));
const runOut = (id: string) => db.query("UPDATE appointments SET hold_expires_at=now() - interval '1 second' WHERE id=$1", [id]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('daily booking limit on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    process.env.BOOKING_DAILY_LIMIT_ENABLED = 'true';
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Limit test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[owner, otherOwner]]);
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Limit A',$2),($3,'Limit B',$4)", [account, owner, other, otherOwner]);
    await db.query("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic'),($2,'basic')", [account, other]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [account, owner, other, otherOwner]);
    await db.query(`INSERT INTO contacts(id,account_id,user_id,name,phone)
      SELECT c, $2, $3, 'Contact ' || n, '1415777' || lpad(n::text, 4, '0') FROM unnest($1::uuid[]) WITH ORDINALITY AS t(c, n)`, [contacts, account, owner]);
    await db.query("INSERT INTO payment_providers(account_id,provider,mode,key_id,key_secret_enc) VALUES($1,'razorpay','test','rzp_test_LIMIT','enc')", [account]);
    await withTenant(asAdmin, async (tx) => {
      await tx.$executeRaw`INSERT INTO appointment_settings(min_notice_minutes,horizon_days,max_active_holds_per_page) VALUES(0,365,200)`;
      await tx.$executeRaw`INSERT INTO appointment_locations(id,name,timezone) VALUES(${ids.kolkata}::uuid,'Kolkata','Asia/Kolkata'),
        (${ids.second}::uuid,'Second','Asia/Kolkata'),(${ids.london}::uuid,'London','Europe/London')`;
      service = (await createService(tx, account, owner, { name: 'Call', mode: 'online', duration_minutes: 30, capacity: 1, daily_limit: 3 })).id;
      paidService = (await createService(tx, account, owner, { name: 'Paid call', mode: 'online', duration_minutes: 30, capacity: 1, daily_limit: 1,
        price_minor: PRICE, currency: 'INR', payment_required: true })).id;
      await tx.$executeRaw`INSERT INTO appointment_staff(id,display_name) VALUES(${ids.s1}::uuid,'One'),(${ids.s2}::uuid,'Two')`;
      const allDay = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [{ start: '00:00', end: '24:00' }]]));
      for (const staff of [ids.s1, ids.s2]) await setHours(tx, account, owner, { location_id: ids.kolkata, staff_id: staff, hours: allDay });
      for (const location of [ids.second, ids.london]) await setHours(tx, account, owner, { location_id: location, staff_id: null, hours: allDay });
      // Two practitioners in Kolkata: their own locks differ, so only the service and location lock can guard the day.
      for (const id of [service, paidService])
        await setOfferings(tx, account, owner, { service_id: id, location_id: ids.kolkata, pooled: false, staff_ids: [ids.s1, ids.s2] });
      for (const location of [ids.second, ids.london]) await setOfferings(tx, account, owner, { service_id: service, location_id: location, pooled: true });
      await tx.$executeRaw`INSERT INTO booking_pages(id,slug,title) VALUES(${ids.page}::uuid,${`limit-${account.slice(0, 8)}`},'Book')`;
      await tx.$executeRaw`INSERT INTO booking_page_services(page_id,service_id) VALUES(${ids.page}::uuid,${service}::uuid),(${ids.page}::uuid,${paidService}::uuid)`;
    });
  });

  beforeEach(async () => {
    process.env.BOOKING_DAILY_LIMIT_ENABLED = 'true';
    await limit(3);
  });

  afterAll(async () => {
    delete process.env.BOOKING_DAILY_LIMIT_ENABLED;
    if (db) {
      await db.query('DELETE FROM jobs WHERE tenant_id=$1', [account]);
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[account, other]]);
      await db.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[owner, otherOwner]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it.each([2, 10])('%i people at once, at different times and with different practitioners: one gets the last place', async (people) => {
    const day = newDay();
    await book(at(day, '06:00'));
    await book(at(day, '06:30'));
    const results = await Promise.allSettled(Array.from({ length: people }, (_, i) =>
      book(at(day, `${String(9 + i).padStart(2, '0')}:00`), { staffId: i % 2 ? ids.s1 : ids.s2 })));
    oneWins(results);
    expect(await active(day)).toBe(3);
    // The day is gone from the list customers, flows and AI replies use; the next day is there.
    const { slots, ...rest } = await worker((tx) => listSlots(tx, account, { serviceId: service, locationId: ids.kolkata, fromDay: day, days: 2 }));
    expect(daysOf(slots)).toEqual(new Set([addDays(day, 1)]));
    expect(rest).not.toHaveProperty('fullDays');
  });

  it.each([2, 10])('%i holds and flow bookings at once for the last place: one wins', async (people) => {
    const day = newDay();
    await limit(1);
    const results = await Promise.allSettled(Array.from({ length: people }, (_, i) => {
      const start = at(day, `${String(9 + i).padStart(2, '0')}:00`);
      // Holds and bookings with both practitioners each, so that no practitioner's own lock does the work.
      const who = { staffId: i % 4 < 2 === (i % 2 === 0) ? ids.s1 : ids.s2 };
      return i % 2 ? hold(start, who) : book(start, who);
    }));
    oneWins(results);
    expect(await active(day)).toBe(1);
  });

  // Each side with its own customer, practitioner and time, so only the service and location lock can decide; three rounds.
  it('two customers moving into the last place of a day at once: one gets it, the other keeps the old time', async () => {
    await limit(1);
    for (let round = 0; round < 3; round++) {
      const [one, two, target] = [newDay(), newDay(), newDay()];
      const mine = [await book(at(one, '09:00'), { staffId: ids.s1 }), await book(at(two, '09:00'), { staffId: ids.s2 })];
      const results = await Promise.allSettled(mine.map((a, i) => worker((tx) => rescheduleAppointment(tx, {
        accountId: account, appointmentId: a.id, startAt: at(target, i ? '15:00' : '10:00'), expectedVersion: 1, actor: 'customer' }))));
      oneWins(results);
      expect(await active(target)).toBe(1);
      const loser = mine[results.findIndex((r) => r.status === 'rejected')];
      expect(await worker((tx) => getAppointment(tx, account, loser.id))).toMatchObject({ status: 'confirmed', version: 1, start_at: loser.start_at });
    }
  });

  it('a late code against a new booking for the last place: one gets it', async () => {
    await limit(1);
    for (let round = 0; round < 3; round++) {
      const day = newDay();
      const sent = new Date();
      const late = await hold(at(day, '09:00'), { staffId: ids.s1 });
      await lapse(late.id, sent);
      oneWins(await Promise.allSettled([confirm(late.hold_code, sent), book(at(day, '14:00'), { staffId: ids.s2 })]));
      expect(await active(day)).toBe(1);
    }
  });

  it('a running hold keeps its place; one that ran out is counted again when it is confirmed late', async () => {
    const day = newDay();
    await limit(1);
    const running = await hold(at(day, '09:00'));
    await expect(book(at(day, '10:00'))).rejects.toMatchObject(refused);
    // The team went over the limit meanwhile: the hold is still honoured.
    await staffBook(at(day, '11:00'));
    expect((await confirm(running.hold_code)).status).toBe('confirmed');

    const next = newDay();
    const sent = new Date();
    const late = await hold(at(next, '09:00'));
    await runOut(late.id);
    await book(at(next, '10:00'));
    await lapse(late.id, sent);
    await expect(confirm(late.hold_code, sent)).rejects.toMatchObject(refused);
    const free = newDay();
    const alone = await hold(at(free, '09:00'));
    await lapse(alone.id, sent);
    expect((await confirm(alone.hold_code, sent)).status).toBe('confirmed');
  });

  it('someone who has paid is never refused because of the limit', async () => {
    const day = newDay();
    await limit(1);
    const paid = await hold(at(day, '09:00'));
    await db.query(`UPDATE appointments SET contact_id=$2, payment_status='pending', price_minor=50000, currency='INR', status='expired',
      hold_expires_at=now() - interval '1 minute' WHERE id=$1`, [paid.id, contact()]);
    await book(at(day, '10:00'));
    expect(await worker((tx) => confirmPaidHold(tx, { accountId: account, appointmentId: paid.id, paymentId: randomUUID(), amountMinor: 50000, currency: 'INR' })))
      .toEqual({ kind: 'confirmed' });
    expect(await active(day)).toBe(2);
  });

  it('a payment that settles on a day that is full by now confirms its booking, once and without an exception', async () => {
    const day = newDay();
    const mine = await hold(at(day, '09:00'), { serviceId: paidService });
    expect((await confirm(mine.hold_code)).status).toBe('payment_pending');
    const linkId = (await db.query(`INSERT INTO payment_links(account_id,provider,reference_id,amount_minor,currency,contact_id,appointment_id,status,provider_key_id)
      SELECT account_id,'razorpay',$2,$3,'INR',contact_id,id,'created','rzp_test_LIMIT' FROM appointments WHERE id=$1 RETURNING id`,
    [mine.id, `ap_${randomUUID().replace(/-/g, '')}`, PRICE])).rows[0].id as string;
    // The hold ran out and someone else took the only place of the day.
    await runOut(mine.id);
    await staffBook(at(day, '12:00'), { serviceId: paidService });
    const verified: VerifiedPayment = { accountId: account, paymentLinkId: linkId, providerPaymentId: `pay_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      providerKeyId: 'rzp_test_LIMIT', providerAccountId: null, amountMinor: PRICE, currency: 'INR', status: 'captured', method: 'upi', capturedAt: new Date() };
    expect(await worker((tx) => settlePaymentTx(tx, verified))).toMatchObject({ kind: 'settled' });
    expect(await worker((tx) => settlePaymentTx(tx, verified))).toMatchObject({ kind: 'duplicate' });
    expect((await db.query('SELECT status, payment_status FROM appointments WHERE id=$1', [mine.id])).rows).toEqual([{ status: 'confirmed', payment_status: 'paid' }]);
    expect((await db.query('SELECT kind FROM payment_exceptions WHERE account_id=$1', [account])).rows).toEqual([]);
  });

  it('a late code for a paid service on a full day is refused and asks for no payment', async () => {
    const late = async (full: boolean) => {
      const day = newDay();
      const sent = new Date();
      const held = await hold(at(day, '09:00'), { serviceId: paidService });
      await lapse(held.id, sent);
      if (full) await staffBook(at(day, '12:00'), { serviceId: paidService });
      const outcome = await confirm(held.hold_code, sent).then((r) => r.status, (e: { code?: string }) => e.code);
      const [row] = (await db.query(`SELECT contact_id IS NOT NULL AS bound,
          (SELECT count(*)::int FROM jobs WHERE tenant_id=$1 AND type='appointments.payment_link' AND payload->>'appointmentId'=a.id::text) AS asked,
          (SELECT count(*)::int FROM payment_links WHERE appointment_id=a.id) AS links
        FROM appointments a WHERE id=$2`, [account, held.id])).rows;
      return { outcome, ...row };
    };
    expect(await late(true)).toEqual({ outcome: 'slot_unavailable', bound: false, asked: 0, links: 0 });
    // With room the same late code is accepted and the payment link is queued.
    expect(await late(false)).toEqual({ outcome: 'payment_pending', bound: true, asked: 1, links: 0 });
  });

  it('a customer moves freely within a full day, and to another day only while it has room', async () => {
    const [day, full, open] = [newDay(), newDay(), newDay()];
    await limit(1);
    const mine = await book(at(day, '09:00'));
    await book(at(full, '09:00'));
    // Over the limit on the own day too (lowered or booked by the team): its own day stays open.
    await staffBook(at(day, '12:00'));
    const move = (startAt: Date, version: number, actor: 'customer' | 'staff' = 'customer') => worker((tx) => rescheduleAppointment(tx, {
      accountId: account, appointmentId: mine.id, startAt, expectedVersion: version, actor }));
    const seen = await worker((tx) => listSlots(tx, account, { serviceId: service, locationId: ids.kolkata, fromDay: day, days: 1, excludeAppointmentId: mine.id }));
    expect(seen.slots.length).toBeGreaterThan(0);
    const moved = await move(at(day, '10:00'), 1);
    await expect(move(at(full, '11:00'), moved.version)).rejects.toMatchObject(refused);
    const away = await move(at(open, '11:00'), moved.version);
    // The team may move it into a full day.
    expect((await move(at(full, '11:00'), away.version, 'staff')).start_at).toEqual(at(full, '11:00'));
  });

  it('the team may go over the limit, sees how full the day is, and its bookings count', async () => {
    const day = newDay();
    await limit(2);
    await staffBook(at(day, '09:00'));
    await staffBook(at(day, '10:00'));
    await expect(book(at(day, '11:00'))).rejects.toMatchObject(refused);
    await staffBook(at(day, '12:00'));
    const list = await withTenant(asAdmin, (tx) => listSlots(tx, account, { serviceId: service, locationId: ids.kolkata, fromDay: day, days: 2, keepFullDays: true }));
    expect(list.fullDays).toEqual([{ date: day, booked: 3, limit: 2 }]);
    expect(daysOf(list.slots)).toEqual(new Set([day, addDays(day, 1)]));
  });

  it('a cancelled booking frees its place; a finished or missed one does not; copies from Calendly never count', async () => {
    const day = newDay();
    await limit(1);
    const first = await book(at(day, '09:00'));
    await worker((tx) => cancelAppointment(tx, { accountId: account, appointmentId: first.id, reason: 'staff', expectedVersion: 1, actor: 'staff' }));
    const second = await book(at(day, '10:00'));
    await db.query("UPDATE appointments SET source='calendly' WHERE id=$1", [second.id]);
    const third = await book(at(day, '11:00'));
    await withTenant(asAdmin, (tx) => markOutcome(tx, { accountId: account, appointmentId: third.id, outcome: 'completed', expectedVersion: 1,
      now: at(day, '12:00') }));
    await expect(book(at(day, '13:00'))).rejects.toMatchObject(refused);
  });

  it('counts per location and per local day', async () => {
    const day = newDay();
    await limit(1);
    // 00:30 in Kolkata is still the day before in UTC.
    await book(at(day, '00:30'));
    await expect(book(at(day, '23:00'))).rejects.toMatchObject(refused);
    await book(at(addDays(day, -1), '23:30'));
    await book(at(day, '09:00'), { locationId: ids.second });
  });

  it('days of 23 and 25 hours are one day each', async () => {
    const zone = 'Europe/London';
    const today = localDay(new Date(), zone);
    const hours = (day: string) => (localMidnight(addDays(day, 1), zone).getTime() - localMidnight(day, zone).getTime()) / 3_600_000;
    const changes = Array.from({ length: 360 }, (_, i) => addDays(today, i + 3)).filter((d) => hours(d) !== 24).slice(0, 2);
    expect(changes.map(hours).sort()).toEqual([23, 25]);
    await limit(2);
    for (const day of changes) {
      await book(at(day, '00:00', zone), { locationId: ids.london });
      await book(at(day, '23:30', zone), { locationId: ids.london });
      await expect(book(at(day, '12:00', zone), { locationId: ids.london })).rejects.toMatchObject(refused);
      await book(at(addDays(day, 1), '00:00', zone), { locationId: ids.london });
      const { slots } = await worker((tx) => listSlots(tx, account, { serviceId: service, locationId: ids.london, fromDay: addDays(day, -1), days: 3 }));
      expect(daysOf(slots)).toEqual(new Set([addDays(day, -1), addDays(day, 1)]));
    }
  });

  it('a limit lowered while a booking waits for the lock is applied to it; nothing already booked is cancelled', async () => {
    const day = newDay();
    const first = await book(at(day, '09:00'));
    let release = () => {};
    const free = new Promise<void>((resolve) => { release = resolve; });
    let locked = () => {};
    const taken = new Promise<void>((resolve) => { locked = resolve; });
    const holder = worker(async (tx) => {
      await takeLocks(tx, [lockKeys.config(account, service, ids.kolkata)]);
      locked();
      await free;
    });
    await taken;
    const waiting = book(at(day, '10:00'));
    const outcome = expect(waiting).rejects.toMatchObject(refused);
    await limit(1);
    release();
    await holder;
    await outcome;
    expect(await worker((tx) => getAppointment(tx, account, first.id))).toMatchObject({ status: 'confirmed' });
  });

  it('switched off, nothing is limited, and saving a service keeps its limit', async () => {
    const day = newDay();
    await limit(1);
    await book(at(day, '09:00'));
    delete process.env.BOOKING_DAILY_LIMIT_ENABLED;
    await book(at(day, '10:00'));
    const list = await withTenant(asAdmin, (tx) => listSlots(tx, account, { serviceId: service, locationId: ids.kolkata, fromDay: day, days: 1, keepFullDays: true }));
    expect(Object.keys(list)).toEqual(['timezone', 'slots']);
    expect(list.slots.length).toBeGreaterThan(0);
    await withTenant(asAdmin, (tx) => updateService(tx, account, owner, service, { name: 'Call', daily_limit: 99 }));
    expect((await db.query('SELECT daily_limit FROM appointment_services WHERE id=$1', [service])).rows[0].daily_limit).toBe(1);
  });

  it('only admins of the workspace set it, within 1 and 500', async () => {
    for (const bad of [0, 501, 1.5, '5']) await expect(withTenant(asAdmin, (tx) => updateService(tx, account, owner, service, { daily_limit: bad })))
      .rejects.toMatchObject({ code: 'invalid', field: 'daily_limit' });
    await expect(db.query('UPDATE appointment_services SET daily_limit=501 WHERE id=$1', [service])).rejects.toMatchObject({ code: '23514' });
    await expect(withTenant(asOther, (tx) => updateService(tx, other, otherOwner, service, { daily_limit: 500 }))).rejects.toMatchObject({ code: 'not_found' });
    // Direct SQL, naming the row: another workspace or an agent changes and reads nothing.
    for (const ctx of [asOther, { ...asAdmin, role: 'agent' as const }]) {
      expect(await withTenant(ctx, (tx) => tx.$executeRaw`UPDATE appointment_services SET daily_limit=500 WHERE id=${service}::uuid`)
        .catch(() => 0)).toBe(0);
    }
    expect(await withTenant(asOther, (tx) => tx.$queryRaw`SELECT daily_limit FROM appointment_services WHERE id=${service}::uuid`)).toEqual([]);
    expect((await db.query('SELECT daily_limit FROM appointment_services WHERE id=$1', [service])).rows[0].daily_limit).toBe(3);
  });
});
