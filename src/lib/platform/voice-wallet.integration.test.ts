// The console's calling balance on a real PostgreSQL (ca3-a), through the real routes with real sessions: only a super admin and the
// role 'billing' reach the price, the usage and a workspace's balance, with a recent MFA and a reason; every change is in the platform's
// audit trail and in the workspace's; the same request id never books twice, also at the same moment; and a check with Razorpay adds only
// what was paid. Razorpay is replaced. The price of 600 paise is invented. Runs only against an isolated *test* database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ payments: [] as unknown[], asked: [] as string[] }));
vi.mock('@/lib/billing/razorpay-billing', async (original) => ({ ...(await original<typeof import('@/lib/billing/razorpay-billing')>()),
  getBillingProvider: () => ({ orderPayments: async (orderId: string) => { h.asked.push(orderId); return { outcome: 'ok', value: h.payments }; } }) }));

import { GET as priceGET, POST as pricePOST } from '@/app/api/platform/voice/price/route';
import { GET as usageGET } from '@/app/api/platform/voice/usage/route';
import { GET as walletGET, POST as walletPOST } from '@/app/api/platform/tenants/[id]/voice-wallet/route';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { rentRefusal } from '@/lib/voice/wallet/rent';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture } from '@/test/tenancy/fixtures';
import { setUpVoice } from '@/test/tenancy/voice';

const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await fixtureOwnerPool().query(sql, args)).rows as T[];
const REASON = 'Written by a database test';

