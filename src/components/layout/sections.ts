// The navigation: the sidebar's sections, each section's pages as tabs above the page, and the
// header breadcrumb. Pure: no React. Every existing page keeps its URL; this only groups them.
import { ALL_INBOXES_PATH, channelPath, type InstagramTool } from '@/lib/channels/routes';
import type { Feature } from '@/lib/billing/entitlements-catalogue';
import type { Channel } from '@/types';
import { callingPublicEnabled } from '@/lib/whatsapp/calling/flag';

export type SectionId =
  | 'home' | 'inbox' | 'contacts' | 'automation' | 'campaigns' | 'ads' | 'ai'
  | 'sales' | 'orders' | 'products' | 'store' | 'analytics' | 'settings';

export interface SectionTab {
  href: string;
  /** Key in the Sidebar namespace. */
  labelKey: string;
  /** Names the channel when a section has one tab per channel ("Rules · Instagram"). */
  channel?: Channel;
  /** Shown under the "More" tab instead of in the row, so a section shows four tabs plus More (the UI pattern). */
  more?: boolean;
}

export interface Section {
  id: SectionId;
  href: string;
  /** Key in the Sidebar namespace. */
  labelKey: string;
  tabs: SectionTab[];
  /** The page is a full-bleed frame (Contacts): below lg the tab row above it brings its own padding. */
  framed?: boolean;
  /** From lg the tabs are a left list inside the page (Contacts, like the Inbox), so the header shows no tab row. */
  railTabs?: boolean;
  /** The unread badge: one channel's conversations, or every channel's. */
  unread?: Channel | 'all';
}

/** Automation › Basic: each channel's always-on replies. */
export const AUTOMATION_BASIC_PATH = '/automation/basic';
/** Automation's other tabs, as ManyChat lays them out: every keyword, sequences, rules. */
export const AUTOMATION_KEYWORDS_PATH = '/automation/keywords';
export const AUTOMATION_SEQUENCES_PATH = '/automation/sequences';
export const AUTOMATION_RULES_PATH = '/automation/rules';

/** What a workspace has beside its channels; each absent part stays out of the nav. */
export interface NavOptions {
  allView?: boolean;
  tasks?: boolean;
  tickets?: boolean;
  sales?: boolean;
  spend?: boolean;
  /** v3.3-d: Instagram posting is on, or posts exist (useInstagramPostsVisible). Only with Instagram enabled. */
  posts?: boolean;
}

/** No section has more tabs than this. The row shows four; the rest sit under More. */
export const MAX_TABS = 9;

/** The channels the nav shows. With none known (still loading, or a load failed) the no-row default: WhatsApp. */
export function navChannels(enabled: readonly Channel[] | null | undefined): Channel[] {
  const channels = (['whatsapp', 'instagram'] as const).filter((channel) => enabled?.includes(channel));
  return channels.length ? channels : ['whatsapp'];
}

// A tab whose link carries a query never claims a path: otherwise every page under it would count
// as that tab (Templates used to live at /settings?tab=templates; it is /templates now).
const under = (pathname: string, href: string) =>
  !href.includes('?') && (pathname === href || pathname.startsWith(`${href}/`));

/**
 * The sections for a workspace's enabled channels, in sidebar order (Settings last). `allView`
 * (allViewInUse: website chat or Messenger): their chats are listed only in the All view, so
 * Inbox links there even with one channel enabled. `tasks` (v1.3-h, its switch is on): Leads has a Tasks tab. `tickets` (v2.2-e): and a Tickets tab.
 * `sales` (backlog 319, its switch is on): Analytics has a Sales tab.
 * `spend` (backlog 321, its switch is on and the member may see it): Analytics has a Spend tab.
 * `posts` (v3.3-d): Automation has Instagram's Posts under More.
 */
