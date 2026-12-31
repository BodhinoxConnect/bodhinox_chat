// The phones that may get push alerts for the signed-in member in this workspace (any member, own phones only).
// GET  /api/notifications/devices: 200 { available, devices: [{ id, platform, name, enabled, this_device, last_seen_at }] };
//      { available: false, devices: [] } while PHONE_PUSH_ENABLED is off.
// POST /api/notifications/devices: { platform: 'android' | 'ios', token, deviceName?, appVersion? } registers this phone, or
//      takes it over from the member or workspace that had it. 200 { device }; 400 invalid_device; 409 device_limit (10 phones);
//      404 push_disabled while the switch is off. The token is never in an answer.

import { toErrorResponse } from '@/lib/auth/account';
import { requireSession } from '@/lib/auth/session';
import { listPhones, parsePhone, phonePushEnabled, registerPhone } from '@/lib/notifications/phone-devices';
import { phoneAnswer, phoneRefusal, phoneWrite } from '@/lib/notifications/phone-devices-http';

export async function GET(request: Request) {
  try {
    const session = await requireSession(request);
    const available = phonePushEnabled();
    return phoneAnswer({ available, devices: available ? await listPhones(session) : [] });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  return phoneWrite(request, async (member, body) => {
    const phone = parsePhone(body);
    return phone ? phoneAnswer({ device: await registerPhone(member, phone) }) : phoneRefusal('invalid_device', 400);
  });
}
