// ============================================================
// Media library: files an agent uploaded for reuse in the inbox.
// Rows live in media_objects (in_library = true) under the chat-media
// bucket; the bytes stay behind the private /api/media/object proxy.
//
// Deleting respects retention. A file that a message sent in the last
// MEDIA_REFERENCE_DAYS days, a template, flow, automation, quick reply,
// product, form, web form, an AI agent's list of files (v1.5-e, whatever its switch
// says) or a queued/running campaign dispatch still points at is
// only hidden from the library; its object stays so those sends keep
// working. Anything else is removed.
// ============================================================

import { Prisma } from '@prisma/client';

import { areaRole, type RoleHolder } from '@/lib/auth/custom-roles';
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import type { Area } from '@/lib/auth/route-areas';
import type { TenantTransaction } from '@/lib/db/tenant';
import { getEntitlements } from '@/lib/billing/entitlements';
import { mediaObjectUrl } from '@/lib/storage/client';
import { SHOP_FONT_FOLDER } from '@/lib/storage/policy';
import { REPLAY_WINDOW_MS } from '@/lib/flows/replay';
import { webFormsEnabled } from '@/lib/web-forms/config';

export const MEDIA_LIBRARY_BUCKET = 'chat-media';
export const MEDIA_LIBRARY_SUBFOLDER = 'library';
/** Files uploaded through POST /api/v1/media (src/lib/api/v1/media.ts). */
export const API_MEDIA_SUBFOLDER = 'api';
export const MEDIA_LIBRARY_KINDS = ['image', 'video', 'audio', 'document'] as const;
export type MediaKind = (typeof MEDIA_LIBRARY_KINDS)[number];
/** A message sent within this many days keeps its media from being deleted. */
export const MEDIA_REFERENCE_DAYS = 30;
export const MEDIA_LIBRARY_PAGE_SIZE = 30;
export const MEDIA_LIBRARY_MAX_PAGE_SIZE = 100;
export const MEDIA_FILENAME_MAX = 200;
export const MEDIA_SEARCH_MAX = 100;

export type MediaReferenceSource = 'message' | 'template' | 'flow' | 'automation' | 'quick_reply' | 'product' | 'form' | 'campaign' | 'sequence' | 'webchat' | 'web_form' | 'ai_agent';

export interface MediaLibraryItem {
  id: string;
  url: string;
  kind: MediaKind;
  filename: string;
  content_type: string;
  byte_size: number;
  uploaded_by: string | null;
  created_at: string;
  /** Whether the current viewer may delete it (admins, or the uploader). */
  can_delete: boolean;
}

export interface MediaLibraryPage {
  items: MediaLibraryItem[];
  next_cursor: string | null;
}

export interface MediaStorageUsage {
  /** Every stored, non-deleted object in the workspace. */
  used_bytes: number;
  library_bytes: number;
  library_count: number;
  /** No plan sets a storage cap yet, so this is always null (unlimited). */
  limit_bytes: number | null;
}

export interface MediaListQuery {
  kind: MediaKind | null;
  q: string | null;
  cursor: { createdAt: string; id: string } | null;
  limit: number;
}

export interface Viewer {
  userId?: string;
  role?: AccountRole;
}

/** The areas whose screens show the library: the inbox, the shop's pictures, an AI agent's files, the website chat. */
const LIBRARY_AREAS: readonly Area[] = ['chats', 'shop', 'ai', 'channels'];

/**
 * v3.2-b: /api/media/library serves several areas, as /api/media/object does. A custom role opens it with any of them,
 * adds files with Use in one, and is an admin over other members' files only with Manage in chats. 403 without any.
 * While web forms are on, Manage in automation counts as Use here: only that level saves a web form, which may offer a file.
 */
export function forLibrary<T extends RoleHolder>(member: T): T {
  if (!member.customRole) return member;
  if (areaRole(member, 'chats') === 'admin') return { ...member, role: 'admin' };
  const roles = LIBRARY_AREAS.map((area) => areaRole(member, area)).filter((role) => role !== null);
  if (webFormsEnabled() && areaRole(member, 'automation') === 'admin') roles.push('agent');
  if (!roles.length) throw new ForbiddenError('Your role has no access to this part of the workspace');
  return { ...member, role: roles.some((role) => hasMinRole(role, 'agent')) ? 'agent' : 'viewer' };
}

