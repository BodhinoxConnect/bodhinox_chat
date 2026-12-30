// ============================================================
// Webhook endpoint management shared by the public API
// (`/api/v1/webhooks`, API-key auth) and the dashboard
// (`/api/account/webhooks`, session auth). Callers own auth and the
// response envelope; this module owns validation and persistence.
// ============================================================

import { apiLogsEnabled } from '@/lib/api/logs-config';
import type { DataClient } from '@/lib/data/types';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { CALL_WEBHOOK_EVENTS, endpointChannels, isCrmWebhookEvent, isSourceWebhookEvent, isTicketWebhookEvent, normalizeEvents, normalizeWebhookChannels, webhookCrmEventsEnabled, webhookSourceEnabled } from '@/lib/webhooks/events';
import { customerTicketsEnabled } from '@/lib/customer-tickets/flag';
import { isPaymentSwitchEvent, paymentEventTriggersEnabled } from '@/lib/events/payment-events-flag';
import { failedPayloadStates } from '@/lib/webhooks/failed-payloads';
import { messengerEnabled } from '@/lib/messenger/config';
import { webchatEnabled } from '@/lib/webchat/config';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import {
  WEBHOOK_PUBLIC_COLUMNS,
  generateWebhookSecret,
  normalizeWebhookUrl,
  serializeWebhookEndpoint,
  type ApiWebhookEndpoint,
} from '@/lib/webhooks/endpoints';

/** Caller input was invalid; the message is safe to show (HTTP 400). */
export class WebhookInputError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const URL_INVALID ="'url' must be a valid https:// URL";
const EVENTS_INVALID = "'events' must be a non-empty array of known event names";
const channelsInvalid = () => {
  const names = ["'whatsapp'", "'instagram'", ...(webchatEnabled() ? ["'webchat'"] : []), ...(messengerEnabled() ? ["'messenger'"] : [])];
  return `'channels' must be a non-empty array of ${names.slice(0, -1).join(', ')} and/or ${names.at(-1)}`;
};
/** A channel whose switch is off: it cannot be added. */
const isOffChannel = (channel: string) => (channel === 'webchat' && !webchatEnabled()) || (channel === 'messenger' && !messengerEnabled());

const isCallEvent = (event: string) => (CALL_WEBHOOK_EVENTS as readonly string[]).includes(event);
/** An event of a feature that is off (calling, customer tickets, comment webhooks, payment events): it cannot be added, and nothing is sent for it. */
const isOffEvent = (event: string) => (!callingEnabled() && isCallEvent(event)) || (!customerTicketsEnabled() && isTicketWebhookEvent(event))
  || (!webhookSourceEnabled() && isSourceWebhookEvent(event)) || (!paymentEventTriggersEnabled() && isPaymentSwitchEvent(event));

function asBody(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new WebhookInputError('Request body must be a JSON object');
  return input as Record<string, unknown>;
}

function storeError(action: string, error: unknown): Error {
  // A code only: a database error can echo the row (URL, encrypted secret).
  console.error(`[webhooks] ${action} failed`, { code: (error as { code?: unknown } | null)?.code ?? null });
  return new Error(`Failed to ${action} webhook`);
}

export async function listWebhooks(db: DataClient, accountId: string): Promise<ApiWebhookEndpoint[]> {
  const { data, error } = await db
    .from('webhook_endpoints')
    .select(WEBHOOK_PUBLIC_COLUMNS)
    .eq('account_id', accountId)
    .order('created_at', { ascending: false });
  if (error) throw storeError('list', error);
  return (data ?? []).map((r) => serializeWebhookEndpoint(r as Record<string, unknown>));
}

