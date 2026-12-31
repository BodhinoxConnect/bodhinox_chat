import { createAdminClient } from '@/lib/data/admin';
import type { DataClient } from '@/lib/data/types';
import { CONTACT_SELECT, serializeContacts, type ApiContact } from '@/lib/api/v1/contacts';
import { dispatchOnce } from '@/lib/jobs/dispatch';
import { dispatchWebhookEvent } from './deliver';
import { isCrmWebhookEvent, isWebhookChannel, webhookCrmEventsEnabled, type CrmWebhookEvent, type WebhookChannel } from './events';

// The 'webhooks.record_event' job (v1.2-c): queued by the row triggers of 20270213300000_webhook_crm_events with ids
// only. The payload is built here from the rows as they are now, and handed to the delivery queue once (dispatchOnce).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ConversationEvent = Extract<CrmWebhookEvent, `conversation.${string}`>;
type TagEvent = Extract<CrmWebhookEvent, `contact.tag_${string}`>;

export interface ConversationRow {
  id: string;
  contact_id: string | null;
  status: string | null;
  channel: string | null;
  assigned_agent_id: string | null;
  resolved_at: string | null;
}

export interface DealRow {
  id: string;
  pipeline_id: string;
  stage_id: string;
  contact_id: string | null;
  conversation_id: string | null;
  title: string;
  value: unknown;
  currency: string | null;
  status: string | null;
  assigned_to: string | null;
  created_at: string | null;
}

export const buildContactData = (contact: ApiContact) => ({ contact_id: contact.id, contact });

export const buildContactTagData = (contact: ApiContact, tagId: string, tagName: string | null) =>
  ({ contact_id: contact.id, tag: { id: tagId, name: tagName }, contact });

/** Ids and status only: never the last message or the AI summary. */
export function buildConversationData(event: ConversationEvent, row: ConversationRow, agentId: string | null) {
  const base = { conversation_id: row.id, contact_id: row.contact_id };
  return event === 'conversation.assigned'
    // The assignment itself, even if the chat has moved on since.
    ? { ...base, assigned_to_user_id: agentId, status: row.status }
    : { ...base, assigned_to_user_id: row.assigned_agent_id, closed_at: row.resolved_at };
}

export const buildDealData = (deal: DealRow, stageName: string | null) => ({
  deal_id: deal.id, pipeline_id: deal.pipeline_id, stage_id: deal.stage_id, stage_name: stageName?.slice(0, 80) ?? null,
  contact_id: deal.contact_id, conversation_id: deal.conversation_id, title: deal.title, value: Number(deal.value),
  currency: deal.currency, status: deal.status, assigned_to_user_id: deal.assigned_to, created_at: deal.created_at,
});

interface Built { data: Record<string, unknown>; channel?: WebhookChannel }

/** One row of the workspace, or null when it is gone. A failed read throws, so the job retries instead of losing the event. */
async function readRow<T>(db: DataClient, accountId: string, table: string, columns: string, id: string): Promise<T | null> {
  const { data, error } = await db.from(table).select(columns).eq('account_id', accountId).eq('id', id).maybeSingle();
  if (error) throw new Error('Webhook event lookup failed');
  return (data as T | null) ?? null;
}

async function build(db: DataClient, accountId: string, event: CrmWebhookEvent, ids: Record<string, string | null>): Promise<Built | null> {
  if (event === 'conversation.assigned' || event === 'conversation.closed') {
    const row = await readRow<ConversationRow>(db, accountId, 'conversations',
      'id, contact_id, status, channel, assigned_agent_id, resolved_at', ids.conversationId!);
    if (!row) return null;
    return { data: buildConversationData(event, row, ids.agentId), channel: isWebhookChannel(row.channel) ? row.channel : undefined };
  }
  if (event === 'deal.created') {
    const deal = await readRow<DealRow>(db, accountId, 'deals',
      'id, pipeline_id, stage_id, contact_id, conversation_id, title, value, currency, status, assigned_to, created_at', ids.dealId!);
    if (!deal) return null;
    const stage = await readRow<{ name: string }>(db, accountId, 'pipeline_stages', 'name', deal.stage_id);
    return { data: buildDealData(deal, stage?.name ?? null) };
  }
  const row = await readRow<Record<string, unknown>>(db, accountId, 'contacts', CONTACT_SELECT, ids.contactId!);
  if (!row) return null;
  const [contact] = await serializeContacts(accountId, [row]);
  if (event === 'contact.created' || event === 'contact.updated') return { data: buildContactData(contact) };
  const tag = await readRow<{ name: string }>(db, accountId, 'tags', 'name', ids.tagId!);
  return { data: buildContactTagData(contact, ids.tagId!, tag?.name ?? null) };
}

const REQUIRED_IDS: Record<CrmWebhookEvent, readonly string[]> = {
  'contact.created': ['contactId'],
  'contact.updated': ['contactId'],
  ...({ 'contact.tag_added': ['contactId', 'tagId'], 'contact.tag_removed': ['contactId', 'tagId'] } satisfies Record<TagEvent, string[]>),
  'conversation.assigned': ['conversationId', 'agentId'],
  'conversation.closed': ['conversationId'],
  'deal.created': ['dealId'],
};

export async function handleWebhookRecordEventJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  // Switched off after endpoints subscribed (a rollback): nothing is read or sent.
  if (!webhookCrmEventsEnabled()) return;
  const { event, key } = payload;
  const invalid = () => new Error('Invalid webhook event payload');
  if (!isCrmWebhookEvent(event) || typeof key !== 'string' || key.length < 1 || key.length > 200) throw invalid();
  const ids: Record<string, string | null> = {};
  for (const name of ['contactId', 'tagId', 'conversationId', 'agentId', 'dealId']) {
    const value = payload[name] ?? null;
    if (value === null ? REQUIRED_IDS[event].includes(name) : typeof value !== 'string' || !UUID.test(value)) throw invalid();
    ids[name] = value as string | null;
  }

  const db = createAdminClient({ accountId, role: 'owner' });
  const built = await build(db, accountId, event, ids);
  // Deleted or merged away before dispatch: there is nothing left to describe.
  if (!built) return;
  await dispatchOnce(accountId, `webhook-event:${key}`, async () => {
    await dispatchWebhookEvent(db, accountId, event, built.data, built.channel ? { channel: built.channel } : {});
    return { queued: true };
  });
}
