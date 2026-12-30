// The map pin step (send_location, A05). Pure and client-safe: the engine, validator, preview and builder read it here.
import { LOCATION_ADDRESS_MAX, LOCATION_NAME_MAX, parseSendLocation, type SendLocation } from '@/lib/whatsapp/send-location';

/** A typed coordinate; an empty or non-numeric one (a {{placeholder}} too) is NaN, never 0. */
const coordinate = (value: unknown): number =>
  typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;

/** `value` cut to `max` without leaving half an emoji. */
const cut = (value: string, max: number): string => value.trim().slice(0, max).replace(/[\uD800-\uDBFF]$/, '');

/**
 * The place the step sends, or null when its coordinates are not usable. `fill` puts the variables into the name and
 * address; a filled text over Meta's limit is cut, so a long customer answer never stops the pin.
 */
export function locationFromStep(config: Record<string, unknown>, fill: (text: string) => string = (text) => text): SendLocation | null {
  const text = (value: unknown, max: number) => (typeof value === 'string' ? cut(fill(value), max) : null);
  return parseSendLocation({
    latitude: coordinate(config.latitude),
    longitude: coordinate(config.longitude),
    name: text(config.name, LOCATION_NAME_MAX),
    address: text(config.address, LOCATION_ADDRESS_MAX),
  });
}
