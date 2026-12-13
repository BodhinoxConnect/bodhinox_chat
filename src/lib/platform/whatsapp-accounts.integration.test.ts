// The platform console's WhatsApp accounts view on a real PostgreSQL: every number across
// workspaces with its connection, how it was connected and whether it has a problem (filters
// included); the Embedded Signup log reads only the two whatsapp_number.embedded_signup_* audit
// actions and only fixed, pattern-checked fields; the weekly counter counts distinct WABAs first
// onboarded through Embedded Signup in the rolling 7 days. No token, secret, account detail or
// message ever comes out, and only bodhinox_platform can execute the functions. Runs only against
// an isolated *test* database.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { ACCOUNT_ISSUE_EVENTS } from '@/lib/whatsapp/account-issue';
import { platformEmbeddedSignups, platformEmbeddedSignupWeek, platformWhatsAppNumbers } from './db';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
const authUrl = process.env.TEST_AUTH_DATABASE_URL || configured?.AUTH_DATABASE_URL;
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL || configured?.PLATFORM_DATABASE_URL;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;

const tag = randomUUID().slice(0, 8);
const seed = String(Date.now()).slice(-9);
const user = randomUUID(), accountA = randomUUID(), accountB = randomUUID();
const n1 = randomUUID(), n1b = randomUUID(), n2 = randomUUID(), n3 = randomUUID(), n4 = randomUUID(), n5 = randomUUID();
const W1 = `71${seed}`, W2 = `72${seed}`, W3 = `73${seed}`;
const ES_OK = 'whatsapp_number.embedded_signup_connected', ES_FAIL = 'whatsapp_number.embedded_signup_failed';
const SECRET = { token: `EAAG-secret-${tag}`, verify: `verify-${tag}`, formsKey: `forms-priv-${tag}`, detail: `RESTRICTED_ADD_PHONE_NUMBER_ACTION_${tag.toUpperCase()}`,
  body: `private message ${tag}`, password: `pwhash-${tag}` };
const FUNCTIONS = ['crm_platform_whatsapp_numbers(text,boolean,integer)', 'crm_platform_embedded_signups(boolean,integer)', 'crm_platform_embedded_signup_week()'];
let owner: pg.Client;
let baselineWeek = 0;
let phoneSeq = 10;

