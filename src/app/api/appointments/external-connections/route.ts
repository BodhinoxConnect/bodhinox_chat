// Booking apps connected to this workspace (v2.2-h): list, and connect Calendly or Zoho Bookings. Admins who may change
// appointment settings only. 404 while EXTERNAL_BOOKINGS_ENABLED is off, before anything else.
import { inTenantOpen, json, mutationLimit, readJson, staffCaller } from '../_lib/http';
import { externalBookingsEnabled } from '@/lib/integrations/external-bookings/config';
import { bodyObject, connectionError, connectionNotFound } from './_lib/http';
import { createConnection, listConnections } from '@/lib/integrations/external-bookings/store';

export async function GET(request: Request) {
  if (!externalBookingsEnabled()) return connectionNotFound();
  try {
    const caller = await staffCaller(request, { min: 'admin', permission: 'appointments.settings' });
    return json({ connections: await inTenantOpen(caller, (tx) => listConnections(tx, caller.accountId)) });
  } catch (error) {
    return connectionError(error);
  }
}

export async function POST(request: Request) {
  if (!externalBookingsEnabled()) return connectionNotFound();
  try {
    const caller = await staffCaller(request, { min: 'admin', mutation: true, permission: 'appointments.settings' });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    const { connection, url } = await createConnection(caller.tenant, bodyObject(await readJson(request)));
    // The address is shown this once, and only for Zoho Bookings (Calendly already has it).
    return json({ connection, ...(url ? { url } : {}) }, 201);
  } catch (error) {
    return connectionError(error);
  }
}
