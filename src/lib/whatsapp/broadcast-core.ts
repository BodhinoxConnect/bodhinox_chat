import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { MEDIA_LINK_SKIP_CODE, TRANSIENT_REFUSAL_CODES, UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/send-refusal-codes';
import { recordSendRetry } from '@/lib/whatsapp/send-retry-log';
import { retryReasonCode } from '@/lib/whatsapp/send-retry-policy';
import { providerMediaUrl } from '@/lib/storage/server';
// ============================================================
// Public-API broadcast core.
//
// Splits a broadcast into two phases so the HTTP route can persist +
// acknowledge fast while the worker fans out:
//
//   createBroadcast()  — validate, resolve contacts, insert the
//                        `broadcasts` row + `broadcast_recipients`
//                        rows (status 'pending') + the dispatch job,
//                        return a plan.
//   deliverBroadcast() — send each recipient's template via Meta
//                        (phone-variant retry), stamp each recipient
//                        row + the aggregate counts, finalize status.
//
// Recipient rows carry `whatsapp_message_id`, so the inbound webhook's
// status handler (which matches on that column) updates delivered/read
// for API broadcasts exactly as it does for dashboard ones.
// ============================================================

import type { DataClient } from '@/lib/data/types';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver';
import { sendSuppression } from '@/lib/contacts/consent';

import { markBroadcastRoute, marketingRouteOpen, sendTemplateRouted, type MarketingRouteCache } from '@/lib/whatsapp/marketing-route';
import { MetaApiError, sendTemplateMessage, type MetaSendResult, type SendTemplateMessageArgs } from '@/lib/whatsapp/meta-api';
import { decrypt } from '@/lib/whatsapp/encryption';
import { assertNumberConnected, NoNumberError } from '@/lib/whatsapp/numbers';
import {
  assertTemplateOnNumber,
  loadSenderConfig,
  loadSenderConfigByPhoneNumberId,
  numberErrorText,
  TemplateNumberMismatchError,
  type SenderConfigRow,
} from '@/lib/whatsapp/sender-config';
import {
  parseInternationalPhone,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { resolveTemplateRow, templateContentText } from '@/lib/whatsapp/template-body';
import { buildSendComponents } from '@/lib/whatsapp/template-send-builder';
import { templateKindOf } from '@/lib/whatsapp/template-validators';
import {
  mergeCampaignCards, splitFrozenParams,
  templateSendRefusal,
  type CampaignSendExtras,
} from '@/lib/whatsapp/template-send-params';
import { resolveTemplateMediaParams } from '@/lib/whatsapp/template-media';
import { isBusinessScopedUserId } from '@/lib/whatsapp/wa-identity';
import type { MessageTemplate } from '@/types';
import { findOrCreateContact } from '@/lib/api/v1/contacts';
import type { CampaignControl } from '@/lib/broadcasts/daily-limit';
import { recordFailedRecipient, recordSkippedRecipients, recordSentRecipient } from '@/lib/broadcasts/failed-tags';
import { sendFallbackEnabled } from '@/lib/fallback/flag';
import { broadcastGuardKey, checkSendGuard, definitelyNotSent, loadActiveSendGuard, MARKETING_LIMIT_SKIP_MESSAGE, releaseSendGuard } from '@/lib/send-guard/guard';
import { campaignFailureTagEnabled } from '@/lib/broadcasts/failure-tag-flag';
import { repeatOnDeadlock } from '@/lib/db/deadlock';
import { SendsUnderWay } from '@/lib/broadcasts/parallel-sends';
import { campaignSendResult } from '@/lib/broadcasts/held-messages';
import { campaignPriceRefusalsEnabled, priceRefusal, priceRefusedBefore, refusedLast, type PriceRefusal } from '@/lib/broadcasts/price-refusals';
import { NOT_OPTED_IN_SKIP_MESSAGE, optInGone } from '@/lib/broadcasts/audience-limits';
import { recheckRefusal, type SendRecheck } from '@/lib/broadcasts/send-recheck';
import { withOneTimeCode } from '@/lib/flows/one-time-code-config';
import { NO_PICK_SKIP_MESSAGE, usesPickToken, withPick } from '@/lib/commerce/product-picks-config';
import { trackedButtonIndex } from '@/lib/broadcasts/tracking';
import { assertFeature, assertWithinLimit, getEntitlements, PlanLimitError } from '@/lib/billing/entitlements';
import { requireCampaignSendRoom } from '@/lib/billing/limits';
import { checkPersonMediaLink, PERSON_MEDIA_MESSAGES, type PersonMediaCheck } from '@/lib/broadcasts/person-media';
import type { MediaHeaderKind } from '@/lib/whatsapp/media-header-types';
import { linkFormSends, templateFlowTokens } from '@/lib/whatsapp/forms/send';
import { recordBroadcastThreadMessage } from '@/lib/broadcasts/thread-message';
import { notifyCampaignFinished, type FinishedCampaign } from '@/lib/notifications/emit';
import {
  finalRecipientMessage,
  haltReasonFor,
  MAX_PRICE_ROUTE_CODE,
  templateUnavailable,
  type CampaignHaltReason,
} from '@/lib/whatsapp/send-refusals';

/** Map a sending-number failure to a BroadcastError (the old message when none is connected). */
export function broadcastNumberError(error: unknown): unknown {
  if (error instanceof NoNumberError) {
    // Held, not moved: the campaign waits until its own number is reconnected.
    if (error.reason === 'disconnected') {
      return new BroadcastError('whatsapp_number_disconnected', numberErrorText(error), 409);
    }
    return error.reason === 'none'
      ? new BroadcastError(
          'whatsapp_not_configured',
          'WhatsApp not configured. Please set up your WhatsApp integration first.',
          400
        )
      : new BroadcastError('whatsapp_number_unavailable', numberErrorText(error), 400);
  }
  if (error instanceof TemplateNumberMismatchError) {
    return new BroadcastError(error.code, numberErrorText(error), 422);
  }
  return error;
}

/** Thrown by createBroadcast on a caller-visible failure; route maps it. */
export class BroadcastError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'BroadcastError';
    this.code = code;
    this.status = status;
  }
}

export interface BroadcastRecipientInput {
  /** E.164 phone. */
  to: string;
  /** Positional body params for the template ({{1}}, {{2}}…). */
  params?: string[];
}

export interface CreateBroadcastParams {
  name?: string | null;
  templateName: string;
  templateLanguage?: string | null;
  recipients: BroadcastRecipientInput[];
  /** The number to send from (whatsapp_config.id); the default when omitted. */
  whatsappConfigId?: string | null;
  /** The number to send from by its Meta phone_number_id (public API); the default when omitted. */
  phoneNumberId?: string | null;
  /**
   * Backlog 290: runs first in the transaction that queues the campaign and settles its people there, new contacts included, so that
   * throwing leaves nothing behind. `done` runs in the same transaction once the campaign has its id.
   */
  onQueue?: (tx: TenantTransaction, checked: CheckedBroadcast)
    => Promise<{ deduped: { contactId: string; phone: string; params: string[] }[]; rejected: number; done: (broadcastId: string) => Promise<void> }>;
}

/** The number and template of a broadcast that may be sent (checkBroadcast). */
export interface CheckedBroadcast { config: SenderConfigRow; templateRow: MessageTemplate | null; language: string }

/** A number messages go out from. */
export interface BroadcastSender { whatsappConfigId: string; phoneNumberId: string; accessToken: string }

