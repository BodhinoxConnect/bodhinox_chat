// v1.3-q: who queues a receipt, and what the worker does with each answer. read-receipts.integration.test.ts covers the SQL.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: [] as unknown[], suspended: false, number: vi.fn(), tenants: [] as unknown[] }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}), getPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (ctx: unknown, run: (tx: unknown) => unknown) => { h.tenants.push(ctx); return run({ $queryRaw: async () => h.rows }); },
}));
vi.mock('@/lib/billing/suspension', () => ({ isSuspended: async () => h.suspended }));
vi.mock('./numbers', async (original) => ({ ...(await original<typeof import('./numbers')>()), getNumberConfig: h.number }));
vi.mock('./encryption', () => ({ decrypt: (value: string) => `plain-${value}` }));

import { NoNumberError } from './numbers';
import { handleMarkReadJob, queueReadReceipts, readReceiptsEnabled } from './read-receipts';

const accountId = randomUUID();
const payload = { conversationId: randomUUID(), messageId: randomUUID() };
const meta = vi.fn();
const answer = (status: number, code = 100) => async () => new Response(
  JSON.stringify(status < 300 ? { success: true } : { error: { message: 'secret 919812345678', code } }), { status });

beforeEach(() => {
  vi.stubEnv('READ_RECEIPTS_ENABLED', 'true');
  vi.stubGlobal('fetch', meta);
  h.rows = [{ message_id: 'wamid.1', whatsapp_config_id: 'number-1' }];
  h.suspended = false;
  h.tenants = [];
  h.number.mockReset().mockResolvedValue({ phone_number_id: 'pn-1', access_token: 'tok', status: 'connected' });
  meta.mockReset().mockImplementation(answer(200));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('readReceiptsEnabled', () => {
  it('is on only for exactly "true"', () => {
    expect(readReceiptsEnabled({ READ_RECEIPTS_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', 'on', 'false']) expect(readReceiptsEnabled({ READ_RECEIPTS_ENABLED: value })).toBe(false);
  });
});

describe('queueReadReceipts', () => {
  const insert = vi.fn();
  const queue = (role: 'agent' | 'viewer', ids: string[]) =>
    queueReadReceipts({ $executeRaw: insert } as unknown as Parameters<typeof queueReadReceipts>[0], { accountId, role }, ids);
  beforeEach(() => { insert.mockReset().mockResolvedValue(1); });
  it('runs no query with the switch off, for a viewer, or for no chats', async () => {
    expect(await queue('agent', ['not-a-uuid'])).toBe(0);
    expect(await queue('viewer', [payload.conversationId])).toBe(0);
    expect(await queue('agent', [])).toBe(0);
    vi.stubEnv('READ_RECEIPTS_ENABLED', '');
    expect(await queue('agent', [payload.conversationId])).toBe(0);
    expect(insert).not.toHaveBeenCalled();
  });
  it('runs one statement for an agent', async () => {
    expect(await queue('agent', [payload.conversationId])).toBe(1);
    expect(insert).toHaveBeenCalledTimes(1);
  });
});

describe('handleMarkReadJob', () => {
  const run = (over: Record<string, unknown> = {}) => handleMarkReadJob(accountId, { ...payload, ...over });

  it('asks Meta to mark the stored message as read, inside the workspace of the job', async () => {
    await run();
    expect(h.tenants).toEqual([{ accountId, role: 'owner' }]);
    expect(h.number).toHaveBeenCalledWith(expect.anything(), accountId, 'number-1');
    expect(meta).toHaveBeenCalledTimes(1);
    expect(meta.mock.calls[0][1].headers.Authorization).toBe('Bearer plain-tok');
    expect(JSON.parse(meta.mock.calls[0][1].body)).toEqual({ messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.1' });
  });

  it('makes no call with the switch off, for a row that no longer qualifies, when suspended, or without a working number', async () => {
    vi.stubEnv('READ_RECEIPTS_ENABLED', 'false');
    await run();
    expect(h.tenants).toEqual([]);
    vi.stubEnv('READ_RECEIPTS_ENABLED', 'true');
    h.rows = [];
    await run();
    h.rows = [{ message_id: 'wamid.1' }];
    h.suspended = true;
    await run();
    h.suspended = false;
    h.number.mockRejectedValue(new NoNumberError('none'));
    await run();
    h.number.mockResolvedValue({ phone_number_id: 'pn-1', access_token: '', status: 'disconnected' });
    await run();
    expect(meta).not.toHaveBeenCalled();
  });

  it('fails the attempt when the number cannot be read, so the job is tried again', async () => {
    h.number.mockRejectedValue(new Error('database unavailable'));
    await expect(run()).rejects.toThrow('database unavailable');
    expect(meta).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 404])('drops a %i and logs only the codes', async (status) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    meta.mockImplementation(answer(status, 131009));
    await run();
    expect(warn.mock.calls).toEqual([['[read receipt] dropped', { code: 131009, status }]]);
  });

  it.each([429, 500, 503])('throws a plain error without content for a %i, so the job is tried again', async (status) => {
    meta.mockImplementation(answer(status));
    await expect(run()).rejects.toMatchObject({ name: 'Error', message: 'read receipt retry' });
  });

  it('tries again after a timeout', async () => {
    meta.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
    await expect(run()).rejects.toMatchObject({ name: 'Error', message: 'read receipt retry' });
  });

  it('refuses a payload without valid ids', async () => {
    await expect(run({ messageId: 'x' })).rejects.toThrow('Invalid job identifier');
    await expect(run({ conversationId: undefined })).rejects.toThrow('Invalid job identifier');
    expect(h.tenants).toEqual([]);
  });
});
