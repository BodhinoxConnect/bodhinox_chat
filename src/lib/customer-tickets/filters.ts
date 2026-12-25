/**
 * The Tickets page's filters (v2.2-e): one shape for the page, its address, GET /api/tickets and saved views. Pure and
 * browser-safe. Unknown keys and bad values are dropped, so a view saved by an older build still opens.
 */
import { TICKET_PRIORITIES, TICKET_STATUSES, type TicketPriority, type TicketStatus } from './types';

export interface TicketFilters {
  /** Any of these; absent for every status. */
  statuses?: TicketStatus[];
  priority?: TicketPriority;
  /** Me, nobody, or one member. */
  assignedTo?: string;
  teamId?: string;
  /** Open or pending and past the due time. */
  overdue?: true;
  /** Digits find a ticket number, anything else text in the subject. May hold a customer's name: never saved in a view. */
  q?: string;
}

export const MAX_TICKET_SEARCH = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const uuid = (value: unknown): string | undefined => (typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined);

/** `saved`: for a stored view, which holds no search text. */
export function parseTicketFilters(raw: unknown, options: { saved?: boolean } = {}): TicketFilters {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const statuses = Array.isArray(input.statuses) ? TICKET_STATUSES.filter((status) => (input.statuses as unknown[]).includes(status)) : [];
  const priority = TICKET_PRIORITIES.find((value) => value === input.priority);
  const assignedTo = input.assignedTo === 'me' || input.assignedTo === 'none' ? input.assignedTo : uuid(input.assignedTo);
  const teamId = uuid(input.teamId);
  const q = !options.saved && typeof input.q === 'string' ? input.q.trim().slice(0, MAX_TICKET_SEARCH) : '';
  return {
    ...(statuses.length ? { statuses } : {}),
    ...(priority ? { priority } : {}),
    ...(assignedTo ? { assignedTo } : {}),
    ...(teamId ? { teamId } : {}),
    ...(input.overdue === true ? { overdue: true as const } : {}),
    ...(q ? { q } : {}),
  };
}

/** As GET /api/tickets reads them. */
export function filtersToQuery(filters: TicketFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.statuses?.length) params.set('statuses', filters.statuses.join(','));
  if (filters.priority) params.set('priority', filters.priority);
  if (filters.assignedTo) params.set('assigned_to', filters.assignedTo);
  if (filters.teamId) params.set('team_id', filters.teamId);
  if (filters.overdue) params.set('overdue', '1');
  if (filters.q) params.set('q', filters.q);
  return params;
}

export function filtersFromQuery(params: URLSearchParams): TicketFilters {
  return parseTicketFilters({
    statuses: params.get('statuses')?.split(','),
    priority: params.get('priority'),
    assignedTo: params.get('assigned_to'),
    teamId: params.get('team_id'),
    overdue: params.get('overdue') === '1',
    q: params.get('q'),
  });
}

/** The place after one row of the list's order: active first, newest first, then id. `createdAt` keeps the microseconds. */
export interface TicketCursor { active: boolean; createdAt: string; id: string }
const CREATED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function encodeCursor(cursor: TicketCursor): string {
  return btoa(JSON.stringify([cursor.active ? 1 : 0, cursor.createdAt, cursor.id])).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Null for anything encodeCursor did not make. */
export function decodeCursor(value: unknown): TicketCursor | null {
  if (typeof value !== 'string' || !value || value.length > 200) return null;
  try {
    const parts: unknown = JSON.parse(atob(value.replace(/-/g, '+').replace(/_/g, '/')));
    if (!Array.isArray(parts) || parts.length !== 3) return null;
    const [active, createdAt, id] = parts as unknown[];
    if ((active !== 0 && active !== 1) || typeof createdAt !== 'string' || !CREATED_AT.test(createdAt) || Number.isNaN(Date.parse(createdAt)) || !uuid(id)) return null;
    return { active: active === 1, createdAt, id: id as string };
  } catch {
    return null;
  }
}
