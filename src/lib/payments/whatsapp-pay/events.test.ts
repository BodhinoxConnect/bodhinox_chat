import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ jobs: [] as { type: string; payload: string; dedupe: string }[], contexts: [] as unknown[] }));

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => 'worker' }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (context: unknown, op: (tx: unknown) => unknown, client: unknown) => {
    h.contexts.push({ context, client });
    return op({
      $executeRaw: async (_s: TemplateStringsArray, type: string, _tenant: string, payload: string, dedupe: string) => {
        h.jobs.push({ type, payload, dedupe });
        return 1;
      },
    });
  },
}));

import { isWaPayStatus, queueWaPayEvent, WA_PAY_EVENT_JOB } from './events';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const REF = 'wp_' + 'A'.repeat(32);
const entry = (status: string, extra: Record<string, unknown> = {}, reference: unknown = REF) => ({
  id: 'wamid.X', type: 'payment', status, recipient_id: '919800000000',
  payment: {
    reference_id: reference, amount: { value: 49900, offset: 100 }, currency: 'INR',
    transaction: { id: 'order_O1', pg_transaction_id: 'pay_P1', status: status === 'captured' ? 'success' : 'pending',
      error: { code: 'X', reason: 'Card of Asha declined' } },
  },
  ...extra,
});

beforeEach(() => { h.jobs = []; h.contexts = []; });

describe('isWaPayStatus', () => {
  it('is true only for a payment status with one of our wp_ references', () => {
    expect(isWaPayStatus(entry('captured'))).toBe(true);
    expect(isWaPayStatus(entry('captured', { type: undefined }))).toBe(false);
    expect(isWaPayStatus({ ...entry('captured'), type: 'message' })).toBe(false);
    expect(isWaPayStatus(entry('captured', {}, 'order-123'))).toBe(false);
    expect(isWaPayStatus(entry('captured', {}, 'wp_short'))).toBe(false);
    for (const bad of [null, undefined, 'x', 1, { type: 'payment' }, { type: 'payment', payment: null }, { type: 'payment', payment: [] }])
      expect(isWaPayStatus(bad)).toBe(false);
  });
});

describe('queueWaPayEvent', () => {
  it('writes nothing for a foreign or malformed reference', async () => {
    await expect(queueWaPayEvent(ACCOUNT, entry('captured', {}, 'pl_foreign'))).resolves.toBe(false);
    await expect(queueWaPayEvent(ACCOUNT, { status: 'captured', payment: 'x' })).resolves.toBe(false);
    await expect(queueWaPayEvent(ACCOUNT, { status: 'captured' })).resolves.toBe(false);
    expect(h.jobs).toEqual([]);
    expect(h.contexts).toEqual([]);
  });

  it('queues one worker job holding only the reference and a hint', async () => {
    await expect(queueWaPayEvent(ACCOUNT, entry('captured'))).resolves.toBe(true);
    expect(h.jobs).toHaveLength(1);
    expect(h.jobs[0].type).toBe(WA_PAY_EVENT_JOB);
    expect(JSON.parse(h.jobs[0].payload)).toEqual({ referenceId: REF, hint: 'captured' });
    expect(h.jobs[0].payload).not.toMatch(/49900|9800000000|Asha|declined|INR/);
    expect(h.contexts[0]).toEqual({ context: { accountId: ACCOUNT, role: 'owner' }, client: 'worker' });
  });

  it('dedupes a duplicate delivery and tells pending, failed and captured apart', async () => {
    await queueWaPayEvent(ACCOUNT, entry('captured'));
    await queueWaPayEvent(ACCOUNT, entry('captured'));
    await queueWaPayEvent(ACCOUNT, entry('pending'));
    await queueWaPayEvent(ACCOUNT, { status: 'pending', payment: { reference_id: REF, transaction: { id: 'order_O1', status: 'failed' } } });
    const [a, b, pending, failed] = h.jobs.map((j) => j.dedupe);
    expect(a).toBe(b);
    expect(a).toBe(`wapay-event:${ACCOUNT}:${REF}:captured:pay_P1`);
    expect(pending).not.toBe(a);
    expect(pending).toContain(':pending:');
    expect(failed).toBe(`wapay-event:${ACCOUNT}:${REF}:failed:order_O1`);
    expect(JSON.parse(h.jobs[3].payload)).toEqual({ referenceId: REF, hint: 'failed' });
  });

  it('sanitises transaction ids in the dedupe key', async () => {
    await queueWaPayEvent(ACCOUNT, { status: 'captured', payment: { reference_id: REF, transaction: { pg_transaction_id: 'pay_1:$(x)' + 'y'.repeat(100) } } });
    expect(h.jobs[0].dedupe).toMatch(/^wapay-event:[0-9a-f-]+:wp_A{32}:captured:[A-Za-z0-9_]{1,64}$/);
  });
});