/** Returns the endpoint plus its signing secret, which is shown exactly once. */
export async function createWebhook(
  db: DataClient,
  accountId: string,
  createdBy: string | null,
  input: unknown
): Promise<ApiWebhookEndpoint & { secret: string }> {
  const body = asBody(input);
  const url = normalizeWebhookUrl(body.url);
  if (!url) throw new WebhookInputError(URL_INVALID);
  const events = normalizeEvents(body.events, { crmEvents: webhookCrmEventsEnabled() });
  if (!events || events.some(isOffEvent)) throw new WebhookInputError(EVENTS_INVALID);
  // Omitted: the column default, WhatsApp only (what every endpoint received before Instagram).
  const channels = body.channels === undefined ? ['whatsapp'] : normalizeWebhookChannels(body.channels, webchatEnabled(), messengerEnabled());
  if (!channels) throw new WebhookInputError(channelsInvalid());
  const secret = generateWebhookSecret();
  const { data, error } = await db
    .from('webhook_endpoints')
    .insert({ account_id: accountId, created_by: createdBy, url, secret: encrypt(secret), events, channels })
    .select(WEBHOOK_PUBLIC_COLUMNS)
    .single();
  if (error || !data) throw storeError('create', error);
  return { ...serializeWebhookEndpoint(data as Record<string, unknown>), secret };
}

/** Returns null when the id is not an endpoint of this account. */
export async function updateWebhook(
  db: DataClient,
  accountId: string,
  id: string,
  input: unknown
): Promise<ApiWebhookEndpoint | null> {
  const body = asBody(input);
  const updates: Record<string, unknown> = {};
  if ('url' in body) {
    const url = normalizeWebhookUrl(body.url);
    if (!url) throw new WebhookInputError(URL_INVALID);
    updates.url = url;
  }
  if ('events' in body) {
    let events = normalizeEvents(body.events, { crmEvents: webhookCrmEventsEnabled() });
    // Switch off (a rollback): an endpoint keeps the CRM events it already has on any edit; only adding one is refused.
    if (!events && !webhookCrmEventsEnabled()) {
      const kept = normalizeEvents(body.events, { crmEvents: true });
      if (kept) {
        const stored = await storedEvents(db, accountId, id);
        if (kept.every((event) => !isCrmWebhookEvent(event) || stored.includes(event))) events = kept;
      }
    }
    if (!events) throw new WebhookInputError(EVENTS_INVALID);
    // Calling, customer tickets or comment webhooks off (never on, or a rollback): the events of it an endpoint already has may stay on any
    // edit; only adding one is refused. Nothing is sent for them while the feature is off.
    if (events.some(isOffEvent)) {
      const stored = await storedEvents(db, accountId, id);
      if (events.some((event) => isOffEvent(event) && !stored.includes(event))) throw new WebhookInputError(EVENTS_INVALID);
    }
    updates.events = events;
  }
  if ('channels' in body) {
    const channels = normalizeWebhookChannels(body.channels, true, true);
    // Switch off (a rollback): an endpoint that already opted into 'webchat' or 'messenger' may keep it on any edit;
    // only adding it is refused.
    const off = channels?.filter(isOffChannel) ?? [];
    const stored = off.length ? await storedChannels(db, accountId, id) : [];
    if (!channels || off.some((channel) => !stored.includes(channel))) throw new WebhookInputError(channelsInvalid());
    updates.channels = channels;
  }
  if ('is_active' in body) {
    if (typeof body.is_active !== 'boolean') throw new WebhookInputError("'is_active' must be a boolean");
    updates.is_active = body.is_active;
    // Re-enabling clears the failure streak and the disable notice, so one stale failure
    // can't re-disable it and Settings stops showing why it was switched off.
    if (body.is_active)
      Object.assign(updates, { failure_count: 0, failing_since: null, disabled_at: null, disabled_reason: null });
  }
  if (Object.keys(updates).length === 0) throw new WebhookInputError('No updatable fields provided');
  const { data, error } = await db
    .from('webhook_endpoints')
    .update(updates)
    .eq('id', id)
    .eq('account_id', accountId)
    .select(WEBHOOK_PUBLIC_COLUMNS)
    .maybeSingle();
  if (error) throw storeError('update', error);
  return data ? serializeWebhookEndpoint(data as Record<string, unknown>) : null;
}

async function storedChannels(db: DataClient, accountId: string, id: string): Promise<string[]> {
  const { data, error } = await db.from('webhook_endpoints').select('channels').eq('id', id).eq('account_id', accountId).maybeSingle();
  if (error) throw storeError('update', error);
  return endpointChannels((data as { channels?: unknown } | null)?.channels);
}

