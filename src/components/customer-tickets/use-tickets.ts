'use client';

/** A contact's customer tickets (v2.2-d). Every list on the page reloads when one of them changes a ticket. */
import { useCallback, useEffect, useRef, useState } from 'react';

import { apiRequest, type ApiFailure } from '@/components/appointments/shared';
import type { TicketDto } from '@/lib/customer-tickets/types';

export const TICKETS_CHANGED = 'bodhinox:tickets-changed';
export const announceTicketsChanged = () => window.dispatchEvent(new Event(TICKETS_CHANGED));

/** Tickets one list loads; a full list may have more behind it. */
export const TICKETS_LIMIT = 50;
export const ticketCount = (count: number): string => (count >= TICKETS_LIMIT ? `${TICKETS_LIMIT}+` : String(count));

export const ticketsUrl = (contactId: string) => `/api/tickets?${new URLSearchParams({ contact_id: contactId, limit: String(TICKETS_LIMIT) })}`;

/** The message (in CustomerTickets.errors) for a failed call. */
export function ticketFailureKey(failure: ApiFailure): 'gone' | 'readOnly' | 'tooMany' | 'closed' | 'failed' {
  if (failure.status === 404) return 'gone';
  if (failure.status === 403) return 'readOnly';
  if (failure.status === 409) return 'closed';
  if (failure.status === 429) return 'tooMany';
  return 'failed';
}

/** tickets is null until the first answer and after a failed one. Key the component by the contact. */
export function useTickets(contactId: string) {
  const url = ticketsUrl(contactId);
  const [tickets, setTickets] = useState<TicketDto[] | null>(null);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  const reload = useCallback(async () => {
    const turn = ++request.current;
    const r = await apiRequest<{ tickets: TicketDto[] }>(url);
    // An older answer never replaces a newer one.
    if (turn !== request.current) return;
    setFailed(!r.ok);
    setTickets(r.ok ? r.data.tickets ?? [] : null);
  }, [url]);
  useEffect(() => {
    const onChange = () => void reload();
    onChange();
    window.addEventListener(TICKETS_CHANGED, onChange);
    return () => window.removeEventListener(TICKETS_CHANGED, onChange);
  }, [reload]);
  return { tickets, failed, reload };
}
