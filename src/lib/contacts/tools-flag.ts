// A07 switches for contacts, all off (unset or anything but `true`), read at run time. Their own light module, so screens and
// the worker can read one without loading the database client. No build variable: the browser learns them from the server's answers.

/**
 * CONTACT_TOOLS_ENABLED (worker first, then web): saved views, tag tools, usernames in the export and the public API, the
 * import history and activity details. Off, their routes answer 404 and their fields are gone; what was stored stays.
 */
export function contactToolsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CONTACT_TOOLS_ENABLED === 'true';
}

/**
 * CONTACT_ARCHIVE_ENABLED (worker first, then web): archive and restore contacts. Off, nobody can archive and the table shows
 * everybody. Audiences must NOT ask this switch: an archived contact stays out of them either way.
 */
export function contactArchiveEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CONTACT_ARCHIVE_ENABLED === 'true';
}

/** Which archived contacts the table and the export show (compileAudienceFilter): none, or only those (`only`); with the switch off everybody. Not for audiences. */
export const shownArchived = (only = false): 'hide' | 'only' | 'any' => (contactArchiveEnabled() ? (only ? 'only' : 'hide') : 'any');

/** CONTACT_BULK_SEQUENCE_ENABLED (web): add many contacts to a sequence, which sends to customers. Off, the action is refused. */
export function contactBulkSequenceEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CONTACT_BULK_SEQUENCE_ENABLED === 'true';
}
/** The most contacts one press puts into a sequence, which sends to them. */
export const MAX_BULK_SEQUENCE = 5_000;

/** CONTACT_ADDRESSES_ENABLED (web): the buyer's saved addresses on the contact and "Deliver to" on a new order. Off, the routes answer 404. */
export function contactAddressesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CONTACT_ADDRESSES_ENABLED === 'true';
}
