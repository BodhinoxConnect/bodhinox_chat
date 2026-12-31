// The campaign reports (backlog 312, behind CAMPAIGN_REPORTS_ENABLED).
//
// campaignDetails, one campaign:
// - pauses:    when it was paused, went on or was cancelled, why and by whom (broadcast_state_events, written by a trigger). Nothing
//              was recorded before that trigger, so a campaign made earlier says since when.
// - reactions: people with a reaction on the campaign's message right now (one taken back is gone) and the five emojis most of them
//              used. It hangs on the message in the chat: `known` of `sent` messages are there. WhatsApp only, others store none.
// - opt-outs:  people who opted out of WhatsApp marketing themselves, through a teammate or the API (not in an import, a bulk change or
//              by the system) after the message and within the 72 hours that count for a reply. When
//              several campaigns fit, only the latest counts, whoever may see it. After the message, not because of it. The time is
//              that of the consent history, or of the contact when they opted out before that history was kept. A message Meta still
//              holds (held_at) has not reached the person, and an older opt-out that a merge writes down again is not a new one.
// messagesByTag: messages sent that belong to no campaign, by the tags the customers have TODAY, for at most 90 days. The total is
//              "sent" minus the kind "campaign" of the inbox reports. A customer with two tags is in both lines.
//
// Everything about a campaign is refused like an unknown one when the member may not use every number its people have
// (campaignUsableSql); by tag, a member limited to some channels gets the messages of those only. Counts, emojis, member and tag names.
import { Prisma } from '@prisma/client';

import { AuthError } from '@/lib/auth/errors';
import type { TenantTransaction } from '@/lib/db/tenant';
import { memberChannelListedSql } from '@/lib/inbox/inbox-scope';
import { INBOX_REPORT_MAX_DAYS } from './inbox-reports-config';
import { assertFilters, type InsightFilters } from './insights';
import { AnalyticsInputError, campaignSpan, joinSets, REPLY_WINDOW } from './queries';
import { AnalyticsRangeError, type AnalyticsRange } from './range';
import { CAMPAIGN_HISTORY_DAYS } from './report-switches';
import { campaignUsableSql, memberLimitedSql } from './usable-channels';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOP_EMOJIS = 5;
const PAUSE_LINES = 100;
const TAG_LINES = 200;

export interface CampaignPause {
  /** The campaign's status from then on: paused, cancelled, or what a paused one became. */
  state: string;
  /** Why it was paused (broadcasts.pause_reason); null when a person did it, or the SMS worker for a cause without a reason of its own. */
  reason: string | null;
  person: string | null;
  /** A person who is no longer a member did it; their name may be gone. */
  former: boolean;
  at: string;
}
export interface CampaignDetails {
  /** `since`: from when changes are known (recording began, or 400 days ago), only for a campaign made before. Newest first; `more` older lines are not listed. */
  pauses: { since: string | null; lines: CampaignPause[]; more: boolean };
  /** Null for a campaign that is not on WhatsApp, like optOuts. */
  reactions: { people: number; sent: number; known: number; top: { emoji: string; people: number }[] } | null;
  optOuts: number | null;
}
export interface MessagesByTag {
  /** The member may use some channels only, and the figures are those of these channels. */
  limited: boolean;
  messages: number;
  customers: number;
  untagged: { messages: number; customers: number };
  /** Most messages first. */
  tags: { id: string; name: string; messages: number; customers: number }[];
  /** Tags beyond those listed. */
  more: number;
}

/** A recipient row whose message Meta took and did not fail later. */
const reached = (r: string) => Prisma.raw(`${r}.status IN ('sent','delivered','read','replied') AND ${r}.sent_at IS NOT NULL`);
/** The same, and Meta does not hold it any more: every status report clears held_at. */
const received = (r: string) => Prisma.sql`${reached(r)} AND ${Prisma.raw(r)}.held_at IS NULL`;
const until = (r: string) => Prisma.sql`COALESCE(${Prisma.raw(r)}.delivered_at, ${Prisma.raw(r)}.sent_at) + ${REPLY_WINDOW}`;

