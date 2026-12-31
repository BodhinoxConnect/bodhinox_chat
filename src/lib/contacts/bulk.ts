// ============================================================
// Bulk contact actions on every contact matching the contacts page's
// current view (a segment, a list, a tag filter or none, plus the search
// box), not only the 25 rows on screen. The browser sends the view and the
// count it showed; the action runs only if the match count is still that
// number, so nobody deletes or tags more than they were shown. Runs in the
// caller's tenant transaction on the app role (RLS: agent and above).
//
// Stage 5 (5E): the view may also be narrowed by channel (has a WhatsApp
// number, has an Instagram identity) and to contacts subscribed on Instagram,
// and four more actions run on it: remove a tag, unsubscribe from Instagram,
// pause automations (on the contacts' conversations the member may see) and
// set a custom field. Like the bulk tag, none of them starts an automation
// (no tag_removed or field_changed event): one click must not start
// automations for thousands of contacts. Values are never logged.
//
// S7a (CONTACT_BULK_CONSENT_ENABLED): opt in, opt out, block and unblock. Each contact costs a history row and trigger work
// here, so these run in short transactions of CONSENT_BATCH contacts (bulkConsent).
// ============================================================

import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { requirePermission } from '@/lib/auth/permissions';
import { LEAD_BOUNDS, LEAD_TEMPERATURES, type LeadTemperature } from '@/lib/ai/assess/temperature';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { AudienceFilterError, AudienceNotFoundError, assertFilterReferences, assertPaymentGroupsVisible, compileAudienceFilter, type AudienceFilter } from '@/lib/audience/filter';
import { listFilter, lockListForChange } from '@/lib/audience/lists';
import { contactSearchSql, loadSegmentFilter } from '@/lib/audience/segments';
import { PAUSE_MINUTES_CHOICES } from '@/lib/flows/types';
import { markExplicitPause } from '@/lib/inbox/automation-pause';
import { exitSequencesFor } from '@/lib/sequences/subscriptions';
import { conversationVisibleSql } from '@/lib/inbox/inbox-scope';
import { loadPhoneMask, maskContactIdentifier, maskContactRow } from '@/lib/inbox/masking-apply';
import { contactBulkConsentEnabled } from './bulk-consent-flag';
import { setConsentSource } from './consent-events';
import { normalizeFieldValue } from './custom-field-types';
import { isWorkspaceMember } from './profile';
import { contactSearchTerm } from './search-term';

/** One statement per action; past this, narrow the filter first. */
export const MAX_BULK_CONTACTS = 50_000;

/** Longest custom field value a bulk action writes. */
export const MAX_BULK_FIELD_VALUE = 1000;

const uuid = z.string().uuid();

/** The contacts page's channel filter (Stage 5). */
export const CONTACT_CHANNEL_FILTERS = ['whatsapp', 'instagram'] as const;

export const bulkScopeSchema = z.object({
  segmentId: uuid.optional(),
  listId: uuid.optional(),
  tagIds: z.array(uuid).min(1).max(50).optional(),
  search: z.string().max(200).optional(),
  /** Stage 5: the rows ticked on the page (one page, at most 100), for the Stage 5 actions. */
  contactIds: z.array(uuid).min(1).max(100).optional(),
  /** Stage 5: only contacts reachable on this channel. */
  channel: z.enum(CONTACT_CHANNEL_FILTERS).optional(),
  /** Stage 5: only contacts subscribed on Instagram (an identity and no Instagram opt-out). */
  subscribedOnly: z.boolean().optional(),
  /** Contacts redesign: only contacts owned by this member, or by no one ('none'). */
  ownerId: z.union([uuid, z.literal('none')]).optional(),
  /** Contacts redesign: WhatsApp consent; opted_in is "not opted out" (marketing allowed). */
  consent: z.enum(['opted_in', 'opted_out']).optional(),
  /** Khaga's lead score as the badge shows it. Needs 'ai.assist', like the badges (requireLeadAccess). */
  lead: z.enum(LEAD_TEMPERATURES).optional(),
}).strict().refine((s) => [s.segmentId, s.listId, s.tagIds, s.contactIds].filter(Boolean).length <= 1, 'Choose one view');
export type BulkScope = z.infer<typeof bulkScopeSchema>;

