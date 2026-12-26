// A place as Meta's location message takes it. Pure and client-safe: the flow validator reads it in the browser too.

/** A place shared from the inbox composer (`messageType === 'location'`) or by a flow's map pin step. */
export interface SendLocation {
  latitude: number;
  longitude: number;
  name?: string | null;
  address?: string | null;
}

export const LOCATION_NAME_MAX = 100;
export const LOCATION_ADDRESS_MAX = 300;

/** Meta's location message: coordinates in range, name and address short. */
export function parseSendLocation(value: unknown): SendLocation | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const latitude = typeof v.latitude === 'string' ? Number(v.latitude) : v.latitude;
  const longitude = typeof v.longitude === 'string' ? Number(v.longitude) : v.longitude;
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return null;
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) return null;
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) return null;
  const text = (field: unknown, max: number): string | null | undefined => {
    if (field === undefined || field === null) return null;
    if (typeof field !== 'string') return undefined;
    const trimmed = field.trim();
    return trimmed.length > max ? undefined : trimmed || null;
  };
  const name = text(v.name, LOCATION_NAME_MAX);
  const address = text(v.address, LOCATION_ADDRESS_MAX);
  if (name === undefined || address === undefined) return null;
  return { latitude, longitude, name, address };
}
