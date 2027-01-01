// Tracked chat links: settings storage (admin, under tenant RLS). Every change writes one audit row (ids only).
import { randomInt } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';

import type { TenantContext, TenantTransaction } from '@/lib/db/tenant';
import { eligibleMembers } from '@/lib/inbox/routing';
import { teamExists } from '@/lib/teams/teams';
import { waMeDigits } from '@/lib/whatsapp/chat-link';
import { parseLinkAssignTo, type LinkAssignTo } from './assign';
import {
  ASSIGN_MODES, CLICK_RETENTION_DAYS, CLICKS_COUNTED_MAX, CODE_ALPHABET, CODE_LENGTH, MAX_LINKS, NAME_MAX, PREFILL_MAX, qrWebLinksEnabled,
  type AssignMode, type Device,
} from './config';
import { parseChatLinkRef } from './ref';
import { isOwnLinkAddressTx } from '@/lib/commerce/link-domain';
import { webLinkUrl } from './web-url';

export type ChatLinkErrorCode = 'link_limit' | 'total_limit' | 'number_not_found' | 'tag_not_found'
  | 'member_not_found' | 'team_not_found' | 'web_address' | 'invalid';

export class ChatLinkInputError extends Error {
  constructor(readonly code: ChatLinkErrorCode) {
    super(`Chat link: ${code}`);
    this.name = 'ChatLinkInputError';
  }
}

/** An admin's live tenant identity. */
export type ChatLinkActor = TenantContext & { userId: string };

export interface ChatLinkRow {
  id: string;
  code: string;
  name: string;
  whatsapp_config_id: string | null;
  /** Digits of the number the link opens; null when the number is gone, so the link answers 404. */
  number: string | null;
  /** The web address the link opens instead of a number (backlog 299); null on a WhatsApp link. */
  web_url: string | null;
  prefill: string;
  tag_id: string | null;
  tag_name: string | null;
  /** Who gets the chats (v1.3-k); null when the link assigns nothing. */
  assign_to: LinkAssignTo | null;
  assign_mode: AssignMode;
  /** The member's name or email, or the team's name; null when they are gone. */
  assignee_label: string | null;
  /** False when the member left or may no longer have chats, or the team is gone: the routing rules decide then. */
  assignee_ok: boolean;
  archived_at: string | null;
  created_at: string;
  /** The last 90 days, at most CLICKS_COUNTED_MAX + 1 (which means "more than"). Robots are never stored. */
  clicks_90d: number;
  chats: number;
  contacts: number;
  last_click_at: string | null;
}

export interface ChatLinkDetails {
  pages: { host: string | null; path: string | null; clicks: number }[];
  devices: { device: Device; clicks: number }[];
  /** UTC days of the last 30 that have clicks. */
  days: { day: string; clicks: number }[];
}

const text = (max: number) => z.string().transform((v) => v.replaceAll('\u0000', '').trim()).pipe(z.string().max(max));
const fields = {
  name: text(NAME_MAX).pipe(z.string().min(1)),
  whatsappConfigId: z.string().uuid(),
  // A code typed into the text would be read instead of the link's own.
  prefill: text(PREFILL_MAX).refine((v) => parseChatLinkRef(v) === null),
  tagId: z.string().uuid().nullable(),
  assignTo: z.union([
    z.object({ mode: z.literal('member'), user_id: z.string().uuid() }).strict(),
    z.object({ mode: z.literal('team'), team_id: z.string().uuid() }).strict(),
  ]).nullable(),
  assignMode: z.enum(ASSIGN_MODES),
};
const createBody = z.object({
  ...fields, prefill: fields.prefill.optional(), tagId: fields.tagId.optional(), assignTo: fields.assignTo.optional(), assignMode: fields.assignMode.optional(),
}).strict();
// A web link has no number, message, tag or assignment: naming one is refused, here and in the database. Its address is checked by webAddress.
const createWebBody = z.object({ name: fields.name, webUrl: z.string() }).strict();
const updateBody = z.object({ ...fields, archived: z.boolean() }).partial().strict();
const updateWebBody = z.object({ name: fields.name, webUrl: z.string(), archived: z.boolean() }).partial().strict();

