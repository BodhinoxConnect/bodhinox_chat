// ie-a: whether an automated marketing template may go to a person now. Server only.
//
// Guarded: WhatsApp templates whose local category is MARKETING, sent by a campaign, a sequence, a flow, a rule or a
// store-event rule. Every other send (utility, authentication or unknown category, replies in an open chat, Instagram,
// website chat, messages sent by hand) is allowed without being counted.
//
// S10b: while the workspace has marketing off, the same marketing templates of a sequence, flow or rule are skipped here, so the
// rest of the sequence, flow or rule goes on. A campaign pauses instead (whatsapp/broadcast-core).
//
// Called before the send's outbound intent is claimed:
//   hold   quiet hours: nothing is written, so the send claims its one intent for the first time when it wakes up
//   skip   the person already has the workspace's weekly number of marketing messages, or the workspace has marketing off
//   allow  `reserved` when the send holds a slot of the limit (a send_guard_ledger row), `taken` when this call took it
// A flow or rule template that answers the customer (they wrote in the last REPLY_WINDOW_MS) is a reply, so it is allowed
// at any hour and not counted.
// The slot is taken under a lock per contact, so two workers cannot both take the last one. It is kept when the send went
// out or its outcome is unclear, and given back (releaseSendGuard, releaseUnsent, releaseUntried) only when it was
// definitely not sent.
// A crash between the two leaves a counted slot: the limit errs towards sending less.
import { nextWindowOpening } from '@/lib/broadcasts/send-window';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { refusedBeforeProvider } from '@/lib/jobs/dispatch';
import { isDryRun } from '@/lib/runtime/dry-run-guard';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { marketingRefusal, TEMPLATE_NOT_SYNCED } from '@/lib/contacts/marketing-off';
import { sendGuardEnabled } from './flag';
import { readSendGuard, type ActiveSendGuard } from './settings';
import { contactTimeZone } from './zone';

export type { ActiveSendGuard } from './settings';
export type SendGuardSource = 'campaign' | 'sequence' | 'flow' | 'automation' | 'store_rule';
export type SendGuardVerdict =
  | { kind: 'allow'; reserved: boolean; taken?: boolean }
  | { kind: 'hold'; until: Date }
  /** `unsynced`: marketing is off and the template has no local row, so its category is not known. */
  | { kind: 'skip'; reason: 'marketing_limit' | 'marketing_off'; unsynced?: true };

/** Stored on a campaign recipient the limit skipped (English, like 'Contact opted out'). */
export const MARKETING_LIMIT_SKIP_MESSAGE = 'Weekly marketing limit reached for this contact';
const LIMIT_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** How recent the customer's last WhatsApp message must be for a flow's or rule's template to be a reply to it. */
export const REPLY_WINDOW_MS = 15 * 60_000;

/** When to run a held send again: a few seconds ahead at least, so a worker with a slow clock cannot spin. */
export const guardWakeAt = (until: Date): Date => new Date(Math.max(until.getTime(), Date.now() + 5_000));

/** One campaign recipient: every phone variant, pass and "Retry failed" of the row is the same slot. */
export const broadcastGuardKey = (broadcastId: string, recipientRowId: string) => `broadcast:${broadcastId}:${recipientRowId}`;
/** One sequence message in one round of a subscription. */
export const sequenceGuardKey = (subscriptionId: string, messageId: string, subscribedAt: Date) =>
  `sequence:${subscriptionId}:${messageId}:${subscribedAt.toISOString()}`;

const worker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** The workspace's guard, or null when nothing is guarded (switch off, a dry run, or neither setting active). */
export async function loadActiveSendGuard(accountId: string, tx?: TenantTransaction): Promise<ActiveSendGuard | null> {
  if (!sendGuardEnabled() || isDryRun()) return null;
  const guard = tx ? await readSendGuard(tx, accountId) : await worker(accountId, (t) => readSendGuard(t, accountId));
  return guard.settings.quietHoursEnabled || guard.settings.weeklyMarketingLimit !== null ? guard : null;
}

/** When a marketing message held now may go out, or null outside quiet hours. Pure. */
export function quietHoldUntil(guard: ActiveSendGuard, phone: string | null | undefined, now: Date): Date | null {
  const { quietHoursEnabled, quietStart, quietEnd } = guard.settings;
  if (!quietHoursEnabled) return null;
  // The allowed window is the rest of the day.
  return nextWindowOpening(now, { start: quietEnd, end: quietStart, timeZone: contactTimeZone(phone) ?? guard.workspaceZone });
}

