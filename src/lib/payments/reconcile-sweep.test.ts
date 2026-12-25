import { beforeEach, describe, expect, it, vi } from 'vitest';

type Rows = { id: string }[];
const h = vi.hoisted(() => ({
  sql: [] as string[],
  rows: { unclearLinks: [] as Rows, liveLinks: [] as Rows, paidLinks: [] as Rows, unclearRefunds: [] as Rows, pendingRefunds: [] as Rows, requests: [] as Rows },
  link: vi.fn<(...args: unknown[]) => Promise<string>>(async () => 'unchanged'),
  refund: vi.fn<(...args: unknown[]) => Promise<string>>(async () => 'unchanged'),
  verify: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ kind: 'not_captured', paymentId: null })),
  remind: vi.fn<(...args: unknown[]) => Promise<number>>(async () => 0),
  providers: ['razorpay'] as string[],
  values: [] as unknown[][],
}));

function fakeTx() {
  return {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      h.sql.push(sql);
      h.values.push(values);
      if (sql.includes('UPDATE whatsapp_pay_requests')) return h.rows.requests;
      if (sql.includes("l.status='paid'")) return h.rows.paidLinks;
      if (sql.includes('UPDATE payment_links')) return h.rows.liveLinks;
      if (sql.includes('FROM payment_links')) return h.rows.unclearLinks;
      if (sql.includes("status='pending'")) return h.rows.pendingRefunds;
      return h.rows.unclearRefunds;
    },
  };
}

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => 'worker' }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_c: unknown, op: (tx: unknown) => unknown) => op(fakeTx()) }));
vi.mock('./link-reminders', () => ({ schedulePaymentReminders: h.remind }));
vi.mock('./providers', () => ({ connectedLinkProviders: async () => h.providers }));
vi.mock('./links', () => ({ reconcilePaymentLink: h.link, STALE_CREATING_MS: 120_000 }));
vi.mock('./refunds', () => ({ reconcileRefund: h.refund, RefundError: class extends Error {}, STALE_SENDING_MS: 120_000 }));
vi.mock('./whatsapp-pay/verify', () => ({ verifyAndSettleWaPay: h.verify }));

