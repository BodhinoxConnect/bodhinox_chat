// One connected booking app (v2.2-h): change its settings, or remove it. Another workspace's id is not found.
import { inTenantOpen, isId, json, mutationLimit, readJson, staffCaller } from '../../_lib/http';
import { externalBookingsEnabled } from '@/lib/integrations/external-bookings/config';
import { bodyObject, connectionError, connectionNotFound } from '../_lib/http';
import { deleteConnection, updateConnection } from '@/lib/integrations/external-bookings/store';

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Context) {
  if (!externalBookingsEnabled()) return connectionNotFound();
  try {
    const caller = await staffCaller(request, { min: 'admin', mutation: true, permission: 'appointments.settings' });
    const { id } = await params;
    if (!isId(id)) return connectionNotFound();
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    const patch = bodyObject(await readJson(request));
    const connection = await inTenantOpen(caller, (tx) => updateConnection(tx, caller.tenant, id, patch));
    return connection ? json({ connection }) : connectionNotFound();
  } catch (error) {
    return connectionError(error);
  }
}

export async function DELETE(request: Request, { params }: Context) {
  if (!externalBookingsEnabled()) return connectionNotFound();
  try {
    const caller = await staffCaller(request, { min: 'admin', mutation: true, permission: 'appointments.settings' });
    const { id } = await params;
    if (!isId(id)) return connectionNotFound();
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    return (await inTenantOpen(caller, (tx) => deleteConnection(tx, caller.tenant, id))) ? json({ status: 'deleted' }) : connectionNotFound();
  } catch (error) {
    return connectionError(error);
  }
}