interface PlannedRecipient {
  /** Backlog 74: this person's own number; absent = the plan's. */
  sender?: BroadcastSender;
  recipientRowId: string;
  /** Digits-only phone, or the BSUID of a contact who withholds their number. */
  phone: string;
  params: string[];
  /** Fills a trackable template's link button (lib/broadcasts/tracking). */
  clickToken?: string | null;
  /** The recipient's contact; ties a FLOW button's form session to them. */
  contactId?: string | null;
  /**
   * Bumped once per "Retry failed" for a row Meta accepted and later failed
   * (status webhook); a non-zero value gives the send a new intent key, so the
   * retry is a real new send instead of a replay of the old accepted intent.
   */
  retryGeneration?: number;
  /** The Meta message id already on the row; a send returning it again is a replay, not a new send. */
  previousMessageId?: string | null;
  /** The A/B version this person gets (broadcast_recipients.variant_id, a key of BroadcastPlan.versions); none without a test. */
  versionId?: string | null;
  /** v3.1-a: this person's own header file, only with BroadcastPlan.personMediaKind; null = none, so they are not sent to. */
  headerMediaUrl?: string | null;
  /** Whether that link was already checked (broadcast_recipients.header_media_checked_at). */
  mediaChecked?: boolean;
}

/** The outbound-intent key of one recipient variant; generation 0 keeps the original key. */
export function broadcastIntentKey(broadcastId: string, recipientRowId: string, variant: string, generation = 0): string {
  return `broadcast:${broadcastId}:${recipientRowId}:${variant}${generation > 0 ? `:retry${generation}` : ''}`;
}

/** Stored on a recipient whose send outcome is unknown; staff resolve it on the campaign page. */
export { UNCERTAIN_SEND_MESSAGE };

/** What one message version sends: the campaign's own content, or one version of an A/B test. */
export interface BroadcastContent {
  templateName: string;
  templateLanguage: string;
  templateRow: MessageTemplate | null;
  /** Values fixed for every recipient (location, offer end, coupon); dashboard campaigns only. */
  sendExtras?: CampaignSendExtras;
  /** A version's own header link; the campaign's own content takes it from the pass options instead. */
  headerMediaUrl?: string | null;
}

export interface BroadcastPlan {
  broadcastId: string;
  templateName: string;
  templateLanguage: string;
  phoneNumberId: string;
  accessToken: string;
  templateRow: MessageTemplate | null;
  planned: PlannedRecipient[];
  /** Values fixed for every recipient (location, offer end, coupon); dashboard campaigns only. */
  sendExtras?: CampaignSendExtras;
  /** The number sent from (whatsapp_config.id); each sent message is recorded in the contact's thread on it. */
  whatsappConfigId?: string | null;
  /** Backlog 74: the numbers of a campaign with several. Each person then has a `sender`, and a number that is full for today holds only its own people. */
  several?: string[];
  /** The campaign's name, for the thread's "Broadcast · <name>" label. */
  broadcastName?: string | null;
  /** The versions of an A/B campaign by id (lib/broadcasts/ab-variants); absent without a test. */
  versions?: Map<string, BroadcastContent>;
  /** v3.1-a: each person gets their own header file of this kind (lib/broadcasts/person-media); absent = one header for everyone. */
  personMediaKind?: MediaHeaderKind | null;
  /** The header file the campaign was made with (broadcasts.header_media_url); null for an older one, then only its job may have it. */
  headerMediaUrl?: string | null;
  /** Backlogs 347 and 180: made for people who had not paid, or not completed a form, so each is checked again before the send; null = no check. */
  recheck?: SendRecheck | null;
  /** Backlog 72: made for people who opted in, so each is checked again before the send; also after its switch was turned off. */
  onlyOptedIn?: boolean;
  /** Phones rejected up front (invalid E.164) — counted as failed. */
  rejected: number;
}

const MAX_RECIPIENTS = 1000;

/**
 * How often (in recipients) a dispatch pass re-reads whether the campaign was
 * paused, cancelled or left its send window. Every recipient, so "Cancel
 * remaining" lets no further send start once it commits (one primary-key read
 * beside the number's pacing wait and a Meta call).
 */
export const STOP_CHECK_EVERY = 1;

/** ie-e: people whose estimated cost is claimed at a time (deliverBroadcast's claimCost). */
export const COST_CLAIM_BATCH = 20;

/** The checks of a public API broadcast before any recipient is looked at. Throws BroadcastError; writes nothing. */
export async function checkBroadcast(db: DataClient, accountId: string, params: CreateBroadcastParams): Promise<CheckedBroadcast> {
  const { templateName, recipients } = params;

  if (!templateName) {
    throw new BroadcastError('bad_request', "'template_name' is required", 400);
  }
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new BroadcastError(
      'bad_request',
      "'recipients' must be a non-empty array of { to, params? }",
      400
    );
  }
  if (recipients.length > MAX_RECIPIENTS) {
    throw new BroadcastError(
      'bad_request',
      `A broadcast is capped at ${MAX_RECIPIENTS} recipients per request; split larger sends`,
      400
    );
  }

  // The sending number (fail fast): the one asked for, else the default.
  // Meta send needs phone_number_id + decrypted token.
  let config: SenderConfigRow;
  try {
    config = assertNumberConnected(params.phoneNumberId
      ? await loadSenderConfigByPhoneNumberId(db, accountId, params.phoneNumberId)
      : await loadSenderConfig(db, accountId, params.whatsappConfigId));
  } catch (error) {
    throw broadcastNumberError(error);
  }

  // Template row (once) for header/button components; guard a
  // malformed local row rather than N identical opaque failures.
  const resolvedTemplate = await resolveTemplateRow(
    db,
    accountId,
    templateName,
    params.templateLanguage
  );
  if (resolvedTemplate.malformed) {
    throw new BroadcastError(
      'template_malformed',
      'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before broadcasting.',
      500
    );
  }
  const templateRow = resolvedTemplate.row;
  // A template synced from another WABA cannot go out from this number.
  try {
    assertTemplateOnNumber(templateRow, config);
  } catch (error) {
    throw broadcastNumberError(error);
  }
  // API recipients carry body values only. An authentication template
  // needs a per-person code, and a location header, an offer end or
  // card values cannot be given here either, so refuse those templates
  // up front instead of failing every recipient. Standard templates keep
  // their old behaviour (no pre-check).
  const refusal = templateSendRefusal(templateRow, 'campaign');
  if (refusal) throw new BroadcastError('template_kind_not_allowed', refusal, 422);
  // Meta refuses every send of a paused, disabled or rejected template: refuse before anyone is queued.
  if (templateUnavailable(templateRow)) {
    throw new BroadcastError('template_unavailable',
      `Template "${templateName}" is ${String(templateRow?.status).toLowerCase()} in Meta and cannot be sent; use an approved template`, 422);
  }
  if (templateRow && (templateKindOf(templateRow) !== 'standard' || templateRow.header_type === 'location')) {
    try {
      buildSendComponents(templateRow, { body: Array.from({ length: 99 }, () => 'x') });
    } catch (error) {
      throw new BroadcastError('bad_request', error instanceof Error ? error.message : 'Template needs values this endpoint cannot supply', 400);
    }
  }
  return { config, templateRow, language: resolvedTemplate.language };
}

/**
 * Validate + persist a broadcast, resolving each recipient to a
 * contact. Returns a plan for {@link deliverBroadcast}. Throws
 * {@link BroadcastError} on bad input / missing config / a malformed
 * template / a DB failure — nothing is sent in this phase.
 */
