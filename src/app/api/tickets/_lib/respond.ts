/** Shared answers of the ticket configuration routes (v2.2-e): off is a 404 before anything is read; refusals are codes. */
import type { NextResponse } from 'next/server';

import { TicketConfigError } from '@/lib/customer-tickets/errors';
import { appointmentErrorResponse, json } from '../../appointments/_lib/http';

export const notFound = (): NextResponse => json({ error: 'Not found', code: 'not_found' }, 404);

export function ticketErrorResponse(error: unknown): NextResponse {
  if (error instanceof TicketConfigError) return json({ error: error.code, code: error.code }, error.status);
  return appointmentErrorResponse(error);
}
