import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashToken } from '@/lib/auth/csrf';
import { confirmHold } from '@/lib/appointments/booking';
import { customerZone } from '@/lib/appointments/customer-zone';
import { addDays, localDay } from '@/lib/appointments/time';
import { deriveManageToken } from '@/lib/appointments/tokens';
import { BOOKING_DURABLE_LIMITS } from '@/lib/appointments/types';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { GET as GET_PAGE, POST as POST_HOLD } from './[slug]/route';
import { GET as GET_SLOTS } from './[slug]/slots/route';
import { GET as GET_MANAGE } from './manage/[token]/route';
import { GET as GET_MANAGE_SLOTS } from './manage/[token]/slots/route';

// Backlog 330 b on PostgreSQL: the visitor's zone is checked, kept only for online services, shown again on their booking
// page, and gone with the contact. With the switch off nothing of it is read, stored or answered.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
const authUrl = process.env.TEST_AUTH_DATABASE_URL || configured?.AUTH_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
if (authUrl) process.env.AUTH_DATABASE_URL = authUrl;
process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);
const ORIGIN = 'http://localhost:3000';
process.env.APP_URL = ORIGIN;

const account = randomUUID(), other = randomUUID();
const owner = randomUUID(), otherOwner = randomUUID();
const contact = randomUUID();
const asAdmin: TenantContext = { accountId: account, userId: owner, role: 'admin' };
const asOther: TenantContext = { accountId: other, userId: otherOwner, role: 'owner' };
const ids = { location: randomUUID(), online: randomUUID(), visit: randomUUID(), page: randomUUID() };
const slug = `zone-${account.slice(0, 8)}`;
const usedIps: string[] = [];
/** A new visitor each time: the hold limits are per address. */
const ip = () => {
  const next = `198.18.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}`;
  usedIps.push(next);
  return next;
};
const day = addDays(localDay(new Date(), 'Asia/Kolkata'), 5);
let minutes = 0;
let db: pg.Client;

