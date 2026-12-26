// v2.3-b: every bulk SMS sender of one connection shares one rate, over all jobs and workers (the method of lib/whatsapp/send-pacing): each send
// takes the next free slot on the connection's row in one UPDATE, by the database clock, then waits for it without holding a connection.
// A test SMS an admin sends takes no slot.
import { smsAdapter, smsWorkerTx } from './connection';
import type { SmsProvider } from './types';

/** Milliseconds between two SMS: a tenth slower than the provider allows, which leaves room for tests and store or flow SMS. */
export const smsIntervalMs = (provider: SmsProvider): number => Math.ceil(60_000 / (smsAdapter(provider).ratePerMinute * 0.9));

/** Takes the next slot; returns how long to wait for it (0 also when there is no connection: sendSms then refuses). */
export async function reserveSmsSlot(accountId: string, intervalMs: number): Promise<number> {
  const [row] = await smsWorkerTx(accountId, (tx) => tx.$queryRaw<{ wait_ms: number }[]>`
    UPDATE sms_connections SET next_send_at = GREATEST(next_send_at, clock_timestamp()) + ${intervalMs}::int * interval '1 millisecond'
    WHERE account_id=${accountId}::uuid
    RETURNING GREATEST(0, ceil(EXTRACT(EPOCH FROM (next_send_at - ${intervalMs}::int * interval '1 millisecond' - clock_timestamp())) * 1000))::int AS wait_ms`);
  return row?.wait_ms ?? 0;
}

export async function paceSms(accountId: string, intervalMs: number): Promise<void> {
  const wait = await reserveSmsSlot(accountId, intervalMs);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}
