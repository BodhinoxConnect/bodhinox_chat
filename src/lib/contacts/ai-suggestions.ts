/**
 * Contact details the AI heard in a recorded call that differ from what the contact has (v3.4-b, ai_contact_suggestions). Server only.
 * The job in src/lib/ai/call-details.ts inserts them; here a member lists the waiting ones of a contact, and uses or dismisses one.
 *
 * Who: a suggestion is seen by a member who may see its call (callVisibleSql) and decided by an agent or above who may (the route checks
 * the role, and the database again for a dismissal). With a custom role "may see" goes by its level for calls, which the routes pass.
 * Numbers inside a value are masked for a masked member; using one never needs to show it.
 * While AI_CONTACT_DETAILS_V2_ENABLED is off there is nothing to see or decide. Values are customer content: never in logs.
 */
import { Prisma } from '@prisma/client';

import { aiContactDetailsEnabled } from '@/lib/ai/contact-details-flag';
import type { AccountRole } from '@/lib/auth/roles';
import { callVisibleSql } from '@/lib/calls/call-list';
import type { DataClient } from '@/lib/data/types';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { loadPhoneMask } from '@/lib/inbox/masking-apply';
import { maskPhonesInText } from '@/lib/inbox/masking';
import { sameContactValue, writeContactField } from './field-write';
import { recordContactActivity, UUID_RE } from './profile';

export interface AiContactSuggestion {
  id: string;
  /** name, email, company or custom:<custom field id>. */
  field: string;
  /** The custom field's name; null for a built-in field (the screen has its own word for it). */
  field_name: string | null;
  /** What the contact has now; null when it is empty by now. */
  current: string | null;
  value: string;
  call_id: string;
  call_started_at: string;
  created_at: string;
}

const VISIBLE = Prisma.raw(callVisibleSql('c'));
const LIST_LIMIT = 50;
const shown = (text: string, masked: boolean) => (masked ? maskPhonesInText(text) : text);
/** What the card shows as the value the contact has; null when it is empty. */
const shownCurrent = (text: string | null, masked: boolean) => (text?.trim() ? shown(text, masked) : null);

/** The timeline row of a field the AI filled (no actor) or a member took over from a suggestion (that member). Never the value. */
export function recordAiFieldChange(tx: TenantTransaction, ctx: TenantContext, contactId: string, field: string): Promise<void> {
  return field.startsWith('custom:')
    ? recordContactActivity(tx, ctx, contactId, 'custom_field_changed', { field_id: field.slice('custom:'.length), cleared: false, by: 'ai' })
    : recordContactActivity(tx, ctx, contactId, 'field_changed', { field, by: 'ai' });
}

/** The waiting suggestions of a contact this member (`ctx.role`: their role for calls) may see, newest first. One the contact has by now, or of a deleted field, is left out. */
export async function listAiSuggestions(ctx: TenantContext, contactId: string): Promise<AiContactSuggestion[]> {
  if (!aiContactDetailsEnabled() || !UUID_RE.test(contactId)) return [];
  return withTenant(ctx, async (tx) => {
    const rows = await tx.$queryRaw<(Omit<AiContactSuggestion, 'created_at' | 'call_started_at'> & { created_at: Date; call_started_at: Date })[]>`
      SELECT s.id::text AS id, s.field, f.field_name, s.value, s.call_id::text AS call_id, c.started_at AS call_started_at, s.created_at,
        CASE s.field WHEN 'name' THEN k.name WHEN 'email' THEN k.email WHEN 'company' THEN k.company ELSE v.value END AS current
      FROM ai_contact_suggestions s
      JOIN whatsapp_calls c ON c.account_id = s.account_id AND c.id = s.call_id
      JOIN contacts k ON k.account_id = s.account_id AND k.id = s.contact_id
      LEFT JOIN custom_fields f ON f.account_id = s.account_id AND 'custom:' || f.id::text = s.field
      LEFT JOIN contact_custom_values v ON v.account_id = s.account_id AND v.contact_id = s.contact_id AND v.custom_field_id = f.id
      WHERE s.account_id = ${ctx.accountId}::uuid AND s.contact_id = ${contactId}::uuid AND s.status = 'waiting'
        AND (s.field IN ('name', 'email', 'company') OR f.id IS NOT NULL) AND ${VISIBLE}
      ORDER BY s.created_at DESC, s.id LIMIT ${LIST_LIMIT}`;
    const open = rows.filter((row) => !row.current || !sameContactValue(row.field, row.current, row.value));
    if (!open.length) return [];
    const masked = await loadPhoneMask(tx, ctx);
    return open.map((row) => ({
      ...row, value: shown(row.value, masked), current: shownCurrent(row.current, masked),
      call_started_at: row.call_started_at.toISOString(), created_at: row.created_at.toISOString(),
    }));
  });
}

