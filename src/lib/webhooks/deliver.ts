import { enqueueJob } from '@/lib/jobs/queue';
import { planIncludes } from '@/lib/billing/feature-gate';
// ============================================================
// Outbound webhook delivery.
//
// `dispatchWebhookEvent` finds the account's active endpoints subscribed to
// an event and queues one signed `webhook.delivery` job per endpoint; the
// worker POSTs it (`deliverQueuedWebhook`) and throws on failure so the job
// queue retries with exponential backoff (WEBHOOK_DELIVERY_MAX_ATTEMPTS
// attempts over about 15 hours). Delivery is at-least-once:
// receivers dedupe on the payload `id`.
//
// Every attempt is logged in webhook_deliveries (bounded: newest 100 per
// endpoint, 30 days; never the payload) through record_webhook_attempt(),
// which also keeps the failure streak. An endpoint is switched off only after
// sustained failure: at least MIN_FAILURES_BEFORE_DISABLE failed attempts in a
// row over at least DISABLE_AFTER_FAILING_MINUTES. Then disabled_at and
// disabled_reason say why in Settings, and the owners and admins get an
// in-app notification (type webhook_disabled).
//
// One answer switches an endpoint off at once: HTTP 410 (Gone), how a
// receiver such as an automation tool says "unsubscribed" (disabled_reason
// receiver_gone). That delivery is not retried. A 410 from a URL that was changed
// meanwhile is an ordinary failure.
//
// While API_LOGS_ENABLED is on, the body of a delivery whose last attempt failed
// is kept encrypted (7 days, newest 200 per endpoint) so an admin can send it
// again: a Resend job names that row (`failedPayloadId`) instead of carrying the
// body, and goes through the same checks, signature and log (failed-payloads.ts).
// A delivery still being retried when a day of failures switches its endpoint off has no
// further attempt, so its body is kept then.
// ============================================================

import { randomUUID } from 'node:crypto';

import type { DataClient } from '@/lib/data/types';

import { decrypt } from '@/lib/whatsapp/encryption';
import { buildSignatureHeader } from '@/lib/webhooks/sign';
import { isDeliverableUrl } from '@/lib/webhooks/ssrf';
import { safeFetch } from '@/lib/webhooks/safe-fetch';
import { endpointChannels, WEBHOOK_EVENT_SCOPE, type WebhookChannel, type WebhookEvent } from '@/lib/webhooks/events';
import type { WebhookSource } from '@/lib/webhooks/source';
import { withTenant } from '@/lib/db/tenant';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { getT } from '@/lib/i18n/translate';
import { apiLogsEnabled } from '@/lib/api/logs-config';
import { deleteFailedPayload, loadFailedPayload, releaseResendClaim, storeFailedPayload } from '@/lib/webhooks/failed-payloads';
import { createNotification, MAX_NOTIFICATION_RECIPIENTS } from '@/lib/inbox/notify';

/** Per-attempt HTTP timeout. */
export const DELIVERY_TIMEOUT_MS = 5000;

/**
 * Attempts per event. The queue backs off 10 s, 1 min, ... up to 4 h (jobs/retry.ts), so 10 attempts span
 * about 15 hours: a receiver restart or a short outage no longer loses the event.
 */
export const WEBHOOK_DELIVERY_MAX_ATTEMPTS = 10;

/** An endpoint is switched off only after this many failed attempts in a row ... */
export const MIN_FAILURES_BEFORE_DISABLE = 15;
/** ... spanning at least this long with no successful delivery (24 hours). */
export const DISABLE_AFTER_FAILING_MINUTES = 24 * 60;

/** Where the disable notice sends admins. */
const SETTINGS_LINK = '/settings?tab=api';

interface EndpointRow {
  id: string;
  url: string;
  secret: string;
}

