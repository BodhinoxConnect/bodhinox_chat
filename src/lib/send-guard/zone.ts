// The contact's own time zone, when their number's country has exactly one. Contacts have no time zone column, so this
// is what "when known" means; any other number uses the workspace's zone (the caller's fallback).
import { countryForPhone } from '@/lib/analytics/rate-card';

const SINGLE_ZONE: Record<string, string> = {
  IN: 'Asia/Kolkata', LK: 'Asia/Colombo', NP: 'Asia/Kathmandu', BD: 'Asia/Dhaka', PK: 'Asia/Karachi',
  AE: 'Asia/Dubai', SA: 'Asia/Riyadh', QA: 'Asia/Qatar', KW: 'Asia/Kuwait', BH: 'Asia/Bahrain', OM: 'Asia/Muscat',
  SG: 'Asia/Singapore', MY: 'Asia/Kuala_Lumpur', TH: 'Asia/Bangkok', VN: 'Asia/Ho_Chi_Minh', PH: 'Asia/Manila',
  JP: 'Asia/Tokyo', KR: 'Asia/Seoul', HK: 'Asia/Hong_Kong',
  GB: 'Europe/London', DE: 'Europe/Berlin', FR: 'Europe/Paris', IT: 'Europe/Rome', NL: 'Europe/Amsterdam', TR: 'Europe/Istanbul',
  ZA: 'Africa/Johannesburg', NG: 'Africa/Lagos', KE: 'Africa/Nairobi', EG: 'Africa/Cairo',
};

/** An IANA zone, or null for a country with several zones (US, CA, BR, RU, AU, ID, MX), a BSUID or an unknown number. */
export function contactTimeZone(phone: string | null | undefined): string | null {
  return phone ? SINGLE_ZONE[countryForPhone(phone)] ?? null : null;
}