export function buildSections(enabled: readonly Channel[] | null | undefined, opts?: NavOptions): Section[] {
  const channels = navChannels(enabled);
  const both = channels.length > 1 || opts?.allView === true;
  const sections: Section[] = [
    { id: 'home', href: '/dashboard', labelKey: 'home', tabs: [] },
    both
      ? { id: 'inbox', href: ALL_INBOXES_PATH, labelKey: 'inbox', tabs: [], unread: 'all' }
      : { id: 'inbox', href: channelPath(channels[0], 'inbox'), labelKey: 'inbox', tabs: [], unread: channels[0] },
    {
      // Four tabs and More, like every section; Find duplicates (admins) is in All contacts' menu.
      id: 'contacts', href: '/contacts', labelKey: 'contacts', framed: true, railTabs: true,
      tabs: [
        { href: '/contacts', labelKey: 'people' },
        { href: '/contacts/segments', labelKey: 'segments' },
        { href: '/contacts/lists', labelKey: 'lists' },
        { href: '/contacts/tags', labelKey: 'tags' },
        { href: '/contacts/fields', labelKey: 'customFields', more: true },
        ...(callingPublicEnabled() ? [{ href: '/contacts/calls', labelKey: 'callHistory', more: true }] : []),
      ],
    },
    {
      id: 'automation', href: '/automation', labelKey: 'automation',
      // Automations, Always-on replies and Keywords, both channels in each; Sequences and Rules
      // under More. The per-channel pages keep their URLs and open under the tab they belong to.
      tabs: [
        { href: '/automation', labelKey: 'automations' },
        { href: AUTOMATION_BASIC_PATH, labelKey: 'alwaysOn' },
        { href: AUTOMATION_KEYWORDS_PATH, labelKey: 'keywords' },
        { href: AUTOMATION_SEQUENCES_PATH, labelKey: 'sequences', more: true },
        { href: AUTOMATION_RULES_PATH, labelKey: 'rules', more: true },
        ...(opts?.posts && channels.includes('instagram')
          ? [{ href: channelPath('instagram', 'posts'), labelKey: 'posts', channel: 'instagram' as const, more: true }] : []),
      ],
    },
  ];
  if (channels.includes('whatsapp')) {
    sections.push({
      id: 'campaigns', href: channelPath('whatsapp', 'broadcasts'), labelKey: 'campaigns',
      tabs: [
        { href: channelPath('whatsapp', 'broadcasts'), labelKey: 'allCampaigns' },
        { href: channelPath('whatsapp', 'templates'), labelKey: 'templates' },
        { href: channelPath('whatsapp', 'forms'), labelKey: 'forms' },
      ],
    });
    // Its views are the page's own side menu (ads-rail.tsx), so no tabs here.
    sections.push({ id: 'ads', href: channelPath('whatsapp', 'ads'), labelKey: 'ads', tabs: [] });
  }
  sections.push(
    { id: 'ai', href: '/agents', labelKey: 'ai', tabs: [] },
    {
      // Leads (the id stays 'sales'): the people who may buy, and the work around them.
      id: 'sales', href: '/pipelines', labelKey: 'leads',
      tabs: [
        { href: '/pipelines', labelKey: 'pipelines' },
        { href: '/appointments', labelKey: 'appointments' },
        ...(opts?.tasks ? [{ href: '/tasks', labelKey: 'tasks' }] : []),
        ...(opts?.tickets ? [{ href: '/tickets', labelKey: 'tickets' }] : []),
      ],
    },
    {
      // Orders and the money they bring, beside Products and the online store (Shopify's way).
      id: 'orders', href: '/commerce/orders', labelKey: 'orders',
      tabs: [
        { href: '/commerce/orders', labelKey: 'orders' },
        { href: '/commerce/orders/customers', labelKey: 'shopCustomers', more: true },
        { href: '/commerce/orders/abandoned', labelKey: 'abandonedCarts', more: true },
        { href: '/commerce/payments', labelKey: 'payments' },
      ],
    },
    {
      id: 'products', href: '/commerce/catalogue', labelKey: 'productsSection',
      tabs: [
        { href: '/commerce/catalogue', labelKey: 'allProducts' },
        { href: '/commerce/products', labelKey: 'whatsappSync', more: true },
      ],
    },
    {
      id: 'store', href: '/commerce/store', labelKey: 'onlineStore',
      tabs: [
        { href: '/commerce/store', labelKey: 'store' },
        { href: '/commerce/store/discounts', labelKey: 'discounts' },
        { href: '/commerce/store/posts', labelKey: 'shopBlog' },
        { href: '/commerce/reviews', labelKey: 'reviews' },
        { href: '/commerce/store/files', labelKey: 'shopFiles', more: true },
        { href: '/commerce/settings', labelKey: 'storeSettings', more: true },
      ],
    },
    {
      // Every number in one place: the shop's reports sit here too.
      id: 'analytics', href: '/analytics', labelKey: 'analytics',
      tabs: [
        { href: '/analytics', labelKey: 'analyticsOverview' },
        { href: '/analytics/custom', labelKey: 'analyticsCustom' },
        { href: '/analytics/conversations', labelKey: 'analyticsConversations' },
        { href: '/commerce/insights', labelKey: 'store' },
        { href: '/analytics/campaigns', labelKey: 'campaignResults', more: true },
        { href: '/analytics/team', labelKey: 'analyticsTeam', more: true },
        ...(opts?.sales ? [{ href: '/analytics/sales', labelKey: 'sales', more: true }] : []),
        ...(opts?.spend ? [{ href: '/analytics/spend', labelKey: 'analyticsSpend', more: true }] : []),
        { href: '/reports', labelKey: 'reports', more: true },
      ],
    },
    { id: 'settings', href: '/settings', labelKey: 'settings', tabs: [] },
  );
  return sections;
}

