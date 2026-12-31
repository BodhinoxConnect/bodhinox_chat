// v1.4-i on PostgreSQL: the scoring and its groups, the nightly and one-buyer jobs, the segment condition and tenancy.
// The trigger on orders has its own file (rfm-trigger.integration.test.ts).
// Runs against the disposable test database only.
import { Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnalyticsRange } from '@/lib/analytics/range';
import { AudienceFilterError, compileAudienceFilter, parseAudienceFilter } from '@/lib/audience/filter';
import { createSegment, previewAudience, segmentCards } from '@/lib/audience/segments';
import { contactInSegment } from '@/lib/audience/membership';
import { contactCommerceSummary } from '@/lib/contacts/commerce-summary';
import { mergeContacts } from '@/lib/contacts/merge';
import { withTenant } from '@/lib/db/tenant';
import { predicateHolds } from '@/lib/flows/conditions';
import { segmentSubject } from '@/lib/flows/conditions/segment';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { rfmOverview, runRfmContactRefresh, runRfmRefresh, scheduleRfmRefresh } from './rfm';
import { RFM_GROUPS } from './rfm-groups';
import { buyer, clearJobs, configured, contact, ctx, jobs, order, q, setup, statOf, stats, teardown, workspace } from './rfm-test-helpers';
import { salesReport } from './shop-reports';