const bulkBody = z.object({
  target: z.enum(['members', 'teams']), whatsappConfigId: fields.whatsappConfigId, prefill: fields.prefill.optional(), assignMode: fields.assignMode.optional(),
}).strict();

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ChatLinkInputError('invalid');
  return parsed.data;
}

async function webAddress(tx: TenantTransaction, accountId: string, value: string): Promise<string> {
  const url = webLinkUrl(value);
  if (!url || await isOwnLinkAddressTx(tx, accountId, url)) throw new ChatLinkInputError('web_address');
  return url;
}

/** Web links (backlog 299) are left out while their switch is off. */
const shown = () => (qrWebLinksEnabled() ? Prisma.empty : Prisma.sql`AND web_url IS NULL`);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

/** Every link of a workspace, archived ones included: no more can be made, so the settings list and the CSV show them all. */
export const TOTAL_LIMIT = 1000;

/** A number removed in Settings: its row stays, disconnected and without a token (lib/whatsapp/number-admin). */
const REMOVED = Prisma.sql`(w.status='disconnected' AND w.access_token='')`;

interface LinkCounts { clicks_90d: number; chats: number; contacts: number; last_click_at: Date | null }
/** A link without its counts: what a change answers, so it never waits for a flooded link to be counted. */
export type ChatLink = Omit<ChatLinkRow, keyof LinkCounts>;
type RawLink = Omit<ChatLink, 'number' | 'archived_at' | 'created_at'> & { phone: string | null; archived_at: Date | null; created_at: Date };
const toLink = <T extends RawLink>({ phone, ...row }: T) => ({
  ...row,
  number: waMeDigits(phone),
  archived_at: row.archived_at?.toISOString() ?? null,
  created_at: row.created_at.toISOString(),
});

/** Who a link's chats go to, joined by its assign_to: the member's name or email, or the team's name. */
const ASSIGNEE = Prisma.sql`
  LEFT JOIN account_memberships am ON l.assign_to->>'mode'='member' AND am.account_id=l.account_id AND am.user_id=(l.assign_to->>'user_id')::uuid
  LEFT JOIN profiles p ON p.user_id=am.user_id
  LEFT JOIN teams tm ON l.assign_to->>'mode'='team' AND tm.account_id=l.account_id AND tm.id=(l.assign_to->>'team_id')::uuid`;
const ASSIGNEE_LABEL = Prisma.sql`COALESCE(NULLIF(btrim(p.full_name),''), p.email, tm.name)`;
const ASSIGNEE_OK = Prisma.sql`COALESCE(am.role IN ('owner','admin','agent'), tm.id IS NOT NULL)`;

const COUNTS = Prisma.sql`
  CROSS JOIN LATERAL (SELECT count(*)::int AS n, max(newest.clicked_at) AS last_at FROM (SELECT k.clicked_at FROM chat_link_clicks k
    WHERE k.account_id=l.account_id AND k.link_id=l.id AND k.clicked_at > now() - make_interval(days => ${CLICK_RETENTION_DAYS}::int)
    ORDER BY k.clicked_at DESC LIMIT ${CLICKS_COUNTED_MAX + 1}) newest) c
  CROSS JOIN LATERAL (SELECT count(DISTINCT x.conversation_id)::int AS chats, count(DISTINCT x.contact_id)::int AS contacts
    FROM chat_link_attributions x WHERE x.account_id=l.account_id AND x.link_id=l.id) a`;