describe.skipIf(!fixtureDatabaseUrls() || !platformUrl)('Console: calling balance on PostgreSQL (ca3-a)', { timeout: 60_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  /** The signed-in person is a member of workspace a; the money is workspace b's. */
  let boss: FixtureUser, billing: FixtureUser, support: FixtureUser, stranger: FixtureUser;
  const params = (id: string) => ({ params: Promise.resolve({ id }) });
  const url = () => `/api/platform/tenants/${b.accountId}/voice-wallet`;
  const post = async (user: FixtureUser, body: unknown, options = {}) => {
    const response = await walletPOST(await signedRequest(user, 'POST', url(), body, options), params(b.accountId));
    return { status: response.status, body: await response.json() };
  };
  const read = async (user: FixtureUser = billing) => (await walletGET(await signedRequest(user, 'GET', url()), params(b.accountId))).json();
  const setPrice = async (user: FixtureUser, body: unknown) => {
    const response = await pricePOST(await signedRequest(user, 'POST', '/api/platform/voice/price', body));
    return { status: response.status, body: await response.json() };
  };
  const credit = (over = {}) => ({ action: 'credit', paise: 60_000, requestId: randomUUID(), reason: REASON, ...over });
  const mfa = (user: FixtureUser, at: string) => q(`UPDATE auth_sessions SET mfa_verified_at=${at} WHERE user_id=$1`, [user.userId]);
  const trail = () => q('SELECT admin_email, action, reason, target_ref, detail FROM platform_audit_log WHERE target_account_id=$1 ORDER BY created_at, id', [b.accountId]);
  const tenantTrail = () => q("SELECT action, user_id, metadata->>'platform_admin_email' AS email FROM audit_logs WHERE account_id=$1 AND action LIKE 'voice_%' ORDER BY created_at, id", [b.accountId]);
  const rows = async () => Number((await q('SELECT count(*) AS n FROM voice_wallet_ledger WHERE account_id=$1', [b.accountId]))[0].n);
  const topup = async (status: 'created' | 'paid') => {
    const code = randomUUID().replaceAll('-', '').slice(0, 14);
    const [{ id }] = await q<{ id: string }>(`INSERT INTO voice_topups(account_id,credit_paise,charge_paise,status,provider_order_id,provider_payment_id,paid_at)
      VALUES($1,50000,59000,$2,$3,$4,$5) RETURNING id::text`, [b.accountId, status, `order_${code}`, status === 'paid' ? `pay_${code}` : null, status === 'paid' ? new Date() : null]);
    if (status === 'paid') await q("INSERT INTO voice_wallet_ledger(account_id,kind,amount_paise,entry_key,topup_id) VALUES($1,'topup',50000,'topup:' || $2::text,$2::uuid)", [b.accountId, id]);
    return { id, order: `order_${code}`, payment: `pay_${code}` };
  };

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'voicemoney' }));
    ({ owner: boss, admin: billing, agent: support, viewer: stranger } = a.users);
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', boss.email);
    for (const [user, role] of [[billing, 'billing'], [support, 'support']] as const)
      await q('INSERT INTO platform_staff(email,role,added_by_email) VALUES($1,$2,$3)', [user.email.toLowerCase(), role, boss.email]);
    for (const user of [boss, billing, support, stranger]) {
      await signedRequest(user, 'GET', '/'); // makes the session
      await q("INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,verified_at) VALUES($1,'totp','test-only',now())", [user.userId]);
    }
  }, 60_000);
  beforeEach(async () => {
    Object.assign(h, { payments: [], asked: [] });
    for (const user of [boss, billing, support, stranger]) await mfa(user, 'now()');
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (a) {
      const emails = [boss.email, billing.email].map((email) => email.toLowerCase());
      await q('DELETE FROM voice_rate_cards WHERE created_by_email=ANY($1)', [emails]);
      await q('DELETE FROM platform_staff WHERE added_by_email=$1', [boss.email]);
      await q('DELETE FROM billing_reconciliation_items WHERE account_id=$1', [b.accountId]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });

  it('only a super admin and billing staff get in; support is refused and nobody else learns that it exists', async () => {
    const calls: [string, (user: FixtureUser) => Promise<Response>][] = [
      ['price', async (u) => priceGET(await signedRequest(u, 'GET', '/api/platform/voice/price'))],
      ['new price', async (u) => pricePOST(await signedRequest(u, 'POST', '/api/platform/voice/price', {}))],
      ['usage', async (u) => usageGET(await signedRequest(u, 'GET', '/api/platform/voice/usage?from=2026-12-01&to=2026-12-02'))],
      ['wallet', async (u) => walletGET(await signedRequest(u, 'GET', url()), params(b.accountId))],
      ['wallet change', async (u) => walletPOST(await signedRequest(u, 'POST', url(), {}), params(b.accountId))],
    ];
    for (const [name, call] of calls) {
      // An empty change passes the door and fails on its body.
      const inside = name.includes('change') || name.includes('new') ? 400 : 200;
      expect([name, (await call(boss)).status, (await call(billing)).status, (await call(support)).status, (await call(stranger)).status])
        .toEqual([name, inside, inside, 403, 404]);
    }
    expect((await post(support, credit())).body.code).toBe('platform_forbidden');
    expect(await rows()).toBe(0);
  });

  it('changes nothing without a recent MFA, a reason or the CSRF token', async () => {
    await mfa(billing, "now() - interval '13 hours'");
    expect(await post(billing, credit())).toMatchObject({ status: 403, body: { code: 'mfa_step_up_required' } });
    expect((await setPrice(billing, { paise: 600, validFrom: null, reason: REASON })).body.code).toBe('mfa_step_up_required');
    await mfa(billing, 'now()');
    expect(await post(billing, credit({ reason: 'short' }))).toMatchObject({ status: 400, body: { code: 'reason_required' } });
    expect((await setPrice(billing, { paise: 600, validFrom: null, reason: '         ' })).body.code).toBe('reason_required');
    expect((await post(billing, credit(), { omitCsrf: true })).status).toBe(403);
    expect(await rows()).toBe(0);
    expect(await trail()).toEqual([]);
    expect(await q('SELECT 1 FROM voice_rate_cards WHERE created_by_email=$1', [billing.email.toLowerCase()])).toEqual([]);
  });

  it('a double click and a retry book once, with one row in each audit trail; the same id with other values is refused', async () => {
    const body = credit();
    const twice = await Promise.all([post(billing, body), post(billing, body)]);
    expect(twice.map((r) => r.body.changed).sort()).toEqual([false, true]);
    expect(await post(billing, body)).toEqual({ status: 200, body: { changed: false, balancePaise: 60_000, leftPaise: null } });
    expect(await post(billing, { ...body, paise: 60_001 })).toMatchObject({ status: 409, body: { code: 'wallet_request_reused' } });
    expect(await rows()).toBe(1);
    expect(await trail()).toEqual([expect.objectContaining({ admin_email: billing.email.toLowerCase(), action: 'voice_wallet.credit', reason: REASON,
      detail: { paise: 60_000, topup_id: null, request_id: body.requestId } })]);
    expect(await tenantTrail()).toEqual([{ action: 'voice_wallet.credit', user_id: null, email: billing.email.toLowerCase() }]);
    expect((await post(billing, { ...credit(), action: 'correction', fromCredit: false, paise: 60_001 })).body.code).toBe('wallet_balance_too_low');
    expect((await post(boss, { ...credit(), action: 'correction', fromCredit: true, paise: 1 })).body).toEqual({ changed: true, balancePaise: 59_999, leftPaise: null });
    // The person's own workspace is untouched.
    expect(await q('SELECT 1 FROM voice_wallet_ledger WHERE account_id=$1', [a.accountId])).toEqual([]);
  });

  it('a refund takes at most what is left of its top-up; the balance, history and top-ups read back as numbers', async () => {
    const paid = await topup('paid');
    const refund = (paise: number) => ({ action: 'refund', paise, topupId: paid.id, requestId: randomUUID(), reason: REASON });
    expect((await post(billing, refund(50_100))).body.code).toBe('wallet_refund_too_high');
    expect((await post(billing, refund(20_000))).body).toEqual({ changed: true, balancePaise: 89_999, leftPaise: 30_000 });
    expect((await post(billing, refund(30_100))).body.code).toBe('wallet_refund_too_high');
    expect((await post(billing, { ...refund(100), topupId: randomUUID() })).body.code).toBe('unknown_topup');
    // Spend the paid money: the balance that is left is the free credit from before.
    expect((await post(billing, { action: 'correction', fromCredit: false, paise: 30_000, requestId: randomUUID(), reason: REASON })).status).toBe(200);
    expect((await read()).topups[0].refundablePaise).toBe(0);
    expect(await post(billing, refund(100))).toMatchObject({ status: 409, body: { code: 'wallet_refund_free_credit' } });
    expect((await post(billing, credit({ paise: 10_000_001 }))).body.code).toBe('credit_too_high');
    const wallet = await read();
    expect(wallet).toMatchObject({ creditMaxPaise: 10_000_000, balancePaise: 59_999, heldPaise: 0, openHolds: 0, dailyCapPaise: null, monthlyCapPaise: null, matches: true });
    expect(wallet.entries.map((e: { kind: string; paise: number }) => [e.kind, e.paise])).toEqual([['correction', -30_000], ['refund', -20_000], ['topup', 50_000], ['correction', -1], ['credit', 60_000]]);
    expect(wallet.topups).toEqual([expect.objectContaining({ id: paid.id, creditPaise: 50_000, chargePaise: 59_000, refundablePaise: 0, status: 'paid', orderId: paid.order, paymentId: paid.payment })]);
    expect((await walletGET(await signedRequest(billing, 'GET', url()), params(randomUUID()))).status).toBe(404);
  });

  it('"Check with Razorpay" adds a payment that was missed, once, and leaves a trace also when nothing was paid', async () => {
    const open = await topup('created'), before = (await read()).balancePaise;
    const check = () => post(billing, { action: 'check', topupId: open.id, reason: REASON });
    expect((await check()).body).toEqual({ result: 'not_paid', secondPayments: [] });
    h.payments = [{ id: open.payment, amountMinor: 59_000, refundedMinor: 0, currency: 'INR', captured: true }];
    h.payments.push({ ...h.payments[0] as object, id: `${open.payment}x` });
    expect((await check()).body).toEqual({ result: 'credited', secondPayments: [`${open.payment}x`] });
    expect((await check()).body).toEqual({ result: 'already_credited', secondPayments: [`${open.payment}x`] });
    expect(h.asked).toEqual([open.order, open.order, open.order]);
    expect((await read()).balancePaise).toBe(before + 50_000);
    expect((await trail()).filter((r) => r.action === 'voice_topup.checked')).toEqual(Array(3).fill(
      expect.objectContaining({ admin_email: billing.email.toLowerCase(), reason: REASON, target_ref: open.id })));
    // Each answer is recorded too.
    expect((await trail()).filter((r) => r.action === 'voice_topup.check_result').map((r) => r.detail)).toEqual([{ result: 'not_paid', second_payments: [] },
      { result: 'credited', second_payments: [`${open.payment}x`] }, { result: 'already_credited', second_payments: [`${open.payment}x`] }]);
    expect(await post(billing, { action: 'check', topupId: randomUUID(), reason: REASON })).toMatchObject({ status: 404, body: { code: 'unknown_topup' } });
  });

  it('a price is added with its audit row, now or later but never earlier; the usage report answers per day of India time', async () => {
    expect((await setPrice(billing, { paise: 600, validFrom: '2020-01-01T00:00:00Z', reason: REASON })).body.code).toBe('voice_price_in_past');
    expect((await setPrice(billing, { paise: 100_001, validFrom: null, reason: REASON })).body.code).toBe('invalid_voice_price');
    const now = await setPrice(billing, { paise: 600, validFrom: null, reason: REASON });
    const later = await setPrice(boss, { paise: 601, validFrom: '2099-01-01T00:00:00+05:30', reason: REASON });
    expect([now.status, later.status]).toEqual([201, 201]);
    const { prices } = await (await priceGET(await signedRequest(billing, 'GET', '/api/platform/voice/price'))).json();
    expect(prices.find((p: { id: string }) => p.id === now.body.id)).toMatchObject({ paise: 600, current: true, createdByEmail: billing.email.toLowerCase() });
    expect(prices.find((p: { id: string }) => p.id === later.body.id)).toMatchObject({ paise: 601, current: false, validFrom: '2098-12-31T18:30:00.000Z' });
    expect(await q("SELECT admin_email, reason, (detail->>'paise')::int AS paise FROM platform_audit_log WHERE action='voice_price.set' AND target_ref=$1", [now.body.id]))
      .toEqual([{ admin_email: billing.email.toLowerCase(), reason: REASON, paise: 600 }]);

    await q(`INSERT INTO voice_calls(account_id,channel,direction,status,remote_phone,livekit_call_id,max_call_seconds,started_at,answered_at,ended_at,duration_seconds,provider_confirmed_at)
      SELECT $1,'pstn','inbound',s,'919000000000',gen_random_uuid()::text,300,t,CASE s WHEN 'completed' THEN t END,t + interval '61 seconds',61,t FROM (VALUES('completed'),('missed')) v(s),
      (SELECT '2019-03-02T18:30:00Z'::timestamptz AS t) x`, [b.accountId]);
    const { days } = await (await usageGET(await signedRequest(billing, 'GET', '/api/platform/voice/usage?from=2019-03-02&to=2019-03-03'))).json();
    expect(days.map((d: { day: string; calls: number }) => [d.day, d.calls])).toEqual([['2019-03-02', 0], ['2019-03-03', 2]]);
    expect(days[1]).toMatchObject({ chargeableCalls: 1, chargeableSeconds: 61, unpricedCalls: 1, costPaise: 0, notCharged: { missed: 1 }, chargedPaise: 0 });
  });

  it('ca3-b: a credit pays the line that waits for its rent at once, and its callers reach the AI again', async () => {
    const t = await setUpVoice(b);
    for (const [name, value] of Object.entries({ AI_ENABLED: 'true', VOICE_AGENT_ENABLED: 'true', VOICE_WALLET_ENABLED: 'true', VOICE_LINES_ENABLED: 'true' })) vi.stubEnv(name, value);
    for (const [item, paise] of [['pstn_minute', 600], ['number_month', 5_000]] as const)
      await q("INSERT INTO voice_rate_cards(item, paise, valid_from, created_by_email) VALUES($1, $2, now() - interval '60 days', $3)", [item, paise, boss.email.toLowerCase()]);
    await q("UPDATE voice_lines SET rent_paid_to = (now() AT TIME ZONE 'Asia/Kolkata')::date - 20 WHERE id = $1", [t.lineId]);
    const balance = async () => Number((await q<{ balance_paise: string }>('SELECT balance_paise FROM voice_wallets WHERE account_id=$1', [b.accountId]))[0]?.balance_paise ?? 0);
    const refusal = () => withTenant({ accountId: b.accountId, role: 'owner' }, (tx) => rentRefusal(tx, b.accountId, t.lineId), getWorkerPrisma());
    expect(await refusal()).toBe('rent_due');
    const body = credit(), before = await balance();
    for (let time = 0; time < 2; time += 1) expect((await post(billing, body)).status).toBe(200);
    const jobs = await q<Job & { dedupe_key: string }>("DELETE FROM jobs WHERE type = 'voice.rent' AND tenant_id = $1 RETURNING *", [b.accountId]);
    expect(jobs.map((job) => job.dedupe_key)).toEqual([`voice-rent:staff:${body.requestId}`]);
    for (const job of jobs) await handleJob(job);
    expect(await refusal()).toBeNull();
    expect(await balance()).toBe(before + 55_000);
  });
});
