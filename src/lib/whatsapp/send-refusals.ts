/**
 * Meta refusals that change how a campaign goes on, beyond the throttling codes broadcast-core retries.
 *
 * Halt the campaign (recipients not yet sent stay pending; Resume continues them, and the refused
 * recipient's intent is 'failed', so Meta's definitive refusal is retried, never an uncertain send):
 *   131048  spam rate limit on the number: every campaign sending from that number pauses.
 *   131042  payment problem on the WhatsApp Business Account: every campaign sending from a number of
 *           that WABA pauses, and the numbers show the problem in Settings for a day (PAYMENT_ISSUE).
 *   132015, 132016 and a template stored as PAUSED, DISABLED or REJECTED: the campaign pauses.
 *   131061  the template has a maximum price and cannot go out on the normal route (backlog 95, only with its switch on):
 *           this campaign pauses as 'max_price'. When it means one person instead: lib/broadcasts/price-refusals.
 *
 *   135000  only as a later status of a message Meta held ('held_dropped', backlog 70 b): Meta dropped the held messages of the
 *           business and stops its templates for a review. Every campaign sending from a number of that WABA pauses, in this
 *           workspace. Without the hold it is a general error of one person.
 *
 * Not Meta: 'products_unavailable' pauses one campaign whose product is hidden or missing, or that has none for its template,
 * before a batch (jobs/handlers).
 *
 * Final for the recipient (failed with a clear reason, left out of "Retry failed", campaign goes on):
 *   131049  Meta chose not to deliver: its marketing message limit for this person.
 *   131026  the number cannot receive WhatsApp messages (not on WhatsApp, or an old app).
 *
 * The same codes reach us synchronously (deliverBroadcast) or later in a failed status webhook
 * (ingest.applyProviderStatus); both paths call haltCampaigns inside a tenant transaction.
 * Stored alert text is fixed English plus member-chosen names; nothing about recipients or messages.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { versionStillNeeded } from '@/lib/broadcasts/ab-variants';
import { waitsOnSql } from '@/lib/broadcasts/several-numbers';
import { createNotification } from '@/lib/inbox/notify';
import { workspaceAdmins } from '@/lib/notifications/emit';
import { MetaApiError } from './meta-api';
import { haltReasonForCode, PAYMENT_ISSUE_EVENT, type CampaignHaltReason } from './send-refusal-codes';

export * from './send-refusal-codes';

/** A send error that halts the campaign, or null. */
export function haltReasonFor(error: unknown): CampaignHaltReason | null {
  return error instanceof MetaApiError ? haltReasonForCode(error.code) : null;
}

function describeHalt(reason: CampaignHaltReason, names: string[], numberLabel: string, productsMissing = false): { title: string; body: string } {
  const campaigns = names.length === 1 ? `"${names[0]}"` : `${names.length} campaigns`;
  const pending = 'The people not sent to yet stay pending; Resume sends to them.';
  if (reason === 'spam_limit')
    return {
      title: 'Campaign paused: Meta spam rate limit',
      body: `Meta stopped messages from ${numberLabel} because too many recent messages were not engaged with (code 131048). ` +
        `${campaigns} paused. ${pending} Wait for the number's quality to recover, or send to fewer people per day.`,
    };
  if (reason === 'payment_issue')
    return {
      title: 'Campaigns paused: WhatsApp payment problem',
      body: 'Meta refused messages because of a payment problem on your WhatsApp Business Account (code 131042). ' +
        'Meta bills you directly: fix the payment method in WhatsApp Manager, Payment settings. ' +
        (names.length ? `${campaigns} paused. ${pending}` : 'Campaigns from this account pause until it is fixed.'),
    };
  if (reason === 'held_dropped')
    return {
      title: names.length ? 'Campaigns paused: Meta dropped held messages' : 'Meta dropped held messages',
      body: 'Meta held campaign messages to check the reactions and then dropped them (code 135000). They are not sent again. ' +
        (names.length ? `${campaigns} paused. ${pending} ` : '') +
        'Meta can stop templates of your business while it reviews the account: look in WhatsApp Manager before you send more.',
    };
  if (reason === 'products_unavailable' && productsMissing)
    return {
      title: 'Campaign paused: no products chosen',
      body: `${campaigns} has no products that fit its template. The people not sent to yet stay pending. ` +
        'Resume cannot send it: duplicate the campaign and choose the products, or use another template.',
    };
  if (reason === 'products_unavailable')
    return {
      title: 'Campaign paused: product not available',
      body: `A product of ${campaigns} is hidden or no longer in the catalogue of its number. ${pending} ` +
        'Show the product again and press Resume, or duplicate the campaign with other products.',
    };
  if (reason === 'max_price')
    return {
      title: 'Campaign paused: maximum price at Meta',
      body: `The template of ${campaigns} has a maximum price set at Meta, and Meta refuses it on the normal route (code 131061). ${pending} ` +
        'Before that, remove the maximum price in WhatsApp Manager, or turn on Optimised marketing delivery for this number in Settings, WhatsApp, if you see it there. ' +
        'You can also duplicate the campaign with another template.',
    };
  if (reason === 'offer_ended')
    return {
      title: 'Campaign paused: offer ended',
      body: `The limited offer of ${campaigns} ended before everyone got the message. The people not sent to yet stay pending. ` +
        'Duplicate the campaign with a new offer end for them, or cancel the rest.',
    };
  if (reason === 'plan_limit')
    return {
      title: 'Campaign paused: monthly plan limit',
      body: `A new month has started, and the plan has no room this month for the people still waiting in ${campaigns}. ${pending} ` +
        'Upgrade the plan first, or cancel the rest.',
    };
  if (reason === 'not_sending')
    return {
      title: 'Campaign paused: nothing sent for a day',
      body: `Every try to send ${campaigns} failed for about a day. ${pending} ` +
        'Before that, check that its number is connected, that your plan includes campaigns, and that WhatsApp does not limit the number.',
    };
  return {
    title: 'Campaign paused: template unavailable',
    body: `The template of ${campaigns} is paused, disabled or rejected by Meta. ${pending} ` +
      'Wait for Meta to reactivate it, or duplicate the campaign with an approved template.',
  };
}

