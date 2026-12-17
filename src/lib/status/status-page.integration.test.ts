/// <reference types="vite/client" />
// The status page on PostgreSQL (migrations 20270224100000 and 20270224100010): drafts stay private, every console write is
// versioned and audited, only the named roles reach anything, subscribing is double opt-in and cannot be repeated quickly, and
// each incident email goes out once whatever fails on the way.
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { discardIncident, listIncidents, postIncidentUpdate, publishIncident, saveIncident, type IncidentDraft } from '@/lib/platform/status-page';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import type { PlatformAdmin } from '@/types/platform';
import type { StatusMail } from './emails';
import { runStatusNotify, sendStatusConfirmEmail, StatusEmailDeferredError } from './jobs';
import { componentHistory } from './model';
import { bannerIncident, healthHint, loadPublicStatus, resetPublicStatusForTests } from './public';
import { confirm, subscribe, unsubscribe } from './subscribers';

const databases = fixtureDatabaseUrls();
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
const pool = () => fixtureOwnerPool();
const tag = randomUUID().slice(0, 8);
const ops: PlatformAdmin = { userId: randomUUID(), sessionId: randomUUID(), email: `status-${tag}@bodhinox.test`, role: 'super_admin', owner: true, accountId: randomUUID() };
const draft = (over: Partial<IncidentDraft> = {}): IncidentDraft => ({
  title: `Slow sends ${tag}`, components: ['whatsapp', 'api'], impact: 'degraded', startedAt: new Date(Date.now() - 3_600_000), body: 'We are looking into it.\nMore soon.', ...over,
});
const follow = (version: number, over = {}) => ({ version, phase: 'monitoring' as const, impact: 'degraded' as const, components: ['whatsapp' as const], body: 'A fix is in place.', notify: false, ...over });
const address = (name: string) => `${name}-${tag}@example.test`;
const smtpError = (code: string, command = 'CONN', responseCode?: number) => Object.assign(new Error('smtp said something'), { code, command, responseCode });

/** A mail server on a local port that counts the messages handed to it. `drop`: closes the line after the whole message, without a reply. */
async function smtpServer(mode: 'silent' | 'drop') {
  let messages = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    if (mode === 'silent') return;
    let data = false, buffer = '';
    socket.write('220 test\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      for (;;) {
        const end = buffer.indexOf(data ? '\r\n.\r\n' : '\r\n');
        if (end < 0) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + (data ? 5 : 2));
        if (data) { messages += 1; socket.destroy(); return; }
        data = /^DATA/i.test(line);
        socket.write(data ? '354 go\r\n' : /^QUIT/i.test(line) ? '221 bye\r\n' : '250 ok\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `smtp://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    messages: () => messages,
    close: async () => { for (const s of sockets) s.destroy(); await new Promise((resolve) => server.close(resolve)); },
  };
}

const visible = async () => {
  resetPublicStatusForTests();
  const status = await loadPublicStatus();
  if (status.unavailable) throw new Error('status not readable');
  return status.incidents.filter((i) => i.title.includes(tag));
};
const subscriber = async (email: string) => (await pool().query('SELECT * FROM status_subscribers WHERE email=$1', [email])).rows[0];
async function confirmed(...names: string[]) {
  for (const name of names) {
    await subscribe({ email: address(name), locale: 'en' });
    await confirm((await subscriber(address(name))).id);
  }
}
/** Draft and publish with emails; the id of the emailed update. */
async function announce() {
  const saved = await saveIncident(ops, draft());
  return (await publishIncident(ops, saved.id, { version: saved.version, notify: true })).updates[0].id;
}
const deliveries = async (updateId: string) => Object.fromEntries((await pool().query(
  'SELECT s.email, d.status FROM status_deliveries d JOIN status_subscribers s ON s.id=d.subscriber_id WHERE d.update_id=$1', [updateId]))
  .rows.map((r) => [r.email.split(`-${tag}`)[0], r.status]));
