// Campaign figures for the custom charts, from broadcast_recipients, on the day each message was sent.
//
// Every step means what it means in campaignFunnel (lib/analytics/queries.ts): a read message was also delivered, and a
// reply is a WhatsApp message from the person on the campaign's number within 72 hours. A message that failed before it was
// sent has no sent time, so it counts on the day it was queued, as in the daily campaign report (lib/analytics/reports.ts).

import { Prisma } from '@prisma/client';
import { withoutJit } from '@/lib/analytics/queries';
import { campaignUsableSql } from '@/lib/analytics/usable-channels';
import { MAX_ROWS, type MeasureId } from './catalogue';
import { fromSql, toSql, whenKey, whereSql, type ExploreSource, type SourceQuery, type SourceRow } from './source';

type CampaignMeasure = Extract<MeasureId, `campaigns.${string}`>;

interface Row {
  key: string | null; total: boolean; name: string | null;
  sent: number; delivered: number; read: number; replied: number; failed: number;
}

/** What the rows are ordered by: the first figure asked for. */
const RANK: Record<CampaignMeasure, Prisma.Sql> = {
  'campaigns.sent': Prisma.sql`g.sent`,
  'campaigns.delivered': Prisma.sql`g.delivered`,
  'campaigns.read': Prisma.sql`g.read`,
  'campaigns.replied': Prisma.sql`g.replied`,
  'campaigns.failed': Prisma.sql`g.failed`,
  'campaigns.readRate': Prisma.sql`g.read::numeric / nullif(g.delivered, 0)`,
};

/**
 * The default number (CTE `dn`) and the campaigns the member may see, with the number they were sent from, both as in campaignFunnel; no SMS campaigns.
 * Every figure here covers these campaigns only, also the total of a period.
 */
const campaigns = (accountId: string) => Prisma.sql`dn AS (
  SELECT CASE WHEN bool_or(w.is_default) OR count(*)=1 THEN (array_agg(w.id ORDER BY w.is_default DESC, w.created_at))[1] END AS id
  FROM whatsapp_config w WHERE w.account_id=${accountId}::uuid), b AS (
  SELECT id, name, channel, COALESCE(whatsapp_config_id, (SELECT id FROM dn)) AS number_id FROM broadcasts
  WHERE account_id=${accountId}::uuid AND channel<>'sms' AND ${campaignUsableSql(accountId)})`;

/** The reply rule of campaignFunnel, word for word (a test keeps them equal). */
const replied = (accountId: string) => Prisma.sql`b.channel='whatsapp' AND r.contact_id IS NOT NULL AND COALESCE(r.sent_at, r.delivered_at) IS NOT NULL AND EXISTS (
          SELECT 1 FROM conversations c JOIN messages m ON m.account_id=c.account_id AND m.conversation_id=c.id
          WHERE c.account_id=${accountId}::uuid AND c.contact_id=r.contact_id AND m.sender_type='customer'
            AND c.channel='whatsapp' AND COALESCE(c.whatsapp_config_id, (SELECT id FROM dn)) IS NOT DISTINCT FROM COALESCE(r.whatsapp_config_id, b.number_id)
            AND m.created_at >= COALESCE(r.sent_at, r.delivered_at)
            AND m.created_at <= COALESCE(r.delivered_at, r.sent_at) + interval '72 hours') AS replied`;

function keyOf(q: SourceQuery, group = q.group): Prisma.Sql {
  const key = group === 'campaign' ? Prisma.sql`r.broadcast_id::text` : whenKey(group, Prisma.sql`r.at`, q.range);
  if (!key) throw new Error(`Campaigns cannot be grouped by ${group}`);
  return key;
}

export const campaignsSource: ExploreSource = {
  async run(q) {
    const measures = q.measures as CampaignMeasure[];
    if (q.split) throw new Error('Campaigns cannot be split');
    if (!measures.length || !measures.every((m) => Object.hasOwn(RANK, m))) throw new Error('Not a campaign figure');
    const { accountId, range } = q;
    const named = q.group === 'campaign';
    const columns = Prisma.sql`r.broadcast_id, r.contact_id, r.whatsapp_config_id, r.status, r.sent_at, r.delivered_at, r.read_at`;

    await withoutJit(q.tx);
    // Two reads instead of one COALESCE, so the first keeps using the (account_id, sent_at) index.
    // The row without a key is the whole period; it sorts first, so the limit never drops it.
    const found = await q.tx.$queryRaw<Row[]>(Prisma.sql`
      WITH ${campaigns(accountId)}, r AS (
        SELECT ${columns}, r.sent_at AS at FROM broadcast_recipients r
        WHERE r.account_id=${accountId}::uuid AND r.sent_at >= ${fromSql(range)} AND r.sent_at < ${toSql(range)}
        UNION ALL
        SELECT ${columns}, r.created_at AS at FROM broadcast_recipients r
        WHERE r.account_id=${accountId}::uuid AND r.sent_at IS NULL AND r.status IN ('sent','delivered','read','replied','failed')
          AND r.created_at >= ${fromSql(range)} AND r.created_at < ${toSql(range)}
      ), marked AS (
        SELECT ${keyOf(q)} AS key, r.status, r.sent_at, r.delivered_at, r.read_at,
          ${measures.includes('campaigns.replied') ? replied(accountId) : Prisma.sql`false AS replied`}
        FROM r JOIN b ON b.id=r.broadcast_id WHERE true${whereSql(q.where, (g) => keyOf(q, g))}
      ), g AS (
        SELECT key, GROUPING(key)=1 AS total,
          (count(*) FILTER (WHERE sent_at IS NOT NULL OR status IN ('sent','delivered','read','replied')))::int AS sent,
          (count(*) FILTER (WHERE delivered_at IS NOT NULL OR status IN ('delivered','read','replied')))::int AS delivered,
          (count(*) FILTER (WHERE read_at IS NOT NULL OR status IN ('read','replied')))::int AS read,
          (count(*) FILTER (WHERE replied))::int AS replied,
          (count(*) FILTER (WHERE status='failed'))::int AS failed
        FROM marked GROUP BY GROUPING SETS ((key), ())
      )
      SELECT g.*, ${named ? Prisma.sql`(SELECT b.name FROM b WHERE b.id::text=g.key)` : Prisma.sql`NULL::text`} AS name
      FROM g ORDER BY g.total DESC, ${RANK[measures[0]]} DESC NULLS LAST, g.key
      ${named ? Prisma.sql`LIMIT ${MAX_ROWS + 2}` : Prisma.empty}`);

    const valuesOf = (r: Row | undefined): SourceRow['values'] => {
      const all: Record<CampaignMeasure, number | null> = {
        'campaigns.sent': r?.sent ?? 0,
        'campaigns.delivered': r?.delivered ?? 0,
        'campaigns.read': r?.read ?? 0,
        'campaigns.replied': r?.replied ?? 0,
        'campaigns.failed': r?.failed ?? 0,
        'campaigns.readRate': r?.delivered ? Math.round((r.read / r.delivered) * 1000) / 10 : null,
      };
      return Object.fromEntries(measures.map((m) => [m, all[m]]));
    };
    return {
      rows: found.filter((r) => !r.total).map((r) => ({ key: r.key ?? 'none', ...(r.name ? { name: r.name } : {}), values: valuesOf(r) })),
      totals: valuesOf(found.find((r) => r.total)),
    };
  },
};
