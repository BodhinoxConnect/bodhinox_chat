/**
 * The fixed list of what a custom chart may measure and group by. The browser picks ids from it and the server accepts
 * nothing else, so no table, column or SQL ever comes from a request. Pure: shared by both sides.
 */

import type { Area } from '@/lib/auth/route-areas';
import type { Feature } from '@/lib/billing/entitlements-catalogue';
import type { VizUnit } from '@/lib/analytics/viz';

export type SourceId = 'chats' | 'sales' | 'ads' | 'campaigns' | 'contacts' | 'deals' | 'calls' | 'bookings' | 'webchat' | 'flows' | 'ai';

/** `time` follows the period: hours for one day, days, or weeks past 90 days. */
export const TIME_GROUPS = ['time', 'day', 'week', 'month'] as const;
export type TimeGroup = (typeof TIME_GROUPS)[number];
/** Repeating slots of time, always complete and in order. */
export const SLOT_GROUPS = ['hour', 'weekday'] as const;

export const GROUPS = [
  ...TIME_GROUPS, ...SLOT_GROUPS,
  'channel', 'member', 'label', 'orderSource', 'marketing', 'buyer', 'product', 'state', 'payment', 'adCampaign', 'ad', 'campaign',
  'tag', 'pipeline', 'dealStatus', 'callDirection', 'callStatus', 'service', 'bookingStatus', 'bookingSource', 'utmSource',
  'flow', 'runStatus', 'aiOutcome',
] as const;
export type GroupId = (typeof GROUPS)[number];

interface SourceDef {
  minRole: 'viewer' | 'agent' | 'admin';
  /** The figures follow this area of a custom role; without it, Reports alone decides. */
  area?: Area;
  feature?: Feature;
  groups: readonly GroupId[];
  /** Second groupings one figure can be split by (few values each, so every part keeps a colour). */
  splits: readonly GroupId[];
  /** Honours the channel and WhatsApp number filters. */
  filtered?: boolean;
}

const WHEN = [...TIME_GROUPS, ...SLOT_GROUPS] as const;

export const SOURCES: Record<SourceId, SourceDef> = {
  chats: { minRole: 'viewer', groups: [...WHEN, 'channel', 'member', 'label'], splits: ['channel'], filtered: true },
  // The same roles as the shop's own sales report (/api/analytics/shop-sales).
  sales: { minRole: 'admin', groups: [...WHEN, 'orderSource', 'marketing', 'buyer', 'product', 'state', 'payment'], splits: ['orderSource', 'marketing', 'buyer', 'payment'] },
  ads: { minRole: 'agent', groups: ['time', 'day', 'week', 'month', 'weekday', 'adCampaign', 'ad'], splits: [] },
  campaigns: { minRole: 'viewer', feature: 'advanced_reports', groups: [...WHEN, 'campaign'], splits: [] },
  contacts: { minRole: 'viewer', groups: [...WHEN, 'tag'], splits: [] },
  deals: { minRole: 'viewer', area: 'deals', groups: [...WHEN, 'pipeline', 'dealStatus'], splits: ['dealStatus'] },
  calls: { minRole: 'viewer', groups: [...WHEN, 'callDirection', 'callStatus'], splits: ['callDirection', 'callStatus'] },
  bookings: { minRole: 'viewer', groups: [...WHEN, 'service', 'bookingStatus', 'bookingSource'], splits: ['bookingStatus', 'bookingSource'] },
  webchat: { minRole: 'viewer', feature: 'web_chat', groups: [...WHEN, 'utmSource'], splits: [] },
  flows: { minRole: 'viewer', groups: [...WHEN, 'flow', 'runStatus'], splits: ['runStatus'] },
  ai: { minRole: 'admin', groups: [...WHEN, 'aiOutcome'], splits: ['aiOutcome'] },
};

export interface MeasureDef {
  source: SourceId;
  unit: VizUnit;
  /** Rows add up to the total. */
  additive: boolean;
  /** Which way is good news; null = neither. */
  better: 'up' | 'down' | null;
}

const count = (source: SourceId, better: MeasureDef['better'] = 'up'): MeasureDef => ({ source, unit: 'count', additive: true, better });

