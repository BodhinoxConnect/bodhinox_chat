// ============================================================
// Shared contact logic for the public API (v1) contact endpoints.
//
// Kept out of the route files so `GET/POST /api/v1/contacts` and
// `GET/PATCH /api/v1/contacts/{id}` share one serializer, one
// find-or-create (built on the same `findExistingContact` dedupe the
// webhook and send path use), and one tag-sync routine.
// ============================================================

import { Prisma } from '@prisma/client';
import type { DataClient } from '@/lib/data/types';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { requireContactRoom } from '@/lib/billing/limits';

import { findExistingContact, isUniqueViolation, pickBestPhoneMatch } from '@/lib/contacts/dedupe';
import { resolveImportTagIds } from '@/lib/contacts/resolve-import-tags';
import { addContactTagAndDispatch } from '@/lib/contacts/tag-events';
import { ContactTagWriteError, removeContactTag } from '@/lib/contacts/tag-write';
import { contactArchiveEnabled, contactToolsEnabled } from '@/lib/contacts/tools-flag';
import { INSTAGRAM_USERNAMES } from '@/lib/contacts/usernames';
import { normalizePhone, parseInternationalPhone, phoneVariants } from '@/lib/whatsapp/phone-utils';

/** Row select that embeds the contact's tags for serialization. */
export const CONTACT_SELECT = '*, contact_tags(tags(*))';

export interface ApiContact {
  id: string;
  phone: string;
  name: string | null;
  email: string | null;
  company: string | null;
  avatar_url: string | null;
  tags: { id: string; name: string; color: string }[];
  created_at: string;
  updated_at: string;
  /** These two only while CONTACT_TOOLS_ENABLED is on (serializeContacts). */
  wa_username?: string | null;
  instagram_usernames?: string[];
  /** A07 (152): when somebody archived it, or null. Only while CONTACT_ARCHIVE_ENABLED is on. */
  archived_at?: string | null;
}

/** Thrown by the helpers below; routes map `.status`/`.message`. */
export class ContactError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ContactError';
    this.status = status;
  }
}

export const CONTACT_PHONE_ERROR =
  "'phone' must be an international phone number with a leading + and country code (e.g. +14155550123)";

type RawTagJoin = { tags: { id: string; name: string; color: string } | null };

/** Flatten a `CONTACT_SELECT` row into the public contact shape, without the usernames and archived_at: answers and webhooks use serializeContacts. */
export function serializeContact(row: Record<string, unknown>): ApiContact {
  const joins = (row.contact_tags as RawTagJoin[] | undefined) ?? [];
  return {
    id: row.id as string,
    phone: row.phone as string,
    name: (row.name as string | null) ?? null,
    email: (row.email as string | null) ?? null,
    company: (row.company as string | null) ?? null,
    avatar_url: (row.avatar_url as string | null) ?? null,
    tags: joins
      .map((j) => j.tags)
      .filter((t): t is NonNullable<RawTagJoin['tags']> => t != null)
      .map((t) => ({ id: t.id, name: t.name, color: t.color })),
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}

/**
 * `CONTACT_SELECT` rows of one workspace as the public API and the contact webhooks show them. While CONTACT_TOOLS_ENABLED
 * is on, each also carries its usernames, read with one query for all rows. SQL because the data client does not offer the
 * identities table. While CONTACT_ARCHIVE_ENABLED is on it also says when it was archived.
 */
export async function serializeContacts(accountId: string, rows: Record<string, unknown>[]): Promise<ApiContact[]> {
  const archive = contactArchiveEnabled();
  const shown = (row: Record<string, unknown>): ApiContact => ({ ...serializeContact(row), ...(archive ? { archived_at: (row.archived_at as string | null) ?? null } : {}) });
  if (!contactToolsEnabled() || !rows.length) return rows.map(shown);
  const found = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ id: string; names: string[] }[]>(Prisma.sql`
    SELECT c.id::text AS id, ${INSTAGRAM_USERNAMES} AS names FROM contacts c
    WHERE c.account_id=${accountId}::uuid AND c.id = ANY(${rows.map((row) => row.id)}::uuid[])`), getWorkerPrisma());
  const names = new Map(found.map((row) => [row.id, row.names]));
  return rows.map((row) => ({
    ...shown(row), wa_username: (row.wa_username as string | null) || null, instagram_usernames: names.get(row.id as string) ?? [],
  }));
}

