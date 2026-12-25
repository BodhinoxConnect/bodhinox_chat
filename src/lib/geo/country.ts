// The one country lookup (v1.2-w8; v1.4-p reuses it): the two-letter code an edge in front of the app
// puts in a request header. GEO_COUNTRY_HEADER names that header (for example cf-ipcountry); unset, the
// country is unknown (null). Railway's own edge sends no such header. Set it only when the edge always
// overwrites the header, else a visitor can type their own country: use it for reports, never for access.
// Pure: never reads, returns or logs an IP address. Where it is unknown, the website chat report falls back to the
// country of the visitor's device time zone (time-zone-country.ts, left-c); there is no GeoIP file.

type Env = Record<string, string | undefined>;

/** Two-letter values edges send for "no country" (A1, A2 and T1 already fail the letters check). */
const PLACEHOLDERS = new Set(['XX', 'ZZ', 'EU', 'AP']);

/** The configured header name in lower case, or null when it is unset or not a header name. */
export function geoCountryHeader(env: Env = process.env): string | null {
  const name = env.GEO_COUNTRY_HEADER?.trim().toLowerCase() ?? '';
  return /^[a-z0-9-]{1,64}$/.test(name) ? name : null;
}

/** A country code as its name in `locale`; the code itself when it is not one the browser knows. */
export function countryName(locale: string, code: string): string {
  try {
    return new Intl.DisplayNames(locale, { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** The request's ISO 3166-1 alpha-2 country in upper case, or null when unknown. */
export function countryOf(headers: Headers, env: Env = process.env): string | null {
  const header = geoCountryHeader(env);
  if (!header) return null;
  const code = headers.get(header)?.trim().toUpperCase() ?? '';
  return /^[A-Z]{2}$/.test(code) && !PLACEHOLDERS.has(code) ? code : null;
}
