// The places a workspace sends often (its shop, a pickup point), for the Send a location window.
// Kept in this browser, per workspace: there is no table for them yet.
import type { SendLocationPayload } from "./location-dialog";

export interface SavedPlace extends SendLocationPayload {
  id: string;
  name: string;
}

const MAX_PLACES = 20;
const PREFIX = "inbox:places:";
const keyOf = (accountId: string) => `${PREFIX}${accountId}`;
const inRange = (value: unknown, limit: number): value is number => typeof value === "number" && Math.abs(value) <= limit;

/** The saved places, newest first; anything unreadable is left out. */
export function loadPlaces(accountId: string | null | undefined): SavedPlace[] {
  if (!accountId) return [];
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(keyOf(accountId)) ?? "[]");
    if (!Array.isArray(stored)) return [];
    return stored.filter((p): p is SavedPlace =>
      !!p && typeof p.id === "string" && typeof p.name === "string" && !!p.name
      && (p.address === undefined || typeof p.address === "string") && inRange(p.latitude, 90) && inRange(p.longitude, 180));
  } catch {
    return [];
  }
}

/** Stores the list (at most 20); false when the browser refuses. */
export function storePlaces(accountId: string | null | undefined, places: SavedPlace[]): boolean {
  if (!accountId) return false;
  try {
    localStorage.setItem(keyOf(accountId), JSON.stringify(places.slice(0, MAX_PLACES)));
    return true;
  } catch {
    return false;
  }
}

/** Removes every workspace's saved places from this browser; called on sign-out, as the next person may be someone else. */
export function forgetPlaces(): void {
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith(PREFIX)) localStorage.removeItem(key);
  } catch {
    // Storage blocked: nothing was kept.
  }
}

/**
 * The map point in what was pasted: "17.4126, 78.4482" or a full Google Maps link.
 * A place's own pin (!3d…!4d…) wins over the middle of the map (@…). Short links
 * (maps.app.goo.gl) hold no point, so they are not read. Nor are directions (/dir/): they hold several places.
 * Two typed whole numbers ("17,41") are refused: that is as likely 17.41 with a decimal comma as a point.
 */
export function readMapPoint(input: string): { latitude: string; longitude: string } | null {
  let text = input.trim();
  try {
    text = decodeURIComponent(text);
  } catch {
    // Not a link, or a badly encoded one: read it as it is.
  }
  if (/\/dir(?:[/?]|$)/.test(text) || /^-?\d+\s*[,\s]\s*-?\d+$/.test(text)) return null;
  const n = "(-?\\d{1,3}(?:\\.\\d+)?)";
  const patterns = [`^${n}\\s*[,\\s]\\s*${n}$`, `!3d${n}!4d${n}`, `[?&](?:q|query|ll|destination)=(?:loc:)?${n},\\s*\\+?${n}`, `@${n},${n}`];
  for (const pattern of patterns) {
    const found = text.match(new RegExp(pattern));
    if (found && Math.abs(Number(found[1])) <= 90 && Math.abs(Number(found[2])) <= 180) return { latitude: found[1], longitude: found[2] };
  }
  return null;
}
