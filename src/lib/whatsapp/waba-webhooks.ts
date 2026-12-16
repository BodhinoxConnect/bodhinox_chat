/**
 * Meta's WABA-level WhatsApp webhook fields that carry no
 * metadata.phone_number_id. process-webhook.ts routes each by entry.id (the
 * WABA) through crm_resolve_waba_account and calls handleWabaWebhookChange in
 * that workspace. The app must be subscribed to each field (Meta App Dashboard
 * -> WhatsApp -> Configuration -> Webhooks; docs/deployment/railway.md).
 * Reference: developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/<field>
 *
 * - phone_number_quality_update: the number's messaging limit tier is stored
 *   (tier change alert through health-sync), and a health sync is queued at
 *   once, since the payload no longer carries the quality rating itself.
 * - phone_number_name_update: name_status (APPROVED, REJECTED, PENDING_REVIEW,
 *   DEFERRED); a rejection alerts owners and admins (health-sync's name alert).
 * - business_capability_update: the business-wide daily limit, stored as the
 *   tier of every number of the WABA in the workspace.
 * - account_review_update, account_alerts: the meta_account_* columns, so the
 *   number's Settings banner shows "Meta review rejected" or Meta's active
 *   alert (severity and alert type, Meta enums only; the free-text description
 *   is never stored). An issue alerts owners and admins once.
 * - security: owners and admins are told the two-step PIN was changed, a reset
 *   was requested or a reset went through. No PIN or requester id is kept.
 *
 * The per-number fields name the number by display_phone_number, matched to
 * whatsapp_config.display_phone_number (filled by the manual connect and by the
 * health sync, which runs within minutes of a connect and every six hours). An
 * unmatched event is recorded as no_number, never applied to a guessed number;
 * a security event still reaches owners and admins, naming the WABA.
 * Everything stored is a Meta enum (^[A-Z0-9_]+$) or a number; events older
 * than what a row already reflects (health_event_at, health_checked_at,
 * meta_account_event_at) change nothing, so a replayed or out-of-order
 * delivery is harmless. An event this module cannot use is returned as
 * unhandled (or no_number) for the caller to record; nothing here throws for a
 * malformed payload.
 */
import type { PrismaClient } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { createNotification } from '@/lib/inbox/notify';
import { enqueueJob } from '@/lib/jobs/queue';
import { accountIssue } from './account-issue';
import { applyHealthSnapshot, HEALTH_SYNC_JOB, type FetchedHealth } from './health-sync';
import { displayPhoneDigits } from './phone-health';

export const WABA_WEBHOOK_FIELDS = new Set([
  'phone_number_quality_update',
  'phone_number_name_update',
  'business_capability_update',
  'account_review_update',
  'account_alerts',
  'security',
]);

export function isWabaWebhookField(field: string): boolean {
  return WABA_WEBHOOK_FIELDS.has(field);
}

export type WabaWebhookOutcome =
  | { handled: true }
  | { handled: false; reason: 'no_number' | 'unhandled'; event: string | null };

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {});
/** A Meta enum value, upper-cased; anything else is absent. */
export const metaEnum = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const v = value.trim().toUpperCase();
  return /^[A-Z0-9_]{1,64}$/.test(v) ? v : null;
};

const NUMERIC_TIERS: Record<string, string> = {
  '50': 'TIER_50', '250': 'TIER_250', '1000': 'TIER_1K', '2000': 'TIER_2K', '10000': 'TIER_10K', '100000': 'TIER_100K', '-1': 'TIER_UNLIMITED',
};
/** A messaging limit as Meta's TIER_* enum; Meta sends either the enum or a per-day count (-1 unlimited). */
export function limitTier(value: unknown): string | null {
  if (typeof value === 'number' && Number.isInteger(value)) return NUMERIC_TIERS[String(value)] ?? null;
  const tier = metaEnum(value);
  return tier && /^TIER_[0-9]+K?$|^TIER_UNLIMITED$/.test(tier) ? tier : null;
}

