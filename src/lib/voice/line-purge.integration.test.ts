// ca3-b on PostgreSQL through the real worker role, route and jobs: a workspace with phone lines is deleted. Calls stop at once, a deletion that is
// cancelled gives everything back, and the erasure takes the names and numbers of the customer but leaves staff one item for each number that may still
// be rented. The phone company is the fake; every id, name, number and price is invented.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelWorkspaceDeletion } from '@/lib/account/deletion';
import type { AuthContext } from '@/lib/auth/session';
import { istDay } from '@/lib/billing/reconciliation';
import { disconnectDatabases } from '@/lib/db/prisma';
import { runWorkspacePurge } from '@/lib/privacy/workspace-purge';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { inboundBody, postVoice, q, resetVoice, setUpVoice, VOICE_TEST_SECRET, type VoiceTenant } from '@/test/tenancy/voice';
import { runVoiceLineCheck } from './line-check';
import { cancelLineRequest } from './line-requests';
import { activateVoiceLine, addRequestedVoiceLine, pauseVoiceLine } from './lines';
import { fakeProvider, type FakeProvider } from './telephony/fake-provider';
import { runVoiceRent } from './wallet/rent';
import { settleWallet } from './wallet/settle';

const RENT = 5_000, STAFF = `purge-${randomUUID().slice(0, 8)}@example.invalid`, REASON = 'Written by a database test';
const LEGAL_NAME = 'Asha Traders Private Limited', LABEL = 'Reception of Asha', STAFF_PHONE = `9198${String(randomInt(1e8)).padStart(8, '0')}`;
const day = (days: number) => istDay(new Date(Date.now() + days * 86_400_000));
const newId = (start: string) => `${start}${randomUUID().replaceAll('-', '').slice(0, 18).toUpperCase()}`;
const newNumber = () => `9122${String(randomInt(1e8)).padStart(8, '0')}`;

/** An open transaction of another connection. Rolled back at the end, unless the work committed it. */
async function meanwhile<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await fixtureOwnerPool().connect();
  try {
    await db.query('BEGIN');
    return await work(db);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
}
const lockWaits = (atLeast: number) => vi.waitFor(async () => {
  expect((await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).length).toBeGreaterThanOrEqual(atLeast);
}, { timeout: 4_000, interval: 20 });

