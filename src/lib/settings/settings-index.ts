/**
 * A static index of the settings: every section and the individual settings
 * people look for, with English titles, search keywords and a link. The
 * settings search box filters it in the browser; it is a plain list so the
 * app-wide search can reuse it. On-screen titles come from the
 * SettingsSearch.entries.<id> messages (the `title` here is the English one).
 *
 * `section` is the settings `?tab=` the entry opens; `anchor` is the element id scrolled to inside it. An
 * entry with no section links to a settings screen outside Settings (`href`):
 * AI knowledge, booking settings, custom fields. A section that lives
 * on its own page (Templates, Fields & tags) links there.
 */
import { SECTION_META, type SettingsSection } from '@/components/settings/settings-sections';

/** A settings `?tab=`: the shared sections plus the admin-only Needs review. */
export type SettingsIndexSection = SettingsSection | 'needs-review';

export interface SettingsIndexEntry {
  id: string;
  title: string;
  keywords: readonly string[];
  href: string;
  section?: SettingsIndexSection;
  anchor?: string;
  /** A whole section, or one setting inside a section. */
  kind: 'section' | 'setting';
  /** Only listed for members who can edit settings, or manage members. The screen itself still checks. */
  requires?: 'edit-settings' | 'manage-members';
}

const tab = (section: SettingsIndexSection, anchor?: string) => `/settings?tab=${section}${anchor ? `#${anchor}` : ''}`;

/** A section's own page when it moved out of Settings, else its `?tab=`. */
const sectionHref = (id: SettingsIndexSection) => (id in SECTION_META ? SECTION_META[id as SettingsSection].href : undefined) ?? tab(id);

function section(id: SettingsIndexSection, title: string, keywords: string[], requires?: SettingsIndexEntry['requires']): SettingsIndexEntry {
  return { id, title, keywords, href: sectionHref(id), section: id, kind: 'section', ...(requires ? { requires } : {}) };
}

/** A settings screen outside Settings. */
function screen(id: string, title: string, href: string, keywords: string[], requires?: SettingsIndexEntry['requires']): SettingsIndexEntry {
  return { id, title, keywords, href, kind: 'setting', ...(requires ? { requires } : {}) };
}

function setting(id: string, title: string, section: SettingsIndexSection, keywords: string[], anchor?: string): SettingsIndexEntry {
  return { id, title, keywords, href: tab(section, anchor), section, anchor, kind: 'setting' };
}