const NAME_STATUS: Record<string, string> = { APPROVED: 'APPROVED', REJECTED: 'REJECTED', PENDING: 'PENDING_REVIEW', DEFERRED: 'DEFERRED' };
const REVIEW_DECISIONS = new Set(['APPROVED', 'REJECTED', 'PENDING', 'DEFERRED']);
const ISSUE_SEVERITIES = new Set(['CRITICAL', 'WARNING']);
/** account_update events: a review or alert never hides one of these while it is current. */
const OWN_EVENTS = new Set(['ACCOUNT_REVIEW_UPDATE', 'ACCOUNT_ALERT']);

const SECURITY_TEXT: Record<string, { title: string; body: string }> = {
  PIN_CHANGED: {
    title: 'WhatsApp two-step PIN changed',
    body: 'the two-step verification PIN was changed. If no one on your team did this, reset it in WhatsApp Manager and review who has access.',
  },
  PIN_RESET_REQUEST: {
    title: 'WhatsApp two-step PIN reset requested',
    body: 'someone asked Meta to reset (turn off) the two-step verification PIN. If no one on your team did this, review who has access in Meta Business Suite.',
  },
  PIN_REQUEST_SUCCESS: {
    title: 'WhatsApp two-step PIN turned off',
    body: 'a two-step verification PIN reset went through, so the number has no PIN now. Set a new PIN in WhatsApp Manager.',
  },
};

interface WabaRow {
  id: string;
  display_name: string | null;
  display_phone_number: string | null;
  removed: boolean;
  connected_at: Date | null;
  health_checked_at: Date | null;
  health_event_at: Date | null;
  meta_account_event: string | null;
  meta_account_detail: string | null;
  meta_account_event_at: Date | null;
  meta_account_until: Date | null;
}

interface Context {
  tx: TenantTransaction;
  accountId: string;
  wabaId: string;
  at: Date;
  now: Date;
  rows: WabaRow[];
}

const EMPTY_HEALTH: FetchedHealth = { quality_rating: null, messaging_limit_tier: null, name_status: null, code_verification_status: null, display_phone_number: null };
const unhandled = (event: string | null): WabaWebhookOutcome => ({ handled: false, reason: 'unhandled', event });
const label = (row: WabaRow | null) => row?.display_name?.trim() || (row?.display_phone_number ? `+${row.display_phone_number}` : 'Your WhatsApp number');

/**
 * The connected number the payload's display phone number names. Never a guess:
 * a WABA can hold numbers that are not connected here, so a number whose display
 * phone is not stored yet (the health sync fills it) does not match.
 */
export function matchNumber<T extends Pick<WabaRow, 'display_phone_number' | 'removed'>>(rows: T[], displayPhone: unknown): T | null {
  const digits = displayPhoneDigits(displayPhone);
  if (!digits) return null;
  const exact = rows.filter((row) => !row.removed && row.display_phone_number === digits);
  return exact.length === 1 ? exact[0] : null;
}

/** Older than what the row already reflects (a later webhook or health check). */
const healthStale = (row: WabaRow, at: Date) =>
  (row.health_event_at !== null && row.health_event_at.getTime() > at.getTime())
  || (row.health_checked_at !== null && row.health_checked_at.getTime() > at.getTime());

async function admins(tx: TenantTransaction, accountId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT user_id::text AS user_id FROM account_memberships WHERE account_id=${accountId}::uuid AND role IN ('owner','admin') ORDER BY user_id LIMIT 200`;
  return rows.map((row) => row.user_id);
}

async function audit(c: Context, event: string, detail: string | null, numbers: number) {
  await c.tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${c.accountId}::uuid,NULL,'whatsapp_account.meta_update',${c.wabaId},
      ${JSON.stringify({ event, detail, numbers })}::jsonb)`;
}

/** A tier or name status for one number (or the tier for all of them), through health-sync's alerts. */
async function applyHealth(c: Context, targets: WabaRow[], fetched: Partial<FetchedHealth>): Promise<string[]> {
  const applied: string[] = [];
  for (const row of targets) {
    if (healthStale(row, c.at)) continue;
    await applyHealthSnapshot(c.tx, { accountId: c.accountId, configId: row.id, fetched: { ...EMPTY_HEALTH, ...fetched }, now: c.now, eventAt: c.at });
    applied.push(row.id);
  }
  return applied;
}