describe.skipIf(!fixtureDatabaseUrls())('deleting a workspace that has phone lines, on PostgreSQL (ca3-b)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant, plivo: FakeProvider, logged: string[];
  const accounts = () => [a.accountId, b.accountId];

  async function link(t: TenantFixture) {
    const sub = newId('SA'), application = newId('CA');
    await q('SELECT crm_platform_voice_provider_link($1, $2, $3, $4, $5)', [t.accountId, sub, application, STAFF, REASON]);
    await q("UPDATE voice_provider_accounts SET kyc_status = 'accepted' WHERE account_id = $1", [t.accountId]);
    plivo.applications.set(`${sub}/${application}`, 'accepted');
    return { sub, application };
  }
  async function request(t: TenantFixture, ...steps: string[]) {
    const [row] = await q<{ id: string }>(`INSERT INTO voice_line_requests(account_id, label, legal_name, document_type, emergency_ack_at)
      VALUES($1, $2, $3, 'gst', now()) RETURNING id::text`, [t.accountId, LABEL, LEGAL_NAME]);
    for (const step of steps) await q('UPDATE voice_line_requests SET status = $2 WHERE id = $1', [row.id, step]);
    return row.id;
  }
  async function newLine(t: VoiceTenant, status: string, over: { number?: string; removedDaysAgo?: number; released?: boolean; paidTo?: string } = {}) {
    const number = over.number ?? newNumber();
    const [row] = await q<{ id: string }>(`INSERT INTO voice_lines(account_id, label, phone_number, sip_trunk_id, status, agent_id, fallback, forward_number, forward_allowed_number,
        deleted_at, provider_released_at, rent_paid_to)
      VALUES($1, $2, $3, $4, $5, $6, 'forward', $7, $7, now() - make_interval(days => $8), CASE WHEN $9 THEN now() END, $10::date) RETURNING id::text`,
    [t.accountId, LABEL, number, `ST_${randomBytes(6).toString('hex')}`, status, t.agentId, STAFF_PHONE, over.removedDaysAgo ?? null, over.released ?? false, over.paidTo ?? null]);
    return { id: row.id, number };
  }
  const credit = (t: TenantFixture, paise: number) => q("SELECT crm_platform_voice_wallet_entry($1, 'credit', $2, NULL, $3, $4, $5)", [t.accountId, paise, randomUUID(), STAFF, REASON]);
  const closing = (t: TenantFixture, due: boolean) => q(`INSERT INTO account_lifecycle(account_id, status, deletion_requested_at, purge_after)
    VALUES($1, 'closing', now() - interval '1 hour', now() + make_interval(days => $2))`, [t.accountId, due ? -1 : 30]);
  const purge = (t: TenantFixture) => runWorkspacePurge(t.accountId, { WORKSPACE_PURGE_ENABLED: 'true' });
  const check = (t: TenantFixture) => runVoiceLineCheck(t.accountId, () => {}, plivo);
  /** The items of an erased workspace: nothing but their detail says whose they were. */
  const left = async (t: TenantFixture) => Object.fromEntries((await q<{ source_ref: string; account_id: string | null; status: string; detail: Record<string, unknown> }>(
    "SELECT source_ref, account_id, status, detail FROM billing_reconciliation_items WHERE kind = 'line_left' AND detail->>'workspace_id' = $1", [t.accountId]))
    .map(({ source_ref, ...item }) => [source_ref, item]));
  /** Every row of a workspace in the voice tables, whatever tables there are. */
  async function voiceRows(t: TenantFixture) {
    const tables = await q<{ name: string }>(`SELECT table_name AS name FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'account_id' AND table_name LIKE 'voice\\_%' ORDER BY 1`);
    expect(tables.map((table) => table.name)).toEqual(expect.arrayContaining(['voice_lines', 'voice_line_requests', 'voice_provider_accounts', 'voice_line_declarations', 'voice_wallet_ledger']));
    const rows: Record<string, unknown[]> = {};
    for (const { name } of tables) {
      const found = await q(`SELECT to_jsonb(x) AS row FROM ${name} x WHERE account_id = $1 ORDER BY to_jsonb(x)::text`, [t.accountId]);
      if (found.length) rows[name] = found;
    }
    return rows;
  }
  const ring = async (t: VoiceTenant) => {
    const { status, body } = await postVoice('inbound', inboundBody(t));
    return { status, error: body.error, fallback: body.fallback?.mode ?? null };
  };

  beforeEach(async () => {
    plivo = fakeProvider(); logged = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map((arg) => arg instanceof Error ? `${arg.stack}` : JSON.stringify(arg)).join(' ')); });
    for (const [name, value] of Object.entries({
      VOICE_INTERNAL_SECRET: VOICE_TEST_SECRET, VOICE_INTERNAL_SECRET_NEXT: '', VOICE_AGENT_ENABLED: 'true', AI_ENABLED: 'true', VOICE_WALLET_ENABLED: 'true', VOICE_LINES_ENABLED: 'true',
      VOICE_MAX_LIVE_CALLS: '500', VOICE_MAX_LIVE_CALLS_PER_WORKSPACE: '500',
    })) vi.stubEnv(name, value);
    const pair = await createTenantPair({ label: 'voicelinepurge' });
    [a, b] = [await setUpVoice(pair.a), await setUpVoice(pair.b)];
    await resetVoice([a, b]);
    await q('SELECT crm_platform_voice_price_set(600, NULL, $1, $2)', [STAFF, REASON]);
    await q("INSERT INTO voice_rate_cards(item, paise, valid_from, created_by_email) VALUES('number_month', $1, now() - interval '90 days', $2)", [RENT, STAFF]);
  }, 60_000);
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const text of [LEGAL_NAME, LABEL, STAFF_PHONE, a.number]) expect(logged.join('\n')).not.toContain(text);
    await q('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]);
    await q("DELETE FROM billing_reconciliation_items WHERE account_id = ANY($1::uuid[]) OR source_ref = ANY($1::uuid[]::text[])", [accounts()]);
    await q('DELETE FROM workspace_purges WHERE account_id = ANY($1::uuid[])', [accounts()]);
    await cleanupTenants(accounts());
  });
  afterAll(async () => { await closeFixture(); await disconnectDatabases(); });

  it('leaves one item for each number that may still be rented and one for the sub-account, also with the switch off, and nothing about the customer', async () => {
    const { sub, application } = await link(a);
    const again = newNumber();
    const lines = {
      active: { id: a.lineId, number: a.number }, paused: await newLine(a, 'paused', { paidTo: day(-10) }), pending: await newLine(a, 'pending'),
      removed: await newLine(a, 'paused', { removedDaysAgo: 2 }), again: await newLine(a, 'paused', { number: again }),
    };
    // Removed and added again, twice: one number. And one that is given back.
    const before = [await newLine(a, 'paused', { number: again, removedDaysAgo: 9 }), await newLine(a, 'paused', { number: again, removedDaysAgo: 5 })];
    const twice = newNumber();
    await newLine(a, 'paused', { number: twice, removedDaysAgo: 9 });
    const last = await newLine(a, 'paused', { number: twice, removedDaysAgo: 4 });
    const released = await newLine(a, 'paused', { removedDaysAgo: 5, released: true });
    await q('SELECT crm_platform_voice_declaration_set($1, $2::date, $3, false, $4, $5, true)', [a.lineId, day(0), 'REF-1', STAFF, REASON]);
    // One month is paid, one is not, and a call holds money.
    await q('UPDATE voice_lines SET rent_paid_to = $2::date WHERE id = $1', [a.lineId, day(0)]);
    await credit(a, RENT + 700);
    await runVoiceRent(a.accountId);
    expect(await q("SELECT 1 FROM voice_wallet_ledger WHERE account_id = $1 AND kind = 'rent'", [a.accountId])).toHaveLength(1);
    await q('INSERT INTO voice_wallet_holds(account_id, call_id, amount_paise, paise_per_minute, max_seconds) VALUES($1, $2, 600, 600, 60)', [a.accountId, randomUUID()]);
    await request(a, 'checking', 'approved');
    // The other workspace has the same things.
    await link(b); await newLine(b, 'paused'); await newLine(b, 'paused', { removedDaysAgo: 2 }); await request(b, 'checking'); await credit(b, 900);
    const other = await voiceRows(b);
    expect(Object.keys(other).length).toBeGreaterThanOrEqual(6);

    await closing(a, true);
    vi.stubEnv('VOICE_LINES_ENABLED', '');
    expect(await purge(a)).toMatchObject({ state: 'purged' });

    const items = await left(a);
    expect(Object.keys(items).sort()).toEqual([...Object.values(lines).map((line) => `${line.id}:purged`), `${last.id}:purged`, `${a.accountId}:purged`].sort());
    for (const line of [...before, released]) expect(items).not.toHaveProperty([`${line.id}:purged`]);
    for (const line of [...Object.values(lines), last]) expect(items[`${line.id}:purged`]).toMatchObject({ account_id: null, status: 'open', detail: {
      reason: 'purged', place: 'not_read', line_id: line.id, workspace_id: a.accountId, subaccount_id: sub, trunk_id: expect.stringMatching(/^ST_/), last4: line.number.slice(-4),
      used_by_another_workspace: false, to_do: expect.stringContaining('Check in the Plivo console') } });
    expect(items[`${a.accountId}:purged`]).toMatchObject({ account_id: null, status: 'open', detail: { reason: 'purged', subaccount_id: sub, compliance_id: application } });
    // The money is an item too, with what was held.
    expect(await q("SELECT detail->>'balance_paise' AS paise FROM billing_reconciliation_items WHERE kind = 'wallet_left' AND source_ref = $1", [a.accountId])).toEqual([{ paise: '700' }]);

    expect(await voiceRows(a)).toEqual({});
    // What is kept about it, in the items and the audit rows, names no person and no whole number.
    const kept = JSON.stringify(await q(`SELECT to_jsonb(x) AS row FROM billing_reconciliation_items x WHERE detail::text LIKE '%' || $1::text || '%'
      UNION ALL SELECT to_jsonb(p) FROM platform_audit_log p WHERE target_account_id = $1::text::uuid UNION ALL SELECT to_jsonb(l) FROM audit_logs l WHERE to_jsonb(l)::text LIKE '%' || $1::text || '%'`, [a.accountId]));
    for (const text of [LEGAL_NAME, LABEL, STAFF_PHONE, ...Object.values(lines).map((line) => line.number), twice]) expect(kept).not.toContain(text);
    expect(await voiceRows(b)).toEqual(other);
    expect(await left(b)).toEqual({});
    expect(plivo.asked).toEqual([]);
  });

  it('warns about a number that another workspace has now, without saying which one', async () => {
    const old = await newLine(a, 'paused', { number: b.number, removedDaysAgo: 2 });
    await closing(a, true);
    await purge(a);
    const { detail } = (await left(a))[`${old.id}:purged`];
    expect(detail).toMatchObject({ used_by_another_workspace: true, to_do: expect.stringMatching(/^Do NOT give this number back/) });
    expect(JSON.stringify(detail)).not.toContain(b.accountId);
  });

  it('tells staff about a linked sub-account without a line, and nothing when there is neither', async () => {
    await q('DELETE FROM voice_lines WHERE account_id = ANY($1::uuid[])', [accounts()]);
    await link(a);
    await request(a, 'checking', 'approved');
    await closing(a, true); await closing(b, true);
    await purge(a); await purge(b);
    expect(Object.keys(await left(a))).toEqual([`${a.accountId}:purged`]);
    expect(await left(b)).toEqual({});
  });

  it('an item of the deletion that staff have closed does not swallow the last one', async () => {
    await closing(a, false);
    await check(a);
    const [early] = Object.keys(await left(a));
    expect(early).toMatch(new RegExp(`^${a.lineId}:closing:`));
    await q("UPDATE billing_reconciliation_items SET status = 'resolved', resolved_at = now(), resolved_by_email = $2, resolution_note = 'x' WHERE account_id = $1", [a.accountId, STAFF]);
    await q("UPDATE account_lifecycle SET purge_after = now() - interval '1 minute' WHERE account_id = $1", [a.accountId]);
    await purge(a);
    const items = await left(a);
    expect([items[early].status, items[`${a.lineId}:purged`].status]).toEqual(['resolved', 'open']);
  });

  it('an erasure that breaks off leaves everything as it was, and can be done again, once', async () => {
    await link(a);
    await request(a, 'checking');
    await credit(a, 700);
    await closing(a, true);
    const before = await voiceRows(a);
    await q('REVOKE EXECUTE ON FUNCTION crm_workspace_purge_finish(uuid, jsonb, integer) FROM bodhinox_worker');
    try {
      await expect(purge(a)).rejects.toThrow();
    } finally {
      await q('GRANT EXECUTE ON FUNCTION crm_workspace_purge_finish(uuid, jsonb, integer) TO bodhinox_worker');
    }
    expect(await voiceRows(a)).toEqual(before);
    expect(await left(a)).toEqual({});
    expect(await purge(a)).toMatchObject({ state: 'purged' });
    const items = await left(a);
    expect(Object.keys(items)).toHaveLength(2);
    expect(await purge(a)).toEqual({ state: 'skipped', reason: 'not_found' });
    expect(await left(a)).toEqual(items);
  });

  it('calls stop at once and no number is asked for; a cancelled deletion gives all of it back', async () => {
    await link(a);
    const open = await request(a, 'checking'), stage = async () => (await q<{ status: string }>('SELECT status FROM voice_line_requests WHERE id = $1', [open]))[0].status;
    const paused = await newLine(a, 'paused');
    await credit(a, 100_000);
    const lines = () => q('SELECT to_jsonb(l) - \'updated_at\' AS row FROM voice_lines l WHERE account_id = $1 ORDER BY id', [a.accountId]);
    const before = await lines();
    expect(await ring(a)).toMatchObject({ status: 200 });

    await closing(a, false);
    expect(await ring(a)).toEqual({ status: 409, error: 'workspace_suspended', fallback: null });
    // Also a paused line whose staff phone was tested.
    const [{ phone, trunk }] = await q<{ phone: string; trunk: string }>('SELECT phone_number AS phone, sip_trunk_id AS trunk FROM voice_lines WHERE id = $1', [paused.id]);
    expect(await ring({ ...a, number: phone, trunk })).toMatchObject({ status: 409, fallback: null });
    await check(a);
    expect(await stage()).toBe('checking');
    expect(await purge(a)).toEqual({ state: 'skipped', reason: 'not_due' });
    expect(await lines()).toEqual(before);

    const { owner } = a.users;
    await cancelWorkspaceDeletion({ accountId: a.accountId, userId: owner.userId, role: 'owner' } as AuthContext);
    expect(await ring(a)).toMatchObject({ status: 200 });
    await check(a);
    expect(await stage()).toBe('approved');
    expect(await lines()).toEqual(before);
    expect(Object.values(await left(a)).map((item) => item.detail.place)).toEqual(['deletion_cancelled', 'deletion_cancelled']);
    expect(await purge(a)).toEqual({ state: 'skipped', reason: 'not_due' });
  });

  it('a line that is being added while the erasure starts is not forgotten', async () => {
    await closing(a, true);
    const { result, id } = await meanwhile(async (db) => {
      const { rows: [row] } = await db.query("INSERT INTO voice_lines(account_id, label, phone_number, sip_trunk_id) VALUES($1, 'x', $2, $3) RETURNING id::text AS id",
        [a.accountId, newNumber(), `ST_${randomBytes(6).toString('hex')}`]);
      const running = purge(a);
      await lockWaits(1);
      await db.query('COMMIT');
      return { result: await running, id: row.id as string };
    });
    expect(result.state).toBe('purged');
    expect(Object.keys(await left(a)).sort()).toEqual([`${a.lineId}:purged`, `${id}:purged`].sort());
  });

  it.each([['first', true], ['last', false]])('at the same time as calls, the rent, the line check, staff and the customer, with the erasure %s: no deadlock, and nothing is left', async (_order, purgeFirst) => {
    const { sub, application } = await link(a);
    const open = await request(a, 'checking', 'approved'), ctx = { accountId: a.accountId }, now = () => new Date(Date.now() - 60_000);
    const paused = await newLine(a, 'paused', { paidTo: day(0) }), number = newNumber();
    plivo.numbers.set(number, sub);
    await credit(a, 100_000);
    await closing(a, true);
    const results = await meanwhile(async (db) => {
      await db.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [a.accountId]);
      const start = () => purge(a), first = purgeFirst ? start() : null;
      if (first) await lockWaits(1);
      const others = [
        ring(a), runVoiceRent(a.accountId), check(a), settleWallet(a.accountId), pauseVoiceLine(ctx, a.lineId),
        activateVoiceLine(ctx, { lineId: paused.id, agentId: a.agentId, directSipRefusedAt: now(), callRangAt: now(), fallbackHeardAt: now() }, plivo),
        addRequestedVoiceLine(ctx, { requestId: open, phoneNumber: number, sipTrunkId: `ST_${randomBytes(6).toString('hex')}` }, plivo),
        cancelLineRequest({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' }, open),
        q('SELECT crm_platform_voice_provider_link($1, $2, $3, $4, $5)', [a.accountId, sub, application, STAFF, REASON]),
        q("SELECT crm_platform_voice_line_request_set($1, 'rejected', 'not_possible', $2, $3)", [open, STAFF, REASON]),
      ];
      const settled = Promise.allSettled(others);
      await lockWaits(purgeFirst ? 7 : 6);
      const purged = first ?? start();
      if (!first) await lockWaits(7);
      await db.query('COMMIT');
      return [await purged, ...await settled];
    });
    expect(results[0]).toMatchObject({ state: 'purged' });
    const errors = results.slice(1).map((r) => ('reason' in r ? `${r.reason} ${JSON.stringify(r.reason)}` : ''));
    expect(errors.join('\n')).not.toMatch(/deadlock|40P01/);
    expect(logged.join('\n')).not.toMatch(/deadlock|40P01/);
    expect(await voiceRows(a)).toEqual({});
    // Each number once, also the one that was added at the last moment or not at all.
    const refs = Object.keys(await left(a)).filter((ref) => ref.endsWith(':purged'));
    expect(refs).toEqual(expect.arrayContaining([a.lineId, paused.id, a.accountId].map((id) => `${id}:purged`)));
    expect(await q('SELECT status FROM voice_lines WHERE id = $1', [b.lineId])).toEqual([{ status: 'active' }]);
  });
});
