// The chats behind one point of a chat chart, newest first. The point is found
// with the engine that drew it (insights.ts factsSql and keyExpr), then only the
// chats this member may open are listed: conversationVisibleSql, the Inbox's own
// rule, so a restricted member can get fewer chats than the chart counts.
//
// Unlike the other analytics figures this returns names and phone numbers, masked
// for members whose numbers are masked. Keep it out of saved reports, shares and
// PDFs. Never message text.

import { Prisma } from '@prisma/client';
import type { AccountRole } from '@/lib/auth/roles';
import { requireFeature } from '@/lib/billing/entitlements';
import type { TenantTransaction } from '@/lib/db/tenant';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { maskPhonesInText } from '@/lib/inbox/masking';
import { loadPhoneMask, maskContactIdentifier } from '@/lib/inbox/masking-apply';
import type { GroupId } from './explore/catalogue';
import { byMember, chatGroup, chatWhere, membersWhere } from './explore/chats';
import { KEY_FORMS } from './explore/keys';
import { parseWhere } from './explore/where';
import {
  assertFilters, channelWhere, factsSql, groupJoin, keyExpr, timeBucket, type FactKind, type InsightFilters,
} from './insights';
import { AnalyticsInputError } from './queries';
import type { AnalyticsRange } from './range';

export const POINT_LIMIT = 50;

const KINDS = { new: 'new', resolved: 'res', firstReply: 'frt', failed: 'fail' } as const satisfies Record<string, FactKind>;
export type PointMetric = keyof typeof KINDS;

/** The groupings of the chats figures. */
const GROUPS = ['clock', 'day', 'week', 'month', 'hour', 'weekday', 'channel', 'member', 'label'] as const;

export interface PointQuery {
  metric: string;
  /** A grouping of the chats figures; 'time' is the range's own bucket, 'clock' an hour of one day. */
  group: string;
  key: string;
  filters?: InsightFilters;
  /** The filters of the chart, as the explore question carries them. */
  where?: unknown;
}

export interface PointChat {
  id: string;
  channel: string;
  status: string;
  name: string | null;
  phone: string | null;
  /** When it last counted in this point. */
  at: string;
}

export async function pointChats(tx: TenantTransaction, member: { accountId: string; userId: string; role: AccountRole },
  range: AnalyticsRange, query: PointQuery): Promise<{ rows: PointChat[]; more: boolean }> {
  const { accountId } = member;
  const filters = query.filters ?? {};
  assertFilters(filters);
  if (!Object.hasOwn(KINDS, query.metric)) throw new AnalyticsInputError('Invalid metric');
  const kind = KINDS[query.metric as PointMetric];
  const bucket = timeBucket(range);
  // One day is drawn by the hour, but as a single point beside ad figures.
  const asked = query.group === 'time' ? (bucket !== 'hour' ? bucket : KEY_FORMS.day.test(query.key) ? 'day' : 'clock') : query.group;
  const name = GROUPS.find((g) => g === asked);
  if (!name) throw new AnalyticsInputError('Invalid group');
  if (!KEY_FORMS[name].test(query.key)) throw new AnalyticsInputError('Invalid key');
  const where = parseWhere(query.where ?? [], ['chats.new'], name === 'clock' ? 'time' : name satisfies GroupId);
  // Figures per member are part of the Team report. Read from the checked filters: the raw text can hide the word.
  if (byMember(name, where)) await requireFeature(tx, accountId, 'advanced_reports');
  const group = chatGroup(name);

  const mask = await loadPhoneMask(tx, member);
  const found = await tx.$queryRaw<(Omit<PointChat, 'at'> & { at: Date })[]>(Prisma.sql`
    WITH ${factsSql(accountId, range, filters, byMember(name, where), [kind])},
    hit AS (
      SELECT f.cid, max(f.at) AS at FROM facts f ${groupJoin(accountId, group)}
      WHERE f.f=${kind} ${channelWhere(filters)} AND ${keyExpr(group, range)}=${query.key}${chatWhere(accountId, range, where)}${membersWhere(name, where)} GROUP BY f.cid
    )
    SELECT c.id::text AS id, COALESCE(c.channel, 'whatsapp') AS channel, c.status, ct.name, ct.phone, hit.at
    FROM hit JOIN conversations c ON c.account_id=${accountId}::uuid AND c.id=hit.cid
    LEFT JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
    WHERE ${conversationVisible('c')}
    ORDER BY hit.at DESC, c.id LIMIT ${POINT_LIMIT + 1}`);
  return {
    rows: found.slice(0, POINT_LIMIT).map((row) => ({
      id: row.id,
      channel: row.channel,
      status: row.status,
      // A name can be a phone number.
      name: mask && row.name ? maskPhonesInText(row.name) : row.name,
      phone: mask && row.phone ? String(maskContactIdentifier(row.phone)) : row.phone,
      at: row.at.toISOString(),
    })),
    more: found.length > POINT_LIMIT,
  };
}