export interface DispatchWebhookOptions {
  /**
   * The channel of a conversation event, when the caller already read it from
   * the conversation row. Without it, delivery reads the channel of
   * `data.conversation_id` (no id: WhatsApp, the pre-Instagram default).
   */
  channel?: WebhookChannel;
  /**
   * v3.2-d (webhookSourceOptions): reads where the event came from, added to `data` as its last key. Called only when an
   * endpoint will receive the event, before anything is queued; its error is the caller's.
   */
  source?: () => Promise<WebhookSource>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The channel an event belongs to, or null for a workspace event every subscriber receives. */
async function eventChannel(db: DataClient, accountId: string, event: WebhookEvent, data: unknown,
  given: WebhookChannel | undefined): Promise<WebhookChannel | null> {
  const scope = WEBHOOK_EVENT_SCOPE[event];
  if (scope === 'workspace') return null;
  if (scope === 'whatsapp') return 'whatsapp';
  if (scope === 'instagram') return 'instagram';
  if (given) return given;
  const conversationId = (data as { conversation_id?: unknown } | null)?.conversation_id;
  if (typeof conversationId !== 'string' || !UUID.test(conversationId)) return 'whatsapp';
  const { data: row, error } = await db.from('conversations').select('channel')
    .eq('account_id', accountId).eq('id', conversationId).maybeSingle();
  // Fail closed: never guess a channel and send an Instagram or website chat event to a WhatsApp-only endpoint.
  if (error) throw new Error('Webhook channel lookup failed');
  const stored = (row as { channel?: string | null } | null)?.channel;
  return stored === 'instagram' ? 'instagram' : stored === 'webchat' ? 'webchat' : 'whatsapp';
}

/** The body of every delivery, also used by GET /api/v1/webhooks/samples/{event}. `channel` only on a channel event. */
export function buildWebhookEnvelope(input: {
  id: string; event: WebhookEvent; occurredAt: string; accountId: string; channel: WebhookChannel | null; data: unknown;
}) {
  return {
    id: input.id,
    event: input.event,
    occurred_at: input.occurredAt,
    account_id: input.accountId,
    ...(input.channel ? { channel: input.channel } : {}),
    data: input.data,
  };
}

/**
 * Queue `event` (+ `data`) for every active endpoint of `accountId`
 * subscribed to it and, for a channel event, opted into that channel
 * (webhook_endpoints.channels; existing endpoints are WhatsApp-only). A
 * channel event's envelope carries `channel`. Throws when the queue cannot
 * persist the job or a conversation's channel cannot be read.
 */
export async function dispatchWebhookEvent(
  db: DataClient,
  accountId: string,
  event: WebhookEvent,
  data: unknown,
  options: DispatchWebhookOptions = {}
): Promise<void> {
  const { data: subscribed, error } = await db
    .from('webhook_endpoints')
    .select('id, url, secret, channels')
    .eq('account_id', accountId)
    .eq('is_active', true)
    .contains('events', [event]);

  if (error || !subscribed || subscribed.length === 0) return;
  // A plan without API access queues no deliveries (the endpoints are kept).
  if (!(await planIncludes(accountId, 'api_access'))) return;

  const channel = await eventChannel(db, accountId, event, data, options.channel);
  const rows = (subscribed as (EndpointRow & { channels?: unknown })[])
    .filter((row) => channel === null || endpointChannels(row.channels).includes(channel));
  if (rows.length === 0) return;
  const body = options.source ? { ...(data as object), source: await options.source() } : data;

  // Sign the exact bytes we send so a receiver can recompute the
  // HMAC over the raw request body. `id` is a per-delivery uuid the
  // receiver can dedupe on (deliveries are at-least-once and may
  // repeat / arrive out of order).
  const payload = JSON.stringify(buildWebhookEnvelope({
    id: randomUUID(), event, occurredAt: new Date().toISOString(), accountId, channel, data: body,
  }));
  for (const row of rows) {
    await enqueueJob('webhook.delivery', { endpointId: row.id, event, payload }, {
      tenantId: accountId,
      dedupeKey: `outbound-webhook:${JSON.parse(payload).id}:${row.id}`,
      maxAttempts: WEBHOOK_DELIVERY_MAX_ATTEMPTS,
    });
  }
}

/** What one attempt produced, for the delivery log (codes only, never the reply body). */
interface Attempt {
  delivered: boolean;
  httpStatus: number | null;
  error: string | null;
}

async function attemptOne(
  row: EndpointRow,
  event: WebhookEvent,
  payload: string,
  tsSeconds: number
): Promise<Attempt> {
  // SSRF guard: refuse to POST to a host that resolves to a private /
  // loopback / link-local address. Counts as a failure so a misconfigured
  // internal URL surfaces in the log and eventually disables the endpoint.
  if (!(await isDeliverableUrl(row.url)))
    return { delivered: false, httpStatus: null, error: 'blocked_target' };

  let secret: string;
  try {
    secret = decrypt(row.secret);
  } catch {
    // A row whose secret can't be decrypted can never produce a valid signature.
    return { delivered: false, httpStatus: null, error: 'secret_unreadable' };
  }

  // safeFetch dials only the address it checked (closing the DNS-rebinding
  // gap between the check above and the connect), never follows redirects
  // (a 3xx is a misconfiguration and counts as a failure) and holds the
  // job lease. Success is judged on the status alone: the reply body is
  // never read, so a large or slow body cannot fail an accepted delivery.
  try {
    const res = await safeFetch(row.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Wacrm-Event': event,
        'X-Wacrm-Webhook-Id': row.id,
        'X-Wacrm-Signature': buildSignatureHeader(payload, secret, tsSeconds),
      },
      body: payload,
    }, { timeoutMs: DELIVERY_TIMEOUT_MS, discardBody: true });
    if (!res.ok) return { delivered: false, httpStatus: null, error: errorCode(res.error) };
    if (res.status < 200 || res.status >= 300)
      return { delivered: false, httpStatus: validStatus(res.status), error: 'http_status' };
    return { delivered: true, httpStatus: validStatus(res.status), error: null };
  } catch {
    return { delivered: false, httpStatus: null, error: 'request_failed' };
  }
}

