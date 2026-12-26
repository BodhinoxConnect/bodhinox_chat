import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Each withTenant call gets a fake transaction that records the SQL values it was given.
const calls: { sql: string; values: unknown[] }[] = [];
const failing = { sql: '' };
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => {
    const record = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      calls.push({ sql, values });
      if (failing.sql && sql.includes(failing.sql)) throw new Error('database text');
      return sql.includes('INSERT INTO outbound_intents') ? [{ id: '00000000-0000-4000-8000-000000000001' }] : 1;
    };
    return fn({ $queryRaw: record, $executeRaw: record });
  },
}));

import { dispatchOnce, dispatchOnceOrUncertain, NotDispatchedError, UncertainDispatchError } from './dispatch';
import { ConsentSuppressedError } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { NoNumberError } from '@/lib/whatsapp/numbers';
import { TemplateSendRefusedError } from '@/lib/whatsapp/template-send-params';
import { InstagramGraphInputError } from '@/lib/instagram/graph';
import { StagingSendRefusedError } from '@/lib/runtime/staging-guard';

const ACCOUNT = '00000000-0000-4000-8000-0000000000aa';
const settled = () => calls.find((call) => call.sql.includes('UPDATE outbound_intents SET status='))?.values;

describe('dispatchOnceOrUncertain', () => {
  beforeEach(() => { calls.length = 0; failing.sql = ''; });
  afterEach(() => { failing.sql = ''; });

  it.each(['INSERT INTO outbound_intents', 'UPDATE outbound_intents'])('a database error on %s is an unclear send without the database text', async (sql) => {
    failing.sql = sql;
    const send = vi.fn(async () => 'sent');
    const error = await dispatchOnceOrUncertain(ACCOUNT, 'u1', send).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UncertainDispatchError);
    expect(String(error)).not.toContain('database text');
    expect(send).toHaveBeenCalledTimes(sql.startsWith('INSERT') ? 0 : 1);
    // Other callers still get the database error itself.
    await expect(dispatchOnce(ACCOUNT, 'u1', send)).rejects.toThrow('database text');
  });

  it('keeps the result, a refusal by Meta and a refusal before Meta as they are', async () => {
    expect(await dispatchOnceOrUncertain(ACCOUNT, 'u2', async () => 'sent')).toBe('sent');
    const refusals = [new MetaApiError('no', { httpStatus: 400 }), new NotDispatchedError('read failed'), new NoNumberError('other_channel')];
    for (const refusal of refusals) await expect(dispatchOnceOrUncertain(ACCOUNT, 'u3', async () => { throw refusal; })).rejects.toBe(refusal);
  });
});

describe('dispatchOnce outcome', () => {
  beforeEach(() => { calls.length = 0; });

  it('marks an Instagram conversation refused on a WhatsApp path as failed and rethrows it', async () => {
    await expect(dispatchOnce(ACCOUNT, 'k1', async () => { throw new NoNumberError('other_channel'); }))
      .rejects.toBeInstanceOf(NoNumberError);
    expect(settled()?.[0]).toBe('failed');
  });

  it('marks a local Instagram input refusal as failed', async () => {
    await expect(dispatchOnce(ACCOUNT, 'k2', async () => { throw new InstagramGraphInputError('Invalid Instagram object id'); }))
      .rejects.toBeInstanceOf(InstagramGraphInputError);
    expect(settled()?.[0]).toBe('failed');
  });

  it('marks a template this sender may not use as failed and rethrows the same error (backlog 75)', async () => {
    const refusal = new TemplateSendRefusedError('Product templates can only be sent from a campaign');
    await expect(dispatchOnce(ACCOUNT, 'k5', async () => { throw refusal; })).rejects.toBe(refusal);
    expect(settled()?.slice(0, 2)).toEqual(['failed', 'Refused before sending']);
  });

  it('marks a staging refusal as failed (refused before sending) and rethrows the same error', async () => {
    const refusal = new StagingSendRefusedError('whatsapp');
    await expect(dispatchOnce(ACCOUNT, 'k4', async () => { throw refusal; })).rejects.toBe(refusal);
    expect(settled()?.[0]).toBe('failed');
    expect(settled()?.[1]).toBe('Refused before sending');
  });

  it('marks an opted-out contact as failed (refused before sending), never unknown', async () => {
    const refusal = new ConsentSuppressedError();
    await expect(dispatchOnce(ACCOUNT, 'k6', async () => { throw refusal; })).rejects.toBe(refusal);
    expect(settled()?.slice(0, 2)).toEqual(['failed', 'Refused before sending']);
  });

  it('marks a send that reports it never left as failed and rethrows it', async () => {
    await expect(dispatchOnce(ACCOUNT, 'k5', async () => { throw new NotDispatchedError('read failed'); })).rejects.toBeInstanceOf(NotDispatchedError);
    expect(settled()?.[0]).toBe('failed');
  });

  it('still records any other failure as unknown and reports it as uncertain', async () => {
    await expect(dispatchOnce(ACCOUNT, 'k3', async () => { throw new Error('socket hang up'); }))
      .rejects.toBeInstanceOf(UncertainDispatchError);
    expect(settled()?.[0]).toBe('unknown');
  });
});