export async function createBroadcast(
  db: DataClient,
  accountId: string,
  auditUserId: string,
  params: CreateBroadcastParams
): Promise<BroadcastPlan> {
  const { name, templateName, recipients } = params;

  const checked = await checkBroadcast(db, accountId, params);
  const { config, templateRow } = checked;
  const accessToken = decrypt(config.access_token);

  let people = params.onQueue ? { deduped: [], rejected: 0 } : await resolveApiRecipients(db, accountId, auditUserId, recipients);

  // Persist the broadcast + its recipients. The count columns
  // (sent/delivered/read/replied/failed) are owned by the DB aggregate
  // trigger (migrations 003/005) and derived purely from
  // broadcast_recipients rows — we deliberately do NOT seed them here
  // (a manual value would be clobbered by the trigger on the first
  // recipient change). `rejected` phones have no recipient row, so they
  // are reported to the caller in the POST response, not in these
  // persisted counts.
  // The parent, its recipients (frozen params, so a resume can rebuild
  // {{1}}) and the dispatch job commit in ONE transaction: a failure leaves
  // no orphaned 'sending' campaign (issue #370), and success always has a
  // queued job behind it.
  let createdRows: { broadcast_id: string; recipient_id: string; contact_id: string }[];
  try {
    createdRows = await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const queued = await params.onQueue?.(tx, checked);
      if (queued) people = queued;
      const { deduped } = people;
      // POST /api/v1/broadcasts is an API campaign: it needs api_campaigns as well as broadcasts,
      // and click_tracking for a template with a tracked link button (as the campaign builder does).
      const plan = await getEntitlements(tx, accountId);
      assertFeature(plan, 'broadcasts');
      assertFeature(plan, 'api_campaigns');
      if (trackedButtonIndex(templateRow) >= 0) assertFeature(plan, 'click_tracking');
      assertWithinLimit(plan, 'campaign_recipients', deduped.length);
      await requireCampaignSendRoom(tx, accountId, deduped.length, plan);
      // The delete job (template-delete-job.ts) locks this row while it checks for campaigns and asks Meta: either it sees
      // this campaign and stops, or this waits and finds the template gone.
      if (templateRow?.id) {
        const kept = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM message_templates
          WHERE account_id=${accountId}::uuid AND id=${templateRow.id}::uuid FOR SHARE`;
        if (!kept.length) throw new BroadcastError('template_unavailable', `Template "${templateName}" was deleted; use another template`, 422);
      }
      const rows = await tx.$queryRaw<{ broadcast_id: string; recipient_id: string; contact_id: string }[]>`
        SELECT broadcast_id::text, recipient_id::text, contact_id::text FROM create_broadcast_with_recipients(
          ${accountId}::uuid, ${auditUserId}::uuid, ${name || `API broadcast (${templateName})`},
          ${templateName}, ${checked.language}, ${deduped.length}::integer,
          ARRAY(SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(deduped.map((r) => r.contactId))}::jsonb)),
          ARRAY(SELECT value FROM jsonb_array_elements(${JSON.stringify(deduped.map((r) => r.params))}::jsonb)))`;
      const id = rows[0]?.broadcast_id;
      if (!id) throw new Error('Broadcast creation returned no rows');
      // The number this campaign sends from (resumes and retries reuse it).
      if (config.id) {
        await tx.$executeRaw`UPDATE broadcasts SET whatsapp_config_id=${config.id}::uuid
          WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
      }
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
        VALUES('broadcast.dispatch',${accountId}::uuid,${JSON.stringify({ broadcastId: id })}::jsonb,${`broadcast:${id}:initial`})`;
      await queued?.done(id);
      return rows;
    }, getWorkerPrisma());
  } catch (error) {
    if (error instanceof PlanLimitError) throw new BroadcastError('plan_limit', error.message, 402);
    // An ApiError is a refusal of onQueue (by name: respond.ts would pull the web server into the worker).
    if (error instanceof BroadcastError || (error instanceof Error && error.name === 'ApiError')) throw error;
    console.error('[broadcast-core] create broadcast failed', error instanceof Error ? error.name : 'unknown');
    throw new BroadcastError('internal', 'Failed to create broadcast', 500);
  }

  const broadcastId = createdRows[0].broadcast_id;
  const { deduped, rejected } = people;

  // Pair each inserted recipient row back to its phone/params by
  // contact_id — unambiguous now that duplicates are collapsed.
  const byContact = new Map(deduped.map((r) => [r.contactId, r]));
  const planned: PlannedRecipient[] = createdRows.map(
    (row: { recipient_id: string; contact_id: string }) => {
      const r = byContact.get(row.contact_id)!;
      return { recipientRowId: row.recipient_id, phone: r.phone, params: r.params, contactId: row.contact_id };
    }
  );

  return {
    broadcastId,
    templateName,
    templateLanguage: checked.language,
    phoneNumberId: config.phone_number_id,
    accessToken,
    templateRow,
    planned,
    rejected,
    whatsappConfigId: config.id || null,
    broadcastName: name || `API broadcast (${templateName})`,
  };
}

/**
 * Resolve public-API recipients to contacts: invalid numbers, repeats and
 * opted-out/blocked/archived contacts are dropped and counted as rejected. Throws
 * BroadcastError when nobody is left to send to.
 */
export async function resolveApiRecipients(
  db: DataClient,
  accountId: string,
  auditUserId: string,
  recipients: BroadcastRecipientInput[]
): Promise<{ deduped: { contactId: string; phone: string; params: string[] }[]; rejected: number }> {
  // Resolve each recipient to a contact. Invalid phones are dropped
  // (counted as rejected) rather than aborting the whole broadcast.
  // `to` is raw integrator input, so the leading `+` is required — a
  // national-format number would otherwise be delivered to whichever
  // country its leading digits spell (issue #586).
  const resolved: { contactId: string; phone: string; params: string[] }[] = [];
  let rejected = 0;
  for (const r of recipients) {
    const to = typeof r.to === 'string' ? r.to : '';
    const sanitized = parseInternationalPhone(to);
    if (!sanitized) {
      rejected++;
      continue;
    }
    const { id } = await findOrCreateContact(db, accountId, auditUserId, {
      phone: to,
    });
    resolved.push({
      contactId: id,
      phone: sanitized,
      params: Array.isArray(r.params)
        ? r.params.filter((p): p is string => typeof p === 'string')
        : [],
    });
  }

  // Collapse recipients that resolved to the SAME contact (the caller
  // listed a phone twice, or two numbers fuzzy-matched to one contact).
  // Keep the first occurrence so the contact is messaged once and its
  // params aren't silently overwritten by a later duplicate — and so
  // the row↔params pairing below (keyed by contact_id) is unambiguous.
  const seenContact = new Set<string>();
  const unique = resolved.filter((r) => {
    if (seenContact.has(r.contactId)) return false;
    seenContact.add(r.contactId);
    return true;
  });

  // Opted-out, blocked and archived (A07, 152) contacts never receive broadcasts; they count
  // as rejected (lib/contacts/consent).
  const { data: consentRows, error: consentError } = unique.length
    ? await db
        .from('contacts')
        .select('id,opted_out_at,blocked_at,archived_at')
        .eq('account_id', accountId)
        .in('id', unique.map((r) => r.contactId))
    : { data: [], error: null };
  if (consentError) throw new BroadcastError('internal', 'Failed to check contact consent', 500);
  const suppressed = new Set(
    ((consentRows ?? []) as { id: string; opted_out_at: string | null; blocked_at: string | null; archived_at: string | null }[])
      .filter((row) => sendSuppression(row) || row.archived_at)
      .map((row) => row.id)
  );
  rejected += suppressed.size;
  const deduped = unique.filter((r) => !suppressed.has(r.contactId));

  if (deduped.length === 0 && suppressed.size > 0) {
    throw new BroadcastError('bad_request', 'Every valid recipient has opted out, is blocked or is archived', 400);
  }
  if (deduped.length === 0) {
    throw new BroadcastError(
      'bad_request',
      'No recipients had a valid international phone number (leading + and country code, e.g. +14155550123)',
      400
    );
  }
  return { deduped, rejected };
}

/**
 * Fan out a {@link BroadcastPlan}: send each recipient's template
 * (phone-variant retry) and stamp its `broadcast_recipients` row.
 * Best-effort per recipient — one failure never aborts the rest.
 * Designed to run inside `after()`.
 *
 * The per-status count columns on `broadcasts` are owned by the DB
 * aggregate trigger (migrations 003/005): each recipient-row update
 * below advances them automatically, and later Meta delivery/read
 * webhooks keep advancing them. We therefore never write those columns
 * here — only the terminal `status` — otherwise a manual value would
 * race and clobber the trigger-maintained counts.
 */
export async function deliverBroadcast(db: DataClient, plan: BroadcastPlan, options?: DeliverOptions): Promise<DeliverResult> {
  const sends = new SendsUnderWay<PassEnd>(options?.parallel ?? 1);
  try {
    return await deliverPass(db, plan, sends, options);
  } finally {
    // Also after an error: the caller gives back the campaign's lock, and the next pass must not meet a send of this one.
    await sends.finished();
  }
}

interface DeliverOptions {
  accountId: string; assertLease: () => void; headerMediaUrl?: string; attemptId: string; retryRejected?: boolean;
  /** Checked between recipients; true (a member paused the campaign) ends the pass with the rest left pending. */
  shouldStop?: () => Promise<boolean>;
  /**
   * Epoch ms. Checked before each recipient: once passed, the pass ends with `timedOut` and the
   * rest of the plan left pending (status not settled) for the next pass the caller queues.
   */
  deadline?: number;
  /**
   * Epoch ms (v3.1-a). Once passed, links not checked yet are no longer opened: those people are left as they are and
   * returned in `linksLeft`. At least one link is opened, so every pass makes progress.
   */
  linkDeadline?: number;
  /**
   * Waits for this number's next bulk send slot (lib/whatsapp/send-pacing), shared by every campaign
   * and automation sending from it. Called before each recipient; omitted (tests), no pacing.
   */
  pace?: (phoneNumberId: string) => Promise<void>;
  /**
   * ie-e: claims the estimated cost of the next people (lib/broadcasts/cost-cap) and returns how many of them, from
   * the first, may be sent to. 0 means a cap paused the campaign or it is no longer sending: the pass ends with the
   * rest left pending. Omitted (switch off), nothing is counted.
   */
  claimCost?: (upcoming: PlannedRecipient[]) => Promise<number>;
  /**
   * Backlog 79 (lib/broadcasts/daily-limit): one check of each person right before the send, and the place of the day their
   * message takes. Omitted (switch off and no limit), `shouldStop` alone decides.
   */
  control?: CampaignControl;
  /** Ends the campaign when nobody is left; finalizeBroadcastStatus when left out. */
  settle?: () => Promise<void>;
  /** Backlog 81 (lib/broadcasts/parallel-sends): how many messages may be under way at once; 1 when left out. */
  parallel?: number;
}

/** How a pass ended. */
interface DeliverResult {
  throttled: boolean;
  sent: number;
  stopped?: boolean;
  timedOut?: boolean;
  halted?: CampaignHaltReason;
  /** The A/B version's template the halt is about; without it, the campaign's own. */
  haltedTemplate?: { name: string; language: string };
  /** The number the refused person was sent to from, of a campaign with several (backlog 74). */
  haltedNumber?: string;
  /** ie-a: people held for quiet hours (or for their own hours, backlog 92) are still pending; the earliest time one of them may be sent to. */
  guardHeldUntil?: Date;
  /** With guardHeldUntil: the recipient rows held. */
  guardHeld?: string[];
  /** With guardHeldUntil: until when each of them is held. */
  guardHeldTimes?: ReadonlyMap<string, Date>;
  /** With guardHeldUntil: whether anyone was handled this pass (sent, failed or skipped), not only held. */
  progressed?: boolean;
  /** Recipient rows whose link was not opened in time; the campaign is not settled until a next pass took them. */
  linksLeft?: string[];
  /** The number has no place left today: everyone of this plan not handled yet, left as they are for the next day. With several numbers only the people of the full ones; the others were handled. */
  dayFull?: string[];
}
type PassEnd = Omit<DeliverResult, 'sent'>;

/** One person who passed every check, and what they get. */
interface OneSend {
  recipient: PlannedRecipient;
  /** Their place in the pass. */
  position: number;
  sender: Pick<BroadcastSender, 'phoneNumberId' | 'accessToken'>;
  numberId: string | undefined;
  variants: string[];
  priceKey: string;
  guardKey: string;
  guardReserved: boolean;
  templateName: string;
  templateLanguage: string;
  templateRow: MessageTemplate | null;
  tracked: number;
  carousel: boolean;
  flowButtons: boolean;
  extras: CampaignSendExtras;
  params: string[];
  header: string | null | undefined;
}

async function deliverPass(db: DataClient, plan: BroadcastPlan, sends: SendsUnderWay<PassEnd>, options?: DeliverOptions): Promise<DeliverResult> {
  // Meta refuses every send of a paused, disabled or rejected template: halt before the first one.
  if (options && templateUnavailable(plan.templateRow)) return { throttled: false, sent: 0, halted: 'template_unavailable' };
  for (const version of plan.versions?.values() ?? [])
    if (options && templateUnavailable(version.templateRow))
      return { throttled: false, sent: 0, halted: 'template_unavailable', haltedTemplate: { name: version.templateName, language: version.templateLanguage } };
  let sent = 0;
  let index = 0;
  // ie-e: the person's place in the plan (`index` counts only people sent to), and the place the claimed cost reaches.
  let position = -1;
  let costClaimedTo = 0;
  // Everything that depends on the template, worked out once per message version.
  const prepare = (content: BroadcastContent, chosenHeader: string | null | undefined) => ({
    ...content,
    headerMediaUrl: chosenHeader || content.templateRow?.header_media_url,
    tracked: trackedButtonIndex(content.templateRow),
    // Location, offer end and coupon are the same for every recipient.
    extras: content.sendExtras ?? {},
    carousel: !!content.templateRow && templateKindOf(content.templateRow) === 'carousel',
    flowButtons: (content.templateRow?.buttons ?? []).some((b) => b.type === 'FLOW'),
  });
  // The job's own header file, else the one the campaign was made with: a pass queued by Resume carries none.
  const ownContent = prepare(plan, options?.headerMediaUrl || plan.headerMediaUrl);
  const versionContent = new Map([...(plan.versions ?? [])].map(([id, version]) => [id, prepare(version, version.headerMediaUrl)]));
  const contentFor = (recipient: PlannedRecipient) => {
    if (!recipient.versionId) return ownContent;
    const version = versionContent.get(recipient.versionId);
    // Never falls back to another version: its values were frozen for this one.
    if (!version) throw new BroadcastError('internal', 'Campaign version missing', 500);
    return version;
  };
  // v1.4-e: marketing templates may take Meta's marketing route; each number's state is read once per pass.
  const marketingCaches = new Map<string, MarketingRouteCache>();
  const marketingCache = (phoneNumberId: string): MarketingRouteCache => {
    if (!marketingCaches.has(phoneNumberId)) marketingCaches.set(phoneNumberId, {});
    return marketingCaches.get(phoneNumberId)!;
  };
  let routeMarked = false;
  // Backlog 95: which phone numbers this pass saw refused with 131061 or accepted; `key`: their version and sending number.
  const priceAnswers: { key: string; position: number; refused: boolean }[] = [];
  const passStart = new Date();
  // Backlog 74: numbers without a place left today, and their people.
  const fullNumbers = new Set<string>();
  const dayFull: string[] = [];
  const sendTemplate = (args: SendTemplateMessageArgs, category: string | null | undefined): Promise<MetaSendResult> => options
    ? sendTemplateRouted(args, { accountId: options.accountId, category, cache: marketingCache(args.phoneNumberId) })
    : sendTemplateMessage(args);
  // Thread records that failed this pass (a count only: never ids or content in logs).
  let unrecorded = 0;
  // ie-a: quiet hours and the weekly limit; null (always, with the switch off) guards nothing.
  const guard = options ? await loadActiveSendGuard(options.accountId) : null;
  let guardHeldUntil: Date | undefined;
  const guardHeld: string[] = [];
  const guardHeldTimes = new Map<string, Date>();
  const hold = (recipientRowId: string, until: Date) => {
    if (!guardHeldUntil || until < guardHeldUntil) guardHeldUntil = until;
    guardHeld.push(recipientRowId);
    guardHeldTimes.set(recipientRowId, until);
  };
  let guardSkipped = false;
  // v3.1-a: links checked in this pass, so one shared by several people is opened once.
  const linkChecks = new Map<string, PersonMediaCheck>();
  const linksLeft: string[] = [];
  const done = <T,>(result: T) => {
    if (unrecorded) console.error('[broadcast-core] sent messages not recorded in the inbox', { count: unrecorded });
    return { ...result, sent, ...(guardHeldUntil ? { guardHeldUntil, guardHeld, guardHeldTimes, progressed: index > 0 || guardSkipped } : {}) };
  };
  // Nothing new starts, those under way finish and are saved, then the pass ends: with this reason, or with one of theirs.
  const finish = async (own: PassEnd = { throttled: false }) => done(await sends.end(own));
  for (const recipient of plan.planned) {
    position++;
    // A BSUID is opaque and has one correct form: no trunk-prefix variants.
    const variants = isBusinessScopedUserId(recipient.phone) ? [recipient.phone] : phoneVariants(recipient.phone);
    const who = [...variants, ...(recipient.contactId ? [recipient.contactId] : [])];
    // Backlog 81: everything below is checked in one line, person after person, and only when this one can start right after it.
    await sends.placeFor(who);
    if (sends.over) return finish();
    // Out of time: this recipient and the rest stay pending, untouched, for the next pass. Never
    // before the first recipient, so every pass makes progress.
    if ((index > 0 || guardSkipped) && options?.deadline !== undefined && Date.now() >= options.deadline) return finish({ throttled: false, timedOut: true });
    const sender = recipient.sender ?? plan;
    const numberId = sender.whatsappConfigId ?? undefined;
    if (numberId && fullNumbers.has(numberId)) {
      dayFull.push(recipient.recipientRowId);
      continue;
    }
    const content = contentFor(recipient);
    const priceKey = `${recipient.versionId ?? ''}:${sender.phoneNumberId}`;
    // v3.1-a: a person whose own file cannot be used is failed with the reason, before they take a weekly-limit slot or a
    // cost claim. Links are normally checked before the pass (checkCampaignMediaLinks); here for "Retry failed".
    if (options && plan.personMediaKind) {
      const link = recipient.headerMediaUrl;
      let check: PersonMediaCheck = { ok: true };
      if (!link) check = { ok: false, final: true, message: PERSON_MEDIA_MESSAGES.missing };
      else if (!recipient.mediaChecked) {
        if (options.linkDeadline !== undefined && linkChecks.size && !linkChecks.has(link) && Date.now() >= options.linkDeadline) {
          linksLeft.push(recipient.recipientRowId);
          continue;
        }
        check = linkChecks.get(link) ?? await checkPersonMediaLink(link, plan.personMediaKind);
        linkChecks.set(link, check);
      }
      if (!check.ok) {
        // Paused or cancelled meanwhile: this person and the rest stay as they are.
        if (await options.shouldStop?.()) return finish({ throttled: false, stopped: true });
        options.assertLease();
        guardSkipped = true;
        // Not a delivery failure, so no failure tag.
        const refused = await db.from('broadcast_recipients')
          .update({ status: 'failed', error_message: check.message, error_code: check.final ? MEDIA_LINK_SKIP_CODE : null, outcome_uncertain_at: null })
          .eq('id', recipient.recipientRowId)
          .in('status', ['pending', 'failed']);
        if (refused.error) throw new Error('Broadcast recipient persistence failed');
        continue;
      }
      if (!recipient.mediaChecked) {
        const stamped = await db.from('broadcast_recipients')
          .update({ header_media_checked_at: new Date().toISOString() }).eq('id', recipient.recipientRowId);
        if (stamped.error) throw new Error('Broadcast recipient persistence failed');
      }
    }
    const guardKey = broadcastGuardKey(plan.broadcastId, recipient.recipientRowId);
    let guardReserved = false;
    let guardTaken = false;
    if (options && guard) {
      const verdict = await checkSendGuard({ accountId: options.accountId, contactId: recipient.contactId ?? null, phone: recipient.phone,
        category: content.templateRow?.category, key: guardKey, source: 'campaign', guard });
      if (verdict.kind === 'hold') {
        // Left as it is, with no send intent; the caller queues one pass for the opening time.
        // shortcut: a pass plans the oldest 1000 pending people, so when all of them are held (another time zone) later
        // ones who could be sent to now wait for that pass too. Nothing is sent twice or at a wrong hour. Plan by zone if
        // a workspace with large mixed-country campaigns needs it.
        hold(recipient.recipientRowId, verdict.until);
        continue;
      }
      if (verdict.kind === 'skip') {
        // Paused or cancelled meanwhile: this person and the rest stay as they are.
        if (await options.shouldStop?.()) return finish({ throttled: false, stopped: true });
        options.assertLease();
        guardSkipped = true;
        // Not a delivery failure, so no failure tag. "Retry failed" tries the person again.
        const skipped = await db.from('broadcast_recipients')
          .update({ status: 'failed', error_message: MARKETING_LIMIT_SKIP_MESSAGE, error_code: null, outcome_uncertain_at: null })
          .eq('id', recipient.recipientRowId)
          .in('status', ['pending', 'failed']);
        if (skipped.error) throw new Error('Broadcast recipient persistence failed');
        continue;
      }
      guardReserved = verdict.reserved;
      guardTaken = verdict.taken === true;
    }
    // One shared rate per sending number across every bulk sender and worker (lib/whatsapp/send-pacing).
    if (options?.pace) await options.pace(sender.phoneNumberId);
    // An answer of someone under way ended the pass meanwhile: nothing new starts.
    const over = async () => {
      if (guardTaken) await releaseSendGuard(options!.accountId, guardKey);
      return finish();
    };
    if (sends.over) return over();
    // Pause, cancel and the send window are read after the pacing wait, right before the send starts.
    // With `control` its gate reads all of that and more, below.
    if (options?.shouldStop && !options.control && index % STOP_CHECK_EVERY === 0 && await options.shouldStop()) {
      // Only a slot taken just now: an older one may belong to an attempt whose outcome is unclear.
      if (guardTaken) await releaseSendGuard(options.accountId, guardKey);
      return finish({ throttled: false, stopped: true });
    }
    if (options?.control) {
      const verdict = await options.control.gate(recipient.recipientRowId, numberId);
      const ended = (content.extras.offerExpirationTimeMs ?? Infinity) <= Date.now();
      if (verdict !== 'go' || ended) {
        if (guardTaken) await releaseSendGuard(options.accountId, guardKey);
        if (verdict === 'stop') return finish({ throttled: false, stopped: true });
        // Backlog 92: their time has not come, or was just over. Left as they are, with no send intent, like quiet hours.
        if (typeof verdict === 'object' && 'hold' in verdict) {
          hold(recipient.recipientRowId, verdict.hold);
          continue;
        }
        if (typeof verdict === 'object') {
          options.assertLease();
          guardSkipped = true;
          await skipSuppressed(db, options.accountId, recipient.recipientRowId, verdict.skip);
          continue;
        }
        return finish({ throttled: false, halted: verdict === 'plan_limit' ? 'plan_limit' : 'offer_ended' });
      }
    }
    const intentKeys = variants.map((variant) => broadcastIntentKey(plan.broadcastId, recipient.recipientRowId, variant, recipient.retryGeneration));
    // Backlog 72: a campaign for people who opted in leaves out who is not any more.
    if (options && plan.onlyOptedIn
      && await withTenant({ accountId: options.accountId, role: 'owner' }, (tx) => optInGone(tx, options.accountId, { recipientId: recipient.recipientRowId, intentKeys }), getWorkerPrisma())) {
      // Paused or cancelled meanwhile: this person and the rest stay as they are.
      if (await options.shouldStop?.()) {
        if (guardTaken) await releaseSendGuard(options.accountId, guardKey);
        return finish({ throttled: false, stopped: true });
      }
      options.assertLease();
      if (guardTaken) await releaseSendGuard(options.accountId, guardKey);
      guardSkipped = true;
      // Like an opt-out. "Retry failed" asks again, so who opts in later can still get it.
      await skipSuppressed(db, options.accountId, recipient.recipientRowId, NOT_OPTED_IN_SKIP_MESSAGE);
      continue;
    }
    // Backlogs 347 and 180: a campaign to people who had not paid, or not completed a form, leaves out who has since, read last, right before their send.
    if (options && plan.recheck) {
      const input = { recipientId: recipient.recipientRowId, recheck: plan.recheck, intentKeys };
      const refusal = await withTenant({ accountId: options.accountId, role: 'owner' }, (tx) => recheckRefusal(tx, options.accountId, input), getWorkerPrisma());
      if (refusal) {
        // Paused or cancelled meanwhile: this person and the rest stay as they are.
        if (await options.shouldStop?.()) {
          if (guardTaken) await releaseSendGuard(options.accountId, guardKey);
          return finish({ throttled: false, stopped: true });
        }
        options.assertLease();
        if (guardTaken) await releaseSendGuard(options.accountId, guardKey);
        guardSkipped = true;
        // Not a delivery failure, so no failure tag.
        const skipped = await db.from('broadcast_recipients')
          .update({ status: 'failed', error_message: refusal.message, error_code: refusal.code, outcome_uncertain_at: null })
          .eq('id', recipient.recipientRowId)
          .in('status', ['pending', 'failed']);
        if (skipped.error) throw new Error('Broadcast recipient persistence failed');
        continue;
      }
    }
    // Backlog 357: the product recommended to this person, worked out now, so it is in stock and not one they bought meanwhile.
    // With the switch off since the campaign was made, nobody has one. Before the cost and the day's places: who is left out takes none.
    let params = recipient.params;
    let sendVariants = variants;
    if (options && usesPickToken(params)) {
      const { campaignPick } = await import('@/lib/commerce/product-picks');
      const { pick, sent: openIntents } = await campaignPick(options.accountId, recipient.contactId, intentKeys);
      if (!pick && !openIntents.size) {
        // Paused or cancelled meanwhile: this person and the rest stay as they are.
        if (await options.shouldStop?.()) {
          if (guardTaken) await releaseSendGuard(options.accountId, guardKey);
          return finish({ throttled: false, stopped: true });
        }
        options.assertLease();
        if (guardTaken) await releaseSendGuard(options.accountId, guardKey);
        guardSkipped = true;
        // Not a delivery failure, so no failure tag. "Retry failed" tries the person again.
        const skipped = await db.from('broadcast_recipients')
          .update({ status: 'failed', error_message: NO_PICK_SKIP_MESSAGE, error_code: null, outcome_uncertain_at: null })
          .eq('id', recipient.recipientRowId)
          .in('status', ['pending', 'failed']);
        if (skipped.error) throw new Error('Broadcast recipient persistence failed');
        continue;
      }
      // An earlier pass sent it, or may have, and nothing fits any more: only that send's own answer is read, nothing can go out.
      if (!pick) sendVariants = variants.filter((_, i) => openIntents.has(intentKeys[i]));
      params = params.map((value) => withPick(value, pick ?? { name: '-', url: '-' }));
    }
    // The cost cap, a few people at a time. After the send guard's decision, so a person it skips never starts a claim;
    // one claimed ahead and then skipped or held stays counted (a cap may pause early, never late).
    if (options?.claimCost && position >= costClaimedTo) {
      const granted = await options.claimCost(plan.planned.slice(position, position + COST_CLAIM_BATCH));
      if (granted === 0) {
        if (guardTaken) await releaseSendGuard(options.accountId, guardKey);
        return finish({ throttled: false, stopped: true });
      }
      costClaimedTo = position + granted;
    }
    // The last of the limits, so nobody who is left out above takes a place. A person tried again takes another one.
    if (options?.control && !(await options.control.take(numberId))) {
      if (guardTaken) await releaseSendGuard(options.accountId, guardKey);
      // Its people wait for the next day, the other numbers go on.
      if (plan.several && numberId) {
        fullNumbers.add(numberId);
        dayFull.push(recipient.recipientRowId);
        continue;
      }
      return finish({ throttled: false, dayFull: [...guardHeld, ...linksLeft, ...plan.planned.slice(position).map((r) => r.recipientRowId)] });
    }
    const { templateName, templateLanguage, templateRow, headerMediaUrl, tracked, carousel, flowButtons } = content;
    let { extras } = content;
    // Backlog 341: this person's own code, made after every reason to leave them out and saved before the provider call.
    if (options && extras.oneTimeCode) {
      options.assertLease();
      // Loaded here: it brings the shop code along, which no other campaign needs.
      const { CHECKOUT_OFF_SKIP_MESSAGE, recipientOneTimeCode } = await import('@/lib/broadcasts/one-time-codes');
      const { oneTimeCode, ...fixed } = extras;
      const code = await recipientOneTimeCode({ accountId: options.accountId, recipientId: recipient.recipientRowId, intentKeys, setting: oneTimeCode });
      if (!code) {
        if (guardTaken) await releaseSendGuard(options.accountId, guardKey);
        guardSkipped = true;
        // Not a delivery failure, so no failure tag. "Retry failed" tries the person again.
        const skipped = await db.from('broadcast_recipients')
          .update({ status: 'failed', error_message: CHECKOUT_OFF_SKIP_MESSAGE, error_code: null, outcome_uncertain_at: null })
          .eq('id', recipient.recipientRowId)
          .in('status', ['pending', 'failed']);
        if (skipped.error) throw new Error('Broadcast recipient persistence failed');
        continue;
      }
      extras = { ...fixed, couponCode: code };
      params = withOneTimeCode(params, code);
    }
    // A place of the day that was taken stays counted: the limit can stop early, never late.
    if (sends.over) return over();
    index++;
    // Their own file or nothing: with one per person the campaign's or template's header is never used.
    const header = plan.personMediaKind ? recipient.headerMediaUrl : headerMediaUrl;
    sends.start(position, who, () => sendTo({ recipient, position, sender, numberId, variants: sendVariants, priceKey, guardKey, guardReserved,
      templateName, templateLanguage, templateRow, tracked, carousel, flowButtons, extras, params, header }));
  }
  // Not finished while links are left: the campaign stays 'sending' for the next pass, and completes once.
  if (linksLeft.length) return finish({ throttled: false, linksLeft, ...(dayFull.length ? { dayFull } : {}) });
  if (dayFull.length) return finish({ throttled: false, dayFull });
  const result = await finish();
  // People held for quiet hours still get their pass, which settles the campaign: it completes once.
  if (!result.throttled && !result.halted && !guardHeldUntil) await (options?.settle ?? (() => finalizeBroadcastStatus(db, plan.broadcastId)))();
  return result;

  /** One person's message: the call to Meta (their phone number written in each possible way) and saving the answer. Returns why the pass must end. */
  async function sendTo({ recipient, position, sender, numberId, variants, priceKey, guardKey, guardReserved,
    templateName, templateLanguage, templateRow, tracked, carousel, flowButtons, extras, params, header }: OneSend): Promise<PassEnd | undefined> {
    let sentMessageId: string | null = null;
    let sendRoute: MetaSendResult['route'];
    // Meta accepted the message but holds it (backlog 70 b): sent, as far as we are concerned.
    let heldAt: string | null = null;
    let lastError: string | null = null;
    let uncertain = false;
    let throttled = false;
    let halted: CampaignHaltReason | null = null;
    let errorCode: number | null = null;
    let price: PriceRefusal | null = null;
    // A slot of the weekly limit was taken and the last attempt proved nothing went out (refused, or never started).
    let notSent = false;
    // A FLOW button gets this recipient's own form session. Its key is the
    // recipient's (not the variant's), so every variant, retry and resumed
    // pass reuses the same sessions; they are made before the send intent.
    let flowTokens: Record<number, string> | undefined;
    let flowTokensReady = !(options && flowButtons);
    const intentKey = (variant: string) => broadcastIntentKey(plan.broadcastId, recipient.recipientRowId, variant, recipient.retryGeneration);

    for (const variant of variants) {
      // Outside the try: a lost lease aborts the pass and leaves recipients pending, not failed.
      options?.assertLease();
      let started = false;
      try {
        // Carousels freeze each card's values after the top body values;
        // cut them apart and sign every card's media like the header's.
        const frozen = carousel ? splitFrozenParams(templateRow!, params) : null;
        // The campaign's fixed card values (new-arrivals image and link per card) join each recipient's body values.
        const merged = frozen ? mergeCampaignCards(frozen.cards, extras.cards) : undefined;
        const cards = frozen && options
          ? (await resolveTemplateMediaParams(options.accountId, templateRow, { cards: merged }))?.cards
          : merged;
        if (!flowTokensReady && options) {
          flowTokens = await templateFlowTokens({ accountId: options.accountId, buttons: templateRow?.buttons,
            contactId: recipient.contactId ?? null, conversationId: null,
            intentKey: `broadcast:${plan.broadcastId}:${recipient.recipientRowId}:form-sessions` });
          flowTokensReady = true;
        }
        const send = async () => campaignSendResult(await sendTemplate({
          phoneNumberId: sender.phoneNumberId,
          accessToken: sender.accessToken,
          to: variant,
          templateName,
          language: templateLanguage,
          template: templateRow ?? undefined,
          params: frozen?.body ?? params,
          ...((options && (header || (tracked >= 0 && recipient.clickToken))) || cards || flowTokens || Object.keys(extras).length
            ? { messageParams: {
                ...extras,
                // Card extras are merged into `cards` above, never sent as such.
                cards: undefined,
                ...(cards ? { cards } : {}),
                ...(flowTokens ? { flowTokens } : {}),
                // A person's own link is public and goes out as it is; it is never one of our private media links.
                ...(options && header && !carousel ? { headerMediaUrl: plan.personMediaKind ? header : await providerMediaUrl(options.accountId, header) } : {}),
                ...(options && tracked >= 0 && recipient.clickToken ? { buttonParams: { [tracked]: recipient.clickToken } } : {}),
              } }
            : {}),
        }, templateRow?.category));
        started = true;
        const result = options
          ? await dispatchOnce(options.accountId, intentKey(variant), send, { retryRejected: options.retryRejected })
          : await send();
        // An intent staff reconciled as sent carries no provider result.
        sentMessageId = result?.messageId ?? null;
        sendRoute = result?.route;
        heldAt = result?.heldAt ?? null;
        lastError = sentMessageId ? null : 'Unknown error';
        uncertain = false;
        notSent = false;
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        uncertain = error instanceof UncertainDispatchError;
        notSent = guardReserved && (!started || definitelyNotSent(error));
        lastError = uncertain ? UNCERTAIN_SEND_MESSAGE : message;
        errorCode = error instanceof MetaApiError ? error.code : null;
        // Meta refused for rate reasons: nothing was sent, so pause and retry the same recipient later.
        if (options && isThrottled(error)) {
          throttled = true;
          break;
        }
        // Spam limit, payment problem or an unavailable template: nothing was sent and the rest would be
        // refused too, so the campaign pauses with this recipient still pending (lib/whatsapp/send-refusals).
        halted = options ? haltReasonFor(error) : null;
        if (halted) break;
        // Backlog 95: Meta's answers about a maximum price are about this person or about everyone. A MetaApiError here is a
        // definite refusal: dispatchOnce turns an unclear one into UncertainDispatchError.
        if (options && error instanceof MetaApiError && campaignPriceRefusalsEnabled()) {
          const noPhone = isBusinessScopedUserId(variant);
          const routeOpen = error.code === MAX_PRICE_ROUTE_CODE && await marketingRouteOpen({ accountId: options.accountId, phoneNumberId: sender.phoneNumberId,
            category: templateRow?.category, templateName, language: templateLanguage, cache: marketingCache(sender.phoneNumberId) });
          let refusedBefore = false;
          if (routeOpen && !noPhone) {
            // "In a row" is the order of the people, not of the answers.
            await sends.earlier(position);
            refusedBefore = priceAnswers.filter((one) => one.key === priceKey && one.position < position).sort((a, b) => b.position - a.position)[0]?.refused
              ?? await withTenant({ accountId: options.accountId, role: 'owner' }, (tx) => priceRefusedBefore(tx, options.accountId,
                { broadcastId: plan.broadcastId, recipientId: recipient.recipientRowId, late: false, ...(sends.places > 1 ? { before: passStart } : {}) }), getWorkerPrisma());
          }
          price = priceRefusal(error.code, { noPhone, routeOpen, refusedBefore });
          if (price?.pause) halted = 'max_price';
          if (routeOpen && !noPhone) {
            priceAnswers.push({ key: priceKey, position, refused: true });
            // The next pass reads "nobody reached since" from the times in the database.
            if (!price?.pause && sends.places > 1)
              await withTenant({ accountId: options.accountId, role: 'owner' }, (tx) => refusedLast(tx, options.accountId, intentKey(variant)), getWorkerPrisma());
          }
          if (price) break;
        }
        // Only a "recipient not allowed" error is worth another variant.
        if (!isRecipientNotAllowedError(message)) break;
      }
    }

    if (options && notSent) await releaseSendGuard(options.accountId, guardKey);

    // Meta's answer must not get lost: "Cancel remaining" locks the campaign and then its people, this the person and then, for the
    // counts, the campaign. When PostgreSQL ends this one for it, it is saved again.
    const save = (work: () => PromiseLike<{ error: unknown } | void>) => repeatOnDeadlock(async () => {
      const result = await work();
      if (result?.error) throw result.error;
    }).catch(() => { throw new Error('Broadcast recipient persistence failed'); });

    // The recipient stays pending; the dispatcher schedules the next pass with backoff.
    if (throttled) {
      // One best-effort log row per throttled recipient pass (the campaign page's automatic-retry line).
      if (options && errorCode !== null) await recordSendRetry({ accountId: options.accountId, source: 'campaign',
        broadcastId: plan.broadcastId, recipientId: recipient.recipientRowId, attempt: 'next', outcome: 'retrying',
        reasonCode: retryReasonCode(errorCode) });
      return { throttled: true };
    }
    // Likewise pending: the caller pauses the campaign and Resume sends to it.
    if (halted) return { throttled: false, halted, ...(plan.several ? { haltedNumber: numberId } : {}),
      ...(recipient.versionId ? { haltedTemplate: { name: templateName, language: templateLanguage } } : {}) };

    // The intent replayed the message already on the row (Meta accepted it and a
    // status webhook later failed it): nothing new was sent, so the row keeps
    // Meta's failure instead of being overwritten as sent.
    if (sentMessageId && recipient.previousMessageId && sentMessageId === recipient.previousMessageId) return;

    if (sentMessageId) {
      sent++;
      if (options && sendRoute && !routeMarked) {
        routeMarked = true;
        await markBroadcastRoute(options.accountId, plan.broadcastId);
      }
      // Before the recipient row for the same reason as the thread message below.
      if (options && flowTokens) await linkFormSends(options.accountId, flowTokens, sentMessageId);
      // The send is known to have gone out: show it in the contact's Inbox thread. Before the
      // recipient row, so a crash in between replays the intent and records it on the next pass.
      // Best-effort: a failure here never fails the recipient or causes a re-send.
      if (options && numberId && recipient.contactId) {
        try {
          await recordBroadcastThreadMessage({
            accountId: options.accountId,
            broadcastId: plan.broadcastId,
            broadcastName: plan.broadcastName ?? null,
            contactId: recipient.contactId,
            whatsappConfigId: numberId,
            messageId: sentMessageId,
            templateName,
            contentText: templateContentText(templateRow,
              (carousel ? splitFrozenParams(templateRow!, params).body : undefined) ?? params),
            mediaUrl: carousel ? null : (header || null),
            sendRoute,
          });
        } catch {
          unrecorded++;
        }
      }
      priceAnswers.push({ key: priceKey, position, refused: false });
      const sentAt = new Date().toISOString();
      if (options && sendFallbackEnabled()) {
        await save(() => recordSentRecipient(options.accountId, recipient.recipientRowId, sentMessageId, heldAt));
        return;
      }
      await save(() => db
        .from('broadcast_recipients')
        .update({
          status: 'sent',
          sent_at: sentAt,
          whatsapp_message_id: sentMessageId,
          error_message: null,
          error_code: null,
          outcome_uncertain_at: null,
          ...(heldAt ? { held_at: heldAt } : {}),
        })
        .eq('id', recipient.recipientRowId));
    } else {
      // Never downgrade a row another pass already marked sent: a pass that lost the send
      // intent to it sees the intent mid-flight (uncertain) and would otherwise overwrite it.
      // 131049 and 131026 are final for this recipient: a clear reason, and "Retry failed" skips them.
      // The answers about a maximum price have codes of their own (backlog 95).
      if (price) errorCode = price.code;
      const errorMessage = price?.message ?? (uncertain ? null : finalRecipientMessage(errorCode)) ?? (lastError || 'Unknown error');
      // With the campaign failure tag (v1.3-p) or the backup SMS (v2.3-d) on, the failure commits together with them.
      if (options && !uncertain && (campaignFailureTagEnabled() || sendFallbackEnabled())) {
        await save(() => recordFailedRecipient({ accountId: options.accountId, recipientId: recipient.recipientRowId, errorMessage, errorCode }));
        return;
      }
      await save(() => db
        .from('broadcast_recipients')
        .update({
          status: 'failed',
          error_message: errorMessage,
          error_code: uncertain ? null : errorCode,
          // Uncertain rows leave "Retry failed" until staff reconcile them on the campaign page.
          outcome_uncertain_at: uncertain ? new Date().toISOString() : null,
        })
        .eq('id', recipient.recipientRowId)
        .neq('status', 'sent'));
    }
  }
}

/** Someone who opted out or was blocked after the pass was planned: failed with the reason, as planBroadcastResume does. */
async function skipSuppressed(db: DataClient, accountId: string, recipientRowId: string, reason: string): Promise<void> {
  if (campaignFailureTagEnabled()) return recordSkippedRecipients(accountId, [recipientRowId], reason);
  const { error } = await db.from('broadcast_recipients').update({ status: 'failed', error_message: reason })
    .eq('id', recipientRowId).in('status', ['pending', 'failed']);
  if (error) throw new Error('Broadcast recipient persistence failed');
}

/**
 * Meta's documented throughput limits (application, account, cloud API
 * and per-recipient pair rate). Only these are retried automatically;
 * any other rejection is final and an uncertain outcome is never resent.
 */
export const THROTTLE_CODES: ReadonlySet<number> = TRANSIENT_REFUSAL_CODES;
export const MAX_THROTTLE_RETRIES = 6;

export function isThrottled(error: unknown): boolean {
  return error instanceof MetaApiError && error.code !== null && THROTTLE_CODES.has(error.code);
}

/** Backoff before throttled pass `n` (1-based): 1, 2, 4, 8, 16, then 30 minutes. */
export function throttleDelayMs(n: number): number {
  return Math.min(30 * 60_000, 60_000 * 2 ** Math.max(0, n - 1));
}

/**
 * Flip a broadcast out of `sending` once no recipient is left pending.
 *
 * Derived from the recipient rows rather than from a counter local to
 * one delivery pass: a resume (issue #472) delivers only the leftovers,
 * so "nothing sent *this* pass" must not mark a campaign failed when
 * 800 of its 1 000 recipients went out earlier. `failed` means every
 * single recipient failed; anything else that reached Meta is `sent`,
 * with the per-recipient failures visible in `failed_count`.
 *
 * Per-status counts stay trigger-owned (migrations 003/005) — only the
 * terminal `status` is written here.
 *
 * `onlySending`: for a pass that did not run; a paused, scheduled or finished campaign stays as it is.
 */
export async function finalizeBroadcastStatus(
  db: DataClient,
  broadcastId: string,
  onlySending = false
): Promise<void> {
  if (onlySending) {
    const { data, error } = await db.from('broadcasts').select('status').eq('id', broadcastId).maybeSingle();
    if (error) throw new Error('Broadcast status read failed');
    if (data?.status !== 'sending') return;
  }
  const countWhere = async (status: string): Promise<number> => {
    const { count, error } = await db
      .from('broadcast_recipients')
      .select('id', { count: 'exact', head: true })
      .eq('broadcast_id', broadcastId)
      .eq('status', status);
    if (error) throw new Error('Broadcast counter read failed');
    return count ?? 0;
  };

  // People held back by an A/B test (v1.4-m). Read before 'pending': a release between the two reads
  // then shows up as pending people, never as a finished campaign.
  const held = await countWhere('held');
  // Still work outstanding (a capped resume pass) — leave it 'sending'
  // so the UI keeps offering Resume.
  if ((await countWhere('pending')) > 0) return;
  if (held > 0) {
    // Not finished: the wait for the better version starts, and the campaign stays 'sending'.
    const { data, error } = await db.from('broadcasts').select('account_id').eq('id', broadcastId).maybeSingle();
    if (error || !data) throw new Error('Broadcast workspace read failed');
    // Loaded here: ab-winner reaches this file again through the campaign gates.
    await (await import('@/lib/broadcasts/ab-winner')).beginAbWait(data.account_id as string, broadcastId);
    return;
  }

  const failed = await countWhere('failed');
  const { count: total, error: totalError } = await db
    .from('broadcast_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', broadcastId);

  if (totalError) throw new Error('Broadcast total read failed');
  const status = failed > 0 && failed === (total ?? 0) ? 'failed' : 'sent';
  // Only a real transition returns a row, so the completion event fires
  // once per finished pass; a failed enqueue fails the job, which retries.
  const settled = db
    .from('broadcasts')
    .update({ status, updated_at: new Date().toISOString() })
    .eq('id', broadcastId)
    .neq('status', status)
    // "Cancel remaining" is final: a later settle never turns it into sent or failed.
    .neq('status', 'cancelled');
  const final = await (onlySending ? settled.eq('status', 'sending') : settled)
    .select('id,account_id,name,status,kind,channel,total_recipients,sent_count,delivered_count,read_count,replied_count,failed_count');
  if (final.error) throw new Error('Broadcast completion persistence failed');
  const row = (final.data as Record<string, unknown>[] | null)?.[0];
  // An API campaign settles after every batch and never "completes", so it fires no completion event.
  // The creator's in-app/email alert never throws, so it cannot fail the job after the commit above.
  if (row && row.kind !== 'api') await notifyCampaignFinished(row as unknown as FinishedCampaign);
  // broadcast.completed is an event of WhatsApp campaigns: a receiver could not tell an SMS campaign in it (v2.3-b).
  if (row && row.kind !== 'api' && row.channel !== 'sms')
    await dispatchWebhookEvent(db, row.account_id as string, 'broadcast.completed', {
      broadcast_id: row.id,
      name: row.name,
      status: row.status,
      total_recipients: row.total_recipients,
      sent: row.sent_count,
      delivered: row.delivered_count,
      read: row.read_count,
      replied: row.replied_count,
      failed: row.failed_count,
    });
}