/**
 * Store an account review or alert on the WABA's numbers. An issue replaces an
 * older event unless a current account_update problem (restriction, ban...) is
 * showing; a non-issue (approved, alert cleared) only replaces its own kind.
 */
async function applyAccountEvent(c: Context, targets: WabaRow[], event: string, detail: string, issue: boolean): Promise<number> {
  let written = 0;
  for (const row of targets) {
    if (row.meta_account_event_at && row.meta_account_event_at.getTime() > c.at.getTime()) continue;
    const current = accountIssue(row, c.now);
    if (issue ? current !== null && !OWN_EVENTS.has(current.event) : row.meta_account_event !== null && row.meta_account_event !== event) continue;
    await c.tx.$executeRaw`UPDATE whatsapp_config SET meta_account_event=${event}, meta_account_detail=${detail},
        meta_account_event_at=${c.at}, meta_account_until=NULL
      WHERE account_id=${c.accountId}::uuid AND id=${row.id}::uuid
        AND (meta_account_event_at IS NULL OR meta_account_event_at <= ${c.at})`;
    written++;
  }
  return written;
}

async function notifyAdmins(c: Context, row: WabaRow | null, title: string, body: string, key: string) {
  await createNotification(c.tx, {
    accountId: c.accountId, userIds: await admins(c.tx, c.accountId), event: 'number_quality', title, body,
    link: '/settings?tab=whatsapp', dedupeKey: key.slice(0, 200), whatsappConfigId: row?.id ?? null,
  });
}