export const MEASURES = {
  'chats.new': count('chats'),
  'chats.resolved': count('chats'),
  'chats.messages': count('chats', null),
  'chats.failed': count('chats', 'down'),
  'chats.firstReply': { source: 'chats', unit: 'duration', additive: false, better: 'down' },
  'chats.resolution': { source: 'chats', unit: 'duration', additive: false, better: 'down' },
  'sales.revenue': { source: 'sales', unit: 'money', additive: true, better: 'up' },
  'sales.orders': count('sales'),
  'sales.average': { source: 'sales', unit: 'money', additive: false, better: 'up' },
  'sales.buyers': { source: 'sales', unit: 'count', additive: false, better: 'up' },
  'ads.spend': { source: 'ads', unit: 'money', additive: true, better: null },
  'ads.revenue': { source: 'ads', unit: 'money', additive: true, better: 'up' },
  'ads.return': { source: 'ads', unit: 'ratio', additive: false, better: 'up' },
  'ads.impressions': count('ads'),
  'ads.clicks': count('ads'),
  'ads.leads': count('ads'),
  'ads.chats': count('ads'),
  'ads.costPerLead': { source: 'ads', unit: 'money', additive: false, better: 'down' },
  'campaigns.sent': count('campaigns'),
  'campaigns.delivered': count('campaigns'),
  'campaigns.read': count('campaigns'),
  'campaigns.replied': count('campaigns'),
  'campaigns.failed': count('campaigns', 'down'),
  'campaigns.readRate': { source: 'campaigns', unit: 'percent', additive: false, better: 'up' },
  'contacts.new': count('contacts'),
  'deals.created': count('deals'),
  'deals.value': { source: 'deals', unit: 'money', additive: true, better: 'up' },
  'calls.total': count('calls'),
  'calls.minutes': { source: 'calls', unit: 'duration', additive: true, better: null },
  'bookings.total': count('bookings'),
  'webchat.sessions': count('webchat'),
  'webchat.leads': count('webchat'),
  'flows.runs': count('flows'),
  'ai.replies': count('ai'),
} as const satisfies Record<string, MeasureDef>;
export type MeasureId = keyof typeof MEASURES;
export const MEASURE_IDS = Object.keys(MEASURES) as MeasureId[];

export const isMeasure = (value: unknown): value is MeasureId => typeof value === 'string' && Object.hasOwn(MEASURES, value);
export const isGroup = (value: unknown): value is GroupId => (GROUPS as readonly unknown[]).includes(value);
export const isTimeGroup = (group: GroupId): group is TimeGroup => (TIME_GROUPS as readonly string[]).includes(group);

/** Figures one chart may hold; split parts are counted apart. */
export const MAX_MEASURES = 3;
/** Rows of a grouping that is not time: the largest by the first figure. */
export const MAX_ROWS = 50;
/** Cards one request may ask for. */
/** An id the browser gives a card; the server answers under the same one. */
export const CARD_ID = /^[\w-]{1,40}$/;
export const MAX_CARDS = 6;

/** Groupings every chosen figure knows. */
export function groupsFor(measures: readonly MeasureId[]): GroupId[] {
  return GROUPS.filter((g) => measures.length > 0 && measures.every((m) => SOURCES[MEASURES[m].source].groups.includes(g)));
}

/** Second groupings: only for one figure whose parts add up to it. */
export function splitsFor(measures: readonly MeasureId[], group: GroupId): GroupId[] {
  if (measures.length !== 1 || !MEASURES[measures[0]].additive) return [];
  return SOURCES[MEASURES[measures[0]].source].splits.filter((s) => s !== group);
}

/** Filters one question may have, and values each may keep. */
export const MAX_FILTERS = 4;
export const MAX_FILTER_KEYS = 12;

/** Groupings these figures can be filtered by. Meta counts campaigns and ads apart, so a list of one cannot be filtered by the other. */
export function filtersFor(measures: readonly MeasureId[], group: GroupId): GroupId[] {
  return groupsFor(measures).filter((g) => g !== 'time' && !(group === 'ad' && g === 'adCampaign') && !(group === 'adCampaign' && g === 'ad'));
}

/** Two filters that cannot hold together, for the same reason. */
export const clash = (a: GroupId, b: GroupId) => (a === 'ad' && b === 'adCampaign') || (a === 'adCampaign' && b === 'ad');

/** Filters that pick days: what they leave out never happened as far as a chart is concerned. */
export const DAY_FILTERS: readonly GroupId[] = ['day', 'week', 'month', 'weekday'];

/** Groupings where one thing can sit in several groups (an order with two products, a chat with two labels or two ad clicks). */
const OVERLAPS: Partial<Record<GroupId, readonly MeasureId[]>> = {
  product: ['sales.orders'],
  label: ['chats.new', 'chats.resolved', 'chats.messages', 'chats.failed'],
  tag: ['contacts.new'],
  adCampaign: ['ads.chats'],
  ad: ['ads.chats'],
  weekday: ['ads.chats'],
};

/** The rows of this figure add up to its total, so they can be parts of a whole and fold into "Other". */
export function addsUp(measure: MeasureId, group: GroupId): boolean {
  return MEASURES[measure].additive && !OVERLAPS[group]?.includes(measure);
}