const selectLinks = <T extends RawLink>(tx: TenantTransaction, accountId: string, only: Prisma.Sql, counted: boolean) => tx.$queryRaw<T[]>`
  SELECT l.id::text AS id, l.code, l.name, l.whatsapp_config_id::text AS whatsapp_config_id, CASE WHEN NOT ${REMOVED} THEN w.display_phone_number END AS phone,
    l.web_url, l.prefill, l.tag_id::text AS tag_id, t.name AS tag_name, l.assign_to, l.assign_mode,
    ${ASSIGNEE_LABEL} AS assignee_label, ${ASSIGNEE_OK} AS assignee_ok, l.archived_at, l.created_at
    ${counted ? Prisma.sql`, c.n AS clicks_90d, c.last_at AS last_click_at, a.chats, a.contacts` : Prisma.empty}
  FROM (SELECT * FROM chat_links WHERE account_id=${accountId}::uuid ${only}
    ORDER BY archived_at IS NOT NULL, created_at DESC, id LIMIT ${TOTAL_LIMIT}) l
  LEFT JOIN whatsapp_config w ON w.account_id=l.account_id AND w.id=l.whatsapp_config_id
  LEFT JOIN tags t ON t.account_id=l.account_id AND t.id=l.tag_id
  ${ASSIGNEE}
  ${counted ? COUNTS : Prisma.empty}
  ORDER BY l.archived_at IS NOT NULL, l.created_at DESC, l.id`;

/** The links in use first, newest first. The CSV writes the same rows. */
export async function listLinks(tx: TenantTransaction, accountId: string): Promise<ChatLinkRow[]> {
  return (await selectLinks<RawLink & LinkCounts>(tx, accountId, shown(), true))
    .map((row) => ({ ...toLink(row), last_click_at: row.last_click_at?.toISOString() ?? null }));
}

/** Names only, for the segment builder: every member may read it, so no counts, codes, numbers or messages. Web links bring no chats. */
export function listLinkNames(tx: TenantTransaction, accountId: string): Promise<{ id: string; name: string; archived: boolean }[]> {
  return tx.$queryRaw`SELECT id::text AS id, name, archived_at IS NOT NULL AS archived FROM chat_links
    WHERE account_id=${accountId}::uuid AND web_url IS NULL ORDER BY archived_at IS NOT NULL, created_at DESC, id LIMIT ${TOTAL_LIMIT}`;
}

async function getLink(tx: TenantTransaction, accountId: string, id: string): Promise<ChatLink | null> {
  const [row] = await selectLinks(tx, accountId, Prisma.sql`AND id=${id}::uuid`, false);
  return row ? toLink(row) : null;
}

/** Another workspace's number reads as "not found", and so does a removed one or one wa.me cannot open. */
async function assertNumber(tx: TenantTransaction, accountId: string, id: string): Promise<void> {
  const [row] = await tx.$queryRaw<{ phone: string | null }[]>`SELECT w.display_phone_number AS phone FROM whatsapp_config w
    WHERE w.account_id=${accountId}::uuid AND w.id=${id}::uuid AND NOT ${REMOVED}`;
  if (!waMeDigits(row?.phone)) throw new ChatLinkInputError('number_not_found');
}

async function assertTag(tx: TenantTransaction, accountId: string, id: string): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM tags
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND archived_at IS NULL`;
  if (!rows[0]) throw new ChatLinkInputError('tag_not_found');
}

/** An owner, admin or agent of this workspace, or one of its teams. */
async function assertAssignTarget(tx: TenantTransaction, accountId: string, target: LinkAssignTo): Promise<void> {
  if (target.mode === 'team') {
    if (!(await teamExists(tx, accountId, target.team_id))) throw new ChatLinkInputError('team_not_found');
  } else if (!(await eligibleMembers(tx, accountId, [target.user_id])).size) throw new ChatLinkInputError('member_not_found');
}

/** Held until the end of the change, so the limits count every link. */
const lockLinks = (tx: TenantTransaction, accountId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`chat_links:${accountId}`}))`;