const pauseMinutes = z.number().int().nullable()
  .refine((m) => (PAUSE_MINUTES_CHOICES as readonly (number | null)[]).includes(m), 'Choose a pause length');

const bulkSchema = z.object({
  scope: bulkScopeSchema,
  action: z.discriminatedUnion('type', [
    z.object({ type: z.literal('add_to_list'), listId: uuid }).strict(),
    z.object({ type: z.literal('remove_from_list'), listId: uuid }).strict(),
    z.object({ type: z.literal('add_tag'), tagId: uuid }).strict(),
    z.object({ type: z.literal('delete') }).strict(),
    // Stage 5 actions.
    z.object({ type: z.literal('remove_tag'), tagId: uuid }).strict(),
    z.object({ type: z.literal('unsubscribe_instagram') }).strict(),
    /** minutes: one of PAUSE_MINUTES_CHOICES; null pauses until someone resumes. */
    z.object({ type: z.literal('pause_automations'), minutes: pauseMinutes }).strict(),
    z.object({ type: z.literal('set_field'), fieldId: uuid, value: z.string().trim().min(1).max(MAX_BULK_FIELD_VALUE) }).strict(),
    /** Contacts redesign: set (null: remove) the owner; the owner must be a workspace member. */
    z.object({ type: z.literal('assign_owner'), ownerId: uuid.nullable() }).strict(),
    // S7a: WhatsApp consent and the workspace's own block, as the contact's page sets them one at a time.
    z.object({ type: z.literal('opt_in') }).strict(),
    z.object({ type: z.literal('opt_out') }).strict(),
    z.object({ type: z.literal('block') }).strict(),
    z.object({ type: z.literal('unblock') }).strict(),
  ]),
  /** The match count the user was shown. */
  expected: z.number().int().min(1),
}).strict();
export type BulkAction = z.infer<typeof bulkSchema>['action'];

/** The matching contacts changed since the page was loaded. */
export class BulkCountChangedError extends AudienceFilterError {
  constructor(readonly matched: number) {
    super('The contacts matching this view changed. Reload the page and try again.');
  }
}

/** A scope from a query string (`tagIds` comma-separated, `subscribed=1`); bulkScopeSchema validates it. */
export function scopeFromQuery(query: URLSearchParams): Record<string, unknown> {
  const scope: Record<string, unknown> = {};
  const segmentId = query.get('segmentId');
  const listId = query.get('listId');
  const tagIds = query.get('tagIds');
  const search = query.get('search');
  const channel = query.get('channel');
  if (segmentId) scope.segmentId = segmentId;
  if (listId) scope.listId = listId;
  if (tagIds) scope.tagIds = tagIds.split(',').filter(Boolean);
  if (search?.trim()) scope.search = search.slice(0, 200);
  if (channel) scope.channel = channel;
  if (query.get('subscribed') === '1') scope.subscribedOnly = true;
  const ownerId = query.get('ownerId');
  const consent = query.get('consent');
  if (ownerId) scope.ownerId = ownerId;
  if (consent) scope.consent = consent;
  const lead = query.get('lead');
  if (lead) scope.lead = lead;
  return scope;
}

/** The contacts table's sort orders (Contacts redesign); 'created' newest first is the default. */
export const CONTACT_SORTS = ['created', 'name', 'city', 'owner', 'seen'] as const;
export type ContactSort = (typeof CONTACT_SORTS)[number];

/** A sort from the query string (`sort=name&dir=asc`); anything else is newest first. */
export function sortFromQuery(query: URLSearchParams): { sort: ContactSort; dir: 'asc' | 'desc' } {
  const sort = (CONTACT_SORTS as readonly string[]).includes(query.get('sort') ?? '') ? (query.get('sort') as ContactSort) : 'created';
  const dir = query.get('dir') === 'asc' ? 'asc' : query.get('dir') === 'desc' ? 'desc' : sort === 'created' || sort === 'seen' ? 'desc' : 'asc';
  return { sort, dir };
}

/** The owner's name of contacts row `c`. */
const OWNER_NAME = Prisma.sql`(SELECT p.full_name FROM profiles p WHERE p.account_id=c.account_id AND p.user_id=c.owner_id LIMIT 1)`;
/** The last message time of contacts row `c` over the conversations the member may see. */
const LAST_SEEN = Prisma.sql`(SELECT max(v.last_message_at) FROM conversations v WHERE v.account_id=c.account_id AND v.contact_id=c.id
  AND ${Prisma.raw(conversationVisibleSql('v'))})`;

