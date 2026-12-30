// v3.3-d: Instagram posts as the team makes them (routes /api/instagram/posts). Server only. scheduled-posts.ts publishes them.
//
// Members read, admins write. The row is the queue: it is stored before the browser is told "scheduled", and "publish now" is a post
// scheduled for this moment. Every change locks the row and must name the version it saw; the worker locks the same row before it
// sets a post to 'publishing', so a change or a cancel is either in time or refused. A draft may be incomplete; everything is
// checked when it is scheduled. A file belongs to one post, so a second click with the same files makes no second post.
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { hasMinRole } from '@/lib/auth/roles';
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { igPublishingEnabled } from './config';
import type { InstagramActor } from './connection';
import { InstagramError } from './errors';
import { PUBLISH_LIMITS } from './graph';
import { feedShapeFits } from './post-media';
import { publishBlock, workspacePublishBlock, type PublishBlock } from './publish-access';

export const POST_KINDS = ['picture', 'carousel', 'reel', 'story'] as const;
export type PostKind = (typeof POST_KINDS)[number];
export const POST_STATUSES = ['draft', 'scheduled', 'preparing', 'publishing', 'published', 'failed', 'needs_look', 'cancelled'] as const;
export type PostStatus = (typeof POST_STATUSES)[number];
export const POSTS_PAGE_SIZE = 25;
export const POST_MAX_DAYS_AHEAD = 90;
const DAY_MS = 86_400_000;
/** The minute somebody picked may just have begun. */
const PAST_SLACK_MS = 60_000;

export interface PostView {
  id: string;
  instagramAccountId: string;
  accountUsername: string | null;
  kind: PostKind;
  caption: string | null;
  shareToFeed: boolean;
  status: PostStatus;
  /** Sent back with every change. */
  version: number;
  scheduledAt: string | null;
  publishedAt: string | null;
  permalink: string | null;
  /** A fixed code: why it failed, needs a look, or has not started yet. */
  reasonCode: string | null;
  createdBy: { id: string; name: string | null } | null;
  createdAt: string;
  updatedAt: string;
  /** In order. Empty once the files of a finished post were deleted. */
  files: { id: string; mediaKind: 'picture' | 'video'; contentType: string; byteSize: number; width: number | null; height: number | null; altText: string | null }[];
}

export type PostErrorCode =
  | 'caption_too_long' | 'too_many_hashtags' | 'too_many_mentions' | 'caption_not_allowed' | 'alt_text_too_long' | 'alt_text_not_allowed'
  | 'file_count' | 'file_kind' | 'file_shape' | 'file_unavailable' | 'time_past' | 'time_too_far'
  | 'version_changed' | 'not_changeable' | 'not_open' | 'already_published' | 'check_failed' | PublishBlock;
const STATUS: Partial<Record<PostErrorCode, number>> = {
  file_unavailable: 409, version_changed: 409, not_changeable: 409, not_open: 409, already_published: 409,
  account_not_found: 404, account_disconnected: 409, token_invalid: 409, permission_missing: 409,
  workspace_blocked: 402, publishing_off: 503, check_failed: 502,
};
/** An expected refusal with a fixed code; `post` is the row as it is now, so the screen can show it. */
export class PostError extends Error {
  readonly status: number;
  constructor(readonly code: PostErrorCode, readonly post?: PostView) {
    super(`Post: ${code}`);
    this.name = 'PostError';
    this.status = STATUS[code] ?? 400;
  }
}

// ---------------------------------------------------------------- input

// PostgreSQL text cannot hold a NUL character.
const Text = z.string().max(20_000).refine((value) => !value.includes('\u0000'));
const Files = z.array(z.object({ id: z.uuid(), alt_text: Text.nullish() }).strict()).max(PUBLISH_LIMITS.carouselMax)
  .refine((files) => new Set(files.map((f) => f.id.toLowerCase())).size === files.length);
