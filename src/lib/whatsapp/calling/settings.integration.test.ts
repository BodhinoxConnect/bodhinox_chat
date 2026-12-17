// v2.0-a calling switch on PostgreSQL (Meta faked): the claim commits before Meta is asked; success, refusal and an
// unclear result are recorded without a second Meta call; a second change inside the window is refused; Check
// reconciles from Meta; audit rows carry the enabled flag only; RLS keeps agents out.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '../meta-api';
import { CallingError, recheckCalling, setCalling, type CallingMetaClient } from './settings';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID();
const seed = String(Date.now()).slice(-9);
const asAdmin = { accountId: A, userId: adminA, role: 'admin' as const };
let owner: pg.Client;
let cfg: string;
const all = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const one = async (sql: string, params: unknown[] = []) => (await all(sql, params))[0];
const settings = () => one('SELECT * FROM whatsapp_call_settings WHERE account_id=$1 AND whatsapp_config_id=$2', [A, cfg]);
const seen: string[] = [];
const client = {
  updateCallSettings: vi.fn<CallingMetaClient['updateCallSettings']>(async () => { seen.push((await settings())?.sync_state); }),
  getCallSettings: vi.fn<CallingMetaClient['getCallSettings']>(async () => ({ status: 'DISABLED', sipEnabled: false, restrictions: [] })),
  getPhoneNumberCoexistence: vi.fn<CallingMetaClient['getPhoneNumberCoexistence']>(async () => ({ isOnBizApp: false, platformType: 'CLOUD_API' })),
};
const reset = () => owner.query("UPDATE whatsapp_call_settings SET sync_state='applied', sync_started_at=NULL WHERE account_id=$1", [A]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WhatsApp calling switch on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Calling settings test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, adminA, agentA]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Calling settings A',$2)", [A, ownerA]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent')", [A, ownerA, adminA, agentA]);
    cfg = (await one(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,verify_token,status,connected_at)
      VALUES($1,$2,$3,$4,$5,$6,'connected',now()) RETURNING id`, [A, ownerA, `51${seed}`, `52${seed}`, encrypt('test-only-token'), encrypt('test-only-verify')])).id;
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id=$1', [A]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, adminA, agentA]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(() => { vi.clearAllMocks(); seen.length = 0; });

  it('commits the claim before Meta is asked, then records success', async () => {
    const state = await setCalling(asAdmin, cfg, true, client);
    expect(seen).toEqual(['dispatching']);
    expect(client.updateCallSettings).toHaveBeenCalledExactlyOnceWith({ phoneNumberId: `51${seed}`, accessToken: 'test-only-token', status: 'ENABLED' });
    expect(state).toMatchObject({ enabled: true, state: 'applied', meta_status: 'ENABLED', eligible: true });
    expect(await settings()).toMatchObject({ calling_enabled: true, desired_enabled: true, sync_state: 'applied', updated_by: adminA });
    const audits = await all("SELECT action, metadata FROM audit_logs WHERE account_id=$1 AND action LIKE 'whatsapp.calling.%' ORDER BY created_at", [A]);
    expect(audits).toEqual([
      { action: 'whatsapp.calling.requested', metadata: { enabled: true } },
      { action: 'whatsapp.calling.updated', metadata: { enabled: true } },
    ]);
  });

  it('records a refusal with its code and does not change the confirmed state', async () => {
    client.updateCallSettings.mockRejectedValueOnce(new MetaApiError('limit', { code: 138015, httpStatus: 400 }));
    const error = await setCalling(asAdmin, cfg, false, client).catch((e) => e);
    expect(error).toBeInstanceOf(CallingError);
    expect(error).toMatchObject({ status: 400, code: 'calling_refused' });
    expect(await settings()).toMatchObject({ calling_enabled: true, sync_state: 'failed', last_error_code: 138015 });
  });

  it('leaves an unclear result uncertain and never calls Meta twice', async () => {
    client.updateCallSettings.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
    const error = await setCalling(asAdmin, cfg, false, client).catch((e) => e);
    expect(error).toMatchObject({ status: 502, code: 'calling_uncertain' });
    expect(client.updateCallSettings).toHaveBeenCalledTimes(1);
    expect(await settings()).toMatchObject({ calling_enabled: true, sync_state: 'uncertain' });
  });

  it('refuses a second change while one is in flight', async () => {
    await owner.query("UPDATE whatsapp_call_settings SET sync_state='dispatching', sync_started_at=now() WHERE account_id=$1", [A]);
    expect(await setCalling(asAdmin, cfg, false, client).catch((e) => e)).toMatchObject({ status: 409, code: 'calling_change_in_progress' });
    expect(client.updateCallSettings).not.toHaveBeenCalled();
    // An old claim no longer blocks.
    await owner.query("UPDATE whatsapp_call_settings SET sync_started_at=now() - interval '5 minutes' WHERE account_id=$1", [A]);
    expect(await setCalling(asAdmin, cfg, false, client)).toMatchObject({ enabled: false, state: 'applied' });
  });

  it('Check reconciles from Meta', async () => {
    await reset();
    client.getCallSettings.mockResolvedValueOnce({ status: 'ENABLED', sipEnabled: false, restrictions: [] });
    expect(await recheckCalling(asAdmin, cfg, client)).toMatchObject({ enabled: true, state: 'applied', meta_status: 'ENABLED' });
    expect(client.updateCallSettings).not.toHaveBeenCalled();
    expect(await one("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='whatsapp.calling.rechecked'", [A])).toEqual({ metadata: { enabled: true } });
  });

  it('Check with no status in Meta\'s answer keeps calling as it was and marks it uncertain', async () => {
    await owner.query("UPDATE whatsapp_call_settings SET calling_enabled=true, sync_state='applied', sync_started_at=NULL, meta_status='ENABLED' WHERE account_id=$1", [A]);
    const audits = Number((await one("SELECT count(*) AS n FROM audit_logs WHERE account_id=$1 AND action='whatsapp.calling.rechecked'", [A])).n);
    client.getCallSettings.mockResolvedValueOnce({ status: null, sipEnabled: false, restrictions: [] });
    expect(await recheckCalling(asAdmin, cfg, client).catch((e) => e)).toMatchObject({ status: 502, code: 'calling_check_failed' });
    expect(await settings()).toMatchObject({ calling_enabled: true, meta_status: 'ENABLED', sync_state: 'uncertain', last_error_code: null });
    expect(Number((await one("SELECT count(*) AS n FROM audit_logs WHERE account_id=$1 AND action='whatsapp.calling.rechecked'", [A])).n)).toBe(audits);
  });

  it('treats another workspace\'s number as not found, before any Meta call', async () => {
    const other = { accountId: randomUUID(), userId: adminA, role: 'admin' as const };
    await expect(setCalling(other, cfg, true, client)).rejects.toMatchObject({ reason: 'not_found' });
    await expect(recheckCalling(other, cfg, client)).rejects.toMatchObject({ reason: 'not_found' });
    expect(client.updateCallSettings).not.toHaveBeenCalled();
    expect(client.getCallSettings).not.toHaveBeenCalled();
  });

  it('refuses a WhatsApp Business app number found live, before any settings call', async () => {
    await reset();
    client.getPhoneNumberCoexistence.mockResolvedValueOnce({ isOnBizApp: true, platformType: null });
    expect(await setCalling(asAdmin, cfg, true, client).catch((e) => e)).toMatchObject({ status: 409, code: 'calling_coexistence_unsupported' });
    expect(client.updateCallSettings).not.toHaveBeenCalled();
    expect((await settings()).sync_state).toBe('failed');
  });

  it('keeps an agent from writing the row (RLS)', async () => {
    await expect(withTenant({ accountId: A, userId: agentA, role: 'agent' }, (tx) =>
      tx.$executeRaw`UPDATE whatsapp_call_settings SET calling_enabled=false WHERE whatsapp_config_id=${cfg}::uuid`)).resolves.toBe(0);
    await expect(setCalling({ accountId: A, userId: agentA, role: 'agent' }, cfg, true, client)).rejects.toThrow();
    expect(client.updateCallSettings).not.toHaveBeenCalled();
  });
});