export async function campaignDetails(tx: TenantTransaction, accountId: string, campaignId: string | null): Promise<CampaignDetails> {
  if (!campaignId || !UUID.test(campaignId)) throw new AnalyticsInputError('Invalid campaign');
  const acc = Prisma.sql`${accountId}::uuid`, id = Prisma.sql`${campaignId}::uuid`;
  const [campaign] = await tx.$queryRaw<{ channel: string; since: Date | null }[]>(Prisma.sql`SELECT channel,
      CASE WHEN created_at < h.since THEN h.since END AS since
    FROM broadcasts, (SELECT GREATEST(broadcast_state_history_since(), now() - make_interval(days => ${CAMPAIGN_HISTORY_DAYS}::int)) AS since) h WHERE account_id=${acc} AND id=${id} AND ${campaignUsableSql(accountId)}`);
  if (!campaign) throw new AuthError('Campaign unavailable', 404, 'not_found');

  const lines = await tx.$queryRaw<(Omit<CampaignPause, 'at'> & { at: Date })[]>(Prisma.sql`SELECT e.state, e.reason, e.created_at AS at,
      (SELECT p.full_name FROM profiles p WHERE p.user_id=e.user_id LIMIT 1) AS person,
      e.user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM account_memberships a WHERE a.account_id=${acc} AND a.user_id=e.user_id) AS former
    FROM broadcast_state_events e WHERE e.account_id=${acc} AND e.broadcast_id=${id} ORDER BY e.created_at DESC, e.id LIMIT ${PAUSE_LINES + 1}`);
  const pauses = { since: campaign.since?.toISOString() ?? null, more: lines.length > PAUSE_LINES, lines: lines.slice(0, PAUSE_LINES).map((line) => ({ ...line, at: line.at.toISOString() })) };
  if (campaign.channel !== 'whatsapp') return { pauses, reactions: null, optOuts: null };

  // Each table is read once, for the time of this campaign, and joined as a whole.
  const span = await campaignSpan(tx, accountId, campaignId);
  await joinSets(tx);
  const during = (column: string) => Prisma.sql`${Prisma.raw(column)} >= ${span.first}::timestamptz AND ${Prisma.raw(column)} <= ${span.until}::timestamptz`;

  const [reactions] = await tx.$queryRaw<NonNullable<CampaignDetails['reactions']>[]>(Prisma.sql`
    WITH p AS MATERIALIZED (
      SELECT r.id, COALESCE(r.contact_id, r.id) AS person, r.whatsapp_message_id AS mid FROM broadcast_recipients r
      WHERE r.account_id=${acc} AND r.broadcast_id=${id} AND ${reached('r')}
    ), m AS MATERIALIZED (
      SELECT p.id, p.person, m.id AS message_id FROM p JOIN messages m ON m.account_id=${acc} AND m.message_id=p.mid
        AND m.created_at >= ${span.first}::timestamptz - interval '1 day' AND m.created_at <= ${span.until}::timestamptz AND m.sender_type <> 'customer'
    ), x AS MATERIALIZED (
      SELECT DISTINCT m.person, x.emoji FROM m JOIN message_reactions x ON x.account_id=${acc} AND x.message_id=m.message_id AND x.actor_type='customer'
    )
    SELECT (SELECT count(*) FROM p)::int AS sent, (SELECT count(DISTINCT id) FROM m)::int AS known, (SELECT count(DISTINCT person) FROM x)::int AS people,
      COALESCE((SELECT json_agg(t) FROM (SELECT emoji, count(*)::int AS people FROM x GROUP BY emoji ORDER BY count(*) DESC, emoji LIMIT ${TOP_EMOJIS}) t), '[]'::json) AS top`);
  // Merging contacts and undoing a contact link copy an opt-out with its own time, but its line in the history is of today and has no mark.
  // shortcut: a line is left out when the contact's opt-out is older than the message. So a real opt-out is lost when that person is later
  // merged into a contact with an older one, and a copied one counts once the contact has opted in again. Exact only with the opt-out's
  // own time in contact_consent_events.
  const [{ people: optOuts }] = await tx.$queryRaw<{ people: number }[]>(Prisma.sql`
    WITH p AS MATERIALIZED (
      SELECT r.id, r.contact_id, r.sent_at, ${until('r')} AS until FROM broadcast_recipients r
      WHERE r.account_id=${acc} AND r.broadcast_id=${id} AND r.contact_id IS NOT NULL AND ${received('r')}
    ), gone AS MATERIALIZED (
      SELECT p.id, p.contact_id, p.sent_at, e.created_at AS at FROM p JOIN contact_consent_events e ON e.account_id=${acc} AND e.contact_id=p.contact_id
        AND e.channel='whatsapp' AND e.kind='marketing' AND e.state='opted_out' AND e.source NOT IN ('import','bulk','system') AND ${during('e.created_at')}
        AND e.created_at >= p.sent_at AND e.created_at <= p.until
      WHERE NOT EXISTS (SELECT 1 FROM contacts c WHERE c.account_id=${acc} AND c.id=p.contact_id AND c.opted_out_at < p.sent_at)
      UNION ALL
      SELECT p.id, p.contact_id, p.sent_at, c.opted_out_at FROM p JOIN contacts c ON c.account_id=${acc} AND c.id=p.contact_id
        AND ${during('c.opted_out_at')} AND c.opted_out_at >= p.sent_at AND c.opted_out_at <= p.until AND c.opt_out_source IS DISTINCT FROM 'import'
      WHERE NOT EXISTS (SELECT 1 FROM contact_consent_events e WHERE e.account_id=${acc} AND e.contact_id=c.id
        AND e.channel='whatsapp' AND e.kind='marketing' AND e.state='opted_out')
    )
    SELECT count(DISTINCT gone.contact_id)::int AS people FROM gone
    WHERE NOT EXISTS (SELECT 1 FROM broadcast_recipients o JOIN broadcasts b ON b.account_id=o.account_id AND b.id=o.broadcast_id AND b.channel='whatsapp'
      WHERE o.account_id=${acc} AND ${during('o.sent_at')} AND o.contact_id=gone.contact_id AND (o.sent_at, o.id) > (gone.sent_at, gone.id) AND o.sent_at <= gone.at
        AND ${received('o')} AND gone.at <= ${until('o')})`);
  return { pauses, reactions, optOuts };
}