const Time = z.iso.datetime({ offset: true });
const content = {
  instagram_account_id: z.uuid(),
  kind: z.enum(POST_KINDS),
  caption: Text.nullish(),
  share_to_feed: z.boolean().optional(),
  files: Files.optional(),
  mode: z.enum(['now', 'schedule', 'draft']),
  scheduled_at: Time.nullish(), // null takes the time off a draft
};
export const PostCreate = z.object(content).strict().refine((v) => (v.mode === 'now' ? !v.scheduled_at : v.mode === 'draft' || !!v.scheduled_at));
const Version = z.number().int().min(1).max(2_147_483_647);
export const PostChange = z.union([
  z.object({ version: Version, status: z.literal('cancelled') }).strict(),
  z.object({ version: Version, ...z.object(content).partial().shape }).strict()
    .refine((v) => Object.keys(v).length > 1 && !(v.mode === 'now' && v.scheduled_at)),
]);
export type PostCreateInput = z.infer<typeof PostCreate>;
export type PostChangeInput = z.infer<typeof PostChange>;

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;
const HASHTAG = /[#＃][\p{L}\p{M}\p{N}_]+/gu;
const MENTION = /(?<![\p{L}\p{N}_.])@[A-Za-z0-9_][A-Za-z0-9_.]*/gu;

/** The caption to store. Meta's limits hold for drafts too, so nobody finds out at the last moment. */
function cleanCaption(kind: PostKind, caption: string | null | undefined): string | null {
  const text = caption?.trim() ? caption : null;
  if (!text) return null;
  if (kind === 'story') throw new PostError('caption_not_allowed');
  if ([...text].length > PUBLISH_LIMITS.captionChars) throw new PostError('caption_too_long');
  if (count(text, HASHTAG) > PUBLISH_LIMITS.hashtags) throw new PostError('too_many_hashtags');
  if (count(text, MENTION) > PUBLISH_LIMITS.mentions) throw new PostError('too_many_mentions');
  return text;
}

export function checkPostTime(at: Date): Date {
  const ahead = at.getTime() - Date.now();
  if (ahead < -PAST_SLACK_MS) throw new PostError('time_past');
  if (ahead > POST_MAX_DAYS_AHEAD * DAY_MS) throw new PostError('time_too_far');
  return at;
}

interface FileRow { id: string; media_kind: 'picture' | 'video'; width: number | null; height: number | null; alt_text: string | null }

/** Why these files cannot make this kind of post (null: they can). The worker asks again before it calls Meta. */
export function filesProblem(kind: PostKind, files: readonly Pick<FileRow, 'media_kind' | 'width' | 'height'>[]): 'file_count' | 'file_kind' | 'file_shape' | null {
  if (kind === 'carousel' ? files.length < PUBLISH_LIMITS.carouselMin || files.length > PUBLISH_LIMITS.carouselMax : files.length !== 1) return 'file_count';
  if ((kind === 'picture' && files[0].media_kind !== 'picture') || (kind === 'reel' && files[0].media_kind !== 'video')) return 'file_kind';
  const feed = kind === 'picture' || kind === 'carousel';
  return feed && files.some((f) => f.media_kind === 'picture' && !(f.width && f.height && feedShapeFits(f.width, f.height))) ? 'file_shape' : null;
}

// ---------------------------------------------------------------- reading

type ViewRow = Omit<PostView, 'scheduledAt' | 'publishedAt' | 'createdAt' | 'updatedAt' | 'createdBy'> & {
  scheduledAt: Date | null; publishedAt: Date | null; createdAt: Date; updatedAt: Date; makerId: string | null; makerName: string | null; total: number;
};

async function readPosts(tx: TenantTransaction, accountId: string, where: Prisma.Sql, page = 0): Promise<{ posts: PostView[]; total: number }> {
  const rows = await tx.$queryRaw<ViewRow[]>(Prisma.sql`
    SELECT p.id::text AS id, p.instagram_account_id::text AS "instagramAccountId", a.username AS "accountUsername", p.kind, p.caption,
      p.share_to_feed AS "shareToFeed", p.status, p.version, p.scheduled_at AS "scheduledAt", p.published_at AS "publishedAt", p.permalink,
      p.reason_code AS "reasonCode", p.created_at AS "createdAt", p.updated_at AS "updatedAt",
      p.created_by_user_id::text AS "makerId", maker.name AS "makerName", count(*) OVER ()::int AS total,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id', m.id, 'mediaKind', m.media_kind, 'contentType', m.content_type, 'byteSize', m.byte_size,
          'width', m.width, 'height', m.height, 'altText', m.alt_text) ORDER BY m.position)
        FROM instagram_scheduled_post_media m WHERE m.account_id=p.account_id AND m.post_id=p.id), '[]'::jsonb) AS files
    FROM instagram_scheduled_posts p
    LEFT JOIN instagram_accounts a ON a.account_id=p.account_id AND a.id=p.instagram_account_id
    LEFT JOIN LATERAL (SELECT f.full_name AS name FROM profiles f WHERE f.user_id=p.created_by_user_id LIMIT 1) maker ON true
    WHERE p.account_id=${accountId}::uuid AND ${where}
    ORDER BY p.scheduled_at DESC NULLS FIRST, p.created_at DESC, p.id
    LIMIT ${POSTS_PAGE_SIZE} OFFSET ${page * POSTS_PAGE_SIZE}`);
  return {
    total: rows[0]?.total ?? 0,
    posts: rows.map((row) => ({
      id: row.id,
      instagramAccountId: row.instagramAccountId,
      accountUsername: row.accountUsername,
      kind: row.kind,
      caption: row.caption,
      shareToFeed: row.shareToFeed,
      status: row.status,
      version: row.version,
      permalink: row.permalink,
      reasonCode: row.reasonCode,
      files: row.files,
      scheduledAt: row.scheduledAt?.toISOString() ?? null,
      publishedAt: row.publishedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      createdBy: row.makerId ? { id: row.makerId, name: row.makerName } : null,
    })),
  };
}

export async function readPost(tx: TenantTransaction, accountId: string, id: string): Promise<PostView> {
  const { posts: [post] } = await readPosts(tx, accountId, Prisma.sql`p.id=${id}::uuid`);
  if (!post) throw new InstagramError('not_found');
  return post;
}

export const getPost = (actor: InstagramActor, id: string): Promise<PostView> => withTenant(actor, (tx) => readPost(tx, actor.accountId, id));

export async function listPosts(actor: InstagramActor, filter: { instagramAccountId: string | null; statuses: PostStatus[]; page: number }) {
  const where = Prisma.sql`(${filter.instagramAccountId}::uuid IS NULL OR p.instagram_account_id=${filter.instagramAccountId}::uuid)
    AND (${filter.statuses.length === 0} OR p.status = ANY(${filter.statuses}::text[]))`;
  return withTenant(actor, async (tx) => {
    const found = await readPosts(tx, actor.accountId, where, filter.page);
    // A page past the end has no row to carry the total.
    const total = found.posts.length || !filter.page ? found.total : (await readPosts(tx, actor.accountId, where)).total;
    return { posts: found.posts, total, page: filter.page, pageSize: POSTS_PAGE_SIZE, publishingEnabled: igPublishingEnabled(actor.accountId) };
  });
}

/** One file for a member's screen, or not found. */
export async function getPostFile(actor: InstagramActor, id: string): Promise<{ contentType: string; byteSize: number }> {
  const [file] = await withTenant(actor, (tx) => tx.$queryRaw<{ content_type: string; byte_size: bigint }[]>`
    SELECT content_type, byte_size FROM instagram_scheduled_post_media WHERE account_id=${actor.accountId}::uuid AND id=${id}::uuid`);
  if (!file) throw new InstagramError('not_found');
  return { contentType: file.content_type, byteSize: Number(file.byte_size) };
}

// ---------------------------------------------------------------- writing

function requireAdmin(actor: InstagramActor): void {
  if (!hasMinRole(actor.role, 'admin')) throw new InstagramError('forbidden');
}

/** The plan, the switch, the workspace and the account; a draft only needs an account of this workspace. */
async function requireAllowed(tx: TenantTransaction, accountId: string, instagramAccountId: string, schedule: boolean): Promise<void> {
  await requireFeature(tx, accountId, 'instagram');
  const block = schedule ? await publishBlock(tx, accountId, instagramAccountId) : await workspacePublishBlock(tx, accountId);
  if (block) throw new PostError(block);
  if (schedule) return;
  const known = await tx.$queryRaw<unknown[]>`SELECT 1 FROM instagram_accounts WHERE account_id=${accountId}::uuid AND id=${instagramAccountId}::uuid`;
  if (!known.length) throw new PostError('account_not_found');
}

/**
 * Makes `files` the files of the post, whose row this transaction holds. Every file is first taken off and then put on again:
 * the guard then drops the containers Meta made of them, which belong to one Instagram account and one alt text.
 */
async function attachFiles(tx: TenantTransaction, accountId: string, postId: string, files: { id: string; alt_text?: string | null }[]): Promise<void> {
  const ids = files.map((f) => f.id);
  const rows = await tx.$queryRaw<{ id: string; media_kind: string }[]>`SELECT id::text AS id, media_kind FROM instagram_scheduled_post_media
    WHERE account_id=${accountId}::uuid AND id = ANY(${ids}::uuid[]) AND (post_id IS NULL OR post_id=${postId}::uuid) ORDER BY id FOR UPDATE`;
  if (rows.length !== files.length) throw new PostError('file_unavailable');
  await tx.$executeRaw`UPDATE instagram_scheduled_post_media SET post_id=NULL, position=NULL WHERE account_id=${accountId}::uuid AND post_id=${postId}::uuid`;
  for (const [position, file] of files.entries()) {
    const alt = file.alt_text?.trim() || null;
    if (alt && rows.find((r) => r.id === file.id.toLowerCase())?.media_kind !== 'picture') throw new PostError('alt_text_not_allowed');
    if (alt && alt.length > PUBLISH_LIMITS.altTextChars) throw new PostError('alt_text_too_long');
    await tx.$executeRaw`UPDATE instagram_scheduled_post_media SET post_id=${postId}::uuid, position=${position}, alt_text=${alt}
      WHERE account_id=${accountId}::uuid AND id=${file.id}::uuid`;
  }
}

const filesOf = (tx: TenantTransaction, accountId: string, postId: string) => tx.$queryRaw<FileRow[]>`
  SELECT id::text AS id, media_kind, width, height, alt_text FROM instagram_scheduled_post_media
  WHERE account_id=${accountId}::uuid AND post_id=${postId}::uuid ORDER BY position`;

async function requireFilesFit(tx: TenantTransaction, accountId: string, postId: string, kind: PostKind): Promise<void> {
  const problem = filesProblem(kind, await filesOf(tx, accountId, postId));
  if (problem) throw new PostError(problem);
}

export async function createPost(actor: InstagramActor, input: PostCreateInput): Promise<PostView> {
  requireAdmin(actor);
  const { accountId, userId } = actor;
  const caption = cleanCaption(input.kind, input.caption);
  const at = input.mode === 'now' ? new Date() : input.scheduled_at ? checkPostTime(new Date(input.scheduled_at)) : null;
  const schedule = input.mode !== 'draft';
  return withTenant(actor, async (tx) => {
    await requireAllowed(tx, accountId, input.instagram_account_id, schedule);
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO instagram_scheduled_posts(account_id, instagram_account_id, kind, caption, share_to_feed, scheduled_at, status, created_by_user_id)
      VALUES(${accountId}::uuid, ${input.instagram_account_id}::uuid, ${input.kind}, ${caption}, ${input.share_to_feed ?? true}, ${at},
        ${schedule ? 'scheduled' : 'draft'}, ${userId}::uuid) RETURNING id::text AS id`;
    await attachFiles(tx, accountId, row.id, input.files ?? []);
    if (schedule) await requireFilesFit(tx, accountId, row.id, input.kind);
    return readPost(tx, accountId, row.id);
  });
}

interface LockedRow { instagram_account_id: string; kind: PostKind; caption: string | null; share_to_feed: boolean; scheduled_at: Date | null; status: PostStatus; version: number }

/** Changes or cancels a post that has not reached 'publishing'. Cancelling works with the switch off too. */
export async function changePost(actor: InstagramActor, id: string, input: PostChangeInput): Promise<PostView> {
  requireAdmin(actor);
  const { accountId } = actor;
  return withTenant(actor, async (tx) => {
    // The app role sees no row to lock from 'publishing' on, so what is missing here is told apart by reading it again.
    const [row] = await tx.$queryRaw<LockedRow[]>`SELECT instagram_account_id::text AS instagram_account_id, kind, caption, share_to_feed, scheduled_at, status, version
      FROM instagram_scheduled_posts WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status IN ('draft','scheduled','preparing') FOR UPDATE`;
    if (!row) throw new PostError('not_changeable', await readPost(tx, accountId, id));
    if (row.version !== input.version) throw new PostError('version_changed', await readPost(tx, accountId, id));
    if ('status' in input) {
      await tx.$executeRaw`UPDATE instagram_scheduled_posts SET status='cancelled' WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
      return readPost(tx, accountId, id);
    }
    if (!igPublishingEnabled(accountId)) throw new InstagramError('instagram_not_enabled');

    const kind = input.kind ?? row.kind;
    const caption = cleanCaption(kind, input.caption === undefined ? row.caption : input.caption);
    const account = input.instagram_account_id ?? row.instagram_account_id;
    let at = input.scheduled_at ? checkPostTime(new Date(input.scheduled_at)) : input.scheduled_at === null ? null : row.scheduled_at;
    if (input.mode === 'now') at = new Date();
    const schedule = input.mode ? input.mode !== 'draft' : row.status !== 'draft';
    if (schedule && !at) throw new InstagramError('invalid_request');
    // A draft's old time may have passed meanwhile.
    if (schedule && at && (input.mode === 'schedule' || row.status === 'draft')) checkPostTime(at);
    await requireAllowed(tx, accountId, account, schedule);
    // The new version makes the worker throw away what it prepared of the old content.
    await tx.$executeRaw`UPDATE instagram_scheduled_posts SET instagram_account_id=${account}::uuid, kind=${kind}, caption=${caption},
      share_to_feed=${input.share_to_feed ?? row.share_to_feed}, scheduled_at=${at}, status=${schedule ? 'scheduled' : 'draft'}, version=version+1
      WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
    // A carousel item's container belongs to the account it was made for (see attachFiles).
    const files = input.files ?? (account.toLowerCase() === row.instagram_account_id ? null : await filesOf(tx, accountId, id));
    if (files) await attachFiles(tx, accountId, id, files);
    if (schedule) await requireFilesFit(tx, accountId, id, kind);
    return readPost(tx, accountId, id);
  });
}
