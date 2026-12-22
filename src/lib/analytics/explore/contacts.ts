// New contacts for the custom charts, and the grouped query the smaller sources share.

import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import { MAX_ROWS, type MeasureId } from './catalogue';
import { fromSql, toSql, whenKey, type ExploreSource, type SourceQuery, type SourceRow } from './source';

type Fact = { key: string | null; name: string | null; part: string | null; total: boolean } & Record<`m${number}`, number | bigint | null>;

/**
 * Rows and totals from `facts`: one row per thing with the columns key, name, part and whatever `figures`
 * aggregate (in measure order). `top` keeps the largest groups by the first figure, over all their parts.
 */
export async function groupedRows(tx: TenantTransaction, facts: Prisma.Sql, measures: MeasureId[], figures: Prisma.Sql[], top: boolean) {
  const columns = Prisma.join(figures.map((figure, i) => Prisma.sql`${figure} AS ${Prisma.raw(`m${i}`)}`));
  const found = await tx.$queryRaw<Fact[]>(Prisma.sql`
    WITH facts AS (${facts})
    ${top ? Prisma.sql`, top AS (SELECT key, row_number() OVER (ORDER BY ${figures[0]} DESC, key) AS pos
      FROM facts GROUP BY key ORDER BY pos LIMIT ${MAX_ROWS + 1})` : Prisma.empty}
    SELECT f.key, max(f.name) AS name, f.part, ${columns}, false AS total, ${top ? Prisma.sql`t.pos` : Prisma.sql`0`} AS pos
    FROM facts f ${top ? Prisma.sql`JOIN top t ON t.key=f.key` : Prisma.empty}
    GROUP BY f.key, f.part${top ? Prisma.sql`, t.pos` : Prisma.empty}
    UNION ALL
    SELECT NULL, NULL, NULL, ${columns}, true, 0 FROM facts f
    ORDER BY pos`);

  const values = (fact: Fact | undefined) => Object.fromEntries(measures.map((measure, i) => {
    const value = fact?.[`m${i}`];
    return [measure, value == null ? 0 : Number(value)];
  })) as Partial<Record<MeasureId, number>>;
  const rows: SourceRow[] = found.filter((f) => !f.total).map((f) => ({
    key: f.key ?? 'none', ...(f.part === null ? {} : { part: f.part }), ...(f.name === null ? {} : { name: f.name }), values: values(f),
  }));
  return { rows, totals: values(found.find((f) => f.total)) };
}

function dimension(group: SourceQuery['group'], range: SourceQuery['range'], accountId: string) {
  const when = whenKey(group, Prisma.sql`c.created_at`, range);
  if (when) return { key: when, name: Prisma.sql`NULL::text`, join: Prisma.empty };
  switch (group) {
    case 'tag': return {
      key: Prisma.sql`COALESCE(t.id::text, 'none')`,
      name: Prisma.sql`t.name`,
      // Archived tags are left out inside the join, so their contacts are not counted as untagged twice.
      join: Prisma.sql`LEFT JOIN (contact_tags ct JOIN tags t ON t.account_id=${accountId}::uuid AND t.id=ct.tag_id AND t.archived_at IS NULL)
        ON ct.account_id=${accountId}::uuid AND ct.contact_id=c.id`,
    };
    default: throw new Error(`Unknown contacts group: ${group}`);
  }
}

export const contactsSource: ExploreSource = {
  async run({ tx, accountId, range, group, measures }) {
    const { key, name, join } = dimension(group, range, accountId);
    const facts = Prisma.sql`SELECT ${key} AS key, ${name} AS name, NULL::text AS part, c.id
      FROM contacts c ${join}
      WHERE c.account_id=${accountId}::uuid AND c.created_at >= ${fromSql(range)} AND c.created_at < ${toSql(range)}`;
    // Distinct: a contact with two tags is one contact in the total.
    return groupedRows(tx, facts, measures, measures.map(() => Prisma.sql`count(DISTINCT id)::int`), group === 'tag');
  },
};
