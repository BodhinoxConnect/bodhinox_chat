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
  /** Runs in the write's own transaction, after the contact and the value it has (`old`) are locked and only when a value is written; a throw undoes the write. */
  onWrite?: (tx: TenantTransaction, old: string | null) => Promise<void>
}

/** 'same' and 'different' only with onlyIfEmpty: the contact already has a value, and nothing was written. */
export type ContactFieldFill = 'written' | 'same' | 'different' | 'refused'

/** How a value the contact already has compares with a new one (letter case and repeated spaces do not count for name, email and company). */
export const sameContactValue = (field: string, old: string, value: string): boolean => {
  const norm = (text: string) => (field.startsWith('custom:') ? text.trim() : text.trim().replace(/\s+/g, ' ').toLowerCase())
  return norm(old) === norm(value)
}
const compared = (field: string, old: string, value: string): ContactFieldFill => (sameContactValue(field, old, value) ? 'same' : 'different')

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
  rawValue: string, options: Pick<ContactFieldWriteOptions, 'onWrite'> = {}): Promise<ContactFieldFill> {
  return writeField(db, accountId, contactId, field, rawValue, { ...options, onlyIfEmpty: true })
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
    return withTenant({ accountId, role: 'owner' }, async (tx): Promise<ContactFieldFill> => {
      const [contact] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM contacts
        WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid FOR UPDATE`
      if (!contact) return 'refused'
      // Locked too: the inbox panel changes a value without locking the contact (a new one waits for the contact, by its key).
      const [old] = await tx.$queryRaw<{ value: string | null }[]>`SELECT value FROM contact_custom_values
        WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND custom_field_id=${customFieldId}::uuid FOR UPDATE`
      if (options.onlyIfEmpty && old?.value && present(old.value)) return compared(field, old.value, value)
      await options.onWrite?.(tx, old?.value ?? null)
      // UNIQUE(contact_id, custom_field_id): repeated runs overwrite rather than duplicate.
      await tx.$executeRaw`INSERT INTO contact_custom_values(account_id, contact_id, custom_field_id, value)
        VALUES(${accountId}::uuid, ${contactId}::uuid, ${customFieldId}::uuid, ${value})
        ON CONFLICT (contact_id, custom_field_id) DO UPDATE SET value=EXCLUDED.value`
      if ((old?.value ?? null) !== value) await queueContactEvent(tx, { accountId, contactId, eventId: options.eventId,
        event: { type: 'field_changed', field, hadValue: present(old?.value), hasValue: present(value) } })
      return 'written'
    }, getWorkerPrisma()).catch(() => { throw new Error('Custom field write failed') })
  }
  if (!(WRITABLE_CONTACT_FIELDS as readonly string[]).includes(field)) return 'refused'
  // A fixed column name from the list above, never input.
  const column = Prisma.raw(field)
  return withTenant({ accountId, role: 'owner' }, async (tx): Promise<ContactFieldFill> => {
    const [old] = await tx.$queryRaw<{ value: string | null }[]>(Prisma.sql`SELECT ${column}::text AS value FROM contacts
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid FOR UPDATE`)
    if (!old) return 'refused'
    if (options.onlyIfEmpty && old.value && present(old.value)) return compared(field, old.value, value)
    await options.onWrite?.(tx, old.value)
    await tx.$executeRaw(Prisma.sql`UPDATE contacts SET ${column}=${value}, updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${contactId}::uuid`)
    if (old.value !== value) await queueContactEvent(tx, { accountId, contactId, eventId: options.eventId,
      event: { type: 'field_changed', field, hadValue: present(old.value), hasValue: present(value) } })
    return 'written'
  }, getWorkerPrisma()).catch(() => { throw new Error('Contact field write failed') })
}