export const SETTINGS_INDEX: readonly SettingsIndexEntry[] = [
  section('overview', 'Overview', ['setup', 'status', 'checklist']),
  section('profile', 'Your profile', ['name', 'avatar', 'photo', 'me']),
  setting('language', 'Language', 'profile', ['locale', 'translation', 'english', 'spanish', 'korean', 'portuguese', 'email language']),
  setting('accent-color', 'Accent color', 'profile', ['theme', 'appearance', 'color', 'colour', 'accent']),
  setting('customer-name', 'Name customers see', 'profile', ['name', 'signature', 'whatsapp', 'agent name', 'customers'], 'customer-name'),
  section('security', 'Login & security', ['password', 'two-factor', '2fa', 'mfa', 'sessions', 'devices', 'email address']),
  setting('password', 'Change password', 'security', ['password', 'reset', 'login']),
  setting('two-factor', 'Two-factor authentication', 'security', ['2fa', 'mfa', 'authenticator', 'code']),
  section('notifications', 'Notifications', ['alerts', 'email digest', 'push', 'browser', 'bell']),
  setting('quiet-hours', 'Quiet hours', 'notifications', ['do not disturb', 'dnd', 'night', 'mute']),
  section('privacy', 'Privacy & access', ['mask phone numbers', 'data', 'export', 'delete', 'gdpr']),
  section('workspace', 'General', ['workspace', 'name', 'time zone', 'timezone', 'default language', 'business', 'leave workspace', 'delete workspace', 'clone', 'template']),
  setting('workspace-language', 'Default language', 'workspace', ['locale', 'language', 'team language']),
  setting('time-zone', 'Time zone', 'workspace', ['timezone', 'clock', 'region']),
  setting('workspace-attributes', 'Workspace attributes', 'api', ['variables', 'workspace key', 'secret', 'automation text', 'attributes'], 'workspace-attributes'),
  section('whatsapp', 'WhatsApp', ['phone number', 'waba', 'meta', 'business account', 'cloud api', 'channels', 'turn on', 'turn off']),
  setting('whatsapp-numbers', 'Phone numbers', 'whatsapp', ['number', 'sender', 'phone', 'display name']),
  setting('consent-keywords', 'Opt-out keywords', 'whatsapp', ['stop', 'start', 'unsubscribe', 'opt out', 'opt in', 'resubscribe', 'confirmation', 'keywords', 'consent history'], 'consent-keywords'),
  // On the WhatsApp page's Advanced tab; search opens that tab before it scrolls.
  setting('consent-policy', 'Opt-out strength and privacy wording', 'whatsapp', ['opt-out strength', 'privacy version', 'privacy wording', 'marketing only', 'stop everything'], 'consent-policy'),
  setting('send-guard', 'Quiet hours and marketing limit', 'whatsapp', ['quiet hours', 'night', 'frequency', 'marketing limit', 'do not disturb'], 'send-guard'),
  section('instagram', 'Instagram', ['dm', 'comments', 'meta', 'ig', 'channels', 'turn on', 'turn off']),
  // Website chat (WEBCHAT_ENABLED): the settings page hides the section, and so this entry, while the switch is off.
  section('webchat', 'Website chat', ['web chat', 'live chat', 'widget', 'website', 'embed']),
  // Messenger (MESSENGER_ENABLED): hidden by the settings page in the same way.
  section('messenger', 'Messenger', ['facebook', 'facebook page', 'fb', 'page', 'meta', 'channels', 'connect']),
  // SMS (NEXT_PUBLIC_SMS_ENABLED): hidden by the settings page in the same way.
  section('sms', 'SMS', ['text message', 'dlt', 'exotel', 'sender', 'header', 'entity id', 'template']),
  section('members', 'Team', ['team members', 'users', 'invite', 'roles', 'admin', 'agent', 'seats', 'teams']),
  // Custom roles (CUSTOM_ROLES_ENABLED): the settings page hides the section, and so this entry, while the switch is off.
  section('roles', 'Roles', ['custom role', 'permissions', 'access', 'billing admin', 'features'], 'manage-members'),
  setting('invite', 'Invite a teammate', 'members', ['add user', 'invite link', 'staff']),
  // Inbox › Working hours is the 'inbox' section (?tab=inbox); its entry is the section itself.
  section('inbox', 'Working hours', ['business hours', 'office hours', 'schedule', 'open', 'closed', 'inbox', 'conversations', 'auto resolve']),
  setting('away-message', 'Away message', 'inbox', ['out of office', 'after hours', 'auto reply', 'closed message'], 'away-message'),
  // A04: hidden like the cards below while the server does not offer it.
  setting('wait-reply', 'Holding reply', 'inbox', ['waiting', 'no answer', 'auto reply', 'automatic reply', 'delay', 'nobody online'], 'wait-reply'),
  setting('reply-target', 'Reply-time target', 'inbox', ['sla', 'first reply', 'response time', 'reply time'], 'reply-target'),
  section('assignment', 'Chat assignment', ['assign', 'inbox', 'who gets each chat', 'distribution']),
  setting('routing', 'Routing rules', 'assignment', ['assign', 'round robin', 'distribution', 'route'], 'routing'),
  setting('automation-pause', 'Pause automations', 'assignment', ['bot', 'pause', 'human takeover'], 'automation-pause'),
  setting('handoff-reminder', 'Reminder for chats waiting for a person', 'assignment', ['handoff', 'unassigned', 'ai handover', 'reminder'], 'handoff-reminder'),
  setting('assignment-mode', 'Assignment mode', 'assignment', ['assign', 'auto assign', 'manual'], 'assignment'),
  // A03: hidden in the same way while the server does not offer the team tools (and 'customer-name' below).
  setting('route-to-owner', "Send new chats to the contact's owner", 'assignment', ['contact owner', 'account manager', 'assign', 'routing', 'calls'], 'assignment'),
  setting('agent-name', 'Agent name', 'assignment', ['agent name', 'signature', 'customers', 'whatsapp', 'show name'], 'agent-name'),
  // A04: the settings page hides these three, and so their search results, while the server does not offer the cards.
  setting('inbox-rules', 'Inbox rules', 'assignment', ['label', 'archive', 'ignore', 'sender', 'topic', 'mute', 'conditions'], 'inbox-rules'),
  setting('close-reasons', 'Closing reasons', 'assignment', ['close', 'resolve', 'reason', 'why', 'compulsory', 'outcome'], 'close-reasons'),
  setting('quiet-messages', 'Quiet Instagram messages', 'assignment', ['instagram', 'story', 'mention', 'emoji', 'shared post', 'reel', 'reaction'], 'quiet-messages'),
  setting('visibility', 'Agent visibility', 'assignment', ['see all chats', 'own chats', 'privacy'], 'visibility'),
  section('media', 'Media library', ['images', 'files', 'uploads', 'pictures', 'video']),
  section('templates', 'Templates', ['message templates', 'hsm', 'approval', 'whatsapp templates']),
  section('quick-replies', 'Quick replies', ['canned responses', 'saved replies', 'shortcuts', 'snippets']),
  section('fields', 'Tags', ['custom fields', 'tags', 'labels', 'fields & tags']),
  section('conversion-events', 'Conversion events', ['goals', 'tracking', 'flows', 'purchase']),
  section('deals', 'Currency', ['pipeline', 'currency', 'money', 'leads', 'deals']),
  screen('contact-fields', 'Contact fields', '/contacts/fields', ['custom fields', 'contacts', 'attributes', 'properties']),
  section('ai-setup', 'AI setup', ['khaga', 'ai provider', 'openai', 'anthropic', 'gpt', 'claude', 'gemini', 'api key', 'model', 'test connection', 'business', 'greeting', 'handoff']),
  section('ai', 'AI behaviour', ['khaga', 'ai assistant', 'bot', 'features', 'suggested replies', 'summaries', 'translate', 'token limit', 'holding message', 'instagram goals'], 'edit-settings'),
  screen('ai-knowledge', 'AI knowledge', '/agents?tab=knowledge', ['knowledge base', 'faq', 'documents', 'website', 'sources'], 'edit-settings'),
  section('ai-channels', 'AI channels', ['khaga', 'where the ai answers', 'auto reply', 'whatsapp numbers', 'instagram accounts', 'agents']),
  section('ai-usage', 'AI usage', ['khaga', 'tokens', 'credits', 'budget', 'csv'], 'edit-settings'),
  screen('ai-activity', 'AI activity', '/agents?tab=activity', ['activity', 'learnings', 'quality', 'log'], 'edit-settings'),
  screen('store-settings', 'Store settings', tab('shop-store'), ['shop', 'store', 'checkout', 'shipping', 'delivery', 'tax', 'commerce']),
  section('shop-store', 'Store', ['shop', 'store name', 'currency', 'tax', 'invoices', 'gst']),
  section('shop-selling', 'Selling', ['checkout', 'payments', 'cash on delivery', 'cod', 'shipping', 'delivery', 'discounts', 'coupons', 'price rules']),
  section('shop-customers', 'Customers', ['buyers', 'accounts', 'order messages', 'notifications', 'marketing', 'cart recovery', 'referrals']),
  section('shop-other', 'Other', ['advanced', 'store', 'shop']),
  screen('booking-settings', 'Booking settings', '/appointments?tab=settings', ['appointments', 'booking link', 'calendar', 'reminders', 'availability']),
  section('integrations', 'Integrations', ['apps', 'connect', 'shopify', 'woocommerce', 'zoom', 'google']),
  section('payments', 'Payment providers', ['razorpay', 'stripe', 'upi', 'payment links', 'payments']),
  section('connections', 'Meetings & shipping', ['zoom', 'google meet', 'shiprocket', 'delivery', 'courier']),
  section('ads', 'Meta ads', ['meta ads', 'facebook ads', 'ad account', 'click to whatsapp', 'conversions api', 'capi']),
  section('api', 'API & webhooks', ['api keys', 'developer', 'webhook', 'integration', 'token']),
  setting('webhooks', 'Webhooks', 'api', ['callback', 'events', 'endpoint'], 'webhooks'),
  section('plan', 'Plan & usage', ['billing', 'subscription', 'upgrade', 'limits', 'usage', 'rate card']),
  section('invoices', 'Invoices', ['invoice', 'bill', 'receipt', 'tax invoice', 'gst invoice'], 'manage-members'),
  section('billing-details', 'Billing details', ['gst', 'gstin', 'billing address', 'company name', 'tax'], 'manage-members'),
  section('audit-log', 'Audit log', ['history', 'security', 'who changed', 'events'], 'manage-members'),
  section('needs-review', 'Needs review', ['uncertain', 'failed sends', 'reconcile', 'outcome unknown', 'check sends'], 'manage-members'),
];

