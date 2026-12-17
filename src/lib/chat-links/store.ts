// Tracked chat links: settings storage (admin, under tenant RLS). Every change writes one audit row (ids only).
import { randomInt } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';

import type { TenantContext, TenantTransaction } from '@/lib/db/tenant';
import { waMeDigits } from '@/lib/whatsapp/chat-link';
import { CLICK_RETENTION_DAYS, CLICKS_COUNTED_MAX, CODE_ALPHABET, CODE_LENGTH, MAX_LINKS, NAME_MAX, PREFILL_MAX, type Device } from './config';
import { parseChatLinkRef } from './ref';

export type ChatLinkErrorCode = 'link_limit' | 'total_limit' | 'number_not_found' | 'tag_not_found' | 'invalid';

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
  prefill: string;
  tag_id: string | null;
  tag_name: string | null;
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
};
const createBody = z.object({ ...fields, prefill: fields.prefill.optional(), tagId: fields.tagId.optional() }).strict();
const updateBody = z.object({ ...fields, archived: z.boolean() }).partial().strict();

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ChatLinkInputError('invalid');
  return parsed.data;
}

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

const COUNTS = Prisma.sql`
  CROSS JOIN LATERAL (SELECT count(*)::int AS n, max(newest.clicked_at) AS last_at FROM (SELECT k.clicked_at FROM chat_link_clicks k
    WHERE k.account_id=l.account_id AND k.link_id=l.id AND k.clicked_at > now() - make_interval(days => ${CLICK_RETENTION_DAYS}::int)
    ORDER BY k.clicked_at DESC LIMIT ${CLICKS_COUNTED_MAX + 1}) newest) c
  CROSS JOIN LATERAL (SELECT count(DISTINCT x.conversation_id)::int AS chats, count(DISTINCT x.contact_id)::int AS contacts
    FROM chat_link_attributions x WHERE x.account_id=l.account_id AND x.link_id=l.id) a`;
const selectLinks = <T extends RawLink>(tx: TenantTransaction, accountId: string, only: Prisma.Sql, counted: boolean) => tx.$queryRaw<T[]>`
  SELECT l.id::text AS id, l.code, l.name, l.whatsapp_config_id::text AS whatsapp_config_id, CASE WHEN NOT ${REMOVED} THEN w.display_phone_number END AS phone,
    l.prefill, l.tag_id::text AS tag_id, t.name AS tag_name, l.archived_at, l.created_at
    ${counted ? Prisma.sql`, c.n AS clicks_90d, c.last_at AS last_click_at, a.chats, a.contacts` : Prisma.empty}
  FROM (SELECT * FROM chat_links WHERE account_id=${accountId}::uuid ${only}
    ORDER BY archived_at IS NOT NULL, created_at DESC, id LIMIT ${TOTAL_LIMIT}) l
  LEFT JOIN whatsapp_config w ON w.account_id=l.account_id AND w.id=l.whatsapp_config_id
  LEFT JOIN tags t ON t.account_id=l.account_id AND t.id=l.tag_id
  ${counted ? COUNTS : Prisma.empty}
  ORDER BY l.archived_at IS NOT NULL, l.created_at DESC, l.id`;

/** The links in use first, newest first. The CSV writes the same rows. */
export async function listLinks(tx: TenantTransaction, accountId: string): Promise<ChatLinkRow[]> {
  return (await selectLinks<RawLink & LinkCounts>(tx, accountId, Prisma.empty, true))
    .map((row) => ({ ...toLink(row), last_click_at: row.last_click_at?.toISOString() ?? null }));
}