function validStatus(status: number): number | null {
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}
/** A short [a-z0-9_] code (the log's check constraint), never free text. */
export function errorCode(error: unknown): string {
  const code = String(error ?? '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  return code || 'unreachable';
}

/**
 * Logs the attempt and keeps the failure streak in one atomic call (two deliveries to one
 * endpoint can run concurrently). Returns true when this attempt switched the endpoint off.
 */
async function recordAttempt(
  db: DataClient,
  row: EndpointRow,
  event: WebhookEvent,
  deliveryId: string | null,
  attempt: number,
  result: Attempt
): Promise<boolean> {
  const { data, error } = await db.rpc('record_webhook_attempt', {
    p_endpoint_id: row.id,
    p_event: event,
    p_delivery_id: deliveryId,
    p_attempt: attempt,
    p_delivered: result.delivered,
    p_http_status: result.httpStatus ?? 0, // 0 = no HTTP reply; stored as NULL
    p_error: result.error,
    p_min_failures: MIN_FAILURES_BEFORE_DISABLE,
    p_disable_after_minutes: DISABLE_AFTER_FAILING_MINUTES,
  });
  if (error) {
    // Ids only: the endpoint URL and payload stay out of logs.
    console.error('[webhooks] record_webhook_attempt failed for', row.id);
    return false;
  }
  return data === true;
}

/**
 * A 410 switches the endpoint off, but only while it still has the URL that answered: an admin may have
 * changed it during the request. `alreadyOff`: this attempt also ended a day of failures. Returns whether
 * it switched it off; never throws (a database error leaves the job to retry).
 */
async function switchOffGone(accountId: string, row: EndpointRow, alreadyOff: boolean): Promise<boolean> {
  try {
    return (await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`
      UPDATE webhook_endpoints SET is_active=false, disabled_at=now(), disabled_reason='receiver_gone'
      WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid AND url=${row.url} AND (is_active OR ${alreadyOff}::boolean)`,
    getWorkerPrisma())) > 0;
  } catch {
    console.error('[webhooks] switching off after a 410 failed for', row.id);
    return false;
  }
}

/** In-app notice to the workspace's owners and admins that an endpoint was switched off. */
async function notifyDisabled(accountId: string, endpoint: EndpointRow, gone: boolean): Promise<void> {
  const t = getT('Settings.webhooks.notifications');
  let host = 'webhook';
  try {
    host = new URL(endpoint.url).host;
  } catch {
    // keep the generic name
  }
  const hours = Math.round(DISABLE_AFTER_FAILING_MINUTES / 60);
  const title = t('disabledTitle', { host }).slice(0, 200);
  const body = (gone ? t('goneBody', { host }) : t('disabledBody', { host, hours })).slice(0, 1000);
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [stamp] = await tx.$queryRaw<{ epoch: string }[]>`
      SELECT floor(extract(epoch FROM disabled_at))::bigint::text AS epoch FROM webhook_endpoints
      WHERE account_id=${accountId}::uuid AND id=${endpoint.id}::uuid`;
    const admins = await tx.$queryRaw<{ user_id: string }[]>`
      SELECT user_id::text AS user_id FROM account_memberships
      WHERE account_id=${accountId}::uuid AND role IN ('owner','admin') ORDER BY user_id LIMIT ${MAX_NOTIFICATION_RECIPIENTS}`;
    // Through createNotification, so each member's webhook_disabled preference decides in-app
    // and email digest, and the dedupe key (bound to the disable time) sends one notice per disable.
    await createNotification(tx, {
      accountId,
      userIds: admins.map((row) => row.user_id),
      event: 'webhook_disabled',
      title,
      body,
      link: SETTINGS_LINK,
      dedupeKey: `webhook-disabled:${endpoint.id}:${stamp?.epoch ?? '0'}`,
    });
  }, getWorkerPrisma());
}

function deliveryIdOf(payload: string): string | null {
  try {
    const id = (JSON.parse(payload) as { id?: unknown }).id;
    return typeof id === 'string' ? id.slice(0, 64) : null;
  } catch {
    return null;
  }
}

