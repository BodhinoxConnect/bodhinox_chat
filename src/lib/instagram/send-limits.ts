// Backlog 262 and 267: when an automated send of one Instagram account may go (INSTAGRAM_LIMIT_PROTECTION_ENABLED).
//
// All state is on the account's own row (instagram_accounts), so one account never slows another one down:
//   - sends_paused_until: Instagram limited the account (account-limit.ts). Automated sends wait for that time, then go on by
//     themselves, spaced out. Owners and admins are told once per limit, not once per message.
//   - send_next_at: the next free place. Each automated send takes one place with a single UPDATE, so several workers never take
//     the same one. The first SEND_BURST go at once; from then on one every SEND_GAP_MS.
// A send that must wait keeps the place it took: its caller parks the work as a queued job with that time and says 'reserved' when
// it comes back, so a burst of any size runs each job about twice. A place nobody comes back for is simply not used.
// A person's own message never asks here. With the switch off nothing here reads or writes.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { NotDispatchedError } from '@/lib/jobs/not-dispatched';
import { instagramAccountLimit } from './account-limit';
import { instagramLimitProtectionEnabled } from './config';

/**
 * Not documented by Meta: our own careful values. Its limits are far higher (100 text messages per second, 750 private replies per
 * hour and account: developers.facebook.com/docs/instagram-platform/overview, "Messaging rate limits").
 */
export const SEND_GAP_MS = 1000;
export const SEND_BURST = 10;

const MINUTE_MS = 60_000;
/** Meta says "wait and retry" for a limit and names no time (docs/graph-api/guides/error-handling), so these are ours too. */
export const RATE_PAUSE_MS = 10 * MINUTE_MS;
/** Limited again within this time after the last pause: wait longer. */
export const REPEATED_RATE_PAUSE_MS = 60 * MINUTE_MS;
export const BLOCKED_PAUSE_MS = 6 * 60 * MINUTE_MS;

const worker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/**
 * Takes the account's next place: null when the send may go now, else the time it must wait for. `reserved`: this send already
 * waited for a place it took, so only a pause can hold it again. The caller checks the switch.
 */
export async function takeSendTurn(tx: TenantTransaction, accountId: string, instagramAccountId: string, now: Date, reserved = false): Promise<Date | null> {
  const [row] = await tx.$queryRaw<{ place: Date; paused: boolean }[]>`
    UPDATE instagram_accounts
    SET send_next_at=GREATEST(send_next_at, sends_paused_until, ${now}::timestamptz) + ${SEND_GAP_MS}::int * interval '1 millisecond'
    WHERE account_id=${accountId}::uuid AND id=${instagramAccountId}::uuid
      AND (NOT ${reserved}::boolean OR sends_paused_until > ${now}::timestamptz)
    RETURNING send_next_at - ${SEND_GAP_MS}::int * interval '1 millisecond' AS place, COALESCE(sends_paused_until > ${now}::timestamptz, false) AS paused`;
  if (!row) return null;
  const place = new Date(row.place).getTime();
  if (row.paused) return new Date(place);
  const from = place - (SEND_BURST - 1) * SEND_GAP_MS;
  return from > now.getTime() ? new Date(from) : null;
}

/** takeSendTurn for the Instagram account of a conversation; null while the switch is off or the chat has no account. */
export async function conversationSendTurn(accountId: string, conversationId: string, reserved = false, now: Date = new Date()): Promise<Date | null> {
  if (!instagramLimitProtectionEnabled()) return null;
  return worker(accountId, async (tx) => {
    const [chat] = await tx.$queryRaw<{ id: string | null }[]>`SELECT instagram_account_id::text AS id FROM conversations
      WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid AND channel='instagram'`;
    return chat?.id ? takeSendTurn(tx, accountId, chat.id, now, reserved) : null;
  });
}

/** An automated send held back before Meta was asked, because the account is limited now: its intent is 'failed', never unclear. */
export class SendsPausedError extends NotDispatchedError {
  constructor() { super('Instagram limits this account now'); }
}

