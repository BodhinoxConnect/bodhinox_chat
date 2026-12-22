// Zoho Bookings: the fixed mapping of the `bookingInfo` map its custom function posts. Pure. Zoho has no signed
// webhook, so the secret address is the only credential. To confirm with a real booking before the switch goes on:
// the format of iso_start_time and the `status` words. A time we cannot read exactly is skipped as no_time.
import { email, httpsUrl, instant, obj, phoneOf, text, type MappedBooking, type MappingOptions } from './booking';

/** An object, or the object a JSON string holds (a form post sends maps as text). */
function objectOrJson(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return obj(value);
  try {
    return obj(JSON.parse(value));
  } catch {
    return {};
  }
}

export function mapZohoBooking(body: Record<string, unknown>, queryEvent: string | null, options: MappingOptions): MappedBooking {
  const wrapped = objectOrJson(body.booking);
  const b = Object.keys(wrapped).length ? wrapped : body;
  const event = text(body.event, 40)?.toLowerCase() ?? text(queryEvent, 40)?.toLowerCase() ?? null;
  const cancelled = event ? event === 'cancelled' || event === 'canceled' : /cancel/i.test(text(b.status, 60) ?? '');
  if (event && !cancelled && event !== 'booked' && event !== 'rescheduled') return { kind: 'skip', reason: 'unknown_event' };
  const externalId = text(b.booking_id, 201);
  if (!externalId || externalId.length > 200) return { kind: 'skip', reason: 'no_id' };
  const phone = options.phoneField ? objectOrJson(b.customer_more_info)[options.phoneField] : b.customer_contact_no;
  return {
    // Posts carry no order: a late or repeated "booked" must not move the booking back, so only a move moves it.
    kind: cancelled ? 'cancelled' : event === 'booked' ? 'booked' : 'upsert',
    externalId,
    previousExternalId: null,
    rescheduled: false,
    startAt: instant(b.iso_start_time),
    endAt: instant(b.iso_end_time),
    serviceName: text(b.service_name, 120),
    meetingUrl: httpsUrl(b.join_link),
    ...phoneOf(phone, options.defaultCountryCode),
    name: text(b.customer_name, 120),
    email: email(b.customer_email),
  };
}
