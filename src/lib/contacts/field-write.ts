// One writer for contact fields set by automations and flows.

import { Prisma } from '@prisma/client'
import type { DataClient } from '@/lib/data/types'
import { withTenant, type TenantTransaction } from '@/lib/db/tenant'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { queueContactEvent } from './tag-write'
import { fieldType, normalizeFieldValue, type TypedField } from './custom-field-types'

import { WRITABLE_CONTACT_FIELDS } from './writable-fields'
export { WRITABLE_CONTACT_FIELDS }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const present = (value: string | null | undefined): boolean => typeof value === 'string' && value.trim() !== ''

export interface ContactFieldWriteOptions {
  /** The originating contact event an automation run passes on (loop guard); omitted, the write is a new event. */
  eventId?: string
}

/** 'same' and 'different' only with onlyIfEmpty: the contact already has a value, and nothing was written. */
export type ContactFieldFill = 'written' | 'same' | 'different' | 'refused'

/** How a value the contact already has compares with a new one (letter case and repeated spaces do not count for name, email and company). */
const compared = (field: string, old: string, value: string): ContactFieldFill => {
  const norm = (text: string) => (field.startsWith('custom:') ? text.trim() : text.trim().replace(/\s+/g, ' ').toLowerCase())
  return norm(old) === norm(value) ? 'same' : 'different'
}

/**
 * Writes `name` / `email` / `company`, or a custom field given as
 * `custom:<custom_field_id>`. Returns false when the field is not
 * writable, the custom field is not this account's, the value does not fit
 * a number, date or choice field (custom-field-types.ts), or the contact is
 * not this account's.
 *
 * Stage 5: when the value really changes, the field_changed event (field id
 * and whether it had and has a value, never the values) is queued for the
 * matching automations in the same transaction as the write.
 */
export async function writeContactField(db: DataClient, accountId: string, contactId: string, field: string, rawValue: string,
  options: ContactFieldWriteOptions = {}): Promise<boolean> {
  return (await writeField(db, accountId, contactId, field, rawValue, options)) === 'written'
}

/**
 * writeContactField for a value from someone who may not be the contact (a forwarded personal form link): fills an
 * empty field only. A field that has a value is left alone, with no event, and the answer says whether it was the same.
 */
export async function fillEmptyContactField(db: DataClient, accountId: string, contactId: string, field: string,
  rawValue: string): Promise<ContactFieldFill> {
  return writeField(db, accountId, contactId, field, rawValue, { onlyIfEmpty: true })
}

async function writeField(db: DataClient, accountId: string, contactId: string, field: string, rawValue: string,
  options: ContactFieldWriteOptions & { onlyIfEmpty?: boolean }): Promise<ContactFieldFill> {
  if (!UUID.test(contactId)) return 'refused'
  let value = rawValue
  if (field.startsWith('custom:')) {
    const customFieldId = field.slice('custom:'.length)
    if (!UUID.test(customFieldId)) return 'refused'
    // Defense in depth: the worker client is scoped, but confirm the field
    // definition belongs to this account before writing.
    const { data: definition } = await db
      .from('custom_fields')
      .select('id,field_type,field_options')
      .eq('id', customFieldId)
      .eq('account_id', accountId)
      .maybeSingle()
    if (!definition) return 'refused'
    // A number, date or choice field only stores a value of its type; text takes any value as before.
    if (fieldType(definition as TypedField) !== 'text') {
      const typed = normalizeFieldValue(definition as TypedField, value)
      if (!typed.ok) return 'refused'
      value = typed.value
    }
    return withTenant({ accountId, role: 'owner' }, (tx) => storeField(tx, accountId, contactId, field, value, options), getWorkerPrisma())
      .catch(() => { throw new Error('Custom field write failed') })
  }
  if (!(WRITABLE_CONTACT_FIELDS as readonly string[]).includes(field)) return 'refused'
  return withTenant({ accountId, role: 'owner' }, (tx) => storeField(tx, accountId, contactId, field, value, options), getWorkerPrisma())
    .catch(() => { throw new Error('Contact field write failed') })
}