export class MediaLibraryError extends Error {
  constructor(message: string, public code: string, public status = 400) {
    super(message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isMediaId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

export function mediaKindOf(contentType: string): MediaKind {
  const type = contentType.split(';')[0].trim().toLowerCase();
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  return 'document';
}

// The cursor keeps PostgreSQL's own microsecond timestamp text; a JS Date
// would round to milliseconds and skip rows created in the same millisecond.
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:\d{2})?|Z)?$/;

export function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}|${id}`, 'utf8').toString('base64url');
}

export function decodeCursor(value: string): { createdAt: string; id: string } | null {
  if (!value || value.length > 200) return null;
  const [createdAt, id, extra] = Buffer.from(value, 'base64url').toString('utf8').split('|');
  return extra === undefined && CURSOR_TIME.test(createdAt ?? '') && isMediaId(id) ? { createdAt, id } : null;
}

export function parseListQuery(params: URLSearchParams): MediaListQuery {
  const kind = params.get('kind');
  if (kind && !(MEDIA_LIBRARY_KINDS as readonly string[]).includes(kind)) throw new MediaLibraryError('Unknown media kind', 'invalid_kind');
  const rawCursor = params.get('cursor');
  const cursor = rawCursor ? decodeCursor(rawCursor) : null;
  if (rawCursor && !cursor) throw new MediaLibraryError('Invalid cursor', 'invalid_cursor');
  const rawLimit = params.get('limit');
  const limit = rawLimit === null ? MEDIA_LIBRARY_PAGE_SIZE : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MEDIA_LIBRARY_MAX_PAGE_SIZE) throw new MediaLibraryError('Invalid page size', 'invalid_limit');
  const q = (params.get('q') ?? '').trim().slice(0, MEDIA_SEARCH_MAX);
  return { kind: (kind as MediaKind) || null, q: q || null, cursor, limit };
}

/** A display name for the stored file: path segments and control characters removed, length capped. */
export function cleanFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const clean = base.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, MEDIA_FILENAME_MAX);
  return clean || 'file';
}

export function canDeleteMedia(viewer: Viewer, uploadedBy: string | null): boolean {
  if (!viewer.role || !hasMinRole(viewer.role, 'agent')) return false;
  return hasMinRole(viewer.role, 'admin') || (!!viewer.userId && viewer.userId === uploadedBy);
}

interface MediaRow {
  id: string;
  bucket: string;
  object_key: string;
  content_type: string;
  byte_size: bigint | number;
  original_name: string | null;
  uploaded_by: string | null;
  created_at: Date;
  cursor_at?: string;
}

function toItem(row: MediaRow, viewer: Viewer): MediaLibraryItem {
  return {
    id: row.id,
    url: mediaObjectUrl(row.bucket, row.object_key),
    kind: mediaKindOf(row.content_type),
    filename: row.original_name || row.object_key.split('/').pop() || 'file',
    content_type: row.content_type,
    byte_size: Number(row.byte_size),
    uploaded_by: row.uploaded_by,
    created_at: row.created_at.toISOString(),
    can_delete: canDeleteMedia(viewer, row.uploaded_by),
  };
}

const KIND_FILTER: Record<MediaKind, Prisma.Sql> = {
  image: Prisma.sql`AND content_type LIKE 'image/%'`,
  video: Prisma.sql`AND content_type LIKE 'video/%'`,
  audio: Prisma.sql`AND content_type LIKE 'audio/%'`,
  document: Prisma.sql`AND content_type NOT LIKE 'image/%' AND content_type NOT LIKE 'video/%' AND content_type NOT LIKE 'audio/%'`,
};

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Newest first, keyset-paginated on (created_at, id). */
export async function listLibraryMedia(tx: TenantTransaction, accountId: string, query: MediaListQuery, viewer: Viewer): Promise<MediaLibraryPage> {
  const rows = await tx.$queryRaw<MediaRow[]>`
    SELECT id, bucket, object_key, content_type, byte_size, original_name, uploaded_by, created_at,
      to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
    FROM media_objects
    WHERE account_id=${accountId}::uuid AND in_library AND deleted_at IS NULL
      ${query.kind ? KIND_FILTER[query.kind] : Prisma.empty}
      ${query.q ? Prisma.sql`AND original_name ILIKE ${`%${escapeLike(query.q)}%`}` : Prisma.empty}
      ${query.cursor ? Prisma.sql`AND (created_at, id) < (${query.cursor.createdAt}::timestamptz, ${query.cursor.id}::uuid)` : Prisma.empty}
    ORDER BY created_at DESC, id DESC
    LIMIT ${query.limit + 1}`;
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((row) => toItem(row, viewer)),
    next_cursor: rows.length > query.limit && last?.cursor_at ? encodeCursor(last.cursor_at, last.id) : null,
  };
}

/**
 * Library items by id, for a record that is about to point at them. Files of another workspace, deleted files and files
 * outside the library are left out. The rows stay locked against a delete until the transaction ends.
 */
export async function lockLibraryMedia(tx: TenantTransaction, accountId: string, ids: string[], viewer: Viewer): Promise<MediaLibraryItem[]> {
  const rows = await tx.$queryRaw<MediaRow[]>`
    SELECT id, bucket, object_key, content_type, byte_size, original_name, uploaded_by, created_at FROM media_objects
    WHERE account_id=${accountId}::uuid AND bucket=${MEDIA_LIBRARY_BUCKET} AND id = ANY(${ids}::uuid[]) AND in_library AND deleted_at IS NULL
    ORDER BY id FOR SHARE`;
  return rows.map((row) => toItem(row, viewer));
}

/** Marks an object this request just stored as a library item and records its display name. */
export async function addToLibrary(tx: TenantTransaction, accountId: string, objectKey: string, filename: string, viewer: Viewer): Promise<MediaLibraryItem> {
  const rows = await tx.$queryRaw<MediaRow[]>`
    UPDATE media_objects SET in_library=true, original_name=${cleanFilename(filename)}
    WHERE account_id=${accountId}::uuid AND bucket=${MEDIA_LIBRARY_BUCKET} AND object_key=${objectKey} AND deleted_at IS NULL
    RETURNING id, bucket, object_key, content_type, byte_size, original_name, uploaded_by, created_at`;
  if (!rows[0]) throw new MediaLibraryError('Media not found', 'not_found', 404);
  return toItem(rows[0], viewer);
}

export async function getStorageUsage(tx: TenantTransaction, accountId: string): Promise<MediaStorageUsage> {
  const rows = await tx.$queryRaw<{ used: bigint | null; library: bigint | null; count: bigint }[]>`
    SELECT COALESCE(SUM(byte_size),0) AS used,
      COALESCE(SUM(byte_size) FILTER (WHERE in_library),0) AS library,
      COUNT(*) FILTER (WHERE in_library) AS count
    FROM media_objects WHERE account_id=${accountId}::uuid AND deleted_at IS NULL`;
  const row = rows[0];
  // The plan's media storage (null = unlimited).
  const limit = (await getEntitlements(tx, accountId)).limits.storage_bytes;
  return { used_bytes: Number(row?.used ?? 0), library_bytes: Number(row?.library ?? 0), library_count: Number(row?.count ?? 0), limit_bytes: limit };
}

/**
 * Which kinds of record still point at this object. A reference is any
 * stored text containing the object's proxy URL or its raw key, so an
 * absolute URL or a JSON config that embeds either one is found too.
 * Another member's private quick reply is not seen here (row-level security):
 * it never keeps a file, and nobody learns that it exists.
 * `messages` false leaves the (slow) scan of the messages out, for a caller that looked them up itself.
 */
export async function findMediaReferences(tx: TenantTransaction, accountId: string, bucket: string, objectKey: string, now = new Date(), messages = true): Promise<MediaReferenceSource[]> {
  const url = mediaObjectUrl(bucket, objectKey);
  const since = new Date(now.getTime() - MEDIA_REFERENCE_DAYS * 86_400_000);
  // A failed run can be replayed for REPLAY_WINDOW_MS, re-sending its version's media.
  const replaySince = new Date(now.getTime() - REPLAY_WINDOW_MS);
  const has = (column: Prisma.Sql) => Prisma.sql`(strpos(COALESCE(${column},''), ${url}) > 0 OR strpos(COALESCE(${column},''), ${objectKey}) > 0)`;
  const inMessages = messages ? Prisma.sql`SELECT 'message' AS source WHERE EXISTS (SELECT 1 FROM messages WHERE account_id=${accountId}::uuid AND created_at >= ${since}
      AND (${has(Prisma.sql`media_url`)} OR ${has(Prisma.sql`interactive_payload::text`)}))
    UNION ALL` : Prisma.empty;
  const rows = await tx.$queryRaw<{ source: MediaReferenceSource }[]>`
    ${inMessages} SELECT 'template' AS source WHERE EXISTS (SELECT 1 FROM message_templates WHERE account_id=${accountId}::uuid
      AND (${has(Prisma.sql`header_media_url`)} OR ${has(Prisma.sql`cards::text`)}))
    UNION ALL SELECT 'flow' WHERE EXISTS (SELECT 1 FROM flow_nodes WHERE account_id=${accountId}::uuid AND ${has(Prisma.sql`config::text`)})
    -- A published version (live, pinned by a run still in progress, or by a
    -- failed run still inside the replay window) keeps sending its media
    -- after the draft drops it.
    UNION ALL SELECT 'flow' WHERE EXISTS (SELECT 1 FROM flow_versions v WHERE v.account_id=${accountId}::uuid
      AND (EXISTS (SELECT 1 FROM flows f WHERE f.account_id=v.account_id AND f.published_version_id=v.id)
        OR EXISTS (SELECT 1 FROM flow_runs r WHERE r.account_id=v.account_id AND r.flow_version_id=v.id
          AND (r.status='active' OR (r.status='failed' AND r.ended_at > ${replaySince}))))
      AND (${has(Prisma.sql`v.nodes::text`)} OR ${has(Prisma.sql`v.fallback_policy::text`)}))
    -- The picture or video of a flow's "did not understand" message.
    UNION ALL SELECT 'flow' WHERE EXISTS (SELECT 1 FROM flows WHERE account_id=${accountId}::uuid AND ${has(Prisma.sql`fallback_policy::text`)})
    -- A paused sequence or step can start again; an archived sequence is deleted for good.
    UNION ALL SELECT 'sequence' WHERE EXISTS (SELECT 1 FROM sequence_messages m JOIN sequences s ON s.account_id=m.account_id AND s.id=m.sequence_id
      WHERE m.account_id=${accountId}::uuid AND s.status<>'archived' AND (${has(Prisma.sql`m.wa_media_url`)} OR ${has(Prisma.sql`m.template_params::text`)}))
    UNION ALL SELECT 'template' WHERE EXISTS (SELECT 1 FROM instagram_message_templates WHERE account_id=${accountId}::uuid AND ${has(Prisma.sql`payload::text`)})
    UNION ALL SELECT 'automation' WHERE EXISTS (SELECT 1 FROM automation_steps WHERE account_id=${accountId}::uuid AND ${has(Prisma.sql`step_config::text`)})
    UNION ALL SELECT 'quick_reply' WHERE EXISTS (SELECT 1 FROM quick_replies WHERE account_id=${accountId}::uuid
      AND (${has(Prisma.sql`interactive_payload::text`)} OR ${has(Prisma.sql`files::text`)}))
    UNION ALL SELECT 'product' WHERE EXISTS (SELECT 1 FROM products WHERE account_id=${accountId}::uuid AND ${has(Prisma.sql`image_url`)})
    UNION ALL SELECT 'product' WHERE EXISTS (SELECT 1 FROM shop_product_images i WHERE i.account_id=${accountId}::uuid AND (${has(Prisma.sql`i.url`)}
      OR EXISTS (SELECT 1 FROM media_objects m WHERE m.account_id=i.account_id AND m.id=i.media_id AND m.bucket=${bucket} AND m.object_key=${objectKey})))
    -- The public shop names library images as media:<id> (theme, published content and the editor's draft).
    UNION ALL SELECT 'product' WHERE EXISTS (SELECT 1 FROM media_objects m JOIN shop_storefronts s ON s.account_id=m.account_id
      WHERE m.account_id=${accountId}::uuid AND m.bucket=${bucket} AND m.object_key=${objectKey}
        AND strpos(s.theme::text || s.document::text || COALESCE(s.draft::text,''), 'media:' || m.id::text) > 0)
    -- Also: named drafts, published versions that can be brought back, designs planned to go live (with the shop they bring back), articles, category, collection and link page pictures, and the link page's gallery and background video.
    UNION ALL SELECT 'product' WHERE EXISTS (SELECT 1 FROM media_objects m WHERE m.account_id=${accountId}::uuid AND m.bucket=${bucket} AND m.object_key=${objectKey} AND (
      EXISTS (SELECT 1 FROM shop_theme_drafts d WHERE d.account_id=m.account_id AND strpos(d.document::text, 'media:' || m.id::text) > 0)
      OR EXISTS (SELECT 1 FROM shop_theme_versions v WHERE v.account_id=m.account_id AND strpos(v.theme::text || v.document::text, 'media:' || m.id::text) > 0)
      OR EXISTS (SELECT 1 FROM shop_publish_plans p WHERE p.account_id=m.account_id AND p.status IN ('waiting','live')
        AND strpos(p.document::text || COALESCE(p.before::text,''), 'media:' || m.id::text) > 0)
      OR EXISTS (SELECT 1 FROM shop_posts p WHERE p.account_id=m.account_id AND strpos(COALESCE(p.image,'') || p.body, 'media:' || m.id::text) > 0)
      OR EXISTS (SELECT 1 FROM shop_categories c WHERE c.account_id=m.account_id AND c.image = 'media:' || m.id::text)
      OR EXISTS (SELECT 1 FROM shop_collections c WHERE c.account_id=m.account_id AND c.image = 'media:' || m.id::text)
      OR EXISTS (SELECT 1 FROM shop_link_page l WHERE l.account_id=m.account_id AND (l.image = 'media:' || m.id::text OR l.background_video = 'media:' || m.id::text
        OR l.gallery @> jsonb_build_array(jsonb_build_object('id', m.id::text))))))
    -- The file a digital product delivers to its buyers.
    UNION ALL SELECT 'product' WHERE EXISTS (SELECT 1 FROM media_objects m JOIN shop_products p ON p.account_id=m.account_id AND p.digital_media_id=m.id
      WHERE m.account_id=${accountId}::uuid AND m.bucket=${bucket} AND m.object_key=${objectKey})
    UNION ALL SELECT 'form' WHERE EXISTS (SELECT 1 FROM whatsapp_forms WHERE account_id=${accountId}::uuid AND ${has(Prisma.sql`definition::text`)})
    UNION ALL SELECT 'campaign' WHERE EXISTS (SELECT 1 FROM jobs WHERE tenant_id=${accountId}::uuid AND type='broadcast.dispatch'
      AND status IN ('pending','running') AND ${has(Prisma.sql`payload::text`)})
    -- A campaign's card pictures are in its own variables, its header file on its row.
    UNION ALL SELECT 'campaign' WHERE EXISTS (SELECT 1 FROM broadcasts WHERE account_id=${accountId}::uuid
      AND status IN ('scheduled','sending','paused') AND (${has(Prisma.sql`template_variables::text`)} OR ${has(Prisma.sql`header_media_url`)}))
    -- An A/B campaign keeps its header and card media per version, not in the job payload.
    UNION ALL SELECT 'campaign' WHERE EXISTS (SELECT 1 FROM broadcast_variants v JOIN broadcasts b ON b.account_id=v.account_id AND b.id=v.broadcast_id
      WHERE v.account_id=${accountId}::uuid AND b.status IN ('scheduled','sending','paused')
        AND (${has(Prisma.sql`v.header_media_url`)} OR ${has(Prisma.sql`v.template_variables::text`)}))
    -- A campaign waiting for its template keeps the chosen header file on its own row, a header per person is on the recipient, and a draft holds what was picked.
    UNION ALL SELECT 'campaign' WHERE EXISTS (SELECT 1 FROM broadcasts WHERE account_id=${accountId}::uuid AND awaiting_header_media_url IS NOT NULL
      AND status NOT IN ('sent','failed','cancelled') AND ${has(Prisma.sql`awaiting_header_media_url`)})
    UNION ALL SELECT 'campaign' WHERE EXISTS (SELECT 1 FROM broadcasts b JOIN broadcast_recipients r ON r.account_id=b.account_id AND r.broadcast_id=b.id
      WHERE b.account_id=${accountId}::uuid AND b.person_media_kind IS NOT NULL AND b.status IN ('scheduled','sending','paused') AND ${has(Prisma.sql`r.header_media_url`)})
    UNION ALL SELECT 'campaign' WHERE EXISTS (SELECT 1 FROM broadcast_drafts WHERE account_id=${accountId}::uuid
      AND (${has(Prisma.sql`state::text`)} OR ${has(Prisma.sql`csv_rows::text`)}))
    -- A website chat widget names its launcher and header pictures by id (web_widgets.appearance).
    UNION ALL SELECT 'webchat' WHERE EXISTS (SELECT 1 FROM media_objects m JOIN web_widgets w ON w.account_id=m.account_id
      WHERE m.account_id=${accountId}::uuid AND m.bucket=${bucket} AND m.object_key=${objectKey}
        AND w.deleted_at IS NULL AND strpos(w.appearance::text, m.id::text) > 0)
    -- A web form names the file its visitors may download, only while that is in the library (web-forms/after-file.ts): outside it no form holds it.
    UNION ALL SELECT 'web_form' WHERE EXISTS (SELECT 1 FROM media_objects m JOIN web_forms f ON f.account_id=m.account_id AND f.after_submit_media_id=m.id
      WHERE m.account_id=${accountId}::uuid AND m.bucket=${bucket} AND m.object_key=${objectKey} AND m.in_library AND m.deleted_at IS NULL)
    -- An AI agent may send it to customers (ai_agent_files).
    UNION ALL SELECT 'ai_agent' WHERE EXISTS (SELECT 1 FROM media_objects m JOIN ai_agent_files f ON f.account_id=m.account_id AND f.media_id=m.id
      WHERE m.account_id=${accountId}::uuid AND m.bucket=${bucket} AND m.object_key=${objectKey})`;
  return [...new Set(rows.map((row) => row.source))];
}

/** `webForms`: the names of the web forms that offered the file and now show only their message (up to 5, then '…'); absent when none did. */
export type DeleteDecision = { webForms?: string[] } & (
  | { outcome: 'hidden'; references: MediaReferenceSource[]; retained: boolean }
  | { outcome: 'remove'; bucket: string; objectKey: string });

/** For a file about to leave the library: the web forms that offer it (DeleteDecision). */
export async function webFormsOffering(tx: TenantTransaction, accountId: string, id: string): Promise<{ webForms?: string[] }> {
  const forms = await tx.$queryRaw<{ name: string }[]>`
    SELECT name FROM web_forms WHERE account_id=${accountId}::uuid AND after_submit_media_id=${id}::uuid ORDER BY name, id LIMIT 6`;
  return forms.length ? { webForms: [...forms.slice(0, 5).map((f) => f.name), ...(forms.length > 5 ? ['…'] : [])] } : {};
}

/** `webForms` for the answer of a delete: a custom role without the automation area learns that a web form changed, not which. */
export const webFormsAnswer = (member: RoleHolder, { webForms }: DeleteDecision) =>
  webForms ? { web_forms: areaRole(member, 'automation') ? webForms : [] } : {};

/**
 * Locks the library row, checks the viewer may delete it, then either hides
 * it (still referenced or under a retention date) or soft-deletes it so the
 * caller can remove the stored object after the transaction commits. A web form
 * alone does not keep the file: it stops offering it either way.
 */
export async function prepareLibraryDelete(tx: TenantTransaction, accountId: string, id: string, viewer: Viewer, now = new Date()): Promise<DeleteDecision> {
  if (!isMediaId(id)) throw new MediaLibraryError('Media not found', 'not_found', 404);
  const rows = await tx.$queryRaw<{ bucket: string; object_key: string; uploaded_by: string | null; retain_until: Date | null }[]>`
    SELECT bucket, object_key, uploaded_by, retain_until FROM media_objects
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND in_library AND deleted_at IS NULL FOR UPDATE`;
  const row = rows[0];
  if (!row) throw new MediaLibraryError('Media not found', 'not_found', 404);
  if (!canDeleteMedia(viewer, row.uploaded_by)) throw new MediaLibraryError('Only an admin or the uploader can delete this file', 'forbidden', 403);
  const references = await findMediaReferences(tx, accountId, row.bucket, row.object_key, now);
  const retained = !!row.retain_until && row.retain_until > now;
  const told = references.includes('web_form') ? await webFormsOffering(tx, accountId, id) : {};
  if (references.some((source) => source !== 'web_form') || retained) {
    await tx.$executeRaw`UPDATE media_objects SET in_library=false WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
    return { outcome: 'hidden', references, retained, ...told };
  }
  await tx.$executeRaw`UPDATE media_objects SET in_library=false, deleted_at=${now} WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
  return { outcome: 'remove', bucket: row.bucket, objectKey: row.object_key, ...told };
}

/**
 * Guard for the generic /api/media/object route, which deletes or overwrites
 * stored objects by key. It may not reach around the library's own delete
 * rules: library and mirrored inbound folders are off limits, and an existing
 * object can be changed only by an admin or its uploader, only when it is not
 * a library item, not under a retention date and not referenced by anything.
 */
export async function assertDirectObjectChange(tx: TenantTransaction, accountId: string, bucket: string, objectKey: string, viewer: Viewer,
  mode: 'write' | 'delete' = 'write', now = new Date()): Promise<void> {
  const root = `account-${accountId}/`;
  if (objectKey.startsWith(`${root}${MEDIA_LIBRARY_SUBFOLDER}/`) || objectKey.startsWith(`${root}inbound/`))
    throw new MediaLibraryError('Library and inbound media can only be changed through the media library', 'forbidden', 403);
  // The bytes of a shop's own font are checked by its own route (commerce/shop-font.ts).
  if (objectKey.startsWith(`${root}${SHOP_FONT_FOLDER}/`)) throw new MediaLibraryError('This folder belongs to the online store', 'forbidden', 403);
  const rows = await tx.$queryRaw<{ uploaded_by: string | null; in_library: boolean; retain_until: Date | null }[]>`
    SELECT uploaded_by, in_library, retain_until FROM media_objects
    WHERE account_id=${accountId}::uuid AND bucket=${bucket} AND object_key=${objectKey} AND deleted_at IS NULL FOR UPDATE`;
  const row = rows[0];
  // Files of the public API (v3.2-e) are checked by their bytes when they come in, so this address never adds or replaces one.
  if ((mode !== 'delete' || !row) && objectKey.startsWith(`${root}${API_MEDIA_SUBFOLDER}/`)) throw new MediaLibraryError('This folder belongs to the public API', 'forbidden', 403);
  if (!row) return;
  if (row.in_library) throw new MediaLibraryError('Library media can only be changed through the media library', 'forbidden', 403);
  if (!canDeleteMedia(viewer, row.uploaded_by)) throw new MediaLibraryError('Only an admin or the uploader can change this file', 'forbidden', 403);
  if (row.retain_until && row.retain_until > now) throw new MediaLibraryError('This file is retained', 'retained', 409);
  if ((await findMediaReferences(tx, accountId, bucket, objectKey, now)).length) throw new MediaLibraryError('This file is still in use', 'in_use', 409);
}