/**
 * The sections a member with a custom role may open (v3.2-a): a closed page's tab is left out, and a section with an
 * open tab left starts at that one (Leads without deals opens Tasks). `isOpen` comes from useAreaAccess.
 */
export function openSections(sections: Section[], isOpen: (href: string) => boolean): Section[] {
  return sections.flatMap((section) => {
    const tabs = section.tabs.filter((tab) => isOpen(tab.href));
    const href = isOpen(section.href) ? section.href : tabs[0]?.href;
    return href ? [{ ...section, href, tabs }] : [];
  });
}

/** The sidebar's quiet groups (Settings sits apart at the bottom). A null label is the unlabelled top group. */
const SIDEBAR_GROUPS: { labelKey: string | null; ids: SectionId[] }[] = [
  { labelKey: null, ids: ['home', 'inbox', 'contacts'] },
  { labelKey: 'groupGrow', ids: ['campaigns', 'ads', 'automation', 'ai'] },
  { labelKey: 'groupSell', ids: ['sales', 'orders', 'products', 'store'] },
  { labelKey: 'groupInsights', ids: ['analytics'] },
];

export function sidebarGroups(sections: readonly Section[]): { labelKey: string | null; sections: Section[] }[] {
  return SIDEBAR_GROUPS
    // In the group's own order (Campaigns before Automation), whatever order the sections were built in.
    .map((group) => ({ labelKey: group.labelKey, sections: group.ids.flatMap((id) => sections.filter((s) => s.id === id)) }))
    .filter((group) => group.sections.length > 0);
}

/** The section a path belongs to, or null (a page outside every section, such as Notifications). */
export function sectionFor(pathname: string, sections: readonly Section[]): Section | null {
  // Channel inboxes belong to Inbox; every other channel page (flows, rules, Instagram tools) to Automation.
  if (/^\/(whatsapp|instagram)\/inbox(\/|$)/.test(pathname) || under(pathname, ALL_INBOXES_PATH)) {
    return sections.find((s) => s.id === 'inbox') ?? null;
  }
  if (/^\/(flows|automations)(\/|$)/.test(pathname) || /^\/instagram(\/|$)/.test(pathname) || /^\/whatsapp\/(flows|automations|sequences)(\/|$)/.test(pathname)) {
    return sections.find((s) => s.id === 'automation') ?? null;
  }
  return sections.find((s) => under(pathname, s.href) || s.tabs.some((tab) => under(pathname, tab.href))) ?? null;
}

/** The tab a path shows, preferring the longest matching tab (so /automation does not win over a channel's rules). */
export function activeTab(pathname: string, section: Section): SectionTab | null {
  const matching = section.tabs.filter((tab) => under(pathname, tab.href));
  if (matching.length) return matching.sort((a, b) => b.href.length - a.href.length)[0];
  const tabAt = (href: string) => section.tabs.find((tab) => tab.href === href) ?? null;
  // Rules (the old channel-less URLs too) sit under Rules, sequences under Sequences.
  if (/^\/((whatsapp|instagram)\/)?automations(\/|$)/.test(pathname)) return tabAt(AUTOMATION_RULES_PATH);
  if (/^\/(instagram|whatsapp)\/sequences(\/|$)/.test(pathname)) return tabAt(AUTOMATION_SEQUENCES_PATH);
  // Instagram's always-on replies are Basic; its other tools (home, comments, quick setups) My Automations.
  if (/^\/instagram\/(basics|default-reply|conversation-starters|menu|subscription)(\/|$)/.test(pathname)) return tabAt(AUTOMATION_BASIC_PATH);
  if (/^\/instagram(\/|$)/.test(pathname) && !/^\/instagram\/inbox(\/|$)/.test(pathname)) return tabAt('/automation');
  if (/^\/(flows|whatsapp\/flows|instagram\/flows)(\/|$)/.test(pathname)) return section.tabs.find((tab) => tab.href === '/automation') ?? null;
  return null;
}

