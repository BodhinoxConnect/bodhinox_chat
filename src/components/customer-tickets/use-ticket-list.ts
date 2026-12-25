'use client';

/** The Tickets page's list (v2.2-e): GET /api/tickets with the chosen filters, a page at a time. */
import { useCallback, useEffect, useRef, useState } from 'react';

import { apiRequest } from '@/components/appointments/shared';
import { filtersToQuery, type TicketFilters } from '@/lib/customer-tickets/filters';
import type { TicketDto } from '@/lib/customer-tickets/types';
import { TICKETS_CHANGED } from './use-tickets';

export const TICKETS_PAGE_SIZE = 50;

export function ticketListUrl(filters: TicketFilters, cursor: string | null = null): string {
  const params = filtersToQuery(filters);
  params.set('limit', String(TICKETS_PAGE_SIZE));
  if (cursor) params.set('cursor', cursor);
  return `/api/tickets?${params}`;
}

/** The next page after the shown rows. A ticket that moved between the two reads is listed once, as it is now. */
export function appendPage(shown: readonly TicketDto[], page: readonly TicketDto[]): TicketDto[] {
  const fresh = new Set(page.map((ticket) => ticket.id));
  return [...shown.filter((ticket) => !fresh.has(ticket.id)), ...page];
}

interface Page { tickets: TicketDto[]; next_cursor: string | null }

/** `tickets` is null until the first answer and after a failed one. Reloads when a ticket changes anywhere on the page. */
export function useTicketList(filters: TicketFilters) {
  const url = ticketListUrl(filters);
  const [tickets, setTickets] = useState<TicketDto[] | null>(null);
  const [cursor, setCursor] = useState('');
  const [failed, setFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const request = useRef(0);

  const reload = useCallback(async () => {
    const turn = ++request.current;
    const r = await apiRequest<Page>(url);
    // An older answer never replaces the list of the filters chosen since.
    if (turn !== request.current) return;
    setFailed(!r.ok);
    setMoreFailed(false);
    setLoadingMore(false);
    setTickets(r.ok ? r.data.tickets ?? [] : null);
    setCursor(r.ok ? r.data.next_cursor ?? '' : '');
  }, [url]);

  const loadMore = async () => {
    if (!cursor || loadingMore) return;
    const turn = request.current;
    setLoadingMore(true);
    const r = await apiRequest<Page>(ticketListUrl(filters, cursor));
    if (turn !== request.current) return;
    setLoadingMore(false);
    setMoreFailed(!r.ok);
    if (!r.ok) return;
    setTickets((shown) => appendPage(shown ?? [], r.data.tickets ?? []));
    setCursor(r.data.next_cursor ?? '');
  };

  useEffect(() => {
    const onChange = () => void reload();
    onChange();
    window.addEventListener(TICKETS_CHANGED, onChange);
    return () => window.removeEventListener(TICKETS_CHANGED, onChange);
  }, [reload]);

  return { tickets, failed, reload, hasMore: cursor !== '', loadMore, loadingMore, moreFailed };
}