/** Names only, for the segment builder: every member may read it, so no counts, codes, numbers or messages. */
export function listLinkNames(tx: TenantTransaction, accountId: string): Promise<{ id: string; name: string; archived: boolean }[]> {
  return tx.$queryRaw`SELECT id::text AS id, name, archived_at IS NOT NULL AS archived FROM chat_links
    WHERE account_id=${accountId}::uuid ORDER BY archived_at IS NOT NULL, created_at DESC, id LIMIT ${TOTAL_LIMIT}`;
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

/** At most MAX_LINKS links in use and, for a new one, TOTAL_LIMIT in all, counted under a lock held until the end of the change. */
async function assertRoom(tx: TenantTransaction, accountId: string, adding: boolean): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`chat_links:${accountId}`}))`;
  const [count] = await tx.$queryRaw<{ used: number; total: number }[]>`SELECT (count(*) FILTER (WHERE archived_at IS NULL))::int AS used,
      count(*)::int AS total FROM chat_links WHERE account_id=${accountId}::uuid`;
  if (adding && count.total >= TOTAL_LIMIT) throw new ChatLinkInputError('total_limit');
  if (count.used >= MAX_LINKS) throw new ChatLinkInputError('link_limit');
}

async function audit(tx: TenantTransaction, actor: ChatLinkActor, action: string, linkId: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
    VALUES(${actor.accountId}::uuid,${actor.userId}::uuid,${action},${linkId},'{}'::jsonb)`;
}

const newCode = () => Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

export async function createLink(tx: TenantTransaction, actor: ChatLinkActor, body: unknown): Promise<ChatLink> {
  const { accountId } = actor;
  const { name, whatsappConfigId, prefill = '', tagId = null } = parse(createBody, body);
  await assertNumber(tx, accountId, whatsappConfigId);
  if (tagId) await assertTag(tx, accountId, tagId);
  await assertRoom(tx, accountId, true);
  // Codes are unique across workspaces; a taken one is simply drawn again.
  for (let attempt = 0; attempt < 5; attempt++) {
    const [row] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO chat_links(account_id,code,name,whatsapp_config_id,prefill,tag_id,created_by)
      VALUES(${accountId}::uuid,${newCode()},${name},${whatsappConfigId}::uuid,${prefill},${tagId}::uuid,${actor.userId}::uuid)
      ON CONFLICT (code) DO NOTHING RETURNING id::text AS id`;
    if (!row) continue;
    await audit(tx, actor, 'chat_link.created', row.id);
    return (await getLink(tx, accountId, row.id))!;
  }
  throw new Error('No free chat link code');
}

/** Changes the given settings; null when the link is not this workspace's. The code never changes. */
export async function updateLink(tx: TenantTransaction, actor: ChatLinkActor, id: string, body: unknown): Promise<ChatLink | null> {
  const { accountId } = actor;
  const b = parse(updateBody, body);
  const [current] = await tx.$queryRaw<{ whatsapp_config_id: string | null; prefill: string; name: string; tag_id: string | null; archived_at: Date | null }[]>`
    SELECT whatsapp_config_id::text AS whatsapp_config_id, prefill, name, tag_id::text AS tag_id, archived_at FROM chat_links
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid FOR UPDATE`;
  if (!current) return null;
  // Only a changed reference is checked, so a link whose tag was archived since can still be renamed or archived.
  const numberId = b.whatsappConfigId ?? current.whatsapp_config_id;
  if (numberId && numberId !== current.whatsapp_config_id) await assertNumber(tx, accountId, numberId);
  const tagId = b.tagId === undefined ? current.tag_id : b.tagId;
  if (tagId && tagId !== current.tag_id) await assertTag(tx, accountId, tagId);
  if (b.archived === false && current.archived_at) await assertRoom(tx, accountId, false);
  const archived = b.archived ?? current.archived_at !== null;
  await tx.$executeRaw`UPDATE chat_links SET name=${b.name ?? current.name}, whatsapp_config_id=${numberId}::uuid,
      prefill=${b.prefill ?? current.prefill}, tag_id=${tagId}::uuid,
      archived_at=CASE WHEN ${archived}::boolean THEN COALESCE(archived_at, now()) END, updated_at=now()
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
  await audit(tx, actor, 'chat_link.updated', id);
  return getLink(tx, accountId, id);
}

/** Where a link's clicks came from; null when the link is not this workspace's. */
export async function linkDetails(tx: TenantTransaction, accountId: string, id: string): Promise<ChatLinkDetails | null> {
  const found = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM chat_links WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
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
