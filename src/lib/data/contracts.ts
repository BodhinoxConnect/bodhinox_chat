import inventory from '../../../prisma/schema-inventory.json';
import { aiContactDetailsEnabled } from '@/lib/ai/contact-details-flag';
import { findToolsEnabled } from '@/lib/inbox/find-tools';
import type { Filter, QuerySpec, Row, TenantContext } from './types';

export class ContractError extends Error {
  constructor(
    message: string,
    public code = 'INVALID_QUERY',
    public status = 400
  ) {
    super(message);
  }
}
export interface Column {
  name: string;
  type: string;
  nullable?: boolean;
  default?: string | null;
  reference?: { table: string; column: string; onDelete?: string } | null;
}
export interface Resource {
  table: string;
  slug: string;
  columns: Column[];
  read: string[];
  writable: string[];
  minWrite: 'agent' | 'admin';
  browser: boolean;
  browserWrite: boolean;
}
const tables = [
  'profiles',
  'contacts',
  'tags',
  'contact_tags',
  'custom_fields',
  'contact_custom_values',
  'contact_notes',
  'conversations',
  'messages',
  'whatsapp_config',
  'message_templates',
  'pipelines',
  'pipeline_stages',
  'deals',
  'broadcasts',
  'broadcast_recipients',
  'automations',
  'automation_steps',
  'automation_logs',
  'automation_pending_executions',
  'message_reactions',
  'flows',
  'flow_nodes',
  'flow_runs',
  'flow_run_events',
  'accounts',
  'account_invitations',
  'member_presence',
  'api_keys',
  'notifications',
  'webhook_endpoints',
  'ai_configs',
  'ai_knowledge_documents',
  'ai_knowledge_chunks',
  'ai_usage_log',
  'quick_replies',
] as const;
export const internalFields: ReadonlySet<string> = new Set([
  'inbound_created_meta_id',
  // S7c: what a contact first wrote, for the segment rule only. A member may not see that chat, so it is never returned.
  'first_message_text',
  // S7a: which opt-outs an opt-in for many contacts may clear (bulk.ts).
  'opt_out_by_member_at',
  // When a removed chat was last written in: a member may not have seen that chat.
  'messages_removed_at',
]);
/** Of a campaign's recipients: a code works for whoever enters it, a person's time can show when they usually write, and the campaign's numbers card shows numbers by the member's channel access. */
export const HIDDEN_RECIPIENT_FIELDS: ReadonlySet<string> = new Set(['coupon_code', 'send_after', 'whatsapp_config_id']);
/** Longest contacts.source (contacts_source_check). */
const MAX_CONTACT_SOURCE = 60;
const sensitive = new Set([
  ...internalFields,
  'access_token',
  'verify_token',
  'verify_token_hash',
  'token_hash',
  'key_hash',
  'previous_key_hash',
  'secret',
  'secret_encrypted',
  'signing_secret',
  'api_key_encrypted',
  'api_key',
  'embeddings_api_key',
  'embedding',
  'fts',
  // A click token alone records a click for its recipient; it stays server-side.
  'click_token',
  // v2.0-a WhatsApp call session descriptions (whatsapp_calls and, v2.0-h,
  // whatsapp_call_bridges are not browser tables; defence in depth).
  'sdp_offer',
  'sdp_answer',
  // What an AI call cost is platform-only (ai_usage_log; the app role cannot read these columns either).
  'cost_micro_usd',
  'input_price',
  'output_price',
  // When a flow's pause ends (flow_runs): in the contact's own time zone (A06) it would tell a masked member where they live.
  'delay_until',
  // Why a chat was closed (A04): set only by the resolve and bulk routes, shown only in the chat's history.
  'close_reason_id',
  // Whether one chat's messages are translated (v3.4-c): read and set only through the translation routes, which check the switch and 'ai.assist'.
  'auto_translate',
]);
const settings = new Set([
  'tags',
  'custom_fields',
  'whatsapp_config',
  'message_templates',
  'pipelines',
  'pipeline_stages',
  'accounts',
  'account_invitations',
  'api_keys',
  'webhook_endpoints',
  'ai_configs',
]);
const serverOnly = new Set([
  'api_keys',
  'account_invitations',
  'webhook_endpoints',
  'ai_knowledge_chunks',
]);
// Fields a browser may set when saving a campaign draft (broadcasts/new). Status
// defaults to and may only be 'draft'; nothing is sent until a campaign route runs.
const browserBroadcastDraftFields = [
  'id',
  'account_id',
  'user_id',
  'name',
  'template_name',
  'template_language',
  'template_variables',
  'audience_filter',
  'status',
  // An Instagram draft keeps its channel and text; nothing sends until a campaign route runs.
  'channel',
  'message_text',
];
const browserReadOnly = new Set([
  // Dedicated automation routes enforce activation and scheduling validators.
  'automations',
  'automation_steps',
  // Flow routes enforce activation validation and the plan's active-flow cap.
  'flows',
  // Nodes are saved only through PUT /api/flows/[id], which validates active flows.
  'flow_nodes',
  'whatsapp_config',
  'ai_configs',
  'automation_logs',
  'automation_pending_executions',
  'flow_runs',
  'flow_run_events',
  'member_presence',
  'ai_usage_log',
  'broadcast_recipients',
  // Messages are written only by send routes, webhooks and workers. Analytics
  // credits agents, AI replies and response times from sender_id, sender_type,
  // ai_generated and status, so browsers may read but never forge them.
  'messages',
  // Knowledge documents count toward the plan's knowledge base size (knowledge_base_bytes): they are
  // written only by the knowledge routes, which check it in the writing transaction.
  'ai_knowledge_documents',
]);
const immutable = new Set([
  'arrival_sequence',
  'id',
  'created_at',
  'updated_at',
  'phone_normalized',
  'owner_user_id',
  'account_role',
  'role',
  'beta_features',
  'last_customer_message_at',
  'last_reply_at',
  // messages: Meta's pricing from status webhooks (lib/whatsapp/ingest), never set by a member.
  'pricing_category',
  'pricing_type',
  'pricing_billable',
  'pricing_subtype',
  // Written only by lib/whatsapp/marketing-route and the health sync (v1.4-e); readable, never set through the data client.
  'send_route',
  'marketing_api_enabled',
  'marketing_activity_sharing',
  'marketing_api_status',
  'marketing_api_status_at',
  'marketing_api_refused_at',
  'marketing_api_refused_code',
  // Set only by crm_platform_demo_create; a demo workspace must never turn itself into a sending one.
  'is_demo',
  // Written only by the coexistence webhook worker (v1.1-c phone-app replies); readable, never set through the data client.
  'phone_app_reply_at',
  'phone_app_paused_until',
  'coexistence_origin',
  // Written only by message-revoke.ts (v1.1-r): no caller may set or clear a message's deleted mark.
  'deleted_by_customer_at',
  'deleted_in_phone_app_at',
  // Written only by message-edit.ts (A04): no caller may mark a message as edited, or clear the mark.
  'edited_by_customer_at',
  // Written only by message-hide.ts (v2.4-j)
  'hidden_at',
  'hidden_by',
  // Written only by lib/whatsapp/ingest (v3.0-h); readable, never set through the data client.
  'referred_product_retailer_id',
  // Written only by lib/whatsapp/ingest (A02, 226): when the customer first played a voice message.
  'played_at',
  // messages (A03, 235): the name the customer saw. Only send-message.ts gives it, with a new message (senderName in validateWrite).
  'sender_name',
  // quick_replies (A02): written only by the quick reply routes, from library file ids they check. owner_user_id, above, is theirs too.
  'files',
]);
const metadata = inventory.tables as unknown as Record<
  string,
  Column[] | { columns: Column[] }