/**
 * Resolve the audit `user_id` for API-created rows — the SINGLE source
 * of truth used by every public-API write (contacts, messages,
 * broadcasts, resolve-conversation), so the same key's writes are
 * always attributed to the same human. API callers have no logged-in
 * user, so — like the inbound webhook — we attribute writes to the
 * **WhatsApp config owner** (the webhook's own convention; with several
 * numbers, the default number's owner). Contacts
 * can be created before WhatsApp is connected, so we fall back to the
 * account owner when there's no config yet.
 */
export async function resolveAuditUserId(
  db: DataClient,
  accountId: string
): Promise<string> {
  // The default number's owner (a workspace may connect several numbers;
  // the first one connected is the default).
  const { data: config } = await db
    .from('whatsapp_config')
    .select('user_id')
    .eq('account_id', accountId)
    .eq('is_default', true)
    .maybeSingle();
  const configOwner = config?.user_id as string | undefined;
  if (configOwner) return configOwner;

  const { data: account } = await db
    .from('accounts')
    .select('owner_user_id')
    .eq('id', accountId)
    .maybeSingle();
  const owner = account?.owner_user_id as string | undefined;
  if (!owner) {
    throw new ContactError('Account owner could not be resolved', 500);
  }
  return owner;
}

export interface ContactInput {
  phone: string;
  name?: string | null;
  email?: string | null;
  company?: string | null;
}

/**
 * Find (by fuzzy phone match) or create a contact in `accountId`.
 * Returns the contact id and whether it was created. Reuses the shared
 * `findExistingContact` dedupe + unique-violation race backstop so an
 * API-created contact is indistinguishable from a webhook-created one.
 *
 * `enforceLimit` (the public API's create): a new contact is checked against
 * the plan's contacts limit and inserted in the same transaction, so
 * concurrent creates cannot pass it (PlanLimitError, 402). Finding an
 * existing contact never checks. Sends to a number keep creating contacts
 * without the check, like inbound.
 *
 * `unnamed` (with `enforceLimit`): a new contact without a name keeps none, instead of getting its number as one. Names are not masked,
 * so members whose numbers are masked would read the number there.
 */
