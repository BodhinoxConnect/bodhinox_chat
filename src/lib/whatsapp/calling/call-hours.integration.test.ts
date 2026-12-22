// left-a calling hours on PostgreSQL, through the real `calls` webhook (Meta faked): the switch off changes nothing; a
// closed number stores one missed call without SDP, alerts once and asks Meta once to decline it; replays change nothing.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '../meta-api';
import { processWebhook } from '../process-webhook';
import { loadCallHours } from './call-hours';
import { HOURS_REJECT_JOB, runHoursReject } from './hours-reject';
import { MISSED_CALL_MESSAGE_JOB } from './missed-call-message';

// The real module; test (7) makes one read fail.
vi.mock('./call-hours', async (original) => {
  const actual = await original<typeof import('./call-hours')>();
  return { ...actual, loadCallHours: vi.fn(actual.loadCallHours) };
});

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-9);
const phone = `41${seed}`, customer = `9194${seed.slice(-8)}`;
const SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n';
const T = Math.floor(Date.now() / 1000);
let owner: pg.Client, cfg: string;
const all = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const allDay = [{ start: '00:00', end: '24:00' }];
/** Open only on the day three days from now: closed now in any time zone. */
const closedNow = { [DAYS[(new Date(T * 1000).getUTCDay() + 3) % 7]]: allDay };
const openNow = Object.fromEntries(DAYS.map((day) => [day, allDay]));

type Body = Parameters<typeof processWebhook>[0];
const delivery = (value: Record<string, unknown>): Body => ({
  entry: [{ id: 'WABA', changes: [{ field: 'calls', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phone }, ...value } }] }],
}) as unknown as Body;
const contacts = [{ profile: { name: 'Caller' }, wa_id: customer }];
const connect = (id: string) => delivery({
  contacts, calls: [{ id, from: customer, to: '1555', event: 'connect', timestamp: String(T), direction: 'USER_INITIATED', session: { sdp_type: 'offer', sdp: SDP } }],
});
const terminate = (id: string) => delivery({
  contacts, calls: [{ id, from: customer, to: '1555', event: 'terminate', timestamp: String(T + 5), direction: 'USER_INITIATED', status: 'Failed' }],
});
const rejected = (id: string) => delivery({ statuses: [{ id, status: 'REJECTED', type: 'call', timestamp: String(T + 3), recipient_id: customer }] });
const callRow = (metaId: string) => one('SELECT * FROM whatsapp_calls WHERE account_id=$1 AND meta_call_id=$2', [A, metaId]);
const jobs = (callId: string) => all("SELECT type, payload FROM jobs WHERE tenant_id=$1 AND payload->>'callId'=$2 AND type=ANY($3) ORDER BY type",
  [A, callId, [HOURS_REJECT_JOB, MISSED_CALL_MESSAGE_JOB]]);