/** The one place a value is stored, for a field and value already checked. Null clears it. The event is queued with the write. */
async function storeField(tx: TenantTransaction, accountId: string, contactId: string, field: string, value: string | null,
  options: ContactFieldWriteOptions & { onlyIfEmpty?: boolean }): Promise<ContactFieldFill> {
  const old = await lockContactField(tx, accountId, contactId, field)
  if (!old) return 'refused'
  if (options.onlyIfEmpty && old.value && present(old.value)) return compared(field, old.value, value ?? '')
  if (field.startsWith('custom:')) {
    const customFieldId = field.slice('custom:'.length)
    if (value === null) await tx.$executeRaw`DELETE FROM contact_custom_values
      WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND custom_field_id=${customFieldId}::uuid`
    // UNIQUE(contact_id, custom_field_id): repeated runs overwrite rather than duplicate.
    else await tx.$executeRaw`INSERT INTO contact_custom_values(account_id, contact_id, custom_field_id, value)
      VALUES(${accountId}::uuid, ${contactId}::uuid, ${customFieldId}::uuid, ${value})
      ON CONFLICT (contact_id, custom_field_id) DO UPDATE SET value=EXCLUDED.value`
  } else {
    await tx.$executeRaw(Prisma.sql`UPDATE contacts SET ${builtIn(field)}=${value}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`)
  }
  if (old.value !== value) await queueContactEvent(tx, { accountId, contactId, eventId: options.eventId,
    event: { type: 'field_changed', field, hadValue: present(old.value), hasValue: present(value) } })
  return 'written'
}

// ---- inside the caller's transaction (ca2-a) ------------------------------------------------------------------------
// For a caller that must save the value together with its own rows. Worker role; the contact row is locked first.

/** What an AI call may fill: the fields above and the city. Never the phone number. */
export const CAPTURABLE_CONTACT_FIELDS = [...WRITABLE_CONTACT_FIELDS, 'city'] as const

/** A fixed column name from the list above, never input. */
function builtIn(field: string): Prisma.Sql {
  if (!(CAPTURABLE_CONTACT_FIELDS as readonly string[]).includes(field)) throw new Error('Not a contact field')
  return Prisma.raw(field)
}

/** Locks the contact and reads the field. Null: no such contact in this workspace. */
export async function lockContactField(tx: TenantTransaction, accountId: string, contactId: string, field: string): Promise<{ value: string | null } | null> {
  if (!field.startsWith('custom:')) {
    const [row] = await tx.$queryRaw<{ value: string | null }[]>(Prisma.sql`SELECT ${builtIn(field)}::text AS value FROM contacts
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid FOR UPDATE`)
    return row ?? null
  }
  const [contact] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM contacts
    WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid FOR UPDATE`
  if (!contact) return null
  const [old] = await tx.$queryRaw<{ value: string | null }[]>`SELECT value FROM contact_custom_values
    WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND custom_field_id=${field.slice('custom:'.length)}::uuid`
  return { value: old?.value ?? null }
}

/**
 * writeContactField inside `tx`, with the same checks and event; it also takes the city. `restore` puts an earlier value back
 * exactly as it was (null: the field had none), also one that would not pass today's type check.
 */
export async function writeContactFieldTx(tx: TenantTransaction, accountId: string, contactId: string, field: string, value: string | null,
  options: { onlyIfEmpty?: boolean; restore?: boolean } = {}): Promise<ContactFieldFill> {
  if (!UUID.test(contactId)) return 'refused'
  if (!field.startsWith('custom:'))
    return (CAPTURABLE_CONTACT_FIELDS as readonly string[]).includes(field) ? storeField(tx, accountId, contactId, field, value, options) : 'refused'
  const customFieldId = field.slice('custom:'.length)
  if (!UUID.test(customFieldId)) return 'refused'
  const [definition] = await tx.$queryRaw<TypedField[]>`SELECT field_type, field_options FROM custom_fields
    WHERE account_id=${accountId}::uuid AND id=${customFieldId}::uuid`
  if (!definition) return 'refused'
  if (options.restore || value === null) return storeField(tx, accountId, contactId, field, value, options)
  const typed = normalizeFieldValue(definition, value)
  return typed.ok ? storeField(tx, accountId, contactId, field, typed.value, options) : 'refused'
}

/** Does `value` say the same as what the contact already has? */
export const sameFieldValue = (field: string, old: string, value: string): boolean => compared(field, old, value) === 'same'