async function handle(c: Context, field: string, value: Obj): Promise<{ outcome: WabaWebhookOutcome; resync: string[] }> {
  const done = (resync: string[] = []) => ({ outcome: { handled: true } as WabaWebhookOutcome, resync });
  const atKey = c.at.getTime();
  switch (field) {
    case 'phone_number_quality_update': {
      const event = metaEnum(value.event);
      const row = matchNumber(c.rows, value.display_phone_number);
      if (!row) return { outcome: { handled: false, reason: 'no_number', event }, resync: [] };
      if (healthStale(row, c.at)) return done();
      const tier = limitTier(value.max_daily_conversations_per_business) ?? limitTier(value.current_limit);
      if (tier) await applyHealth(c, [row], { messaging_limit_tier: tier });
      // The quality rating itself is not in the payload: read it now (quality drop alerts come from that sync).
      return done([row.id]);
    }
    case 'phone_number_name_update': {
      const decision = metaEnum(value.decision);
      const status = decision ? NAME_STATUS[decision] : undefined;
      if (!status) return { outcome: unhandled(decision), resync: [] };
      const row = matchNumber(c.rows, value.display_phone_number);
      if (!row) return { outcome: { handled: false, reason: 'no_number', event: decision }, resync: [] };
      await applyHealth(c, [row], { name_status: status });
      return done();
    }
    case 'business_capability_update': {
      const tier = limitTier(value.max_daily_conversations_per_business) ?? limitTier(value.max_daily_conversation_per_phone);
      if (!tier) return { outcome: unhandled(null), resync: [] };
      await applyHealth(c, c.rows.filter((row) => !row.removed), { messaging_limit_tier: tier });
      return done();
    }
    case 'account_review_update': {
      const decision = metaEnum(value.decision);
      if (!decision || !REVIEW_DECISIONS.has(decision)) return { outcome: unhandled(decision), resync: [] };
      const rejected = decision === 'REJECTED';
      const written = await applyAccountEvent(c, c.rows, 'ACCOUNT_REVIEW_UPDATE', decision, rejected);
      await audit(c, 'ACCOUNT_REVIEW_UPDATE', decision, c.rows.length);
      if (rejected && written > 0)
        await notifyAdmins(c, null, 'Meta rejected the WhatsApp Business Account review',
          'Meta rejected the review of your WhatsApp Business Account. Open WhatsApp Manager to see why and request another review.',
          `wa-account:${c.wabaId}:review:${decision}:${atKey}`);
      return done();
    }
    case 'account_alerts': {
      const info = obj(value.alert_info);
      const severity = metaEnum(info.alert_severity);
      const status = metaEnum(info.alert_status);
      const type = metaEnum(info.alert_type);
      if (!status || (status === 'ACTIVE' && (!severity || !type))) return { outcome: unhandled(type), resync: [] };
      // An alert about one number (entity_id is its phone number id) applies to that number only.
      const entityType = metaEnum(value.entity_type);
      const entityId = typeof value.entity_id === 'string' && /^\d{1,32}$/.test(value.entity_id) ? value.entity_id : null;
      let targets = c.rows;
      if (entityType === 'PHONE_NUMBER' && entityId) {
        const ids = await c.tx.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM whatsapp_config WHERE account_id=${c.accountId}::uuid AND phone_number_id=${entityId}`;
        targets = c.rows.filter((row) => ids.some(({ id }) => id === row.id));
        if (targets.length === 0) return { outcome: { handled: false, reason: 'no_number', event: type }, resync: [] };
      }
      const active = status === 'ACTIVE' && ISSUE_SEVERITIES.has(severity!);
      const detail = status === 'ACTIVE' ? `${severity}, ${type}` : 'NONE';
      // Informational alerts are only audited; an active warning or critical alert shows until Meta clears it.
      const written = active || status !== 'ACTIVE' ? await applyAccountEvent(c, targets, 'ACCOUNT_ALERT', detail, active) : 0;
      await audit(c, 'ACCOUNT_ALERT', detail, targets.length);
      if (active && written > 0)
        await notifyAdmins(c, targets.length === 1 ? targets[0] : null, 'Alert from Meta about your WhatsApp account',
          `Meta sent a ${severity!.toLowerCase()} alert (${type}). Open WhatsApp Manager for the details.`,
          `wa-account:${c.wabaId}:alert:${type}:${atKey}`);
      return done();
    }
    case 'security': {
      const event = metaEnum(value.event);
      const text = event ? SECURITY_TEXT[event] : undefined;
      if (!event || !text) return { outcome: unhandled(event), resync: [] };
      // Security matters even before the number's display phone is known: tell admins either way.
      const row = matchNumber(c.rows, value.display_phone_number);
      await notifyAdmins(c, row, text.title, `${row ? label(row) : 'A number of your WhatsApp Business Account'}: ${text.body}`,
        `wa-security:${row?.id ?? c.wabaId}:${event}:${atKey}`);
      await audit(c, `SECURITY_${event}`.slice(0, 64), null, row ? 1 : c.rows.length);
      return done();
    }
    default:
      return { outcome: unhandled(null), resync: [] };
  }
}

/**
 * Apply one change of a WABA-level field in the workspace that holds the WABA
 * (worker connection, one tenant transaction, the WABA's rows locked in id
 * order like account-update.ts). `entryTime` is Meta's entry.time (Unix
 * seconds); without it the event counts as happening now.
 */
export async function handleWabaWebhookChange(
  accountId: string,
  change: { field: string; value: unknown; wabaId: string; entryTime?: unknown },
  options: { db?: PrismaClient; now?: Date } = {}
): Promise<WabaWebhookOutcome> {
  const now = options.now ?? new Date();
  const seconds = typeof change.entryTime === 'number' && Number.isFinite(change.entryTime) && change.entryTime > 0 ? change.entryTime : null;
  const at = seconds ? new Date(seconds * 1000) : now;
  const { outcome, resync } = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const rows = await tx.$queryRaw<WabaRow[]>`
      SELECT id::text AS id, display_name, display_phone_number, (status='disconnected' AND access_token='') AS removed, connected_at,
        health_checked_at, health_event_at, meta_account_event, meta_account_detail, meta_account_event_at, meta_account_until
      FROM whatsapp_config WHERE account_id=${accountId}::uuid AND waba_id=${change.wabaId} ORDER BY id FOR UPDATE`;
    if (rows.length === 0) return { outcome: { handled: false, reason: 'no_number', event: null } as WabaWebhookOutcome, resync: [] };
    return handle({ tx, accountId, wabaId: change.wabaId, at, now, rows }, change.field, obj(change.value));
  }, options.db ?? getWorkerPrisma());
  // After the commit: a fresh health read for a number Meta says changed. One per number and event.
  for (const configId of resync)
    await enqueueJob(HEALTH_SYNC_JOB, { configId }, { tenantId: accountId, dedupeKey: `whatsapp-health:${configId}:webhook:${at.getTime()}`, maxAttempts: 3 });
  return outcome;
}