/**
 * The "Related" links a section shows: entry ids from SETTINGS_INDEX. Sections
 * not listed show none.
 */
export const RELATED_SETTINGS: Partial<Record<SettingsIndexSection, readonly string[]>> = {
  overview: ['workspace', 'whatsapp', 'members'],
  instagram: ['whatsapp', 'quick-replies'],
  media: ['templates', 'quick-replies'],
  'conversion-events': ['ads', 'integrations'],
  payments: ['integrations', 'shop-selling', 'plan'],
  connections: ['integrations', 'booking-settings'],
  ads: ['integrations', 'conversion-events'],
  'shop-store': ['shop-selling', 'payments', 'deals'],
  'shop-selling': ['payments', 'shop-store', 'connections'],
  'shop-customers': ['shop-selling', 'whatsapp'],
  'shop-other': ['shop-store', 'api'],
  'audit-log': ['members', 'security', 'needs-review'],
  'needs-review': ['audit-log', 'inbox'],
  inbox: ['away-message', 'reply-target', 'assignment', 'quick-replies'],
  assignment: ['routing', 'assignment-mode', 'visibility', 'automation-pause'],
  whatsapp: ['templates', 'whatsapp-numbers', 'instagram'],
  webchat: ['whatsapp', 'instagram'],
  messenger: ['instagram', 'whatsapp'],
  sms: ['whatsapp', 'needs-review'],
  templates: ['whatsapp', 'quick-replies', 'media'],
  'quick-replies': ['inbox', 'templates', 'media'],
  ai: ['ai-channels', 'ai-knowledge', 'ai-usage', 'ai-setup'],
  'ai-setup': ['ai-knowledge', 'ai-channels', 'ai'],
  'ai-channels': ['ai-setup', 'whatsapp', 'instagram'],
  'ai-usage': ['ai', 'plan', 'ai-activity'],
  members: ['inbox', 'audit-log', 'notifications'],
  roles: ['members', 'audit-log'],
  notifications: ['quiet-hours', 'profile', 'members'],
  profile: ['language', 'accent-color', 'security'],
  workspace: ['inbox', 'members', 'deals'],
  integrations: ['payments', 'connections', 'api'],
  api: ['webhooks', 'workspace-attributes', 'integrations', 'audit-log'],
  plan: ['invoices', 'billing-details', 'members'],
  invoices: ['billing-details', 'plan'],
  'billing-details': ['invoices', 'plan'],
  fields: ['contact-fields', 'conversion-events', 'deals'],
  deals: ['workspace', 'payments'],
  security: ['privacy', 'audit-log'],
  privacy: ['security', 'members'],
};

