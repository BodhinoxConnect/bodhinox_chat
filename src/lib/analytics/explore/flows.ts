// Flow runs started in the period, filtered as flowStats (analytics/queries.ts).

import { Prisma } from '@prisma/client';
import { groupedRows } from './contacts';
import { fromSql, toSql, whenKey, whereSql, type ExploreSource, type SourceQuery } from './source';

function dimension(group: SourceQuery['group'], range: SourceQuery['range'], accountId: string) {
  const when = whenKey(group, Prisma.sql`r.started_at`, range);
  if (when) return { key: when, name: Prisma.sql`NULL::text`, join: Prisma.empty };
  switch (group) {
    case 'flow': return {
      key: Prisma.sql`r.flow_id::text`,
      name: Prisma.sql`f.name`,
      join: Prisma.sql`LEFT JOIN flows f ON f.account_id=${accountId}::uuid AND f.id=r.flow_id`,
    };
    case 'runStatus': return { key: Prisma.sql`r.status`, name: Prisma.sql`NULL::text`, join: Prisma.empty };
    default: throw new Error(`Unknown flows group: ${group}`);
  }
}

function partOf(split: SourceQuery['split']) {
  switch (split) {
    case null: return Prisma.sql`NULL::text`;
    case 'runStatus': return Prisma.sql`r.status`;
    default: throw new Error(`Unknown flows split: ${split}`);
  }
}

export const flowsSource: ExploreSource = {
  async run({ tx, accountId, range, group, split, measures, where }) {
    const { key, name, join } = dimension(group, range, accountId);
    const facts = Prisma.sql`SELECT ${key} AS key, ${name} AS name, ${partOf(split)} AS part
      FROM flow_runs r ${join}
      WHERE r.account_id=${accountId}::uuid AND r.started_at >= ${fromSql(range)} AND r.started_at < ${toSql(range)}
        ${whereSql(where, (g) => dimension(g, range, accountId).key)}`;
    return groupedRows(tx, facts, measures, measures.map(() => Prisma.sql`count(*)::int`), group === 'flow' || group === 'runStatus');
  },
};