export async function findOrCreateContact(
  db: DataClient,
  accountId: string,
  auditUserId: string,
  input: ContactInput,
  options: { enforceLimit?: boolean; unnamed?: boolean } = {}
): Promise<{ id: string; created: boolean }> {
  // Raw integrator input: the leading `+` is required so the country
  // code is explicit. A national-format number ("4155551212") would
  // otherwise be persisted and then misdelivered on every later send
  // (issue #586).
  const sanitized = parseInternationalPhone(input.phone);
  if (!sanitized) {
    throw new ContactError(CONTACT_PHONE_ERROR, 400);
  }

  const existing = await findExistingContact(db, accountId, sanitized);
  if (existing) return { id: existing.id, created: false };

  if (options.enforceLimit) {
    const id = await withTenant({ accountId, role: 'owner' }, async (tx) => {
      await requireContactRoom(tx, accountId);
      // A concurrent create of the same number wins the unique index: nothing is inserted here.
      const [row] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO contacts(account_id, user_id, phone, name, email, company)
        VALUES (${accountId}::uuid, ${auditUserId}::uuid, ${sanitized}, ${input.name ?? (options.unnamed ? null : sanitized)}, ${input.email ?? null}, ${input.company ?? null})
        ON CONFLICT DO NOTHING RETURNING id::text AS id`;
      return row?.id ?? null;
    }, getWorkerPrisma());
    if (id) return { id, created: true };
    const raced = await findExistingContact(db, accountId, sanitized);
    if (raced) return { id: raced.id, created: false };
    throw new ContactError('Failed to create contact', 500);
  }

  const { data: created, error } = await db
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: auditUserId,
      phone: sanitized,
      name: input.name ?? sanitized,
      email: input.email ?? null,
      company: input.company ?? null,
    })
    .select('id')
    .single();

  if (error || !created) {
    // Lost a race against a concurrent create — the unique index
    // rejected the duplicate. Re-resolve to the winner.
    if (isUniqueViolation(error)) {
      const raced = await findExistingContact(db, accountId, sanitized);
      if (raced) return { id: raced.id, created: false };
    }
    console.error('[api/v1/contacts] create error:', error);
    throw new ContactError('Failed to create contact', 500);
  }

  return { id: created.id, created: true };
}

/**
 * Replace a contact's tags to exactly match `tagNames` (case-
 * insensitive; missing tags are created). Pass `[]` to clear all tags.
 * Reuses `resolveImportTagIds` so API and CSV-import tag handling stay
 * consistent — but note its `tagIdByKey` map holds EVERY tag in the
 * account (it loads them all for case-insensitive matching), so the
 * desired set must be derived from the *requested* names only, never
 * from the map's values (#560).
 */
export async function setContactTags(
  db: DataClient,
  accountId: string,
  auditUserId: string,
  contactId: string,
  tagNames: string[]
): Promise<void> {
  const { tagIdByKey } = await resolveImportTagIds(db, {
    accountId,
    userId: auditUserId,
    tagNames,
    canCreateTags: true,
  });
  // Same normalization `resolveImportTagIds` applies to `tagNames`
  // (trim, lowercase, skip empty) so every requested name resolves.
  const desired = new Set<string>();
  for (const raw of tagNames) {
    const key = raw.trim().toLowerCase();
    if (!key) continue;
    const tagId = tagIdByKey.get(key);
    if (tagId) desired.add(tagId);
  }

  // Diff against the current joins rather than delete-all-then-insert:
  // a diff only touches tags that actually change, so a mid-operation
  // failure can never wipe tags that were meant to stay. Every write
  // is error-checked and surfaced as a ContactError (→ 500) instead of
  // being swallowed behind a misleading 200.
  const { data: current, error: readErr } = await db
    .from('contact_tags')
    .select('tag_id')
    .eq('contact_id', contactId);
  if (readErr) {
    throw new ContactError('Failed to read contact tags', 500);
  }
  const existing = new Set(
    (current ?? []).map((r) => r.tag_id as string)
  );

  const toAdd = [...desired].filter((id) => !existing.has(id));
  const toRemove = [...existing].filter((id) => !desired.has(id));

  if (toRemove.length > 0) {
    const { error } = await db
      .from('contact_tags')
      .delete()
      .eq('contact_id', contactId)
      .in('tag_id', toRemove);
    if (error) throw new ContactError('Failed to update contact tags', 500);
  }
  if (toAdd.length > 0) {
    for (const tagId of toAdd) {
      try {
        await addContactTagAndDispatch({
          db,
          accountId,
          contactId,
          tagId,
        });
      } catch (error) {
        console.error('[api/v1/contacts] tag add failed:', error);
        throw new ContactError('Failed to update contact tags', 500);
      }
    }
  }
}

export const tagKey = (name: string) => name.trim().toLowerCase();

/** The tag names of a request: 1 to 50, each 1 to 100 characters, once per name whatever the case. Null when unusable. */
export function parseTagNames(input: unknown): string[] | null {
  if (!Array.isArray(input) || input.length < 1 || input.length > 50) return null;
  const names = new Map<string, string>();
  for (const entry of input) {
    const name = typeof entry === 'string' ? entry.trim() : '';
    if (!name || name.length > 100) return null;
    if (!names.has(tagKey(name))) names.set(tagKey(name), name);
  }
  return [...names.values()];
}

/** A failed tag write as a ContactError. Ids only in the log: a database message can carry a tag name. */
function tagWriteError(error: unknown, accountId: string, contactId: string): ContactError {
  if (error instanceof ContactTagWriteError && error.status === 404) return new ContactError('Contact or tag not found', 404);
  console.error('[api/v1/contacts] tag write failed', { accountId, contactId });
  return new ContactError('Failed to update contact tags', 500);
}

/**
 * The ids of the existing tags among `names`, by tagKey(name). A live tag wins over an archived one with the same name, so
 * the API adds the tag its own list shows; then the oldest. SQL because the data client does not know archived_at, and
 * PostgreSQL makes both sides lower case: its lower() and toLowerCase() differ for some letters (Turkish İ, Greek final sigma).
 */
export async function existingTagIds(tx: TenantTransaction, accountId: string, names: string[]): Promise<Map<string, string>> {
  const rows = await tx.$queryRaw<{ id: string; key: string }[]>`
    SELECT DISTINCT ON (w.key) t.id::text AS id, w.key FROM unnest(${names}::text[], ${names.map(tagKey)}::text[]) AS w(name, key)
    JOIN tags t ON t.account_id=${accountId}::uuid AND lower(btrim(t.name))=lower(btrim(w.name))
    ORDER BY w.key, (t.archived_at IS NULL) DESC, t.created_at, t.id`;
  return new Map(rows.map((row) => [row.key, row.id]));
}

/** Adds the named tags and keeps the contact's others; a missing tag is created. Each add fires tag rules and webhooks. */
export async function addContactTagsByName(db: DataClient, accountId: string, auditUserId: string, contactId: string, names: string[]): Promise<void> {
  try {
    const existing = await withTenant({ accountId, role: 'owner' }, (tx) => existingTagIds(tx, accountId, names), getWorkerPrisma());
    const missing = names.filter((name) => !existing.has(tagKey(name)));
    const created = missing.length
      ? (await resolveImportTagIds(db, { accountId, userId: auditUserId, tagNames: missing, canCreateTags: true })).tagIdByKey : null;
    // The resolver's map holds every tag of the workspace: only the requested names count (#560).
    for (const name of names) {
      const tagId = existing.get(tagKey(name)) ?? created?.get(tagKey(name));
      if (!tagId) throw new Error('Tag not resolved');
      await addContactTagAndDispatch({ db, accountId, contactId, tagId });
    }
  } catch (error) {
    throw tagWriteError(error, accountId, contactId);
  }
}

/**
 * Removes the named tags from a contact. Matched on the tags it carries, so a name it does not carry is ignored, nothing
 * is ever created, and two tags that share a name are both removed.
 */
export async function removeContactTagsByName(db: DataClient, accountId: string, contactId: string, names: string[]): Promise<void> {
  const wanted = new Set(names.map(tagKey));
  try {
    const { data, error } = await db.from('contact_tags').select('tag_id, tags(name)').eq('account_id', accountId).eq('contact_id', contactId);
    if (error) throw new Error('Contact tags could not be read');
    for (const row of (data ?? []) as Array<{ tag_id: string; tags: { name: string } | null }>)
      if (row.tags && wanted.has(tagKey(row.tags.name))) await removeContactTag(db, { accountId, contactId, tagId: row.tag_id });
  } catch (error) {
    throw tagWriteError(error, accountId, contactId);
  }
}

/**
 * The contact with this phone number (the same match a create uses), null when there is none. Never creates one. A failed
 * read throws instead of reading as "none" (findExistingContact), or a find-then-create tool would go on to create.
 */
export async function findContactIdByPhone(db: DataClient, accountId: string, rawPhone: string): Promise<string | null | 'invalid'> {
  const phone = parseInternationalPhone(rawPhone);
  if (!phone) return 'invalid';
  const { data, error } = await db.from('contacts').select('id, phone').eq('account_id', accountId)
    .in('phone_normalized', phoneVariants(normalizePhone(phone)));
  if (error) throw new Error('Contact lookup failed');
  return pickBestPhoneMatch((data ?? []) as Array<{ id: string; phone: string }>, phone)?.id ?? null;
}

/** Fetch + serialize a single contact scoped to the account, or null. */
export async function getContactById(
  db: DataClient,
  accountId: string,
  contactId: string
): Promise<ApiContact | null> {
  const { data, error } = await db
    .from('contacts')
    .select(CONTACT_SELECT)
    .eq('id', contactId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error || !data) return null;
  return (await serializeContacts(accountId, [data as Record<string, unknown>]))[0];
}
