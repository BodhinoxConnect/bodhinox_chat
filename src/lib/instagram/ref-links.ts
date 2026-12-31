// Instagram ref links (Stage 3): https://ig.me/m/<username>?ref=<key> opens a
// chat with the account and tells Bodhinox which link was used. Pure: no I/O,
// safe in client components (the ig_ref trigger editor and the Ref links page
// build links with it; the webhook path checks inbound refs with it).
//
// Two shapes on purpose:
// - IG_REF_KEY is what an author may create: short, URL-safe, readable.
// - IG_REF_STORED is what contact_channel_identities.last_ref accepts (its
//   CHECK, migration 20261117130300): Meta passes the ref through as typed, so
//   an inbound ref from a link Bodhinox did not make may be longer or use the
//   other characters Meta allows. Anything else is dropped, never stored.
// A ref is a label, not a secret or a tenant selector: the webhook still finds
// the workspace from the Instagram account the message arrived on.

/** A ref key an author may put in an ig_ref trigger (and so in a generated link). */
export const IG_REF_KEY = /^[A-Za-z0-9_-]{1,64}$/;
/** A ref Bodhinox may store from an inbound message (Meta allows a-z, A-Z, 0-9 and +/=-.:_ up to 250). */
export const IG_REF_STORED = /^[A-Za-z0-9_=+/.:-]{1,250}$/;
/**
 * The data a link may carry after its key (A06): `?ref=<key>=<data>`. Meta allows only letters, digits, - _ and = in a ref,
 * and a key cannot hold "=". Anybody can change it in the address: a label, never proof of who someone is or what they agreed to.
 */
export const IG_REF_DATA = /^[A-Za-z0-9_-]{1,64}$/;
/** An Instagram username (letters, digits, periods, underscores; at most 30). */
const IG_USERNAME = /^[A-Za-z0-9._]{1,30}$/;

export function isRefKey(value: unknown): value is string {
  return typeof value === 'string' && IG_REF_KEY.test(value);
}

/** The ref of an inbound referral, trimmed, or null when there is none or it does not fit what we store. */
export function normalizeInboundRef(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const ref = value.trim();
  return IG_REF_STORED.test(ref) ? ref : null;
}

/** Whether a trigger's keys include this ref (case-insensitive; keys that are not valid never match). */
export function refKeyMatches(keys: readonly unknown[], ref: string): boolean {
  const wanted = ref.toLowerCase();
  return keys.some((key) => isRefKey(key) && key.toLowerCase() === wanted);
}

/**
 * The key and data of an inbound ref that has a "=" (A06), or null when it has none or no valid key before it. Data that is
 * missing, too long or holds another character (a second "=" too) is dropped: the key still counts.
 */
export function splitRefData(value: unknown): { key: string; data: string | null } | null {
  if (typeof value !== 'string') return null;
  const ref = value.trim();
  const at = ref.indexOf('=');
  const key = ref.slice(0, at);
  if (at < 0 || !isRefKey(key)) return null;
  const data = ref.slice(at + 1);
  return { key, data: IG_REF_DATA.test(data) ? data : null };
}

/**
 * The id of one tap on a link by somebody who already has a chat (A06, flows/ref-start.ts): the job's key and the message id of
 * the run it starts, `flow-ref:<instagram account>:<identity>:<Meta's time in ms>`.
 */
export const refTapId = (instagramAccountId: string, identityId: string, at: number): string => `flow-ref:${instagramAccountId}:${identityId}:${at}`;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const REF_TAP = new RegExp(`^flow-ref:${UUID}:${UUID}:(\\d{13})$`);

/** When the tap was, or null when this is not the id of one. */
export function refTapTime(id: unknown): Date | null {
  const match = typeof id === 'string' ? REF_TAP.exec(id) : null;
  return match ? new Date(Number(match[1])) : null;
}

/**
 * The link that opens a chat with `username` carrying `ref` and, when given, `data`; null when any of them is not valid.
 * The "=" before the data is written as it is: Meta names it as allowed, and nobody promises that "%3D" arrives as "=".
 */
export function refLinkUrl(username: string, ref: string, data = ''): string | null {
  const name = username.trim().replace(/^@/, '');
  if (!IG_USERNAME.test(name) || !isRefKey(ref) || (data && !IG_REF_DATA.test(data))) return null;
  return `https://ig.me/m/${name}?ref=${encodeURIComponent(ref)}${data ? `=${data}` : ''}`;
}

/**
 * A ref key from what an author typed: spaces become hyphens, other
 * characters a key cannot hold are dropped, and it is cut to 64. Empty when
 * nothing usable is left.
 */
export function toRefKey(text: string): string {
  return text.trim().replace(/\s+/g, '-').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
}
