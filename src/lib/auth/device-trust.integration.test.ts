// v1.4-p on PostgreSQL (identity role): new-device alerts, "Approve new devices" and the emailed links.
// Only the mail transport is fake; the database, its roles and its row policies are real.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mail = vi.hoisted(() => ({ sent: [] as { to: string; subject: string; text: string }[], fail: false }));
vi.mock('./email', async (original) => ({
  ...(await original<typeof import('./email')>()),
  sendAuthEmail: async (message: { to: string; subject: string; text: string }) => {
    if (mail.fail) throw new Error('smtp down');
    mail.sent.push(message);
  },
}));
import { disconnectDatabases } from '@/lib/db/prisma';
import { loadApproveNewDevices, saveApproveNewDevices } from '@/lib/account/security-settings';
import { leaveAccount } from '@/lib/repositories/memberships';
import { StagingSendRefusedError } from '@/lib/runtime/staging-guard';
import { cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { deleteMyAccount } from './account-deletion';
import { hashToken, randomToken } from './csrf';
import {
  approveDevice, blockDevice, deviceLinkStatus, markDeviceApproved, sendDeviceAlertEmail, type AlertSender, type SignInClient,
} from './device-trust';
import { listDeviceSessions } from './device-sessions';
import { hashPassword } from './password';
import { issueSession, login, resetPassword, switchTenant } from './service';
import type { AuthContext } from './session';

const password = 'A-long-test-password-42';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36';
const client = (deviceToken: string | null = null): SignInClient => ({ userAgent: CHROME, ip: '203.0.113.9', country: 'IN', deviceToken });

describe.skipIf(!fixtureDatabaseUrls())('[v1.4-p] device trust on a real database', { timeout: 120_000 }, () => {
  let t: TenantPair;
  const users: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  /** A verified person from long ago, in workspace A (first) and B. */
  async function person(): Promise<{ id: string; email: string }> {
    const id = randomUUID(), email = `${id}@example.invalid`;
    users.push(id);
    await query(`INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at,created_at)
      VALUES($1,$2,'Device person',$3,now()-interval '90 days',now()-interval '90 days')`, [id, email, await hashPassword(password)]);
    await query("INSERT INTO account_memberships(account_id,user_id,role,created_at) VALUES($1,$3,'agent',now()-interval '1 day'),($2,$3,'agent',now())", [t.a.accountId, t.b.accountId, id]);
    return { id, email };
  }
  const signIn = (p: { email: string }, deviceToken: string | null = null, accountId?: string) =>
    login({ email: p.email, password, accountId }, { userAgent: CHROME, ip: '203.0.113.9', client: client(deviceToken) });
  const approval = (accountId: string, on: boolean) =>
    saveApproveNewDevices({ accountId, userId: (accountId === t.a.accountId ? t.a : t.b).users.owner.userId, role: 'owner' }, on);
  const jobs = (userId: string) => query(`SELECT j.payload,j.tenant_id FROM jobs j JOIN auth_known_devices d ON d.id::text=j.payload->>'deviceId'
    WHERE j.type='auth.device_alert_email' AND d.user_id=$1 ORDER BY j.created_at`, [userId]);
  const devices = (userId: string) => query('SELECT * FROM auth_known_devices WHERE user_id=$1 ORDER BY first_seen_at', [userId]);
  const count = async (table: string, userId: string) => (await query(`SELECT count(*)::int AS n FROM ${table} WHERE user_id=$1`, [userId]))[0].n;
  const link = (text: string, purpose: string) => text.match(new RegExp(`token=([A-Za-z0-9_-]{43})&purpose=${purpose}`))![1];
  const context = (userId: string, sessionId: string, accountId = t.a.accountId) => ({ userId, accountId, sessionId, role: 'agent' }) as AuthContext;

  beforeAll(async () => {
    t = await createTenantPair({ label: 'device' });
    await ensureFixtureAuthEnv();
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('LOGIN_DEVICE_ALERTS_ENABLED', 'true');
    vi.stubEnv('SMTP_URL', 'smtp://device.integration.invalid');
    vi.stubEnv('AUTH_EMAIL_FROM', 'crm@example.invalid');
    mail.sent = [];
    mail.fail = false;
    await query('DELETE FROM account_security_settings WHERE account_id = ANY($1::uuid[])', [[t.a.accountId, t.b.accountId]]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (t) {
      await query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[t.a.accountId, t.b.accountId]]);
      await cleanupTenants([t.a.accountId, t.b.accountId]);
    }
    if (users.length) {
      await query('DELETE FROM audit_logs WHERE user_id = ANY($1::uuid[])', [users]);
      await query('DELETE FROM accounts WHERE owner_user_id = ANY($1::uuid[])', [users]);
      await query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [users]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('a new device signs in at once, is stored by its hash and queues one alert; a known one queues none', async () => {
    const p = await person();
    const first = await signIn(p);
    expect(first.deviceToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [device] = await devices(p.id);
    expect(device).toMatchObject({ device_hash: hashToken(first.deviceToken!), user_agent: CHROME, approved_at: null, alert_claimed_at: null });
    expect((await query('SELECT host(ip) AS ip,country,device_id FROM auth_sessions WHERE id=$1', [first.sessionId]))[0])
      .toEqual({ ip: '203.0.113.9', country: 'IN', device_id: device.id });
    expect(await jobs(p.id)).toEqual([{ payload: { deviceId: device.id, sessionId: first.sessionId }, tenant_id: t.a.accountId }]);
    expect(await listDeviceSessions({ userId: p.id, sessionId: first.sessionId })).toMatchObject([{ ip: '203.0.113.9', country: 'IN', browser: 'Chrome' }]);

    const send = vi.fn<AlertSender>(async () => undefined);
    expect(await sendDeviceAlertEmail(t.a.accountId, { deviceId: device.id, sessionId: first.sessionId }, { send })).toBe('sent');
    expect(send.mock.calls[0][0].to).toBe(p.email);
    expect(send.mock.calls[0][0].text).toContain('203.0.113.9');
    const again = await signIn(p, first.deviceToken);
    expect(again.deviceToken).toBe(first.deviceToken);
    expect(await jobs(p.id)).toHaveLength(1);
    expect(await devices(p.id)).toHaveLength(1);
    // Another browser, or a made-up token, is another device.
    await signIn(p, randomToken());
    expect(await jobs(p.id)).toHaveLength(2);
  });

  it('a queue that is down does not stop the sign-in, and the next one queues the alert', async () => {
    const p = await person();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const queue = await import('@/lib/jobs/queue');
    const down = vi.spyOn(queue, 'enqueueJob').mockRejectedValueOnce(new Error(`no jobs for ${p.email}`));
    const first = await signIn(p);
    expect(down).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith('[auth] device alert not queued', 'Error');
    expect(JSON.stringify(errors.mock.calls)).not.toContain(p.email);
    expect(await jobs(p.id)).toHaveLength(0);
    await signIn(p, first.deviceToken);
    expect(await jobs(p.id)).toHaveLength(1);
  });

  it('the first sign-in right after signing up sends nothing', async () => {
    const p = await person();
    await query('UPDATE auth_users SET created_at=now(),email_verified_at=now() WHERE id=$1', [p.id]);
    await signIn(p);
    expect(await jobs(p.id)).toHaveLength(0);
    await signIn(p);
    expect(await jobs(p.id)).toHaveLength(1);
  });

  it('claims before sending: a provably refused send is retried with a new link, an unclear one never', async () => {
    const p = await person();
    const { sessionId } = await signIn(p);
    const [device] = await devices(p.id);
    const payload = { deviceId: device.id, sessionId };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let claimedDuringSend: unknown = null, firstLink = '';
    await expect(sendDeviceAlertEmail(t.a.accountId, payload, { send: async ({ text }) => {
      claimedDuringSend = (await devices(p.id))[0].alert_claimed_at;
      firstLink = link(text, 'device_block');
      throw Object.assign(new Error(`login refused for ${p.email}`), { code: 'EAUTH' });
    } })).rejects.toMatchObject({ name: 'DeviceAlertDeferredError' });
    expect(claimedDuringSend).toBeInstanceOf(Date);
    expect((await devices(p.id))[0]).toMatchObject({ alert_claimed_at: null, alert_unclear_at: null });
    expect(await deviceLinkStatus(firstLink)).toEqual({ valid: false });

    // The line was lost, maybe after the whole email was handed over (fix-c): marked, its link works, never sent again.
    let unclearLink = '';
    expect(await sendDeviceAlertEmail(t.a.accountId, payload, { send: async ({ text }) => {
      unclearLink = link(text, 'device_block');
      throw Object.assign(new Error(`closed for ${p.email}`), { code: 'ECONNECTION' });
    } })).toBe('unclear');
    expect((await devices(p.id))[0]).toMatchObject({ alert_claimed_at: expect.any(Date), alert_unclear_at: expect.any(Date) });
    expect(await deviceLinkStatus(unclearLink)).toMatchObject({ valid: true, action: 'block' });
    const send = vi.fn<AlertSender>(async () => undefined);
    expect(await sendDeviceAlertEmail(t.a.accountId, payload, { send })).toBe('skipped');
    expect(send).not.toHaveBeenCalled();
    expect(JSON.stringify(errors.mock.calls)).not.toMatch(/example\.invalid|203\.0\.113/);
  });

  it('claims nothing and makes no link while the mail server does not answer (fix-c)', async () => {
    const p = await person();
    const { sessionId } = await signIn(p);
    const [device] = await devices(p.id);
    const payload = { deviceId: device.id, sessionId };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const send = vi.fn<AlertSender>(async () => undefined);
    const check = async () => { throw Object.assign(new Error(`no answer for ${p.email}`), { code: 'ECONNECTION' }); };
    await expect(sendDeviceAlertEmail(t.a.accountId, payload, { send, check })).rejects.toMatchObject({ name: 'DeviceAlertDeferredError' });
    expect(send).not.toHaveBeenCalled();
    expect((await devices(p.id))[0]).toMatchObject({ alert_claimed_at: null, alert_unclear_at: null });
    expect(await query("SELECT 1 FROM auth_verifications WHERE user_id=$1 AND purpose='device_block'", [p.id])).toEqual([]);
    expect(JSON.stringify(errors.mock.calls)).not.toMatch(/example\.invalid|203\.0\.113/);
    expect(await sendDeviceAlertEmail(t.a.accountId, payload, { send })).toBe('sent');
  });

  it('checks the real mail server by default: nothing listening means nothing claimed (fix-c)', async () => {
    const p = await person();
    const { sessionId } = await signIn(p);
    const [device] = await devices(p.id);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubEnv('SMTP_URL', 'smtp://127.0.0.1:1');
    await expect(sendDeviceAlertEmail(t.a.accountId, { deviceId: device.id, sessionId })).rejects.toMatchObject({ name: 'DeviceAlertDeferredError' });
    // The check failed, not a send: a refused send would log 'device alert email failed'.
    expect(errors.mock.calls).toEqual([['[auth] device alert mail server check failed', { code: 'ESOCKET' }]]);
    expect((await devices(p.id))[0]).toMatchObject({ alert_claimed_at: null, alert_unclear_at: null });
    expect(await query("SELECT 1 FROM auth_verifications WHERE user_id=$1 AND purpose='device_block'", [p.id])).toEqual([]);
  });

  it('a staging refusal is neither unclear nor sent again (fix-c)', async () => {
    const p = await person();
    const { sessionId } = await signIn(p);
    const [device] = await devices(p.id);
    const payload = { deviceId: device.id, sessionId };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await sendDeviceAlertEmail(t.a.accountId, payload, { send: async () => { throw new StagingSendRefusedError('email'); } })).toBe('skipped');
    expect((await devices(p.id))[0]).toMatchObject({ alert_claimed_at: expect.any(Date), alert_unclear_at: null });
    const send = vi.fn<AlertSender>(async () => undefined);
    expect(await sendDeviceAlertEmail(t.a.accountId, payload, { send })).toBe('skipped');
    expect(send).not.toHaveBeenCalled();
  });

  it('sends at most five alerts a day to one person; the next one stays owed', async () => {
    const p = await person();
    const send = vi.fn<AlertSender>(async () => undefined);
    const alertFor = async (session: { sessionId: string; deviceToken?: string }) => {
      const device = (await devices(p.id)).find((row) => row.device_hash === hashToken(session.deviceToken!));
      return sendDeviceAlertEmail(t.a.accountId, { deviceId: device.id, sessionId: session.sessionId }, { send });
    };
    // A send that provably failed does not use up the limit.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const first = await signIn(p);
    send.mockRejectedValueOnce(Object.assign(new Error('refused'), { code: 'EAUTH' }));
    await expect(alertFor(first)).rejects.toMatchObject({ name: 'DeviceAlertDeferredError' });
    expect(await alertFor(first)).toBe('sent');
    for (let i = 0; i < 4; i++) expect(await alertFor(await signIn(p))).toBe('sent');
    const sixth = await signIn(p);
    expect(await alertFor(sixth)).toBe('skipped');
    expect(send).toHaveBeenCalledTimes(6); // five sent, one refused
    await query("UPDATE auth_verifications SET expires_at=now()-interval '1 second' WHERE user_id=$1", [p.id]);
    expect(await alertFor(await signIn(p, sixth.deviceToken))).toBe('sent');
  });

  it('a database error before the send leaves the alert owed', async () => {
    const p = await person();
    const { sessionId } = await signIn(p);
    const [device] = await devices(p.id);
    const payload = { deviceId: device.id, sessionId };
    const send = vi.fn<AlertSender>(async () => undefined);
    const { getAuthPrisma } = await import('@/lib/db/prisma');
    const down = vi.spyOn(getAuthPrisma(), '$queryRaw').mockRejectedValueOnce(new Error('connection lost'));
    await expect(sendDeviceAlertEmail(t.a.accountId, payload, { send })).rejects.toThrow('connection lost');
    down.mockRestore();
    expect(send).not.toHaveBeenCalled();
    expect(await sendDeviceAlertEmail(t.a.accountId, payload, { send })).toBe('sent');
  });

  it('keeps 50 unapproved devices without a session; approved ones and ones in use stay', async () => {
    const p = await person();
    const inUse = await signIn(p);
    await query(`INSERT INTO auth_known_devices(user_id,device_hash,last_seen_at,approved_at)
      SELECT $1,repeat('0',40)||n,now()-n*interval '1 hour',CASE WHEN n=60 THEN now() END FROM generate_series(1,60) n`, [p.id]);
    await query("UPDATE auth_known_devices SET last_seen_at=now()-interval '100 days' WHERE user_id=$1 AND device_hash=$2", [p.id, hashToken(inUse.deviceToken!)]);
    await signIn(p);
    const hashes = (await devices(p.id)).map((row) => row.device_hash);
    expect(hashes).toHaveLength(52); // 49 idle and the new one, the approved one, the one in use
    expect(hashes).toEqual(expect.arrayContaining([hashToken(inUse.deviceToken!), `${'0'.repeat(40)}60`, `${'0'.repeat(40)}49`]));
    expect(hashes).not.toContain(`${'0'.repeat(40)}50`);
  });

  it('with approval on, no session exists until the emailed link is confirmed; then the same browser signs in', async () => {
    const p = await person();
    await approval(t.a.accountId, true);
    const refused = await signIn(p).catch((error) => error);
    expect(refused).toMatchObject({ status: 403, code: 'device_approval_required' });
    expect(await count('auth_sessions', p.id)).toBe(0);
    expect((await query('SELECT count(*)::int AS n FROM auth_refresh_tokens r LEFT JOIN auth_sessions s ON s.id=r.session_id WHERE s.id IS NULL'))[0].n).toBe(0);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toBe(p.email);
    const approve = link(mail.sent[0].text, 'device_approve'), block = link(mail.sent[0].text, 'device_block');
    const tokens = await query('SELECT purpose,token_hash,metadata,expires_at FROM auth_verifications WHERE user_id=$1 ORDER BY purpose', [p.id]);
    expect(tokens.map((row) => [row.purpose, row.token_hash])).toEqual([['device_approve', hashToken(approve)], ['device_block', hashToken(block)]]);
    expect(tokens[0].expires_at.getTime() - Date.now()).toBeLessThanOrEqual(10 * 60_000);
    expect(JSON.stringify(tokens)).not.toContain('203.0.113');

    // Reading the link changes nothing, and the block link cannot approve.
    expect(await deviceLinkStatus(approve)).toMatchObject({ valid: true, action: 'approve', browser: 'Chrome', os: 'Windows', country: 'IN' });
    await expect(approveDevice(block, null)).rejects.toMatchObject({ code: 'link_invalid' });
    await expect(signIn(p, refused.deviceToken)).rejects.toMatchObject({ code: 'device_approval_required' });
    // Asking again replaced the first approve link.
    await expect(approveDevice(approve, null)).rejects.toMatchObject({ code: 'link_invalid' });
    const second = link(mail.sent[1].text, 'device_approve');
    await approveDevice(second, '203.0.113.9');
    await expect(approveDevice(second, null)).rejects.toMatchObject({ code: 'link_invalid' });
    expect((await signIn(p, refused.deviceToken)).sessionId).toBeTruthy();
    await expect(signIn(p, randomToken())).rejects.toMatchObject({ code: 'device_approval_required' });
    expect(await jobs(p.id)).toHaveLength(0);
    expect((await query(`SELECT action,account_id,host(ip) AS ip FROM audit_logs WHERE user_id=$1 AND action LIKE 'auth.device%' ORDER BY created_at,id`, [p.id])).slice(0, 3))
      .toEqual(['auth.device_approval_requested', 'auth.device_approval_requested', 'auth.device_approved'].map((action) => ({ action, account_id: t.a.accountId, ip: '203.0.113.9' })));
  });

  it('an approve link past its 10 minutes is refused, and a failed or limited email changes no answer', async () => {
    const p = await person();
    await approval(t.a.accountId, true);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { deviceToken } = await signIn(p).catch((error) => error);
    await query("UPDATE auth_verifications SET expires_at=now()-interval '1 second' WHERE user_id=$1 AND purpose='device_approve'", [p.id]);
    const expired = link(mail.sent[0].text, 'device_approve');
    expect(await deviceLinkStatus(expired)).toEqual({ valid: false });
    await expect(approveDevice(expired, null)).rejects.toMatchObject({ code: 'link_invalid' });
    mail.fail = true;
    await expect(signIn(p, deviceToken)).rejects.toMatchObject({ code: 'device_approval_required' });
    mail.fail = false;
    for (let i = 0; i < 5; i++) await expect(signIn(p, deviceToken)).rejects.toMatchObject({ code: 'device_approval_required' });
    expect(mail.sent).toHaveLength(4); // five attempts an hour reach the mail server; one of them failed
    expect(errors).toHaveBeenCalledWith('[auth] device approval email not sent', 'rate_limited');
    expect(JSON.stringify(errors.mock.calls)).not.toMatch(/example\.invalid|203\.0\.113/);
  });

  it('"this wasn’t me" ends every session, cancels the password and gives a working reset link', async () => {
    const p = await person();
    const stranger = await signIn(p), mine = await signIn(p);
    const device = (await devices(p.id)).find((row) => row.device_hash === hashToken(stranger.deviceToken!));
    let text = '';
    await sendDeviceAlertEmail(t.a.accountId, { deviceId: device.id, sessionId: stranger.sessionId }, { send: async (message) => { text = message.text; } });
    const token = link(text, 'device_block');
    const reset = await blockDevice(token, '203.0.113.9');
    expect((await query('SELECT count(*)::int AS n FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL', [p.id]))[0].n).toBe(0);
    await expect(signIn(p, mine.deviceToken)).rejects.toMatchObject({ status: 401 });
    await expect(blockDevice(token, null)).rejects.toMatchObject({ code: 'link_invalid' });
    expect((await query("SELECT account_id FROM audit_logs WHERE user_id=$1 AND action='auth.device_blocked'", [p.id])).map((row) => row.account_id).sort())
      .toEqual([t.a.accountId, t.b.accountId].sort());

    const replacement = 'Another-long-password-43';
    await resetPassword(reset, replacement);
    const before = (await jobs(p.id)).length;
    // The blocked browser counts as new again, even with the right password.
    await login({ email: p.email, password: replacement }, { client: client(stranger.deviceToken) });
    expect(await jobs(p.id)).toHaveLength(before + 1);
  });

  it('switching or leaving into a workspace that approves devices is refused on an unapproved one', async () => {
    const p = await person();
    const session = await signIn(p);
    await approval(t.b.accountId, true);
    const here = context(p.id, session.sessionId);
    await expect(switchTenant(here, t.b.accountId, '203.0.113.9')).rejects.toMatchObject({ status: 403, code: 'device_approval_required' });
    expect(mail.sent).toHaveLength(1);
    await expect(leaveAccount(here)).rejects.toMatchObject({ code: 'device_approval_required' });
    expect((await query('SELECT account_id FROM auth_sessions WHERE id=$1', [session.sessionId]))[0].account_id).toBe(t.a.accountId);
    expect(await count('account_memberships', p.id)).toBe(2);
    await approveDevice(link(mail.sent[0].text, 'device_approve'), null);
    await switchTenant(here, t.b.accountId);
    expect((await query('SELECT account_id FROM auth_sessions WHERE id=$1', [session.sessionId]))[0].account_id).toBe(t.b.accountId);

    // A session from before the switch has no device: sign in again, no email to wait for.
    const old = await person();
    const { sessionId } = await issueSession(old.id, { method: 'password' });
    await expect(switchTenant(context(old.id, sessionId), t.b.accountId)).rejects.toMatchObject({ code: 'device_approval_required' });
    expect(mail.sent).toHaveLength(1);
  });

  it('the owner’s own device stays approved, and only that workspace’s owner can change the setting', async () => {
    const p = await person();
    const session = await signIn(p);
    await approval(t.a.accountId, true);
    expect(await markDeviceApproved(session.sessionId)).toBe(true);
    expect((await signIn(p, session.deviceToken)).sessionId).toBeTruthy();
    // A session from before the switch names no device: nothing is approved, also none of the person's other devices.
    await query('UPDATE auth_known_devices SET approved_at=NULL WHERE user_id=$1', [p.id]);
    expect(await markDeviceApproved((await issueSession(p.id, { method: 'password' })).sessionId)).toBe(false);
    expect(await query('SELECT 1 FROM auth_known_devices WHERE user_id=$1 AND approved_at IS NOT NULL', [p.id])).toEqual([]);

    const as = (w: 'a' | 'b', role: 'owner' | 'admin') => ({ accountId: t[w].accountId, userId: t[w].users[role].userId, role });
    expect(await loadApproveNewDevices(as('a', 'admin'))).toBe(true);
    expect(await loadApproveNewDevices(as('b', 'owner'))).toBe(false);
    await expect(saveApproveNewDevices(as('a', 'admin'), false)).rejects.toThrow();
    await saveApproveNewDevices(as('b', 'owner'), false);
    expect(await loadApproveNewDevices(as('a', 'owner'))).toBe(true);
    expect((await query("SELECT metadata,user_id FROM audit_logs WHERE account_id=$1 AND action='account.security_settings_updated' ORDER BY created_at DESC,id LIMIT 1", [t.a.accountId]))[0])
      .toEqual({ metadata: { approve_new_devices: true }, user_id: t.a.users.owner.userId });
  });

  it('with the switch off, sign-in and switching ignore devices and the setting, and a queued alert ends quietly', async () => {
    const p = await person();
    const before = await signIn(p);
    const [device] = await devices(p.id);
    await approval(t.a.accountId, true);
    await approval(t.b.accountId, true);
    vi.stubEnv('LOGIN_DEVICE_ALERTS_ENABLED', '');
    const session = await signIn(p, randomToken());
    expect(session).not.toHaveProperty('deviceToken');
    expect((await query('SELECT ip,country,device_id FROM auth_sessions WHERE id=$1', [session.sessionId]))[0]).toEqual({ ip: null, country: null, device_id: null });
    await switchTenant(context(p.id, session.sessionId), t.b.accountId);
    expect(await devices(p.id)).toHaveLength(1);
    expect(await jobs(p.id)).toHaveLength(1);
    expect(mail.sent).toEqual([]);
    const send = vi.fn<AlertSender>(async () => undefined);
    expect(await sendDeviceAlertEmail(t.a.accountId, { deviceId: device.id, sessionId: before.sessionId }, { send })).toBe('skipped');
    expect(send).not.toHaveBeenCalled();
    const [listed] = (await listDeviceSessions({ userId: p.id, sessionId: before.sessionId })).filter((row) => row.id === before.sessionId);
    expect(Object.keys(listed).sort()).toEqual(['browser', 'createdAt', 'current', 'device', 'id', 'lastUsedAt', 'location', 'os']);
  });

  it('deleting the account forgets its devices', async () => {
    const p = await person();
    const { sessionId } = await signIn(p);
    await deleteMyAccount(context(p.id, sessionId), { password });
    expect(await devices(p.id)).toEqual([]);
  });
});
