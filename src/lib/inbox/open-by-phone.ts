// /inbox/open?phone=… (v2.1-k): the link a CRM record carries to open the person's chat here.
//
// Exact match only: the digits must equal contacts.phone_normalized, never a suffix or a number without its trunk zero, so the link can
// never open somebody else's chat. The lookup runs as the signed-in member, through conversationVisibleSql, so an agent sees only what the
// inbox shows them. An unknown number and a chat this member may not see get the very same answer, so the answer says nothing about a
// number the member has no access to. A member whose numbers are masked (account_memberships.mask_phone_numbers) always gets the
// unknown-number answer, hit or miss, so the link cannot confirm a full number (the rule repositories/query.ts applies to searches).
// The number is never logged.
import { Prisma } from '@prisma/client';
import { appOrigin } from '@/lib/auth/csrf';
import { getWorkspaceChannels } from '@/lib/channels/workspace';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { conversationInboxPath, conversationVisibleSql } from './inbox-scope';
import { loadPhoneMask } from './masking-apply';
import type { ConversationChannel } from '@/types';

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
export async function openByPhonePath(tenant: Required<Pick<TenantContext, 'accountId' | 'userId' | 'role'>>, raw: unknown): Promise<string> {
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
