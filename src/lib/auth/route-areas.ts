/**
 * Which part of the app an API address belongs to (v3.2-a custom roles). A custom role has a level per area, and
 * session.ts reads the area of each request from here, so a route needs no code of its own.
 *
 * Pure: no server-only imports. EVERY NEW API ROUTE NEEDS A RULE HERE: route-areas.test.ts fails for an address without
 * one, and until it has one a member with a custom role is refused (403).
 */

export const AREAS = [
  'chats', 'contacts', 'shop', 'automation', 'campaigns', 'templates', 'calls', 'appointments', 'deals', 'tasks', 'ads',
  'reports', 'ai', 'channels', 'settings', 'billing',
] as const;
export type Area = (typeof AREAS)[number];

/**
 * own: the member's own account and what every member needs; workspace administration is here too, so its own admin
 *   checks refuse a custom role (it runs with the standing role, never above agent).
 * outside: no workspace member is behind it (webhooks, public pages, sign-in, API keys, the platform console).
 */
export type RouteArea = Area | 'own' | 'outside';

export function isArea(value: unknown): value is Area {
  return typeof value === 'string' && (AREAS as readonly string[]).includes(value);
}

/** Path prefix after /api/ ('*' is any one segment) and its area. The first match wins: exceptions before their prefix. */
export const ROUTE_AREAS: readonly (readonly [prefix: string, area: RouteArea])[] = [
  // Outside: each checks its own signature, secret, API key or platform admin.
  ['auth', 'outside'],
  ['platform', 'outside'],
  ['v1', 'outside'],
  ['public', 'outside'],
  ['hooks', 'outside'],
  ['meta', 'outside'],
  ['support-link', 'outside'],
  // The page's hand-off cookie; the member's role is read again in src/lib/mobile/handoff.ts.
  ['mobile/handoff/complete', 'outside'],
  ['health', 'outside'],
  ['ops/client-error', 'outside'],
  ['automations/cron', 'outside'],
  ['flows/cron', 'outside'],
  ['billing/webhook', 'outside'],
  ['billing/admin', 'outside'],
  ['fulfilment/tracking', 'outside'],
  ['whatsapp/webhook', 'outside'],
  ['whatsapp/forms/endpoint', 'outside'],
  ['payments/payu/webhook', 'outside'],
  ['payments/razorpay/webhook', 'outside'],
  ['integrations/shopify/webhooks', 'outside'],
  ['integrations/woocommerce/cart', 'outside'],
  ['integrations/woocommerce/webhook', 'outside'],
  ['integrations/zoom/webhook', 'outside'],
  ['integrations/sms/webhook', 'outside'],

  // Own account, workspace administration, and routes that check the areas themselves (events, media, search).
  ['account/consent-policy', 'contacts'],
  ['account/consent-settings', 'contacts'],
  ['account/consent-report', 'contacts'],
  ['account/campaign-settings', 'campaigns'],
  ['account/workspace', 'settings'],
  ['account/send-guard', 'settings'],
  ['account/member-alert-defaults', 'settings'],
  ['account/failure-summary', 'settings'],
  ['account/alert-settings/usage', 'billing'],
  ['account', 'own'],
  ['audit-log', 'own'],
  ['teams', 'own'],
  ['notifications', 'own'],
  // Judged by the area of what is connected (handoffRole).
  ['mobile/handoff', 'own'],
  ['presence/conversation', 'chats'],
  ['presence', 'own'],
  ['announcements', 'own'],
  ['support', 'own'],
  ['invitations', 'own'],
  ['events', 'own'],
  ['media/object', 'own'],
  ['media/library', 'own'],
  ['search', 'own'],

  // Parts of other features' addresses.
  ['ai/assist', 'chats'],
  ['ai/translations', 'chats'],
  ['ai/crm-proposals', 'chats'],
  ['ai/assess', 'chats'],
  ['ai/draft', 'chats'],
  ['ai/images', 'chats'],
  ['ai/autoreply', 'chats'],
  ['ai/campaign-assistant', 'campaigns'],
  ['ai/generate-flow', 'automation'],
  ['contacts/*/payments', 'shop'],
  ['instagram/accounts/*/comments', 'automation'],
  ['instagram/accounts/*/comment-rules', 'automation'],
  ['instagram/accounts/*/comment-actions', 'automation'],
  ['instagram/accounts/*/media', 'automation'],
  ['instagram/accounts/*/keyword-suggestions', 'automation'],
  ['instagram/accounts/*/posts', 'automation'],
  ['instagram/ai-comments', 'automation'],
  ['instagram/flows', 'automation'],
  ['instagram/posts', 'automation'],
  ['instagram/wizards', 'automation'],
  ['instagram/consent-settings', 'contacts'],
  ['instagram/message-templates', 'templates'],
  ['webchat/conversations', 'chats'],
  ['whatsapp/send', 'chats'],
  ['whatsapp/send-product', 'chats'],
  ['whatsapp/react', 'chats'],
  ['whatsapp/media', 'chats'],
  ['whatsapp/broadcast', 'campaigns'],
  ['whatsapp/forms', 'automation'],
  // The member's own stars and last used ones in the chat's template picker.
  ['whatsapp/templates/state', 'chats'],
  ['whatsapp/templates', 'templates'],
  // v2.3-a: sending an SMS and the list of sent ones; the connection and the sender names are channels, below.
  ['sms/test', 'chats'],
  ['sms/messages', 'chats'],
  ['sms/templates', 'templates'],
  ['whatsapp/numbers/*/calling', 'calls'],
  ['integrations/commerce-rules', 'shop'],
  ['integrations/couriers', 'shop'],
  ['integrations/shiprocket', 'shop'],
  ['integrations/shopify', 'shop'],
  ['integrations/woocommerce', 'shop'],
  ['integrations/google-calendar', 'appointments'],
  ['integrations/zoom', 'appointments'],

  ['inbox', 'chats'],
  ['conversations', 'chats'],
  ['quick-replies', 'chats'],
  ['chat-links', 'chats'],
  ['chat-exports', 'chats'],
  ['needs-review', 'chats'],
  ['contacts', 'contacts'],
  ['lists', 'contacts'],
  ['segments', 'contacts'],
  ['custom-fields', 'contacts'],
  ['audience', 'contacts'],
  ['workspace-attributes', 'contacts'],
  ['commerce', 'shop'],
  ['payments', 'shop'],
  ['automations', 'automation'],
  ['flows', 'automation'],
  ['sequences', 'automation'],
  ['web-forms', 'automation'],
  ['broadcasts', 'campaigns'],
  ['calls', 'calls'],
  ['appointments', 'appointments'],
  ['deals', 'deals'],
  ['pipelines', 'deals'],
  ['tasks', 'tasks'],
  ['tickets', 'tasks'],
  ['meta-ads', 'ads'],
  ['analytics', 'reports'],
  ['reports', 'reports'],
  ['dashboard', 'reports'],
  ['ai', 'ai'],
  ['whatsapp', 'channels'],
  ['instagram', 'channels'],
  ['messenger', 'channels'],
  ['webchat', 'channels'],
  ['sms', 'channels'],
  ['integrations', 'settings'],
  ['billing', 'billing'],
];

