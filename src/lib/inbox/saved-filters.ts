// Saved inbox views: the shape a member's saved filter holds and the
// validation shared by the API and the inbox. Pure (no I/O) so the client
// bundle can import it; persistence lives in saved-filters-store.ts.

import type { ConversationChannel } from '@/types';
import {
  parseInboxFilter,
  parseListCampaign,
  parseListCustomField,
  parseListDateRange,
  parseListLastBy,
  type InboxFilter,
  type ListCustomField,
  type ListLastBy,
} from './inbox-filters';
import type { InboxScope } from './inbox-scope';
import type { SessionFilter } from './session';

/** The inbox conversation list's filter state, as a saved view stores it. */
export interface InboxFilters {
  /** Queue filter (the `?filter=` URL value). */
  filter: InboxFilter;
  /** 24-hour session window filter. */
  session: SessionFilter;
  /** Contact tags, OR-matched. */
  tagIds: string[];
  /** Exact contact company, or null for any. */
  company: string | null;
  /** WhatsApp number id, `'none'` for conversations without one, or null for all. */
  numberId: string | null;
  /**
   * Instagram account id, `'none'` for Instagram conversations without one.
   * Absent (views saved before the account filter, or none chosen) for all accounts.
   */
  instagramAccountId?: string | null;
  /** Free-text search over the loaded list. */
  search: string;
  /**
   * The channel the view belongs to: the inbox it was saved in, or the
   * channel filter of the All view. Null for any channel (views saved before
   * the channel inboxes, unless they filter by a WhatsApp number). A website
   * chat view (v1.2-w3) is offered only in the All view.
   */
  channel: ConversationChannel | null;
  /** v3.0-b filters: present only when set, so views saved earlier compare equal. The filter is stored, never chat ids. */
  lastFrom?: string;
  lastTo?: string;
  campaign?: 'any' | string;
  customField?: ListCustomField;
  lastReplyBy?: ListLastBy;
}

export const DEFAULT_INBOX_FILTERS: InboxFilters = {
  filter: 'all',
  session: 'all',
  tagIds: [],
  company: null,
  numberId: null,
  search: '',
  channel: null,
};

export const MAX_SAVED_FILTERS = 50;
export const MAX_SAVED_FILTER_NAME = 80;
export const MAX_SAVED_FILTER_TAGS = 50;
export const MAX_SAVED_FILTER_TEXT = 200;
/** A03: shared views in one workspace, and the length of a folder name. */
export const MAX_SHARED_VIEWS = 50;
export const MAX_VIEW_FOLDER = 40;

/** One saved view as the API returns it. */
export interface SavedFilter {
  id: string;
  name: string;
  filters: InboxFilters;
  position: number;
  created_at: string;
  /** A03: the keys below are present only while INBOX_FIND_TOOLS_ENABLED is on. Shared with the whole team. */
  shared?: boolean;
  folder?: string | null;
  /** The team default (always a shared view, at most one). */
  is_default?: boolean;
  /** Saved by the member who asks. */
  mine?: boolean;
  /** The member may rename, change or delete it. Its maker (`mine`) may always unshare or delete it, except the team default. */
  can_edit?: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SESSIONS: SessionFilter[] = ['all', 'active', 'expired'];

export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);

const text = (value: unknown): string =>
  typeof value === 'string' ? value.trim().slice(0, MAX_SAVED_FILTER_TEXT) : '';

/**
 * Coerces any stored or submitted value into a valid filter set. Unknown
 * keys are dropped and bad values fall back to the default, so a view saved
 * by an older build (or a tag deleted since) still opens.
 */
