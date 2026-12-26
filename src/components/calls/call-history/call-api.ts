// The browser side of GET /api/calls and its export (v2.0-d), with AI calls in the same list (ca1-e). Pure over an injected
// fetch, so it is tested without a DOM.
import { addDays, dayCount } from '@/lib/analytics/range';
import type { CallSource, CallTab } from '@/lib/calls/call-list';
import type { WorkspaceChannels } from '@/lib/channels/workspace';
import { startOfDayInZone } from '@/lib/time/workspace-time';
import type { AnyCallPage } from '@/lib/voice/call-list';
import { voiceAgentPublicEnabled } from '@/lib/voice/flag';

export interface CallFilters {
  tab: CallTab;
  /** A WhatsApp number id, or '' for all. */
  number: string;
  /** The member who answered, or ''. */
  agent: string;
  /** Workspace days, YYYY-MM-DD, both included; '' for no limit. */
  from: string;
  to: string;
  /** ca1-e, sent only while AI calls are in the list. Absent: all. */
  source?: CallSource;
  /** An AI phone line id; absent or '' for all. */
  line?: string;
}

export const NO_FILTERS: CallFilters = { tab: 'all', number: '', agent: '', from: '', to: '' };
const MAX_DAYS = 366;

/**
 * ca1-e: whether this workspace sees AI calls. False while the channel state is unknown, so nothing shows by mistake. It only
 * hides screens: every route checks for itself.
 */
export function voiceCallsShown(channels: Pick<WorkspaceChannels, 'voice'> | null | undefined): boolean {
  return voiceAgentPublicEnabled() && !!channels?.voice;
}

/** A number and a teammate belong to WhatsApp calls, a line to AI calls: choosing one drops the filter of the other kind. */
export function changeFilters(now: CallFilters, change: Partial<CallFilters>): CallFilters {
  const next = { ...now, ...change };
  if (change.line || next.source === 'voice') { next.number = ''; next.agent = ''; }
  if (change.number || change.agent || next.source === 'whatsapp') next.line = '';
  return next;
}

/**
 * The calls shown among the messages of a WhatsApp chat; null when nothing is to be asked for. `voice` (voiceCallsShown) asks for its AI
 * phone calls too, also while WhatsApp calling is off (ca2-e).
 */
export function threadCallsUrl(conversationId: string, { whatsapp, voice }: { whatsapp: boolean; voice: boolean }): string | null {
  if (!whatsapp && !voice) return null;
  return `/api/calls?conversation_id=${encodeURIComponent(conversationId)}&limit=100${voice ? '&include=voice' : ''}`;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** False when the last day is before the first, or they are more than a year apart (the API refuses both). */
export function datesValid({ from, to }: Pick<CallFilters, 'from' | 'to'>): boolean {
  return !from || !to || (from <= to && dayCount(from, to) <= MAX_DAYS);
}

/** The filters as the API's query (no teammate on Missed: nobody answered those): the days become instants of the workspace zone, `to` exclusive. `voice` asks for AI calls too. */
export function callsQuery(filters: CallFilters, timeZone: string, voice = false): string {
  const params = new URLSearchParams({ tab: filters.tab });
  if (filters.number) params.set('number_id', filters.number);
  if (filters.agent && filters.tab !== 'missed') params.set('agent_id', filters.agent);
  if (filters.from) params.set('from', startOfDayInZone(filters.from, timeZone).toISOString());
  if (filters.to) params.set('to', startOfDayInZone(addDays(filters.to, 1), timeZone).toISOString());
  if (voice) {
    params.set('include', 'voice');
    if (filters.source && filters.source !== 'all') params.set('source', filters.source);
    if (filters.line) params.set('line_id', filters.line);
  }
  return params.toString();
}

/** One page. An empty page that has a next one (Missed, with nothing left unreturned) is followed straight away. */
export async function fetchCallPage(fetcher: Fetch, query: string, cursor: string | null): Promise<AnyCallPage> {
  let next = cursor;
  // At most one empty phase precedes the returned calls, so this ends after the second read.
  for (let read = 0; ; read++) {
    const res = await fetcher(`/api/calls?${query}${next ? `&cursor=${encodeURIComponent(next)}` : ''}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    const page = (await res.json()) as AnyCallPage;
    if (page.calls.length || !page.next_cursor || read > 0) return page;
    next = page.next_cursor;
  }
}

/** The next page after the shown calls, without one that moved between pages (a call returned in the meantime). */
export function appendCalls<T extends { id: string }>(shown: readonly T[], more: readonly T[]): T[] {
  const seen = new Set(shown.map((call) => call.id));
  return [...shown, ...more.filter((call) => !seen.has(call.id))];
}

export type ExportFailure = 'exportTooMany' | 'exportForbidden' | 'exportFailed';

/** The CSV file of the filters, or the message key for why there is none. */
export async function fetchCallsExport(fetcher: Fetch, query: string): Promise<Blob | ExportFailure> {
  try {
    const res = await fetcher(`/api/calls/export?${query}`, { cache: 'no-store' });
    if (res.ok) return await res.blob();
    const body = (await res.json().catch(() => null)) as { code?: string } | null;
    if (body?.code === 'too_many') return 'exportTooMany';
    return res.status === 403 || res.status === 402 ? 'exportForbidden' : 'exportFailed';
  } catch {
    return 'exportFailed';
  }
}