const DAY = 86_400_000;
const refreshOne = (account: string, person: string) => runRfmContactRefresh(account, { contactId: person });
/** Two different numbers cannot be merged, so the merged contact gives its number up first. */
const merge = async (account: string, keep: string, merged: string) => {
  await q("UPDATE contacts SET phone='' WHERE id=$1", [merged]);
  await mergeContacts(ctx(account, 'admin'), keep, merged);
};
const shopRfm = (op: 'in_any' | 'in_none', groups: string[]) => ({ conditions: [{ field: 'shop_rfm', op, groups }] });
const total = async (account: string, filter: unknown) => (await previewAudience(ctx(account), { filter })).total;
const matching = async (account: string, condition: unknown) =>
  (await withTenant(ctx(account), (tx) => tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT c.id::text AS id FROM contacts c WHERE ${compileAudienceFilter(account, parseAudienceFilter({ conditions: [condition] }))}`))).map((c) => c.id);

describe.skipIf(!configured)('best-customer groups on PostgreSQL (v1.4-i)', { timeout: 120_000 }, () => {
  beforeAll(setup);
  afterAll(teardown);
  beforeEach(() => { vi.stubEnv('RFM_SEGMENTS_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('puts every buyer of a small workspace in the group its fixed thresholds give', async () => {
    const account = await workspace();
    // Group, orders, days since the last one, recency and frequency scores.
    const cases: [string, number, number, string][] = [
      ['champions', 5, 10, '54'], ['loyal', 3, 100, '33'], ['new', 1, 5, '51'], ['promising', 2, 10, '52'],
      ['promising', 1, 100, '31'], ['cant_lose', 6, 200, '24'], ['at_risk', 2, 200, '22'], ['lost', 1, 300, '11'],
    ];
    const people: string[] = [];
    for (const [, count, days] of cases) people.push(await buyer(account, count, days));
    const big = await buyer(account, 8, 1, 1_000_000);
    await runRfmRefresh(account);
    for (const [i, [group, count, , scores]] of cases.entries()) {
      const row = (await statOf(account, people[i]))!;
      expect([row.segment, row.orders_count, `${row.recency_score}${row.frequency_score}`, row.big_spender], `case ${i}`).toEqual([group, count, scores, false]);
    }
    expect(await statOf(account, big)).toMatchObject({ segment: 'champions', big_spender: true, frequency_score: 5, monetary_score: 5 });
    const [state] = await q('SELECT mode, buyers, currency FROM commerce_rfm_state WHERE account_id=$1', [account]);
    expect(state).toEqual({ mode: 'fixed', buyers: 9, currency: 'INR' });

    const read = () => withTenant(ctx(account, 'agent'), (tx) => rfmOverview(tx, account));
    const overview = await read();
    expect(overview.groups.map((g) => g.key)).toEqual([...RFM_GROUPS]);
    expect(Object.fromEntries(overview.groups.map((g) => [g.key, g.total])))
      .toEqual({ champions: 2, loyal: 1, new: 1, promising: 2, at_risk: 1, cant_lose: 1, lost: 1, big_spenders: 1 });
    await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [big]);
    expect((await read()).groups.filter((g) => ['champions', 'big_spenders'].includes(g.key)).map((g) => [g.total, g.sendable])).toEqual([[2, 1], [1, 0]]);
    // A07 (152): the card counts who its segment has.
    await q('UPDATE contacts SET archived_at=now() WHERE id=$1', [big]);
    expect((await read()).groups.filter((g) => ['champions', 'big_spenders'].includes(g.key)).map((g) => [g.total, g.sendable])).toEqual([[1, 1], [0, 0]]);
  });

  it('uses the workspace\'s own fifths from 50 buyers', async () => {
    const account = await workspace();
    const people: string[] = [];
    for (let i = 0; i < 60; i++) people.push(await buyer(account, 1, 1, (i + 1) * 1000));
    await runRfmRefresh(account);
    const [state] = await q('SELECT mode, buyers, cuts FROM commerce_rfm_state WHERE account_id=$1', [account]);
    expect(state).toMatchObject({ mode: 'quintiles', buyers: 60, cuts: { monetary: ['12000', '24000', '36000', '48000'] } });
    expect((await stats(account)).filter((r) => r.big_spender).map((r) => r.contact_id).sort()).toEqual(people.slice(48).sort());
  });

  it('does not call a second order "very often" where most people buy once', async () => {
    const account = await workspace();
    for (let i = 0; i < 50; i++) await buyer(account, 1, 1);
    const recent = await buyer(account, 2, 1), old = await buyer(account, 2, 300);
    await runRfmRefresh(account);
    expect(await statOf(account, recent)).toMatchObject({ frequency_score: 2 });
    expect(await statOf(account, old)).toMatchObject({ frequency_score: 2, segment: 'at_risk' });
  });

  it('agrees with the sales report and the contact\'s own shop figures', async () => {
    vi.stubEnv('CONTACT_SHOP_STATS_ENABLED', 'true');
    const account = await workspace();
    const people = [await buyer(account, 3, 5), await buyer(account, 1, 20, 25_000), await buyer(account, 2, 90, 7_500)];
    await order(account, people[0], { days: 2, total: 9_000, refunded: 4_000 });
    await runRfmRefresh(account);
    const rows = await stats(account);
    const range = { from: new Date(Date.now() - 200 * DAY), to: new Date(), timezone: 'Asia/Kolkata' } as AnalyticsRange;
    const report = await withTenant(ctx(account), (tx) => salesReport(tx, account, range));
    expect(rows.reduce((n, r) => n + Number(r.net_minor), 0)).toBe(report.byDay.reduce((n, d) => n + d.netMinor, 0));
    expect(rows.reduce((n, r) => n + r.orders_count, 0)).toBe(report.byDay.reduce((n, d) => n + d.orders, 0));
    for (const person of people) {
      const row = rows.find((r) => r.contact_id === person)!;
      const shop = (await contactCommerceSummary(ctx(account), person))!.shop_stats!;
      expect([shop.orders, shop.spend[0].net_minor]).toEqual([row.orders_count, Number(row.net_minor)]);
      for (const [field, value] of [['shop_orders', row.orders_count], ['shop_spend', Number(row.net_minor)]] as const) {
        expect(await matching(account, { field, op: 'at_least', value })).toContain(person);
        expect(await matching(account, { field, op: 'at_least', value: value + 1 })).not.toContain(person);
      }
    }
  });

  it('follows refunds and cancellations, and never adds another currency', async () => {
    const account = await workspace();
    const person = await contact(account), id = await order(account, person);
    await buyer(account, 2, 3);
    const abroad = await contact(account);
    await order(account, abroad, { currency: 'USD', total: 5_000 });
    await order(account, person, { currency: 'USD', total: 999_999 });
    await runRfmRefresh(account);
    expect(await statOf(account, person)).toMatchObject({ orders_count: 1, net_minor: '10000' });
    expect(await statOf(account, abroad)).toBeUndefined();
    for (const [refunded, net] of [[4_000, '6000'], [10_000, '0']] as const) {
      await q('UPDATE orders SET amount_refunded_minor=$2 WHERE id=$1', [id, refunded]);
      await refreshOne(account, person);
      expect(await statOf(account, person)).toMatchObject({ orders_count: 1, net_minor: net });
    }
    await q("UPDATE orders SET status='cancelled' WHERE id=$1", [id]);
    await refreshOne(account, person);
    expect(await statOf(account, person)).toBeUndefined();
  });

  it('gives the same rows when run again, drops a buyer who no longer counts and empties a workspace without buyers', async () => {
    const account = await workspace();
    const gone = await buyer(account, 2, 3), stays = await buyer(account, 1, 3);
    await runRfmRefresh(account);
    const first = await stats(account);
    expect(first).toHaveLength(2);
    await runRfmRefresh(account);
    expect(await stats(account)).toEqual(first);
    await q("UPDATE orders SET status='cancelled' WHERE account_id=$1 AND contact_id=$2", [account, gone]);
    await runRfmRefresh(account);
    expect((await stats(account)).map((r) => r.contact_id)).toEqual([stays]);
    await q("UPDATE orders SET status='cancelled' WHERE account_id=$1", [account]);
    await runRfmRefresh(account);
    expect(await stats(account)).toEqual([]);
    expect(await q('SELECT 1 FROM commerce_rfm_state WHERE account_id=$1', [account])).toEqual([]);
  });

  it('schedules only workspaces where a contact has a paid order, once a day', async () => {
    const account = await workspace(), quiet = await workspace();
    await buyer(account, 1, 1);
    await order(quiet, await contact(quiet), { paid: false, status: 'awaiting_payment' });
    const noon = Date.parse('2027-03-02T06:30:00Z');
    await scheduleRfmRefresh(noon, true);
    await scheduleRfmRefresh(noon, true);
    expect(await q("SELECT tenant_id::text AS id, dedupe_key FROM jobs WHERE type='commerce.rfm_refresh' AND tenant_id=ANY($1::uuid[])", [[account, quiet]]))
      .toEqual([{ id: account, dedupe_key: `rfm:${account}:2027-03-02` }]);
  });

  it('merges two buyers: the merged row goes, the kept contact gets the combined figures', async () => {
    const account = await workspace();
    const keep = await buyer(account, 2, 3), merged = await buyer(account, 3, 30, 20_000);
    await runRfmRefresh(account);
    expect(await stats(account)).toHaveLength(2);
    await clearJobs(account);
    await merge(account, keep, merged);
    expect((await stats(account)).map((r) => r.contact_id)).toEqual([keep]);
    const queued = await jobs(account);
    expect(new Set(queued.map((j) => j.contact))).toEqual(new Set([keep, merged]));
    for (const job of queued) await refreshOne(account, job.contact);
    expect(await stats(account)).toMatchObject([{ contact_id: keep, orders_count: 5, net_minor: '80000' }]);
  });

  it('merges a buyer into a contact who never bought', async () => {
    const account = await workspace();
    const keep = await contact(account), merged = await buyer(account, 1, 3);
    await runRfmRefresh(account);
    await merge(account, keep, merged);
    expect(await stats(account)).toEqual([]);
    await refreshOne(account, keep);
    expect(await stats(account)).toMatchObject([{ contact_id: keep, orders_count: 1 }]);
  });

  it('leaves nothing of an erased contact, and a late job for it writes nothing', async () => {
    const account = await workspace();
    const person = await buyer(account, 2, 3);
    await buyer(account, 1, 3);
    await runRfmRefresh(account);
    await runContactErasure(account, { contactId: person });
    expect(await q('SELECT 1 FROM contacts WHERE id=$1', [person])).toEqual([]);
    expect(await statOf(account, person)).toBeUndefined();
    await refreshOne(account, person);
    await runRfmContactRefresh(account, { contactId: 'nonsense' });
    expect(await stats(account)).toHaveLength(1);
  });

  it('keeps workspaces apart, a viewer out, and the app role read-only', async () => {
    const a = await workspace(), b = await workspace();
    const mine = await buyer(a, 1, 5), theirs = await buyer(b, 8, 1, 900_000);
    await runRfmRefresh(b);
    const before = await stats(b);
    for (let i = 0; i < 55; i++) await buyer(b, 1, 2);
    await runRfmRefresh(a);
    expect(await stats(b)).toEqual(before);
    expect(await q('SELECT mode, buyers FROM commerce_rfm_state WHERE account_id=$1', [a])).toEqual([{ mode: 'fixed', buyers: 1 }]);
    await refreshOne(a, theirs);
    expect((await stats(a)).map((r) => r.contact_id)).toEqual([mine]);

    const seen = (role: 'agent' | 'viewer') => withTenant(ctx(a, role), (tx) => tx.$queryRaw<{ id: string }[]>`SELECT contact_id::text AS id FROM contact_purchase_stats`);
    expect(await seen('agent')).toEqual([{ id: mine }]);
    expect(await seen('viewer')).toEqual([]);
    expect(await withTenant(ctx(a), (tx) => tx.$queryRaw`SELECT account_id::text FROM commerce_rfm_state`)).toEqual([{ account_id: a }]);
    for (const table of ['contact_purchase_stats', 'commerce_rfm_state'])
      for (const sql of [`DELETE FROM ${table}`, `UPDATE ${table} SET currency='USD'`, `INSERT INTO ${table}(account_id) VALUES('${a}')`])
        await expect(withTenant(ctx(a), (tx) => tx.$executeRawUnsafe(sql)), sql).rejects.toThrow(/permission denied/);
    expect(await matching(a, shopRfm('in_any', [...RFM_GROUPS]).conditions[0])).toEqual([mine]);
  });

  it('segments by group: any, none (with people who never bought), the big spenders beside them, and "match any"', async () => {
    const account = await workspace();
    await buyer(account, 5, 1); // champion
    await buyer(account, 3, 100); // loyal
    await buyer(account, 1, 300); // lost
    await buyer(account, 1, 300, 1_000_000); // lost, big spender
    await contact(account); // never bought
    await runRfmRefresh(account);
    const elsewhere = await workspace();
    await buyer(elsewhere, 5, 1);
    await runRfmRefresh(elsewhere);
    expect(await total(account, shopRfm('in_any', ['champions']))).toBe(1);
    expect(await total(account, shopRfm('in_none', ['lost']))).toBe(3);
    expect(await total(account, shopRfm('in_any', ['big_spenders']))).toBe(1);
    expect(await total(account, shopRfm('in_any', ['big_spenders', 'loyal']))).toBe(2);
    expect(await total(account, { match: 'any', conditions: [...shopRfm('in_none', ['lost']).conditions, { field: 'shop_orders', op: 'at_least', value: 5 }] })).toBe(3);
  });

  it('matches nobody, and says why, until the first nightly run has scored everyone', async () => {
    const account = await workspace();
    const person = await buyer(account, 1, 300);
    const other = await contact(account);
    await runRfmRefresh(account);
    const ids = {} as Record<'in_any' | 'in_none', string>;
    for (const op of ['in_any', 'in_none'] as const) ids[op] = (await createSegment(ctx(account), { name: op, filter: shopRfm(op, ['lost']) })).id;
    const member = (id: string, who: string) => withTenant(ctx(account), (tx) => contactInSegment(tx, account, id, who));
    const run = (who: string) => ({ account_id: account, contact_id: who });
    expect([await member(ids.in_any, person), await member(ids.in_none, person), await member(ids.in_none, other)]).toEqual([true, false, true]);
    expect(predicateHolds('not_equals', await segmentSubject(run(other), ids.in_any), 'true')).toBe(true);

    const unusable = async () => {
      for (const op of ['in_any', 'in_none'] as const) {
        expect(await matching(account, shopRfm(op, ['lost']).conditions[0])).toEqual([]);
        await expect(previewAudience(ctx(account), { filter: shopRfm(op, ['lost']) })).rejects.toThrow(AudienceFilterError);
        for (const who of [person, other]) {
          expect(await member(ids[op], who)).toBeNull();
          const subject = await segmentSubject(run(who), ids[op]);
          expect([predicateHolds('not_equals', subject, 'true'), predicateHolds('equals', subject, 'false')]).toEqual([false, false]);
        }
      }
    };
    await q('DELETE FROM commerce_rfm_state WHERE account_id=$1', [account]); // the rows of the last run are still there
    await unusable();
    await runRfmRefresh(account);
    expect(await matching(account, shopRfm('in_none', ['lost']).conditions[0])).toEqual([other]);
    vi.stubEnv('RFM_SEGMENTS_ENABLED', '');
    await unusable();
  });

  it('does nothing while the switch is off', async () => {
    const account = await workspace();
    const person = await buyer(account, 1, 5);
    await runRfmRefresh(account);
    await createSegment(ctx(account), { name: 'New', filter: shopRfm('in_any', ['new']) });
    expect((await segmentCards(ctx(account)))[0]).toMatchObject({ total: 1, sendable: 1 });
    const before = await stats(account);

    vi.stubEnv('RFM_SEGMENTS_ENABLED', '');
    await order(account, person);
    await runRfmRefresh(account);
    await refreshOne(account, person);
    expect(await stats(account)).toEqual(before);
    for (const op of ['in_any', 'in_none'] as const) {
      await expect(previewAudience(ctx(account), { filter: shopRfm(op, ['new']) })).rejects.toThrow(AudienceFilterError);
      await expect(createSegment(ctx(account), { name: op, filter: shopRfm(op, ['new']) })).rejects.toThrow(AudienceFilterError);
      expect(await matching(account, shopRfm(op, ['new']).conditions[0])).toEqual([]);
    }
    expect((await segmentCards(ctx(account)))[0]).toMatchObject({ total: null, sendable: null });
  });
});
