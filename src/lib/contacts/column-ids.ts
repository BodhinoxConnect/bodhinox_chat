/** Saved views of the table for each member (src/lib/contacts/views.ts), and the longest name. */
export const MAX_CONTACT_VIEWS = 20;
export const MAX_CONTACT_VIEW_NAME = 60;

/**
 * The Contacts table's optional columns, shared by the browser (column picker) and the server
 * (each member's saved choice, member_preferences.contacts_columns). Every column reads a field
 * GET /api/contacts/bulk/view already returns.
 */
export const CONTACT_COLUMNS = ['channels', 'tags', 'owner', 'city', 'lastSeen', 'email', 'company', 'created'] as const;
export type ContactColumn = (typeof CONTACT_COLUMNS)[number];

/** Shown until the member picks: the table as it was before the picker. */
export const DEFAULT_CONTACT_COLUMNS: readonly ContactColumn[] = ['channels', 'tags', 'owner', 'city', 'lastSeen'];

export const isContactColumn = (value: unknown): value is ContactColumn =>
  typeof value === 'string' && (CONTACT_COLUMNS as readonly string[]).includes(value);

/**
 * A choice to save: an array of known column ids, each at most once (so never more than
 * CONTACT_COLUMNS.length). Returned in table order; null when the input is anything else.
 */
export function parseContactColumnChoice(value: unknown): ContactColumn[] | null {
  if (!Array.isArray(value) || value.length > CONTACT_COLUMNS.length) return null;
  if (!value.every(isContactColumn) || new Set(value).size !== value.length) return null;
  return CONTACT_COLUMNS.filter((column) => value.includes(column));
}

/** A stored value read back: known ids in table order; null (use the defaults) when unset or malformed. */
export function storedContactColumns(value: unknown): ContactColumn[] | null {
  if (!Array.isArray(value)) return null;
  return CONTACT_COLUMNS.filter((column) => value.includes(column));
}
