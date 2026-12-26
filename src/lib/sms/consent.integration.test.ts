/// <reference types="vite/client" />
// v2.3-b on a real PostgreSQL, with a stand-in for Exotel behind safeFetch: who may get an SMS, the promotional hours, a member's consent
// change, the stop link and the provider's "opted out" answer. Nothing leaves this process.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { POST as CONSENT } from '@/app/api/contacts/[id]/consent/route';
import * as STOP from '@/app/api/public/sms-stop/[code]/route';
import { importContactBatch } from '@/lib/contacts/import';
import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { finishJob, JobHeldError, type Job } from '@/lib/jobs/queue';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { checkRateLimit } from '@/lib/rate-limit';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, FIXTURE_ORIGIN, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { smsWorkerTx } from './connection';
import { smsLaneKey } from './config';
import { recordSmsOptOut, smsRefusal } from './consent';
import { smsStopLink } from './opt-out';
import { smsIntervalMs } from './pacing';
import { handleSmsReportJob } from './reports';
import { handleSmsSendJob, sendSms } from './send';
import type { SmsCategory } from './types';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const turn = { attempts: 1, maxAttempts: 5 };
const india = (clock: string) => new Date(`2027-04-13T${clock}+05:30`);

describe.skipIf(!fixtureDatabaseUrls())('SMS consent, stop link and hours (v2.3-b, real database)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture, connection: string, phones = 0;
  const templates = {} as Record<SmsCategory, string>;

  const contact = async (columns: Record<string, unknown> = {}, t = a): Promise<string> => {
    const all = { account_id: t.accountId, user_id: t.users.owner.userId, name: 'Consent', phone: `9198${String(Date.now()).slice(-6)}${String(phones++).padStart(2, '0')}`, ...columns };
    return (await q<{ id: string }>(`INSERT INTO contacts(${Object.keys(all).join(',')}) VALUES(${Object.keys(all).map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(all)))[0].id;
  };
  const person = async (id: string) => (await q<{ sms_opted_in_at: Date | null; sms_opted_out_at: Date | null }>('SELECT sms_opted_in_at, sms_opted_out_at FROM contacts WHERE id=$1', [id]))[0];
  const history = async (id: string) => (await q<{ s: string }>("SELECT state || ' ' || source AS s FROM contact_consent_events WHERE contact_id=$1 AND channel='sms' ORDER BY created_at, id", [id])).map((r) => r.s);
  const queued = async (contactId: string, category: SmsCategory): Promise<string> => {
    const id = randomUUID();
    await q("INSERT INTO sms_messages(id,account_id,contact_id,connection_id,template_id,source,intent_key) VALUES($1,$2,$3,$4,$5,'campaign',$6)",
      [id, a.accountId, contactId, connection, templates[category], `sms:${id}`]);
    return id;
  };
  const row = async (id: string) => (await q<{ status: string; reason_code: string | null }>('SELECT status, reason_code FROM sms_messages WHERE id=$1', [id]))[0];
  /** sendSms at this time of day (India). Only the clock is changed. */
  const sendAt = async (clock: string, id: string) => {
    vi.useFakeTimers({ toFake: ['Date'], now: india(clock) });
    try { return await sendSms({ accountId: a.accountId, messageId: id, values: {}, customerValues: [] }, turn).catch((error: unknown) => error); } finally { vi.useRealTimers(); }
  };
  const consent = async (role: FixtureRole, id: string, state: string, t = a) => callRoute(
    CONSENT, await signedRequest(t.users[role], 'POST', `/api/contacts/${id}/consent`, { state, channel: 'sms' }), { id });
  const link = async (id: string, t = a) => (await smsWorkerTx(t.accountId, (tx) => smsStopLink(tx, t.accountId, id))).split('/').pop()!;
  const stop = async (code: string, headers: Record<string, string> = { origin: process.env.APP_URL ?? FIXTURE_ORIGIN }) => {
    const response = await STOP.POST(new Request(`https://app.test/api/public/sms-stop/${code}`, { method: 'POST', headers }), { params: Promise.resolve({ code }) });
    return { status: response.status, body: await response.json() as unknown, robots: response.headers.get('x-robots-tag') };
  };
  const OK = { status: 200, body: { ok: true }, robots: 'noindex' };
  const YES = { sms_opted_in_at: new Date('2027-01-01') };

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
    ({ a, b } = await createTenantPair({ label: 'v23b' }));
    [{ id: connection }] = await q<{ id: string }>("INSERT INTO sms_connections(account_id,provider,credentials_enc,account_sid,region,dlt_entity_id) VALUES($1,'exotel',$2,'acme1','in','1234567890123') RETURNING id",
      [a.accountId, encrypt(JSON.stringify({ apiKey: 'exotelkey12345', apiToken: 'exoteltoken12345' }))]);
    for (const [i, category] of (['promotional', 'service_implicit', 'transactional'] as const).entries()) {
      const [sender] = await q<{ id: string }>('INSERT INTO sms_senders(account_id,header,"use") VALUES($1,$2,$3) RETURNING id', [a.accountId, `BODHN${i}`, category === 'promotional' ? 'promotional' : 'service']);
      templates[category] = (await q<{ id: string }>("INSERT INTO sms_templates(account_id,name,body,dlt_template_id,category,sender_id,tested_at) VALUES($1,'t','Hello from the shop',$2,$3,$4,now()) RETURNING id",
        [a.accountId, `110716000000001234${i}`, category, sender.id]))[0].id;
    }
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('SMS_ENABLED', 'true');
    vi.stubEnv('SMS_CAMPAIGNS_ENABLED', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(async () => ({ ok: true, status: 200, body: JSON.stringify({ SMSMessage: { Sid: `sid${randomUUID().slice(0, 8)}`, Status: 'queued' } }) }));
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it.each<[string, Record<string, unknown>, string | null, string | null]>([
    ['no consent on record', {}, 'no_consent', null],
    ['opted in', YES, null, null],
    ['opted in, then out', { ...YES, sms_opted_out_at: new Date() }, 'opted_out', null],
    ['opted in, workspace-wide opt-out', { ...YES, opted_out_at: new Date(), opt_out_source: 'keyword' }, 'opted_out', null],
    ['opted in, Instagram opt-out only', { ...YES, instagram_opted_out_at: new Date() }, null, null],
    ['opted in and blocked', { ...YES, blocked_at: new Date() }, 'contact_blocked', 'contact_blocked'],
  ])('%s: just before the send', async (_name, columns, promotional, service) => {
    const id = await contact(columns);
    for (const [category, reason] of [['promotional', promotional], ['service_implicit', service], ['transactional', service]] as const) {
      const message = await queued(id, category);
      h.safeFetch.mockClear();
      expect(await smsWorkerTx(a.accountId, (tx) => smsRefusal(tx, a.accountId, id, category)), category).toBe(reason);
      expect(await sendAt('12:00:00', message), category).toBe(reason ? 'skipped' : 'accepted');
      expect(await row(message), category).toEqual({ status: reason ? 'skipped' : 'accepted', reason_code: reason });
      expect(h.safeFetch, category).toHaveBeenCalledTimes(reason ? 0 : 1);
    }
  });

  it('consent withdrawn after the SMS was queued stops it; the rule knows no contact of another workspace', async () => {
    const id = await contact(YES), message = await queued(id, 'promotional');
    expect(await stop(await link(id))).toEqual(OK);
    expect(await sendAt('12:00:00', message)).toBe('skipped');
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(await smsWorkerTx(b.accountId, (tx) => smsRefusal(tx, b.accountId, id, 'transactional'))).toBe('no_consent');
    // A promotional row that names no contact is refused too; only a test may do without.
    const nobody = await queued(id, 'promotional');
    await q('UPDATE sms_messages SET contact_id=NULL WHERE id=$1', [nobody]);
    expect(await sendAt('12:00:00', nobody)).toBe('skipped');
    expect(await row(nobody)).toEqual({ status: 'skipped', reason_code: 'no_consent' });
  });

  it.each([['09:59:59', '10:00:00'], ['10:00:00', null], ['20:59:59', null], ['21:00:00', 'tomorrow']])('a promotional SMS at %s India time', async (clock, until) => {
    const message = await queued(await contact(YES), 'promotional'), service = await queued(await contact(), 'service_implicit');
    const result = await sendAt(clock, message);
    if (!until) expect(result).toBe('accepted');
    else {
      expect(result).toBeInstanceOf(JobHeldError);
      expect((result as JobHeldError).until).toEqual(until === 'tomorrow' ? new Date('2027-04-14T10:00:00+05:30') : india(until));
      expect(h.safeFetch).not.toHaveBeenCalled();
      expect(await row(message)).toEqual({ status: 'queued', reason_code: null });
      expect(await q('SELECT 1 FROM outbound_intents WHERE idempotency_key=$1', [`${a.accountId}:sms:${message}`])).toEqual([]);
    }
    expect(await sendAt(clock, service)).toBe('accepted');
  });

  it('quiet hours that open later win; the held job waits for that time without using up its last attempt', async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    await q('INSERT INTO send_guard_settings(account_id,quiet_hours_enabled,quiet_start,quiet_end) VALUES($1,true,1260,720)', [a.accountId]);
    try {
      const message = await queued(await contact(YES), 'promotional');
      vi.useFakeTimers({ toFake: ['Date'], now: india('10:30:00') });
      const held = await handleSmsSendJob(a.accountId, { messageId: message }, { attempts: 5, maxAttempts: 5 }).catch((error: unknown) => error);
      vi.useRealTimers();
      expect(held).toBeInstanceOf(JobHeldError);
      expect((held as JobHeldError).until).toEqual(india('12:00:00'));
      expect(await row(message)).toEqual({ status: 'queued', reason_code: null });
      const [job] = await q<Job>("INSERT INTO jobs(type,tenant_id,payload,status,attempts,max_attempts,lease_token,lease_until) VALUES('sms.send',$1,'{}','running',5,5,gen_random_uuid(),now()+interval '1 minute') RETURNING *", [a.accountId]);
      await finishJob(job, held);
      expect(await q('SELECT status, attempts, run_at FROM jobs WHERE id=$1', [job.id])).toEqual([{ status: 'pending', attempts: 4, run_at: india('12:00:00') }]);
      await q('DELETE FROM jobs WHERE id=$1', [job.id]);
    } finally { await q('DELETE FROM send_guard_settings WHERE account_id=$1', [a.accountId]); }
  });

  it.each([['6581234567', false], ['6421234567', false], ['9607771234', false], ['9876543210', false], ['919876543210', true]])('a contact\'s number %s is Indian: %s; only a typed test number may come without 91', async (phone, indian) => {
    const id = await contact({ phone });
    try {
      const message = await queued(id, 'service_implicit');
      expect(await sendAt('12:00:00', message)).toBe(indian ? 'accepted' : 'skipped');
      expect(await row(message)).toEqual({ status: indian ? 'accepted' : 'skipped', reason_code: indian ? null : 'no_phone' });
      expect(h.safeFetch).toHaveBeenCalledTimes(indian ? 1 : 0);
    } finally { await q('DELETE FROM contacts WHERE id=$1', [id]); }
  });

  it('switched off, an SMS of a campaign, a flow or a store rule waits and goes later; a test needs SMS_ENABLED only', async () => {
    const id = await contact();
    for (const source of ['campaign', 'flow', 'store_rule']) {
      const message = await queued(id, 'service_implicit');
      await q('UPDATE sms_messages SET source=$2 WHERE id=$1', [message, source]);
      for (const off of ['SMS_CAMPAIGNS_ENABLED', 'SMS_ENABLED']) {
        vi.stubEnv(off, '');
        h.safeFetch.mockClear();
        const held = await sendAt('12:00:00', message);
        expect(held, `${source} ${off}`).toBeInstanceOf(JobHeldError);
        expect((held as JobHeldError).until).toEqual(india('13:00:00'));
        expect(await row(message)).toEqual({ status: 'queued', reason_code: null });
        expect(h.safeFetch).not.toHaveBeenCalled();
        vi.stubEnv(off, 'true');
      }
      expect(await sendAt('13:00:00', message)).toBe('accepted');
    }
    vi.stubEnv('SMS_CAMPAIGNS_ENABLED', '');
    const test = randomUUID();
    await q("INSERT INTO sms_messages(id,account_id,template_id,source,intent_key) VALUES($1,$2,$3,'test',$4)", [test, a.accountId, templates.service_implicit, `sms:${test}`]);
    expect(await sendSms({ accountId: a.accountId, messageId: test, to: '9876543210', values: {}, customerValues: [] }, turn)).toBe('accepted');
  });

  it('a template changed while its SMS wait is not sent until it was tested again', async () => {
    const message = await queued(await contact(), 'service_implicit');
    await q('UPDATE sms_templates SET tested_at=NULL WHERE id=$1', [templates.service_implicit]);
    try {
      expect(await sendAt('12:00:00', message)).toBeInstanceOf(JobHeldError);
      expect(await row(message)).toEqual({ status: 'queued', reason_code: null });
      expect(h.safeFetch).not.toHaveBeenCalled();
    } finally { await q('UPDATE sms_templates SET tested_at=now() WHERE id=$1', [templates.service_implicit]); }
    expect(await sendAt('13:00:00', message)).toBe('accepted');
  });

  it('promotional SMS wait in their own lane and come due one after the other, so service SMS never wait behind them', async () => {
    const lane = smsLaneKey(a.accountId, 'promotional');
    expect(lane).not.toBe(smsLaneKey(a.accountId));
    const due: Date[] = [];
    try {
      for (let i = 0; i < 3; i++) {
        const message = await queued(await contact(YES), 'promotional'), held = await sendAt('21:30:00', message);
        const [job] = await q<Job>("INSERT INTO jobs(type,tenant_id,payload,lane_key,status,attempts,max_attempts,lease_token,lease_until) VALUES('sms.send',$1,'{}',$2,'running',1,5,gen_random_uuid(),now()+interval '1 minute') RETURNING *", [a.accountId, lane]);
        await finishJob(job, held);
        due.push((await q<{ run_at: Date }>('SELECT run_at FROM jobs WHERE id=$1', [job.id]))[0].run_at);
      }
    } finally { await q('DELETE FROM jobs WHERE lane_key=$1', [lane]); }
    const opens = new Date('2027-04-14T10:00:00+05:30').getTime(), step = smsIntervalMs('exotel');
    expect(due.map((at) => at.getTime() - opens)).toEqual([0, step, 2 * step]);
  });

  it('a job says which values the customer chose; one that does not say gets the strict check for all', async () => {
    const id = await contact();
    await q(`UPDATE sms_templates SET body='Hi {#alphanumeric#}', variables='[{"name":"x","tag":"alphanumeric"}]' WHERE id=$1`, [templates.service_implicit]);
    try {
      for (const [customerValues, reason] of [[[], null], [['x'], 'contact_details_in_value'], [undefined, 'contact_details_in_value']] as const) {
        const message = await queued(id, 'service_implicit');
        await handleSmsSendJob(a.accountId, { messageId: message, sealed: encrypt(JSON.stringify({ values: { x: 'ORD8123456789' }, customerValues })) }, turn);
        expect(await row(message)).toEqual({ status: reason ? 'failed' : 'accepted', reason_code: reason });
      }
    } finally { await q("UPDATE sms_templates SET body='Hello from the shop', variables='[]' WHERE id=$1", [templates.service_implicit]); }
  });

  it('a member records consent: agent and up, own workspace only, with audit, timeline and history', async () => {
    const id = await contact();
    expect((await consent('viewer', id, 'opted_in')).status).toBe(403);
    expect((await consent('agent', id, 'opted_in', b)).status).toBe(404);
    for (const state of ['cleared', 'maybe']) expect((await consent('agent', id, state)).status, state).toBe(400);
    expect(await person(id)).toEqual({ sms_opted_in_at: null, sms_opted_out_at: null });

    const yes = await consent('agent', id, 'opted_in');
    expect([yes.status, await yes.json()]).toEqual([200, { ok: true, changed: true, contact: { sms_opted_in_at: expect.any(String), sms_opted_out_at: null } }]);
    expect((await (await consent('agent', id, 'opted_in')).json()).changed).toBe(false);
    expect((await consent('agent', id, 'opted_out')).status).toBe(200);
    expect(await history(id)).toEqual(['opted_in agent', 'opted_out agent']);
    const mine = { user_id: a.users.agent.userId };
    expect(await q("SELECT user_id, metadata FROM audit_logs WHERE resource_id=$1 AND action='contact.consent_changed' ORDER BY created_at", [id]))
      .toEqual([{ ...mine, metadata: { channel: 'sms', state: 'opted_in' } }, { ...mine, metadata: { channel: 'sms', state: 'opted_out' } }]);
    expect(await q("SELECT actor_user_id FROM contact_consent_events WHERE contact_id=$1", [id])).toEqual([{ actor_user_id: mine.user_id }, { actor_user_id: mine.user_id }]);
  });

  it('switch off: no opt-in by a member, but an opt-out', async () => {
    const id = await contact();
    for (const [name, value] of [['SMS_CAMPAIGNS_ENABLED', 'TRUE'], ['SMS_ENABLED', '']]) {
      vi.stubEnv('SMS_ENABLED', 'true'); vi.stubEnv('SMS_CAMPAIGNS_ENABLED', 'true'); vi.stubEnv(name, value);
      expect((await consent('agent', id, 'opted_in')).status, name).toBe(400);
    }
    expect((await consent('agent', id, 'opted_out')).status).toBe(200);
    expect((await person(id)).sms_opted_out_at).not.toBeNull();
  });

  it('refuses a new opt-in for 90 days after an opt-out, also to the owner; an import never does it', async () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000), days90 = 90 * 24 * 60;
    const early = await contact({ ...YES, sms_opted_out_at: ago(days90 - 5) }), late = await contact({ ...YES, sms_opted_out_at: ago(days90 + 5) });
    for (const role of ['agent', 'owner'] as const) {
      const refused = await consent(role, early, 'opted_in');
      expect([refused.status, await refused.json()]).toEqual([409, { error: 'sms_opt_out_locked' }]);
    }
    expect((await person(early)).sms_opted_out_at).not.toBeNull();
    // An opt-out again does not start a new 90 days for a person who already is out.
    const before = await person(early);
    await consent('agent', early, 'opted_out');
    expect(await person(early)).toEqual(before);
    vi.stubEnv('CONSENT_STATUS_V2_ENABLED', 'true');
    const phone = (await q<{ phone: string }>('SELECT phone FROM contacts WHERE id=$1', [late]))[0].phone;
    await importContactBatch(a.users.admin.context as Parameters<typeof importContactBatch>[0], { rows: [{ phone, smsConsent: 'yes' }], updateExisting: true });
    expect((await person(late)).sms_opted_out_at).not.toBeNull();
    expect((await consent('agent', late, 'opted_in')).status).toBe(200);
    expect(await person(late)).toMatchObject({ sms_opted_out_at: null });
    expect((await history(late)).at(-1)).toBe('opted_in agent');
  });

  it('the stop link: one per person, stops once, and a repeat changes nothing; works with the switches off and the workspace paused', async () => {
    const id = await contact(YES), other = await contact(YES);
    const url = await smsWorkerTx(a.accountId, (tx) => smsStopLink(tx, a.accountId, id));
    expect(url).toMatch(new RegExp(`^${process.env.APP_URL ?? FIXTURE_ORIGIN}/u/[A-Za-z0-9]{10}$`));
    const code = await link(id);
    expect(url.endsWith(code)).toBe(true);
    expect(await link(other)).not.toBe(code);
    // Opening it: the route has no GET at all, and the page (stop-page.test.tsx) looks nothing up.
    expect('GET' in STOP).toBe(false);
    vi.stubEnv('SMS_ENABLED', ''); vi.stubEnv('SMS_CAMPAIGNS_ENABLED', '');
    await q("INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,suspended_by_email) VALUES($1,'admin_suspended',now(),'integration test','ops@example.invalid')", [a.accountId]);
    expect(await stop(code)).toEqual(OK);
    const first = await person(id);
    expect(first.sms_opted_out_at).not.toBeNull();
    const [used] = await q('SELECT used_at FROM sms_opt_out_links WHERE code=$1', [code]);
    expect(await stop(code)).toEqual(OK);
    expect(await person(id)).toEqual(first);
    expect(await q('SELECT used_at FROM sms_opt_out_links WHERE code=$1', [code])).toEqual([used]);
    expect(await history(id)).toEqual(['opted_in system', 'opted_out form']);
    expect((await person(other)).sms_opted_out_at).toBeNull();
    await q('DELETE FROM account_lifecycle WHERE account_id=$1', [a.accountId]);
  });

  it('an unknown or broken code gets the same answer and changes nobody; so does a page of another site', async () => {
    const id = await contact(YES), code = await link(id);
    const out = async () => (await q<{ n: number }>('SELECT count(*)::int AS n FROM contacts WHERE account_id=ANY($1::uuid[]) AND sms_opted_out_at IS NOT NULL', [[a.accountId, b.accountId]]))[0].n;
    const before = await out();
    const wrong = `${code.slice(0, 9)}${code[9] === 'A' ? 'B' : 'A'}`;
    for (const bad of [wrong, code.toLowerCase() === code ? code.toUpperCase() : code.toLowerCase(), `${code}x`, "' OR 1=1", '']) expect(await stop(bad), bad).toEqual(OK);
    for (const headers of [{}, { origin: 'https://evil.example' }] as Record<string, string>[]) expect((await stop(code, headers)).status).toBe(403);
    expect(await out()).toBe(before);
  });

  it('one workspace cannot read or make links of another, and the app role reads none', async () => {
    const id = await contact(YES);
    await link(id);
    await expect(smsWorkerTx(b.accountId, (tx) => tx.$executeRaw`INSERT INTO sms_opt_out_links(account_id,contact_id,code) VALUES(${a.accountId}::uuid,${id}::uuid,'Abcdefghi1')`)).rejects.toThrow(/row-level security/);
    // B's own row cannot name A's contact either.
    await expect(link(id, b)).rejects.toThrow(/foreign key/i);
    expect(await smsWorkerTx(b.accountId, (tx) => tx.$queryRaw`SELECT 1 FROM sms_opt_out_links WHERE contact_id=${id}::uuid`)).toEqual([]);
    await expect(withTenant(a.users.owner.context, (tx) => tx.$queryRaw`SELECT 1 FROM sms_opt_out_links`)).rejects.toThrow(/permission denied/);
    await expect(getWorkerPrisma().$executeRaw`DELETE FROM sms_opt_out_links`).rejects.toThrow(/permission denied/);
  });

  it('limits the button per address, and then changes nothing', async () => {
    const id = await contact(YES), code = await link(id);
    for (let i = 0; i < 300; i += 100) await Promise.all(Array.from({ length: 100 }, () => checkRateLimit('sms-stop:203.0.113.9', { limit: 300, windowMs: 60_000 })));
    const headers = { origin: process.env.APP_URL ?? FIXTURE_ORIGIN, 'x-forwarded-for': '203.0.113.9' };
    expect((await stop(code, headers)).status).toBe(429);
    expect((await person(id)).sms_opted_out_at).toBeNull();
    expect((await stop(code, { ...headers, 'x-forwarded-for': '203.0.113.10' })).status).toBe(200);
    expect((await person(id)).sms_opted_out_at).not.toBeNull();
  });

  it('an erased contact leaves no link, and its code answers like any other; a merged one stops the contact that was kept', async () => {
    const gone = await contact(YES), goneCode = await link(gone);
    await runContactErasure(a.accountId, { contactId: gone, requestedBy: a.users.admin.userId });
    expect(await q('SELECT 1 FROM sms_opt_out_links WHERE code=$1', [goneCode])).toEqual([]);
    expect(await stop(goneCode)).toEqual(OK);

    const keep = await contact(YES), merged = await contact({ ...YES, phone: '' });
    const codes = [await link(keep), await link(merged)];
    await mergeContacts({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' } as Parameters<typeof mergeContacts>[0], keep, merged);
    expect((await q('SELECT code FROM sms_opt_out_links WHERE contact_id=$1', [keep])).map((r) => r.code).sort()).toEqual([...codes].sort());
    expect(await stop(codes[1])).toEqual(OK);
    expect((await person(keep)).sms_opted_out_at).not.toBeNull();
  });

  describe('a stop at the moment of a merge is never lost', () => {
    const merge = (keep: string, merged: string) => mergeContacts({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' } as Parameters<typeof mergeContacts>[0], keep, merged);
    /** Two contacts of which the kept one has the lower id: a merge locks it first. */
    const two = async () => { const ids = [await contact({ ...YES, phone: '' }), await contact({ ...YES, phone: '' })].sort(); return { keep: ids[0], merged: ids[1] }; };
    const waiting = async (n: number) => vi.waitFor(async () =>
      expect((await q<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'"))[0].n).toBe(n), { timeout: 10_000, interval: 50 });
    /** Holds the lock on a contact while `work` runs. */
    const holding = async (id: string, work: () => Promise<void>) => {
      const client = await fixtureOwnerPool().connect();
      try { await client.query('BEGIN'); await client.query('SELECT 1 FROM contacts WHERE id=$1 FOR UPDATE', [id]); await work(); } finally { await client.query('COMMIT'); client.release(); }
    };

    it('the button is pressed while the contact is being merged away: the kept one is stopped', async () => {
      const { keep, merged } = await two(), code = await link(merged);
      let merging: Promise<unknown> = Promise.resolve(), stopping: Promise<unknown> = Promise.resolve();
      await holding(merged, async () => { merging = merge(keep, merged); await waiting(1); stopping = stop(code); await waiting(2); });
      await merging;
      expect(await stopping).toEqual(OK);
      expect((await person(keep)).sms_opted_out_at).not.toBeNull();
      expect((await q('SELECT used_at FROM sms_opt_out_links WHERE code=$1', [code]))[0].used_at).not.toBeNull();
    });

    it('a stop recorded just before the merge gets the contact goes over to the kept one', async () => {
      const { keep, merged } = await two(), code = await link(merged);
      let merging: Promise<unknown> = Promise.resolve();
      await holding(keep, async () => { merging = merge(keep, merged); await waiting(1); expect(await stop(code)).toEqual(OK); });
      await merging;
      expect((await person(keep)).sms_opted_out_at).not.toBeNull();
    });

    it('the provider answers "opted out" after the contact was merged away: the kept one is stopped', async () => {
      const { keep, merged } = await two(), phone = `9196${String(Date.now()).slice(-8)}`;
      await q('UPDATE contacts SET phone=$2 WHERE id=$1', [merged, phone]);
      h.safeFetch.mockImplementation(async () => {
        await merge(keep, merged);
        return { ok: true, status: 200, body: JSON.stringify({ SMSMessage: { Sid: 'sidx', Status: 'failed', DetailedStatusCode: 23020 } }) };
      });
      const message = await queued(merged, 'promotional');
      expect(await sendAt('12:00:00', message)).toBe('failed');
      expect(await row(message)).toEqual({ status: 'failed', reason_code: 'opted_out' });
      expect((await person(keep)).sms_opted_out_at).not.toBeNull();
    });

    it('takes the Instagram sender locks before the contacts, like a first message of that person: neither ends the other', async () => {
      const { keep, merged } = await two(), instagram = randomUUID();
      await q('INSERT INTO instagram_accounts(id,account_id,ig_user_id,access_token_enc) VALUES($1,$2,$3,\'x\')',
        [instagram, a.accountId, `17${Date.now()}`]);
      await q("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id) VALUES($1,$2,'instagram',$3,'5550001')", [a.accountId, merged, instagram]);
      const client = await fixtureOwnerPool().connect();
      let merging: Promise<unknown> = Promise.resolve();
      try {
        await client.query('BEGIN');
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`igsid:${instagram}:5550001`]);
        merging = merge(keep, merged);
        merging.catch(() => {});
        await waiting(1);
        // The new conversation needs a key lock on the contact.
        await client.query('SELECT 1 FROM contacts WHERE id=$1 FOR KEY SHARE', [merged]);
      } finally { await client.query('ROLLBACK'); client.release(); }
      await expect(merging).resolves.toBeTruthy();
      expect(await person(merged)).toBeUndefined();
    });

    it('a report "opted out" during a merge waits for the contact without holding the SMS row the merge moves', async () => {
      const { keep, merged } = await two(), message = await queued(merged, 'promotional'), client = await fixtureOwnerPool().connect();
      let reporting: Promise<unknown> = Promise.resolve();
      try {
        await client.query('BEGIN');
        await client.query('SELECT 1 FROM contacts WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[keep, merged]]);
        reporting = handleSmsReportJob(a.accountId, { connectionId: connection, messageId: message, providerMessageId: 'sidmerge', state: 'failed', providerCode: '23020', reason: 'opted_out' });
        reporting.catch(() => {});
        await waiting(1);
        await client.query('UPDATE sms_messages SET contact_id=$2 WHERE contact_id=$1', [merged, keep]);
        await client.query('DELETE FROM contacts WHERE id=$1', [merged]);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
      await reporting;
      expect((await person(keep)).sms_opted_out_at).not.toBeNull();
      expect(await row(message)).toEqual({ status: 'failed', reason_code: 'opted_out' });
    });

    it('a stop that cannot be saved is an error, not "Done"', async () => {
      const record = (find: () => Promise<string | null>) => smsWorkerTx(a.accountId, (tx) => recordSmsOptOut(tx, a.accountId, find, 'form'));
      await expect(record(async () => randomUUID())).rejects.toThrow(/not saved/);
      expect(await record(async () => null)).toBe(false);
    });
  });

  describe('a stop outlives the contact: deleted or erased, then imported or created again', () => {
    const phoneOf = async (id: string) => (await q<{ phone: string }>('SELECT phone FROM contacts WHERE id=$1', [id]))[0].phone;
    const kept = async (t = a) => (await q<{ n: number }>('SELECT count(*)::int AS n FROM sms_kept_opt_outs WHERE account_id=$1', [t.accountId]))[0].n;
    const remove = (id: string, t = a) => withTenant(t.users.agent.context, (tx) => tx.$executeRaw`DELETE FROM contacts WHERE id=${id}::uuid`);
    const bring = async (phone: string, t = a) => {
      vi.stubEnv('CONSENT_STATUS_V2_ENABLED', 'true');
      await importContactBatch(t.users.admin.context as Parameters<typeof importContactBatch>[0], { rows: [{ phone, smsConsent: 'yes' }], updateExisting: false });
      return (await q<{ id: string }>("SELECT id FROM contacts WHERE account_id=$1 AND phone_normalized=regexp_replace($2,'\\D','','g')", [t.accountId, phone]))[0].id;
    };

    it.each<[string, (id: string) => Promise<unknown>]>([
      ['deleted by an agent', (id) => remove(id)],
      ['erased', (id) => runContactErasure(a.accountId, { contactId: id })],
    ])('%s: the import keeps the stop, its first time and the 90 days', async (_name, away) => {
      const at = new Date(Date.now() - 10 * 86_400_000), id = await contact({ ...YES, sms_opted_out_at: at }), phone = await phoneOf(id);
      await away(id);
      expect(await person(id)).toBeUndefined();
      const again = await bring(phone);
      expect(await person(again)).toEqual({ sms_opted_in_at: expect.any(Date), sms_opted_out_at: at });
      expect((await history(again)).at(-1)).toBe('opted_out import');
      expect(await smsWorkerTx(a.accountId, (tx) => smsRefusal(tx, a.accountId, again, 'promotional'))).toBe('opted_out');
      expect((await consent('agent', again, 'opted_in')).status).toBe(409);
      // Away and back once more: still the first time.
      await away(again);
      expect((await person(await contact({ ...YES, phone }))).sms_opted_out_at).toEqual(at);
    });

    it('the same Indian number in another notation keeps the stop; a foreign number is another one', async () => {
      const ten = `97${String(Date.now()).slice(-8)}`, indian = [ten, `0${ten}`, `91${ten}`, `+91${ten}`, `+91 ${ten.slice(0, 5)}-${ten.slice(5)}`, `910${ten}`, `0091${ten}`,
        `091${ten}`, `+091${ten}`, `+0091${ten}`];
      const code = async (phone: string) => (await q<{ code: string }>("SELECT encode(sms_number_code($1,$2),'hex') AS code", [a.accountId, phone]))[0].code;
      expect(new Set(await Promise.all(indian.map(code))).size).toBe(1);
      // Written with its country code, a number of ten digits of another country (Singapore, Iraq) is not the Indian one with the same digits.
      for (const [foreign, same] of [['+6581234567', '916581234567'], ['+9647812345', '919647812345'], ['+14155550100', '914155550100'], ['006581234567', '916581234567'], ['+006581234567', '916581234567']])
        expect(await code(foreign), foreign).not.toBe(await code(same));
      expect(await code('+14155550100')).toBe(await code('14155550100'));
      for (const [before, after] of [[ten, `+91${ten}`], [`+91${ten}`, ten]]) {
        await q('DELETE FROM contacts WHERE account_id=$1', [a.accountId]);
        await q('DELETE FROM sms_kept_opt_outs WHERE account_id=$1', [a.accountId]);
        await remove(await contact({ ...YES, phone: before, sms_opted_out_at: new Date() }));
        // The import gets digits with the country code; a number without it can come from other ways of creating a contact.
        const again = after === ten ? await contact({ ...YES, phone: after }) : await bring(after.slice(1));
        expect((await person(again)).sms_opted_out_at, after).not.toBeNull();
      }
    });

    it('nor does it help to give the number to another contact, or to give the contact another number first', async () => {
      const id = await contact({ ...YES, sms_opted_out_at: new Date() }), phone = await phoneOf(id);
      await remove(id);
      const other = await contact({ ...YES, phone: '' });
      await withTenant(a.users.agent.context, (tx) => tx.$executeRaw`UPDATE contacts SET phone=${phone} WHERE id=${other}::uuid`);
      expect((await person(other)).sms_opted_out_at).not.toBeNull();
      await withTenant(a.users.agent.context, (tx) => tx.$executeRaw`UPDATE contacts SET phone='' WHERE id=${other}::uuid`);
      expect((await person(await contact({ ...YES, phone }))).sms_opted_out_at).not.toBeNull();
    });

    it('an allowed new opt-in after 90 days ends it; a contact that never stopped leaves nothing; another workspace sees nothing', async () => {
      const before = await kept(), never = await contact(YES), neverPhone = await phoneOf(never);
      await remove(never);
      expect(await kept()).toBe(before);
      expect((await person(await contact({ ...YES, phone: neverPhone }))).sms_opted_out_at).toBeNull();

      const id = await contact({ ...YES, sms_opted_out_at: new Date(Date.now() - 91 * 86_400_000) }), phone = await phoneOf(id);
      await remove(id);
      expect(await kept()).toBe(before + 1);
      expect((await person(await bring(phone, b))).sms_opted_out_at).toBeNull();
      const again = await contact({ ...YES, phone });
      expect((await consent('agent', again, 'opted_in')).status).toBe(200);
      expect(await kept()).toBe(before);
      await remove(again);
      expect((await person(await contact({ ...YES, phone }))).sms_opted_out_at).toBeNull();
    });

    it('keeps a code and a time only, not the same code in two workspaces, out of reach of the app and the worker; goes with the workspace', async () => {
      const phone = `9197${String(Date.now()).slice(-8)}`, at = new Date();
      for (const t of [a, b]) await remove(await contact({ ...YES, phone, sms_opted_out_at: at }, t), t);
      const rows = await q('SELECT * FROM sms_kept_opt_outs WHERE opted_out_at=$1', [at]);
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(Object.keys(row).sort()).toEqual(['account_id', 'number_code', 'opted_out_at']);
      expect(new Set(rows.map((r) => (r.number_code as Buffer).toString('hex'))).size).toBe(2);
      expect(JSON.stringify(rows)).not.toContain(phone);
      await expect(withTenant(a.users.owner.context, (tx) => tx.$queryRaw`SELECT 1 FROM sms_kept_opt_outs`)).rejects.toThrow(/permission denied/);
      await expect(smsWorkerTx(a.accountId, (tx) => tx.$queryRaw`SELECT 1 FROM sms_kept_opt_outs`)).rejects.toThrow(/permission denied/);

      // A whole workspace with a stopped contact and a kept stop goes at once.
      const whole = await createTenantPair({ label: 'v23bgone' }), gone = [whole.a.accountId, whole.b.accountId];
      await remove(await contact({ ...YES, sms_opted_out_at: at }, whole.a), whole.a);
      await contact({ ...YES, sms_opted_out_at: at }, whole.a);
      await q('DELETE FROM accounts WHERE id=$1', [whole.a.accountId]);
      expect(await kept(whole.a)).toBe(0);
      await cleanupTenants(gone);
    });
  });

  it('an SMS queued while its contact is being erased keeps no sealed values', async () => {
    const id = await contact();
    let erasing: Promise<unknown> = Promise.resolve(), message = '';
    await q("INSERT INTO flows(account_id,user_id,name,trigger_type) VALUES($1,$2,'erase','manual')", [a.accountId, a.users.owner.userId]);
    const [run] = await q<{ id: string }>(`INSERT INTO flow_runs(account_id,user_id,flow_id,contact_id,status,vars) SELECT account_id,user_id,id,$2,'completed','{"x":1}' FROM flows WHERE account_id=$1 AND name='erase' LIMIT 1 RETURNING id`, [a.accountId, id]);
    const client = await fixtureOwnerPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM flow_runs WHERE id=$1 FOR UPDATE', [run.id]);
      erasing = runContactErasure(a.accountId, { contactId: id });
      erasing.catch(() => {});
      await vi.waitFor(async () => expect((await q<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'"))[0].n).toBe(1), { timeout: 10_000, interval: 50 });
      message = await queued(id, 'service_implicit');
      await q("INSERT INTO jobs(type,tenant_id,payload) VALUES('sms.send',$1,$2)", [a.accountId, JSON.stringify({ messageId: message, sealed: 'secret' })]);
    } finally { await client.query('COMMIT'); client.release(); }
    await erasing;
    expect(await person(id)).toBeUndefined();
    expect((await q("SELECT payload FROM jobs WHERE payload->>'messageId'=$1", [message]))[0].payload).toEqual({ messageId: message, erased: true });
  });

  it('the provider\'s "opted out" (23020) opts the person out, by a report or by the answer to the send; "do not disturb" (23005) does not', async () => {
    const report = async (id: string, message: string, reason: string, providerCode: string) => {
      await handleSmsReportJob(a.accountId, { connectionId: connection, messageId: message, providerMessageId: 'sidreport1', state: 'failed', providerCode, reason });
      return person(id);
    };
    const out = await contact(YES), dnd = await contact(YES), direct = await contact(YES);
    expect((await report(dnd, await queued(dnd, 'promotional'), 'do_not_disturb', '23005')).sms_opted_out_at).toBeNull();
    const message = await queued(out, 'promotional');
    const first = await report(out, message, 'opted_out', '23020');
    expect(first.sms_opted_out_at).not.toBeNull();
    expect(await report(out, message, 'opted_out', '23020')).toEqual(first);
    expect(await history(out)).toEqual(['opted_in system', 'opted_out system']);
    expect(await row(message)).toEqual({ status: 'failed', reason_code: 'opted_out' });

    h.safeFetch.mockImplementation(async () => ({ ok: true, status: 200, body: JSON.stringify({ SMSMessage: { Sid: 'sidx', Status: 'failed', DetailedStatusCode: 23020 } }) }));
    expect(await sendAt('12:00:00', await queued(direct, 'promotional'))).toBe('failed');
    expect(await history(direct)).toEqual(['opted_in system', 'opted_out system']);
    // A report for a row of another workspace opts nobody out.
    const foreign = await contact(YES);
    const foreignMessage = await queued(foreign, 'promotional');
    await handleSmsReportJob(b.accountId, { connectionId: connection, messageId: foreignMessage, providerMessageId: 'sidreport2', state: 'failed', providerCode: '23020', reason: 'opted_out' });
    expect((await person(foreign)).sms_opted_out_at).toBeNull();
  });
});
