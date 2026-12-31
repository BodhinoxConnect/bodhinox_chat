/**
 * Browser push for notifications (notification_push_queue).
 *
 * createNotification writes a queue entry beside the in-app row when the
 * member turned push on for that event. The worker's scheduling loop queues
 * one inbox.notification_push job per workspace with unsent entries (at most
 * every 30 seconds). The job claims the entries (sets sent_at) and commits
 * before any push goes out, so a crash or retry never wakes a device twice for
 * one entry; a push that then fails is recorded as 'failed', not resent.
 *
 * Per member, all claimed entries become one payload-free wake-up per device:
 *   - quiet hours (member_preferences, the member's own time zone) hold it
 *     back, except a mention when the member lets mentions through: the entry
 *     stays unclaimed with not_before = when the quiet hours end, and is sent
 *     then; one that would be more than 12 hours old by then is dropped
 *     ('quiet');
 *   - entries already read in the app, switched off since, or for a member
 *     with no device are skipped ('skipped'), and so are entries older than an
 *     hour (12 hours for one released after quiet hours);
 *   - a device the push service says is gone (404/410) is deleted.
 * With PUSH_PREVIEW_ENABLED, a member who opted in gets up to five pushes per
 * run instead, with the contact's name and message encrypted to the device
 * (push-preview.ts); each chat's entries are settled on their own. A device with
 * no live session, text that cannot be built, or a push service that refuses the
 * encrypted push gets the single payload-free wake-up.
 * Nothing is scheduled while VAPID keys are not configured. Endpoints are
 * never logged, nor is anything a push says.
 *
 * The phone app (PHONE_PUSH_SEND_ENABLED, fcm.ts) gets its alerts from a job of its own, queued with the claim above,
 * so a slow Firebase never holds up a browser push: see sendPhonePushes.
 */
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import type { AccountRole } from '@/lib/auth/roles';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { enqueueJob } from '@/lib/jobs/queue';
import { hideMessagesEnabled } from '@/lib/inbox/hidden-message';
import { PUSH_DEFAULT_ON_EVENTS } from '@/lib/inbox/notify';
import { decrypt } from '@/lib/whatsapp/encryption';
import { FCM_NO_ANSWER, fcmAccessToken, phonePushConfig, sendToPhone, type FcmFetch } from './fcm';
import { MAX_PHONES } from './phone-devices';
import {
  buildMemberPushes, loadLiveDevices, loadPreviewMember, loadVisibleChats, previewBody, previewTitle, pushPreviewEnabled, PUSH_PREVIEW_MAX_PER_RUN,
  serializePayload, type MemberPush,
} from './push-preview';
import { isQuietFor, quietEndsAt, type QuietHours } from './quiet-hours';
import { sendWebPush, vapidConfig, webPushAvailable, type PushFetch } from './web-push';

export const NOTIFICATION_PUSH_JOB = 'inbox.notification_push';
export const PUSH_SCHEDULE_CHECK_MS = 30 * 1000;
export const PUSH_MAX_AGE_MS = 60 * 60 * 1000;
/** A push held by quiet hours is still sent when they end, unless it is older than this by then. */
export const PUSH_HOLD_MAX_AGE_MS = 12 * 60 * 60 * 1000;
export const PUSH_CLAIM_LIMIT = 1000;

