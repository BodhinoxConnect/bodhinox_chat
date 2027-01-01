// Instagram comment private replies (Phase 11, design section 6; Stage 2 comment flows).
//
// The webhook processor (process-webhook.ts) records each comment once in
// instagram_comment_events (UNIQUE (instagram_account_id, comment_id)) and
// queues this job once per comment (dedupe igpr:<event id>; a catch-up run's igpr:<event id>:catchup:<run id>,
// v2.4-a) with status 'queued':
//   - { eventId }: a legacy comment rule matched. This job sends that rule's
//     text as ONE private reply (runPrivateReply).
//   - { eventId, flows, fallbackRuleId }: live ig_comment flows may take the
//     comment (Stage 2). runCommentFlowJob starts the first one that does
//     (resolving a "next post" flow against Graph first); the flow's private
//     reply step then sends through sendCommentPrivateReply. When no flow
//     takes it, the legacy rule (if any) runs as the fallback.
// Every private reply, from a rule or a flow:
//   - only while the event is still 'queued' and the comment is at most 7 days
//     old (else 'expired');
//   - through dispatchOnce('ig_private_reply:<comment_id>'), the same key on both
//     paths, so a comment never gets a second private reply and an ambiguous
//     outcome is recorded as 'unknown' and never sent again automatically;
//   - under Meta's 750 private replies per hour per professional account: at 700
//     sent/unknown in the last hour it is held back (the rule job is queued again
//     later; a flow step waits and retries) with no counter columns (the partial
//     index instagram_comment_events_rate_idx serves the count). An admin may set
//     a lower number per account (igp-b, INSTAGRAM_OWNER_LIMITS_ENABLED): a held DM then
//     reserves its own slot (ownerLimitWait) instead of trying again every 10 minutes. Both are
//     soft: the count and the send are separate steps, so parallel jobs can go
//     over by the replies in flight at that moment.
// A public reply under the comment (postCommentPublicReply) is sent at most
// once per comment (dispatch key ig-comment-reply:<comment_id>) and its id is
// kept on the event; never under a comment a catch-up run recorded unless its admin asked (v2.4-a). The account's own limits for public replies (igp-b: per hour,
// per post, 1 in N comments) are exact: each reply reserves public_reply_at under
// an advisory lock before it is sent, and one over a limit is skipped without an
// outbound intent. 'refused' (igp-c, INSTAGRAM_BACKUP_PUBLIC_REPLY_ENABLED) is never
// stored, the event is 'rejected': it only tells a flow step that Meta refused the DM
// just now, so the trigger's backup public reply may go. An automation's public reply wording is chosen inside the
// transaction that reserves the reply (v3.3-a, public-reply-rotation.ts). Nothing runs while Instagram is off (instagramConfig() ===
// null). No comment text, reply text, token or Meta message is logged.
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnce, NotDispatchedError, refusedBeforeProvider, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { decrypt } from '@/lib/whatsapp/encryption';
import { FLOW_TRIGGER_LIMITS, type IgCommentTriggerConfig } from '@/lib/flows/types';
import { effectiveTriggers } from '@/lib/flows/flow-triggers';
import { timerKey } from '@/lib/flows/timer-key';
import { igCommentSellingEnabled, igPublicReplyV2Enabled, instagramBackupPublicReplyEnabled, instagramConfig, instagramLimitProtectionEnabled, instagramOwnerLimitsEnabled, missingScopes } from './config';
import { recordHealthTx } from './health';
import {
  isMetaDmRefusal, isMetaThrottle, isMetaTokenInvalid, listMedia, metaErrorCode, quickRepliesFit, replyToComment, sendPrivateReply,
  validCommentReply, validInstagramText, type QuickReply,
  onConnection,
} from './graph';
import { isNextPost, pickPublicReply, usablePublicReplies, type MediaTime } from './comment-matching';
import { assignNextPosts, nextPostOf } from './next-posts';
import { takeNextWording, withCommenterUsername } from './public-reply-rotation';
import { INSTAGRAM_PRIVATE_REPLY_JOB } from './jobs';
import { effectiveDmHourlyLimit, PRIVATE_REPLY_HOURLY_GUARD, sampledIn } from './owner-limits';
import { instagramAccountLimit } from './account-limit';
import { heldByLimit, noteAccountLimit, notePublicReplyRefusedTx, RATE_PAUSE_MS, SEND_GAP_MS, takeSendTurn } from './send-limits';
import { JobHeldError } from '@/lib/jobs/queue';

export { PRIVATE_REPLY_HOURLY_GUARD };

/** (unconfirmed) Meta allows a private reply within 7 days of the comment; the live check confirms it. */
export const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** How long a rate-limited or throttled reply waits before the job (or the flow step) tries again. */
export const PRIVATE_REPLY_RETRY_MS = 10 * 60 * 1000;
/** Added to a reserved slot, so the DM that frees it has really left the hour when the job runs. */
const SLOT_MARGIN_MS = 60 * 1000;
/** A job this close to the reserved slot may use it (the clocks of the database and the worker differ a little). */
const SLOT_EARLY_MS = 30 * 1000;
/** At most this many flows are offered one comment (the webhook ranks them). */
const MAX_FLOW_CHOICES = 100;

export type PrivateReplyOutcome =
  | 'disabled' | 'noop' | 'sent' | 'unknown' | 'expired' | 'rejected' | 'no_rule' | 'rate_limited' | 'throttled'
  /** Meta refused this DM because of the person (isMetaDmRefusal); in memory only, stored as 'rejected'. */
  | 'refused';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface EventRow {
  comment_id: string;
  received_at: Date;
  /** v2.4-a: when the 7-day window started: the comment's Meta time for a catch-up comment, else received_at. */
  window_from: Date;
  status: string;
  instagram_account_id: string;
  flow_run_id: string | null;
  reply_text: string | null;
  rule_active: boolean | null;
  ig_user_id: string;
  account_status: string;
  scopes: string[] | null;
  access_token_enc: string | null;
  connection_kind: string | null;
  /** igp-b: the owner's own limit of comment DMs per hour; null = none. */
  dm_hourly_limit?: number | null;
  /** igp-b: the slot this DM reserved while the owner's limit holds it back. */
  private_reply_wait_until?: Date | null;
  contact_blocked: boolean;
  /** Stage 5: the commenter unsubscribed on Instagram (5D consent); null before Stage 5 rows load the column. */
  contact_opted_out?: boolean | null;
  /** The comment webhook's sender id, and the DM IGSID a private reply taught us (Unified Login), if any. */
  from_igsid?: string | null;
  dm_igsid?: string | null;
}