/** The tables a browser may ask /api/crm for (src/lib/data/contracts.ts, `browser`). */
export const TABLE_AREAS: Readonly<Record<string, RouteArea>> = {
  accounts: 'own',
  profiles: 'own',
  member_presence: 'own',
  notifications: 'own',
  contacts: 'contacts',
  tags: 'contacts',
  contact_tags: 'contacts',
  custom_fields: 'contacts',
  contact_custom_values: 'contacts',
  contact_notes: 'contacts',
  conversations: 'chats',
  messages: 'chats',
  message_reactions: 'chats',
  quick_replies: 'chats',
  whatsapp_config: 'channels',
  message_templates: 'templates',
  pipelines: 'deals',
  pipeline_stages: 'deals',
  deals: 'deals',
  broadcasts: 'campaigns',
  broadcast_recipients: 'campaigns',
  automations: 'automation',
  automation_steps: 'automation',
  automation_logs: 'automation',
  automation_pending_executions: 'automation',
  flows: 'automation',
  flow_nodes: 'automation',
  flow_runs: 'automation',
  flow_run_events: 'automation',
  ai_configs: 'ai',
  ai_knowledge_documents: 'ai',
  ai_usage_log: 'ai',
};

/** The browser operations of /api/crm/actions, by address (src/lib/repositories/rpc-contracts.ts, `browser`). */
export const OPERATION_AREAS: Readonly<Record<string, RouteArea>> = {
  'conversation-mark-read': 'chats',
  'media-retention': 'channels',
  'contacts-by-tags': 'contacts',
  'presence-heartbeat': 'own',
};

/** The area of each live-update table /api/events can send (its other tables are in TABLE_AREAS). */
const EVENT_ONLY_TABLES: Readonly<Record<string, RouteArea>> = { conversation_notes: 'chats' };

const known = (map: Readonly<Record<string, RouteArea>>, key: string): RouteArea | null =>
  Object.hasOwn(map, key) ? map[key] : null;

/** The area of a table, or null for one nobody listed (refused for a custom role). */
export const tableArea = (table: string): RouteArea | null => known(TABLE_AREAS, table) ?? known(EVENT_ONLY_TABLES, table);

const rules = ROUTE_AREAS.map(([prefix, area]) => ({ prefix: prefix.split('/'), area }));

/** Index of the rule that decides this address, for the test that finds rules that match nothing. */
export function routeRuleIndex(segments: readonly string[]): number {
  return rules.findIndex(({ prefix }) =>
    prefix.length <= segments.length && prefix.every((part, i) => part === '*' || part === segments[i]));
}

/**
 * The area of a request address: 'page' for anything that is not an API address, null for an API address nobody listed.
 * Each segment is decoded the way the router decodes it, so "%73end" cannot pass as an address with another area; an
 * empty or broken segment is unknown.
 */
export function areaOfPath(pathname: string): RouteArea | 'page' | null {
  const [, root, ...raw] = pathname.split('/');
  let segments: string[];
  try {
    if (decodeURIComponent(root ?? '') !== 'api') return root || !raw.length ? 'page' : null;
    segments = raw.map(decodeURIComponent);
  } catch {
    return null;
  }
  if (segments.at(-1) === '') segments.pop();
  if (!segments.length || segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
  if (segments[0] === 'crm') {
    if (segments.length === 2) return tableArea(segments[1].replaceAll('-', '_'));
    return segments.length === 3 && segments[1] === 'actions' ? known(OPERATION_AREAS, segments[2]) : null;
  }
  const index = routeRuleIndex(segments);
  return index < 0 ? null : rules[index].area;
}
