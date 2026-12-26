// The templates a member starred and last sent from the inbox (A02, 232). Every query runs inside withTenant as the live
// member; the own_rows policy of template_member_state scopes it to them, and the user_id filter repeats that.

import { Prisma } from '@prisma/client';

import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { templateOrganiseEnabled } from '@/lib/whatsapp/template-organise-flag';
import { templateVisibleSql } from '@/lib/whatsapp/template-visibility';
import { visibilityRestricted } from './inbox-scope';

/** More than the 5 the picker shows: it lists only approved templates of the chat's number and takes the first 5 of those. */
export const RECENT_TEMPLATES_MAX = 50;

type Member = TenantContext & { userId: string };

/** Template ids, newest first in both lists. */
export async function readTemplateState(me: Member): Promise<{ starred: string[]; recent: string[] }> {
  const rows = await withTenant(me, (tx) => tx.template_member_state.findMany({
    where: { account_id: me.accountId, user_id: me.userId },
    select: { template_id: true, starred_at: true, last_used_at: true },
  }));
  const newest = (key: 'starred_at' | 'last_used_at') => rows.filter((row) => row[key])
    .sort((a, b) => b[key]!.getTime() - a[key]!.getTime()).map((row) => row.template_id);
  return { starred: newest('starred_at'), recent: newest('last_used_at').slice(0, RECENT_TEMPLATES_MAX) };
}

/** Stars, unstars or marks a template as just used; false when the member has no such template. */
export async function saveTemplateState(me: Member, templateId: string, change: 'star' | 'unstar' | 'used'): Promise<boolean> {
  const column = Prisma.raw(change === 'used' ? 'last_used_at' : 'starred_at');
  const value = Prisma.raw(change === 'unstar' ? 'NULL::timestamptz' : 'now()');
  // Starring twice keeps the first time.
  const updated = change === 'star' ? Prisma.sql`COALESCE(template_member_state.starred_at, now())` : value;
  const visible = templateOrganiseEnabled() ? Prisma.raw(templateVisibleSql('t', visibilityRestricted(me.role))) : Prisma.sql`true`;
  return await withTenant(me, (tx) => tx.$executeRaw`
    INSERT INTO template_member_state(account_id, user_id, template_id, ${column})
    SELECT t.account_id, ${me.userId}::uuid, t.id, ${value} FROM message_templates t
    WHERE t.account_id=${me.accountId}::uuid AND t.id=${templateId}::uuid AND ${visible}
    ON CONFLICT (account_id, user_id, template_id) DO UPDATE SET ${column}=${updated}`) > 0;
}