async function storedEvents(db: DataClient, accountId: string, id: string): Promise<string[]> {
  const { data, error } = await db.from('webhook_endpoints').select('events').eq('id', id).eq('account_id', accountId).maybeSingle();
  if (error) throw storeError('update', error);
  const events = (data as { events?: unknown } | null)?.events;
  return Array.isArray(events) ? events.filter((event): event is string => typeof event === 'string') : [];
}

/** One logged delivery attempt (codes and status only, never the payload). */
export interface WebhookDelivery {
  id: string;
  event: string;
  delivery_id: string | null;
  attempt: number;
  outcome: 'delivered' | 'failed';
  http_status: number | null;
  error: string | null;
  created_at: string;
  /** While API_LOGS_ENABLED is on: whether this delivery can be sent again (newest failed attempt only). */
  resend?: 'available' | 'queued' | null;
}

/** Most attempts kept per endpoint (record_webhook_attempt trims to this). */
export const WEBHOOK_DELIVERY_LOG_LIMIT = 100;

/**
 * The endpoint's delivery log, newest first, or null when the id is not an endpoint of this
 * account. RLS lets only admins and owners read webhook_deliveries.
 */
export async function listWebhookDeliveries(tenant: TenantContext, id: string): Promise<WebhookDelivery[] | null> {
  if (!UUID.test(id)) return null;
  return withTenant(tenant, async (tx) => {
    const endpoint = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM webhook_endpoints WHERE account_id=${tenant.accountId}::uuid AND id=${id}::uuid`;
    if (!endpoint[0]) return null;
    const rows = await tx.$queryRaw<(Omit<WebhookDelivery, 'created_at'> & { created_at: Date })[]>`
      SELECT id::text AS id, event, delivery_id, attempt, outcome, http_status, error, created_at
      FROM webhook_deliveries WHERE account_id=${tenant.accountId}::uuid AND endpoint_id=${id}::uuid
      ORDER BY created_at DESC, id DESC LIMIT ${WEBHOOK_DELIVERY_LOG_LIMIT}`;
    const log = rows.map((row) => ({ ...row, created_at: row.created_at.toISOString() }));
    if (!apiLogsEnabled()) return log;
    const states = await failedPayloadStates(tx, tenant.accountId, id);
    const seen = new Set<string>();
    return log.map((row) => {
      const newest = row.delivery_id !== null && !seen.has(row.delivery_id);
      if (row.delivery_id) seen.add(row.delivery_id);
      return { ...row, resend: newest && row.outcome === 'failed' ? states.get(row.delivery_id!) ?? null : null };
    });
  });
}

/**
 * Per endpoint: how many of the deliveries still in the log (newest 100 attempts, 30 days) got through.
 * One delivery counts once however often it was tried; one still retrying counts as not delivered.
 */
export async function webhookDeliveryStats(tenant: TenantContext): Promise<Record<string, { delivered: number; total: number }>> {
  const rows = await withTenant(tenant, (tx) => tx.$queryRaw<{ endpoint_id: string; delivered: number; total: number }[]>`
    SELECT endpoint_id::text AS endpoint_id, count(DISTINCT delivery_id)::int AS total,
      (count(DISTINCT delivery_id) FILTER (WHERE outcome='delivered'))::int AS delivered
    FROM webhook_deliveries WHERE account_id=${tenant.accountId}::uuid AND delivery_id IS NOT NULL
      AND created_at > now() - interval '30 days' GROUP BY endpoint_id`);
  return Object.fromEntries(rows.map(({ endpoint_id, delivered, total }) => [endpoint_id, { delivered, total }]));
}

/** Returns false when the id is not an endpoint of this account. */
export async function deleteWebhook(db: DataClient, accountId: string, id: string): Promise<boolean> {
  const { data, error } = await db
    .from('webhook_endpoints')
    .delete()
    .eq('id', id)
    .eq('account_id', accountId)
    .select('id')
    .maybeSingle();
  if (error) throw storeError('delete', error);
  return Boolean(data);
}