/** Room for `using` more links in use (at most MAX_LINKS), `adding` of them new (at most TOTAL_LIMIT in all). */
async function assertRoom(tx: TenantTransaction, accountId: string, using: number, adding: number): Promise<void> {
  await lockLinks(tx, accountId);
  const [count] = await tx.$queryRaw<{ used: number; total: number }[]>`SELECT (count(*) FILTER (WHERE archived_at IS NULL))::int AS used,
      count(*)::int AS total FROM chat_links WHERE account_id=${accountId}::uuid`;
  if (count.total + adding > TOTAL_LIMIT) throw new ChatLinkInputError('total_limit');
  if (count.used + using > MAX_LINKS) throw new ChatLinkInputError('link_limit');
}

async function audit(tx: TenantTransaction, actor: ChatLinkActor, action: string, linkIds: string[], metadata: Record<string, boolean> = {}): Promise<void> {
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    SELECT ${actor.accountId}::uuid,${actor.userId}::uuid,${action},link_id,${JSON.stringify(metadata)}::jsonb FROM unnest(${linkIds}::text[]) AS link_id`;
}

const newCode = () => Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

interface NewLink { name: string; assignTo: LinkAssignTo | null }

/** Adds the links and returns their ids. Codes are unique across workspaces; a taken one is simply drawn again. */
async function insertLinks(tx: TenantTransaction, actor: ChatLinkActor, links: NewLink[],
  shared: { whatsappConfigId: string | null; webUrl?: string; prefill: string; tagId: string | null; assignMode: AssignMode }): Promise<string[]> {
  const ids: string[] = [];
  let left = links.map((link) => ({ ...link, code: newCode() }));
  for (let attempt = 0; left.length && attempt < 5; attempt++) {
    const rows = await tx.$queryRaw<{ id: string; code: string }[]>`
      INSERT INTO chat_links(account_id,code,name,whatsapp_config_id,web_url,prefill,tag_id,created_by,assign_to,assign_mode)
      SELECT ${actor.accountId}::uuid,n.code,n.name,${shared.whatsappConfigId}::uuid,${shared.webUrl ?? null},${shared.prefill},${shared.tagId}::uuid,${actor.userId}::uuid,
        n.assign_to::jsonb,${shared.assignMode}
      FROM unnest(${left.map((l) => l.code)}::text[],${left.map((l) => l.name)}::text[],
        ${left.map((l) => l.assignTo && JSON.stringify(l.assignTo))}::text[]) AS n(code,name,assign_to)
      ON CONFLICT (code) DO NOTHING RETURNING id::text AS id, code`;
    const made = new Set(rows.map((row) => row.code));
    ids.push(...rows.map((row) => row.id));
    left = left.filter((link) => !made.has(link.code)).map((link) => ({ ...link, code: newCode() }));
  }
  if (left.length) throw new Error('No free chat link code');
  await audit(tx, actor, 'chat_link.created', ids);
  return ids;
}

export async function createLink(tx: TenantTransaction, actor: ChatLinkActor, body: unknown): Promise<ChatLink> {
  const { accountId } = actor;
  if (qrWebLinksEnabled() && body !== null && typeof body === 'object' && 'webUrl' in body) {
    const { name, webUrl } = parse(createWebBody, body);
    const address = await webAddress(tx, accountId, webUrl);
    await assertRoom(tx, accountId, 1, 1);
    const [id] = await insertLinks(tx, actor, [{ name, assignTo: null }], { whatsappConfigId: null, webUrl: address, prefill: '', tagId: null, assignMode: 'if_unassigned' });
    return (await getLink(tx, accountId, id))!;
  }
  const { name, whatsappConfigId, prefill = '', tagId = null, assignMode = 'if_unassigned', ...rest } = parse(createBody, body);
  const assignTo = parseLinkAssignTo(rest.assignTo);
  await assertNumber(tx, accountId, whatsappConfigId);
  if (tagId) await assertTag(tx, accountId, tagId);
  if (assignTo) await assertAssignTarget(tx, accountId, assignTo);
  await assertRoom(tx, accountId, 1, 1);
  const [id] = await insertLinks(tx, actor, [{ name, assignTo }], { whatsappConfigId, prefill, tagId, assignMode });
  return (await getLink(tx, accountId, id))!;
}

/** A name from the database, cut to what a link's name may be (the form counts UTF-16 units). */
const asLinkName = (name: string) => name.trim().slice(0, NAME_MAX).replace(/[\uD800-\uDBFF]$/, '').trim();

/**
 * One link for every owner, admin and agent, or for every team, that has none yet that opens (in use, and its number still connected). All or nothing: over a limit
 * no link is made.
 */
export async function bulkCreateLinks(tx: TenantTransaction, actor: ChatLinkActor, body: unknown): Promise<{ created: number; skipped: number }> {
  const { accountId } = actor;
  const { target, whatsappConfigId, prefill = '', assignMode = 'if_unassigned' } = parse(bulkBody, body);
  await assertNumber(tx, accountId, whatsappConfigId);
  // Before reading who has a link, so pressing the button twice makes one link each.
  await lockLinks(tx, accountId);
  const people = target === 'members'
    ? await tx.$queryRaw<{ id: string; name: string | null }[]>`
        SELECT m.user_id::text AS id, COALESCE(NULLIF(btrim(p.full_name),''), NULLIF(split_part(p.email,'@',1),'')) AS name
        FROM account_memberships m LEFT JOIN profiles p ON p.user_id=m.user_id
        WHERE m.account_id=${accountId}::uuid AND m.role IN ('owner','admin','agent') ORDER BY name, m.user_id`
    : await tx.$queryRaw<{ id: string; name: string | null }[]>`
        SELECT id::text AS id, name FROM teams WHERE account_id=${accountId}::uuid ORDER BY lower(name), id`;
  const taken = new Set((await tx.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT COALESCE(l.assign_to->>'user_id', l.assign_to->>'team_id') AS id FROM chat_links l
    JOIN whatsapp_config w ON w.account_id=l.account_id AND w.id=l.whatsapp_config_id
    WHERE l.account_id=${accountId}::uuid AND l.archived_at IS NULL AND l.assign_to IS NOT NULL AND NOT ${REMOVED}`).map((row) => row.id));
  const links = people.filter(({ id }) => !taken.has(id)).map(({ id, name }): NewLink => ({
    name: asLinkName(name ?? '') || id.slice(0, 8),
    assignTo: target === 'members' ? { mode: 'member', user_id: id } : { mode: 'team', team_id: id },
  }));
  if (links.length) {
    await assertRoom(tx, accountId, links.length, links.length);
    await insertLinks(tx, actor, links, { whatsappConfigId, prefill, tagId: null, assignMode });
  }
  return { created: links.length, skipped: people.length - links.length };
}