const alerts = async (callId: string) => (await all('SELECT type FROM notifications WHERE account_id=$1 AND dedupe_key LIKE $2 ORDER BY type', [A, `call:${callId}:%`])).map((r) => r.type);
const intent = (callId: string) => one('SELECT status FROM outbound_intents WHERE account_id=$1 AND idempotency_key=$2', [A, `${A}:call-hours-reject:${callId}`]);
const setHours = (mode: string, week: unknown = null) => owner.query(
  'UPDATE whatsapp_call_settings SET call_hours_mode=$2, call_hours=$3::jsonb WHERE account_id=$1', [A, mode, week ? JSON.stringify(week) : null]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('calling hours on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Call hours test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Hours A',$2),($3,'Hours B',$4)", [A, ownerA, B, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, ownerA, B, ownerB]);
    cfg = (await one(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at)
      VALUES($1,$2,$3,$4,$5,$6,'connected',now()) RETURNING id`, [A, ownerA, phone, `9${phone}`, encrypt('test-only-token'), encrypt('test-only-verify')])).id;
    await owner.query(`INSERT INTO whatsapp_call_settings(account_id,whatsapp_config_id,calling_enabled,sync_state,missed_call_message_enabled,missed_call_message)
      VALUES($1,$2,true,'applied',true,'Sorry we missed you')`, [A, cfg]);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(async () => {
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CALL_HOURS_ENABLED', 'true');
    await setHours('custom', closedNow);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('(1) with the switch off a closed week changes nothing: the call rings and no new job is queued', async () => {
    vi.stubEnv('WHATSAPP_CALL_HOURS_ENABLED', '');
    await processWebhook(connect('wacid.h1'));
    const row = await callRow('wacid.h1');
    expect(row).toMatchObject({ status: 'ringing', sdp_offer: SDP, outside_hours: false });
    expect(await alerts(row.id)).toEqual(['incoming_call']);
    await processWebhook(terminate('wacid.h1'));
    expect(await callRow('wacid.h1')).toMatchObject({ status: 'missed', outside_hours: false });
    expect(await jobs(row.id)).toEqual([]);
  });

  it('(2, 3) outside hours: one missed call without SDP, one alert, one job each; replays and later events change nothing', async () => {
    await processWebhook(connect('wacid.h2'));
    const row = await callRow('wacid.h2');
    expect(row).toMatchObject({ status: 'missed', outside_hours: true, sdp_offer: null, sdp_answer: null, ended_by: 'webhook', answered_by: null });
    expect(row.ended_at).toEqual(row.started_at);
    const queued = [{ type: HOURS_REJECT_JOB, payload: { callId: row.id } }, { type: MISSED_CALL_MESSAGE_JOB, payload: { callId: row.id } }];
    expect(await alerts(row.id)).toEqual(['missed_call']);
    expect(await jobs(row.id)).toEqual(queued);
    for (const body of [connect('wacid.h2'), rejected('wacid.h2'), terminate('wacid.h2'), connect('wacid.h2')]) await processWebhook(body);
    expect(await callRow('wacid.h2')).toEqual(row);
    expect(await all('SELECT id FROM whatsapp_calls WHERE account_id=$1 AND meta_call_id=$2', [A, 'wacid.h2'])).toHaveLength(1);
    expect(await alerts(row.id)).toEqual(['missed_call']);
    expect(await jobs(row.id)).toEqual(queued);
    expect(await all("SELECT type FROM domain_events WHERE account_id=$1 AND subject_id=$2", [A, row.id])).toEqual([{ type: 'call.missed' }]);
  });

  it('(4) inside hours the call rings as before', async () => {
    await setHours('custom', openNow);
    await processWebhook(connect('wacid.h4'));
    const row = await callRow('wacid.h4');
    expect(row).toMatchObject({ status: 'ringing', sdp_offer: SDP, outside_hours: false });
    expect(await alerts(row.id)).toEqual(['incoming_call']);
    expect(await jobs(row.id)).toEqual([]);
  });

  it('(5) workspace mode follows the workspace hours and time zone; no schedule is open', async () => {
    await setHours('workspace');
    await processWebhook(connect('wacid.h5a'));
    expect(await callRow('wacid.h5a')).toMatchObject({ status: 'ringing' });
    // Open for the current UTC hour only: closed in a zone 12 hours ahead.
    const at = new Date(T * 1000), hour = at.getUTCHours(), two = (n: number) => String(n).padStart(2, '0');
    const thisHour = { [DAYS[at.getUTCDay()]]: [{ start: `${two(hour)}:00`, end: `${two(hour + 1)}:00` }] };
    const inbox = (zone: string) => owner.query(`INSERT INTO workspace_inbox_settings(account_id,timezone,working_hours) VALUES($1,$2,$3::jsonb)
      ON CONFLICT (account_id) DO UPDATE SET timezone=EXCLUDED.timezone, working_hours=EXCLUDED.working_hours`, [A, zone, JSON.stringify(thisHour)]);
    await inbox('UTC');
    await processWebhook(connect('wacid.h5b'));
    expect(await callRow('wacid.h5b')).toMatchObject({ status: 'ringing', outside_hours: false });
    await inbox('Etc/GMT-12');
    await processWebhook(connect('wacid.h5c'));
    expect(await callRow('wacid.h5c')).toMatchObject({ status: 'missed', outside_hours: true });
  });

  it('(6) asks Meta once to decline; an unclear answer is final; a call that stopped ringing is left alone', async () => {
    const callAction = vi.fn(async () => {});
    await processWebhook(connect('wacid.h6'));
    const { id } = await callRow('wacid.h6');
    expect(await runHoursReject(B, id, { callAction })).toBe('skipped');
    expect(callAction).not.toHaveBeenCalled();
    expect(await runHoursReject(A, id, { callAction })).toBe('rejected');
    await runHoursReject(A, id, { callAction });
    expect(callAction).toHaveBeenCalledExactlyOnceWith({ phoneNumberId: phone, accessToken: 'test-only-token', callId: 'wacid.h6', action: 'reject' });
    expect((await intent(id)).status).toBe('accepted');

    await processWebhook(connect('wacid.h6b'));
    const unclear = (await callRow('wacid.h6b')).id;
    const failing = vi.fn(async () => { throw new MetaApiError('server', { code: 1, httpStatus: 500 }); });
    expect(await runHoursReject(A, unclear, { callAction: failing })).toBe('uncertain');
    expect(await runHoursReject(A, unclear, { callAction: failing })).toBe('uncertain');
    expect(failing).toHaveBeenCalledTimes(1);
    expect((await intent(unclear)).status).toBe('unknown');

    await processWebhook(connect('wacid.h6c'));
    const old = (await callRow('wacid.h6c')).id;
    await owner.query("UPDATE whatsapp_calls SET started_at=now() - interval '91 seconds' WHERE id=$1", [old]);
    callAction.mockClear();
    expect(await runHoursReject(A, old, { callAction })).toBe('skipped');
    vi.stubEnv('WHATSAPP_CALL_HOURS_ENABLED', '');
    expect(await runHoursReject(A, unclear, { callAction })).toBe('skipped');
    expect(callAction).not.toHaveBeenCalled();
    expect(await intent(old)).toBeUndefined();
  });

  it('(7) hours that cannot be read count as open: the call rings, and the log holds the number id and error name only', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      vi.mocked(loadCallHours).mockRejectedValueOnce(new TypeError('private detail'));
      await processWebhook(connect('wacid.h7'));
      expect(log.mock.calls).toEqual([['[calls] calling hours not read', { number: cfg, error: 'TypeError' }]]);
    } finally {
      log.mockRestore();
    }
    const row = await callRow('wacid.h7');
    expect(row).toMatchObject({ status: 'ringing', sdp_offer: SDP, outside_hours: false });
    expect(await alerts(row.id)).toEqual(['incoming_call']);
    expect(await jobs(row.id)).toEqual([]);
  });
});