export const PHONE_PUSH_JOB = 'inbox.notification_phone_push';
/** One phone job runs at a time over all workspaces (lane key), so it never holds more than one bulk slot. */
const PHONE_LANE = 'phone-push';
/** A phone job hands what is left to a next one after this long, so other work gets its turn. */
const PHONE_RUN_MS = 15_000;
/** How long one member's phones may take. */
const PHONE_MEMBER_MS = 10_000;
/** This many sends in a row without an answer: Firebase is taken for down and left alone for PHONE_PAUSE_MS. */
const PHONE_SILENT_LIMIT = 3;
const PHONE_PAUSE_MS = 60_000;
/** The alerts the app has words for (lib/push.dart), least pressing first. Any other event stays off phones. */
const PHONE_TYPES = ['message', 'waiting', 'mention'] as const;
const PHONE_TYPE_BY_EVENT: Record<string, (typeof PHONE_TYPES)[number]> = {
  assigned_message: 'message', new_message_any: 'message', new_lead: 'message',
  sla_breach: 'waiting', handoff_unassigned: 'waiting', mention: 'mention',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PushEntry {
  id: string;
  user_id: string;
  event: string;
  /** The chat the entry is about, when there is one (previews only). */
  conversation_id?: string | null;
  /** How many chats an assignment alert is about, when several. */
  chat_count?: number | null;
  created_at: Date;
  /** Set once the entry was held by quiet hours (the time it was held until). */
  not_before?: Date | null;
  read: boolean;
  wants_push: boolean;
  quiet_enabled: boolean | null;
  quiet_start: number | null;
  quiet_end: number | null;
  quiet_time_zone: string | null;
  quiet_allow_mentions: boolean | null;
}

export interface PushPlan {
  /** Members to wake, each with the entries that wake-up covers. */
  send: { userId: string; entryIds: string[] }[];
  /** Entries inside quiet hours, held until they end (left unclaimed). */
  hold: { id: string; until: Date }[];
  /** Entries dropped because the quiet hours outlast PUSH_HOLD_MAX_AGE_MS. */
  quiet: string[];
  skipped: string[];
}

function quietOf(entry: PushEntry): QuietHours | null {
  if (!entry.quiet_enabled || entry.quiet_start === null || entry.quiet_end === null) return null;
  return {
    enabled: true,
    start: Number(entry.quiet_start),
    end: Number(entry.quiet_end),
    time_zone: entry.quiet_time_zone ?? 'UTC',
    allow_mentions: entry.quiet_allow_mentions ?? true,
  };
}

/** Decide what happens to each pending entry (pure). */
export function planPushes(entries: PushEntry[], now: Date): PushPlan {
  const plan: PushPlan = { send: [], hold: [], quiet: [], skipped: [] };
  const byUser = new Map<string, string[]>();
  for (const entry of entries) {
    const created = new Date(entry.created_at).getTime();
    const quiet = quietOf(entry);
    if (entry.read || !entry.wants_push) {
      plan.skipped.push(entry.id);
    } else if (quiet && isQuietFor(quiet, entry.event, now)) {
      const until = quietEndsAt(quiet, now);
      if (!until || until.getTime() - created > PUSH_HOLD_MAX_AGE_MS) plan.quiet.push(entry.id);
      else plan.hold.push({ id: entry.id, until });
    } else if (entry.not_before && now.getTime() - created > PUSH_HOLD_MAX_AGE_MS) {
      // Held by quiet hours for too long: dropped, recorded as quiet.
      plan.quiet.push(entry.id);
    } else if (!entry.not_before && now.getTime() - created > PUSH_MAX_AGE_MS) {
      plan.skipped.push(entry.id);
    } else {
      byUser.set(entry.user_id, [...(byUser.get(entry.user_id) ?? []), entry.id]);
    }
  }
  for (const [userId, entryIds] of byUser) plan.send.push({ userId, entryIds });
  return plan;
}

export interface PushResult {
  status: 'unconfigured' | 'done';
  claimed: number;
  sent: number;
  /** Entries left pending until the member's quiet hours end. */
  held: number;
}

interface PushDevice {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

async function mark(accountId: string, ids: string[], outcome: 'sent' | 'quiet' | 'skipped' | 'failed'): Promise<void> {
  if (!ids.length) return;
  await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`
    UPDATE notification_push_queue SET outcome=${outcome}
    WHERE account_id=${accountId}::uuid AND id = ANY(${ids}::uuid[])`, getWorkerPrisma());
}

/** The member's pushes with text and the devices that may get them, or null when every device gets the generic wake-up. */
async function previewsFor(accountId: string, userId: string, entryIds: string[], entries: Map<string, PushEntry>): Promise<{ pushes: MemberPush[]; live: Set<string> } | null> {
  if (!pushPreviewEnabled()) return null;
  try {
    const live = await withTenant({ accountId, role: 'owner' }, (tx) => loadLiveDevices(tx, userId), getWorkerPrisma());
    if (!live.size) return null;
    const pushes = await buildMemberPushes(accountId, userId, entryIds.map((id) => {
      const entry = entries.get(id)!;
      return { id, conversationId: entry.conversation_id ?? null, event: entry.event, createdAt: entry.created_at, chatCount: entry.chat_count };
    }));
    return pushes && { pushes, live };
  } catch {
    // A fixed message: a database error can quote values.
    console.error('[notifications] push preview not built', { userId });
    return null;
  }
}

/** Queue entries of a workspace with what decides about them now: read, wanted, quiet hours. */
const loadEntries = (tx: TenantTransaction, accountId: string, which: Prisma.Sql) => tx.$queryRaw<PushEntry[]>`
  SELECT q.id::text AS id, q.user_id::text AS user_id, q.event, q.created_at, q.not_before, q.chat_count,
    COALESCE(q.conversation_id, n.conversation_id)::text AS conversation_id,
    (n.read_at IS NOT NULL) AS read,
    COALESCE(p.push, q.event = ANY(${[...PUSH_DEFAULT_ON_EVENTS]}::text[])) AS wants_push,
    mp.quiet_enabled, mp.quiet_start, mp.quiet_end, mp.quiet_time_zone, mp.quiet_allow_mentions
  FROM notification_push_queue q
  LEFT JOIN notifications n ON n.account_id=q.account_id AND n.id=q.notification_id
  LEFT JOIN notification_preferences p ON p.account_id=q.account_id AND p.user_id=q.user_id AND p.event=q.event
  LEFT JOIN member_preferences mp ON mp.account_id=q.account_id AND mp.user_id=q.user_id
  WHERE q.account_id=${accountId}::uuid AND ${which}`;

/** Send one workspace's pending pushes. */
export async function sendNotificationPushes(
  accountId: string,
  options: { fetch?: PushFetch; now?: Date } = {},
): Promise<PushResult> {
  if (!UUID.test(accountId)) throw new Error('Invalid push account');
  const config = vapidConfig();
  const phones = phonePushConfig() !== null;
  if (!config && !phones) return { status: 'unconfigured', claimed: 0, sent: 0, held: 0 };
  const now = options.now ?? new Date();
  const tenant = { accountId, role: 'owner' as const };

  // Planned inside the claiming transaction: held entries stay unclaimed (with their release time) and the
  // rest are claimed, together, so a crash between the two can never lose a held push.
  const { entries, plan } = await withTenant(tenant, async (tx) => {
    const rows = await loadEntries(tx, accountId, Prisma.sql`q.sent_at IS NULL AND (q.not_before IS NULL OR q.not_before <= ${now})
      ORDER BY q.created_at, q.id
      LIMIT ${PUSH_CLAIM_LIMIT}
      FOR UPDATE OF q SKIP LOCKED`);
    const planned = planPushes(rows, now);
    const held = new Set(planned.hold.map((h) => h.id));
    const claim = rows.map((row) => row.id).filter((id) => !held.has(id));
    if (claim.length)
      await tx.$executeRaw`UPDATE notification_push_queue SET sent_at=${now}
        WHERE account_id=${accountId}::uuid AND id = ANY(${claim}::uuid[]) AND sent_at IS NULL`;
    const byTime = new Map<number, string[]>();
    for (const h of planned.hold) byTime.set(h.until.getTime(), [...(byTime.get(h.until.getTime()) ?? []), h.id]);
    for (const [until, ids] of byTime)
      await tx.$executeRaw`UPDATE notification_push_queue SET not_before=${new Date(until)}
        WHERE account_id=${accountId}::uuid AND id = ANY(${ids}::uuid[]) AND sent_at IS NULL`;
    if (phones) {
      const due = new Set(planned.send.flatMap((member) => member.entryIds));
      await queuePhonePushes(tx, accountId, rows.filter((row) => due.has(row.id) && row.conversation_id && PHONE_TYPE_BY_EVENT[row.event]).map((row) => row.id));
    }
    return { entries: rows, plan: planned };
  }, getWorkerPrisma());
  if (!entries.length) return { status: 'done', claimed: 0, sent: 0, held: 0 };
  const claimed = entries.length - plan.hold.length;

  await mark(accountId, plan.quiet, 'quiet');
  await mark(accountId, plan.skipped, 'skipped');

  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  let sent = 0;
  for (const { userId, entryIds } of plan.send) {
    const devices = config ? await withTenant(tenant, (tx) => tx.$queryRaw<PushDevice[]>`
      SELECT id::text AS id, endpoint, p256dh, auth FROM push_subscriptions
      WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid ORDER BY created_at LIMIT 20`, getWorkerPrisma()) : [];
    if (!devices.length) {
      await mark(accountId, entryIds, 'skipped');
      continue;
    }
    const previews = await previewsFor(accountId, userId, entryIds, byId);
    const delivered = new Set<string>();
    for (const device of devices) {
      const pushes: MemberPush[] = previews?.live.has(device.id) ? previews.pushes : [{ entryIds }];
      let gone = false, reached = false;
      for (const [i, push] of pushes.entries()) {
        let outcome = await sendWebPush(device, { config, fetch: options.fetch, now, payload: push.payload });
        // A definite refusal of the encrypted push (never an unclear answer): one generic wake-up stands in
        // for it and for the ones still to come.
        const refused = outcome === 'rejected' && push.payload !== undefined;
        if (refused) outcome = await sendWebPush(device, { config, fetch: options.fetch, now });
        if (outcome === 'sent') {
          reached = true;
          for (const id of refused ? pushes.slice(i).flatMap((p) => p.entryIds) : push.entryIds) delivered.add(id);
        }
        gone = outcome === 'gone';
        if (gone || refused) break;
      }
      if (gone)
        await withTenant(tenant, (tx) => tx.$executeRaw`DELETE FROM push_subscriptions
          WHERE account_id=${accountId}::uuid AND id=${device.id}::uuid`, getWorkerPrisma());
      else if (reached)
        await withTenant(tenant, (tx) => tx.$executeRaw`UPDATE push_subscriptions SET last_sent_at=${now}
          WHERE account_id=${accountId}::uuid AND id=${device.id}::uuid`, getWorkerPrisma());
    }
    if (delivered.size) sent++;
    else console.error('[notifications] push not delivered', { userId, devices: devices.length });
    await mark(accountId, entryIds.filter((id) => delivered.has(id)), 'sent');
    await mark(accountId, entryIds.filter((id) => !delivered.has(id)), 'failed');
  }
  return { status: 'done', claimed, sent, held: plan.hold.length };
}

/** Queue the phones' job for these entries (ids only), in the caller's transaction. Nothing for a workspace without a phone. */
async function queuePhonePushes(tx: TenantTransaction, accountId: string, entries: string[], options: { runAt?: Date; again?: boolean } = {}): Promise<void> {
  if (!entries.length) return;
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,run_at,max_attempts,lane_key)
    SELECT ${PHONE_PUSH_JOB},${accountId}::uuid,${JSON.stringify({ entries, again: options.again === true })}::jsonb,${options.runAt ?? new Date()},2,${PHONE_LANE}
    WHERE EXISTS (SELECT 1 FROM push_devices WHERE account_id=${accountId}::uuid AND enabled
      AND last_error_code IS DISTINCT FROM 'UNREGISTERED')`;
}

interface PhoneRow { id: string; token_enc: string; token_hash: string }
interface PhoneAlert { entryIds: string[]; data: Record<string, string> }

/**
 * One member's phones and what they get, claimed (phone_claimed_at) and committed before anything is sent; null when
 * there is nothing to send. Everything is asked again here, as this may run long after the entries were queued:
 * membership, sign-ins, read, switched off, quiet hours, and which chats the member may open.
 */
async function claimPhoneAlerts(accountId: string, userId: string, ids: string[], now: Date): Promise<{ phones: PhoneRow[]; alerts: PhoneAlert[] } | null> {
  const tenant = { accountId, role: 'owner' as const };
  const found = await withTenant(tenant, async (tx) => {
    const phones = await tx.$queryRaw<PhoneRow[]>`
      SELECT d.id::text AS id, d.token_enc, d.token_hash FROM crm_push_live_phones(${userId}::uuid) live JOIN push_devices d ON d.id=live.id
      WHERE d.account_id=${accountId}::uuid ORDER BY d.last_seen_at DESC, d.id LIMIT ${MAX_PHONES}`;
    const [member] = await tx.$queryRaw<{ role: AccountRole }[]>`
      SELECT role::text AS role FROM account_memberships WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`;
    if (!phones.length || !member) return null;
    const entries = await loadEntries(tx, accountId, Prisma.sql`q.user_id=${userId}::uuid AND q.id = ANY(${ids}::uuid[]) AND q.phone_claimed_at IS NULL`);
    return { phones, role: member.role, entries, text: pushPreviewEnabled() ? await loadPreviewMember(tx, accountId, userId) : null };
  }, getWorkerPrisma());
  if (!found?.entries.length) return null;
  const { phones, role, entries, text } = found;

  const plan = planPushes(entries, now);
  const due = new Set(plan.send.flatMap((member) => member.entryIds));
  const urgency = (entry: PushEntry) => PHONE_TYPES.indexOf(PHONE_TYPE_BY_EVENT[entry.event]);
  const byChat = new Map<string, PushEntry[]>();
  for (const entry of entries.filter((e) => due.has(e.id) && e.conversation_id && urgency(e) >= 0)
    .sort((a, b) => urgency(b) - urgency(a) || new Date(b.created_at).getTime() - new Date(a.created_at).getTime()))
    byChat.set(entry.conversation_id!, [...(byChat.get(entry.conversation_id!) ?? []), entry]);
  const visible = await loadVisibleChats(accountId, userId, role, [...byChat.keys()]);
  // One alert per chat (the phone keeps one per chat too), the most pressing last so that it ends on top.
  const alerts = [...byChat].filter(([id]) => visible.has(id)).slice(0, PUSH_PREVIEW_MAX_PER_RUN).reverse().map(([id, about]): PhoneAlert => {
    const chat = visible.get(id)!, [{ event }] = about;
    const message = chat.content_type && !(chat.hidden && hideMessagesEnabled()) ? { content_type: chat.content_type, content_text: chat.content_text } : null;
    return { entryIds: about.map((e) => e.id), data: {
      type: PHONE_TYPE_BY_EVENT[event], account_id: accountId, conversation_id: id,
      ...(text ? { title: previewTitle(chat, text.t), body: previewBody(event, message, text.t, text.tEvents, text.mask) } : {}),
    } };
  });

  const held = plan.hold.map((h) => h.id);
  const claimed = await withTenant(tenant, async (tx) => {
    if (held.length) {
      // Quiet hours began meanwhile. One member has one window, so all of these end together.
      await tx.$executeRaw`UPDATE notification_push_queue SET not_before=${plan.hold[0].until}
        WHERE account_id=${accountId}::uuid AND id = ANY(${held}::uuid[])`;
      await queuePhonePushes(tx, accountId, held, { runAt: plan.hold[0].until });
    }
    return tx.$queryRaw<{ id: string }[]>`UPDATE notification_push_queue SET phone_claimed_at=${now}
      WHERE account_id=${accountId}::uuid AND id = ANY(${entries.map((e) => e.id).filter((id) => !held.includes(id))}::uuid[])
        AND phone_claimed_at IS NULL RETURNING id::text AS id`;
  }, getWorkerPrisma());
  const mine = new Set(claimed.map((row) => row.id));
  return { phones, alerts: alerts.filter((alert) => alert.entryIds.every((id) => mine.has(id))) };
}

/** One phone's alerts, one after the other; the codes Firebase gave. Never throws: one phone never costs another its alert. */
async function sendPhoneAlerts(accountId: string, phone: PhoneRow, alerts: PhoneAlert[], send: (token: string, data: Record<string, string>) => Promise<string>): Promise<string[]> {
  const codes: string[] = [];
  const until = Date.now() + PHONE_MEMBER_MS;
  try {
    const token = decrypt(phone.token_enc);
    for (const alert of alerts) {
      codes.push(Date.now() < until ? await send(token, alert.data) : 'OUT_OF_TIME');
      if (codes.at(-1) === 'UNREGISTERED') break;
    }
  } catch {
    codes.push('TOKEN_UNREADABLE');
  }
  const problem = codes.findLast((code) => code !== 'SENT');
  // Only while the row holds the token that was read: a renewed one is alive. A dead token ('UNREGISTERED') keeps its row,
  // which gets nothing until the phone registers again: the app takes a missing row for "removed by the member" and stays off.
  if (problem) await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`
    UPDATE push_devices SET last_error_code=${problem}, failed_at=now()
    WHERE account_id=${accountId}::uuid AND id=${phone.id}::uuid AND token_hash=${phone.token_hash}`, getWorkerPrisma())
    .catch(() => console.error('[notifications] phone not updated', { phone: phone.id }));
  return codes;
}

/** Until when this process leaves Firebase alone, and the sends in a row without an answer. */
export const phonePushPause = { until: 0, silent: 0 };

/**
 * The phones' alerts of one workspace (the PHONE_PUSH_JOB job): one data message per chat and phone.
 *
 *   - each member's entries are claimed before they are sent, so a job that runs again skips them; members it did not
 *     get to are still unclaimed and get theirs from the next run;
 *   - at most one job at a time over all workspaces, one member at a time, and one request at a time per phone;
 *   - while Firebase does not answer or refuses our sign-in, nothing is claimed: the job goes back once, a minute later, then gives up (the
 *     in-app notification is still there).
 */
export async function sendPhonePushes(accountId: string, payload: Record<string, unknown>, options: { fetch?: FcmFetch; now?: Date } = {}): Promise<{ sent: number }> {
  if (!UUID.test(accountId)) throw new Error('Invalid push account');
  const config = phonePushConfig();
  const ids = (Array.isArray(payload.entries) ? payload.entries : []).filter((id): id is string => typeof id === 'string' && UUID.test(id)).slice(0, PUSH_CLAIM_LIMIT);
  if (!config || !ids.length) return { sent: 0 };
  const tenant = { accountId, role: 'owner' as const };
  const started = Date.now();
  const next = (runAt: Date, again: boolean) => withTenant(tenant, (tx) => queuePhonePushes(tx, accountId, ids, { runAt, again }), getWorkerPrisma());
  const waitForFirebase = () => payload.again === true
    ? console.error('[notifications] phone alerts given up, Firebase does not answer', { accountId })
    : next(new Date(phonePushPause.until), true);

  /** Asked before each member is claimed: no pause, and an access token Firebase has not refused. */
  const firebaseReady = async () => Date.now() >= phonePushPause.until && await fcmAccessToken(config, options.fetch).then(() => true, () => {
    console.error('[notifications] no access to Firebase: check the FIREBASE_ variables');
    phonePushPause.until = Date.now() + PHONE_PAUSE_MS;
    return false;
  });

  const members = await withTenant(tenant, (tx) => tx.$queryRaw<{ user_id: string }[]>`
    SELECT DISTINCT q.user_id::text AS user_id FROM notification_push_queue q
    WHERE q.account_id=${accountId}::uuid AND q.id = ANY(${ids}::uuid[]) AND q.phone_claimed_at IS NULL
      AND EXISTS (SELECT 1 FROM push_devices d WHERE d.account_id=q.account_id AND d.user_id=q.user_id AND d.enabled)`, getWorkerPrisma());
  const problems: Record<string, number> = {};
  let sent = 0, unprepared = 0;
  for (const { user_id: userId } of members) {
    if (Date.now() - started > PHONE_RUN_MS && Date.now() >= phonePushPause.until) {
      await next(new Date(), payload.again === true);
      break;
    }
    if (!await firebaseReady()) {
      await waitForFirebase();
      break;
    }
    // One member's trouble never costs the others theirs. Nothing of this member was claimed, so the job's retry is safe.
    const work = await claimPhoneAlerts(accountId, userId, ids, options.now ?? new Date()).catch(() => { unprepared++; return null; });
    if (!work?.alerts.length) continue;
    const codes = (await Promise.all(work.phones.map((phone) =>
      sendPhoneAlerts(accountId, phone, work.alerts, (token, data) => sendToPhone(config, token, data, options.fetch))))).flat();
    for (const code of codes) {
      // Our own codes for a send that was not made say nothing about Firebase.
      if (!['OUT_OF_TIME', 'TOKEN_UNREADABLE'].includes(code)) phonePushPause.silent = FCM_NO_ANSWER.test(code) ? phonePushPause.silent + 1 : 0;
      if (phonePushPause.silent >= PHONE_SILENT_LIMIT) Object.assign(phonePushPause, { until: Date.now() + PHONE_PAUSE_MS, silent: 0 });
      if (code === 'SENT') sent++;
      else problems[code] = (problems[code] ?? 0) + 1;
    }
  }
  if (Object.keys(problems).length) console.error('[notifications] phone alerts not delivered', { accountId, problems });
  if (unprepared) throw new Error(`Phone alerts of ${unprepared} members not prepared`);
  return { sent };
}

/** One push job per workspace per 30-second window; repeats are no-ops. */
export function pushDedupeKey(accountId: string, now: number): string {
  return `notification-push:${accountId}:${Math.floor(now / PUSH_SCHEDULE_CHECK_MS)}`;
}

let lastPushCheck = Number.NEGATIVE_INFINITY;

/** Queue a push job for each workspace with unsent entries; nothing while neither VAPID nor the phone sender is configured. */
export async function scheduleNotificationPushes(now: number = Date.now(), force = false): Promise<number> {
  if (!webPushAvailable() && !phonePushConfig()) return 0;
  if (!force && now - lastPushCheck < PUSH_SCHEDULE_CHECK_MS) return 0;
  const accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`
    SELECT * FROM crm_accounts_with_pending_notification_push()`;
  for (const { account_id } of accounts)
    await enqueueJob(NOTIFICATION_PUSH_JOB, {}, {
      tenantId: account_id,
      dedupeKey: pushDedupeKey(account_id, now),
      maxAttempts: 3,
    });
  lastPushCheck = now;
  return accounts.length;
}

/** A test push to the member's own devices (Settings › Notifications › Send a test): a sample preview when theirs are on. */
export async function sendTestPush(
  context: { accountId: string; userId: string; role?: 'owner' | 'admin' | 'agent' | 'viewer' },
  options: { fetch?: PushFetch } = {},
): Promise<{ devices: number; sent: number }> {
  const config = vapidConfig();
  if (!config) return { devices: 0, sent: 0 };
  const devices = await withTenant(context, (tx) => tx.$queryRaw<PushDevice[]>`
    SELECT id::text AS id, endpoint, p256dh, auth FROM push_subscriptions
    WHERE account_id=${context.accountId}::uuid AND user_id=${context.userId}::uuid ORDER BY created_at LIMIT 20`);
  const [member, live] = pushPreviewEnabled() ? await withTenant(context, async (tx) =>
    [await loadPreviewMember(tx, context.accountId, context.userId), await loadLiveDevices(tx, context.userId)] as const) : [null, null];
  const payload = member ? serializePayload({ v: 1, title: member.t('testTitle'), body: member.t('testBody'),
    link: '/notifications', tag: 'bodhinox-notification', count: 1 }) ?? undefined : undefined;
  let sent = 0;
  for (const device of devices) {
    const text = live?.has(device.id) ? payload : undefined;
    let outcome = await sendWebPush(device, { config, fetch: options.fetch, urgency: 'high', payload: text });
    if (text && outcome === 'rejected') outcome = await sendWebPush(device, { config, fetch: options.fetch, urgency: 'high' });
    if (outcome === 'sent') sent++;
    if (outcome === 'gone')
      await withTenant(context, (tx) => tx.$executeRaw`DELETE FROM push_subscriptions
        WHERE account_id=${context.accountId}::uuid AND user_id=${context.userId}::uuid AND id=${device.id}::uuid`);
  }
  return { devices: devices.length, sent };
}