const noSecrets = (payload: unknown) => {
  const text = JSON.stringify(payload);
  for (const value of Object.values(SECRET)) expect(text).not.toContain(value);
  for (const key of ['access_token', 'accessToken', 'verify_token', 'forms_private_key_enc', 'meta_account_detail', 'metadata', 'secret'])
    expect(text).not.toContain(`"${key}"`);
};

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl || !platformUrl)('Platform WhatsApp accounts on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const q = (sql: string, values: unknown[]) => owner.query(sql, values);
    baselineWeek = await platformEmbeddedSignupWeek();
    await q('INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,$3,$4)', [user, `${user}@example.invalid`, 'Owner', SECRET.password]);
    await q('INSERT INTO accounts(id,name,owner_user_id) VALUES($1,$2,$5),($3,$4,$5)', [accountA, `WA console A ${tag}`, accountB, `WA console B ${tag}`, user]);
    const number = (id: string, account: string, waba: string, extra: Record<string, unknown>) => {
      const row: Record<string, unknown> = { id, account_id: account, user_id: user, phone_number_id: `9${seed}${phoneSeq++}`,
        waba_id: waba, access_token: SECRET.token, verify_token: SECRET.verify, forms_private_key_enc: SECRET.formsKey, status: 'connected',
        connected_at: new Date(Date.now() - 30 * 86_400_000), health_checked_at: new Date(), quality_rating: 'GREEN', ...extra };
      const keys = Object.keys(row);
      return q(`INSERT INTO whatsapp_config(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
    };
    // A: two healthy numbers of W1 and a disconnected one (W2).
    await number(n1, accountA, W1, { display_name: 'Main line', display_phone_number: '15550001111' });
    await number(n1b, accountA, W1, {});
    await number(n2, accountA, W2, { status: 'disconnected', access_token: '' });
    // B (W3): a current restriction (its detail must never come out), a reinstated account (no problem) and a failing health check.
    const event = new Date(Date.now() - 86_400_000);
    await number(n3, accountB, W3, { meta_account_event: 'ACCOUNT_RESTRICTION', meta_account_detail: SECRET.detail, meta_account_event_at: event });
    await number(n4, accountB, W3, { meta_account_event: 'DISABLED_UPDATE', meta_account_detail: 'REINSTATE', meta_account_event_at: event,
      onboarded_via: 'embedded_signup', payment_method_status: 'missing', business_verification_status: 'VERIFIED', account_review_status: 'APPROVED' });
    await number(n5, accountB, W3, { health_error: 'token', health_error_at: new Date(Date.now() + 1000) });
    // Embedded Signup audit rows (and one unrelated audit row that must never be read).
    const audit = (account: string, action: string, resource: string | null, metadata: Record<string, unknown>, ago: string) =>
      q(`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata,created_at) VALUES($1,$2,$3,$4,$5::jsonb, now() - $6::interval)`,
        [account, user, action, resource, JSON.stringify(metadata), ago]);
    await audit(accountA, ES_OK, n1, { attempt: 'connect', created: true, pin_generated: true }, '1 day'); // W1 first: counts
    await audit(accountA, ES_OK, n1b, { attempt: 'connect', created: true }, '2 hours'); // W1 again: not a new WABA
    await audit(accountA, ES_OK, n2, { attempt: 'connect', created: true }, '7 days 1 minute'); // W2 first, outside the window
    await audit(accountA, ES_OK, n2, { attempt: 'connect', created: true }, '1 hour'); // W2 again: not new
    await audit(accountB, ES_OK, n3, { attempt: 'retry', created: false }, '5 minutes'); // a retry that created nothing
    await audit(accountB, ES_OK, randomUUID(), { attempt: 'connect', created: true }, '6 days 23 hours'); // number since deleted: counts by its id
    await audit(accountB, ES_FAIL, W3, { attempt: 'connect', code: 'pinMismatch', step: 'register', status: 409, meta_code: 133005, meta_subcode: null,
      fbtrace_id: 'AbC-12_x', secret: SECRET.body }, '3 minutes');
    await audit(accountB, ES_FAIL, null, { attempt: 'Hello there', code: `free text ${SECRET.body}`, step: 'DROP TABLE', status: 'x', meta_code: '12; select',
      fbtrace_id: 'has spaces in it' }, '2 minutes');
    await audit(accountB, 'contact.created', null, { name: SECRET.body }, '1 minute');
  });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id = $1', [user]);
      await owner.end().catch(() => {});
    }
    await disconnectDatabases();
  });

  it('only bodhinox_platform can execute the functions', async () => {
    for (const fn of FUNCTIONS) {
      const { rows } = await owner.query<{ role: string; allowed: boolean }>(`
        SELECT r AS role, has_function_privilege(r, $1, 'EXECUTE') AS allowed
        FROM unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r ORDER BY 1`, [fn]);
      expect(Object.fromEntries(rows.map((row) => [row.role, row.allowed])), fn).toEqual({
        bodhinox_app: false, bodhinox_auth: false, bodhinox_platform: true, bodhinox_worker: false });
    }
    for (const url of [appUrl!, workerUrl!, authUrl!]) {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        await expect(client.query("SELECT * FROM crm_platform_whatsapp_numbers('all', false, 10)")).rejects.toThrow(/permission denied/i);
        await expect(client.query('SELECT * FROM crm_platform_embedded_signups(false, 10)')).rejects.toThrow(/permission denied/i);
        await expect(client.query('SELECT crm_platform_embedded_signup_week()')).rejects.toThrow(/permission denied/i);
      } finally {
        await client.end();
      }
    }
  });

  it('the owner read policy on audit_logs admits only the two Embedded Signup actions', async () => {
    const { rows } = await owner.query<{ cmd: string; qual: string }>(
      "SELECT cmd, qual FROM pg_policies WHERE tablename = 'audit_logs' AND policyname = 'platform_embedded_signup_owner_read'");
    expect(rows).toHaveLength(1);
    expect(rows[0].cmd).toBe('SELECT');
    expect(rows[0].qual).toContain(ES_OK);
    expect(rows[0].qual).toContain(ES_FAIL);
  });

  it('lists every number across workspaces with its state, problems first, and filters', async () => {
    const mine = (rows: Awaited<ReturnType<typeof platformWhatsAppNumbers>>) => rows.filter((r) => r.accountId === accountA || r.accountId === accountB);
    const all = mine(await platformWhatsAppNumbers('all', false, 1001));
    expect(all.map((r) => r.id).sort()).toEqual([n1, n1b, n2, n3, n4, n5].sort());
    const byId = Object.fromEntries(all.map((r) => [r.id, r]));
    expect(byId[n1]).toMatchObject({ accountName: `WA console A ${tag}`, displayName: 'Main line', displayPhoneNumber: '15550001111', wabaId: W1,
      connected: true, connectedVia: 'embedded_signup', qualityRating: 'GREEN', healthError: null, accountIssue: null, hasProblem: false });
    expect(byId[n2]).toMatchObject({ connected: false, status: 'disconnected', hasProblem: true });
    expect(byId[n3]).toMatchObject({ connected: true, connectedVia: 'embedded_signup', accountIssue: 'ACCOUNT_RESTRICTION', hasProblem: true });
    expect(byId[n3].accountIssueAt).not.toBeNull();
    // onboarded_via (20270128130000) marks it even without an audit row; the WABA status columns come through.
    expect(byId[n4]).toMatchObject({ connectedVia: 'embedded_signup', accountIssue: null, hasProblem: false, paymentMethodStatus: 'missing',
      businessVerificationStatus: 'VERIFIED', accountReviewStatus: 'APPROVED' });
    expect(byId[n5]).toMatchObject({ connectedVia: 'token' });
    expect(byId[n5]).toMatchObject({ healthError: 'token', hasProblem: true });
    // Problems come first.
    const firstHealthy = all.findIndex((r) => !r.hasProblem);
    expect(all.slice(firstHealthy).every((r) => !r.hasProblem)).toBe(true);

    expect(mine(await platformWhatsAppNumbers('all', true, 1001)).map((r) => r.id).sort()).toEqual([n2, n3, n5].sort());
    expect(mine(await platformWhatsAppNumbers('disconnected', false, 1001)).map((r) => r.id)).toEqual([n2]);
    expect(mine(await platformWhatsAppNumbers('connected', true, 1001)).map((r) => r.id).sort()).toEqual([n3, n5].sort());
    noSecrets(all);
  });

  it('knows every account issue event Settings shows (src/lib/whatsapp/account-issue.ts)', async () => {
    const { rows } = await owner.query<{ def: string }>("SELECT pg_get_functiondef('crm_platform_whatsapp_numbers(text,boolean,integer)'::regprocedure) AS def");
    for (const event of ACCOUNT_ISSUE_EVENTS) expect(rows[0].def, event).toContain(`'${event}'`);
  });

  it('returns only fixed, non-secret columns from the numbers function', async () => {
    const platform = new pg.Client({ connectionString: platformUrl });
    await platform.connect();
    try {
      const { rows, fields } = await platform.query("SELECT * FROM crm_platform_whatsapp_numbers('all', false, 1001)");
      expect(fields.map((f) => f.name).sort()).toEqual(['account_id', 'account_issue', 'account_issue_at', 'account_name', 'account_review_status', 'business_verification_status', 'connected',
        'connected_at', 'connected_via', 'display_name', 'display_phone_number', 'has_problem', 'health_checked_at', 'health_error', 'id',
        'messaging_limit_tier', 'name_status', 'payment_method_status', 'phone_number_id', 'quality_rating', 'status', 'waba_id']);
      noSecrets(rows.filter((r) => r.account_id === accountA || r.account_id === accountB));
      const signups = await platform.query('SELECT * FROM crm_platform_embedded_signups(false, 200)');
      expect(signups.fields.map((f) => f.name).sort()).toEqual(['account_id', 'account_name', 'attempt', 'code', 'created', 'created_at', 'fbtrace_id',
        'http_status', 'id', 'meta_code', 'meta_subcode', 'outcome', 'step']);
    } finally {
      await platform.end();
    }
  });

  it('reads only the Embedded Signup audit rows, with pattern-checked fields, and filters to failures', async () => {
    const mine = (rows: Awaited<ReturnType<typeof platformEmbeddedSignups>>) => rows.filter((r) => r.accountId === accountA || r.accountId === accountB);
    const all = mine(await platformEmbeddedSignups(false, 200));
    expect(all).toHaveLength(8);
    expect(all.every((r) => r.outcome === 'connected' || r.outcome === 'failed')).toBe(true);
    // Newest first: the two failures, then the retry.
    expect(all.slice(0, 3).map((r) => r.outcome)).toEqual(['failed', 'failed', 'connected']);
    expect(all[1]).toMatchObject({ accountName: `WA console B ${tag}`, attempt: 'connect', code: 'pinMismatch', step: 'register', httpStatus: 409,
      metaCode: '133005', metaSubcode: null, fbtraceId: 'AbC-12_x', created: false });
    // Free text in the metadata never comes out.
    expect(all[0]).toMatchObject({ attempt: null, code: null, step: null, httpStatus: null, metaCode: null, fbtraceId: null });
    expect(all[2]).toMatchObject({ outcome: 'connected', attempt: 'retry', created: false });
    expect(all.filter((r) => r.created)).toHaveLength(5);
    noSecrets(all);

    const failures = mine(await platformEmbeddedSignups(true, 200));
    expect(failures.map((r) => r.outcome)).toEqual(['failed', 'failed']);
  });

  it('counts distinct WABAs first onboarded through Embedded Signup in the rolling 7 days', async () => {
    // W1 (twice, once), the deleted number; not W2 (first onboarded 7 days and a minute ago) nor the created=false retry.
    expect(await platformEmbeddedSignupWeek()).toBe(baselineWeek + 2);

  });
});
