// The Instagram account filter of Instagram › Home and Insights
// (`?account=<uuid>`). A malformed or absent value means every account. The id
// is only ever compared next to the caller's own account_id, so another
// workspace's account id matches no row: the result is empty, never an error
// that would tell the caller the id exists.
import { Prisma } from '@prisma/client';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The chosen Instagram account id, or null for every account. */
export function parseInstagramAccountFilter(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return UUID.test(trimmed) ? trimmed.toLowerCase() : null;
}

/** `AND <column> = <id>` for a chosen account; nothing for every account. */
export function accountFilterSql(column: Prisma.Sql, instagramAccountId: string | null): Prisma.Sql {
  return instagramAccountId ? Prisma.sql`AND ${column} = ${instagramAccountId}::uuid` : Prisma.empty;
}