import { runReconcileSweep } from './reconcile-sweep';

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}` }));

describe('runReconcileSweep fairness (C11)', () => {
  beforeEach(() => {
    h.sql = []; h.values = []; h.providers = ['razorpay']; h.link.mockClear(); h.refund.mockClear(); h.verify.mockReset();
    h.verify.mockResolvedValue({ kind: 'not_captured', paymentId: null });
    h.rows = { unclearLinks: [], liveLinks: [], paidLinks: [], unclearRefunds: [], pendingRefunds: [], requests: [] };
  });

  it('looks for payment reminders only with the switch on, and goes on when that fails', async () => {
    h.remind.mockClear();
    await runReconcileSweep(ACCOUNT);
    expect(h.remind).not.toHaveBeenCalled();
    vi.stubEnv('PAYMENT_REMINDERS_ENABLED', 'true');
    try {
      h.rows.paidLinks = [{ id: 'paid-link' }];
      h.remind.mockRejectedValueOnce(new Error('down'));
      expect(await runReconcileSweep(ACCOUNT)).toMatchObject({ links: 1, failures: 1 });
      expect(h.remind).toHaveBeenCalledWith(ACCOUNT);
      h.providers = [];
      await runReconcileSweep(ACCOUNT);
      expect(h.remind).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reconciles an unknown refund and a paid link even behind full batches of stuck rows', async () => {
    h.rows.pendingRefunds = ids('pending', 20);
    h.rows.unclearRefunds = [{ id: 'unknown-refund' }];
    h.rows.unclearLinks = ids('expired', 50);
    h.rows.paidLinks = [{ id: 'paid-link' }];
    const summary = await runReconcileSweep(ACCOUNT);
    expect(h.refund).toHaveBeenCalledWith(ACCOUNT, 'unknown-refund');
    expect(h.link).toHaveBeenCalledWith(ACCOUNT, 'paid-link');
    expect(summary).toEqual({ links: 51, refunds: 21, requests: 0, failures: 0 });
  });

  it('queries each class separately, in random order, so unchanged rows do not hold the head of the queue', async () => {
    await runReconcileSweep(ACCOUNT);
    expect(h.sql).toHaveLength(6);
    for (const sql of h.sql) {
      expect(sql).toContain('ORDER BY random()');
      expect(sql).not.toMatch(/ORDER BY (l\.)?updated_at/);
    }
    expect(h.sql.find((s) => s.includes("status='pending'"))).not.toContain("'unknown'");
  });

  it('re-reads live links (no expiry included) older than 30 minutes with a back-off, stamping the check as it takes them (audit finding 54)', async () => {
    h.rows.liveLinks = [{ id: 'never-expiring-paid-link' }];
    const summary = await runReconcileSweep(ACCOUNT);
    expect(h.link).toHaveBeenCalledWith(ACCOUNT, 'never-expiring-paid-link');
    expect(summary.links).toBe(1);
    const live = h.sql.find((s) => s.includes('UPDATE payment_links'))!;
    expect(live).toContain('SET reconcile_checked_at=now()');
    expect(live).toContain("l.status IN ('created','partially_paid')");
    expect(live).toContain('l.expires_at IS NULL OR');
    expect(live).toMatch(/LEAST\(\(now\(\) - l\.created_at\) \/ 4/);
    expect(live).toContain('FOR UPDATE SKIP LOCKED');
    // The expiry-based class still covers links whose expiry passed, so the two never overlap.
    expect(h.sql.find((s) => s.includes('l.expires_at < now()'))).toBeDefined();
  });

  it('verifies stale WhatsApp Pay requests with the live-link back-off, and counts a failing one without stopping links and refunds', async () => {
    h.rows.requests = [{ id: 'req-bad' }, { id: 'req-ok' }];
    h.rows.paidLinks = [{ id: 'paid-link' }];
    h.rows.unclearRefunds = [{ id: 'unknown-refund' }];
    h.verify.mockImplementation(async (_a: unknown, id: unknown) => {
      if (id === 'req-bad') throw new Error('provider down');
      return { kind: 'unattached', paymentId: 'p' };
    });
    const summary = await runReconcileSweep(ACCOUNT);
    expect(summary).toEqual({ links: 1, refunds: 1, requests: 1, failures: 1 });
    expect(h.verify).toHaveBeenCalledWith(ACCOUNT, 'req-ok');
    const sql = h.sql.find((s) => s.includes('UPDATE whatsapp_pay_requests'))!;
    expect(sql).toContain('SET reconcile_checked_at=now()');
    expect(sql).toContain("w.status='sent' AND w.sent_at < now() - interval '10 minutes'");
    expect(sql).toContain("w.status IN ('cancelled','expired') AND COALESCE(w.last_event_at, w.sent_at, w.created_at) > now() - interval '1 day'");
    expect(sql).toMatch(/LEAST\(\(now\(\) - w\.created_at\) \/ 4/);
    expect(sql).toContain('FOR UPDATE SKIP LOCKED');
  });

  it('takes only links of the connected providers the switch allows (v1.5-h)', async () => {
    h.providers = ['payu', 'razorpay'];
    await runReconcileSweep(ACCOUNT);
    const linkQueries = h.sql.map((sql, i) => [sql, h.values[i]] as const).filter(([sql]) => sql.includes('payment_links l'));
    expect(linkQueries).toHaveLength(3);
    for (const [sql, values] of linkQueries) {
      expect(sql).toContain('l.provider = ANY(');
      expect(values).toContainEqual(['payu', 'razorpay']);
    }
  });

  it('with only PayU connected, reconciles its links and skips the Razorpay refund and WhatsApp Pay classes', async () => {
    h.providers = ['payu'];
    h.rows.unclearLinks = [{ id: 'payu-unknown' }];
    h.rows.unclearRefunds = [{ id: 'never' }];
    h.rows.requests = [{ id: 'never' }];
    const summary = await runReconcileSweep(ACCOUNT);
    expect(summary).toEqual({ links: 1, refunds: 0, requests: 0, failures: 0 });
    expect(h.link).toHaveBeenCalledWith(ACCOUNT, 'payu-unknown');
    expect(h.refund).not.toHaveBeenCalled();
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.sql.some((s) => s.includes('customer_refunds') || s.includes('whatsapp_pay_requests'))).toBe(false);
  });

  it('does nothing when no provider is connected (or PayU is the only one and switched off)', async () => {
    h.providers = [];
    expect(await runReconcileSweep(ACCOUNT)).toEqual({ links: 0, refunds: 0, requests: 0, failures: 0 });
    expect(h.sql).toEqual([]);
  });
});
