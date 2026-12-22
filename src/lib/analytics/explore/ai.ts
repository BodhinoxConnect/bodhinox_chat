// AI replies, counted as aiStats counts them (messages the AI sent). By outcome they come from ai_reply_events, which also
// knows the turns without a reply; admin only (its row level security), and kept for 90 days.

import { Prisma } from '@prisma/client';
import { groupedRows } from './contacts';
import { fromSql, toSql, whenKey, whereSql, type ExploreSource, type SourceQuery } from './source';

function dimension(group: SourceQuery['group'], range: SourceQuery['range']) {
  const when = whenKey(group, Prisma.sql`x.created_at`, range);
  if (when) return when;
  switch (group) {
    case 'aiOutcome': return Prisma.sql`x.outcome`;
    default: throw new Error(`Unknown AI group: ${group}`);
  }
}

function partOf(split: SourceQuery['split']) {
  switch (split) {
    case null: return Prisma.sql`NULL::text`;
    case 'aiOutcome': return Prisma.sql`x.outcome`;
    default: throw new Error(`Unknown AI split: ${split}`);
  }
}

export const aiSource: ExploreSource = {
  async run({ tx, accountId, range, group, split, measures, where }) {
    const byOutcome = group === 'aiOutcome' || split === 'aiOutcome' || where.some((f) => f.group === 'aiOutcome');
    const facts = Prisma.sql`SELECT ${dimension(group, range)} AS key, NULL::text AS name, ${partOf(split)} AS part
      FROM ${byOutcome ? Prisma.sql`ai_reply_events` : Prisma.sql`messages`} x
      WHERE x.account_id=${accountId}::uuid AND x.created_at >= ${fromSql(range)} AND x.created_at < ${toSql(range)}
        ${byOutcome ? Prisma.empty : Prisma.sql`AND x.ai_generated AND x.sender_type <> 'customer' AND x.status <> 'failed'`}${whereSql(where, (g) => dimension(g, range))}`;
    return groupedRows(tx, facts, measures, measures.map(() => Prisma.sql`count(*)::int`), group === 'aiOutcome');
  },
};