const byId = new Map(SETTINGS_INDEX.map((entry) => [entry.id, entry]));

/** The related entries for a section, in order, dropping any the viewer cannot open. */
export function relatedSettings(section: SettingsIndexSection, canOpen: (entry: SettingsIndexEntry) => boolean = () => true): SettingsIndexEntry[] {
  return (RELATED_SETTINGS[section] ?? []).map((id) => byId.get(id)).filter((e): e is SettingsIndexEntry => !!e && canOpen(e));
}

const fold = (value: string) => value.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

/**
 * Entries matching a query, best first: a title that starts with the query,
 * then a title word that does, then a keyword or the title containing it.
 * Every word of the query must match somewhere. `label` gives the on-screen
 * (translated) title so it is searched too.
 */
export function searchSettings(
  query: string,
  options: { entries?: readonly SettingsIndexEntry[]; label?: (entry: SettingsIndexEntry) => string; limit?: number } = {},
): SettingsIndexEntry[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const { entries = SETTINGS_INDEX, label, limit = 8 } = options;
  const scored: { entry: SettingsIndexEntry; score: number; order: number }[] = [];
  entries.forEach((entry, order) => {
    const titles = [fold(entry.title), ...(label ? [fold(label(entry))] : [])];
    const keywords = entry.keywords.map(fold);
    const phrase = words.join(' ');
    let score = 0;
    for (const word of words) {
      const hit = titles.some((t) => t.includes(word)) || keywords.some((k) => k.includes(word));
      if (!hit) return;
    }
    if (titles.some((t) => t.startsWith(phrase))) score += 100;
    else if (titles.some((t) => t.split(/[\s&/-]+/).some((w) => w.startsWith(words[0])))) score += 50;
    if (keywords.some((k) => k === phrase || k.startsWith(phrase))) score += 20;
    if (entry.kind === 'section') score += 5;
    scored.push({ entry, score, order });
  });
  return scored.sort((a, b) => b.score - a.score || a.order - b.order).slice(0, limit).map((s) => s.entry);
}