/** Links in use that open: not those whose number is gone, and web links only while their switch is on. Newest first. */
async function openLinks(tx: TenantTransaction, accountId: string, only: Prisma.Sql): Promise<{ id: string; name: string; code: string }[]> {
  const rows = await tx.$queryRaw<{ id: string; name: string; code: string; phone: string | null; web_url: string | null }[]>`
    SELECT l.id::text AS id, l.name, l.code, w.display_phone_number AS phone, l.web_url FROM chat_links l
    LEFT JOIN whatsapp_config w ON w.account_id=l.account_id AND w.id=l.whatsapp_config_id AND NOT ${REMOVED}
    WHERE l.account_id=${accountId}::uuid AND l.archived_at IS NULL AND (w.id IS NOT NULL OR l.web_url IS NOT NULL) ${shown()} ${only}
    ORDER BY l.created_at DESC, l.id LIMIT ${MAX_LINKS}`;
  return rows.filter((row) => row.web_url || waMeDigits(row.phone)).map(({ id, name, code }) => ({ id, name, code }));
}

/** The links that give their chats to this member (Profile). */
export const myLinks = (tx: TenantTransaction, accountId: string, userId: string) =>
  openLinks(tx, accountId, Prisma.sql`AND l.assign_to->>'mode'='member' AND l.assign_to->>'user_id'=${userId.toLowerCase()}`);

