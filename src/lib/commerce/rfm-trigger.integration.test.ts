// v1.4-i on PostgreSQL: the trigger on orders that queues a one-buyer refresh. It runs in production whatever the switch
// says, so above all it must never make an order insert or update fail or wait, for every role that writes orders.
// Runs against the disposable test database only.
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runRfmRefresh } from './rfm';
import { clearJobs, configured, contact, ctx, jobs, ORDER, order, orderValues, ownerUrl, q, setup, teardown, workerUrl, workspace } from './rfm-test-helpers';

const connect = async (connectionString: string | undefined) => {
  const client = new pg.Client({ connectionString });
  await client.connect();
  return client;
};

describe.skipIf(!configured)('the best-customer trigger on orders (v1.4-i)', { timeout: 120_000 }, () => {
  beforeAll(setup);
  afterAll(teardown);
  beforeEach(() => { vi.stubEnv('RFM_SEGMENTS_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('queues nothing before the nightly job has scored the workspace, nor after the runbook step that stops it', async () => {
    const account = await workspace();
    const person = await contact(account), id = await order(account, person);
    await q('UPDATE orders SET amount_refunded_minor=100 WHERE id=$1', [id]);
    expect(await jobs(account)).toEqual([]);
    await runRfmRefresh(account);
    await q('DELETE FROM commerce_rfm_state WHERE account_id=$1', [account]);
    await q('UPDATE orders SET amount_refunded_minor=200 WHERE id=$1', [id]);
    expect(await jobs(account)).toEqual([]);
  });

  it('queues one job per contact for each kind of change, in the transaction of the change', async () => {
    const account = await workspace();
    const person = await contact(account), other = await contact(account);
    const id = await order(account, person), open = await order(account, person, { paid: false, status: 'awaiting_payment' });
    await runRfmRefresh(account);
    const changes: [string, () => Promise<unknown>, string[]][] = [
      ['new paid order', () => order(account, person), [person]],
      ['settlement', () => q("UPDATE orders SET status='paid', paid_at=now(), amount_paid_minor=total_minor WHERE id=$1", [open]), [person]],
      ['refund', () => q('UPDATE orders SET amount_refunded_minor=100 WHERE id=$1', [id]), [person]],
      ['other contact', () => q('UPDATE orders SET contact_id=$2 WHERE id=$1', [id, other]), [person, other]],
      ['cancellation', () => q("UPDATE orders SET status='cancelled' WHERE id=$1", [id]), [other]],
    ];
    for (const [name, change, expected] of changes) {
      await clearJobs(account);
      await change();
      expect((await jobs(account)).map((j) => j.contact).sort(), name).toEqual([...expected].sort());
    }

    await clearJobs(account);
    // Two paid orders of one buyer in one statement: one job.
    await q("UPDATE orders SET amount_refunded_minor=200 WHERE contact_id=$1 AND paid_at IS NOT NULL", [person]);
    const queued = await jobs(account);
    expect(queued).toHaveLength(1);
    expect(queued[0].run_at.getTime() % 60_000).toBe(0);

    await clearJobs(account);
    await q('BEGIN');
    await q('UPDATE orders SET amount_refunded_minor=500 WHERE id=$1', [open]);
    expect(await jobs(account)).toHaveLength(1);
    await q('ROLLBACK');
    expect(await jobs(account)).toEqual([]);

    // Nothing the groups depend on changed, or the order was never paid.
    await q("UPDATE orders SET note='hello', amount_refunded_minor=amount_refunded_minor WHERE id=$1", [open]);
    const unpaid = await order(account, person, { paid: false, status: 'awaiting_payment' });
    await q("UPDATE orders SET status='cancelled' WHERE id=$1", [unpaid]);
    expect(await jobs(account)).toEqual([]);
  });

  it('works for every role that may write orders', async () => {
    const writers = await q<{ role: string }>(`SELECT rolname AS role FROM pg_roles WHERE rolname LIKE 'bodhinox%'
      AND (has_table_privilege(oid,'orders','INSERT') OR has_any_column_privilege(oid,'orders','UPDATE')) ORDER BY 1`);
    // A role added here later needs its own case below. The owner (definer functions, such as the merge) is every other test.
    expect(writers.map((w) => w.role)).toEqual(['bodhinox_app', 'bodhinox_worker']);
    const account = await workspace();
    const person = await contact(account), id = await order(account, person);
    await runRfmRefresh(account);

    await withTenant(ctx(account, 'agent'), (tx) => tx.$executeRaw`UPDATE orders SET status='dispatched' WHERE id=${id}::uuid`);
    expect(await jobs(account), 'app update').toHaveLength(1);
    await clearJobs(account);
    await withTenant({ accountId: account, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE orders SET amount_refunded_minor=100 WHERE id=${id}::uuid`, getWorkerPrisma());
    expect(await jobs(account), 'worker update').toHaveLength(1);
    await clearJobs(account);
    const worker = await connect(workerUrl);
    try {
      await worker.query('BEGIN');
      await worker.query("SELECT set_config('app.account_id',$1,true), set_config('app.account_role','owner',true)", [account]);
      await worker.query(ORDER, orderValues(account, person));
      await worker.query('COMMIT');
    } finally { await worker.end(); }
    expect(await jobs(account), 'worker insert').toHaveLength(1);
  });

  describe('never holds up or fails an order write', () => {
    let account: string, person: string, first: string, second: string;
    let other: pg.Client;
    const refund = (id: string, amount: number, client?: pg.Client) => q('UPDATE orders SET amount_refunded_minor=$2 WHERE id=$1', [id, amount], client);
    const refunded = async (id: string) => Number((await q<{ n: string }>('SELECT amount_refunded_minor AS n FROM orders WHERE id=$1', [id]))[0].n);
    /** Fails instead of hanging when the statement waits for another session. */
    const promptly = async (work: () => Promise<unknown>, client?: pg.Client) => {
      await q("SET statement_timeout='3s'", [], client);
      const started = Date.now();
      await work();
      expect(Date.now() - started).toBeLessThan(1_000);
      await q('RESET statement_timeout', [], client);
    };
    beforeEach(async () => {
      account = await workspace();
      person = await contact(account);
      first = await order(account, person);
      second = await order(account, person);
      await runRfmRefresh(account);
      await clearJobs(account);
      other = await connect(ownerUrl);
    });
    afterEach(async () => {
      await q('ROLLBACK');
      await q('RESET statement_timeout');
      await other.query('ROLLBACK').catch(() => undefined);
      await other.end();
    });

    it('a change that commits after that minute\'s job has run still has a job of its own', async () => {
      // Both transactions change the buyer in the same minute; the slow one commits last.
      await other.query('BEGIN');
      await promptly(() => refund(second, 200));
      await refund(first, 100, other);
      await q("UPDATE jobs SET status='done' WHERE tenant_id=$1 AND type='commerce.rfm_refresh_contact'", [account]);
      await other.query('COMMIT');
      expect(await q("SELECT payload->>'contactId' AS contact FROM jobs WHERE tenant_id=$1 AND type='commerce.rfm_refresh_contact' AND status='pending'", [account]))
        .toEqual([{ contact: person }]);
    });

    it('two open transactions change orders of one contact', async () => {
      await other.query('BEGIN');
      await refund(first, 100, other);
      // The second cannot know whether the first will commit, so it queues a job of its own.
      await promptly(() => refund(second, 200));
      expect(await jobs(account)).toHaveLength(1);
      await other.query('ROLLBACK');
      expect(await jobs(account)).toHaveLength(1);
      expect([await refunded(first), await refunded(second)]).toEqual([0, 200]);
    });

    it('two transactions change orders of the same two contacts in opposite order', async () => {
      const person2 = await contact(account), third = await order(account, person2), fourth = await order(account, person2);
      await clearJobs(account);
      await other.query('BEGIN');
      await refund(first, 1, other);
      await q('BEGIN');
      await refund(third, 1);
      await promptly(() => refund(second, 1));
      await promptly(() => refund(fourth, 1, other), other);
      await q('COMMIT');
      await other.query('COMMIT');
      expect(new Set((await jobs(account)).map((j) => j.contact))).toEqual(new Set([person, person2]));
    });

    it('the workspace row is locked by another transaction', async () => {
      await other.query('BEGIN');
      await q('SELECT 1 FROM accounts WHERE id=$1 FOR UPDATE', [account], other);
      await promptly(() => refund(first, 300));
      expect(await refunded(first)).toBe(300);
      expect(await jobs(account)).toEqual([]);
    });

    it('the jobs table is locked by another transaction', async () => {
      await other.query('BEGIN');
      await other.query('LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE');
      await promptly(() => refund(first, 400));
      await other.query('ROLLBACK');
      expect(await refunded(first)).toBe(400);
      expect(await jobs(account)).toEqual([]);
    });

    it('the job cannot be inserted', async () => {
      await q('BEGIN');
      await q("ALTER TABLE jobs ADD CONSTRAINT rfm_test_refuses CHECK (type <> 'commerce.rfm_refresh_contact') NOT VALID");
      await refund(first, 500);
      const added = await order(account, person);
      expect([await refunded(first), await refunded(added)]).toEqual([500, 0]);
      expect(await jobs(account)).toEqual([]);
      await q('ROLLBACK');
    });

    it('the contact or the whole workspace is deleted', async () => {
      await q('DELETE FROM contacts WHERE id=$1', [person]);
      expect(await q('SELECT contact_id FROM orders WHERE id=$1', [first])).toEqual([{ contact_id: null }]);
      await order(account, await contact(account));
      await q('DELETE FROM accounts WHERE id=$1', [account]);
      expect(await q('SELECT 1 FROM orders WHERE account_id=$1', [account])).toEqual([]);
      expect(await jobs(account)).toEqual([]);
    });

    it('one statement changes many orders', async () => {
      await q(`INSERT INTO contacts(account_id,user_id,phone,name) SELECT $1,$2,'+1519'||lpad(g::text,9,'0'),'Bulk' FROM generate_series(1,600) g`, [account, ctx(account).userId]);
      await q(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,total_minor,status,paid_at)
        SELECT $1,'storefront',c.id,'INR',100,100,'paid',now() FROM contacts c WHERE c.account_id=$1 AND c.name='Bulk'`, [account]);
      await clearJobs(account);
      await q('BEGIN');
      await q('UPDATE orders SET amount_refunded_minor=1 WHERE account_id=$1 AND amount_refunded_minor=0', [account]);
      // Every contact is queued once, whatever the number of orders.
      const queued = (await jobs(account)).map((j) => j.contact);
      expect([queued.length, new Set(queued).size]).toEqual([601, 601]);
      await q('COMMIT');
    });
  });
});