export async function checkSendGuard(input: {
  accountId: string;
  contactId: string | null;
  /** The number the message goes to; read from the contact when left out. */
  phone?: string | null;
  /** The local template row's category; none (no row) is never held or counted, only skipped while marketing is off. */
  category: string | null | undefined;
  /** Names this one send across retries and wake-ups. */
  key: string;
  source: SendGuardSource;
  now?: Date;
  /** From loadActiveSendGuard, to read the settings once per pass. */
  guard?: ActiveSendGuard | null;
  /** The caller's worker transaction; the slot then commits with it. */
  tx?: TenantTransaction;
}): Promise<SendGuardVerdict> {
  const { accountId, contactId, key } = input;
  // Not for a caller that loaded the guard itself: a campaign has its own check, a store offer may hold a utility template.
  const off = input.guard === undefined && !isDryRun() ? await marketingRefusal(accountId, input.category ? { category: input.category } : null, input.tx) : null;
  if (off) return { kind: 'skip', reason: 'marketing_off', ...(off.code === TEMPLATE_NOT_SYNCED ? { unsynced: true as const } : {}) };
  if (!sendGuardEnabled() || isDryRun() || input.category?.toUpperCase() !== 'MARKETING') return { kind: 'allow', reserved: false };
  const guard = input.guard !== undefined ? input.guard : await loadActiveSendGuard(accountId, input.tx);
  if (!guard) return { kind: 'allow', reserved: false };
  const now = input.now ?? new Date();
  const inTx = <T>(work: (tx: TenantTransaction) => Promise<T>) => (input.tx ? work(input.tx) : worker(accountId, work));

  if (contactId && (input.source === 'flow' || input.source === 'automation')) {
    const [reply] = await inTx((tx) => tx.$queryRaw<unknown[]>`
      SELECT 1 FROM conversations c JOIN messages m ON m.account_id=c.account_id AND m.conversation_id=c.id
      WHERE c.account_id=${accountId}::uuid AND c.contact_id=${contactId}::uuid AND c.channel='whatsapp'
        AND m.sender_type='customer' AND m.created_at > ${new Date(now.getTime() - REPLY_WINDOW_MS)} LIMIT 1`);
    if (reply) return { kind: 'allow', reserved: false };
  }

  if (guard.settings.quietHoursEnabled) {
    let phone = input.phone ?? null;
    if (!phone && contactId) {
      const [contact] = await inTx((tx) => tx.$queryRaw<{ phone: string | null }[]>`
        SELECT phone FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`);
      phone = contact?.phone ?? null;
    }
    const until = quietHoldUntil(guard, phone, now);
    if (until) return { kind: 'hold', until };
  }

  const limit = guard.settings.weeklyMarketingLimit;
  if (limit === null || !contactId) return { kind: 'allow', reserved: false };
  return inTx(async (tx): Promise<SendGuardVerdict> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`send-guard:${accountId}:${contactId}`}, 0))`;
    const [state] = await tx.$queryRaw<{ mine: boolean; used: number }[]>`SELECT
      EXISTS (SELECT 1 FROM send_guard_ledger WHERE account_id=${accountId}::uuid AND guard_key=${key}) AS mine,
      (SELECT count(*)::int FROM send_guard_ledger WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid
        AND created_at > ${new Date(now.getTime() - LIMIT_WINDOW_MS)}) AS used`;
    // A retry or a wake-up of the same send never counts twice.
    if (state.mine) return { kind: 'allow', reserved: true };
    if (state.used >= limit) return { kind: 'skip', reason: 'marketing_limit' };
    await tx.$executeRaw`INSERT INTO send_guard_ledger(account_id, contact_id, guard_key, source, created_at)
      VALUES(${accountId}::uuid, ${contactId}::uuid, ${key}, ${input.source}, ${now})`;
    return { kind: 'allow', reserved: true, taken: true };
  });
}

/**
 * Gives a slot back. Only for a send that was definitely not sent, never after an unclear outcome. Best-effort: a slot
 * that could not be given back stays counted.
 */
export async function releaseSendGuard(accountId: string, key: string): Promise<void> {
  if (!sendGuardEnabled() || isDryRun()) return;
  try {
    await worker(accountId, (tx) => tx.$executeRaw`DELETE FROM send_guard_ledger WHERE account_id=${accountId}::uuid AND guard_key=${key}`);
  } catch (error) {
    console.error('[send-guard] slot not released', { error: error instanceof Error ? error.name : 'unknown' });
  }
}

/**
 * True when this error proves nothing reached the person: Meta refused it (4xx) or it was refused before Meta was called.
 * Anything else is not proof, including a database error after the send (dispatchOnce could not record the outcome).
 */
export function definitelyNotSent(error: unknown): boolean {
  return (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) || refusedBeforeProvider(error);
}

/** releaseSendGuard for a failed send, when the error (or the watched send, see watchSend) proves it was not sent. */
export async function releaseUnsent(accountId: string, key: string, error: unknown, stopped = false): Promise<void> {
  if (sendGuardEnabled() && (stopped || definitelyNotSent(error))) await releaseSendGuard(accountId, key);
}

/** Raised by the template sender's own checks, always before Meta is called: a paused chat (a person took over) or a suspended workspace. */
const STOPPED_BEFORE_SEND = new Set(['BotRepliesPausedError', 'ConsentSuppressedError', 'WorkspaceSuspendedError']);

/**
 * A send whose own checks stopped it. dispatchOnce reports such a stop as an unclear outcome, so the caller cannot tell
 * from its error: it runs `send` inside dispatchOnce and asks `stopped` afterwards. False when dispatchOnce never ran the
 * send (an earlier attempt's outcome stands) and after any other error.
 */
export function watchSend<T>(send: () => Promise<T>): { send: () => Promise<T>; stopped: () => boolean } {
  let stopped = false;
  return {
    send: async () => {
      stopped = false;
      try {
        return await send();
      } catch (error) {
        stopped = error instanceof Error && STOPPED_BEFORE_SEND.has(error.name);
        throw error;
      }
    },
    stopped: () => stopped,
  };
}

/**
 * After a flow's or rule's template step that held a slot: gives it back when no outbound intent exists under the same key,
 * so the step ended before anything could be sent. An attempt that was made keeps its slot (or gave it back itself).
 */
export async function releaseUntried(accountId: string, key: string): Promise<void> {
  if (!sendGuardEnabled() || isDryRun()) return;
  try {
    await worker(accountId, (tx) => tx.$executeRaw`DELETE FROM send_guard_ledger WHERE account_id=${accountId}::uuid AND guard_key=${key}
      AND NOT EXISTS (SELECT 1 FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${key}`})`);
  } catch (error) {
    console.error('[send-guard] slot not released', { error: error instanceof Error ? error.name : 'unknown' });
  }
}