const jobsFor = async (type: string, key: string, id: string) => (await pool().query('SELECT id, payload, tenant_id FROM jobs WHERE type=$1 AND payload->>$2=$3 ORDER BY run_at', [type, key, id])).rows;

describe.skipIf(!databases || !platformUrl)('status page on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  const mails: StatusMail[] = [];
  const send = async (mail: StatusMail) => { mails.push(mail); };
  const notify = (updateId: string, options: Partial<Parameters<typeof runStatusNotify>[2]> = {}) =>
    runStatusNotify({ updateId }, () => undefined, { jobId: randomUUID(), mailer: { send }, ...options });

  async function clean() {
    await pool().query("DELETE FROM jobs WHERE type IN ('status.notify','status.confirm_email')");
    await pool().query('DELETE FROM status_incidents WHERE created_by_email=$1', [ops.email]);
    await pool().query('DELETE FROM status_subscribers WHERE email LIKE $1', [`%-${tag}@example.test`]);
  }
  beforeAll(async () => { pair = await createTenantPair({ label: 'status' }); }, 60_000);
  beforeEach(async () => {
    vi.stubEnv('APP_URL', 'https://app.example.test'); vi.stubEnv('STATUS_PAGE_ENABLED', 'true'); vi.stubEnv('STATUS_PAGE_URL', '');
    vi.stubEnv('SMTP_URL', 'smtp://127.0.0.1:1'); vi.stubEnv('AUTH_EMAIL_FROM', 'status@example.test');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    mails.length = 0;
    await clean();
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    await clean();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('takes an incident from draft to resolved, showing it only once published, with one audit row per write', async () => {
    const before = (await pool().query('SELECT count(*)::int AS n FROM platform_audit_log WHERE admin_email=$1', [ops.email])).rows[0].n;
    let i = await saveIncident(ops, draft());
    expect(i).toMatchObject({ publishedAt: null, phase: 'investigating', version: 1 });
    expect(await visible()).toEqual([]);
    i = await saveIncident(ops, draft({ title: `Sends are down ${tag}`, impact: 'major_outage' }), { id: i.id, version: i.version });
    expect(i.updates).toHaveLength(1);
    i = await publishIncident(ops, i.id, { version: i.version, notify: false });
    expect(await visible()).toMatchObject([{ title: `Sends are down ${tag}`, impact: 'major_outage', resolvedAt: null }]);
    i = await postIncidentUpdate(ops, i.id, follow(i.version));
    i = await postIncidentUpdate(ops, i.id, follow(i.version, { phase: 'resolved', body: 'Fixed.' }));
    const [shown] = await visible();
    expect(shown).toMatchObject({ phase: 'resolved', impact: 'degraded', worstImpact: 'major_outage', components: ['whatsapp'] });
    expect(shown.updates.map((u) => u.body)).toEqual(['Fixed.', 'A fix is in place.', 'We are looking into it.\nMore soon.']);
    const audit = (await pool().query('SELECT action, target_ref, reason, detail FROM platform_audit_log WHERE admin_email=$1 ORDER BY created_at OFFSET $2', [ops.email, before])).rows;
    // The part dropped by the second update keeps its outage in the history.
    expect(componentHistory('api', [shown]).filter((d) => d.impact).map((d) => d.impact)).toContain('major_outage');
    expect(shown.updates.map((u) => [u.impact, u.components])).toEqual([['degraded', ['whatsapp']], ['degraded', ['whatsapp']], ['major_outage', ['api', 'whatsapp']]]);
    expect(audit.map((r) => r.action)).toEqual(['status_incident.drafted', 'status_incident.edited', 'status_incident.published', 'status_incident.updated', 'status_incident.updated']);
    expect(audit.every((r) => r.target_ref === i.id)).toBe(true);
    expect(JSON.stringify(audit.map((r) => r.detail))).not.toContain('Fixed.');
  });

  it('refuses a stale version, a second publish, posts on a draft or a resolved incident, and discarding a published one', async () => {
    const a = await saveIncident(ops, draft());
    await expect(postIncidentUpdate(ops, a.id, follow(1))).rejects.toMatchObject({ status: 409, code: 'incident_not_open' });
    await expect(publishIncident(ops, a.id, { version: 2, notify: false })).rejects.toMatchObject({ status: 409, code: 'stale_version' });
    const b = await publishIncident(ops, a.id, { version: 1, notify: false });
    await expect(publishIncident(ops, a.id, { version: 1, notify: true })).rejects.toMatchObject({ code: 'stale_version' });
    await expect(publishIncident(ops, a.id, { version: b.version, notify: true })).rejects.toMatchObject({ code: 'incident_not_draft' });
    await expect(saveIncident(ops, draft(), { id: a.id, version: b.version })).rejects.toMatchObject({ code: 'incident_not_draft' });
    await expect(discardIncident(ops, a.id, b.version)).rejects.toMatchObject({ code: 'incident_not_draft' });
    const c = await postIncidentUpdate(ops, a.id, follow(b.version, { phase: 'resolved' }));
    await expect(postIncidentUpdate(ops, a.id, follow(c.version))).rejects.toMatchObject({ code: 'incident_not_open' });
    await expect(discardIncident(ops, randomUUID(), 1)).rejects.toMatchObject({ status: 404, code: 'unknown_incident' });
    const d = await saveIncident(ops, draft());
    await discardIncident(ops, d.id, 1);
    expect((await listIncidents()).incidents.some((i) => i.id === d.id)).toBe(false);
  });

  it('refuses bad parts, impact, dates and text in the database itself', async () => {
    const bad = [{ components: ['billing'] }, { components: [] }, { impact: 'none' }, { title: 'ab' }, { title: 'two\nlines' }, { title: 'x'.repeat(121) }, { body: ' ' },
      { body: 'y'.repeat(1001) }, { body: 'bell\u0007' }, { startedAt: new Date(Date.now() + 3_600_000) }, { startedAt: new Date(Date.now() - 8 * 86_400_000) }];
    for (const over of bad) await expect(saveIncident(ops, draft(over as Partial<IncidentDraft>)), JSON.stringify(over).slice(0, 60)).rejects.toMatchObject({ status: 400, code: 'invalid_incident' });
    const i = await saveIncident(ops, draft());
    const p = await publishIncident(ops, i.id, { version: 1, notify: false });
    await expect(postIncidentUpdate(ops, i.id, follow(p.version, { phase: 'done' }))).rejects.toMatchObject({ code: 'invalid_incident' });
  });

  it('gives the public no staff address, draft or subscriber, drops incidents resolved over 90 days ago and keeps open ones', async () => {
    await confirmed('reader');
    const old = await saveIncident(ops, draft({ title: `Long ago ${tag}` })), open = await saveIncident(ops, draft({ title: `Still open ${tag}` }));
    await saveIncident(ops, draft({ title: `Secret draft ${tag}` }));
    for (const i of [old, open]) await publishIncident(ops, i.id, { version: 1, notify: false });
    await postIncidentUpdate(ops, old.id, follow(2, { phase: 'resolved' }));
    await pool().query("UPDATE status_incidents SET started_at=now()-interval '100 days', resolved_at=now()-interval '91 days' WHERE id=$1", [old.id]);
    await pool().query("UPDATE status_incidents SET started_at=now()-interval '100 days' WHERE id=$1", [open.id]);
    expect((await visible()).map((i) => i.title)).toEqual([`Still open ${tag}`]);
    const app = new pg.Client({ connectionString: databases!.app });
    await app.connect();
    try {
      const raw = JSON.stringify((await app.query('SELECT status_public() AS s')).rows[0].s);
      expect(raw).not.toMatch(/bodhinox\.test|example\.test|Secret draft|created_by|subscriber|published_at/);
    } finally { await app.end(); }
  });

  it('lets each role do only its own part', async () => {
    const who = async (url: string) => { const c = new pg.Client({ connectionString: url }); await c.connect(); return c; };
    const app = await who(databases!.app), auth = await who(databases!.auth), platform = await who(platformUrl!), worker = await who(databases!.worker);
    const denied = (c: pg.Client, sql: string) => expect(c.query(sql), sql).rejects.toMatchObject({ code: '42501' });
    try {
      for (const c of [app, auth, platform]) for (const t of ['status_incidents', 'status_incident_updates', 'status_subscribers', 'status_deliveries']) {
        await denied(c, `SELECT 1 FROM ${t}`);
        await denied(c, `DELETE FROM ${t}`);
      }
      const id = randomUUID();
      const consoleCalls = ["SELECT crm_platform_status_incidents(1)", `SELECT crm_platform_status_incident_discard('a@b.c','${id}',1)`,
        `SELECT crm_platform_status_incident_publish('a@b.c','${id}',1,true)`, `SELECT crm_platform_status_incident_post('a@b.c','${id}',1,'resolved','degraded',ARRAY['app'],'x',true)`,
        "SELECT crm_platform_status_incident_save('a@b.c',NULL,NULL,'Title',ARRAY['app'],'degraded',now(),'x')"];
      const publicCalls = ['SELECT status_public()', 'SELECT status_health_hint()', "SELECT status_subscribe('a@example.test','en')", `SELECT status_confirm('${id}')`, `SELECT status_unsubscribe('${id}')`];
      for (const c of [app, auth, worker]) for (const sql of consoleCalls) await denied(c, sql);
      for (const c of [platform, auth, worker]) for (const sql of publicCalls) await denied(c, sql);
      for (const c of [app, platform, worker]) await denied(c, `SELECT crm_status_queue_emails('${id}')`);
      await denied(worker, "INSERT INTO status_subscribers(email) VALUES('x@example.test')");
      await denied(worker, "UPDATE status_subscribers SET confirmed_at=now()");
      await denied(worker, "UPDATE status_incidents SET title='changed'");
    } finally { await Promise.all([app, auth, platform, worker].map((c) => c.end())); }
    const { rows } = await pool().query(`SELECT p.proname FROM pg_proc p WHERE p.proname ~ '(^|_)status_(incident|public|health_hint|subscribe|confirm|unsubscribe|queue|impact)'
      AND p.pronamespace='public'::regnamespace AND has_function_privilege('public', p.oid, 'EXECUTE')`);
    expect(rows).toEqual([]);
  });

  it('shows members of different workspaces the same incident and nothing about each other', async () => {
    const i = await saveIncident(ops, draft({ impact: 'major_outage' }));
    await publishIncident(ops, i.id, { version: 1, notify: false });
    resetPublicStatusForTests();
    const banner = await bannerIncident();
    expect(Object.keys(banner!).sort()).toEqual(['impact', 'title', 'url']);
    const app = new pg.Client({ connectionString: databases!.app });
    await app.connect();
    try {
      const seen: string[] = [];
      for (const t of [pair.a, pair.b]) {
        await app.query('BEGIN');
        await app.query("SELECT set_config('app.account_id',$1,true), set_config('app.user_id',$2,true), set_config('app.role','owner',true)", [t.accountId, t.users.owner.userId]);
        seen.push(JSON.stringify((await app.query('SELECT status_public() AS s')).rows[0].s));
        await app.query('COMMIT');
      }
      expect(seen[0]).toBe(seen[1]);
      for (const t of [pair.a, pair.b]) expect(seen[0]).not.toContain(t.accountId);
    } finally { await app.end(); }
  });

  it('subscribes with double opt-in, without saying what it knows or sending twice in ten minutes', async () => {
    const email = address('ana');
    await Promise.all([subscribe({ email, locale: 'es' }), subscribe({ email, locale: 'es' }), subscribe({ email, locale: 'es' })]);
    const row = await subscriber(email);
    const queued = () => jobsFor('status.confirm_email', 'subscriberId', row.id);
    expect(await queued()).toMatchObject([{ tenant_id: null, payload: { subscriberId: row.id } }]);
    // Not confirmed: no incident email is even queued.
    const first = await announce();
    expect(await deliveries(first)).toEqual({});
    expect(await jobsFor('status.notify', 'updateId', first)).toEqual([]);
    await sendStatusConfirmEmail({ subscriberId: row.id }, { mailer: { send } });
    await sendStatusConfirmEmail({ subscriberId: row.id }, { mailer: { send } });
    expect(mails).toHaveLength(1);
    await pool().query("UPDATE status_subscribers SET confirm_requested_at=now()-interval '11 minutes', confirm_claimed_at=now()-interval '11 minutes' WHERE id=$1", [row.id]);
    // The job key carries the second of the request, so a later request needs a later second.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await subscribe({ email, locale: 'en' });
    expect(await queued()).toHaveLength(2);
    expect(await confirm(row.id)).toBe(true);
    expect(await confirm(row.id)).toBe(true);
    await pool().query("UPDATE status_subscribers SET confirm_requested_at=now()-interval '1 day' WHERE id=$1", [row.id]);
    await subscribe({ email, locale: 'en' });
    expect(await queued()).toHaveLength(2);
    const second = await announce();
    expect(await deliveries(second)).toEqual({ ana: 'queued' });
    await unsubscribe(row.id);
    await unsubscribe(row.id);
    expect(await deliveries(second)).toEqual({});
    expect(await confirm(row.id)).toBe(false);
    await notify(second);
    expect(mails).toHaveLength(1);
  });

  it('a confirmation that was surely not delivered is tried again, an unclear one never', async () => {
    await subscribe({ email: address('ben'), locale: 'en' });
    const { id } = await subscriber(address('ben'));
    await expect(sendStatusConfirmEmail({ subscriberId: id }, { mailer: { send: async () => { throw smtpError('EAUTH'); } } })).rejects.toBeInstanceOf(StatusEmailDeferredError);
    await sendStatusConfirmEmail({ subscriberId: id }, { mailer: { send: async (m) => { mails.push(m); throw smtpError('ECONNECTION'); } } });
    await sendStatusConfirmEmail({ subscriberId: id }, { mailer: { send } });
    expect(mails).toHaveLength(1);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toMatch(/example\.test|smtp said/);
  });

  it('queues the emails with the post: one row per confirmed subscriber and one job, or nothing at all', async () => {
    await confirmed('a', 'b');
    await subscribe({ email: address('pending'), locale: 'en' });
    const updateId = await announce();
    expect(await deliveries(updateId)).toEqual({ a: 'queued', b: 'queued' });
    expect(await jobsFor('status.notify', 'updateId', updateId)).toMatchObject([{ tenant_id: null, payload: { updateId } }]);
    const { incidents } = await listIncidents();
    const i = incidents.find((x) => x.updates[0].id === updateId)!;
    expect(i.updates[0].emails).toEqual({ queued: 2, sent: 0, unclear: 0, failed: 0, skipped: 0 });
    expect(JSON.stringify(incidents)).not.toContain('example.test');
    const count = async () => (await pool().query('SELECT count(*)::int AS n FROM status_deliveries')).rows[0].n;
    const before = await count();
    await expect(postIncidentUpdate(ops, i.id, follow(i.version - 1, { notify: true }))).rejects.toMatchObject({ code: 'stale_version' });
    await expect(postIncidentUpdate(ops, i.id, follow(i.version, { notify: true, body: '' }))).rejects.toMatchObject({ code: 'invalid_incident' });
    await postIncidentUpdate(ops, i.id, follow(i.version));
    expect(await count()).toBe(before);
  });

  it('sends each address once, also when the job runs twice or at the same time', async () => {
    await confirmed('a', 'b', 'c', 'd', 'e');
    const updateId = await announce();
    await Promise.all([notify(updateId), notify(updateId)]);
    await notify(updateId);
    expect(mails.map((m) => m.to).sort()).toEqual(['a', 'b', 'c', 'd', 'e'].map(address));
    expect(Object.values(await deliveries(updateId))).toEqual(Array(5).fill('sent'));
  });

  it('a mail server that is down or silent costs nobody anything: every row stays queued, the confirmation too', async () => {
    await confirmed('a', 'b', 'c');
    await subscribe({ email: address('new'), locale: 'en' });
    const { id } = await subscriber(address('new'));
    const updateId = await announce();
    const silent = await smtpServer('silent'), closed = await smtpServer('silent');
    await closed.close();
    try {
      // The real transport: nodemailer reports these as ESOCKET and ETIMEDOUT.
      for (const url of [closed.url, silent.url]) {
        vi.stubEnv('SMTP_URL', url);
        await expect(notify(updateId, { mailer: undefined })).rejects.toBeInstanceOf(StatusEmailDeferredError);
        await expect(sendStatusConfirmEmail({ subscriberId: id })).rejects.toBeInstanceOf(StatusEmailDeferredError);
        expect(await deliveries(updateId)).toEqual({ a: 'queued', b: 'queued', c: 'queued' });
        expect((await subscriber(address('new'))).confirm_claimed_at).toBeNull();
      }
    } finally { await silent.close(); }
    await notify(updateId);
    expect(await deliveries(updateId)).toEqual({ a: 'sent', b: 'sent', c: 'sent' });
  });

  it('a server that drops the line after the whole message gets that message once, and the run stops there', async () => {
    await confirmed('a');
    const one = await announce();
    const server = await smtpServer('drop');
    try {
      vi.stubEnv('SMTP_URL', server.url);
      await notify(one, { mailer: undefined });
      expect(await deliveries(one)).toEqual({ a: 'unclear' });
      await notify(one, { mailer: undefined });
      expect(server.messages()).toBe(1);
      await subscribe({ email: address('new'), locale: 'en' });
      const { id } = await subscriber(address('new'));
      await sendStatusConfirmEmail({ subscriberId: id });
      await sendStatusConfirmEmail({ subscriberId: id });
      expect(server.messages()).toBe(2);
      await confirmed('b', 'c');
      const two = await announce();
      await expect(notify(two, { mailer: undefined })).rejects.toBeInstanceOf(StatusEmailDeferredError);
      expect(server.messages()).toBe(3);
      expect(Object.values(await deliveries(two)).sort()).toEqual(['queued', 'queued', 'unclear']);
    } finally { await server.close(); }
  });

  it('a throttled sender or sign-in problem stops the run after one try and never uses up an address', async () => {
    await confirmed('a', 'b', 'c');
    const updateId = await announce();
    const tries: string[] = [];
    const refuse = (error: Error) => ({ mailer: { send: async (m: StatusMail) => { tries.push(m.to); throw error; } } });
    const reasons = [smtpError('EENVELOPE', 'MAIL FROM', 454), smtpError('EENVELOPE', 'DATA', 451), smtpError('EENVELOPE', 'RCPT TO', 450), smtpError('EAUTH', 'AUTH PLAIN', 535)];
    for (const [n, reason] of reasons.entries()) {
      await expect(notify(updateId, refuse(reason))).rejects.toBeInstanceOf(StatusEmailDeferredError);
      expect(tries).toHaveLength(n + 1);
    }
    // The row put back goes to the end, so each run tried another address.
    expect(new Set(tries.slice(0, 3)).size).toBe(3);
    expect((await pool().query('SELECT DISTINCT status, attempts FROM status_deliveries WHERE update_id=$1', [updateId])).rows).toEqual([{ status: 'queued', attempts: 0 }]);
    await notify(updateId);
    expect(mails).toHaveLength(3);
  });

  it('an update replaced by a newer emailed one is not sent any more, also in the middle of its list', async () => {
    await confirmed('a', 'b', 'c');
    const first = await saveIncident(ops, draft());
    let i = await publishIncident(ops, first.id, { version: first.version, notify: true });
    const older = i.updates[0].id;
    i = await postIncidentUpdate(ops, i.id, follow(i.version)); // not emailed: replaces nothing
    let posted = false;
    const result = await notify(older, { mailer: { send: async (m) => {
      mails.push(m);
      if (!posted) { posted = true; i = await postIncidentUpdate(ops, i.id, follow(i.version, { phase: 'resolved', body: 'Fixed.', notify: true })); }
    } } });
    expect(result).toMatchObject({ sent: 1, skipped: 2, more: false });
    await notify(i.updates[0].id);
    expect(mails).toHaveLength(4);
    expect(mails.slice(1).every((m) => m.text.includes('Fixed.'))).toBe(true);

    const other = await saveIncident(ops, draft());
    let j = await publishIncident(ops, other.id, { version: other.version, notify: true });
    const stale = j.updates[0].id;
    j = await postIncidentUpdate(ops, j.id, follow(j.version, { notify: true }));
    await notify(j.updates[0].id);
    mails.length = 0;
    await notify(stale);
    expect(mails).toEqual([]);
    expect(new Set(Object.values(await deliveries(stale)))).toEqual(new Set(['skipped']));
  });

  it('gives up on one refused address after three tries and emails the parts of that update, not of a later one', async () => {
    await confirmed('a');
    const updateId = await announce();
    const gone = { mailer: { send: async () => { throw smtpError('EENVELOPE', 'RCPT TO', 550); } } };
    for (let n = 0; n < 2; n++) await expect(notify(updateId, gone)).rejects.toBeInstanceOf(StatusEmailDeferredError);
    expect(await notify(updateId, gone)).toMatchObject({ failed: 1, more: false });
    expect(await deliveries(updateId)).toEqual({ a: 'failed' });

    const saved = await saveIncident(ops, draft());
    const i = await publishIncident(ops, saved.id, { version: saved.version, notify: true });
    await postIncidentUpdate(ops, i.id, follow(i.version, { components: ['shop'] }));
    await notify(i.updates[0].id);
    expect(mails[0].text).toContain('WhatsApp');
    expect(mails[0].text).not.toContain('Shop');
  });

  it('leaves a row a crash left "sending" alone and shows it as unclear', async () => {
    await confirmed('a');
    const updateId = await announce();
    await pool().query("UPDATE status_deliveries SET status='sending', updated_at=now()-interval '11 minutes' WHERE update_id=$1", [updateId]);
    await notify(updateId);
    expect(mails).toEqual([]);
    const i = (await listIncidents()).incidents.find((x) => x.updates[0].id === updateId)!;
    expect(i.updates[0].emails).toMatchObject({ unclear: 1, queued: 0 });
  });

  it('one refused address does not hold up the others', async () => {
    await confirmed('a', 'bad', 'c');
    const updateId = await announce();
    const picky = { mailer: { send: async (m: StatusMail) => { if (m.to === address('bad')) throw smtpError('EENVELOPE', 'RCPT TO', 550); mails.push(m); } } };
    await expect(notify(updateId, picky)).rejects.toBeInstanceOf(StatusEmailDeferredError);
    expect(await deliveries(updateId)).toEqual({ a: 'sent', bad: 'queued', c: 'sent' });
    expect(mails).toHaveLength(2);
  });

  it('hands what is left to a follow-up job when its time is used up', async () => {
    await confirmed('a', 'b', 'c');
    const updateId = await announce();
    expect(await notify(updateId, { budgetMs: 0 })).toMatchObject({ sent: 1, more: true });
    expect(await jobsFor('status.notify', 'updateId', updateId)).toHaveLength(2);
    await notify(updateId);
    expect(mails).toHaveLength(3);
    expect(new Set(mails.map((m) => m.to)).size).toBe(3);
  });

  it('sends nothing and marks the rows skipped when off, outside, without SMTP or a day late', async () => {
    await confirmed('a');
    await subscribe({ email: address('new'), locale: 'en' });
    const { id } = await subscriber(address('new'));
    const cases: [string, string][] = [['STATUS_PAGE_ENABLED', ''], ['STATUS_PAGE_URL', 'https://status.example.test'], ['SMTP_URL', '']];
    for (const [name, value] of cases) {
      const updateId = await announce();
      const was = process.env[name];
      vi.stubEnv(name, value);
      const job = { id: randomUUID(), type: 'status.notify', tenant_id: null, payload: { updateId }, attempts: 1, max_attempts: 8, lease_token: randomUUID() } as Job;
      await handleJob(job);
      await sendStatusConfirmEmail({ subscriberId: id }, { mailer: { send } });
      vi.stubEnv(name, was);
      expect(await deliveries(updateId), name).toEqual({ a: 'skipped' });
      await notify(updateId);
    }
    const late = await announce();
    await pool().query("UPDATE status_incident_updates SET created_at=now()-interval '25 hours' WHERE id=$1", [late]);
    await notify(late);
    expect(await deliveries(late)).toEqual({ a: 'skipped' });
    expect(mails).toEqual([]);
  });

  it('hints at slow processing only when the worker is gone or work is long overdue', async () => {
    const hint = async () => { resetPublicStatusForTests(); return healthHint(); };
    const worker = `status-${tag}`;
    const saved = (await pool().query("SELECT id, run_at FROM jobs WHERE status='pending' AND run_at <= now()")).rows;
    await pool().query("UPDATE jobs SET run_at=now()+interval '1 hour' WHERE id=ANY($1::uuid[])", [saved.map((r) => r.id)]);
    const beats = (await pool().query('SELECT worker_id, beat_at FROM worker_heartbeats')).rows;
    const key = `status-hint-${tag}`;
    try {
      await pool().query("UPDATE worker_heartbeats SET beat_at=now()-interval '1 day'");
      expect(await hint()).toBe(true);
      await pool().query('INSERT INTO worker_heartbeats(worker_id, started_at, beat_at) VALUES($1, now(), now())', [worker]);
      expect(await hint()).toBe(false);
      await pool().query("INSERT INTO jobs(type,payload,dedupe_key,run_at) VALUES('status.confirm_email','{}',$1,now()-interval '5 minutes')", [key]);
      expect(await hint()).toBe(false);
      await pool().query("UPDATE jobs SET run_at=now()-interval '16 minutes' WHERE dedupe_key=$1", [key]);
      expect(await hint()).toBe(true);
      await pool().query('DELETE FROM jobs WHERE dedupe_key=$1', [key]);
      await pool().query("UPDATE worker_heartbeats SET beat_at=now()-interval '6 minutes' WHERE worker_id=$1", [worker]);
      expect(await hint()).toBe(true);
    } finally {
      await pool().query('DELETE FROM jobs WHERE dedupe_key=$1', [key]);
      await pool().query('DELETE FROM worker_heartbeats WHERE worker_id=$1', [worker]);
      for (const b of beats) await pool().query('UPDATE worker_heartbeats SET beat_at=$2 WHERE worker_id=$1', [b.worker_id, b.beat_at]);
      for (const j of saved) await pool().query('UPDATE jobs SET run_at=$2 WHERE id=$1', [j.id, j.run_at]);
    }
  });

  it('the hourly clean-up removes addresses never confirmed and old send records, whatever the switch says', async () => {
    vi.stubEnv('STATUS_PAGE_ENABLED', '');
    await confirmed('stays');
    await subscribe({ email: address('fresh'), locale: 'en' });
    await subscribe({ email: address('forgotten'), locale: 'en' });
    await pool().query("UPDATE status_subscribers SET confirm_requested_at=now()-interval '8 days' WHERE email=ANY($1)", [[address('forgotten'), address('stays')]]);
    const old = await announce(), recent = await announce();
    await pool().query("UPDATE status_deliveries SET created_at=now()-interval '91 days' WHERE update_id=$1", [old]);
    await runDataRetentionSweep();
    expect(await subscriber(address('forgotten'))).toBeUndefined();
    expect(await subscriber(address('fresh'))).toBeDefined();
    expect(await subscriber(address('stays'))).toBeDefined();
    expect(await deliveries(old)).toEqual({});
    expect(await deliveries(recent)).toEqual({ stays: 'queued' });
  });
});
