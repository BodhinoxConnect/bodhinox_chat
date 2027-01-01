// ============================================================
// Broadcast resume / retry (issue #472).
//
// Every campaign pass runs in the worker as a `broadcast.dispatch` job;
// this module plans one pass: the recipients still pending, or the failed
// ones on "Retry failed", or both. It reuses `deliverBroadcast` rather
// than growing a second fan-out loop: same phone-variant retry, same
// per-recipient stamping, same trigger-owned counts.
//
// A failed row whose send outcome is uncertain (outcome_uncertain_at set)
// is never picked up here: staff reconcile it on the campaign page first
// (lib/broadcasts/reconcile.ts).
// ============================================================

import type { DataClient } from '@/lib/data/types';

import { BroadcastError, broadcastNumberError, UNCERTAIN_SEND_MESSAGE, type BroadcastContent, type BroadcastPlan } from '@/lib/whatsapp/broadcast-core';
import { assertTemplateOnNumber, loadSenderConfig, type SenderConfigRow } from '@/lib/whatsapp/sender-config';
import { assertNumberConnected } from '@/lib/whatsapp/numbers';
import { chunk } from '@/lib/data/paged-query';
import { decrypt } from '@/lib/whatsapp/encryption';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import { CAMPAIGN_SEND_EXTRAS_KEY, storedCampaignSendExtras } from '@/lib/whatsapp/template-send-params';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { storedOnlyOptedIn } from '@/lib/broadcasts/audience-limits';
import { storedUnpaidSources } from '@/lib/broadcasts/payment-groups';
import { recordSkippedRecipients } from '@/lib/broadcasts/failed-tags';
import { loadBroadcastVersions, lostVersionUnavailable } from '@/lib/broadcasts/ab-variants';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { notOnFilter } from '@/lib/broadcasts/several-numbers';
import { campaignFailureTagEnabled } from '@/lib/broadcasts/failure-tag-flag';
import { sendSuppression, type ConsentState } from '@/lib/contacts/consent';
import { isMediaHeaderKind } from '@/lib/whatsapp/media-header-types';
import { RETRYABLE_RECIPIENT_FILTER } from '@/lib/whatsapp/send-refusal-codes';

/** Which recipients a resume pass picks up. */
export type ResumeScope = 'pending' | 'failed' | 'all';

/**
 * Recipients delivered per worker pass. The cap keeps a 5 000-recipient
 * backlog from being one un-completable job; the handler queues the next
 * pass for pending rows. Failed rows beyond the cap need another "Retry
 * failed". Matches the public API's per-request recipient cap.
 */
export const RESUME_MAX_PER_REQUEST = 1000;

/**
 * How long a `delivery_locked_at` stamp is honoured before it is read
 * as abandoned. Long enough that a legitimately slow pass is never
 * stolen from, short enough that a crashed one doesn't wedge the
 * campaign until someone touches the database.
 */
export const DELIVERY_LOCK_STALE_MS = 30 * 60 * 1000;

export function scopeStatuses(scope: ResumeScope): string[] {
  if (scope === 'pending') return ['pending'];
  if (scope === 'failed') return ['failed'];
  return ['pending', 'failed'];
}

/**
 * Take the delivery lock for a broadcast.
 *
 * One conditional UPDATE, so the claim is atomic: a concurrent caller's
 * WHERE no longer matches and it gets `false`. Returns false when the
 * broadcast doesn't exist on this account, too — the caller treats both
 * as "not yours to run".
 */