interface SendPlan {
  commentId: string; igUserId: string; instagramAccountId: string; tokenEnc: string; connectionKind: string | null; text: string;
  quickReplies?: QuickReply[];
  /** For adoptCommenterIgsid after the send: who commented, the IGSID already known, and the run that took the comment. */
  commenterId?: string | null; knownIgsid?: string | null; runId?: string | null;
  windowFrom: Date;
}

type Plan = { kind: 'done'; outcome: PrivateReplyOutcome; /** igp-b: rate_limited, and the slot reserved. */ waitUntil?: Date } | ({ kind: 'send' } & SendPlan);

const worker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** Queue a rule's job again for the slot it reserved (igp-b); one job per slot. */
async function requeueAt(tx: TenantTransaction, accountId: string, slots: { eventId: string; runAt: Date }[]): Promise<void> {
  if (!slots.length) return;
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at,max_attempts)
    SELECT ${INSTAGRAM_PRIVATE_REPLY_JOB},${accountId}::uuid,jsonb_build_object('eventId',s.id),
      'igpr:' || s.id || ':slot:' || s.ms,to_timestamp(s.ms / 1000.0),5
    FROM unnest(${slots.map((s) => s.eventId)}::text[],${slots.map((s) => s.runAt.getTime())}::bigint[]) AS s(id,ms)
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/** Queue this event's job again at `runAt`; the bucket keeps one job per retry slot. */
async function requeue(tx: TenantTransaction, accountId: string, eventId: string, reason: 'rate' | 'throttle', now: Date): Promise<void> {
  const runAt = new Date(now.getTime() + PRIVATE_REPLY_RETRY_MS);
  const bucket = Math.floor(now.getTime() / PRIVATE_REPLY_RETRY_MS);
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at,max_attempts)
    VALUES(${INSTAGRAM_PRIVATE_REPLY_JOB},${accountId}::uuid,${JSON.stringify({ eventId })}::jsonb,
      ${`igpr:${eventId}:${reason}:${bucket}`},${runAt},5)
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

async function settle(accountId: string, eventId: string, status: 'sent' | 'unknown' | 'rejected' | 'expired' | 'no_rule',
  now: Date): Promise<void> {
  const sentAt = status === 'sent' || status === 'unknown' ? now : null;
  await worker(accountId, (tx) => tx.$executeRaw`UPDATE instagram_comment_events
    SET private_reply_status=${status}, private_reply_at=COALESCE(${sentAt}::timestamptz, private_reply_at)
    WHERE account_id=${accountId}::uuid AND id=${eventId}::uuid AND private_reply_status='queued'`);
}

/** The event (locked), its account and whether the commenter is blocked. */
async function lockEvent(tx: TenantTransaction, accountId: string, eventId: string): Promise<EventRow | null> {
  const [row] = await tx.$queryRaw<EventRow[]>(Prisma.sql`
    SELECT e.comment_id, e.received_at, COALESCE(e.commented_at, e.received_at) AS window_from, e.private_reply_status AS status, e.instagram_account_id::text AS instagram_account_id,
      e.flow_run_id::text AS flow_run_id, e.from_igsid, e.dm_igsid, r.reply_text, r.active AS rule_active, a.ig_user_id, a.status AS account_status,
      a.scopes, a.access_token_enc, a.connection_kind, a.dm_hourly_limit, e.private_reply_wait_until, (ct.blocked_at IS NOT NULL) AS contact_blocked,
      (ct.instagram_opted_out_at IS NOT NULL) AS contact_opted_out
    FROM instagram_comment_events e
    JOIN instagram_accounts a ON a.account_id=e.account_id AND a.id=e.instagram_account_id
    LEFT JOIN instagram_comment_rules r ON r.account_id=e.account_id AND r.id=e.rule_id
    LEFT JOIN contact_channel_identities i ON i.account_id=e.account_id AND i.instagram_account_id=e.instagram_account_id
      AND i.external_id=COALESCE(e.dm_igsid, e.from_igsid)
    LEFT JOIN contacts ct ON ct.account_id=i.account_id AND ct.id=i.contact_id
    WHERE e.account_id=${accountId}::uuid AND e.id=${eventId}::uuid
    FOR UPDATE OF e`);
  return row ?? null;
}

