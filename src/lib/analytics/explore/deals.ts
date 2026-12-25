// Deals created in the period and their value, in one currency.

import { Prisma } from '@prisma/client';
import { currencyExponent, isCurrencyCode } from '@/lib/commerce/money';
import { groupedRows } from './contacts';
import { fromSql, toSql, whenKey, whereSql, type ExploreSource, type SourceQuery } from './source';

// The same fallbacks as the pipeline board (pipelines/board.ts).
const STATUS = Prisma.sql`COALESCE(d.status,'open')`;
const CURRENCY = Prisma.sql`COALESCE(d.currency,'USD')`;

function dimension(group: SourceQuery['group'], range: SourceQuery['range'], accountId: string) {
  const when = whenKey(group, Prisma.sql`d.created_at`, range);
  if (when) return { key: when, name: Prisma.sql`NULL::text`, join: Prisma.empty };
  switch (group) {
    case 'pipeline': return {
      key: Prisma.sql`d.pipeline_id::text`,
      name: Prisma.sql`p.name`,
      join: Prisma.sql`LEFT JOIN pipelines p ON p.account_id=${accountId}::uuid AND p.id=d.pipeline_id`,
    };
    case 'dealStatus': return { key: STATUS, name: Prisma.sql`NULL::text`, join: Prisma.empty };
    default: throw new Error(`Unknown deals group: ${group}`);
  }
}

function partOf(split: SourceQuery['split']) {
  switch (split) {
    case null: return Prisma.sql`NULL::text`;
    case 'dealStatus': return STATUS;
    default: throw new Error(`Unknown deals split: ${split}`);
  }
}

export const dealsSource: ExploreSource = {
  async run({ tx, accountId, range, group, split, measures, where }) {
    const { key, name, join } = dimension(group, range, accountId);
    const part = partOf(split);
    const scope = Prisma.sql`d.account_id=${accountId}::uuid AND d.created_at >= ${fromSql(range)} AND d.created_at < ${toSql(range)}`;

    let currency: string | null = null;
    let otherCurrencies = false;
    if (measures.includes('deals.value')) {
      // Chosen before the filters, so a filtered chart stays in the currency of the whole one.
      // The account's currency, not the store's: viewers cannot read commerce_settings and would get another answer.
      const found = await tx.$queryRaw<{ code: string; preferred: string | null }[]>(Prisma.sql`
        SELECT ${CURRENCY} AS code, (SELECT default_currency FROM accounts WHERE id=${accountId}::uuid) AS preferred
        FROM deals d WHERE ${scope} AND d.value <> 0 GROUP BY 1 ORDER BY count(*) DESC, 1`);
      const usable = found.filter((f) => isCurrencyCode(f.code));
      currency = (usable.find((f) => f.code === f.preferred) ?? usable[0])?.code ?? null;
      otherCurrencies = found.some((f) => f.code !== currency);
    }

    const facts = Prisma.sql`SELECT ${key} AS key, ${name} AS name, ${part} AS part,
        CASE WHEN ${CURRENCY}=${currency}::text THEN d.value END AS amount
      FROM deals d ${join} WHERE ${scope}${whereSql(where, (g) => dimension(g, range, accountId).key)}`;
    // value is numeric(12,2) in major units: summed as hundredths, then moved to the currency's minor unit.
    const figures = measures.map((m) => m === 'deals.value'
      ? Prisma.sql`COALESCE(round(sum(amount) * 100), 0)::bigint`
      : Prisma.sql`count(*)::int`);
    const { rows, totals } = await groupedRows(tx, facts, measures, figures, !whenKey(group, Prisma.sql`d.created_at`, range));

    const scale = currency ? 10 ** currencyExponent(currency) : 100;
    for (const values of [totals, ...rows.map((r) => r.values)]) {
      const hundredths = values['deals.value'];
      if (hundredths != null) values['deals.value'] = Math.round((hundredths * scale) / 100);
    }
    return { rows, totals, currency, otherCurrencies };
  },
};
