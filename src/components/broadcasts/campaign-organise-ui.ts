import { LABEL_COLORS, type LabelColor } from '@/types';

/** Before any campaign: `archived_at` later than this reads as "is archived" through the data contract. */
export const ARCHIVE_EPOCH = '1970-01-01T00:00:00.000Z';

interface Filterable<Q> {
  eq(field: string, value: unknown): Q;
  gt(field: string, value: unknown): Q;
  is(field: string, value: null): Q;
}

/**
 * The status or archive filter of one tab of the Broadcasts list, for its rows and its count. With the feature off
 * (`organised` false) that is the status alone, as before it existed.
 */
export function filterByTab<Q extends Filterable<Q>>(query: Q, tab: string, organised: boolean): Q {
  if (organised && tab === 'archived') return query.gt('archived_at', ARCHIVE_EPOCH);
  const byStatus = tab === 'all' || tab === 'archived' ? query : query.eq('status', tab);
  return organised ? byStatus.is('archived_at', null) : byStatus;
}

/** A label has no stored colour: the same name always gets the same one, whatever its case. */
export function labelColor(name: string): LabelColor {
  let hash = 0;
  for (const char of name.toLowerCase()) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return LABEL_COLORS[hash % LABEL_COLORS.length];
}