export async function messagesByTag(tx: TenantTransaction, accountId: string, range: AnalyticsRange, filters: InsightFilters = {}): Promise<MessagesByTag> {
  assertFilters(filters);
  if (range.days > INBOX_REPORT_MAX_DAYS) throw new AnalyticsRangeError('Range too long for messages by tag', 'range_too_long', { days: INBOX_REPORT_MAX_DAYS });
  const acc = Prisma.sql`${accountId}::uuid`;
  const [{ limited }] = await tx.$queryRaw<{ limited: boolean }[]>(Prisma.sql`SELECT ${memberLimitedSql(accountId)} AS limited`);
  await joinSets(tx);
  // Added up per chat, then per customer, before the tags are joined: a customer with ten tags is not ten times the work.
  const [report] = await tx.$queryRaw<(Omit<MessagesByTag, 'limited' | 'more'> & { kinds: number })[]>(Prisma.sql`
    WITH chat AS MATERIALIZED (
      SELECT m.conversation_id, count(*) AS n FROM messages m
      WHERE m.account_id=${acc} AND m.created_at >= ${range.from.toISOString()}::timestamptz AND m.created_at < ${range.to.toISOString()}::timestamptz
        AND m.sender_type IN ('agent','bot') AND m.content_type <> 'system' AND m.status <> 'failed' AND m.interactive_payload->>'broadcast_id' IS NULL
      GROUP BY m.conversation_id
    ), person AS MATERIALIZED (
      SELECT c.contact_id, sum(chat.n) AS n FROM chat JOIN conversations c ON c.account_id=${acc} AND c.id=chat.conversation_id
      WHERE true ${filters.channel ? Prisma.sql`AND COALESCE(c.channel, 'whatsapp')=${filters.channel}` : Prisma.empty}
        ${filters.whatsappConfigId ? Prisma.sql`AND c.whatsapp_config_id=${filters.whatsappConfigId}::uuid` : Prisma.empty}
        ${limited ? Prisma.sql`AND ${Prisma.raw(memberChannelListedSql('c'))}` : Prisma.empty}
      GROUP BY c.contact_id
    ), tagged AS MATERIALIZED (
      SELECT p.contact_id, p.n, ct.tag_id FROM person p JOIN contact_tags ct ON ct.account_id=${acc} AND ct.contact_id=p.contact_id
    ), line AS (
      SELECT tag_id, sum(n) AS n, count(*) AS people FROM tagged GROUP BY tag_id
    )
    SELECT COALESCE(sum(p.n), 0)::int AS messages, count(*)::int AS customers,
      json_build_object('messages', COALESCE(sum(p.n) FILTER (WHERE t.contact_id IS NULL), 0), 'customers', count(*) FILTER (WHERE t.contact_id IS NULL)) AS untagged,
      (SELECT count(*) FROM line)::int AS kinds,
      COALESCE((SELECT json_agg(x) FROM (SELECT g.id, g.name, line.n AS messages, line.people AS customers FROM line JOIN tags g ON g.account_id=${acc} AND g.id=line.tag_id
        ORDER BY line.n DESC, g.name, g.id LIMIT ${TAG_LINES}) x), '[]'::json) AS tags
    FROM person p LEFT JOIN (SELECT DISTINCT contact_id FROM tagged) t ON t.contact_id=p.contact_id`);
  const { kinds, ...figures } = report;
  return { limited, ...figures, more: kinds - figures.tags.length };
}