const lockDmSlots = (tx: TenantTransaction, instagramAccountId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ig-dm-slots:${instagramAccountId}`}, 0))`;

/** A waiting DM that can still go out: its flow run is still active (a rule's DM has no run). */
const liveWait = Prisma.sql`e.private_reply_status='queued' AND e.private_reply_wait_until IS NOT NULL
  AND (e.flow_run_id IS NULL OR EXISTS (SELECT 1 FROM flow_runs r WHERE r.account_id=e.account_id AND r.id=e.flow_run_id AND r.status='active'))`;

/** A slot never lies past the comment's 7 days: the job then marks it expired instead of leaving it waiting. */
const slotWithinWindow = (slot: number, windowFrom: Date): Date =>
  new Date(Math.min(slot, new Date(windowFrom).getTime() + PRIVATE_REPLY_WINDOW_MS + 1000));

/**
 * The owner's hourly limit (igp-b, switch on): null when this DM may go now, else the slot it has reserved on the event.
 *
 * Every DM of the last hour and every waiting DM ahead of this one (by comment time; all of them for a comment that has
 * no slot yet) takes one place, so this DM's turn is an hour after the limit-th latest of them. Each waiting DM thus
 * gets its own hour, the first to comment goes first, and only about `limit` jobs fall due per hour however many wait.
 * A slot an hour overdue (its job died) no longer counts.
 */
async function ownerLimitWait(tx: TenantTransaction, accountId: string, eventId: string, row: EventRow, limit: number, now: Date): Promise<Date | null> {
  const reserved = row.private_reply_wait_until ? new Date(row.private_reply_wait_until) : null;
  // Another job is queued for the slot (a repeated job, or one from before the limit changed).
  if (reserved && reserved.getTime() > now.getTime() + SLOT_EARLY_MS) return reserved;
  await lockDmSlots(tx, row.instagram_account_id);
  const [taken] = await tx.$queryRaw<{ at: Date }[]>(Prisma.sql`SELECT at FROM (
      (SELECT e.private_reply_at AS at FROM instagram_comment_events e
        WHERE e.account_id=${accountId}::uuid AND e.instagram_account_id=${row.instagram_account_id}::uuid
          AND e.private_reply_status IN ('sent','unknown') AND e.private_reply_at > ${now}::timestamptz - interval '1 hour'
        ORDER BY e.private_reply_at DESC LIMIT ${limit})
      UNION ALL
      (SELECT e.private_reply_wait_until AS at FROM instagram_comment_events e
        JOIN instagram_comment_events me ON me.account_id=e.account_id AND me.id=${eventId}::uuid
        WHERE e.account_id=${accountId}::uuid AND e.instagram_account_id=${row.instagram_account_id}::uuid AND e.id<>me.id AND ${liveWait}
          AND e.private_reply_wait_until > ${now}::timestamptz - interval '1 hour'
          AND (me.private_reply_wait_until IS NULL OR (e.received_at,e.id) < (me.received_at,me.id))
        ORDER BY e.private_reply_wait_until DESC LIMIT ${limit})
    ) places ORDER BY at DESC OFFSET ${limit - 1} LIMIT 1`);
  if (!taken) return null;
  return reserveSlot(tx, accountId, eventId, new Date(taken.at).getTime() + HOUR_MS + SLOT_MARGIN_MS, row.window_from);
}

async function reserveSlot(tx: TenantTransaction, accountId: string, eventId: string, at: number, windowFrom: Date): Promise<Date> {
  const slot = slotWithinWindow(at, windowFrom);
  await tx.$executeRaw`UPDATE instagram_comment_events SET private_reply_wait_until=${slot}::timestamptz
    WHERE account_id=${accountId}::uuid AND id=${eventId}::uuid`;
  return slot;
}

/** Instagram limited the account at this DM (backlog 262): its next slot, after the pause deliver() stored. The event is still 'queued'. */
const slotAfterLimit = async (tx: TenantTransaction, accountId: string, eventId: string, plan: SendPlan, now: Date): Promise<Date> =>
  reserveSlot(tx, accountId, eventId, ((await takeSendTurn(tx, accountId, plan.instagramAccountId, now)) ?? new Date(now.getTime() + RATE_PAUSE_MS)).getTime(), plan.windowFrom);

/**
 * The owner changed the hourly limit (automation-settings.ts, same transaction): the waiting DMs get new slots in the
 * same order, so a higher limit takes effect now instead of when the old slots come. A flow's timer moves with its slot;
 * a rule's DM gets another job, and the earlier one then finds nothing to do (sent, or the slot is another).
 */
export async function respreadWaitingReplies(tx: TenantTransaction, accountId: string, instagramAccountId: string,
  ownerLimit: number | null, now: Date = new Date()): Promise<void> {
  const limit = effectiveDmHourlyLimit(ownerLimit, instagramOwnerLimitsEnabled());
  const waiting = await tx.$queryRaw<{ id: string; run: string | null; seq: number | null; node: string | null; window_from: Date }[]>(Prisma.sql`
    SELECT e.id::text AS id, COALESCE(e.commented_at, e.received_at) AS window_from, f.id::text AS run, f.transition_seq AS seq, f.current_node_key AS node
    FROM instagram_comment_events e LEFT JOIN flow_runs f ON f.account_id=e.account_id AND f.id=e.flow_run_id
    WHERE e.account_id=${accountId}::uuid AND e.instagram_account_id=${instagramAccountId}::uuid AND ${liveWait}
      AND e.private_reply_wait_until > ${now}::timestamptz AND (f.id IS NULL OR f.delay_until IS NOT NULL)
    ORDER BY e.received_at, e.id FOR UPDATE OF e`);
  if (!waiting.length) return;
  // After the rows, the order planReply takes them in.
  await lockDmSlots(tx, instagramAccountId);
  const places = (await tx.$queryRaw<{ at: Date }[]>`SELECT private_reply_at AS at FROM instagram_comment_events
    WHERE account_id=${accountId}::uuid AND instagram_account_id=${instagramAccountId}::uuid
      AND private_reply_status IN ('sent','unknown') AND private_reply_at > ${now}::timestamptz - interval '1 hour'
    ORDER BY private_reply_at`).map((r) => new Date(r.at).getTime());
  let earliest = now.getTime();
  const moved = waiting.map((w) => {
    const slot = Math.max(earliest, places.length < limit ? now.getTime() : places[places.length - limit] + HOUR_MS + SLOT_MARGIN_MS);
    if (instagramLimitProtectionEnabled()) earliest = slot + SEND_GAP_MS;
    places.push(slot);
    return { ...w, slot: slotWithinWindow(slot, w.window_from) };
  });
  await tx.$executeRaw`UPDATE instagram_comment_events e SET private_reply_wait_until=to_timestamp(s.ms / 1000.0)
    FROM unnest(${moved.map((m) => m.id)}::uuid[],${moved.map((m) => m.slot.getTime())}::bigint[]) AS s(id,ms)
    WHERE e.account_id=${accountId}::uuid AND e.id=s.id`;
  await requeueAt(tx, accountId, moved.filter((m) => !m.run).map((m) => ({ eventId: m.id, runAt: m.slot })));
  // A run keeps its one timer, moved to the new slot; delay_until follows it (the stale-run sweep reads it).
  const runs = moved.filter((m) => m.run);
  if (!runs.length) return;
  const timers = Prisma.sql`unnest(${runs.map((m) => m.run)}::text[],${runs.map((m) => timerKey(m.run!, m.seq ?? 0, 'delay', m.node ?? ''))}::text[],
    ${runs.map((m) => m.slot.getTime())}::bigint[]) AS s(run,key,ms)`;
  await tx.$executeRaw`UPDATE jobs j SET run_at=to_timestamp(s.ms / 1000.0) FROM ${timers}
    WHERE j.tenant_id=${accountId}::uuid AND j.type='flow.timer' AND j.status='pending' AND j.dedupe_key=s.key`;
  await tx.$executeRaw`UPDATE flow_runs r SET delay_until=to_timestamp(s.ms / 1000.0) FROM ${timers}
    WHERE r.account_id=${accountId}::uuid AND r.id=s.run::uuid AND r.status='active' AND r.delay_until IS NOT NULL`;
}

/**
 * The checks every private reply passes before an intent exists, under the
 * event's row lock. `content` gives the text (and quick replies) to send, or
 * the status to record instead. Rate-limited returns without a status change.
 */
async function planReply(tx: TenantTransaction, accountId: string, eventId: string, row: EventRow, now: Date,
  content: { text: string; quickReplies?: QuickReply[] } | 'no_rule'): Promise<Plan> {
  const mark = async (status: 'expired' | 'rejected' | 'no_rule') => {
    await tx.$executeRaw`UPDATE instagram_comment_events SET private_reply_status=${status}
      WHERE account_id=${accountId}::uuid AND id=${eventId}::uuid`;
    return { kind: 'done' as const, outcome: status };
  };
  if (now.getTime() - new Date(row.window_from).getTime() > PRIVATE_REPLY_WINDOW_MS) return mark('expired');
  if (content === 'no_rule') return mark('no_rule');
  if (!validInstagramText(content.text)) return mark('rejected');
  if (content.quickReplies && !quickRepliesFit(content.quickReplies)) return mark('rejected');
  // Like every other Instagram send path: a contact the business blocked (even after the comment was queued) gets no DM.
  if (row.contact_blocked) return mark('rejected');
  // Stage 5: a commenter who unsubscribed on Instagram gets no automated DM, a legacy rule's included.
  if (row.contact_opted_out === true) return mark('rejected');
  if (row.account_status !== 'active' || !row.access_token_enc || missingScopes(row.scopes ?? [], 'comments').length)
    return mark('rejected');
  const paced = instagramLimitProtectionEnabled();
  if (paced || instagramOwnerLimitsEnabled()) {
    const waitUntil = await ownerLimitWait(tx, accountId, eventId, row, effectiveDmHourlyLimit(row.dm_hourly_limit, instagramOwnerLimitsEnabled()), now);
    if (waitUntil) return { kind: 'done', outcome: 'rate_limited', waitUntil };
    // Backlog 262: a pause, or too many at once. A DM that comes back for its slot takes no second place.
    const turn = paced ? await takeSendTurn(tx, accountId, row.instagram_account_id, now, Boolean(row.private_reply_wait_until)) : null;
    if (turn) return { kind: 'done', outcome: 'rate_limited', waitUntil: await reserveSlot(tx, accountId, eventId, turn.getTime(), row.window_from) };
  } else {
    const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM instagram_comment_events
      WHERE account_id=${accountId}::uuid AND instagram_account_id=${row.instagram_account_id}::uuid
        AND private_reply_status IN ('sent','unknown') AND private_reply_at > ${now}::timestamptz - interval '1 hour'`;
    if (n >= PRIVATE_REPLY_HOURLY_GUARD) return { kind: 'done', outcome: 'rate_limited' };
  }
  return {
    kind: 'send', commentId: row.comment_id, igUserId: row.ig_user_id, instagramAccountId: row.instagram_account_id,
    tokenEnc: row.access_token_enc, connectionKind: row.connection_kind, text: content.text, ...(content.quickReplies ? { quickReplies: content.quickReplies } : {}),
    commenterId: row.from_igsid ?? null, knownIgsid: row.dm_igsid ?? null, runId: row.flow_run_id, windowFrom: row.window_from,
  };
}

/** The comment's status now; waits for a worker that is changing it (flows/engine/opener.ts). */
const queuedStatus = (accountId: string, eventId: string): Promise<string | null> => worker(accountId, async (tx) => {
  const [row] = await tx.$queryRaw<{ status: string }[]>`SELECT private_reply_status AS status FROM instagram_comment_events
    WHERE account_id=${accountId}::uuid AND id=${eventId}::uuid FOR UPDATE`;
  return row?.status ?? null;
});

/** Sends a planned reply under the per-comment intent and records the outcome on the event. */
async function deliver(accountId: string, eventId: string, plan: SendPlan, now: Date): Promise<PrivateReplyOutcome> {
  // Decrypt before the intent exists: a failure here is not a provider outcome.
  const token = decrypt(plan.tokenEnc);
  let sent: Awaited<ReturnType<typeof sendPrivateReply>> | null = null;
  let skipped = false;
  try {
    // A queued event with a 'failed' intent was rejected by Meta (only a throttle
    // leaves the event queued) or the worker crashed before recording the
    // rejection: nothing was delivered, so claiming it again is safe. An
    // 'unknown' or 'accepted' intent is never re-sent.
    sent = await dispatchOnce(accountId, `ig_private_reply:${plan.commentId}`,
      async () => {
        // Backlog 254: another worker may have skipped this opener since the plan. Asked once the intent is claimed: from then on nobody can skip it.
        if (plan.runId && igCommentSellingEnabled()) {
          const status = await queuedStatus(accountId, eventId).catch(() => null);
          skipped = status === 'open_chat';
          if (status !== 'queued') throw new NotDispatchedError('Comment no longer waits for its private reply');
        }
        return onConnection(plan.connectionKind, () => sendPrivateReply(plan.igUserId, token, plan.commentId, plan.text, plan.quickReplies));
      },
      { retryRejected: true });
  } catch (error) {
    if (skipped) return 'noop';
    if (error instanceof UncertainDispatchError) {
      console.error('[instagram] private reply outcome unknown');
      await settle(accountId, eventId, 'unknown', now);
      return 'unknown';
    }
    if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) {
      const code = metaErrorCode(error);
      console.error('[instagram] private reply rejected', { code });
      if (instagramLimitProtectionEnabled() && instagramAccountLimit(error)) {
        await noteAccountLimit(accountId, plan.instagramAccountId, error, now);
        return 'throttled';
      }
      if (isMetaThrottle(error)) return 'throttled';
      if (isMetaTokenInvalid(error)) {
        // Compare-and-set on the token this send used (a reconnect meanwhile wins) and notify owners/admins once.
        await worker(accountId, (tx) => recordHealthTx(tx, accountId, plan.instagramAccountId, plan.tokenEnc, 'token_invalid',
          code && /^[0-9:]{1,32}$/.test(code) ? code : null));
      }
      await settle(accountId, eventId, 'rejected', now);
      return instagramBackupPublicReplyEnabled() && isMetaDmRefusal(error) ? 'refused' : 'rejected';
    }
    throw error;
  }
  await settle(accountId, eventId, 'sent', now);
  await adoptRecipient(accountId, plan, sent?.recipientId ?? null);
  return 'sent';
}

/**
 * The private reply reached the person under the IGSID Meta returned. With
 * Unified Login that differs from the comment webhook's sender id: join the
 * two (process-webhook.ts adoptCommenterIgsid). The reply is already sent, so
 * a failure here is logged without ids and never fails the send.
 */
async function adoptRecipient(accountId: string, plan: SendPlan, recipientId: string | null): Promise<void> {
  if (!recipientId || !plan.commenterId || recipientId === (plan.knownIgsid ?? plan.commenterId)) return;
  try {
    const { adoptCommenterIgsid } = await import('./process-webhook');
    await adoptCommenterIgsid({ accountId, instagramAccountId: plan.instagramAccountId, commenterId: plan.commenterId,
      igsid: recipientId, runId: plan.runId ?? null });
  } catch {
    console.error('[instagram] commenter identity not joined');
  }
}

/** The instagram.private_reply job: { eventId } (a rule) or { eventId, flows, fallbackRuleId } (comment flows). */
export async function handlePrivateReplyJob(accountId: string, payload: Record<string, unknown>,
  attempt?: { attempts: number; maxAttempts: number }): Promise<void> {
  void attempt;
  if (payload.publicReply !== undefined) return runWaitingPublicReply(accountId, payload);
  if (payload.flows !== undefined) {
    await runCommentFlowJob(accountId, payload);
    return;
  }
  await runPrivateReply(accountId, payload);
}

/** A legacy comment rule's private reply. */
export async function runPrivateReply(accountId: string, payload: Record<string, unknown>,
  now: Date = new Date()): Promise<PrivateReplyOutcome> {
  if (!instagramConfig()) return 'disabled';
  const eventId = payload.eventId;
  if (typeof eventId !== 'string' || !UUID.test(eventId) || !UUID.test(accountId)) throw new Error('Invalid private reply job');

  const plan = await worker(accountId, async (tx): Promise<Plan> => {
    const row = await lockEvent(tx, accountId, eventId);
    // A comment a flow took is answered by the flow's own private reply step.
    if (!row || row.status !== 'queued' || row.flow_run_id) return { kind: 'done', outcome: 'noop' };
    // The rule was deleted or switched off after the comment matched it.
    const content = !row.reply_text || row.rule_active === false ? 'no_rule' as const : { text: row.reply_text };
    const planned = await planReply(tx, accountId, eventId, row, now, content);
    if (planned.kind === 'done' && planned.waitUntil) await requeueAt(tx, accountId, [{ eventId, runAt: planned.waitUntil }]);
    else if (planned.kind === 'done' && planned.outcome === 'rate_limited') await requeue(tx, accountId, eventId, 'rate', now);
    return planned;
  });
  if (plan.kind === 'done') return plan.outcome;
  const outcome = await deliver(accountId, eventId, plan, now);
  if (outcome === 'throttled') await worker(accountId, async (tx) => (instagramLimitProtectionEnabled()
    ? requeueAt(tx, accountId, [{ eventId, runAt: await slotAfterLimit(tx, accountId, eventId, plan, now) }])
    : requeue(tx, accountId, eventId, 'throttle', now)));
  return outcome;
}

/**
 * A comment flow's private reply step (engine.ts, ig_private_reply). The event
 * must be linked to this run. A reply already sent for the comment ('sent' or
 * 'unknown') is reported as such, so a step re-run after a crash moves on
 * without sending again. 'rate_limited' and 'throttled' leave the event queued:
 * the step waits PRIVATE_REPLY_RETRY_MS and tries again, or until the slot
 * `onLimitWait` names when the owner's own limit holds it back (igp-b).
 */
export async function sendCommentPrivateReply(args: {
  accountId: string; eventId: string; runId: string; text: string; quickReplies?: QuickReply[]; now?: Date;
  onLimitWait?: (until: Date) => void;
}): Promise<PrivateReplyOutcome> {
  if (!instagramConfig()) return 'disabled';
  const { accountId, eventId, runId } = args;
  const now = args.now ?? new Date();
  if (![accountId, eventId, runId].every((id) => UUID.test(id))) throw new Error('Invalid private reply request');
  const plan = await worker(accountId, async (tx): Promise<Plan> => {
    const row = await lockEvent(tx, accountId, eventId);
    // Another run's comment (or none): never answered from this run.
    if (!row || row.flow_run_id?.toLowerCase() !== runId.toLowerCase()) return { kind: 'done', outcome: 'rejected' };
    if (row.status === 'sent' || row.status === 'unknown') return { kind: 'done', outcome: row.status };
    // Backlog 254: another worker skipped the opener and carries the run on.
    if (row.status === 'open_chat') return { kind: 'done', outcome: 'noop' };
    if (row.status !== 'queued') return { kind: 'done', outcome: row.status === 'expired' ? 'expired' : 'rejected' };
    return planReply(tx, accountId, eventId, row, now, { text: args.text, quickReplies: args.quickReplies });
  });
  if (plan.kind === 'done') {
    if (plan.waitUntil) args.onLimitWait?.(plan.waitUntil);
    return plan.outcome;
  }
  const outcome = await deliver(accountId, eventId, plan, now);
  if (outcome === 'throttled' && instagramLimitProtectionEnabled())
    args.onLimitWait?.(await worker(accountId, (tx) => slotAfterLimit(tx, accountId, eventId, plan, now)));
  return outcome;
}

// ---------------------------------------------------------------- comment flows

/** `trigger` (Stage 5): which of the flow's triggers matched, in effectiveTriggers order; absent means the primary. */
interface FlowChoice { flowId: string; check: boolean; trigger?: number }

function parseChoices(value: unknown): FlowChoice[] {
  if (!Array.isArray(value) || value.length > MAX_FLOW_CHOICES) throw new Error('Invalid private reply job');
  return value.map((raw) => {
    const choice = raw as Record<string, unknown> | null;
    if (!choice || typeof choice.flowId !== 'string' || !UUID.test(choice.flowId) || typeof choice.check !== 'boolean')
      throw new Error('Invalid private reply job');
    const trigger = choice.trigger;
    if (trigger !== undefined && (typeof trigger !== 'number' || !Number.isInteger(trigger) || trigger < 0 || trigger > FLOW_TRIGGER_LIMITS.extraTriggers))
      throw new Error('Invalid private reply job');
    return { flowId: choice.flowId, check: choice.check, ...(trigger ? { trigger } : {}) };
  });
}

interface CommentEventRow {
  status: string;
  flow_run_id: string | null;
  media_id: string | null;
  /** COALESCE(commented_at, received_at): the start of the 7-day window (v2.4-a). */
  window_from: Date;
  instagram_account_id: string;
  ig_user_id: string;
  account_status: string;
  access_token_enc: string | null;
  connection_kind: string | null;
}

export type CommentFlowOutcome = PrivateReplyOutcome | 'flow';

/**
 * The comment-flow job: the first offered flow that takes the comment starts
 * a run on the commenter's conversation (engine.startCommentFlow). A "next
 * post" flow takes it only when Graph shows the post is the first one
 * published after the flow's start time (backlog 270: when it got the post in the line, next-posts.ts). When no flow takes it, the legacy
 * rule the webhook matched (if any) sends its reply instead.
 */
export async function runCommentFlowJob(accountId: string, payload: Record<string, unknown>,
  now: Date = new Date()): Promise<CommentFlowOutcome> {
  if (!instagramConfig()) return 'disabled';
  const eventId = payload.eventId;
  if (typeof eventId !== 'string' || !UUID.test(eventId) || !UUID.test(accountId)) throw new Error('Invalid private reply job');
  const choices = parseChoices(payload.flows);
  const fallbackRuleId = payload.fallbackRuleId;
  if (fallbackRuleId !== null && fallbackRuleId !== undefined && (typeof fallbackRuleId !== 'string' || !UUID.test(fallbackRuleId)))
    throw new Error('Invalid private reply job');

  const event = await worker(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<CommentEventRow[]>(Prisma.sql`
      SELECT e.private_reply_status AS status, e.flow_run_id::text AS flow_run_id, e.media_id, COALESCE(e.commented_at, e.received_at) AS window_from,
        a.id::text AS instagram_account_id, a.ig_user_id, a.status AS account_status, a.access_token_enc, a.connection_kind
      FROM instagram_comment_events e JOIN instagram_accounts a ON a.account_id=e.account_id AND a.id=e.instagram_account_id
      WHERE e.account_id=${accountId}::uuid AND e.id=${eventId}::uuid`);
    return row ?? null;
  });
  if (!event || event.status !== 'queued' || event.flow_run_id) return 'noop';
  if (now.getTime() - new Date(event.window_from).getTime() > PRIVATE_REPLY_WINDOW_MS) {
    await settle(accountId, eventId, 'expired', now);
    return 'expired';
  }

  let media: MediaTime[] | null = null;
  const recentMedia = async (): Promise<MediaTime[]> => {
    if (media) return media;
    if (event.account_status !== 'active' || !event.access_token_enc) return (media = []);
    try {
      const token = decrypt(event.access_token_enc);
      media = (await onConnection(event.connection_kind, () => listMedia(event.ig_user_id, token)))
        .map((m) => ({ id: m.id, timestamp: m.timestamp }));
    } catch (error) {
      // Refused by Meta: the next-post check cannot pass. Anything else retries the job.
      if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) media = [];
      else throw error;
    }
    return media;
  };

  const engine = await import('@/lib/flows/engine');
  let held = false;
  let assigned = false;
  for (const choice of choices) {
    if (choice.check) {
      const trigger = await liveCommentTrigger(accountId, choice.flowId, choice.trigger ?? 0);
      if (!trigger) continue;
      if (igCommentSellingEnabled() && !trigger.draft) {
        // Backlog 270: the new posts go to the automations in line first; this one takes the comment only if the post is its own.
        const mine = async () => event.media_id !== null && await worker(accountId, (tx) => nextPostOf(tx, accountId, choice.flowId, trigger.config)) === event.media_id;
        let own = await mine();
        if (!own && !assigned) {
          assigned = true;
          await assignNextPosts(accountId, event.instagram_account_id);
          own = await mine();
        }
        if (!own) continue;
      } else if (!isNextPost(event.media_id, await recentMedia(), trigger.config.next_after)) continue;
    }
    const started = await engine.startCommentFlow({ accountId, eventId, flowId: choice.flowId, trigger: choice.trigger ?? 0 });
    if (started === 'started' || started === 'taken') return 'flow';
    if (started === 'opted_out') {
      // Stage 5: the commenter unsubscribed on Instagram. No automated DM at all: no
      // other flow and no legacy rule (agents can still answer by hand).
      await settle(accountId, eventId, 'rejected', now);
      return 'rejected';
    }
    // A05: 'held' (the flow's entry limit) and 'unavailable' go on to the next flow, then the rule: nothing was sent or posted.
    if (started === 'busy' || started === 'paused') {
      // The commenter is mid-conversation with a flow or a person: no flow starts
      // (every other flow would meet the same conversation). The legacy rule still
      // answers, exactly as it did before comment flows existed.
      held = true;
      break;
    }
  }
  if (!fallbackRuleId) {
    const status = held ? 'rejected' : 'no_rule';
    await settle(accountId, eventId, status, now);
    return status;
  }
  // No flow took the comment: the rule it matched answers it, exactly as before Stage 2.
  await worker(accountId, (tx) => tx.$executeRaw`UPDATE instagram_comment_events SET rule_id=${fallbackRuleId}::uuid
    WHERE account_id=${accountId}::uuid AND id=${eventId}::uuid AND private_reply_status='queued' AND flow_run_id IS NULL AND rule_id IS NULL`);
  return runPrivateReply(accountId, { eventId }, now);
}

/**
 * The ig_comment trigger at `index` (effectiveTriggers order: 0 is the
 * primary, Stage 5 extra triggers follow) of an active flow's published
 * version, or of a draft being tested, in this workspace; null otherwise.
 */
async function liveCommentTrigger(accountId: string, flowId: string, index: number): Promise<{ config: IgCommentTriggerConfig; draft: boolean } | null> {
  return worker(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<{ trigger_type: string; trigger_config: unknown; extra_triggers: unknown; draft: boolean }[]>(Prisma.sql`
      SELECT v.trigger_type, v.trigger_config, v.extra_triggers, false AS draft FROM flows f
      JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id AND v.flow_id=f.id
      WHERE f.account_id=${accountId}::uuid AND f.id=${flowId}::uuid AND f.status='active'
      UNION ALL
      SELECT f.trigger_type, f.trigger_config, f.extra_triggers, true FROM flows f
      WHERE f.account_id=${accountId}::uuid AND f.id=${flowId}::uuid AND f.status='draft' AND cardinality(f.test_usernames)>0`);
    const trigger = row ? effectiveTriggers(row)[index] : undefined;
    return trigger?.trigger_type === 'ig_comment' ? { config: trigger.config as unknown as IgCommentTriggerConfig, draft: row.draft } : null;
  });
}

export type PublicReplyOutcome = 'posted' | 'unknown' | 'rejected' | 'disabled' | 'unavailable'
  | 'capped_sample' | 'capped_post' | 'capped_hour'
  /** v2.4-a: a comment recorded by a "run on recent comments" whose admin did not tick the public reply (DM only), or already answered. */
  | 'capped_catchup'
  /** Backlog 262: Instagram limits the account, or many go out at once: the reply is queued and goes by itself later. */
  | 'capped_wait';

interface PublicReplyRow {
  comment_id: string; media_id: string | null; public_reply_id: string | null; public_reply_at: Date | null;
  instagram_account_id: string; account_status: string; scopes: string[] | null; access_token_enc: string | null;
  connection_kind: string | null; public_reply_hourly_limit: number | null; public_reply_post_limit: number | null;
  public_reply_every_n: number | null; attempted: boolean;
  /** v3.3-a: the wording already chosen for this comment (its place in the list); null when none was. */
  public_reply_variant: number | null;
  /**
   * False only for a comment a catch-up run recorded without the public reply option, or one staff (a Moderate page
   * reply) or the account itself (answered_comment_ids) already answered (v2.4-a).
   */
  public_allowed: boolean;
}

/**
 * Which of the account's own limits (igp-b) stops this public reply, or null. The advisory lock, held until the
 * caller's reservation commits, makes the counts exact under parallel jobs.
 */
async function publicReplyCap(tx: TenantTransaction, accountId: string, row: PublicReplyRow, sample: boolean,
  now: Date): Promise<'capped_sample' | 'capped_post' | 'capped_hour' | null> {
  if (!instagramOwnerLimitsEnabled()) return null;
  if (sample && !sampledIn(row.comment_id, row.public_reply_every_n)) return 'capped_sample';
  const perPost = row.media_id ? row.public_reply_post_limit : null;
  const perHour = row.public_reply_hourly_limit;
  if (perPost === null && perHour === null) return null;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ig-public-reply:${row.instagram_account_id}`}, 0))`;
  if (perPost !== null) {
    const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM instagram_comment_events
      WHERE account_id=${accountId}::uuid AND instagram_account_id=${row.instagram_account_id}::uuid
        AND media_id=${row.media_id} AND public_reply_at IS NOT NULL`;
    if (n >= perPost) return 'capped_post';
  }
  if (perHour !== null) {
    const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM instagram_comment_events
      WHERE account_id=${accountId}::uuid AND instagram_account_id=${row.instagram_account_id}::uuid
        AND public_reply_at > ${now}::timestamptz - interval '1 hour'`;
    if (n >= perHour) return 'capped_hour';
  }
  return null;
}

/**
 * Which of the wordings to post. With IG_PUBLIC_REPLY_V2_ENABLED the wording a comment got first is kept, and a comment
 * without one takes the account's next turn; else (or once Meta may have been asked, when nothing is sent again) it is
 * picked by the comment id.
 */
async function chooseWording(tx: TenantTransaction, accountId: string, eventId: string, row: PublicReplyRow,
  wordings: readonly string[], v2: boolean): Promise<string | null> {
  const kept = v2 && row.public_reply_variant !== null ? wordings[row.public_reply_variant] : undefined;
  if (kept !== undefined) return kept;
  if (!v2 || row.attempted) return pickPublicReply(wordings, row.comment_id, validCommentReply);
  return takeNextWording(tx, accountId, row.instagram_account_id, eventId, wordings);
}

/**
 * A public reply under the comment of `eventId`, at most once per comment
 * (dispatch key ig-comment-reply:<comment_id>); the trigger's rotated reply and
 * the "Reply to comment" step share it. `reply`: an automation's wordings, of which one is chosen here
 * (v3.3-a), or one text a person or the AI wrote, which is posted as it is. The reply id is kept on the event,
 * never the text. Never replies to a comment by the account itself (those are
 * not recorded). Failure is the caller's to log: the flow carries on.
 *
 * 'capped_*': one of the account's own limits stopped it before an intent
 * existed; it is skipped, not retried here. `sample: false` leaves out the "1 in N
 * comments" limit. public_reply_at is reserved before the send (switch on or
 * off), kept when the outcome is unknown and freed when Meta refuses or nothing was sent. Once a
 * comment has a reservation or an intent the limits no longer apply to it:
 * dispatchOnce alone decides, so an unclear outcome stays 'unknown'.
 */
export async function postCommentPublicReply(accountId: string, eventId: string, reply: string | readonly string[],
  opts: { sample?: boolean; now?: Date; approved?: boolean; /** Called instead of queueing: the caller tries again at that time. */ onWait?: (until: Date) => void;
    /** This reply took its place before and comes back for it. */ reserved?: boolean } = {}): Promise<PublicReplyOutcome> {
  if (!instagramConfig()) return 'disabled';
  if (!UUID.test(accountId) || !UUID.test(eventId)) throw new Error('Invalid comment reply request');
  const v2 = igPublicReplyV2Enabled();
  const wordings = typeof reply === 'string' ? null : usablePublicReplies(reply, validCommentReply, v2);
  if (wordings ? !wordings.length : !validCommentReply(reply)) return 'rejected';
  const now = opts.now ?? new Date();
  const paced = instagramLimitProtectionEnabled();
  const wait = async (tx: TenantTransaction, until: Date): Promise<'capped_wait'> => {
    if (opts.onWait) opts.onWait(until);
    else await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at,max_attempts)
      VALUES(${INSTAGRAM_PRIVATE_REPLY_JOB},${accountId}::uuid,${JSON.stringify({ eventId, publicReply: reply, sample: opts.sample !== false })}::jsonb,
        ${`igpub:${eventId}`},${until},5) ON CONFLICT(dedupe_key) DO NOTHING`;
    return 'capped_wait';
  };
  const plan = await worker(accountId, async (tx): Promise<PublicReplyOutcome | { row: PublicReplyRow; tokenEnc: string; token: string; text: string }> => {
    const [row] = await tx.$queryRaw<PublicReplyRow[]>(Prisma.sql`
      SELECT e.comment_id, e.media_id, e.public_reply_id, e.public_reply_at, e.instagram_account_id::text AS instagram_account_id,
        a.status AS account_status, a.scopes, a.access_token_enc, a.connection_kind,
        a.public_reply_hourly_limit, a.public_reply_post_limit, a.public_reply_every_n, e.public_reply_variant,
        EXISTS (SELECT 1 FROM outbound_intents o WHERE o.account_id=e.account_id
          AND o.idempotency_key=${`${accountId}:ig-comment-reply:`} || e.comment_id
          AND NOT (o.status='failed' AND COALESCE(o.last_error='Refused for a limit', false))) AS attempted,
        NOT EXISTS (SELECT 1 FROM instagram_comment_catchup_runs r WHERE r.account_id=e.account_id AND r.id=e.catchup_run_id
          AND (NOT r.public_reply OR e.comment_id = ANY(r.answered_comment_ids)
            OR EXISTS (SELECT 1 FROM instagram_comment_actions x WHERE x.account_id=e.account_id AND x.instagram_account_id=e.instagram_account_id
              AND x.comment_id=e.comment_id AND x.action='reply' AND x.status IN ('queued','done','unknown')))) AS public_allowed
      FROM instagram_comment_events e JOIN instagram_accounts a ON a.account_id=e.account_id AND a.id=e.instagram_account_id
      WHERE e.account_id=${accountId}::uuid AND e.id=${eventId}::uuid
      FOR UPDATE OF e`);
    if (!row) return 'unavailable';
    if (row.public_reply_id) return 'posted';
    if (row.account_status !== 'active' || !row.access_token_enc || missingScopes(row.scopes ?? [], 'comments').length)
      return 'unavailable';
    // Decrypt before the reservation: a failure here takes no slot.
    const token = decrypt(row.access_token_enc);
    if (!row.public_reply_at && !row.attempted) {
      // v2.4-a: old comments get the DM only, unless the admin asked for the public reply too, and never one under a
      // comment staff or the account already answered. A reply a person approved (opts.approved) is theirs to send.
      if (!row.public_allowed && !opts.approved) return 'capped_catchup';
      const capped = await publicReplyCap(tx, accountId, row, opts.sample !== false, now);
      if (capped) return capped;
      const turn = paced ? await takeSendTurn(tx, accountId, row.instagram_account_id, now, opts.reserved === true) : null;
      if (turn) return wait(tx, turn);
      await tx.$executeRaw`UPDATE instagram_comment_events SET public_reply_at=${now}::timestamptz
        WHERE account_id=${accountId}::uuid AND id=${eventId}::uuid`;
    }
    const text = wordings ? await chooseWording(tx, accountId, eventId, row, wordings, v2) : reply as string;
    return text === null ? 'rejected' : { row, tokenEnc: row.access_token_enc, token, text };
  });
  if (typeof plan === 'string') return plan;
  const { row: target, tokenEnc, token } = plan;
  // Before the intent, so a slow or failed read is never an unclear send. Not needed once Meta may have been asked.
  const text = wordings && v2 && !target.attempted
    ? await withCommenterUsername(plan.text, target.comment_id, token, target.connection_kind) : plan.text;
  let replyId: string;
  try {
    ({ replyId } = await dispatchOnce(accountId, `ig-comment-reply:${target.comment_id}`, () => onConnection(target.connection_kind, () => replyToComment(target.comment_id, token, text)),
      { retryLimited: heldByLimit }));
  } catch (error) {
    if (error instanceof UncertainDispatchError) {
      console.error('[instagram] comment reply outcome unknown');
      return 'unknown';
    }
    // Nothing was posted: the slot is free again.
    const freeSlot = (tx: TenantTransaction) => tx.$executeRaw`UPDATE instagram_comment_events SET public_reply_at=NULL
      WHERE account_id=${accountId}::uuid AND id=${eventId}::uuid AND public_reply_id IS NULL`;
    if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) {
      const code = metaErrorCode(error);
      console.error('[instagram] comment reply rejected', { code });
      if (heldByLimit(error)) {
        await noteAccountLimit(accountId, target.instagram_account_id, error, now);
        return worker(accountId, async (tx) => {
          await freeSlot(tx);
          return wait(tx, (await takeSendTurn(tx, accountId, target.instagram_account_id, now)) ?? new Date(now.getTime() + RATE_PAUSE_MS));
        });
      }
      await worker(accountId, async (tx) => {
        await freeSlot(tx);
        // A comment that is gone (100, subcode 33) says nothing about the account.
        if (!isMetaTokenInvalid(error) && !(error.code === 100 && error.subcode === 33)) await notePublicReplyRefusedTx(tx, accountId, target.instagram_account_id, now);
        if (isMetaTokenInvalid(error)) {
          await recordHealthTx(tx, accountId, target.instagram_account_id, tokenEnc, 'token_invalid',
            code && /^[0-9:]{1,32}$/.test(code) ? code : null);
        }
      });
      return 'rejected';
    }
    // Only these are certain: another error (the database failing after the send) may follow a posted reply.
    if (refusedBeforeProvider(error)) await worker(accountId, freeSlot);
    throw error;
  }
  if (/^\d{1,32}$/.test(replyId)) {
    await worker(accountId, (tx) => tx.$executeRaw`UPDATE instagram_comment_events
      SET public_reply_id=${replyId}, public_reply_at=COALESCE(public_reply_at, ${now}::timestamptz)
      WHERE account_id=${accountId}::uuid AND id=${eventId}::uuid AND public_reply_id IS NULL`);
  }
  return 'posted';
}