>;
export const resources: Record<string, Resource> = Object.fromEntries(
  tables.map((table) => {
    const entry = metadata[table];
    const physicalColumns = Array.isArray(entry) ? entry : (entry?.columns ?? []);
    const columns: Column[] = table === 'conversations'
      ? [...physicalColumns, { name: 'last_customer_message_at', type: 'TIMESTAMPTZ', nullable: true }, { name: 'last_reply_at', type: 'TIMESTAMPTZ', nullable: true }]
      : physicalColumns;
    return [
      table,
      {
        table,
        slug: table.replaceAll('_', '-'),
        columns,
        // Backlog 341: a recipient's own discount code works for whoever enters it, so no browser reads it here.
        read: columns.map((c) => c.name).filter((name) => !sensitive.has(name) && !(table === 'broadcast_recipients' && HIDDEN_RECIPIENT_FIELDS.has(name))),
        writable: columns
          .map((c) => c.name)
          .filter((name) => !immutable.has(name) && !internalFields.has(name)),
        minWrite: settings.has(table) ? 'admin' : 'agent',
        browser: !serverOnly.has(table),
        browserWrite: !browserReadOnly.has(table),
      } satisfies Resource,
    ];
  })
);
export function getResource(name: string, browser = false): Resource {
  const resource = Object.hasOwn(resources, name) ? resources[name] : undefined;
  if (!resource || (browser && !resource.browser))
    throw new ContractError(
      'Unknown or unavailable CRM resource',
      'RESOURCE_NOT_FOUND',
      404
    );
  return resource;
}
export function resourceBySlug(slug: string): Resource {
  const resource = Object.values(resources).find(
    (r) => r.slug === slug && r.browser
  );
  if (!resource)
    throw new ContractError('Unknown CRM resource', 'RESOURCE_NOT_FOUND', 404);
  return resource;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function validateTenant(context: TenantContext) {
  if (!UUID.test(context.accountId))
    throw new ContractError(
      'A valid tenant scope is required',
      'TENANT_REQUIRED',
      401
    );
}
export function validateValue(column: Column, value: unknown): void {
  if (value === undefined)
    throw new ContractError(`Missing value for ${column.name}`);
  if (value === null) return;
  const type = column.type.toLowerCase();
  if (type.includes('json')) {
    if (JSON.stringify(value).length > 131072)
      throw new ContractError('JSON field is too large');
    return;
  }
  if (type.endsWith('[]')) {
    if (!Array.isArray(value) || value.length > 1000)
      throw new ContractError('Expected a bounded array');
    return;
  }
  if (type.includes('bool')) {
    if (typeof value !== 'boolean')
      throw new ContractError(`Expected boolean for ${column.name}`);
    return;
  }
  if (/int|numeric|decimal|real|double/.test(type)) {
    if (
      (typeof value !== 'number' && typeof value !== 'string') ||
      !Number.isFinite(Number(value))
    )
      throw new ContractError(`Expected number for ${column.name}`);
    return;
  }
  if (typeof value !== 'string' || value.length > 65536)
    throw new ContractError(`Expected bounded text for ${column.name}`);
  if (type.includes('uuid') && !UUID.test(value))
    throw new ContractError(`Invalid ID for ${column.name}`);
  if (/timestamp|date$/.test(type) && Number.isNaN(Date.parse(value)))
    throw new ContractError(`Invalid date for ${column.name}`);
}
export function columnFor(resource: Resource, name: string): Column {
  const column = resource.columns.find((c) => c.name === name);
  if (!column)
    throw new ContractError(`Unknown field ${name} on ${resource.table}`);
  return column;
}
const jsonTextFilters: Record<string, Record<string, readonly string[]>> = {
  flow_run_events: { payload: ['meta_message_id'] },
  messages: { interactive_payload: ['contacts'] },
};
export function jsonTextFilter(
  resource: Resource,
  field: string
): { column: Column; key: string } | null {
  if (!field.includes('->>')) return null;
  const match = /^([a-z_][a-z0-9_]*)->>([a-z_][a-z0-9_]*)$/.exec(field);
  if (
    !match ||
    !(jsonTextFilters[resource.table]?.[match[1]] ?? []).includes(match[2])
  )
    throw new ContractError(
      'Unsupported JSON filter path',
      'UNSUPPORTED_QUERY'
    );
  const column = columnFor(resource, match[1]);
  if (!column.type.toLowerCase().includes('json'))
    throw new ContractError('Expected JSON filter field');
  return { column, key: match[2] };
}
export function validateFilter(
  resource: Resource,
  filter: Filter,
  context: TenantContext,
  browser = false
): void {
  if (
    !filter ||
    typeof filter.field !== 'string' ||
    typeof filter.op !== 'string' ||
    ![
      'eq',
      'neq',
      'gt',
      'gte',
      'lt',
      'lte',
      'in',
      'is',
      'ilike',
      'like',
      'contains',
    ].includes(filter.op)
  )
    throw new ContractError('Unsupported filter operator');
  if (
    Object.keys(filter).some((key) => !['field', 'op', 'value'].includes(key))
  )
    throw new ContractError('Unexpected filter property');
  const json = jsonTextFilter(resource, filter.field);
  if (json) {
    if (browser && !resource.read.includes(json.column.name))
      throw new ContractError('Unavailable JSON filter field');
    if (filter.op === 'contains')
      throw new ContractError('JSON text path does not support containment');
    if (filter.op === 'is') {
      if (filter.value !== null)
        throw new ContractError('JSON text paths only support null IS checks');
    } else if (filter.op === 'in') {
      if (!Array.isArray(filter.value) || filter.value.length > 1000)
        throw new ContractError('Invalid inclusion filter');
      filter.value.forEach((value) =>
        validateValue({ name: json.column.name, type: 'text' }, value)
      );
    } else
      validateValue({ name: json.column.name, type: 'text' }, filter.value);
    return;
  }
  // Related-field filters are checked again against a concrete relationship by the compiler.
  const parts = filter.field.split('.');
  if (parts.length > 2 || parts.some((p) => !/^[_a-z][_a-z0-9]*$/i.test(p)))
    throw new ContractError('Invalid filter field');
  const target = parts.length === 2 ? getResource(parts[0], browser) : resource;
  const field = parts.at(-1)!;
  const column = columnFor(target, field);
  if (browser && !target.read.includes(field))
    throw new ContractError('Unavailable filter field');
  if (
    field === 'account_id' &&
    filter.op === 'eq' &&
    filter.value !== context.accountId
  )
    throw new ContractError(
      'Cross-tenant filter rejected',
      'TENANT_MISMATCH',
      403
    );
  if (filter.op === 'in') {
    if (!Array.isArray(filter.value) || filter.value.length > 1000)
      throw new ContractError('Invalid inclusion filter');
    filter.value.forEach((v) => validateValue(column, v));
  } else if (filter.op === 'is') {
    if (filter.value !== null && typeof filter.value !== 'boolean')
      throw new ContractError('Invalid null/boolean filter');
  } else if (['ilike', 'like'].includes(filter.op)) {
    if (typeof filter.value !== 'string' || filter.value.length > 1000)
      throw new ContractError('Invalid search pattern');
  } else if (filter.op === 'contains') {
    if (
      !column.type.includes('[]') &&
      !column.type.toLowerCase().includes('json')
    )
      throw new ContractError('Containment only supports JSON/array fields');
    validateValue(column, filter.value);
  } else validateValue(column, filter.value);
}
export function validateQuery(
  name: string,
  input: Partial<QuerySpec>,
  context: TenantContext,
  browser = false,
  worker = false
): QuerySpec {
  validateTenant(context);
  const resource = getResource(name, browser);
  const accepted = [
    'resource',
    'operation',
    'projection',
    'filters',
    'or',
    'orders',
    'offset',
    'limit',
    'count',
    'head',
    'cardinality',
    'values',
    'onConflict',
    'ignoreDuplicates',
    'returning',
  ];
  if (Object.keys(input).some((k) => !accepted.includes(k)))
    throw new ContractError('Unexpected query property');
  const spec: QuerySpec = {
    ...input,
    resource: name,
    operation: input.operation ?? 'select',
    filters: input.filters ?? [],
    projection: input.projection ?? '*',
  };
  if (
    !['select', 'insert', 'update', 'upsert', 'delete'].includes(spec.operation)
  )
    throw new ContractError('Unsupported operation');
  if (typeof spec.projection !== 'string' || spec.projection.length > 4096)
    throw new ContractError('Invalid projection');
  if (!Array.isArray(spec.filters) || spec.filters.length > 30)
    throw new ContractError('Too many filters');
  spec.filters.forEach((f) => validateFilter(resource, f, context, browser));
  if (spec.orders && (!Array.isArray(spec.orders) || spec.orders.length > 5))
    throw new ContractError('Invalid sorting');
  for (const sort of spec.orders ?? []) {
    if (
      !sort ||
      Object.keys(sort).some(
        (key) => !['field', 'ascending', 'nullsFirst'].includes(key)
      ) ||
      typeof sort.ascending !== 'boolean' ||
      (sort.nullsFirst !== undefined && typeof sort.nullsFirst !== 'boolean')
    )
      throw new ContractError('Invalid sorting schema');
    columnFor(resource, sort.field);
    if (browser && !resource.read.includes(sort.field))
      throw new ContractError('Unavailable sorting field');
  }
  if (
    spec.or &&
    (!Array.isArray(spec.or) ||
      spec.or.length > 5 ||
      spec.or.some((s) => typeof s !== 'string' || s.length > 4096))
  )
    throw new ContractError('Invalid OR filter');
  for (const key of ['offset', 'limit'] as const)
    if (
      spec[key] !== undefined &&
      (!Number.isInteger(spec[key]) ||
        spec[key]! < 0 ||
        spec[key]! > (key === 'limit' ? 1000 : 1000000))
    )
      throw new ContractError('Pagination out of bounds');
  if (spec.cardinality && !['single', 'maybeSingle'].includes(spec.cardinality))
    throw new ContractError('Invalid cardinality');
  if (spec.count && !['exact', 'planned', 'estimated'].includes(spec.count))
    throw new ContractError('Invalid count mode');
  for (const key of ['head', 'returning', 'ignoreDuplicates'] as const)
    if (spec[key] !== undefined && typeof spec[key] !== 'boolean')
      throw new ContractError(`Invalid ${key} flag`);
  if (spec.operation !== 'select') {
    authorizeWrite(resource, context, browser);
    if (['insert', 'update', 'upsert'].includes(spec.operation)) {
      const rows = Array.isArray(spec.values) ? spec.values : [spec.values];
      if (!rows.length || rows.length > 500 || rows.some((v) => !v))
        throw new ContractError('Invalid mutation rows');
      rows.forEach((row) =>
        validateWrite(name, row!, context, browser, spec.operation, worker)
      );
    }
  }
  if (['update', 'delete'].includes(spec.operation) && !spec.filters.length)
    throw new ContractError('Mutation requires explicit record filters');
  if (resource.table === 'profiles' && spec.operation !== 'select') {
    if (
      !context.userId ||
      (['update', 'delete'].includes(spec.operation) &&
        !spec.filters.some(
          (f) =>
            f.field === 'user_id' && f.op === 'eq' && f.value === context.userId
        ))
    )
      throw new ContractError(
        'Profile mutations require the current user filter',
        'FORBIDDEN',
        403
      );
    if (spec.operation === 'delete')
      throw new ContractError(
        'Use the identity account deletion flow',
        'FORBIDDEN',
        403
      );
  }
  return spec;
}
export function authorizeWrite(
  resource: Resource,
  context: TenantContext,
  browser = false
) {
  const rank = { viewer: 0, agent: 1, admin: 2, owner: 3 };
  if (
    !context.role ||
    rank[context.role] < rank[resource.minWrite] ||
    (browser && !resource.browserWrite)
  )
    throw new ContractError(
      'Insufficient permission for this mutation',
      'FORBIDDEN',
      403
    );
}
export function validateWrite(
  name: string,
  row: Row,
  context: TenantContext,
  browser = false,
  operation = 'insert',
  worker = false
): Row {
  validateTenant(context);
  const resource = getResource(name, browser);
  authorizeWrite(resource, context, browser);
  if (!row || typeof row !== 'object' || Array.isArray(row))
    throw new ContractError('Expected record payload');
  for (const [field, value] of Object.entries(row)) {
    const column = columnFor(resource, field);
    // Roles stay immutable except on creation of server-managed invitations.
    // Membership changes must continue through the dedicated membership policy.
    const invitationRole = !browser && name === 'account_invitations' &&
      operation === 'insert' && field === 'role' &&
      typeof value === 'string' && ['admin', 'agent', 'viewer'].includes(value);
    const senderName = !browser && name === 'messages' && operation === 'insert' && field === 'sender_name';
    if (
      !resource.writable.includes(field) &&
      !invitationRole &&
      !senderName &&
      !(field === 'id' && ['insert', 'upsert'].includes(operation)) &&
      !(!browser && worker && internalFields.has(field)) &&
      !(!browser && ['created_at', 'updated_at'].includes(field))
    )
      throw new ContractError(`Field ${field} cannot be changed`);
    if (browser && sensitive.has(field))
      throw new ContractError(`Field ${field} is server-managed`);
    if (
      name === 'profiles' &&
      !['full_name', 'avatar_url', 'user_id', 'account_id'].includes(field)
    )
      throw new ContractError(
        `Profile field ${field} is managed by identity services`
      );
    if (
      browser &&
      [
        'execution_count',
        'last_executed_at',
        'unread_count',
        'ai_reply_count',
        'total_recipients',
        'sent_count',
        'delivered_count',
        'read_count',
        'replied_count',
        'failed_count',
        'delivery_locked_at',
        // Tracked destination and click stats are set only by server routes.
        'tracked_url',
        'utm_source',
        'utm_medium',
        'utm_campaign',
        // The cost cap (ie-e) goes through its own routes; what was counted is written by the worker.
        'cost_cap_minor',
        'cost_cap_hit',
        'cost_unpriced_allowed',
        'cost_claimed_minor',
        // The daily limit (backlog 79): written by the worker, "Go on now" goes through the resume route.
        'waiting_until',
        'waiting_reason',
        'plan_month',
        // Each person's own time (backlog 92): chosen at creation; the worker gives and moves the times.
        'send_time_mode',
        // Several numbers (backlog 74): chosen at creation; moving people goes through the numbers route.
        'number_mode',
        'local_start',
        'local_latest',
        'send_after',
        // Personalised campaigns (v3.1-a): set at creation, checked by the worker.
        'missing_value_mode',
        'person_media_kind',
        // Who gets the replies (backlog 71): chosen at creation; the worker saves the reply and the team's turn.
        'reply_assign_to',
        'reply_mode',
        'reply_last_user_id',
        'quiet_until_reply',
        'reply_message_id',
        'reply_handled_at',
        'click_count',
        'clicked_at',
        // Conversation lifecycle and SLA stamps belong to the conversation_lifecycle
        // and messages_first_response triggers and the inbox worker jobs. The
        // inbox resolves/reopens by writing `status`; the trigger does the rest.
        'lifecycle_state',
        'first_response_due_at',
        'first_responded_at',
        'resolved_at',
        'reopened_count',
        'reopened_at',
        // The AI agent's handoff stamp and note are written by auto-reply.ts and
        // /api/ai/autoreply; analytics counts AI resolutions and handoffs from them.
        'ai_handoff_at',
        'ai_handoff_summary',
      ].includes(field)
    )
      throw new ContractError(`Field ${field} is server-managed`);
    // A notification's destination and idempotency key are chosen by the server
    // that raised it; a browser may only mark its own notifications read or, while
    // INBOX_FIND_TOOLS_ENABLED is on (A03), archive them (the database wants them read).
    if (browser && name === 'notifications' && (operation === 'update'
      ? field !== 'read_at' && !(field === 'archived_at' && findToolsEnabled())
      : ['link', 'dedupe_key', 'instagram_account_id', 'archived_at'].includes(field)))
      throw new ContractError(`Field ${field} is server-managed`);
    // v3.1-d: a template is archived and marked for deletion only through POST /api/whatsapp/templates/organise (audited) and its job.
    if (browser && name === 'message_templates' && ['archived_at', 'archived_by', 'delete_requested_at', 'delete_error'].includes(field))
      throw new ContractError(`Field ${field} is server-managed`);
    // S9: who wrote a template is set only by POST /api/whatsapp/templates/draft and /submit.
    if (browser && name === 'message_templates' && field === 'created_via')
      throw new ContractError(`Field ${field} is server-managed`);
    // S12: a media reply is made only by /api/quick-replies, which checks its file.
    if (browser && name === 'quick_replies' && field === 'kind' && value === 'media')
      throw new ContractError('Media replies are saved through /api/quick-replies');
    // A conversation's channel, Instagram account, website chat widget and Messenger Page are fixed by
    // the inbound pipeline that created it; every send route derives the channel from the row.
    if (browser && name === 'conversations' && ['channel', 'instagram_account_id', 'web_widget_id', 'messenger_page_id'].includes(field))
      throw new ContractError(`Field ${field} is server-managed`);
    // Stage 5: a timed pause (until, by whom) is set only through the pause
    // route and the flow engine (src/lib/inbox/automation-pause.ts), and the
    // Instagram and Messenger subscriptions only through the consent paths
    // (src/lib/contacts/channel-consent.ts), which keep their audit and rules.
    if (browser && name === 'conversations' && ['bot_paused_until', 'bot_paused_by'].includes(field))
      throw new ContractError(`Field ${field} is server-managed`);
    // spam-a: a chat enters and leaves Spam only through POST /api/inbox/spam (audited) and the inbound rules.
    if (browser && name === 'conversations' && ['spam_at', 'spam_reason', 'spam_cleared_at'].includes(field))
      throw new ContractError(`Field ${field} is server-managed`);
    // v3.0-a: a chat is archived and taken out of the archive only through POST /api/conversations/[id]/archive and the
    // bulk route (both audited).
    // Tags too: readable so pickers can leave archived ones out.
    if (browser && (name === 'conversations' || name === 'tags') && field === 'archived_at')
      throw new ContractError(`Field ${field} is server-managed`);
    // v3.4-b: "AI may remove this tag" and when. Saved together, so the reason is checked here and not by a database error.
    if (browser && name === 'tags' && ['ai_may_remove', 'ai_remove_when'].includes(field)) {
      if (!aiContactDetailsEnabled())
        throw new ContractError(`Field ${field} is server-managed`);
      const when = row.ai_remove_when;
      if (field === 'ai_may_remove' ? value === true && typeof when !== 'string'
        : value !== null && (typeof value !== 'string' || value !== value.trim() || !value || value.length > 160 || /[\r\n]/.test(value)))
        throw new ContractError('A tag the AI may remove needs one line of 1 to 160 characters that says when');
    }
    // Who resolved a conversation is set by the database when it resolves
    // (20261119000000, conversation_resolved_by); the trigger also ignores direct writes.
    if (browser && name === 'conversations' && field === 'resolved_by')
      throw new ContractError(`Field ${field} is server-managed`);
    // WhatsApp consent is changed only by STOP/START and the audited consent route
    // (/api/contacts/[id]/consent), so a browser cannot forge an opt-in or its source.
    if (browser && name === 'contacts' && ['instagram_opted_out_at', 'instagram_opted_in_at', 'opted_out_at', 'opt_out_source', 'opted_in_at', 'opt_in_source',
      'messenger_opted_out_at', 'messenger_opted_in_at', 'sms_opted_in_at', 'sms_opted_out_at', 'privacy_consent_at', 'privacy_policy_version'].includes(field))
      throw new ContractError(`Field ${field} is server-managed`);
    // A contact's owner must be a member of the workspace, which PATCH /api/contacts/[id]
    // and the bulk "assign owner" action check (src/lib/contacts/profile.ts, bulk.ts).
    if (browser && name === 'contacts' && field === 'owner_id')
      throw new ContractError(`Field ${field} is server-managed`);
    if (name === 'contacts' && field === 'source' && typeof value === 'string' && value.length > MAX_CONTACT_SOURCE)
      throw new ContractError(`Source is at most ${MAX_CONTACT_SOURCE} characters`);
    // A custom field's type and choices are checked by /api/custom-fields (custom-field-types.ts).
    if (browser && name === 'custom_fields' && ['field_type', 'field_options'].includes(field) && !(operation === 'insert' && field === 'field_type' && value === 'text'))
      throw new ContractError(`Field ${field} is server-managed`);
    // An automation's channel is chosen once by the automation routes (its section)
    // and never changes; the engine matches it against the conversation's channel.
    if (browser && name === 'automations' && field === 'channel')
      throw new ContractError(`Field ${field} is server-managed`);
    // A conversation keeps the number the customer wrote to; replies, number-scoped
    // routing and away messages follow it. Inserts fall back to the
    // conversations_default_number trigger. Other tables set their number through
    // their own routes, so this stays scoped to conversations.
    if (browser && name === 'conversations' && field === 'whatsapp_config_id')
      throw new ContractError(`Field ${field} is server-managed`);
    // What a campaign sends (template, variables, number, schedule, status, kind) is
    // validated by create-campaign.ts and the schedule/resume routes, which check
    // campaigns.send. The dispatcher reads those fields back from the row, so a
    // browser may only save an inert draft and rename a campaign.
    if (browser && name === 'broadcasts') {
      const allowed = operation === 'insert' ? browserBroadcastDraftFields : ['name'];
      if (!allowed.includes(field))
        throw new ContractError(`Field ${field} is server-managed`);
      if (field === 'status' && value !== 'draft')
        throw new ContractError('Campaigns are scheduled and sent through campaign routes');
    }
    // A knowledge document's source link, content hash, fetch time and url are
    // set by the crawler and upload routes (lib/ai/knowledge-sources.ts).
    if (browser && name === 'ai_knowledge_documents' &&
      ['source_id', 'content_hash', 'fetched_at', 'source_url'].includes(field))
      throw new ContractError(`Field ${field} is server-managed`);
    if (field === 'account_id' && value !== context.accountId)
      throw new ContractError(
        'Cross-tenant payload rejected',
        'TENANT_MISMATCH',
        403
      );
    if (field === 'user_id' && browser && value !== context.userId)
      throw new ContractError(
        'Cannot impersonate another user',
        'FORBIDDEN',
        403
      );
    validateValue(column, value);
  }
  if (!Object.keys(row).length)
    throw new ContractError('Empty mutation payload');
  return row;
}