/** 'replace': the locked state in place of the page. 'notice': the page stays (read-only work) under the notice. */
export type PageLockMode = 'replace' | 'notice';

// Pages a plan feature unlocks. The page stays in the navigation with an Upgrade pill and shows
// the locked state in place of its content; the server refuses the actions either way. A sent or
// scheduled campaign's own page stays open, so its results and Cancel stay reachable. Appointments
// keep their page under the notice: existing bookings stay viewable and cancellable.
const PAGE_FEATURES: readonly (readonly [RegExp, Feature, PageLockMode?])[] = [
  [/^\/broadcasts(?:\/new)?\/?$/, 'broadcasts'],
  [/^\/ads(?:\/|$)/, 'meta_ads'],
  [/^\/agents(?:\/|$)/, 'ai_assistant'],
  [/^\/analytics\/(?:team|campaigns)(?:\/|$)/, 'advanced_reports'],
  [/^\/reports(?:\/|$)/, 'advanced_reports'],
  // The online store and its editor (the server refuses both); reviews, store settings and reports stay open.
  [/^\/commerce\/store(?:\/|$)/, 'storefront'],
  [/^\/appointments(?:\/|$)/, 'appointments', 'notice'],
];

/** The plan feature a page needs and how its lock is shown, or null when every plan has it. */
export function pageLockForPath(href: string): { feature: Feature; mode: PageLockMode } | null {
  const path = href.split(/[?#]/)[0];
  const hit = PAGE_FEATURES.find(([page]) => page.test(path));
  return hit ? { feature: hit[1], mode: hit[2] ?? 'replace' } : null;
}

/** The plan feature a page (or nav link) needs, or null when every plan has it. */
export function featureForPath(href: string): Feature | null {
  return pageLockForPath(href)?.feature ?? null;
}

/** Pages outside every section, named on their own in the header. */
export const OUTSIDE_PAGES: readonly { href: string; labelKey: string }[] = [
  { href: '/notifications', labelKey: 'notifications' },
  { href: '/workspaces', labelKey: 'workspaces' },
  { href: '/support', labelKey: 'support' },
];

// Instagram's own pages under Automation: the tool name is also its Sidebar label key.
const INSTAGRAM_PAGES: readonly InstagramTool[] = [
  'comments', 'conversationStarters', 'defaultReply', 'refLinks', 'menu', 'insights', 'posts',
  'basics', 'sequences', 'subscription',
];

export interface Crumb {
  /** Key in the Sidebar namespace. */
  labelKey: string;
  /** Set on every crumb but the current page. */
  href?: string;
}

/**
 * The header breadcrumb: Section › Tab (Sales › Orders), the tab a link when the page is a record
 * under it (an order). A section without tabs is just the section; a tab named like its section
 * (Automation) is not repeated. Instagram's tools add their own page (Automation › Instagram tools › Comments).
 */
export function breadcrumbFor(pathname: string, sections: readonly Section[]): Crumb[] {
  const section = sectionFor(pathname, sections);
  if (!section) {
    const page = OUTSIDE_PAGES.find((p) => under(pathname, p.href));
    return page ? [{ labelKey: page.labelKey, ...(pathname === page.href ? {} : { href: page.href }) }] : [];
  }
  const crumbs: Crumb[] = [{ labelKey: section.labelKey, href: section.href }];
  const tab = activeTab(pathname, section);
  if (tab && tab.labelKey !== section.labelKey) crumbs.push({ labelKey: tab.labelKey, href: tab.href });
  const tool = INSTAGRAM_PAGES.map((name) => ({ labelKey: name, href: channelPath('instagram', name) }))
    .find((page) => under(pathname, page.href));
  // An Instagram tool named like its tab (Sequences under Sequences) is not repeated.
  if (section.id === 'automation' && tool && tool.href !== tab?.href && tool.labelKey !== tab?.labelKey) crumbs.push(tool);
  const last = crumbs[crumbs.length - 1];
  // The last crumb is the current page unless the page sits deeper (a record): then it stays a link.
  if (last.href === pathname) delete last.href;
  return crumbs;
}