/** The stored pause as InstagramTarget carries it; nothing while the switch is off. */
export const pauseOf = (until: Date | null | undefined): { sendsPausedUntil?: Date } =>
  (until && instagramLimitProtectionEnabled() ? { sendsPausedUntil: new Date(until) } : {});

/** Whether a failed send certainly did not go because the account is limited: Meta said so, or it was held back before Meta was asked. */
export const heldByLimit = (error: unknown): boolean => instagramLimitProtectionEnabled()
  && (instagramAccountLimit(error) !== null || error instanceof SendsPausedError);

/**
 * Instagram refused a send: when that is a limit of the account, its automated sends pause and the team is told. Any other error does
 * nothing. Never throws, so the caller's own error handling is unchanged. A refusal during a pause does not make it longer (many
 * sends can be under way at once), except when a rate limit turns out to be a block.
 */
export async function noteAccountLimit(accountId: string, instagramAccountId: string, error: unknown, now: Date = new Date()): Promise<void> {
  const kind = instagramAccountLimit(error);
  if (!kind || !instagramLimitProtectionEnabled()) return;
  try {
    await worker(accountId, async (tx) => {
      const [row] = await tx.$queryRaw<{ until: Date | null; reason: string | null; username: string | null }[]>`
        SELECT sends_paused_until AS until, sends_paused_reason AS reason, username FROM instagram_accounts
        WHERE account_id=${accountId}::uuid AND id=${instagramAccountId}::uuid AND status<>'disconnected' FOR UPDATE`;
      if (!row) return;
      const last = row.until ? new Date(row.until).getTime() : 0;
      const worse = kind === 'blocked' && row.reason !== 'blocked';
      if (last > now.getTime() && !worse) return;
      const repeated = last > now.getTime() - REPEATED_RATE_PAUSE_MS;
      const pause = kind === 'blocked' ? BLOCKED_PAUSE_MS : repeated ? REPEATED_RATE_PAUSE_MS : RATE_PAUSE_MS;
      await tx.$executeRaw`UPDATE instagram_accounts SET sends_paused_until=${new Date(now.getTime() + pause)}::timestamptz, sends_paused_reason=${kind}
        WHERE account_id=${accountId}::uuid AND id=${instagramAccountId}::uuid`;
      // Limited again right after a pause is the same event: the settings page shows the new time.
      if (repeated && !worse) return;
      const { notifyAdminsTx } = await import('./health');
      await notifyAdminsTx(tx, accountId, instagramAccountId, kind === 'blocked' ? 'sendsBlocked' : 'sendsLimited', row.username,
        { minutes: pause / MINUTE_MS, hours: pause / (60 * MINUTE_MS) });
    });
  } catch (failed) {
    console.error('[instagram] send pause not stored', { error: failed instanceof Error ? failed.name : 'unknown' });
  }
}

/** Instagram refused a public comment reply for good (not a limit, not a dead token): shown on the account, told at most once a day. */
export async function notePublicReplyRefusedTx(tx: TenantTransaction, accountId: string, instagramAccountId: string, now: Date): Promise<void> {
  if (!instagramLimitProtectionEnabled()) return;
  const [first] = await tx.$queryRaw<{ username: string | null; told: boolean }[]>`
    WITH old AS (SELECT id, public_reply_refused_at AS at FROM instagram_accounts
      WHERE account_id=${accountId}::uuid AND id=${instagramAccountId}::uuid FOR UPDATE)
    UPDATE instagram_accounts a SET public_reply_refused_at=${now}::timestamptz FROM old WHERE a.account_id=${accountId}::uuid AND a.id=old.id
    RETURNING a.username, COALESCE(old.at > ${now}::timestamptz - interval '1 day', false) AS told`;
  if (!first || first.told) return;
  const { notifyAdminsTx } = await import('./health');
  await notifyAdminsTx(tx, accountId, instagramAccountId, 'publicReplyRefused', first.username);
}
