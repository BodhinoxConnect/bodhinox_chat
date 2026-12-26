// One of the signed-in member's own phones in this workspace; any other id answers 404 not_found.
// PATCH  /api/notifications/devices/{id}: { enabled: boolean }. 200 { device }; 400 invalid_device.
// DELETE /api/notifications/devices/{id}: 200 { removed: true }.
// Both: 404 push_disabled while PHONE_PUSH_ENABLED is off.

import { z } from 'zod';

import { removePhone, setPhoneEnabled } from '@/lib/notifications/phone-devices';
import { phoneAnswer, phoneRefusal, phoneWrite } from '@/lib/notifications/phone-devices-http';

type Context = { params: Promise<{ id: string }> };
const isId = (id: string) => z.string().uuid().safeParse(id).success;

export async function PATCH(request: Request, { params }: Context) {
  const { id } = await params;
  return phoneWrite(request, async (member, body) => {
    const enabled = (body as { enabled?: unknown } | null)?.enabled;
    if (typeof enabled !== 'boolean') return phoneRefusal('invalid_device', 400);
    const device = isId(id) ? await setPhoneEnabled(member, id, enabled) : null;
    return device ? phoneAnswer({ device }) : phoneRefusal('not_found', 404);
  });
}

export async function DELETE(request: Request, { params }: Context) {
  const { id } = await params;
  return phoneWrite(request, async (member) =>
    isId(id) && await removePhone(member, id) ? phoneAnswer({ removed: true }) : phoneRefusal('not_found', 404));
}