/** The ORDER BY of a sort over contacts row `c` (fixed SQL; empty values last either way, id as the tiebreak). */
export function sortSql(sort: ContactSort, dir: 'asc' | 'desc'): Prisma.Sql {
  const d = Prisma.raw(dir === 'asc' ? 'ASC' : 'DESC');
  switch (sort) {
    case 'name':
      return Prisma.sql`lower(NULLIF(c.name,'')) ${d} NULLS LAST, c.created_at DESC, c.id`;
    case 'city':
      return Prisma.sql`lower(NULLIF(c.city,'')) ${d} NULLS LAST, lower(c.name), c.id`;
    case 'owner':
      return Prisma.sql`lower(${OWNER_NAME}) ${d} NULLS LAST, lower(c.name), c.id`;
    case 'seen':
      return Prisma.sql`${LAST_SEEN} ${d} NULLS LAST, c.created_at DESC, c.id`;
    default:
      return Prisma.sql`c.created_at ${d}, c.id`;
  }
}

/**
 * The Stage 5 channel narrowing as audience conditions, ANDed with the view
 * (kept apart from it, so a segment matching any of its conditions stays one
 * OR group). Empty when the scope has neither.
 */
export function channelFilter(scope: Pick<BulkScope, 'channel' | 'subscribedOnly'>): AudienceFilter {
  const conditions: AudienceFilter['conditions'] = [];
  if (scope.channel === 'whatsapp') conditions.push({ field: 'whatsapp', op: 'has_number' });
  if (scope.channel === 'instagram') conditions.push({ field: 'instagram', op: 'has_identity' });
  if (scope.subscribedOnly) conditions.push({ field: 'instagram_subscription', op: 'subscribed' });
  return { conditions };
}

