// WhatsApp calls, counted and timed as the Calls tab does (analytics/calls.ts).

import { Prisma } from '@prisma/client';
import { callNumberAccessSql } from '@/lib/analytics/calls';
import { withoutJit } from '@/lib/analytics/queries';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { groupedRows } from './contacts';
import { fromSql, toSql, whenKey, whereSql, type ExploreSource, type SourceQuery } from './source';

/** 'answered' as callTotals counts it, else the stored status. */
const STATUS = Prisma.sql`CASE WHEN c.accepted_at IS NOT NULL OR c.status IN ('accepted','completed') THEN 'answered' ELSE c.status END`;

function fixed(id: SourceQuery['split']) {
  switch (id) {
    case 'callDirection': return Prisma.sql`c.direction`;
    case 'callStatus': return STATUS;
    default: throw new Error(`Unknown calls grouping: ${id}`);
  }
}

export const callsSource: ExploreSource = {
  available: () => callingEnabled(),
  async run({ tx, accountId, range, group, split, measures, where }) {
    const when = whenKey(group, Prisma.sql`c.started_at`, range);
    const keyOf = (g: SourceQuery['group']) => whenKey(g, Prisma.sql`c.started_at`, range) ?? fixed(g as SourceQuery['split']);
    const key = keyOf(group);
    const part = split ? fixed(split) : Prisma.sql`NULL::text`;
    await withoutJit(tx);
    // talk is callTotals' talk time: ended calls that were answered.
    const facts = Prisma.sql`SELECT ${key} AS key, NULL::text AS name, ${part} AS part,
        CASE WHEN c.accepted_at IS NOT NULL AND c.status IN ('completed','failed')
          THEN COALESCE(c.duration_seconds, GREATEST(0, EXTRACT(EPOCH FROM c.ended_at - c.accepted_at)))::int END AS talk
      FROM whatsapp_calls c
      WHERE c.account_id=${accountId}::uuid AND c.started_at >= ${fromSql(range)} AND c.started_at < ${toSql(range)}
        AND ${Prisma.raw(callNumberAccessSql('c'))}${whereSql(where, keyOf)}`;
    const figures = measures.map((m) => m === 'calls.minutes' ? Prisma.sql`COALESCE(sum(talk), 0)::bigint` : Prisma.sql`count(*)::int`);
    return groupedRows(tx, facts, measures, figures, !when);
  },
};
