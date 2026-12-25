// Live customer ticket list from the SOP support app (POST <SUPPORT_LINK_URL>/link/v1/tickets, signed with
// chat's outbound secret; docs/support-link/support-link-v1.md) for the platform console. Keys, statuses,
// retest state, first names, queue and test case id only: the contract carries no subject, message text,
// tags or requester. Every row is checked field by field: unknown keys are dropped, a bad optional field
// becomes null, a row without a valid key, workspace, status or update time is skipped. Pages are followed
// up to MAX_PAGES. Cached 30 s per process; null when the link is off, unreachable or any page answers
// something unexpected (the console then lists chat's own projection). Logs carry a code only.

import { postSigned, linkConfig } from './sign';
import { TEST_CASE_ID } from '../quality-hub';

export type SopTicketStatus = 'new' | 'open' | 'pending' | 'on_hold' | 'solved' | 'closed';
export type SopRetestState = 'assigned' | 'failed' | 'passed';
export type SopPriority = 'low' | 'normal' | 'high' | 'urgent';

export interface SopTicket {
  ticketKey: string; accountId: string; status: SopTicketStatus; retestState: SopRetestState | null; priority: SopPriority | null;
  queue: string | null; assigneeName: string | null; retesterName: string | null; testId: string | null;
  createdAt: string | null; updatedAt: string;
}
export interface SopTicketPage { tickets: SopTicket[]; nextCursor: string | null }
export interface SopTicketList { tickets: SopTicket[]; /** More pages were left unread (MAX_PAGES reached). */ truncated: boolean }

export const TICKETS_CACHE_MS = 30_000;
export const MAX_PAGES = 5;
const MAX_ROWS = 100;
const MAX_BYTES = 1024 * 1024;
let cache: { at: number; value: SopTicketList | null } | null = null;

const STATUSES: readonly string[] = ['new', 'open', 'pending', 'on_hold', 'solved', 'closed'];
const RETEST: readonly string[] = ['assigned', 'failed', 'passed'];
const PRIORITIES: readonly string[] = ['low', 'normal', 'high', 'urgent'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TICKET_KEY = /^[A-Z]{2,5}-\d{1,9}$/;
const CONTROL = new RegExp(`[\\u0000-\\u001f\\u007f-\\u009f${String.fromCharCode(0x2028, 0x2029)}]+`, 'g');

/** A short single-line label (control characters removed), or null. */
export const label = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  const s = v.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  return s && s.length <= max ? s : null;
};
/** An ISO time, normalised, or null. */
export const isoTime = (v: unknown): string | null => {
  if (typeof v !== 'string' || v.length > 40) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const oneOf = <T extends string>(v: unknown, list: readonly string[]): T | null => (typeof v === 'string' && list.includes(v) ? (v as T) : null);

/** One row, field by field; null when a required field is missing or invalid. */
export function parseSopTicket(v: unknown): SopTicket | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const status = oneOf<SopTicketStatus>(o.status, STATUSES);
  const updatedAt = isoTime(o.updated_at);
  if (typeof o.ticket_key !== 'string' || !TICKET_KEY.test(o.ticket_key) || typeof o.account_id !== 'string' || !UUID.test(o.account_id)
    || !status || !updatedAt) return null;
  return {
    ticketKey: o.ticket_key, accountId: o.account_id.toLowerCase(), status,
    retestState: oneOf<SopRetestState>(o.retest_state, RETEST), priority: oneOf<SopPriority>(o.priority, PRIORITIES),
    queue: label(o.queue, 80), assigneeName: label(o.assignee_name, 80), retesterName: label(o.retester_name, 80),
    testId: typeof o.test_id === 'string' && TEST_CASE_ID.test(o.test_id) ? o.test_id : null,
    createdAt: isoTime(o.created_at), updatedAt,
  };
}

/** One page of the answer; null when it is not the contract's shape. */
export function parseSopTicketPage(v: unknown): SopTicketPage | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (!Array.isArray(o.tickets)) return null;
  const cursor = o.next_cursor;
  if (!(cursor === null || cursor === undefined || (typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 200))) return null;
  const tickets = o.tickets.slice(0, MAX_ROWS).flatMap((row) => {
    const t = parseSopTicket(row);
    return t ? [t] : [];
  });
  return { tickets, nextCursor: typeof cursor === 'string' ? cursor : null };
}

/** The request body for a page: `{}` first, then `{"cursor": ...}` (the contract allows no other key). */
export const ticketsBody = (cursor: string | null): string => (cursor ? JSON.stringify({ cursor }) : '{}');

export async function fetchSopTickets(env: Record<string, string | undefined> = process.env, now = Date.now()): Promise<SopTicketList | null> {
  if (cache && now - cache.at < TICKETS_CACHE_MS) return cache.value;
  const cfg = linkConfig(env);
  let value: SopTicketList | null = null;
  if (cfg.outbound) {
    try {
      const tickets: SopTicket[] = [];
      const seen = new Set<string>();
      let cursor: string | null = null;
      let pages = 0;
      let failed = false;
      do {
        const res = await postSigned(cfg, '/link/v1/tickets', ticketsBody(cursor));
        const length = Number(res.headers.get('content-length'));
        let page: SopTicketPage | null = null;
        if (res.ok && !(Number.isFinite(length) && length > MAX_BYTES)) page = parseSopTicketPage(await res.json().catch(() => null));
        else await res.arrayBuffer().catch(() => undefined);
        if (!page) {
          console.warn(`support-link: tickets refused http_${res.status}`);
          failed = true;
          break;
        }
        for (const t of page.tickets) if (!seen.has(t.ticketKey)) { seen.add(t.ticketKey); tickets.push(t); }
        cursor = page.nextCursor;
        pages++;
      } while (cursor && pages < MAX_PAGES);
      if (!failed) value = { tickets, truncated: cursor !== null };
    } catch {
      console.warn('support-link: tickets unreachable');
    }
  }
  cache = { at: now, value };
  return value;
}

/** Tests: drop the cached answer. */
export function resetTicketsCache(): void {
  cache = null;
}