/** The view as an audience filter, the same rows the page lists. */
async function viewFilter(tx: TenantTransaction, accountId: string, scope: BulkScope): Promise<AudienceFilter> {
  if (scope.segmentId) {
    const filter = await loadSegmentFilter(tx, accountId, scope.segmentId);
    await assertFilterReferences(tx, accountId, filter);
    return filter;
  }
  if (scope.listId) {
    const list = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM contact_lists WHERE account_id=${accountId}::uuid AND id=${scope.listId}::uuid`;
    if (!list[0]) throw new AudienceNotFoundError('List not found');
    return listFilter(scope.listId);
  }
  if (scope.tagIds) return { conditions: [{ field: 'tags', op: 'has_any', tagIds: scope.tagIds }] };
  return { conditions: [] };
}

/** Scores are for agents and above who may use Khaga; filtering by one would reveal it to anyone else. */
async function requireLeadAccess(ctx: TenantContext, scope: BulkScope): Promise<void> {
  if (scope.lead) await requirePermission(ctx, 'ai.assist');
}

/**
 * Contacts whose badge has this temperature: the newest current assessment among the conversations
 * the member may see (as readContactAssessments picks it). A health topic shows no score, so it never matches.
 */
const leadSql = (accountId: string, lead: LeadTemperature) => Prisma.sql`AND c.id IN (
  SELECT latest.contact_id FROM (
    SELECT DISTINCT ON (a.contact_id) a.contact_id, a.lead_score, a.qualification FROM ai_assessments a
    WHERE a.account_id=${accountId}::uuid AND a.superseded_at IS NULL
      AND EXISTS (SELECT 1 FROM conversations v WHERE v.account_id=a.account_id AND v.id=a.conversation_id
        AND ${Prisma.raw(conversationVisibleSql('v'))})
    ORDER BY a.contact_id, a.created_at DESC
  ) latest
  WHERE latest.lead_score BETWEEN ${LEAD_BOUNDS[lead][0]} AND ${LEAD_BOUNDS[lead][1]}
    AND latest.qualification->'route_to_staff' IS DISTINCT FROM 'true'::jsonb)`;

/** The WHERE over `contacts c` of a scope: the view, the channel narrowing and the search box. */
async function scopeWhere(tx: TenantTransaction, ctx: TenantContext, scope: BulkScope, maskPhones: boolean): Promise<Prisma.Sql> {
  const filter = await viewFilter(tx, ctx.accountId, scope);
  assertPaymentGroupsVisible(ctx.role, filter);
  // The unfiltered page searches with ',' and brackets as wildcards (search-term.ts).
  const plain = !scope.segmentId && !scope.listId && !scope.tagIds;
  const search = scope.search ? (plain ? contactSearchTerm(scope.search) : scope.search) : undefined;
  const channel = channelFilter(scope);
  const narrowed = channel.conditions.length ? Prisma.sql`AND ${compileAudienceFilter(ctx.accountId, channel)}` : Prisma.empty;
  const picked = scope.contactIds ? Prisma.sql`AND c.id = ANY(${scope.contactIds}::uuid[])` : Prisma.empty;
  const owner = scope.ownerId === 'none' ? Prisma.sql`AND c.owner_id IS NULL`
    : scope.ownerId ? Prisma.sql`AND c.owner_id = ${scope.ownerId}::uuid` : Prisma.empty;
  const consent = scope.consent === 'opted_out' ? Prisma.sql`AND c.opted_out_at IS NOT NULL`
    : scope.consent === 'opted_in' ? Prisma.sql`AND c.opted_out_at IS NULL` : Prisma.empty;
  const lead = scope.lead ? leadSql(ctx.accountId, scope.lead) : Prisma.empty;
  return Prisma.sql`${compileAudienceFilter(ctx.accountId, filter)} ${picked} ${narrowed} ${owner} ${consent} ${lead} ${contactSearchSql(search, maskPhones)}`;
}

const CONTACT_COLUMNS = Prisma.sql`c.id::text, c.user_id::text, c.account_id::text, c.phone, c.name, c.email, c.company,
  c.avatar_url, c.created_at, c.updated_at, c.wa_user_id, c.wa_username, c.opted_out_at, c.opt_out_source, c.blocked_at,
  c.opted_in_at, c.instagram_opted_out_at, c.city, c.owner_id::text, c.source`;

/**
 * One page of the contacts a bulk action on `scope` would reach, with the
 * total: the contacts page lists through this, so the count it shows is the
 * count the action checks. Newest first unless `page.sort` says otherwise.
 * Each row also carries the owner's name, the last message time of the
 * conversations the member may see, and the first Instagram username
 * (masked like a number for a masked member).
 */
export async function scopeContacts(ctx: TenantContext, rawScope: unknown,
  page: { offset: number; limit: number; sort?: ContactSort; dir?: 'asc' | 'desc' }):
  Promise<{ contacts: Record<string, unknown>[]; total: number }> {
  const parsed = bulkScopeSchema.safeParse(rawScope);
  if (!parsed.success) throw new AudienceFilterError(parsed.error.issues[0]?.message ?? 'Invalid request');
  await requireLeadAccess(ctx, parsed.data);
  const sort = page.sort ?? 'created';
  const dir = page.dir ?? (sort === 'created' || sort === 'seen' ? 'desc' : 'asc');
  return withTenant(ctx, async (tx) => {
    const maskPhones = await loadPhoneMask(tx, ctx);
    const where = await scopeWhere(tx, ctx, parsed.data, maskPhones);
    // Pick the page first; the owner, last-seen and Instagram lookups then run for its rows
    // only (the owner and last-seen sorts compute theirs over every match, as they must).
    const order = sortSql(sort, dir);
    const rows = await tx.$queryRaw<(Record<string, unknown> & { total_count: number })[]>(Prisma.sql`
      WITH page AS (
        SELECT c.id, count(*) OVER()::int AS total_count
        FROM contacts c WHERE ${where}
        ORDER BY ${order} LIMIT ${page.limit} OFFSET ${page.offset}
      )
      SELECT ${CONTACT_COLUMNS}, page.total_count, ${OWNER_NAME} AS owner_name, ${LAST_SEEN} AS last_seen_at,
        (SELECT i.username FROM contact_channel_identities i WHERE i.account_id=c.account_id AND i.contact_id=c.id
          AND i.channel='instagram' ORDER BY i.created_at LIMIT 1) AS instagram_username,
        EXISTS(SELECT 1 FROM contact_channel_identities i WHERE i.account_id=c.account_id AND i.contact_id=c.id AND i.channel='messenger') AS on_messenger
      FROM page JOIN contacts c ON c.id = page.id AND c.account_id = ${ctx.accountId}::uuid
      ORDER BY ${order}`);
    const total = rows[0]?.total_count ?? 0;
    return {
      contacts: rows.map((row) => {
        const contact: Record<string, unknown> = { ...row };
        delete contact.total_count;
        if (maskPhones && typeof contact.instagram_username === 'string') contact.instagram_username = maskContactIdentifier(contact.instagram_username);
        // The table shows a phone-less contact's WhatsApp username in place of the number: masked like one.
        if (maskPhones && typeof contact.wa_username === 'string') contact.wa_username = maskContactIdentifier(contact.wa_username);
        return maskContactRow(contact, maskPhones);
      }),
      total,
    };
  });
}

export type InstagramContactStatus = 'subscribed' | 'unsubscribed' | 'none';

/** Subscribed: an Instagram identity and no Instagram opt-out; unsubscribed: opted out; none: never on Instagram. */
export function instagramContactStatus(hasIdentity: boolean, optedOut: boolean): InstagramContactStatus {
  if (optedOut) return 'unsubscribed';
  return hasIdentity ? 'subscribed' : 'none';
}

/** Most contacts one status request covers (four pages of the contacts table). */
export const MAX_STATUS_IDS = 100;

/** The contacts page's Instagram status column for contacts of the caller's workspace (others are left out). */
export async function contactChannelStatus(ctx: TenantContext, ids: string[]): Promise<Record<string, InstagramContactStatus>> {
  const wanted = [...new Set(ids.map((id) => id.toLowerCase()))].filter((id) => uuid.safeParse(id).success).slice(0, MAX_STATUS_IDS);
  if (!wanted.length) return {};
  const rows = await withTenant(ctx, (tx) => tx.$queryRaw<{ id: string; has_identity: boolean; opted_out: boolean }[]>(Prisma.sql`
    SELECT c.id::text AS id, c.instagram_opted_out_at IS NOT NULL AS opted_out,
      EXISTS (SELECT 1 FROM contact_channel_identities i
        WHERE i.account_id=c.account_id AND i.contact_id=c.id AND i.channel='instagram') AS has_identity
    FROM contacts c WHERE c.account_id=${ctx.accountId}::uuid AND c.id = ANY(${wanted}::uuid[])`));
  return Object.fromEntries(rows.map((row) => [row.id, instagramContactStatus(row.has_identity, row.opted_out)]));
}

/** Contacts one transaction of a consent action changes: the rows are locked for a moment, never for the whole run. */
const CONSENT_BATCH = 2_000;

type ConsentAction = 'opt_in' | 'opt_out' | 'block' | 'unblock';
/**
 * Who a consent action changes and how: the same columns as setWhatsAppConsent and updateContactField. One difference: an
 * opt-in for many clears only an opt-out a member recorded with this switch on (opt_out_by_member_at, the same moment; any other
 * writer of opted_out_at leaves them different), and only when the customer has not written since. Before that, a STOP after a
 * member's opt-out left no mark on the contact, and its message may be gone with a deleted chat. Someone who said STOP, or came in opted out from a flow, a file
 * or the API, must not be contacted, and stays opted out until a member opens that one contact. The check reads every message of
 * the workspace, also in chats this member cannot see or that are hidden from agents (those limits are not row rules).
 */
const CONSENT_CHANGES: Record<ConsentAction, { due: Prisma.Sql; set: Prisma.Sql; kind: string; detail: Record<string, string> }> = {
  opt_in: {
    due: Prisma.sql`((c.opted_out_at IS NULL AND c.opted_in_at IS NULL) OR (c.opted_out_at IS NOT NULL AND c.opt_out_source='agent' AND c.opt_out_by_member_at=c.opted_out_at
      AND NOT EXISTS (SELECT 1 FROM conversations v JOIN messages m ON m.account_id=v.account_id AND m.conversation_id=v.id
        WHERE v.account_id=c.account_id AND v.contact_id=c.id AND m.sender_type='customer' AND m.created_at >= date_trunc('second', c.opted_out_at))))`,
    set: Prisma.sql`opted_out_at=NULL, opt_out_source=NULL, opted_in_at=now(), opt_in_source='agent'`,
    kind: 'consent_changed', detail: { channel: 'whatsapp', state: 'opted_in' },
  },
  opt_out: {
    due: Prisma.sql`c.opted_out_at IS NULL`,
    set: Prisma.sql`opted_out_at=now(), opt_out_source='agent', opt_out_by_member_at=now()`,
    kind: 'consent_changed', detail: { channel: 'whatsapp', state: 'opted_out' },
  },
  block: { due: Prisma.sql`c.blocked_at IS NULL`, set: Prisma.sql`blocked_at=now()`, kind: 'blocked', detail: {} },
  unblock: { due: Prisma.sql`c.blocked_at IS NOT NULL`, set: Prisma.sql`blocked_at=NULL`, kind: 'unblocked', detail: {} },
};
const isConsentAction = (type: BulkAction['type']): type is ConsentAction => Object.hasOwn(CONSENT_CHANGES, type);

export interface BulkResult {
  matched: number;
  changed: number;
  /** opt_in only: how many of them are still opted out, because the opt-out was not a member's, is older than the switch, or they wrote after it. */
  kept_opted_out?: number;
}

/** Too many contacts, or not the number the member was shown: nothing is changed. */
function checkMatches(matched: number, expected: number): void {
  if (matched > MAX_BULK_CONTACTS)
    throw new AudienceFilterError(`Bulk actions reach at most ${MAX_BULK_CONTACTS.toLocaleString('en')} contacts. Narrow the filter first.`);
  if (matched !== expected) throw new BulkCountChangedError(matched);
}

/** One audit row of a consent run: at its start what it was asked to do, at its end (or where it failed) what it did. */
const auditConsentRun = (tx: TenantTransaction, ctx: TenantContext, action: 'contacts.bulk_consent' | 'contacts.bulk_consent_done',
  metadata: Record<string, string | number | boolean>) => tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
    VALUES(${ctx.accountId}::uuid, ${ctx.userId || null}::uuid, ${action}, ${ctx.accountId}, ${JSON.stringify(metadata)}::jsonb)`;

/**
 * The view is read and counted once, with an audit row, before anything changes. Then each batch commits on its own with its
 * consent events (the triggers on contacts) and timeline rows. If a batch fails, the ones before it stay done and running it
 * again changes only the rest. A last audit row says how many were changed. Every batch tests the contact as it is then, so a
 * STOP that arrives in between is kept.
 */
async function bulkConsent(ctx: TenantContext, scope: BulkScope, type: ConsentAction, expected: number): Promise<BulkResult> {
  const ids = await withTenant(ctx, async (tx) => {
    const where = await scopeWhere(tx, ctx, scope, await loadPhoneMask(tx, ctx));
    const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT c.id::text FROM contacts c WHERE ${where} ORDER BY c.id LIMIT ${MAX_BULK_CONTACTS + 1}`);
    checkMatches(rows.length, expected);
    await auditConsentRun(tx, ctx, 'contacts.bulk_consent', { change: type, matched: rows.length });
    return rows.map((row) => row.id);
  });
  const change = CONSENT_CHANGES[type];
  let changed = 0, kept = 0;
  const finish = (complete: boolean) => withTenant(ctx, (tx) => auditConsentRun(tx, ctx, 'contacts.bulk_consent_done',
    { change: type, matched: ids.length, changed, ...(type === 'opt_in' ? { kept_opted_out: kept } : {}), complete }));
  try {
    for (let i = 0; i < ids.length; i += CONSENT_BATCH) {
      const batch = ids.slice(i, i + CONSENT_BATCH);
      const done = await withTenant(ctx, async (tx) => {
        // v1.2-c: a bulk action sends no contact webhooks.
        await tx.$executeRaw`SELECT set_config('app.bulk_action', 'on', true)`;
        await setConsentSource(tx, 'bulk');
        // Locked in id order, so two runs at the same time wait for each other instead of blocking each other for good. The ids go
        // in as arrays: right after a big import the planner still expects a handful of contacts, and a join would then read the
        // whole workspace once per contact.
        const due = (await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT c.id::text FROM contacts c WHERE c.account_id=${ctx.accountId}::uuid AND c.id = ANY(${batch}::uuid[]) AND ${change.due}
          ORDER BY c.id FOR UPDATE OF c`)).map((row) => row.id);
        if (due.length) {
          await tx.$executeRaw(Prisma.sql`UPDATE contacts SET ${change.set}, updated_at=now()
            WHERE account_id=${ctx.accountId}::uuid AND id = ANY(${due}::uuid[])`);
          await tx.$executeRaw`INSERT INTO contact_activity(account_id, contact_id, actor_id, kind, detail)
            SELECT ${ctx.accountId}::uuid, id, ${ctx.userId || null}::uuid, ${change.kind}, ${JSON.stringify(change.detail)}::jsonb
            FROM unnest(${due}::uuid[]) AS id`;
        }
        if (type !== 'opt_in') return { changed: due.length, kept: 0 };
        const [left] = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
          SELECT count(*)::int AS n FROM contacts c WHERE c.account_id=${ctx.accountId}::uuid AND c.opted_out_at IS NOT NULL
            AND c.id = ANY(${batch}::uuid[])`);
        return { changed: due.length, kept: left.n };
      });
      changed += done.changed;
      kept += done.kept;
    }
  } catch (error) {
    // What the earlier batches did stays; the failure itself is what the member hears about.
    await finish(false).catch(() => console.error('[bulk-consent] the end of a failed run was not audited'));
    throw error;
  }
  // Everything is done: a failed last row must not read as a failed run.
  await finish(true).catch(() => console.error('[bulk-consent] the end of a finished run was not audited'));
  return { matched: ids.length, changed, ...(type === 'opt_in' ? { kept_opted_out: kept } : {}) };
}

export async function bulkContactAction(ctx: TenantContext, input: unknown): Promise<BulkResult> {
  const parsed = bulkSchema.safeParse(input);
  if (!parsed.success) throw new AudienceFilterError(parsed.error.issues[0]?.message ?? 'Invalid request');
  const { scope, action, expected } = parsed.data;
  await requireLeadAccess(ctx, scope);
  if (isConsentAction(action.type)) {
    // Off: the same answer as an action this server does not know.
    if (!contactBulkConsentEnabled()) throw new AudienceFilterError('Invalid input');
    return bulkConsent(ctx, scope, action.type, expected);
  }

  return withTenant(ctx, async (tx) => {
    // v1.2-c: a bulk action sends no contact webhooks.
    await tx.$executeRaw`SELECT set_config('app.bulk_action', 'on', true)`;
    const where = await scopeWhere(tx, ctx, scope, await loadPhoneMask(tx, ctx));

    // Lock the matching rows so the count and the action see the same set.
    const ids = (await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT c.id::text FROM contacts c WHERE ${where} LIMIT ${MAX_BULK_CONTACTS + 1} FOR UPDATE OF c`)).map((row) => row.id);
    checkMatches(ids.length, expected);
    const matching = Prisma.sql`SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)`;

    let changed = 0;
    switch (action.type) {
      case 'add_to_list':
      case 'remove_from_list': {
        if (!await lockListForChange(tx, ctx.accountId, action.listId)) throw new AudienceNotFoundError('List not found');
        changed = action.type === 'add_to_list'
          ? await tx.$executeRaw(Prisma.sql`
              INSERT INTO contact_list_members(account_id,list_id,contact_id)
              SELECT ${ctx.accountId}::uuid, ${action.listId}::uuid, id FROM (${matching}) m(id)
              ON CONFLICT DO NOTHING`)
          : await tx.$executeRaw(Prisma.sql`
              DELETE FROM contact_list_members WHERE account_id=${ctx.accountId}::uuid AND list_id=${action.listId}::uuid
                AND contact_id IN (${matching})`);
        await tx.$executeRaw`UPDATE contact_lists SET updated_at=now() WHERE id=${action.listId}::uuid`;
        break;
      }
      case 'add_tag': {
        const tag = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM tags WHERE account_id=${ctx.accountId}::uuid AND id=${action.tagId}::uuid`;
        if (!tag[0]) throw new AudienceNotFoundError('Tag not found');
        // Like CSV import, a bulk tag does not run tag_added automations: one
        // click must not start an automation for thousands of contacts.
        changed = await tx.$executeRaw(Prisma.sql`
          INSERT INTO contact_tags(account_id,contact_id,tag_id)
          SELECT ${ctx.accountId}::uuid, id, ${action.tagId}::uuid FROM (${matching}) m(id)
          ON CONFLICT (contact_id, tag_id) DO NOTHING`);
        // Sequences set to "Exit when tagged" with this tag stop for these contacts (no automations start).
        await exitSequencesFor(tx, { accountId: ctx.accountId, contactId: ids, reason: 'tagged', tagId: action.tagId });
        break;
      }
      case 'delete':
        changed = await tx.$executeRaw(Prisma.sql`
          DELETE FROM contacts WHERE account_id=${ctx.accountId}::uuid AND id IN (${matching})`);
        break;
      case 'remove_tag': {
        const tag = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM tags WHERE account_id=${ctx.accountId}::uuid AND id=${action.tagId}::uuid`;
        if (!tag[0]) throw new AudienceNotFoundError('Tag not found');
        changed = await tx.$executeRaw(Prisma.sql`
          DELETE FROM contact_tags WHERE account_id=${ctx.accountId}::uuid AND tag_id=${action.tagId}::uuid
            AND contact_id IN (${matching})`);
        break;
      }
      case 'unsubscribe_instagram':
        // Instagram only, like an Instagram STOP (channel-consent.ts): the contact-wide
        // opted_out_at (WhatsApp) is untouched. Already unsubscribed contacts keep their time.
        await setConsentSource(tx, 'bulk');
        changed = await tx.$executeRaw(Prisma.sql`
          UPDATE contacts SET instagram_opted_out_at=now(), updated_at=now()
          WHERE account_id=${ctx.accountId}::uuid AND instagram_opted_out_at IS NULL AND id IN (${matching})`);
        break;
      case 'pause_automations': {
        // The contacts' conversations the member may see (agent visibility), with who
        // paused and until when (the columns automation-pause.ts and bot-pause.ts read).
        // Without the explicit-pause mark, conversations_pause_reset clears the until and author.
        await markExplicitPause(tx);
        const until = action.minutes === null ? Prisma.sql`NULL::timestamptz` : Prisma.sql`now() + make_interval(mins => ${action.minutes}::int)`;
        changed = await tx.$executeRaw(Prisma.sql`
          UPDATE conversations v SET bot_paused=true, bot_paused_until=${until}, bot_paused_by=${ctx.userId || null}::uuid
          WHERE v.account_id=${ctx.accountId}::uuid AND v.contact_id IN (${matching})
            AND ${Prisma.raw(conversationVisibleSql('v'))}`);
        break;
      }
      case 'set_field': {
        const field = await tx.$queryRaw<{ id: string; field_type: string; field_options: unknown }[]>`
          SELECT id, field_type, field_options FROM custom_fields WHERE account_id=${ctx.accountId}::uuid AND id=${action.fieldId}::uuid`;
        if (!field[0]) throw new AudienceNotFoundError('Custom field not found');
        // A number, date or choice field only takes a value of its type (custom-field-types.ts).
        const typed = normalizeFieldValue(field[0], action.value);
        if (!typed.ok || !typed.value) throw new AudienceFilterError(`This value does not fit the field (${typed.ok ? 'empty' : typed.problem.replace(/_/g, ' ')})`);
        changed = await tx.$executeRaw(Prisma.sql`
          INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value)
          SELECT ${ctx.accountId}::uuid, id, ${action.fieldId}::uuid, ${typed.value} FROM (${matching}) m(id)
          ON CONFLICT (contact_id, custom_field_id) DO UPDATE SET value=EXCLUDED.value`);
        break;
      }
      case 'assign_owner': {
        if (action.ownerId && !(await isWorkspaceMember(tx, ctx.accountId, action.ownerId)))
          throw new AudienceFilterError('The owner must be a member of this workspace');
        const updated = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          UPDATE contacts SET owner_id=${action.ownerId}::uuid, updated_at=now()
          WHERE account_id=${ctx.accountId}::uuid AND id IN (${matching}) AND owner_id IS DISTINCT FROM ${action.ownerId}::uuid
          RETURNING id::text`);
        changed = updated.length;
        // One timeline row per contact that changed (ids only).
        if (changed)
          await tx.$executeRaw`INSERT INTO contact_activity(account_id, contact_id, actor_id, kind, detail)
            SELECT ${ctx.accountId}::uuid, value::uuid, ${ctx.userId || null}::uuid, 'owner_changed', ${JSON.stringify({ owner_id: action.ownerId })}::jsonb
            FROM jsonb_array_elements_text(${JSON.stringify(updated.map((r) => r.id))}::jsonb)`;
        break;
      }
    }
    return { matched: ids.length, changed };
  });
}