const params = { params: Promise.resolve({ slug }) };
const worker = <T>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId: account, role: 'owner' }, work, getWorkerPrisma());
const book = async (timeZone: unknown, serviceId = ids.online) => {
  const requestId = randomUUID();
  const startAt = new Date(Date.parse(`${day}T03:00:00Z`) + (minutes += 30) * 60_000).toISOString();
  const response = await POST_HOLD(new Request(`${ORIGIN}/api/public/booking/${slug}`, { method: 'POST',
    body: JSON.stringify({ serviceId, locationId: ids.location, startAt, requestId, timeZone }),
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-for': ip() } }), params);
  const [row] = (await db.query('SELECT id, hold_code, start_at, timezone, customer_timezone FROM appointments WHERE account_id=$1 AND source_ref=$2',
    [account, `public:${ids.page}:${requestId}`])).rows;
  return { status: response.status, body: await response.json(), row, startAt };
};
const slots = (days: number) => GET_SLOTS(new Request(
  `${ORIGIN}/api/public/booking/${slug}/slots?service=${ids.online}&location=${ids.location}&from=${day}&days=${days}`,
  { headers: { 'x-forwarded-for': ip() } }), params);
const page = async () => (await GET_PAGE(new Request(`${ORIGIN}/api/public/booking/${slug}`, { headers: { 'x-forwarded-for': ip() } }), params)).json();
const tokenOf = (row: { id: string }) => ({ params: Promise.resolve({ token: deriveManageToken(row.id, 1) }) });
const managed = async (row: { id: string }) => (await GET_MANAGE(new Request(`${ORIGIN}/x`, { headers: { 'x-forwarded-for': ip() } }), tokenOf(row))).json();
const manageSlots = (row: { id: string }, days: number) => GET_MANAGE_SLOTS(new Request(`${ORIGIN}/x?from=${day}&days=${days}`,
  { headers: { 'x-forwarded-for': ip() } }), tokenOf(row));
const confirmed = async (row: { id: string; hold_code: string }) => {
  await worker((tx) => confirmHold(tx, { accountId: account, code: row.hold_code, contactId: contact, messageAt: new Date(), whatsappConfigId: null }));
  return managed(row);
};
const zoneOf = (row: { id: string }) => worker((tx) => customerZone(tx, account, { id: row.id, timezone: 'Asia/Kolkata' }));

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl)("the visitor's own zone on PostgreSQL", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Zone test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[owner, otherOwner]]);
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Zone A',$2),($3,'Zone B',$4)", [account, owner, other, otherOwner]);
    await db.query("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic'),($2,'basic')", [account, other]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [account, owner, other, otherOwner]);
    await db.query("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Zone Customer','14155550177')", [contact, account, owner]);
    await db.query('INSERT INTO appointment_settings(account_id,min_notice_minutes,horizon_days,max_active_holds_per_page) VALUES($1,0,365,200)', [account]);
    await db.query("INSERT INTO appointment_locations(id,account_id,name,timezone) VALUES($1,$2,'Main','Asia/Kolkata')", [ids.location, account]);
    await db.query(`INSERT INTO appointment_services(id,account_id,name,mode,duration_minutes)
      VALUES($1,$2,'Call','online',30),($3,$2,'Visit','offline',30)`, [ids.online, account, ids.visit]);
    await db.query('INSERT INTO appointment_offerings(account_id,service_id,location_id) VALUES($1,$2,$3),($1,$4,$3)', [account, ids.online, ids.location, ids.visit]);
    await db.query('INSERT INTO appointment_hours(account_id,location_id,hours) VALUES($1,$2,$3)', [account, ids.location,
      JSON.stringify(Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [{ start: '00:00', end: '24:00' }]])))]);
    await db.query("INSERT INTO booking_pages(id,account_id,slug,title) VALUES($1,$2,$3,'Book')", [ids.page, account, slug]);
    await db.query('INSERT INTO booking_page_services(account_id,page_id,service_id) VALUES($1,$2,$3),($1,$2,$4)', [account, ids.page, ids.online, ids.visit]);
  });

  beforeEach(() => { process.env.BOOKING_VISITOR_TIMEZONE_ENABLED = 'true'; });

  afterAll(async () => {
    delete process.env.BOOKING_VISITOR_TIMEZONE_ENABLED;
    if (db) {
      await db.query('DELETE FROM jobs WHERE tenant_id=$1', [account]);
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[account, other]]);
      await db.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[owner, otherOwner]]);
      await db.query('DELETE FROM auth_rate_limits WHERE key=ANY($1::text[])', [usedIps.map((x) => hashToken(`${BOOKING_DURABLE_LIMITS.createPerIp.action}:${x}`))]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('keeps the zone under its current name, and still books the one moment that was asked for', async () => {
    const { status, body, row, startAt } = await book('America/New_York');
    expect(status).toBe(201);
    expect(row).toMatchObject({ timezone: 'Asia/Kolkata', customer_timezone: 'America/New_York', start_at: new Date(startAt) });
    expect(body).toMatchObject({ startAt, timezone: 'Asia/Kolkata' });
    expect((await book('Europe/Kiev')).row.customer_timezone).toBe('Europe/Kyiv');
    // The location's own zone, under its old name too, is nothing to remember; neither is no zone.
    expect((await book('Asia/Calcutta')).row.customer_timezone).toBeNull();
    expect(await book(undefined)).toMatchObject({ status: 201, row: { customer_timezone: null } });
  });

  it('refuses an unknown zone and books nothing', async () => {
    for (const bad of ['Mars/Base', '+05:30', '', 7, 'x'.repeat(65)]) expect(await book(bad)).toMatchObject({ status: 400, body: { code: 'invalid' }, row: undefined });
  });

  it('a visit to a place stays in the time of that place', async () => {
    const { row } = await book('America/New_York', ids.visit);
    expect(row.customer_timezone).toBeNull();
    expect(await confirmed(row)).not.toHaveProperty('customerTimezone');
    expect(await zoneOf(row)).toBe('Asia/Kolkata');
  });

  it('the booking page of the customer and their messages use it, only while it is on and the service is online', async () => {
    const { row } = await book('America/New_York');
    expect(await confirmed(row)).toMatchObject({ timezone: 'Asia/Kolkata', customerTimezone: 'America/New_York' });
    expect(await zoneOf(row)).toBe('America/New_York');
    await db.query("UPDATE appointment_services SET mode='offline' WHERE id=$1", [ids.online]);
    expect(await zoneOf(row)).toBe('Asia/Kolkata');
    await db.query("UPDATE appointment_services SET mode='online' WHERE id=$1", [ids.online]);
    delete process.env.BOOKING_VISITOR_TIMEZONE_ENABLED;
    expect(await zoneOf(row)).toBe('Asia/Kolkata');
  });

  it('lists 9 days while it is on; off, the answers and limits are as before and the field is ignored', async () => {
    expect(await page()).toMatchObject({ visitorTimezone: true });
    expect((await slots(9)).status).toBe(200);
    expect((await slots(10)).status).toBe(400);
    delete process.env.BOOKING_VISITOR_TIMEZONE_ENABLED;
    expect(await page()).not.toHaveProperty('visitorTimezone');
    expect((await slots(7)).status).toBe(200);
    expect((await slots(8)).status).toBe(400);
    expect(await book('Mars/Base')).toMatchObject({ status: 201, row: { customer_timezone: null } });
    expect(await book('America/New_York')).toMatchObject({ status: 201, row: { customer_timezone: null } });
  });

  it('moving a booking lists up to 9 days while it is on, and 7 while it is off', async () => {
    const { row } = await book('America/New_York');
    await confirmed(row);
    for (const days of [8, 9]) {
      const response = await manageSlots(row, days);
      expect(response.status).toBe(200);
      expect(new Set((await response.json()).slots.map((s: { localDate: string }) => s.localDate)).size).toBe(days);
    }
    expect((await manageSlots(row, 10)).status).toBe(400);
    delete process.env.BOOKING_VISITOR_TIMEZONE_ENABLED;
    expect((await manageSlots(row, 7)).status).toBe(200);
    for (const days of [8, 9]) expect((await manageSlots(row, days)).status).toBe(400);
  });

  it('after the location changed zone the booking page names both: the zone of the booking and the one its free times are listed by', async () => {
    const { row } = await book('America/New_York');
    expect(await confirmed(row)).toMatchObject({ timezone: 'Asia/Kolkata', locationTimezone: 'Asia/Kolkata' });
    await db.query("UPDATE appointment_locations SET timezone='Pacific/Honolulu' WHERE id=$1", [ids.location]);
    try {
      expect(await managed(row)).toMatchObject({ timezone: 'Asia/Kolkata', locationTimezone: 'Pacific/Honolulu', customerTimezone: 'America/New_York' });
      expect((await (await manageSlots(row, 1)).json()).timezone).toBe('Pacific/Honolulu');
    } finally {
      await db.query("UPDATE appointment_locations SET timezone='Asia/Kolkata' WHERE id=$1", [ids.location]);
    }
  });

  it('no other workspace reads it, and no member can change it', async () => {
    const { row } = await book('America/New_York');
    expect(await withTenant(asOther, (tx) => tx.$queryRaw`SELECT customer_timezone FROM appointments WHERE id=${row.id}::uuid`)).toEqual([]);
    expect(await withTenant({ accountId: other, role: 'owner' }, (tx) => customerZone(tx, account, { id: row.id, timezone: 'UTC' }), getWorkerPrisma())).toBe('UTC');
    await expect(withTenant(asAdmin, (tx) => tx.$executeRaw`UPDATE appointments SET customer_timezone='UTC' WHERE id=${row.id}::uuid`)).rejects.toBeTruthy();
    await expect(db.query('UPDATE appointments SET customer_timezone=$2 WHERE id=$1', [row.id, 'x'.repeat(65)])).rejects.toMatchObject({ code: '23514' });
  });

  it('erasing the contact keeps the booking and empties the zone', async () => {
    const { row } = await book('America/New_York');
    await confirmed(row);
    await runContactErasure(account, { contactId: contact, requestedBy: owner }, randomUUID());
    expect((await db.query('SELECT status, contact_id, customer_timezone FROM appointments WHERE id=$1', [row.id])).rows)
      .toEqual([{ status: 'confirmed', contact_id: null, customer_timezone: null }]);
    expect(Number((await db.query(`SELECT count(*) FROM appointments WHERE account_id=$1 AND confirmed_at IS NOT NULL AND customer_timezone IS NOT NULL`,
      [account])).rows[0].count)).toBe(0);
  });
});
