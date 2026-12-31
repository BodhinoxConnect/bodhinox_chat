import {
  Bell,
  Images,
  Coins,
  CreditCard,
  FileText,
  KeyRound,
  LayoutGrid,
  Inbox,
  Route,
  PlugZap,
  Shield,
  Tags,
  User,
  UserCog,
  UsersRound,
  Zap,
  type LucideIcon,
  Gauge,
  Megaphone,
  Truck,
  AtSign,
  LockKeyhole,
  Target,
  Building2,
  Plug,
  ScrollText,
  Receipt,
  Store,
  ShoppingCart,
  Users,
  SlidersHorizontal,
  MessagesSquare,
  Smartphone,
  ChartColumn,
  MessageSquareReply,
  MessageCircle,
  MessageCircleHeart,
} from 'lucide-react';
import { AiSparkles } from '@/components/ui/ai-sparkles';
import { smsUiEnabled } from '@/lib/sms/config';
import type { Channel } from '@/types';

/**
 * Settings information architecture for the redesigned page.
 *
 * The flat tab strip became a grouped left rail with a new Overview
 * landing. The URL query param stays `?tab=` (deep-linkable, and it
 * keeps the existing links in sidebar.tsx / header.tsx working) — we
 * just map the old values onto the new sections.
 */
export const SETTINGS_SECTIONS = [
  'overview',
  'profile',
  'security',
  'notifications',
  'privacy',
  // Settings redesign: name, time zone, default language and working hours.
  'workspace',
  'whatsapp',
  'instagram',
  // V1.2 website chat (WEBCHAT_ENABLED): hidden unless the channel state carries `webchat`.
  'webchat',
  // v2.3-f Facebook Messenger (MESSENGER_ENABLED): hidden unless the channel state carries `messenger`.
  'messenger',
  // v2.3-a SMS (NEXT_PUBLIC_SMS_ENABLED): hidden while the switch is off, and from viewers.
  'sms',
  'members',
  // v3.2-b custom roles (CUSTOM_ROLES_ENABLED): hidden unless the server offers them.
  'roles',
  'inbox',
  // Inbox › Chat assignment: who gets each chat, what agents see, when automations pause.
  'assignment',
  'media',
  'templates',
  'quick-replies',
  // Settings › Khaga AI: the set-once pages from the Khaga AI page. 'ai' is AI behaviour (the old ?tab=ai link).
  'ai-setup',
  'ai',
  'ai-channels',
  'ai-usage',
  'fields',
  // Stage 5: named conversion events for flows (5F builds the panel).
  'conversion-events',
  'deals',
  'plan',
  // Billing, like ManyChat's: invoices and the GST billing profile have their own pages.
  'invoices',
  'billing-details',
  // Settings redesign: one card grid for the connected tools.
  'integrations',
  'payments',
  'connections',
  'ads',
  'api',
  'audit-log',
  // Settings › Shop: the store settings groups (Store, Selling, Customers, Other), mounted from /commerce/settings.
  'shop-store',
  'shop-selling',
  'shop-customers',
  'shop-other',
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

// Settings opens on General, like ManyChat; the old Overview page is only reachable by its ?tab= link.
export const DEFAULT_SECTION: SettingsSection = 'workspace';

/**
 * Rail grouping (redesign plan, section 9): `you` is the signed-in member's own settings, `workspace` the
 * shared setup (General, Team, Notifications, Currency, billing, Audit log, Media library), then Channels
 * (one entry per channel), Inbox (Working hours, Chat assignment, Quick replies), Khaga AI (setup, behaviour,
 * channels, usage), Shop (the store settings
 * groups) and Connections (Integrations, Payment providers, API and webhooks, Conversion events). `top` is
 * the Overview, which the rail no longer lists.
 */
/** The colour of a section's macOS-style icon tile (a --tile-* variable). */
export type TileTone = 'blue' | 'gray' | 'red' | 'orange' | 'green' | 'purple' | 'pink' | 'indigo' | 'teal' | 'brown';

/** Each section's tile colour, chosen the way System Settings colours its panes. */
export const SECTION_TONE: Record<SettingsSection, TileTone> = {
  overview: 'gray',
  profile: 'blue',
  security: 'red',
  notifications: 'red',
  privacy: 'blue',
  workspace: 'gray',
  whatsapp: 'green',
  instagram: 'pink',
  webchat: 'teal',
  messenger: 'blue',
  sms: 'indigo',
  members: 'blue',
  roles: 'purple',
  inbox: 'indigo',
  assignment: 'orange',
  media: 'pink',
  templates: 'teal',
  'quick-replies': 'orange',
  'ai-setup': 'purple',
  ai: 'pink',
  'ai-channels': 'teal',
  'ai-usage': 'blue',
  fields: 'purple',
  'conversion-events': 'red',
  deals: 'green',
  plan: 'indigo',
  invoices: 'green',
  'billing-details': 'teal',
  integrations: 'purple',
  payments: 'green',
  connections: 'orange',
  ads: 'orange',
  api: 'gray',
  'audit-log': 'indigo',
  'shop-store': 'blue',
  'shop-selling': 'green',
  'shop-customers': 'orange',
  'shop-other': 'purple',
};

export interface SectionMeta {
  id: SettingsSection;
  label: string;
  icon: LucideIcon;
  group: 'top' | 'you' | 'workspace' | 'channels' | 'inbox' | 'khaga' | 'shop' | 'connections';
  /**
   * Shown inside another section rather than as its own rail entry (the
   * redesign's one Channels and one Integrations section). Its `?tab=` still
   * works and opens the parent with this part selected.
   */
  parent?: SettingsSection;
  /**
   * Lives on its own page now. The rail does not list it, selecting it (an Overview tile) goes
   * there, and next.config.ts redirects an old `?tab=` link on the server.
   */
  href?: string;
}

export const SECTION_META: Record<SettingsSection, SectionMeta> = {
  overview: {
    id: 'overview',
    label: 'Overview',
    icon: LayoutGrid,
    group: 'top',
  },
  profile: {
    id: 'profile',
    label: 'Your profile',
    icon: User,
    group: 'you',
  },
  security: {
    id: 'security',
    label: 'Login & security',
    icon: Shield,
    group: 'you',
  },
  notifications: {
    id: 'notifications',
    label: 'Notifications',
    icon: Bell,
    group: 'you',
  },
  privacy: { id: 'privacy', label: 'Privacy & access', icon: LockKeyhole, group: 'you' },
  workspace: { id: 'workspace', label: 'Workspace', icon: Building2, group: 'workspace' },
  whatsapp: {
    id: 'whatsapp',
    label: 'WhatsApp',
    icon: PlugZap,
    group: 'channels',
  },
  instagram: { id: 'instagram', label: 'Instagram', icon: AtSign, group: 'channels' },
  webchat: { id: 'webchat', label: 'Website chat', icon: MessagesSquare, group: 'channels' },
  messenger: { id: 'messenger', label: 'Messenger', icon: MessageCircle, group: 'channels' },
  sms: { id: 'sms', label: 'SMS', icon: Smartphone, group: 'channels' },
  inbox: { id: 'inbox', label: 'Working hours', icon: Inbox, group: 'inbox' },
  assignment: { id: 'assignment', label: 'Chat assignment', icon: Route, group: 'inbox' },
  media: { id: 'media', label: 'Media library', icon: Images, group: 'workspace' },
  // One Templates screen: Campaigns > Templates (/templates).
  templates: {
    id: 'templates',
    label: 'Templates',
    icon: FileText,
    group: 'channels',
    href: '/templates',
  },
  'quick-replies': {
    id: 'quick-replies',
    label: 'Quick replies',
    icon: Zap,
    group: 'inbox',
  },
  'ai-setup': { id: 'ai-setup', label: 'AI setup', icon: AiSparkles, group: 'khaga' },
  ai: { id: 'ai', label: 'AI behaviour', icon: MessageCircleHeart, group: 'khaga' },
  'ai-channels': { id: 'ai-channels', label: 'AI channels', icon: MessageSquareReply, group: 'khaga' },
  'ai-usage': { id: 'ai-usage', label: 'AI usage', icon: ChartColumn, group: 'khaga' },
  // Tags and custom fields live in Contacts; an old ?tab=fields (or tags) link opens Contacts › Tags.
  fields: {
    id: 'fields',
    label: 'Fields & tags',
    icon: Tags,
    group: 'workspace',
    href: '/contacts/tags',
  },
  'conversion-events': { id: 'conversion-events', label: 'Conversion events', icon: Target, group: 'connections' },
  // Currency is a row of General; ?tab=deals opens General there.
  deals: {
    id: 'deals',
    label: 'Currency',
    icon: Coins,
    group: 'workspace',
    parent: 'workspace',
  },
  members: {
    id: 'members',
    label: 'Team',
    icon: UsersRound,
    group: 'workspace',
  },
  roles: { id: 'roles', label: 'Roles', icon: UserCog, group: 'workspace' },
  integrations: { id: 'integrations', label: 'Integrations', icon: Plug, group: 'connections' },
  payments: { id: 'payments', label: 'Payment providers', icon: CreditCard, group: 'connections' },
  connections: { id: 'connections', label: 'Meetings & shipping', icon: Truck, group: 'connections', parent: 'integrations' },
  // The Meta ad account card is one of the Integrations (its connect flow lives only here); ?tab=ads opens it there.
  ads: { id: 'ads', label: 'Ads', icon: Megaphone, group: 'connections', parent: 'integrations' },
  api: { id: 'api', label: 'API & webhooks', icon: KeyRound, group: 'connections' },
  plan: { id: 'plan', label: 'Plan & billing', icon: Gauge, group: 'workspace' },
  // Opened from Plan & billing; each keeps its own page and link.
  invoices: { id: 'invoices', label: 'Invoices', icon: Receipt, group: 'workspace', parent: 'plan' },
  'billing-details': { id: 'billing-details', label: 'Billing details', icon: Building2, group: 'workspace', parent: 'plan' },
  'audit-log': { id: 'audit-log', label: 'Audit log', icon: ScrollText, group: 'workspace' },
  'shop-store': { id: 'shop-store', label: 'Store', icon: Store, group: 'shop' },
  'shop-selling': { id: 'shop-selling', label: 'Selling', icon: ShoppingCart, group: 'shop' },
  'shop-customers': { id: 'shop-customers', label: 'Customers', icon: Users, group: 'shop' },
  'shop-other': { id: 'shop-other', label: 'Other', icon: SlidersHorizontal, group: 'shop' },
};

/** The Shop rail entries and the store settings group each one shows. */
export const SHOP_SECTIONS = {
  'shop-store': 'store',
  'shop-selling': 'selling',
  'shop-customers': 'customers',
  'shop-other': 'other',
} as const satisfies Partial<Record<SettingsSection, string>>;
export type ShopSection = keyof typeof SHOP_SECTIONS;
export function isShopSection(section: string): section is ShopSection {
  return section in SHOP_SECTIONS;
}

/** The rail, top to bottom: each group's heading (`Settings.groups.<group>`) and its entries in order. */
export const RAIL_GROUPS: {
  group: SectionMeta['group'];
  sections: readonly SettingsSection[];
}[] = [
  { group: 'you', sections: ['profile', 'security', 'notifications', 'privacy'] },
  { group: 'workspace', sections: ['workspace', 'members', 'roles', 'plan', 'audit-log', 'media'] },
  { group: 'channels', sections: ['whatsapp', 'instagram', 'webchat', 'messenger', 'sms'] },
  { group: 'inbox', sections: ['inbox', 'assignment', 'quick-replies'] },
  { group: 'khaga', sections: ['ai-setup', 'ai', 'ai-channels', 'ai-usage'] },
  { group: 'shop', sections: ['shop-store', 'shop-selling', 'shop-customers', 'shop-other'] },
  { group: 'connections', sections: ['integrations', 'payments', 'api', 'conversion-events'] },
];

/** The rail entry that shows a section: its parent, or itself. */
export function railSection(section: SettingsSection): SettingsSection {
  return SECTION_META[section].parent ?? section;
}

/** Sections the rail lists (no parented ones, none that live on their own page, not the old Overview). */
export function isRailSection(section: SettingsSection): boolean {
  return section !== 'overview' && !SECTION_META[section].parent && !SECTION_META[section].href;
}

function isSection(value: string | null): value is SettingsSection {
  return !!value && (SETTINGS_SECTIONS as readonly string[]).includes(value);
}

/**
 * Resolve a raw `?tab=` value to a section. Legacy tabs collapse onto their
 * new home: Tags + Custom fields → the merged "Fields & tags" section, the old
 * Appearance page → Your profile (its accent colour lives there now), and the
 * old "All channels" page → WhatsApp (each channel page has its own on/off
 * switch). The permissions table is on Roles with custom roles on, else a tab of Team members.
 * Anything unknown falls back to General.
 */
export function resolveSection(raw: string | null, customRolesOn = false): SettingsSection {
  if (raw === 'tags' || raw === 'custom-fields') return 'fields';
  if (raw === 'appearance') return 'profile';
  if (raw === 'channels') return 'whatsapp';
  if (raw === 'permissions') return customRolesOn ? 'roles' : 'members';
  // Billing notices already sent link to ?tab=billing.
  if (raw === 'billing') return 'plan';
  if (isSection(raw)) return raw;
  return DEFAULT_SECTION;
}

/**
 * Settings tabs hidden while their channel is not enabled for the workspace:
 * WhatsApp's message templates. A channel's own page (?tab=whatsapp,
 * ?tab=instagram) always stays in the rail, because its on/off switch is at
 * the top of that page: a switched-off channel is switched back on there.
 */
export const CHANNEL_SECTIONS: Record<Channel, readonly SettingsSection[]> = {
  whatsapp: ['templates'],
  instagram: [],
};

/**
 * V1.2 website chat: its tab shows only when the channel state carries `webchat` (WEBCHAT_ENABLED on),
 * so it stays hidden while the switch is off and while the state is unknown (fail closed).
 */
export function webchatHidden(state: object | null | undefined): boolean {
  return !(state && (state as { webchat?: unknown }).webchat);
}

/** v2.3-f Messenger: the same, while the channel state carries `messenger` (MESSENGER_ENABLED on and the login configured). */
export function messengerHidden(state: object | null | undefined): boolean {
  return !(state && (state as { messenger?: unknown }).messenger);
}

/** v2.3-a SMS: shown only with NEXT_PUBLIC_SMS_ENABLED, to members who may do something there (useSmsRights: an agent reads the templates; a viewer gets none of it). */
export function smsHidden(allowed: boolean): boolean {
  return !smsUiEnabled() || !allowed;
}

/**
 * The tabs to hide for the workspace's enabled channels. `null` (channel state
 * not loaded, or failed to load) hides nothing, so the page never loses a tab
 * it showed before Stage 1.
 */
export function hiddenSections(enabled: readonly Channel[] | null): ReadonlySet<SettingsSection> {
  if (!enabled) return new Set();
  return new Set(
    (Object.keys(CHANNEL_SECTIONS) as Channel[])
      .filter((channel) => !enabled.includes(channel))
      .flatMap((channel) => CHANNEL_SECTIONS[channel]),
  );
}

/**
 * The section to render for a `?tab=`: a hidden channel tab (an old link to
 * `?tab=templates` while WhatsApp is off) opens the WhatsApp page, whose
 * switch turns the channel on, instead of a page for a channel the workspace
 * does not use.
 */
export function visibleSection(section: SettingsSection, hidden: ReadonlySet<SettingsSection>): SettingsSection {
  if (!hidden.has(section)) return section;
  // The audit log, Roles and the admin-only AI pages are hidden from members who may not read them; they land on General.
  if (section === 'audit-log' || section === 'roles' || section === 'ai' || section === 'ai-usage') return DEFAULT_SECTION;
  // Invoices and billing details are hidden from members; they land on Plan & usage.
  if (section === 'invoices' || section === 'billing-details') return 'plan';
  return 'whatsapp';
}