export type SuggestionDecision = 'use' | 'dismiss';
/** 'decided': someone was first. 'changed': the contact's value is not the one shown any more. 'not_writable': the field no longer takes this value (its type or choices changed, or it was deleted). */
export type SuggestionResult = 'ok' | 'not_found' | 'decided' | 'changed' | 'not_writable';

/**
 * Uses or dismisses one suggestion as `ctx`. Using it writes the contact's field (writeContactField, so automations that listen to the field
 * start as for any change), closes the suggestion and adds the timeline row in one transaction: pressed twice, it writes once. It replaces only
 * the value the member was shown (`current` of the list, for 'use'), so an edit made since then is not lost.
 * `ctx.callRole` is the member's role for calls: whether they may see this one.
 */
export async function decideAiSuggestion(db: DataClient, ctx: TenantContext & { userId: string; callRole: AccountRole }, contactId: string,
  suggestionId: string, decision: SuggestionDecision, current: string | null): Promise<SuggestionResult> {
  if (!aiContactDetailsEnabled() || !UUID_RE.test(contactId) || !UUID_RE.test(suggestionId)) return 'not_found';
  const { accountId, userId } = ctx;
  const mine = Prisma.sql`account_id = ${accountId}::uuid AND id = ${suggestionId}::uuid AND contact_id = ${contactId}::uuid AND status = 'waiting'`;
  const found = await withTenant({ ...ctx, role: ctx.callRole }, async (tx) => {
    const [row] = await tx.$queryRaw<{ field: string; value: string; status: string }[]>`
      SELECT s.field, s.value, s.status FROM ai_contact_suggestions s
      JOIN whatsapp_calls c ON c.account_id = s.account_id AND c.id = s.call_id
      WHERE s.account_id = ${accountId}::uuid AND s.id = ${suggestionId}::uuid AND s.contact_id = ${contactId}::uuid AND ${VISIBLE}`;
    return row && { ...row, masked: await loadPhoneMask(tx, ctx) };
  });
  if (!found) return 'not_found';
  if (found.status !== 'waiting') return 'decided';
  if (decision === 'dismiss')
    return await withTenant(ctx, (tx) => tx.$executeRaw`UPDATE ai_contact_suggestions
      SET status = 'dismissed', decided_by = ${userId}::uuid, decided_at = now() WHERE ${mine}`) ? 'ok' : 'decided';
  let refused: 'decided' | 'changed' | null = null;
  try {
    const written = await writeContactField(db, accountId, contactId, found.field, found.value, {
      // The contact is locked already, in the order a merge and an erasure lock them. No row: somebody decided it meanwhile, so nothing is written.
      onWrite: async (tx, old) => {
        const taken = !(await tx.$executeRaw`UPDATE ai_contact_suggestions SET status = 'used', decided_by = ${userId}::uuid, decided_at = now()
          WHERE ${mine}`);
        refused = taken ? 'decided' : shownCurrent(old, found.masked) !== current ? 'changed' : null;
        if (refused) throw new Error(`Suggestion ${refused}`);
        await recordAiFieldChange(tx, ctx, contactId, found.field);
      },
    });
    return written ? 'ok' : 'not_writable';
  } catch (error) {
    if (refused) return refused;
    throw error;
  }
}
