// The chats source of the custom charts. Every figure comes from the engine of
// insights.ts (factsSql and AGGREGATES), so it equals the Overview,
// Conversations and Team tabs. Counts, durations, member and label names only.

import { Prisma } from '@prisma/client';
import {
  AGGREGATES, assertFilters, channelWhere, emptyRow, factsSql, groupedJson, groupJoin, keyExpr,
  type FactKind, type GroupRow, type MetricGroup,
} from '../insights';
import { memberFiguresVisible } from '../member-figures';
import { AnalyticsInputError } from '../queries';
import type { AnalyticsRange } from '../range';
import { isTimeGroup, MAX_ROWS, type GroupId, type MeasureId } from './catalogue';
import { whereSql, type ExploreSource, type SourceQuery, type SourceRow } from './source';
import type { ExploreFilter } from './types';

/** Each figure: the facts it is made of and its column in AGGREGATES. */
const FIGURES: Partial<Record<MeasureId, { kind: FactKind; column: Exclude<keyof GroupRow, 'key'> }>> = {
  'chats.new': { kind: 'new', column: 'newC' },
  'chats.resolved': { kind: 'res', column: 'resolved' },
  'chats.messages': { kind: 'msg', column: 'msgs' },
  'chats.failed': { kind: 'fail', column: 'failed' },
  'chats.firstReply': { kind: 'frt', column: 'frtMedian' },
  'chats.resolution': { kind: 'res', column: 'resMedian' },
};

/** The engine's name for a grouping; throws for one chats do not have. */
export function chatGroup(group: SourceQuery['group']): MetricGroup {
  switch (group) {
    case 'clock': return 'hour';
    case 'hour': return 'hour_of_day';
    case 'day':
    case 'week':
    case 'month':
    case 'weekday':
    case 'channel':
    case 'member':
    case 'label': return group;
    default: throw new AnalyticsInputError('Invalid group');
  }
}

/** The filters over `facts f`. Read beside each fact and never joined, so a chat with two labels still counts once. */
export function chatWhere(accountId: string, range: AnalyticsRange, where: readonly ExploreFilter[]): Prisma.Sql {
  const labels = where.find((f) => f.group === 'label');
  const ids = labels?.keys.filter((key) => key !== 'none') ?? [];
  const links = (which: Prisma.Sql) => Prisma.sql`EXISTS (SELECT 1 FROM conversation_label_links x WHERE x.account_id=${accountId}::uuid AND x.conversation_id=f.cid ${which})`;
  const any = [
    ...(ids.length ? [links(Prisma.sql`AND x.label_id::text IN (${Prisma.join(ids)})`)] : []),
    ...(labels && ids.length < labels.keys.length ? [Prisma.sql`NOT ${links(Prisma.empty)}`] : []),
  ];
  return Prisma.sql`${any.length ? Prisma.sql` AND (${Prisma.join(any, ' OR ')})` : Prisma.empty}${whereSql(where.filter((f) => f !== labels), (group) =>
    group === 'member' ? Prisma.sql`(SELECT x.user_id::text FROM account_memberships x WHERE x.account_id=${accountId}::uuid AND x.user_id=f.member)`
      : keyExpr(chatGroup(group), range))}`;
}

/** Facts carry a member only when somebody asks for one. */
export const byMember = (group: GroupId | 'clock', where: readonly ExploreFilter[]) => group === 'member' || where.some((f) => f.group === 'member');
/** Then only the members whose figures the reader may see count (member-figures.ts), as in the Team report. */
export const membersWhere = (group: GroupId | 'clock', where: readonly ExploreFilter[]) =>
  byMember(group, where) ? Prisma.sql` AND ${memberFiguresVisible('f.member')}` : Prisma.empty;

/** The name of the member or label a row's key (alias r) stands for. */
function nameSql(accountId: string, group: MetricGroup): Prisma.Sql {
  if (group === 'member') return Prisma.sql`(SELECT p.full_name FROM profiles p WHERE p.user_id=NULLIF(r.key, 'none')::uuid)`;
  if (group === 'label')
    return Prisma.sql`(SELECT cl.name FROM conversation_labels cl WHERE cl.account_id=${accountId}::uuid AND cl.id=NULLIF(r.key, 'none')::uuid)`;
  return Prisma.sql`NULL::text`;
}

export const chatsSource: ExploreSource = {
  async run({ tx, accountId, range, filters, group: asked, split, measures, where: kept }) {
    assertFilters(filters);
    const group = chatGroup(asked);
    if (split !== null && split !== 'channel') throw new AnalyticsInputError('Invalid split');
    const figures = measures.map((id) => {
      const figure = FIGURES[id];
      if (!figure) throw new AnalyticsInputError('Invalid figure');
      return { id, ...figure };
    });
    if (!figures.length) throw new AnalyticsInputError('Invalid figure');
    const kinds = [...new Set(figures.map((f) => f.kind))];
    const where = Prisma.sql`AND f.f IN (${Prisma.join(kinds)}) ${channelWhere(filters)}${chatWhere(accountId, range, kept)}${membersWhere(asked, kept)}`;
    // A chat found by one label has others too: only the chosen ones are ranked, so none of them is pushed out of the list.
    const chosen = whereSql(kept.filter((f) => f.group === 'label' && asked === 'label'), () => keyExpr(group, range));
    // A column name from the list above, never from the request.
    const first = Prisma.raw(`"${figures[0].column}"`);
    const limit = asked === 'clock' || isTimeGroup(asked) ? Prisma.empty : Prisma.sql`WHERE r.place <= ${MAX_ROWS + 1}`;
    // `place` ranks whole groups: every part of a group shares the group's sum. A chat counts once under each of
    // its labels, so the totals are read from the facts and never added up from the rows.
    const result = await tx.$queryRaw<{ rows: (GroupRow & { part: string | null; name: string | null })[]; totals: GroupRow[] }[]>(Prisma.sql`
      WITH ${factsSql(accountId, range, filters, byMember(asked, kept), kinds)},
      grouped AS (
        SELECT ${keyExpr(group, range)} AS key, ${split ? Prisma.sql`f.channel` : Prisma.sql`NULL::text`} AS part, ${AGGREGATES}
        FROM facts f ${groupJoin(accountId, group)} WHERE true ${where}${chosen} GROUP BY 1, 2
      ), sized AS (SELECT g.*, sum(g.${first}) OVER (PARTITION BY g.key) AS size FROM grouped g),
      ranked AS (SELECT s.*, dense_rank() OVER (ORDER BY s.size DESC NULLS LAST, s.key) AS place FROM sized s)
      SELECT (SELECT COALESCE(json_agg(x ORDER BY x.place, x.part), '[]'::json) FROM (
          SELECT r.*, ${nameSql(accountId, group)} AS name FROM ranked r ${limit}) x) AS rows,
        ${groupedJson(accountId, null, range, where)} AS totals`);
    const pick = (row: GroupRow) => Object.fromEntries(figures.map((f) => [f.id, row[f.column]])) as SourceRow['values'];
    return {
      rows: (result[0]?.rows ?? []).map((row) => ({
        key: row.key, ...(split && row.part && { part: row.part }), ...(row.name && { name: row.name }), values: pick(row),
      })),
      totals: pick(result[0]?.totals[0] ?? emptyRow('all')),
    };
  },
};
