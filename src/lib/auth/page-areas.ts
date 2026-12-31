/**
 * Which part of the app a page belongs to (v3.2-a custom roles), so the screen follows the level of the API it uses
 * (ROUTE_AREAS in route-areas.ts). Pure. EVERY NEW PAGE NEEDS A RULE HERE: page-areas.test.ts fails for one without.
 *
 * own: open to every member. Home is one of them: it shows the workspace's name, plan and setup, and leaves out the
 * cards of a closed area, so there is always a start page. Only a role that opens nothing but Plan & billing starts there
 * instead (billingOnly in member-access.ts).
 */
import type { FeaturePermission } from './permissions';
import type { RouteArea } from './route-areas';

export type PageArea = Exclude<RouteArea, 'outside'>;

/** Path prefix and its area. The first match wins: exceptions before their prefix. */
export const PAGE_AREAS: readonly (readonly [prefix: string, area: PageArea])[] = [
  ['dashboard', 'own'],
  ['notifications', 'own'],
  ['workspaces', 'own'],
  ['support', 'own'],
  // Each settings section has its own area (SETTINGS_AREAS).
  ['settings', 'own'],
  ['inbox/calls', 'calls'],
  ['inbox', 'chats'],
  ['whatsapp/inbox', 'chats'],
  ['instagram/inbox', 'chats'],
  ['contacts/calls', 'calls'],
  ['contacts', 'contacts'],
  ['automation', 'automation'],
  ['automations', 'automation'],
  ['flows', 'automation'],
  ['forms', 'automation'],
  ['whatsapp', 'automation'],
  // Instagram's own pages that save on the account itself, not in an automation.
  ['instagram/home', 'channels'],
  ['instagram/conversation-starters', 'channels'],
  ['instagram/menu', 'channels'],
  ['instagram/ref-links', 'channels'],
  ['instagram/insights', 'reports'],
  ['instagram/subscription', 'contacts'],
  ['instagram', 'automation'],
  ['broadcasts', 'campaigns'],
  ['templates', 'templates'],
  ['ads', 'ads'],
  ['agents', 'ai'],
  ['pipelines', 'deals'],
  ['appointments', 'appointments'],
  ['tasks', 'tasks'],
  ['tickets', 'tasks'],
  ['commerce/insights', 'reports'],
  ['commerce', 'shop'],
  ['analytics', 'reports'],
  ['reports', 'reports'],
];

/** Settings sections (?tab=) that belong to an area. Every other section is the member's own or workspace administration. */
const SETTINGS_AREAS: Readonly<Record<string, PageArea>> = {
  workspace: 'settings',
  // Currency, a row of General.
  deals: 'settings',
  integrations: 'settings',
  whatsapp: 'channels',
  channels: 'channels',
  instagram: 'channels',
  webchat: 'channels',
  messenger: 'channels',
  sms: 'channels',
  inbox: 'chats',
  assignment: 'chats',
  media: 'chats',
  'quick-replies': 'chats',
  'needs-review': 'chats',
  'ai-setup': 'ai',
  ai: 'ai',
  'ai-channels': 'ai',
  'ai-usage': 'ai',
  plan: 'billing',
  billing: 'billing',
  invoices: 'billing',
  'billing-details': 'billing',
  payments: 'shop',
  'shop-store': 'shop',
  'shop-selling': 'shop',
  'shop-customers': 'shop',
  'shop-other': 'shop',
  connections: 'appointments',
  ads: 'ads',
};

export const settingsArea = (section: string): PageArea => (Object.hasOwn(SETTINGS_AREAS, section) ? SETTINGS_AREAS[section] : 'own');

/** Pages that also show data of a second area: a custom role needs both. */
const ALSO_NEEDS: Readonly<Record<string, PageArea>> = { '/analytics/sales': 'deals', '/analytics/spend': 'billing' };

/** Every area a page or a link to one needs. */
export function areasOfPage(href: string): PageArea[] {
  const path = href.split(/[?#]/)[0];
  return [areaOfPage(href), ...(Object.hasOwn(ALSO_NEEDS, path) ? [ALSO_NEEDS[path]] : [])];
}

/**
 * Pages and settings sections that are nothing but a feature an owner can take away from a custom role (v3.2-b): without
 * it their address says so, and links to them go away. A page that also shows something else hides its buttons instead
 * (useFeature).
 */
const PAGE_FEATURES: Readonly<Record<string, readonly FeaturePermission[]>> = {
  '/broadcasts/new': ['campaigns.send'],
  '/broadcasts/new/sms': ['campaigns.send'],
  '/commerce/orders/counter': ['commerce.checkout', 'commerce.record_payments'],
  '/inbox/calls/permissions': ['calls.use'],
};
const SECTION_FEATURES: Readonly<Record<string, readonly FeaturePermission[]>> = {
  ai: ['ai.settings'],
  invoices: ['settings.billing'],
  'billing-details': ['settings.billing'],
};

/** The features a page or a link needs, all of them. */
export function featuresOfPage(href: string): readonly FeaturePermission[] {
  const [path, query = ''] = href.split('#')[0].split('?');
  const [from, key] = path === '/settings' ? [SECTION_FEATURES, new URLSearchParams(query).get('tab') ?? ''] : [PAGE_FEATURES, path];
  return Object.hasOwn(from, key) ? from[key] : [];
}

const rules = PAGE_AREAS.map(([prefix, area]) => ({ prefix: prefix.split('/'), area }));

/** Index of the rule that decides this address, or -1 (for the test). */
export function pageRuleIndex(pathname: string): number {
  const segments = pathname.split('/').slice(1);
  return rules.findIndex(({ prefix }) => prefix.every((part, i) => part === segments[i]));
}

/** The area of a page or of a link to one (`/settings?tab=ai`). An address nobody listed is 'own': its API still decides. */
export function areaOfPage(href: string): PageArea {
  const [path, query = ''] = href.split('#')[0].split('?');
  if (path === '/settings') return settingsArea(new URLSearchParams(query).get('tab') ?? '');
  const index = pageRuleIndex(path);
  return index < 0 ? 'own' : rules[index].area;
}
