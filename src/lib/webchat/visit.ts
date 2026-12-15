// V1.2 website chat in the team inbox (v1.2-w3): the "Website visit" facts beside a web chat. Server
// only, read-only, run as the member inside their tenant transaction (RLS, the account filter and the
// member's visibility and channel access all apply). Never reads web_visitors (its token hash is not
// granted to the app role anyway): only the chat's sessions and the widget's name.
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import { conversationVisible } from '@/lib/inbox/visibility-sql';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ConversationVisit {
  widget_name: string | null;
  page_url: string | null;
  referrer_host: string | null;
  utm: { source: string | null; medium: string | null; campaign: string | null; term: string | null; content: string | null };
  device: string | null;
  browser: string | null;
  country: string | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
  visits: number;
}

type Row = {
  widget_name: string | null; page_url: string | null; referrer_host: string | null;
  utm_source: string | null; utm_medium: string | null; utm_campaign: string | null; utm_term: string | null; utm_content: string | null;
  device: string | null; browser: string | null; country: string | null;
  first_seen_at: Date | null; last_seen_at: Date | null; visits: number;
};

const iso = (value: Date | null) => (value ? value.toISOString() : null);

/**
 * The visit facts of a web chat the member may see, from its own sessions (the session that carries
 * the conversation, or the visitor's other sessions on the same widget): the newest session's page,
 * referrer, UTM, device, browser and country, the first and last seen times and the number of
 * sessions. Null for anything else (another channel, another workspace, a chat the member may not see).
 */
export async function getConversationVisit(tx: TenantTransaction, accountId: string, conversationId: string): Promise<ConversationVisit | null> {
  if (!UUID.test(accountId) || !UUID.test(conversationId)) return null;
  const [row] = await tx.$queryRaw<Row[]>(Prisma.sql`
    WITH c AS (
      SELECT c.id, c.account_id, c.contact_id, c.web_widget_id FROM conversations c
      WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND c.channel='webchat'
        AND ${conversationVisible('c')}
    ), s AS (
      SELECT s.* FROM web_chat_sessions s, c
      WHERE s.account_id=c.account_id
        AND (s.conversation_id=c.id OR (s.contact_id=c.contact_id AND s.web_widget_id=c.web_widget_id))
    ), latest AS (SELECT * FROM s ORDER BY started_at DESC LIMIT 1)
    SELECT w.name AS widget_name, latest.page_url, latest.referrer_host,
      latest.utm_source, latest.utm_medium, latest.utm_campaign, latest.utm_term, latest.utm_content,
      latest.device, latest.browser, latest.country,
      (SELECT min(started_at) FROM s) AS first_seen_at, (SELECT max(last_seen_at) FROM s) AS last_seen_at,
      (SELECT count(*)::int FROM s) AS visits
    FROM c LEFT JOIN latest ON true
      LEFT JOIN web_widgets w ON w.account_id=c.account_id AND w.id=c.web_widget_id`);
  if (!row) return null;
  return {
    widget_name: row.widget_name,
    page_url: row.page_url,
    referrer_host: row.referrer_host,
    utm: { source: row.utm_source, medium: row.utm_medium, campaign: row.utm_campaign, term: row.utm_term, content: row.utm_content },
    device: row.device,
    browser: row.browser,
    country: row.country,
    first_seen_at: iso(row.first_seen_at),
    last_seen_at: iso(row.last_seen_at),
    visits: row.visits ?? 0,
  };
}