/** Bookkeeping of a stored payload: a failure is logged (ids only) and never changes the delivery's outcome. */
async function keepOutcome(endpointId: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch {
    console.error('[webhooks] stored payload update failed for', endpointId);
  }
}

/**
 * One attempt of a queued delivery; `attempt` is the job's attempt number (1-based) and `lastAttempt` says
 * the queue will not retry it. A Resend job carries `failedPayloadId` instead of `payload`.
 */
export async function deliverQueuedWebhook(db: DataClient, accountId: string, job: Record<string, unknown>, attempt = 1, lastAttempt = false): Promise<void> {
  try {
    await deliverOnce(db, accountId, job, attempt, lastAttempt);
  } catch (error) {
    // Whatever ended the last attempt, a Resend that will not run again can be asked for again.
    const { failedPayloadId: id, endpointId } = job;
    if (lastAttempt && typeof id === 'string') await keepOutcome(String(endpointId), () => releaseResendClaim(accountId, id));
    throw error;
  }
}

/**
 * The endpoint is off. If a day of failures switched it off while this delivery was being retried, this is
 * the delivery's end, so its body is kept. Not for one never tried: it has no entry in the log to resend from.
 */
async function keepIfSwitchedOffByFailures(db: DataClient, accountId: string, endpointId: string, event: string, payload: string, attempt: number) {
  if (!apiLogsEnabled() || attempt <= 1) return;
  await keepOutcome(endpointId, async () => {
    const { data, error } = await db.from('webhook_endpoints').select('disabled_reason').eq('id', endpointId).eq('account_id', accountId).maybeSingle();
    if (error) throw new Error('Webhook lookup failed');
    if ((data as { disabled_reason?: string | null } | null)?.disabled_reason !== 'sustained_failure') return;
    await storeFailedPayload(accountId, endpointId, deliveryIdOf(payload), event, payload);
  });
}

async function deliverOnce(db: DataClient, accountId: string, job: Record<string, unknown>, attempt: number, lastAttempt: boolean): Promise<void> {
  const resendId = typeof job.failedPayloadId === 'string' ? job.failedPayloadId : null;
  if (typeof job.endpointId !== 'string' || typeof job.event !== 'string' || (!resendId && typeof job.payload !== 'string')) throw new Error('Invalid delivery job');
  const endpointId = job.endpointId;
  const release = async () => { if (resendId) await keepOutcome(endpointId, () => releaseResendClaim(accountId, resendId)); };
  // Switched off since the click (a rollback): nothing is sent.
  if (resendId && !apiLogsEnabled()) return release();
  const { data, error } = await db.from('webhook_endpoints').select('id,url,secret').eq('id', job.endpointId).eq('account_id', accountId).eq('is_active', true).maybeSingle();
  if (error) throw new Error('Webhook lookup failed');
  if (!data) return resendId ? release() : keepIfSwitchedOffByFailures(db, accountId, endpointId, job.event, job.payload as string, attempt);
  const payload = resendId ? await loadFailedPayload(accountId, resendId) : job.payload as string;
  // Past its 7 days, removed by a contact erasure, or unreadable.
  if (payload === null) return release();
  const row = data as EndpointRow;
  const event = job.event as WebhookEvent;
  const result = await attemptOne(row, event, payload, Math.floor(Date.now() / 1000));
  const disabledNow = await recordAttempt(db, row, event, deliveryIdOf(payload), Math.max(1, attempt), result);
  // 410 Gone: the receiver asks to be unsubscribed.
  const gone = result.httpStatus === 410 && await switchOffGone(accountId, row, disabledNow);
  if (disabledNow || gone) {
    try {
      await notifyDisabled(accountId, row, gone);
    } catch {
      console.error('[webhooks] disable notice failed for', row.id);
    }
    // The receiver unsubscribed: nothing to retry.
    if (gone) return release();
  }
  if (result.delivered) {
    if (resendId) await keepOutcome(endpointId, () => deleteFailedPayload(accountId, resendId));
  } else {
    if (lastAttempt && !resendId) {
      await keepOutcome(endpointId, () => storeFailedPayload(accountId, endpointId, deliveryIdOf(payload), event, payload));
    }
    console.warn(`[webhooks] delivery to ${row.id} failed: ${result.error}${result.httpStatus ? ` (${result.httpStatus})` : ''}`);
    // Throw so the queue retries with backoff; once disabled, the next attempt is a no-op.
    throw new Error(result.error === 'blocked_target' || result.error === 'secret_unreadable'
      ? 'Webhook target unavailable' : 'Webhook delivery failed');
  }
}
