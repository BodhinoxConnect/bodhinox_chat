// Shared answers of the settings routes under /api/appointments/external-connections.
import type { NextResponse } from 'next/server';

import { appointmentErrorResponse, json } from '../../_lib/http';
import { CalendlyConnectError } from '@/lib/integrations/external-bookings/calendly-api';
import { BookingConnectionInputError } from '@/lib/integrations/external-bookings/store';

/** The switch is off, or the connection is not this workspace's. */
export const connectionNotFound = () => json({ error: 'Not found' }, 404);

export function connectionError(error: unknown): NextResponse {
  if (!(error instanceof BookingConnectionInputError || error instanceof CalendlyConnectError)) return appointmentErrorResponse(error);
  const { code } = error;
  const status = code === 'connection_limit' || code === 'calendly_exists' || code === 'calendly_connected' ? 409
    : code === 'calendly_unavailable' ? 502
      : code.endsWith('_not_found') || code.startsWith('calendly_') ? 422 : 400;
  return json({ error: 'Invalid connection', code }, status);
}

export const bodyObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