/** The links on the printable QR sheet. */
export const printRows = (tx: TenantTransaction, accountId: string) => openLinks(tx, accountId, Prisma.empty);

export interface AssigneeRow {
  /** 'none': the links that assign nothing. */
  kind: 'member' | 'team' | 'none';
  /** Null for 'none' and for a member or team that is gone. */
  label: string | null;
  links: number;
  /** The last 90 days; at most CLICKS_COUNTED_MAX from each link, and then clicks_over is true. */
  clicks_90d: number;
  clicks_over: boolean;
  chats: number;
  contacts: number;
  /** Chats a link really gave to someone; the others were decided by the routing rules or already had an owner. */
  assigned: number;
}

/** What each person's and team's links brought, archived links included; web links, which bring no chats, are not. Counts go with who the link belongs to today. */
export function assigneeReport(tx: TenantTransaction, accountId: string): Promise<AssigneeRow[]> {
  return tx.$queryRaw<AssigneeRow[]>`
    WITH l AS (
      SELECT l.id, l.account_id, l.assign_to FROM chat_links l WHERE l.account_id=${accountId}::uuid AND l.web_url IS NULL
    ), clicks AS (
      SELECT l.assign_to, count(*)::int AS links, COALESCE(sum(LEAST(c.n, ${CLICKS_COUNTED_MAX}::int)),0)::int AS clicks, bool_or(c.n > ${CLICKS_COUNTED_MAX}::int) AS over
      FROM l CROSS JOIN LATERAL (SELECT count(*)::int AS n FROM (SELECT 1 FROM chat_link_clicks k WHERE k.account_id=l.account_id AND k.link_id=l.id
        AND k.clicked_at > now() - make_interval(days => ${CLICK_RETENTION_DAYS}::int) LIMIT ${CLICKS_COUNTED_MAX + 1}) counted) c
      GROUP BY l.assign_to
    ), came AS (
      SELECT l.assign_to, count(DISTINCT x.conversation_id)::int AS chats, count(DISTINCT x.contact_id)::int AS contacts,
        (count(DISTINCT x.conversation_id) FILTER (WHERE x.assigned_user_id IS NOT NULL))::int AS assigned
      FROM l JOIN chat_link_attributions x ON x.account_id=l.account_id AND x.link_id=l.id GROUP BY l.assign_to
    )
    SELECT COALESCE(l.assign_to->>'mode','none') AS kind, ${ASSIGNEE_LABEL} AS label, l.links, l.clicks AS clicks_90d, l.over AS clicks_over,
      COALESCE(came.chats,0) AS chats, COALESCE(came.contacts,0) AS contacts, COALESCE(came.assigned,0) AS assigned
    FROM (SELECT ${accountId}::uuid AS account_id, clicks.* FROM clicks) l
    LEFT JOIN came ON came.assign_to IS NOT DISTINCT FROM l.assign_to
    ${ASSIGNEE}
    ORDER BY l.assign_to IS NULL, chats DESC, label`;
}

