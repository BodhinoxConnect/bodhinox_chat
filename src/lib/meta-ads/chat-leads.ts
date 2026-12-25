// People who came from click-to-WhatsApp ads, for the Leads tab's "From chats"
// list: one row per contact with their latest ad click, from the referrals
// stored with inbound messages (no Meta call). Read-only on the app role inside
// withTenant. Any member sees every such contact, as in the contacts list;
// the chat id is given only when the member may see that conversation, and
// phone numbers are masked for members whose numbers are masked. Deleted,
// erased and merged contacts have no row left to join (merge moves referrals).

import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { conversationVisibleSql } from '@/lib/inbox/inbox-scope';
import { maskPhonesInText } from '@/lib/inbox/masking';
import { loadPhoneMask, maskContactIdentifier } from '@/lib/inbox/masking-apply';
import { LEADS_PAGE_SIZE, type LeadsFilter } from './leads';

export interface ChatLeadDto {
  contactId: string;
  name: string | null;
  phone: string | null;
  adId: string | null;
  /** The synced ad's name, else the headline the person saw. */
  adName: string | null;
  firstClickAt: string;
  lastClickAt: string;
  clicks: number;
  /** The contact was created by their first ad message. */
  isNew: boolean;
  conversationId: string | null;
}

type Row = {
  contact_id: string; name: string | null; phone: string | null; ad_id: string | null; ad_name: string | null;
  first_at: Date; last_at: Date; last_key: string; clicks: number; is_new: boolean; conversation_id: string | null;
};

/** `from` and `to` are inclusive YYYY-MM-DD days (UTC); the caller has validated the filter (parseLeadsFilter). */
export async function listChatLeads(
  ctx: TenantContext,
  filter: Omit<LeadsFilter, 'formId' | 'contactId'>,
): Promise<{ people: ChatLeadDto[]; nextCursor: string | null }> {
  // Columns are always named: the app role may not read ad_referrals.ctwa_clid.
  const clicksOf = (alias: 'r' | 'x') => {
    const a = Prisma.raw(alias);
    const parts = [Prisma.sql`${a}.account_id=${ctx.accountId}::uuid`, Prisma.sql`${a}.source_type='ad'`];
    if (filter.adId) parts.push(Prisma.sql`${a}.source_id=${filter.adId}`);
    if (filter.from) parts.push(Prisma.sql`${a}.created_at >= ${filter.from}::date`);
    if (filter.to) parts.push(Prisma.sql`${a}.created_at < (${filter.to}::date + 1)`);
    return Prisma.join(parts, ' AND ');
  };
  // The cursor is the last row's click time (full microseconds) and contact id.
  const [at, id] = filter.cursor ? Buffer.from(filter.cursor, 'base64url').toString('utf8').split('|') : [];
  const after = at && id ? Prisma.sql`HAVING (max(r.created_at), r.contact_id) < (${at}::timestamptz, ${id}::uuid)` : Prisma.empty;

  return withTenant(ctx, async (tx) => {
    const mask = await loadPhoneMask(tx, ctx);
    const rows = await tx.$queryRaw<Row[]>(Prisma.sql`
      WITH page AS (
        SELECT r.contact_id, min(r.created_at) AS first_at, max(r.created_at) AS last_at, count(*)::int AS clicks
        FROM ad_referrals r WHERE ${clicksOf('r')}
        GROUP BY r.contact_id ${after}
        ORDER BY max(r.created_at) DESC, r.contact_id DESC LIMIT ${LEADS_PAGE_SIZE + 1}
      )
      SELECT c.id::text AS contact_id, c.name, c.phone, latest.source_id AS ad_id, coalesce(o.name, latest.headline) AS ad_name,
        page.first_at, page.last_at, to_char(page.last_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_key, page.clicks,
        -- Against the first ad click ever, so a filtered view never makes an old contact look new.
        coalesce(c.created_at >= (SELECT min(f.created_at) FROM ad_referrals f
          WHERE f.account_id=${ctx.accountId}::uuid AND f.contact_id=c.id AND f.source_type='ad') - interval '5 minutes', false) AS is_new,
        v.id::text AS conversation_id
      FROM page
      JOIN contacts c ON c.account_id=${ctx.accountId}::uuid AND c.id=page.contact_id
      CROSS JOIN LATERAL (
        SELECT x.source_id, x.headline, x.conversation_id FROM ad_referrals x
        WHERE ${clicksOf('x')} AND x.contact_id=page.contact_id ORDER BY x.created_at DESC, x.id DESC LIMIT 1
      ) latest
      LEFT JOIN meta_ad_objects o ON o.account_id=${ctx.accountId}::uuid AND o.level='ad' AND o.object_id=latest.source_id
      LEFT JOIN conversations v ON v.account_id=${ctx.accountId}::uuid AND v.id=latest.conversation_id
        AND ${Prisma.raw(conversationVisibleSql('v'))}
      ORDER BY page.last_at DESC, page.contact_id DESC`);
    const page = rows.slice(0, LEADS_PAGE_SIZE);
    const last = page[page.length - 1];
    return {
      people: page.map((row) => ({
        contactId: row.contact_id,
        name: mask && row.name ? maskPhonesInText(row.name) : row.name,
        phone: mask && row.phone ? String(maskContactIdentifier(row.phone)) : row.phone,
        adId: row.ad_id,
        adName: row.ad_name,
        firstClickAt: row.first_at.toISOString(),
        lastClickAt: row.last_at.toISOString(),
        clicks: row.clicks,
        isNew: row.is_new,
        conversationId: row.conversation_id,
      })),
      nextCursor: rows.length > LEADS_PAGE_SIZE && last
        ? Buffer.from(`${last.last_key}|${last.contact_id}`).toString('base64url') : null,
    };
  });
}
