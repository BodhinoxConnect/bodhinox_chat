// The browser side of GET /api/calls and its export (v2.0-d). Pure over an injected fetch, so it is tested without a DOM.
import { addDays, dayCount } from '@/lib/analytics/range';
import type { CallListItem, CallPage, CallTab } from '@/lib/calls/call-list';
import { startOfDayInZone } from '@/lib/time/workspace-time';

export interface CallFilters {
  tab: CallTab;
  /** A WhatsApp number id, or '' for all. */
  number: string;
  /** The member who answered, or ''. */
  agent: string;
  /** Workspace days, YYYY-MM-DD, both included; '' for no limit. */
  from: string;
  to: string;
}

export const NO_FILTERS: CallFilters = { tab: 'all', number: '', agent: '', from: '', to: '' };
const MAX_DAYS = 366;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** False when the last day is before the first, or they are more than a year apart (the API refuses both). */
export function datesValid({ from, to }: Pick<CallFilters, 'from' | 'to'>): boolean {
  return !from || !to || (from <= to && dayCount(from, to) <= MAX_DAYS);
}

/** The filters as the API's query (no teammate on Missed: nobody answered those): the days become instants of the workspace zone, `to` exclusive. */
export function callsQuery(filters: CallFilters, timeZone: string): string {
  const params = new URLSearchParams({ tab: filters.tab });
  if (filters.number) params.set('number_id', filters.number);
  if (filters.agent && filters.tab !== 'missed') params.set('agent_id', filters.agent);
  if (filters.from) params.set('from', startOfDayInZone(filters.from, timeZone).toISOString());
  if (filters.to) params.set('to', startOfDayInZone(addDays(filters.to, 1), timeZone).toISOString());
  return params.toString();
}

/** One page. An empty page that has a next one (Missed, with nothing left unreturned) is followed straight away. */
export async function fetchCallPage(fetcher: Fetch, query: string, cursor: string | null): Promise<CallPage> {
  let next = cursor;
  // At most one empty phase precedes the returned calls, so this ends after the second read.
  for (let read = 0; ; read++) {
    const res = await fetcher(`/api/calls?${query}${next ? `&cursor=${encodeURIComponent(next)}` : ''}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    const page = (await res.json()) as CallPage;
    if (page.calls.length || !page.next_cursor || read > 0) return page;
    next = page.next_cursor;
  }
}

/** The next page after the shown calls, without one that moved between pages (a call returned in the meantime). */
export function appendCalls(shown: readonly CallListItem[], more: readonly CallListItem[]): CallListItem[] {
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
