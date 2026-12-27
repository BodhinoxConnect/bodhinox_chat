// A06, feature 146: "Use the contact's own time zone" on a smart delay and on conditions for time, day and date.
//
// The zone comes from the country of the phone number, and only when every zone of that country shows the same clock today
// and at three more dates over the year. Any other number does not say where the person is: the caller then uses the step's
// own zone, then the workspace's. The number, the country and the zone are never written to a log or a run event. The run log
// still shows which path a condition took and when a step ran, so the zone is an aid to timing, not a kept secret.
import type { TenantTransaction } from '@/lib/db/tenant';
import { countryForPhone } from '@/lib/analytics/rate-card';
import { zonesOfCountry } from '@/lib/geo/time-zone-country';
import { flowStepOptionsEnabled } from './extra-steps-flag';

/** Today and a quarter, a half and three quarters of a year on: zones that change their clocks on other days differ at one of them. */
const CHECKED_DAYS = [0, 91, 182, 273];
/** Calling codes that countryForPhone gives to one country although another with a different clock shares them (+262: Réunion and Mayotte). */
const SHARED_CODE = new Set(['RE']);

/** The zone's distance from UTC, such as "GMT+04:00". Throws for a zone this Node does not know. */
const offsetAt = (timeZone: string, at: number): string | undefined =>
  new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }).formatToParts(at).find((part) => part.type === 'timeZoneName')?.value;

/** The time zone of a phone number, or null when the number does not decide it. */
export function phoneTimeZone(phone: string | null | undefined, now: Date = new Date()): string | null {
  const country = phone ? countryForPhone(phone) : 'ZZ';
  const zones = SHARED_CODE.has(country) ? [] : zonesOfCountry(country);
  if (!zones.length) return null;
  try {
    const same = CHECKED_DAYS.every((days) => {
      const at = now.getTime() + days * 86_400_000;
      const clock = offsetAt(zones[0], at);
      return clock !== undefined && zones.every((zone) => offsetAt(zone, at) === clock);
    });
    return same ? zones[0] : null;
  } catch {
    return null;
  }
}

/** Whether a step asks for the contact's own zone and FLOW_STEP_OPTIONS_ENABLED lets it. Off, the tick is ignored. */
export function usesContactTimeZone(config: unknown): boolean {
  return flowStepOptionsEnabled() && (config as { contact_timezone?: unknown } | null)?.contact_timezone === true;
}

/** phoneTimeZone of a stored contact of this workspace. */
export async function contactTimeZone(tx: TenantTransaction, accountId: string, contactId: string | null, now?: Date): Promise<string | null> {
  if (!contactId) return null;
  const [row] = await tx.$queryRaw<{ phone: string | null }[]>`SELECT phone FROM contacts WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`;
  return phoneTimeZone(row?.phone, now);
}