export interface HaltTarget {
  /** The campaign that was refused (always paused when still sending). */
  broadcastId?: string;
  /** The number the refused person was sent to from; null or absent = the campaign's (backlog 74). */
  whatsappConfigId?: string | null;
  /** The answer came later as a status: a campaign with several numbers pauses only if somebody still waits on that number. */
  late?: boolean;
  /** held_dropped: when Meta reported it. Hundreds of reports follow each other; one from before Resume never pauses a campaign again. */
  reportedAt?: Date;
  reason: CampaignHaltReason;
  /** template_unavailable: every sending campaign using this template pauses. */
  templateName?: string;
  templateLanguage?: string | null;
  /** products_unavailable: no fitting products were ever chosen, so showing one again does not help. */
  productsMissing?: boolean;
}

/**
 * Pause the campaigns a refusal affects (only those still 'sending'), audit each, mark the WABA's
 * numbers for a payment problem, and alert owners and admins once per pause. Runs in the caller's
 * tenant transaction. Returns the ids of the campaigns it paused.
 */
export async function haltCampaigns(tx: TenantTransaction, accountId: string, target: HaltTarget): Promise<string[]> {
  const { reason } = target;
  const broadcastId = target.broadcastId ?? null;
  // The sending number of the refused campaign (spam limit and payment problem are per number / per WABA).
  const [origin] = broadcastId
    ? await tx.$queryRaw<{ whatsapp_config_id: string | null; waba_id: string | null; display_name: string | null }[]>`
        SELECT w.id::text AS whatsapp_config_id, w.waba_id, w.display_name FROM broadcasts b
        LEFT JOIN whatsapp_config w ON w.account_id=b.account_id AND w.id=COALESCE(${target.whatsappConfigId ?? null}::uuid, b.whatsapp_config_id)
        WHERE b.account_id=${accountId}::uuid AND b.id=${broadcastId}::uuid`
    : [];
  let numberIds: string[] = [];
  if (reason === 'spam_limit' && origin?.whatsapp_config_id) numberIds = [origin.whatsapp_config_id];
  const wholeAccount = reason === 'payment_issue' || reason === 'held_dropped';
  if (wholeAccount && origin?.waba_id) {
    numberIds = (await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM whatsapp_config WHERE account_id=${accountId}::uuid AND waba_id=${origin.waba_id}`).map((row) => row.id);
  } else if (wholeAccount && origin?.whatsapp_config_id) numberIds = [origin.whatsapp_config_id];
  const template = reason === 'template_unavailable' && target.templateName ? target.templateName : null;

  const paused = await tx.$queryRaw<{ id: string; name: string | null; paused_at: Date }[]>`
    UPDATE broadcasts SET status='paused', paused_at=now(), pause_reason=${reason}, updated_at=now()
    WHERE account_id=${accountId}::uuid AND status='sending' AND (
      (id=${broadcastId}::uuid AND (number_mode IS NULL OR NOT ${target.late === true && numberIds.length > 0}))
      OR ${waitsOnSql(numberIds)}
      OR (${template}::text IS NOT NULL AND channel='whatsapp' AND template_name=${template}
        AND template_language IS NOT DISTINCT FROM ${target.templateLanguage ?? null}::text)
      -- An A/B campaign that (still) sends the template as one of its versions.
      OR (${template}::text IS NOT NULL AND EXISTS (SELECT 1 FROM broadcast_variants v
        WHERE v.account_id=broadcasts.account_id AND v.broadcast_id=broadcasts.id AND v.template_name=${template}
          AND v.template_language IS NOT DISTINCT FROM ${target.templateLanguage ?? null}::text AND ${versionStillNeeded})))
      AND (${target.reportedAt ?? null}::timestamptz IS NULL OR NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.account_id=${accountId}::uuid
        AND a.action='campaigns.resumed' AND a.resource_id=broadcasts.id::text AND a.created_at > ${target.reportedAt ?? null}::timestamptz))
    RETURNING id::text AS id, name, paused_at`;
  for (const row of paused)
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${accountId}::uuid,NULL,'campaigns.paused_by_meta',${row.id},${JSON.stringify({ broadcast_id: row.id, reason })}::jsonb)`;

  // Settings shows the payment problem on each number of the WABA for a day; a refusal after that marks
  // it again (and alerts again). Never written over an issue Meta itself reported that is still live.
  let flagged = 0;
  if (reason === 'payment_issue' && numberIds.length)
    flagged = await tx.$executeRaw`UPDATE whatsapp_config SET meta_account_event=${PAYMENT_ISSUE_EVENT}, meta_account_detail=NULL,
        meta_account_event_at=now(), meta_account_until=now() + interval '24 hours'
      WHERE account_id=${accountId}::uuid
        AND id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(numberIds)}::jsonb))
        AND (meta_account_event IS NULL OR (meta_account_until IS NOT NULL AND meta_account_until <= now()))`;

  // Often every message was accepted before Meta drops the held ones, so nothing is left to pause: the admins still hear it, once.
  const onlyTell = reason === 'held_dropped' && !paused.length && numberIds.length > 0 && !(await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM audit_logs a JOIN broadcasts b ON b.account_id=a.account_id AND b.id::text=a.resource_id
    WHERE a.account_id=${accountId}::uuid AND a.action='campaigns.paused_by_meta' AND a.metadata->>'reason'='held_dropped'
      AND a.created_at > now() - interval '1 day' AND b.whatsapp_config_id = ANY(${numberIds}::uuid[]) LIMIT 1`).length;
  if (!paused.length && !flagged && !onlyTell) return [];
  const { title, body } = describeHalt(reason, paused.map((row) => row.name?.trim().slice(0, 120) || 'Your campaign'),
    origin?.display_name?.trim() || 'your WhatsApp number', target.productsMissing);
  const first = paused[0];
  const aboutTemplate = reason === 'template_unavailable' || reason === 'products_unavailable' || reason === 'max_price' || reason === 'offer_ended';
  await createNotification(tx, {
    accountId,
    userIds: await workspaceAdmins(tx, accountId),
    event: reason === 'plan_limit' ? 'usage_limit' : aboutTemplate ? 'template_rejected' : 'number_quality',
    title,
    body,
    link: reason === 'payment_issue' ? '/settings?tab=whatsapp' : first || onlyTell ? `/broadcasts/${first?.id ?? broadcastId}` : '/broadcasts',
    // One alert per real transition: a pause happens once per campaign until it is resumed.
    dedupeKey: first ? `campaign-halt:${reason}:${first.id}:${first.paused_at.getTime()}`
      : onlyTell ? `campaign-halt:${reason}:${[...numberIds].sort()[0]}:${new Date().toISOString().slice(0, 10)}` : `campaign-halt:${reason}:${numberIds.join(',').slice(0, 120)}:${Math.floor(Date.now() / 3_600_000)}`,
    whatsappConfigId: aboutTemplate || reason === 'plan_limit' ? null : origin?.whatsapp_config_id ?? null,
  });
  return paused.map((row) => row.id);
}
