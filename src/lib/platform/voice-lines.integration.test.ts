// The console's phone lines on a real PostgreSQL (ca3-b), through the real routes with real sessions: who gets in, that only a super admin declares
// (the database asks again), that every change needs a recent MFA and a reason and is in both audit trails, that provider ids stay in the
// platform's own, and that two staff at once get an answer each and never a failure. All ids and prices are invented. Runs only against an
// isolated *test* database.
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as linesGET, POST as linesPOST } from '@/app/api/platform/voice/lines/route';
import { POST as declarationPOST } from '@/app/api/platform/voice/lines/declaration/route';
import { GET as priceGET, POST as pricePOST } from '@/app/api/platform/voice/lines/number-price/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture } from '@/test/tenancy/fixtures';
import type { PlatformVoiceLines } from '@/types/platform';

const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await fixtureOwnerPool().query(sql, args)).rows as T[];
const REASON = 'Written by a database test', LINES = '/api/platform/voice/lines';

describe.skipIf(!fixtureDatabaseUrls() || !platformUrl)('Console: phone lines on PostgreSQL (ca3-b)', { timeout: 60_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  /** The signed-in person is a member of workspace a; most lines are workspace b's. boss: an owner of the console; chief: a super admin of the staff list. */
  let boss: FixtureUser, chief: FixtureUser, billing: FixtureUser, support: FixtureUser, stranger: FixtureUser;
  const people = () => [boss, chief, billing, support, stranger];
  const send = async (route: (request: Request) => Promise<Response>, user: FixtureUser, path: string, body: unknown, options = {}) => {
    const response = await route(await signedRequest(user, 'POST', path, body, options));
    return { status: response.status, body: await response.json() };
  };
  const change = (user: FixtureUser, body: object, options = {}) => send(linesPOST, user, LINES, { reason: REASON, ...body }, options);
  const declaration = (user: FixtureUser, body: object) => send(declarationPOST, user, `${LINES}/declaration`, { reason: REASON, ...body });
  const setPrice = (user: FixtureUser, body: object) => send(pricePOST, user, `${LINES}/number-price`, { validFrom: null, reason: REASON, ...body });
  const read = async (user: FixtureUser = support) => await (await linesGET(await signedRequest(user, 'GET', LINES))).json() as PlatformVoiceLines;
  const id = (start: string) => `${start}${randomUUID().replaceAll('-', '').slice(0, 18).toUpperCase()}`;
  const request = async (t: TenantFixture, ...steps: string[]) => {
    const [row] = await q<{ id: string }>(`INSERT INTO voice_line_requests(account_id,label,legal_name,document_type,emergency_ack_at)
      VALUES($1,'Front desk','Test Traders','gst',now()) RETURNING id::text`, [t.accountId]);
    for (const step of steps) await q('UPDATE voice_line_requests SET status=$2 WHERE id=$1', [row.id, step]);
    return row.id;
  };
  const line = async (t: TenantFixture) => {
    const number = `9122${String(randomInt(1e8)).padStart(8, '0')}`;
    const [row] = await q<{ id: string }>("INSERT INTO voice_lines(account_id,label,phone_number,sip_trunk_id) VALUES($1,'Front desk',$2,$3) RETURNING id::text", [t.accountId, number, id('ST')]);
    return { id: row.id, number };
  };
  const move = (requestId: string, status: string, reasonCode: string | null = null) => ({ action: 'request', requestId, status, reasonCode });
  const link = (t: TenantFixture, subaccountId: string | null, complianceId: string | null = null) => ({ action: 'link', accountId: t.accountId, subaccountId, complianceId });
  const declare = (lineId: string, over = {}) => ({ action: 'declare', lineId, declaredOn: '2026-01-05', reference: 'REF-1', ...over });
  const trail = (t: TenantFixture) => q<{ action: string; admin_email: string; detail: Record<string, unknown> }>(
    "SELECT action, admin_email, reason, target_ref, detail FROM platform_audit_log WHERE target_account_id=$1 AND action LIKE 'voice_%' ORDER BY created_at, id", [t.accountId]);
  const tenantTrail = (t: TenantFixture) => q<{ action: string }>("SELECT * FROM audit_logs WHERE account_id=$1 AND action LIKE 'voice_line.%' ORDER BY created_at, id", [t.accountId]);

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'voicelines' }));
    ({ owner: boss, admin: billing, agent: support, viewer: stranger } = a.users);
    chief = b.users.owner;
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', boss.email);
    for (const [user, role] of [[chief, 'super_admin'], [billing, 'billing'], [support, 'support']] as const)
      await q('INSERT INTO platform_staff(email,role,added_by_email) VALUES($1,$2,$3)', [user.email.toLowerCase(), role, boss.email]);
    for (const user of people()) {
      await signedRequest(user, 'GET', '/'); // makes the session
      await q("INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,verified_at) VALUES($1,'totp','test-only',now())", [user.userId]);
    }
  }, 60_000);
  beforeEach(async () => {
    await q('UPDATE auth_sessions SET mfa_verified_at=now() WHERE user_id=ANY($1)', [people().map((user) => user.userId)]);
    await q('DELETE FROM voice_line_requests WHERE account_id=ANY($1)', [[a.accountId, b.accountId]]);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (a) {
      await q('DELETE FROM voice_rate_cards WHERE created_by_email=ANY($1)', [people().map((user) => user.email.toLowerCase())]);
      await q('DELETE FROM platform_staff WHERE added_by_email=$1', [boss.email]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });

  it('support moves requests and links, billing only sets the price, only super admins declare, and nobody else learns that it exists', async () => {
    const calls: [string, number, string, (user: FixtureUser) => Promise<{ status: number }>][] = [
      ['lines', 200, 'support', async (u) => linesGET(await signedRequest(u, 'GET', LINES))],
      // An empty change passes the door and fails on its body.
      ['change', 400, 'support', (u) => change(u, {})],
      ['declaration', 400, 'nobody', (u) => declaration(u, {})],
      ['prices', 200, 'billing', async (u) => priceGET(await signedRequest(u, 'GET', `${LINES}/number-price`))],
      ['price', 400, 'billing', (u) => setPrice(u, {})],
    ];
    for (const [name, inside, role, call] of calls) {
      const got = [];
      for (const user of people()) got.push((await call(user)).status);
      expect([name, ...got]).toEqual([name, inside, inside, role === 'billing' ? inside : 403, role === 'support' ? inside : 403, 404]);
    }
    const { id: lineId } = await line(b);
    expect(await declaration(support, declare(lineId))).toMatchObject({ status: 403, body: { code: 'platform_forbidden' } });
    expect((await change(billing, link(b, id('SA')))).body.code).toBe('platform_forbidden');
    expect(await q('SELECT 1 FROM voice_line_declarations WHERE line_id=$1', [lineId])).toEqual([]);
    expect(await trail(b)).toEqual([]);
  });

  it('changes nothing without a recent MFA, a reason or the CSRF token', async () => {
    const requestId = await request(b);
    await q("UPDATE auth_sessions SET mfa_verified_at=now() - interval '13 hours' WHERE user_id=ANY($1)", [[support.userId, boss.userId]]);
    expect(await change(support, move(requestId, 'checking'))).toMatchObject({ status: 403, body: { code: 'mfa_step_up_required' } });
    expect((await declaration(boss, declare(randomUUID()))).body.code).toBe('mfa_step_up_required');
    await q('UPDATE auth_sessions SET mfa_verified_at=now() WHERE user_id=ANY($1)', [[support.userId]]);
    expect(await change(support, { ...move(requestId, 'checking'), reason: 'short' })).toMatchObject({ status: 400, body: { code: 'reason_required' } });
    expect((await change(support, move(requestId, 'checking'), { omitCsrf: true })).status).toBe(403);
    expect(await q('SELECT status FROM voice_line_requests WHERE id=$1', [requestId])).toEqual([{ status: 'submitted' }]);
    expect(await trail(b)).toEqual([]);
  });

  it('moves a request step by step, refuses a step that is not next, and records each one twice', async () => {
    const requestId = await request(b), before = (await trail(b)).length;
    expect(await change(support, move(requestId, 'needs_customer', 'name_mismatch'))).toMatchObject({ status: 409, body: { code: 'voice_line_request_move' } });
    expect((await change(support, move(requestId, 'rejected'))).body.code).toBe('invalid_voice_line_request');
    expect((await change(support, move(requestId, 'checking'))).body).toEqual({ changed: true });
    expect((await change(support, move(requestId, 'checking'))).body).toEqual({ changed: false });
    // Two staff: one is first, the other hears that the request has moved on, or that it is already so.
    const both = await Promise.all([change(support, move(requestId, 'rejected', 'not_possible')), change(chief, move(requestId, 'needs_customer', 'name_mismatch'))]);
    expect(both[0].status).toBe(200);
    expect([200, 409]).toContain(both[1].status);
    const twice = await Promise.all([change(support, move(requestId, 'rejected', 'not_possible')), change(chief, move(requestId, 'rejected', 'not_possible'))]);
    expect(twice.map((r) => r.body)).toEqual([{ changed: false }, { changed: false }]);
    expect(await change(support, move(requestId, 'checking'))).toMatchObject({ status: 409, body: { code: 'voice_line_request_move' } });
    expect(await change(support, move(randomUUID(), 'checking'))).toMatchObject({ status: 404, body: { code: 'unknown_voice_line_request' } });
    const rows = (await trail(b)).slice(before);
    expect(rows[0]).toEqual({ action: 'voice_line.request_set', admin_email: support.email.toLowerCase(), reason: REASON, target_ref: requestId,
      detail: { before: 'submitted', after: 'checking', reason_code: null } });
    expect(rows).toHaveLength((await tenantTrail(b)).length);
    expect((await read()).requests.find((r) => r.id === requestId)).toMatchObject({ accountId: b.accountId, status: 'rejected', reasonCode: 'not_possible', legalName: 'Test Traders',
      documentType: 'gst', area: null, provider: null, closedAt: expect.stringMatching(/^\d{4}-.*Z$/) });
  });

  it('links a workspace; an id of another one is refused without its name, and provider ids stay out of the workspace\'s own log', async () => {
    const sub = id('SA'), application = id('CA');
    expect((await change(support, link(b, sub, application))).body).toEqual({ changed: true });
    expect((await change(support, link(b, sub, application))).body).toEqual({ changed: false });
    const taken = await change(support, link(a, sub));
    expect(taken).toEqual({ status: 409, body: { error: 'provider_id_in_use', code: 'provider_id_in_use' } });
    for (const [body, code, status] of [[link(b, 'short'), 'invalid_provider_id', 400], [link(b, null, application), 'invalid_provider_id', 400],
      [{ ...link(b, sub), accountId: randomUUID() }, 'unknown_account', 404]] as const) expect(await change(support, body)).toMatchObject({ status, body: { code } });
    await line(b);
    expect((await read()).lines.find((l) => l.accountId === b.accountId)!.provider).toEqual({ subaccountId: sub, complianceId: application, kycStatus: 'unknown', checkedAt: null, lastError: null });
    // The same new id for two workspaces at once: one gets it.
    const wanted = id('SA'), race = await Promise.all([change(support, link(a, wanted)), change(chief, link(b, wanted))]);
    expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(race.find((r) => r.status === 409)!.body.code).toBe('provider_id_in_use');
    expect(JSON.stringify(await trail(b))).toContain(sub);
    const own = JSON.stringify([await tenantTrail(a), await tenantTrail(b)]);
    for (const secret of [sub, application, wanted]) expect(own).not.toContain(secret);
    for (const t of [a, b]) expect((await change(support, link(t, null))).status).toBe(200);
  });

  it('a change that PostgreSQL stops because two staff swap ids answers 409, and the next try works', async () => {
    const [one, two] = [id('SA'), id('SA')];
    await change(support, link(a, one));
    await change(support, link(b, two));
    const other = await fixtureOwnerPool().connect();
    try {
      await other.query("BEGIN; SET LOCAL deadlock_timeout='30s'");
      await other.query('UPDATE voice_provider_accounts SET subaccount_id=$2 WHERE account_id=$1', [b.accountId, id('SA')]);
      const waiting = change(support, link(a, two)); // waits for the other one, who then wants this row
      await vi.waitFor(async () => expect(await q("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%crm_platform_voice_provider_link%'")).toHaveLength(1),
        { timeout: 5000, interval: 20 });
      const crossing = other.query('UPDATE voice_provider_accounts SET kyc_status=kyc_status WHERE account_id=$1', [a.accountId]);
      expect(await waiting).toEqual({ status: 409, body: { error: 'try_again', code: 'try_again' } });
      await crossing;
      await other.query('ROLLBACK');
    } finally { other.release(); }
    expect((await change(support, link(b, null))).status).toBe(200);
    expect((await change(support, link(a, two))).body).toEqual({ changed: true });
    expect((await change(support, link(a, null))).status).toBe(200);
  });

  it('an owner and a super admin of the staff list declare and withdraw; the database refuses a role that was just taken away', async () => {
    const { id: lineId, number } = await line(b), withdraw = { action: 'withdraw', lineId };
    expect(await declaration(boss, withdraw)).toMatchObject({ status: 409, body: { code: 'unknown_voice_declaration' } });
    expect(await declaration(boss, declare(lineId, { declaredOn: '2099-01-01' }))).toMatchObject({ status: 400, body: { code: 'invalid_voice_declaration' } });
    expect(await declaration(boss, declare(randomUUID()))).toMatchObject({ status: 404, body: { code: 'unknown_voice_line' } });
    const both = await Promise.all([declaration(boss, declare(lineId)), declaration(chief, declare(lineId))]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)!.body.code).toBe('voice_declaration_exists');
    const shown = (await read()).lines.find((l) => l.id === lineId)!;
    expect(shown).toMatchObject({ last4: number.slice(-4), status: 'pending', fallback: 'message', forwardAllowed: false, rentPaidTo: null, deletedAt: null,
      declaration: { declaredOn: '2026-01-05', reference: 'REF-1' } });
    expect(JSON.stringify(await read())).not.toContain(number);
    const gone = await Promise.all([declaration(boss, withdraw), declaration(chief, withdraw)]);
    expect(gone.map((r) => r.status).sort()).toEqual([200, 409]);
    // The role changes after the route asked for it: the function itself says no.
    const { platformVoiceDeclarationSet } = await import('./db');
    const as = (email: string, actorIsOwner: boolean) => platformVoiceDeclarationSet({ lineId, declared: { on: '2026-01-05', reference: 'REF-2' }, adminEmail: email, reason: REASON, actorIsOwner });
    for (const email of [support.email, billing.email, stranger.email]) await expect(as(email, false)).rejects.toMatchObject({ status: 403, code: 'platform_forbidden' });
    const actions = (await trail(b)).filter((r) => r.action.includes('decla'));
    expect(actions.map((r) => r.action)).toEqual(['voice_line.declared', 'voice_line.declaration_withdrawn']);
  });

  it('the rent price is added with its audit row, never in the past, and is not the price of a minute', async () => {
    expect((await setPrice(billing, { paise: 600, validFrom: '2020-01-01T00:00:00Z' })).body.code).toBe('voice_price_in_past');
    expect((await setPrice(billing, { paise: 100_001 })).body.code).toBe('invalid_voice_price');
    const made = await setPrice(billing, { paise: 600 });
    expect(made.status).toBe(201);
    const { prices } = await (await priceGET(await signedRequest(billing, 'GET', `${LINES}/number-price`))).json();
    expect(prices.find((p: { id: string }) => p.id === made.body.id)).toMatchObject({ paise: 600, current: true, createdByEmail: billing.email.toLowerCase() });
    expect(await q('SELECT item FROM voice_rate_cards WHERE id=$1', [made.body.id])).toEqual([{ item: 'number_month' }]);
    expect(await q("SELECT admin_email, reason FROM platform_audit_log WHERE action='voice_number_price.set' AND target_ref=$1", [made.body.id]))
      .toEqual([{ admin_email: billing.email.toLowerCase(), reason: REASON }]);
  });
});