/** A web link: its name, address and whether it is archived. The code, and so a printed QR code, stays the same. */
async function updateWebLink(tx: TenantTransaction, actor: ChatLinkActor, id: string, body: unknown,
  current: { name: string; web_url: string; archived_at: Date | null }): Promise<ChatLink | null> {
  const { accountId } = actor;
  const b = parse(updateWebBody, body);
  const webUrl = b.webUrl === undefined ? current.web_url : await webAddress(tx, accountId, b.webUrl);
  if (b.archived === false && current.archived_at) await assertRoom(tx, accountId, 1, 0);
  const archived = b.archived ?? current.archived_at !== null;
  await tx.$executeRaw`UPDATE chat_links SET name=${b.name ?? current.name}, web_url=${webUrl},
      archived_at=CASE WHEN ${archived}::boolean THEN COALESCE(archived_at, now()) END, updated_at=now()
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
  await audit(tx, actor, 'chat_link.updated', [id], webUrl === current.web_url ? {} : { web_address_changed: true });
  return getLink(tx, accountId, id);
}

/**
 * Changes the given settings; null when the link is not this workspace's. The code never changes, and neither does what the
 * link opens: a WhatsApp link refuses a web address, also when its number is gone, and a web link refuses a number.
 */
export async function updateLink(tx: TenantTransaction, actor: ChatLinkActor, id: string, body: unknown): Promise<ChatLink | null> {
  const { accountId } = actor;
  const [current] = await tx.$queryRaw<{ web_url: string | null; whatsapp_config_id: string | null; prefill: string; name: string; tag_id: string | null; archived_at: Date | null;
    assign_to: unknown; assign_mode: AssignMode }[]>`
    SELECT web_url, whatsapp_config_id::text AS whatsapp_config_id, prefill, name, tag_id::text AS tag_id, archived_at, assign_to, assign_mode FROM chat_links
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid ${shown()} FOR UPDATE`;
  if (!current) return null;
  if (current.web_url !== null) return updateWebLink(tx, actor, id, body, { ...current, web_url: current.web_url });
  const b = parse(updateBody, body);
  // Only a changed reference is checked, so a link whose tag was archived or whose person left since can still be renamed or archived.
  const numberId = b.whatsappConfigId ?? current.whatsapp_config_id;
  if (numberId && numberId !== current.whatsapp_config_id) await assertNumber(tx, accountId, numberId);
  const tagId = b.tagId === undefined ? current.tag_id : b.tagId;
  if (tagId && tagId !== current.tag_id) await assertTag(tx, accountId, tagId);
  const before = parseLinkAssignTo(current.assign_to);
  const assignTo = b.assignTo === undefined ? before : parseLinkAssignTo(b.assignTo);
  if (assignTo && JSON.stringify(assignTo) !== JSON.stringify(before)) await assertAssignTarget(tx, accountId, assignTo);
  if (b.archived === false && current.archived_at) await assertRoom(tx, accountId, 1, 0);
  const archived = b.archived ?? current.archived_at !== null;
  await tx.$executeRaw`UPDATE chat_links SET name=${b.name ?? current.name}, whatsapp_config_id=${numberId}::uuid,
      prefill=${b.prefill ?? current.prefill}, tag_id=${tagId}::uuid,
      assign_to=${assignTo && JSON.stringify(assignTo)}::jsonb, assign_mode=${b.assignMode ?? current.assign_mode},
      archived_at=CASE WHEN ${archived}::boolean THEN COALESCE(archived_at, now()) END, updated_at=now()
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
  await audit(tx, actor, 'chat_link.updated', [id]);
  return getLink(tx, accountId, id);
}

/** Where a link's clicks came from; null when the link is not this workspace's. */
export async function linkDetails(tx: TenantTransaction, accountId: string, id: string): Promise<ChatLinkDetails | null> {
  const found = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM chat_links WHERE account_id=${accountId}::uuid AND id=${id}::uuid ${shown()}`;
  if (!found[0]) return null;
  const counted = Prisma.sql`account_id=${accountId}::uuid AND link_id=${id}::uuid
    AND clicked_at > now() - make_interval(days => ${CLICK_RETENTION_DAYS}::int)`;
  const pages = await tx.$queryRaw<ChatLinkDetails['pages']>`SELECT host, path, count(*)::int AS clicks FROM chat_link_clicks
    WHERE ${counted} GROUP BY host, path ORDER BY clicks DESC, host, path LIMIT 10`;
  const devices = await tx.$queryRaw<ChatLinkDetails['devices']>`SELECT device, count(*)::int AS clicks FROM chat_link_clicks
    WHERE ${counted} GROUP BY device ORDER BY clicks DESC, device`;
  const days = await tx.$queryRaw<ChatLinkDetails['days']>`SELECT to_char(clicked_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day, count(*)::int AS clicks
    FROM chat_link_clicks WHERE ${counted} AND clicked_at > now() - interval '30 days' GROUP BY 1 ORDER BY 1`;
  return { pages, devices, days };
}
