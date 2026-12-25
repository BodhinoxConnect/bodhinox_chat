// Website chat visits by when they started, and how many of them became a lead, as the Website chat report counts them.

import { Prisma } from '@prisma/client';
import { webchatEnabled } from '@/lib/webchat/config';
import { webchatAccessSql } from '@/lib/webchat/report';
import { groupedRows } from './contacts';
import { fromSql, toSql, whenKey, whereSql, type ExploreSource, type SourceQuery } from './source';

const UTM = Prisma.sql`NULLIF(lower(btrim(s.utm_source)), '')`;

function dimension(group: SourceQuery['group'], range: SourceQuery['range']) {
  const when = whenKey(group, Prisma.sql`s.started_at`, range);
  if (when) return { key: when, name: Prisma.sql`NULL::text` };
  switch (group) {
    case 'utmSource': return { key: Prisma.sql`COALESCE(${UTM}, 'none')`, name: UTM };
    default: throw new Error(`Unknown webchat group: ${group}`);
  }
}

export const webchatSource: ExploreSource = {
  available: () => webchatEnabled(),
  async run({ tx, accountId, range, group, measures, where }) {
    const { key, name } = dimension(group, range);
    const facts = Prisma.sql`SELECT ${key} AS key, ${name} AS name, NULL::text AS part, s.became_lead AS lead
      FROM web_chat_sessions s
      WHERE s.account_id=${accountId}::uuid AND s.started_at >= ${fromSql(range)} AND s.started_at < ${toSql(range)}
        AND ${webchatAccessSql(accountId)}${whereSql(where, (g) => dimension(g, range).key)}`;
    const figures = measures.map((m) => m === 'webchat.leads' ? Prisma.sql`count(*) FILTER (WHERE lead)::int` : Prisma.sql`count(*)::int`);
    return groupedRows(tx, facts, measures, figures, group === 'utmSource');
  },
};