export function parseInboxFilters(value: unknown): InboxFilters {
  const input = value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
  const tagIds = Array.isArray(input.tagIds)
    ? [...new Set(input.tagIds.filter(isUuid).map((id) => id.toLowerCase()))].slice(0, MAX_SAVED_FILTER_TAGS)
    : [];
  const numberId = input.numberId === 'none'
    ? 'none'
    : isUuid(input.numberId)
      ? input.numberId.toLowerCase()
      : null;
  const instagramAccountId = input.instagramAccountId === 'none'
    ? 'none'
    : isUuid(input.instagramAccountId)
      ? input.instagramAccountId.toLowerCase()
      : null;
  // A number filter only ever matched WhatsApp conversations, so a view
  // without a channel that filters by number is a WhatsApp view (and one
  // that filters by Instagram account only, an Instagram view).
  const channel: ConversationChannel | null = input.channel === 'whatsapp' || input.channel === 'instagram' || input.channel === 'webchat'
    ? input.channel
    : numberId !== null ? 'whatsapp' : instagramAccountId !== null ? 'instagram' : null;
  const { lastFrom, lastTo } = parseListDateRange(input.lastFrom, input.lastTo);
  const campaign = parseListCampaign(input.campaign);
  const field = input.customField && typeof input.customField === 'object' ? (input.customField as Record<string, unknown>) : {};
  const customField = parseListCustomField(field.id, field.op, field.value);
  const lastReplyBy = parseListLastBy(input.lastReplyBy);
  return {
    filter: parseInboxFilter(typeof input.filter === 'string' ? input.filter : null),
    session: SESSIONS.includes(input.session as SessionFilter) ? (input.session as SessionFilter) : 'all',
    tagIds,
    company: text(input.company) || null,
    // Instagram conversations have no number.
    numberId: channel === 'instagram' || channel === 'webchat' ? null : numberId,
    // WhatsApp conversations have no Instagram account; the key is left out when there is none.
    ...(channel !== 'whatsapp' && channel !== 'webchat' && instagramAccountId !== null ? { instagramAccountId } : {}),
    search: text(input.search),
    channel,
    ...(lastFrom ? { lastFrom } : {}),
    ...(lastTo ? { lastTo } : {}),
    ...(campaign ? { campaign } : {}),
    ...(customField ? { customField } : {}),
    ...(lastReplyBy ? { lastReplyBy } : {}),
  };
}

/**
 * The channel a view saved from an inbox of `scope` belongs to: a channel
 * inbox's own channel; in the All view its channel filter, else WhatsApp when
 * it filters by number, Instagram when it filters by account only (the same
 * rule parseInboxFilters reads back).
 */
export function savedViewChannel(
  scope: InboxScope,
  channelFilter: ConversationChannel | null,
  numberId: string | null,
  instagramAccountId: string | null = null
): ConversationChannel | null {
  if (scope !== 'all') return scope;
  return channelFilter ?? (numberId !== null ? 'whatsapp' : instagramAccountId !== null ? 'instagram' : null);
}

/**
 * A view as an inbox of `scope` applies it: a channel inbox always shows its
 * own channel, so a view for any channel takes the inbox's channel there.
 */
export function filtersInScope(filters: InboxFilters, scope: InboxScope): InboxFilters {
  return scope === 'all' ? filters : { ...filters, channel: scope };
}

/** The views an inbox of `scope` offers: all of them in the All view, else its channel's and any-channel views. */
export function viewsForScope<T extends { filters: InboxFilters }>(views: T[], scope: InboxScope): T[] {
  return scope === 'all' ? views : views.filter((view) => view.filters.channel === null || view.filters.channel === scope);
}

/** A trimmed name of 1..80 characters, or null. */
export function parseSavedFilterName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name.length >= 1 && name.length <= MAX_SAVED_FILTER_NAME ? name : null;
}

/** A trimmed folder name of 1..40 characters, null for no folder, undefined when it is not valid. */
export function parseViewFolder(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const folder = value.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return folder.length <= MAX_VIEW_FOLDER ? folder || null : undefined;
}

/** True when the filter set narrows nothing. */
export function isDefaultInboxFilters(filters: InboxFilters): boolean {
  return sameInboxFilters(filters, DEFAULT_INBOX_FILTERS);
}

/** Order-insensitive equality on tags; everything else compared directly. */
export function sameInboxFilters(a: InboxFilters, b: InboxFilters): boolean {
  const tags = (ids: string[]) => [...ids].map((id) => id.toLowerCase()).sort().join(',');
  const field = (f?: ListCustomField) => (f ? `${f.id}|${f.op}|${f.value}` : null);
  return a.filter === b.filter
    && a.session === b.session
    && tags(a.tagIds) === tags(b.tagIds)
    && (a.company ?? null) === (b.company ?? null)
    && (a.numberId ?? null) === (b.numberId ?? null)
    && (a.instagramAccountId ?? null) === (b.instagramAccountId ?? null)
    && a.search.trim() === b.search.trim()
    && (a.channel ?? null) === (b.channel ?? null)
    && (a.lastFrom ?? null) === (b.lastFrom ?? null)
    && (a.lastTo ?? null) === (b.lastTo ?? null)
    && (a.campaign ?? null) === (b.campaign ?? null)
    && field(a.customField) === field(b.customField)
    && (a.lastReplyBy ?? null) === (b.lastReplyBy ?? null);
}
