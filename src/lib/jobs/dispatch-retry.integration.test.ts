// Batch D on a real PostgreSQL: the bounded rate-limit retry re-sends only through a 'failed' intent,
// never touches an 'unknown' one, and logs ids and reason codes only (send_retry_log, worker role).
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { dispatchOnce, UncertainDispatchError } from './dispatch';
import { dispatchWithTransientRetry } from './dispatch-retry';

const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const account = randomUUID(), user = randomUUID();
let owner: pg.Client;
let conversation = '';

const refusal = (code: number, httpStatus = 400) => new MetaApiError(`(#${code}) refused`, { code, httpStatus });
const intentOf = async (key: string) => (await owner.query(
  'SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${account}:${key}`])).rows[0]?.status ?? null;
const logFor = async () => (await owner.query(
  'SELECT outcome, attempt, reason_code, provider_message_id FROM send_retry_log WHERE account_id=$1 AND conversation_id=$2 ORDER BY created_at, attempt, outcome DESC',
  [account, conversation])).rows.map((r) => `${r.outcome}#${r.attempt}:${r.reason_code}${r.provider_message_id ? `:${r.provider_message_id}` : ''}`);
const clearLog = () => owner.query('DELETE FROM send_retry_log WHERE account_id=$1', [account]);
const noSleep = async () => {};
const retry = <T,>(key: string, send: () => Promise<T>, extra: Partial<Parameters<typeof dispatchWithTransientRetry<T>>[3]> = {}) =>
  dispatchWithTransientRetry(account, key, send, { source: 'flow', conversationId: conversation, sleep: noSleep, ...extra });

describe.skipIf(!ownerUrl || !workerUrl)('automatic retry of rate-limited sends on PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getWorkerPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_worker') throw new Error('Requires constrained test worker credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Retry test','test-only-hash')", [user, `${user}@example.invalid`]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Retry test',$2)", [account, user]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, user]);
    const contact = (await owner.query("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Retry customer',$3) RETURNING id",
      [account, user, `+1419${String(Date.now()).slice(-7)}`])).rows[0].id;
    conversation = (await owner.query('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id',
      [account, user, contact])).rows[0].id;
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM outbound_intents WHERE account_id=$1', [account]);
      await owner.query('DELETE FROM accounts WHERE id=$1', [account]);
      await owner.query('DELETE FROM auth_users WHERE id=$1', [user]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('a 5xx is ambiguous: unknown, sent once, no rows, and never sent again', async () => {
    await clearLog();
    const key = `retry_test:${randomUUID()}`;
    const send = vi.fn(async () => { throw refusal(130429, 500); });
    await expect(retry(key, send)).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await intentOf(key)).toBe('unknown');
    expect(await logFor()).toEqual([]);
    await expect(retry(key, send)).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await intentOf(key)).toBe('unknown');
  });

  it('a permanent refusal is failed and never retried', async () => {
    await clearLog();
    for (const code of [131026, 131047]) {
      const key = `retry_test:${randomUUID()}`;
      const send = vi.fn(async () => { throw refusal(code); });
      await expect(retry(key, send)).rejects.toMatchObject({ code });
      expect(send).toHaveBeenCalledTimes(1);
      expect(await intentOf(key)).toBe('failed');
    }
    expect(await logFor()).toEqual([]);
  });

  it('a rate limit is retried exactly twice, then given up; a later plain dispatch does not send', async () => {
    await clearLog();
    const key = `retry_test:${randomUUID()}`;
    const send = vi.fn(async () => { throw refusal(130429); });
    await expect(retry(key, send)).rejects.toMatchObject({ code: 130429 });
    expect(send).toHaveBeenCalledTimes(3);
    expect(await intentOf(key)).toBe('failed');
    expect(await logFor()).toEqual(['retrying#1:meta_130429', 'retrying#2:meta_130429', 'gave_up#2:meta_130429']);
    await expect(dispatchOnce(account, key, send)).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('a rate limit then success is accepted once; a replay returns the stored result', async () => {
    await clearLog();
    const key = `retry_test:${randomUUID()}`;
    const send = vi.fn().mockRejectedValueOnce(refusal(131056)).mockResolvedValueOnce({ whatsapp_message_id: 'wamid.retry.1' });
    const result = await retry(key, send, { providerMessageId: (r: { whatsapp_message_id: string }) => r.whatsapp_message_id });
    expect(result).toEqual({ whatsapp_message_id: 'wamid.retry.1' });
    expect(await intentOf(key)).toBe('accepted');
    expect(await logFor()).toEqual(['retrying#1:meta_131056', 'sent#1:meta_131056:wamid.retry.1']);
    expect(await retry(key, send)).toEqual({ whatsapp_message_id: 'wamid.retry.1' });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('a rate limit then an ambiguous outcome stays unknown and is never sent again', async () => {
    await clearLog();
    const key = `retry_test:${randomUUID()}`;
    const send = vi.fn().mockRejectedValueOnce(refusal(130429)).mockRejectedValueOnce(refusal(131000, 500));
    await expect(retry(key, send)).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await intentOf(key)).toBe('unknown');
    expect(await logFor()).toEqual(['retrying#1:meta_130429', 'stopped#1:outcome_uncertain']);
    await expect(retry(key, send)).rejects.toBeInstanceOf(UncertainDispatchError);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('a recheck refusal after the wait stops before any re-send', async () => {
    await clearLog();
    const key = `retry_test:${randomUUID()}`;
    const send = vi.fn(async () => { throw refusal(130429); });
    await expect(retry(key, send, { recheck: async () => 'opted_out' })).rejects.toMatchObject({ code: 130429 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await intentOf(key)).toBe('failed');
    expect(await logFor()).toEqual(['retrying#1:meta_130429', 'stopped#1:opted_out']);
  });
});