/** igp-d: a person's own reply to this comment is waiting, posted or may have been posted, so an automatic one would be a second reply. */
export async function staffReplied(accountId: string, eventId: string): Promise<boolean> {
  const rows = await worker(accountId, (tx) => tx.$queryRaw<unknown[]>`
    SELECT 1 AS found FROM instagram_comment_events e JOIN instagram_comment_actions a
      ON a.account_id=e.account_id AND a.instagram_account_id=e.instagram_account_id AND a.comment_id=e.comment_id
    WHERE e.account_id=${accountId}::uuid AND e.id=${eventId}::uuid AND a.action='reply' AND a.status IN ('queued','done','unknown') LIMIT 1`);
  return rows.length > 0;
}

/** Our own value (Meta names none for public replies): a reply under a comment this old would look odd, so it is dropped with a reason. */
export const PUBLIC_REPLY_MAX_WAIT_MS = 24 * HOUR_MS;

/**
 * A public reply that waited for its turn (backlog 262): { eventId, publicReply, sample }. Still not its turn: the job goes back for the new
 * time without spending an attempt. Not posted once a team member replied or the flow or rule was switched off. What became of it is noted on the comment's flow run.
 */
async function runWaitingPublicReply(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const { eventId, publicReply } = payload;
  if (typeof eventId !== 'string' || !UUID.test(eventId) || !(typeof publicReply === 'string' || (Array.isArray(publicReply) && publicReply.every((r) => typeof r === 'string'))))
    throw new Error('Invalid private reply job');
  const [event] = await worker(accountId, (tx) => tx.$queryRaw<{ received_at: Date; off: boolean }[]>`SELECT e.received_at,
      EXISTS (SELECT 1 FROM flow_runs r JOIN flows f ON f.account_id=r.account_id AND f.id=r.flow_id
        WHERE r.account_id=e.account_id AND r.id=e.flow_run_id AND f.status<>'active')
      OR EXISTS (SELECT 1 FROM instagram_comment_rules c WHERE c.account_id=e.account_id AND c.id=e.rule_id AND NOT c.active) AS off
    FROM instagram_comment_events e WHERE e.account_id=${accountId}::uuid AND e.id=${eventId}::uuid`);
  if (!event) return;
  let until: Date | null = null;
  const outcome = Date.now() - new Date(event.received_at).getTime() > PUBLIC_REPLY_MAX_WAIT_MS ? 'expired'
    : event.off ? 'switched_off' : await staffReplied(accountId, eventId) ? 'staff_replied' : await postCommentPublicReply(accountId, eventId, publicReply as string | string[],
      { sample: payload.sample !== false, reserved: true, onWait: (at) => { until = at; } });
  if (until) throw new JobHeldError(until);
  const posted = outcome === 'posted';
  await worker(accountId, (tx) => tx.$executeRaw`INSERT INTO flow_run_events(account_id,flow_run_id,event_type,node_key,payload)
    SELECT account_id,flow_run_id,${posted ? 'message_sent' : outcome.startsWith('capped_') ? 'limit_reached' : 'error'},NULL,
      ${JSON.stringify(posted ? { node_type: 'ig_comment_reply' } : { reason: `comment_reply_${outcome}` })}::jsonb
    FROM instagram_comment_events WHERE account_id=${accountId}::uuid AND id=${eventId}::uuid AND flow_run_id IS NOT NULL`);
}

/** Records the commenter's opt-in tap (the "Opening DM" button) once. */
export async function recordCommentOptIn(accountId: string, eventId: string, runId: string): Promise<void> {
  if (![accountId, eventId, runId].every((id) => UUID.test(id))) return;
  await worker(accountId, (tx) => tx.$executeRaw`UPDATE instagram_comment_events SET opted_in_at=now()
    WHERE account_id=${accountId}::uuid AND id=${eventId}::uuid AND flow_run_id=${runId}::uuid AND opted_in_at IS NULL`);
}
