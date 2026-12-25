// /inbox/open?phone=… (v2.1-k): the link a CRM record carries to open the person's chat here.
//
// Exact match only: the digits must equal contacts.phone_normalized, never a suffix or a number without its trunk zero, so the link can
// never open somebody else's chat. The lookup runs as the signed-in member, through conversationVisibleSql, so an agent sees only what the
// inbox shows them. An unknown number and a chat this member may not see get the very same answer, so the answer says nothing about a
// number the member has no access to. A member whose numbers are masked (account_memberships.mask_phone_numbers) always gets the
// unknown-number answer, hit or miss, so the link cannot confirm a full number (the rule repositories/query.ts applies to searches).
// The number is never logged.
//
// New message to a typed number (ie-c, INBOX_NEW_NUMBER_ENABLED): contactForNewNumber saves the contact when the first template is sent.
// A masked member is refused before the input is even read, so the answer is the same for a saved, an unknown and an invalid number.
import { Prisma } from '@prisma/client';
import { findOrCreateContact } from '@/lib/api/v1/contacts';
import { appOrigin } from '@/lib/auth/csrf';
import { getWorkspaceChannels } from '@/lib/channels/workspace';
import { hasMinRole } from '@/lib/auth/roles';
import type { DataClient } from '@/lib/data/types';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { manualReplyBlockIn } from '@/lib/platform/lifecycle';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import { allowsNumber, loadChannelAccess } from './channel-access';
import { conversationInboxPath, conversationVisibleSql } from './inbox-scope';
import { loadPhoneMask, resolvePhoneMask } from './masking-apply';
import type { ConversationChannel } from '@/types';

type Member = Required<Pick<TenantContext, 'accountId' | 'userId' | 'role'>>;

const E164_DIGITS = /^[1-9]\d{7,14}$/;

/** The digits of an E.164-like number (8 to 15 digits, not starting with 0), or null. */
export function openPhoneDigits(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 64) return null;
  const digits = raw.replace(/\D/g, '');
  return E164_DIGITS.test(digits) ? digits : null;
}

/** The link written into a CRM record. */
export const openByPhoneUrl = (digits: string): string => `${appOrigin()}/inbox/open?phone=${digits}`;

/** Where the inbox should go for this number: the member's latest visible chat with it, the new-message dialog, or the inbox. */
export async function openByPhonePath(tenant: Member, raw: unknown): Promise<string> {
  const digits = openPhoneDigits(raw);
  if (!digits) return '/inbox';
  const { accountId } = tenant;
  return withTenant(tenant, async (tx) => {
    // A masked member may not confirm a full number: a hit must look exactly like a miss.
    if (await loadPhoneMask(tx, tenant)) return '/inbox?compose=1';
    const [row] = await tx.$queryRaw<{ id: string; channel: ConversationChannel }[]>(Prisma.sql`
      SELECT c.id::text AS id, c.channel FROM conversations c
      JOIN contacts p ON p.account_id = c.account_id AND p.id = c.contact_id
      WHERE c.account_id = ${accountId}::uuid AND p.phone_normalized = ${digits} AND ${Prisma.raw(conversationVisibleSql('c'))}
      ORDER BY (c.spam_at IS NOT NULL), c.last_message_at DESC NULLS LAST, c.created_at DESC, c.id
      LIMIT 1`);
    // The digits stay in the page (sessionStorage), never in a URL the server or an edge logs.
    if (!row) return '/inbox?compose=1';
    return conversationInboxPath(row.channel, (await getWorkspaceChannels(tx, accountId)).enabled, row.id);
  });
}

export const inboxNewNumberEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.INBOX_NEW_NUMBER_ENABLED === 'true';

const NEW_NUMBER_STATUS = { phone_masked: 403, invalid_phone: 400, contact_blocked: 409 } as const;

export class NewNumberError extends Error {
  readonly status: (typeof NEW_NUMBER_STATUS)[keyof typeof NEW_NUMBER_STATUS];
  constructor(readonly code: keyof typeof NEW_NUMBER_STATUS) {
    super(code);
    this.name = 'NewNumberError';
    this.status = NEW_NUMBER_STATUS[code];
  }
}

/**
 * Whether New message may offer this member a number that is not a saved contact. Also false when /api/whatsapp/send would refuse them
 * anyway (demo workspace, manual replies blocked, no connected number they may use), so no contact is saved for a chat that cannot start.
 */
export async function newNumberAvailable(tenant: Member): Promise<boolean> {
  if (!inboxNewNumberEnabled() || !hasMinRole(tenant.role, 'agent') || (await resolvePhoneMask(tenant))) return false;
  return withTenant(tenant, async (tx) => {
    if (await manualReplyBlockIn(tx, tenant.accountId)) return false;
    // Disconnected as isNumberDisconnected (numbers.ts) says it: the status and the cleared token.
    const numbers = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM whatsapp_config
      WHERE account_id = ${tenant.accountId}::uuid AND NOT (status = 'disconnected' AND access_token = '')`;
    const access = await loadChannelAccess(tx, tenant);
    return numbers.some(({ id }) => allowsNumber(access, id));
  });
}

/**
 * The contact for a typed number (leading + and country code), saved when it is new and the plan has room (PlanLimitError). `phone` is
 * the stored number: a contact saved with or without a trunk zero counts as the same person, so it can differ from the typed one.
 */
export async function contactForNewNumber(db: DataClient, tenant: Member, raw: unknown): Promise<{ contactId: string; created: boolean; phone: string }> {
  // First, before the input is read: a masked member must not learn anything about a number.
  if (await resolvePhoneMask(tenant)) throw new NewNumberError('phone_masked');
  const digits = typeof raw === 'string' && raw.length <= 64 ? parseInternationalPhone(raw) : null;
  if (!digits) throw new NewNumberError('invalid_phone');
  const { id, created } = await findOrCreateContact(db, tenant.accountId, tenant.userId, { phone: `+${digits}` }, { enforceLimit: true, unnamed: true });
  let phone = digits;
  if (!created) {
    // The dialog hides blocked contacts, so a blocked number would look new there.
    const [row] = await withTenant(tenant, (tx) => tx.$queryRaw<{ blocked: boolean; phone: string | null }[]>`
      SELECT blocked_at IS NOT NULL AS blocked, phone_normalized AS phone FROM contacts WHERE account_id = ${tenant.accountId}::uuid AND id = ${id}::uuid`);
    if (row?.blocked) throw new NewNumberError('contact_blocked');
    phone = row?.phone || digits;
  }
  return { contactId: id, created, phone };
}