export async function claimBroadcastDelivery(
  db: DataClient,
  accountId: string,
  broadcastId: string,
  now: Date = new Date()
): Promise<boolean> {
  const staleCutoff = new Date(
    now.getTime() - DELIVERY_LOCK_STALE_MS
  ).toISOString();

  const { data, error } = await db
    .from('broadcasts')
    .update({ delivery_locked_at: now.toISOString() })
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .or(`delivery_locked_at.is.null,delivery_locked_at.lt.${staleCutoff}`)
    .select('id');

  if (error) {
    console.error('[broadcast-resume] claim failed:', error.message);
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

/** Release the delivery lock. Best-effort; a stale lock self-expires. */
export async function releaseBroadcastDelivery(
  db: DataClient,
  broadcastId: string
): Promise<void> {
  const { error } = await db
    .from('broadcasts')
    .update({ delivery_locked_at: null })
    .eq('id', broadcastId);
  if (error) {
    console.error('[broadcast-resume] release failed:', error.message);
  }
}

/**
 * Rows marked uncertain before outcome_uncertain_at existed carry only the
 * error text. Flag them, so they too wait for staff reconciliation instead of
 * being counted or picked up as ordinary failures.
 */
export async function flagLegacyUncertain(db: DataClient, broadcastId: string): Promise<void> {
  const { error } = await db
    .from('broadcast_recipients')
    .update({ outcome_uncertain_at: new Date().toISOString() })
    .eq('broadcast_id', broadcastId)
    .eq('status', 'failed')
    .eq('error_message', UNCERTAIN_SEND_MESSAGE)
    .is('outcome_uncertain_at', null);
  if (error) throw new BroadcastError('internal', 'Failed to load recipients', 500);
}

export interface ResumePlan {
  plan: BroadcastPlan;
  /** In-scope recipients left over after the per-request cap. */
  remaining: number;
  /**
   * In-scope rows that can never send because their contact has no
   * usable phone or BSUID. Stamped 'failed' by {@link planBroadcastResume} so
   * they stop blocking the broadcast's terminal status.
   */
  unsendable: number;
}

interface RecipientRow {
  id: string;
  contact_id?: string | null;
  whatsapp_config_id?: string | null;
  retry_generation?: number | null;
  whatsapp_message_id?: string | null;
  template_params: unknown;
  click_token?: string | null;
  variant_id?: string | null;
  header_media_url?: string | null;
  header_media_checked_at?: string | Date | null;
  contact: RecipientContact | RecipientContact[] | null;
}
type RecipientContact = { phone?: string | null; wa_user_id?: string | null } & ConsentState;

/** The data client renders an embedded to-one join as an object or a 1-array. */
function recipientContact(row: RecipientRow): RecipientContact | null {
  return (Array.isArray(row.contact) ? row.contact[0] : row.contact) ?? null;
}
/** The phone number, else the BSUID of a contact who withholds it (lib/whatsapp/wa-identity). */
function contactTarget(row: RecipientRow): string | null {
  return resolveContactSendTarget(recipientContact(row))?.target ?? null;
}

/**
 * Build a {@link BroadcastPlan} for the recipients of an existing
 * broadcast that still need sending.
 *
 * Params come off the recipient rows (frozen at plan time by migration
 * 038) rather than being re-resolved from contact data, so a resume
 * sends what the original pass would have sent even if the contact has
 * been edited since.
 *
 * Throws {@link BroadcastError}; the route maps it.
 */
export async function planBroadcastResume(
  db: DataClient,
  accountId: string,
  broadcastId: string,
  scope: ResumeScope,
  /** ie-a: only these recipient rows (at most RESUME_MAX_PER_REQUEST), still under every rule of the scope. */
  only?: string[],
  /** Backlog 74, for a campaign with several numbers (daily-limit numbersOfPass): `all` must be connected, people of `full` and `out` are left out. */
  several?: { all: string[]; full: string[]; out?: string[] } | null
): Promise<ResumePlan> {
  const { data: broadcast, error: bcError } = await db
    .from('broadcasts')
    .select('id, name, template_name, template_language, template_variables, whatsapp_config_id, person_media_kind, audience_filter, header_media_url')
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .maybeSingle();

  if (bcError || !broadcast) {
    throw new BroadcastError('not_found', 'Broadcast not found', 404);
  }

  const statuses = scopeStatuses(scope);
  if (scope !== 'pending') await flagLegacyUncertain(db, broadcastId);
  const lostVersion = scope === 'pending' ? null
    : await withTenant({ accountId, role: 'owner' }, (tx) => lostVersionUnavailable(tx, accountId, broadcastId), getWorkerPrisma());
  let query = db
    .from('broadcast_recipients')
    .select('id, contact_id, whatsapp_config_id, template_params, click_token, variant_id, retry_generation, whatsapp_message_id, header_media_url, header_media_checked_at, contact:contacts(phone,wa_user_id,opted_out_at,blocked_at)', { count: 'exact' })
    .eq('broadcast_id', broadcastId)
    .in('status', statuses)
    // An uncertain send waits for staff to reconcile it; never resent blindly.
    .is('outcome_uncertain_at', null)
    // Meta's final refusals for a person (131049 marketing limit, 131026 cannot receive) and our own skips are not retried.
    .or(RETRYABLE_RECIPIENT_FILTER);
  if (lostVersion) query = query.neq('variant_id', lostVersion);
  if (only) query = query.in('id', only);
  const roomOnly = notOnFilter([...(several?.full ?? []), ...(several?.out ?? [])], (broadcast as { whatsapp_config_id?: string | null }).whatsapp_config_id);
  if (roomOnly) query = query.or(roomOnly);
  const {
    data: rawRows,
    count: inScopeCount,
    error: recError,
  } = await query
    // Oldest first, so repeated capped passes chew through the backlog
    // in a stable order instead of re-picking the same slice.
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .range(0, RESUME_MAX_PER_REQUEST - 1);

  if (recError) {
    console.error('[broadcast-resume] recipient load failed:', recError.message);
    throw new BroadcastError('internal', 'Failed to load recipients', 500);
  }

  const rows = (rawRows ?? []) as RecipientRow[];

  // A recipient whose contact has no usable phone can never send. Stamp
  // it failed now: leaving it 'pending' would keep the broadcast in
  // 'sending' forever, which is the very symptom being fixed.
  // A contact who opted out or was blocked after the campaign was created
  // is stamped failed with the reason instead of being sent.
  const sendable: RecipientRow[] = [];
  const unsendable = new Map<string, string[]>();
  for (const row of rows) {
    const reason = sendSuppression(recipientContact(row)) ??
      (contactTarget(row) ? null : 'No valid phone number or WhatsApp user ID on contact');
    if (!reason) sendable.push(row);
    else unsendable.set(reason, [...(unsendable.get(reason) ?? []), row.id]);
  }
  for (const [reason, rowIds] of unsendable) {
    for (const ids of chunk(rowIds)) {
      // With the campaign failure tag on (v1.3-p), the failure and the tag commit together.
      if (campaignFailureTagEnabled()) {
        await recordSkippedRecipients(accountId, ids, reason);
        continue;
      }
      await db
        .from('broadcast_recipients')
        .update({ status: 'failed', error_message: reason })
        .in('id', ids);
    }
  }

  const slice = sendable.slice(0, RESUME_MAX_PER_REQUEST);
  const unloaded = Math.max(0, (inScopeCount ?? rows.length) - rows.length);
  const remaining = sendable.length - slice.length + unloaded;

  if (slice.length === 0) {
    throw new BroadcastError(
      'nothing_to_resume',
      scope === 'failed'
        ? 'This broadcast has no failed recipients to retry'
        : 'This broadcast has no recipients left to send',
      400
    );
  }

  // The campaign's number; the workspace default when it has none. A
  // disconnected number holds the campaign (whatsapp_number_disconnected)
  // until it is reconnected: never a fallback to another number. With several
  // numbers any one of those still needed holds it; the campaign's own only
  // counts while somebody has it.
  const campaignNumber = (broadcast as { whatsapp_config_id?: string | null }).whatsapp_config_id ?? null;
  const numberOf = (row: RecipientRow) => row.whatsapp_config_id ?? campaignNumber;
  const configs = new Map<string | null, SenderConfigRow>();
  try {
    for (const id of several ? new Set([...slice.map(numberOf), ...several.all]) : [campaignNumber])
      configs.set(id, assertNumberConnected(await loadSenderConfig(db, accountId, id)));
  } catch (error) {
    throw broadcastNumberError(error);
  }
  const config = configs.get(several ? numberOf(slice[0]) : campaignNumber)!;

  const resolvedTemplate = await resolveTemplateRow(
    db,
    accountId,
    broadcast.template_name,
    broadcast.template_language
  );
  const malformedTemplate = () => new BroadcastError(
    'template_malformed',
    'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before resuming.',
    500
  );
  if (resolvedTemplate.malformed) throw malformedTemplate();

  // A template synced from another WABA cannot go out from this number.
  try {
    for (const one of configs.values()) assertTemplateOnNumber(resolvedTemplate.row, one);
  } catch (error) {
    throw broadcastNumberError(error);
  }

  // An A/B campaign: each recipient's own version, with the same checks as the campaign's template.
  let versions: Map<string, BroadcastContent> | undefined;
  if (slice.some((row) => row.variant_id)) {
    versions = new Map();
    const used = new Set(slice.map((row) => row.variant_id));
    for (const stored of await loadBroadcastVersions(accountId, broadcastId)) {
      // Only the versions this pass sends: after a hold-out test the loser's template no longer matters (v1.4-m).
      if (!used.has(stored.id)) continue;
      const resolved = await resolveTemplateRow(db, accountId, stored.template_name, stored.template_language);
      if (resolved.malformed) throw malformedTemplate();
      try {
        for (const one of configs.values()) assertTemplateOnNumber(resolved.row, one);
      } catch (error) {
        throw broadcastNumberError(error);
      }
      versions.set(stored.id, {
        templateName: stored.template_name,
        templateLanguage: resolved.language,
        templateRow: resolved.row,
        sendExtras: storedCampaignSendExtras(stored.template_variables?.[CAMPAIGN_SEND_EXTRAS_KEY]),
        headerMediaUrl: stored.header_media_url,
      });
    }
    // Never sent as another version: its values were frozen for this one.
    if (slice.some((row) => row.variant_id && !versions!.has(row.variant_id)))
      throw new BroadcastError('internal', 'Campaign version missing', 500);
  }

  // v3.1-a: each person has their own header file; one without a link is then never sent to.
  const storedKind = (broadcast as { person_media_kind?: unknown }).person_media_kind;
  const personMediaKind = isMediaHeaderKind(storedKind) ? storedKind : null;

  const senders = new Map([...configs].map(([id, one]) => [id, { whatsappConfigId: one.id, phoneNumberId: one.phone_number_id, accessToken: decrypt(one.access_token) }]));
  const plan: BroadcastPlan = {
    broadcastId,
    onlyOptedIn: storedOnlyOptedIn((broadcast as { audience_filter?: unknown }).audience_filter),
    unpaidSources: storedUnpaidSources((broadcast as { audience_filter?: unknown }).audience_filter),
    templateName: broadcast.template_name,
    templateLanguage: resolvedTemplate.language,
    phoneNumberId: config.phone_number_id,
    accessToken: senders.get(several ? numberOf(slice[0]) : campaignNumber)!.accessToken,
    ...(several ? { several: [...senders.values()].map((one) => one.whatsappConfigId) } : {}),
    templateRow: resolvedTemplate.row,
    whatsappConfigId: config.id || null,
    broadcastName: (broadcast as { name?: string | null }).name ?? null,
    // Location, offer end and coupon chosen when the campaign was created.
    sendExtras: storedCampaignSendExtras(
      (broadcast.template_variables as Record<string, unknown> | null)?.[CAMPAIGN_SEND_EXTRAS_KEY]
    ),
    ...(versions ? { versions } : {}),
    ...(personMediaKind ? { personMediaKind } : {}),
    headerMediaUrl: (broadcast as { header_media_url?: string | null }).header_media_url,
    planned: slice.map((row) => ({
      recipientRowId: row.id,
      ...(several ? { sender: senders.get(numberOf(row))! } : {}),
      phone: contactTarget(row) ?? '',
      params: Array.isArray(row.template_params)
        ? row.template_params.filter((p): p is string => typeof p === 'string')
        : [],
      clickToken: row.click_token ?? null,
      contactId: row.contact_id ?? undefined,
      ...(row.variant_id ? { versionId: row.variant_id } : {}),
      ...(row.retry_generation ? { retryGeneration: row.retry_generation } : {}),
      ...(row.whatsapp_message_id ? { previousMessageId: row.whatsapp_message_id } : {}),
      ...(personMediaKind ? { headerMediaUrl: row.header_media_url ?? null, mediaChecked: !!row.header_media_checked_at } : {}),
    })),
    rejected: 0,
  };

  return { plan, remaining, unsendable: rows.length - sendable.length };
}
