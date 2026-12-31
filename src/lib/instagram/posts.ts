// v3.3-d: Instagram posts as the team makes them (routes /api/instagram/posts). Server only. scheduled-posts.ts publishes them.
//
// Members read, admins write. The row is the queue: it is stored before the browser is told "scheduled", and "publish now" is a post
// scheduled for this moment. Every change locks the row and must name the version it saw; the worker locks the same row before it
// sets a post to 'publishing', so a change or a cancel is either in time or refused. A draft may be incomplete; everything is
// checked when it is scheduled. A file belongs to one post, so a second click with the same files makes no second post.
//
// v3.3-e: a post can carry an auto DM (a comment automation whose trigger waits with a caption code; the code is only the key of the
// link and is never put in the caption) and a first comment. The automation is turned on and off as always, never from here.
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { hasMinRole } from '@/lib/auth/roles';
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { effectiveTriggers } from '@/lib/flows/flow-triggers';
import { CAPTION_CODE_PATTERN } from '@/lib/flows/types';
import { igPublishingEnabled } from './config';
import { isUniqueViolation, type InstagramActor } from './connection';
import { InstagramError } from './errors';
import { PUBLISH_LIMITS } from './graph';
import { INSTAGRAM_LIMITS } from './graph-limits';
import { feedShapeFits } from './post-media';
import { publishBlock, workspacePublishBlock, type PublishBlock } from './publish-access';

export const POST_KINDS = ['picture', 'carousel', 'reel', 'story'] as const;
export type PostKind = (typeof POST_KINDS)[number];
export const POST_STATUSES = ['draft', 'scheduled', 'preparing', 'publishing', 'published', 'failed', 'needs_look', 'cancelled'] as const;
export type PostStatus = (typeof POST_STATUSES)[number];
export const POSTS_PAGE_SIZE = 25;
/** For the calendar: a range of days is asked for as a whole. */
export const POSTS_RANGE_PAGE_SIZE = 100;
export const POSTS_RANGE_MAX_DAYS = 62;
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
  /** v3.3-e: `flowId` is null once the automation was deleted. `live`: turned on with this code. `linked`: it listens to this post, which is published. */
  autoDm: { flowId: string | null; flowName: string | null; code: string; live: boolean; linked: boolean } | null;
  /** v3.3-e: 'none' until the post is published. 'failed' with 'not_sent': its job gave up before anything was sent. */
  firstComment: { text: string; status: FirstCommentStatus; reasonCode: string | null } | null;
}
export type FirstCommentStatus = 'none' | 'waiting' | 'posted' | 'failed' | 'unknown';

export type PostErrorCode =
  | 'caption_too_long' | 'too_many_hashtags' | 'too_many_mentions' | 'caption_not_allowed' | 'alt_text_too_long' | 'alt_text_not_allowed'
  | 'file_count' | 'file_kind' | 'file_shape' | 'file_unavailable' | 'time_past' | 'time_too_far'
  | 'first_comment_too_long' | 'first_comment_not_allowed' | 'auto_dm_not_allowed'
  | 'automation_not_found' | 'automation_not_waiting' | 'automation_other_account' | 'automation_taken'
  | 'version_changed' | 'not_changeable' | 'not_open' | 'already_published' | 'check_failed' | PublishBlock;
const STATUS: Partial<Record<PostErrorCode, number>> = {
  file_unavailable: 409, version_changed: 409, not_changeable: 409, not_open: 409, already_published: 409,
  account_not_found: 404, account_disconnected: 409, token_invalid: 409, permission_missing: 409,
  automation_not_found: 404, automation_not_waiting: 409, automation_other_account: 409, automation_taken: 409,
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
  // null takes it off
  auto_dm: z.object({ flow_id: z.uuid(), code: z.string().regex(CAPTION_CODE_PATTERN) }).strict().nullish(),
  first_comment: Text.nullish(),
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

/** The text of the first comment to store. */
function cleanFirstComment(kind: PostKind, value: string | null | undefined): string | null {
  const text = value?.trim();
  if (!text) return null;
  if (kind === 'story') throw new PostError('first_comment_not_allowed');
  if ([...text].length > INSTAGRAM_LIMITS.commentReplyChars) throw new PostError('first_comment_too_long');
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

type ViewRow = Omit<PostView, 'scheduledAt' | 'publishedAt' | 'createdAt' | 'updatedAt' | 'createdBy' | 'autoDm' | 'firstComment'> & {
  flowId: string | null; flowName: string | null; code: string | null; live: boolean | null; linked: boolean; comment: string | null; commentStatus: FirstCommentStatus; commentReason: string | null;
  scheduledAt: Date | null; publishedAt: Date | null; createdAt: Date; updatedAt: Date; makerId: string | null; makerName: string | null; total: number;
};

async function readPosts(tx: TenantTransaction, accountId: string, where: Prisma.Sql, page = 0, pageSize = POSTS_PAGE_SIZE): Promise<{ posts: PostView[]; total: number }> {
  const rows = await tx.$queryRaw<ViewRow[]>(Prisma.sql`
    SELECT p.id::text AS id, p.instagram_account_id::text AS "instagramAccountId", a.username AS "accountUsername", p.kind, p.caption,
      p.share_to_feed AS "shareToFeed", p.status, p.version, p.scheduled_at AS "scheduledAt", p.published_at AS "publishedAt", p.permalink,
      p.reason_code AS "reasonCode", p.created_at AS "createdAt", p.updated_at AS "updatedAt",
      f.id::text AS "flowId", f.name AS "flowName", p.automation_code AS code,
      f.status='active' AND EXISTS (SELECT 1 FROM flow_versions v WHERE v.account_id=f.account_id AND v.flow_id=f.id AND v.id=f.published_version_id AND (
        (v.trigger_type='ig_comment' AND v.trigger_config @> jsonb_build_object('post_scope','caption_code','caption_code',p.automation_code))
        OR v.extra_triggers @> jsonb_build_array(jsonb_build_object('trigger_type','ig_comment','config',jsonb_build_object('post_scope','caption_code','caption_code',p.automation_code))))) AS live,
      EXISTS (SELECT 1 FROM instagram_caption_code_bindings b WHERE b.account_id=p.account_id AND b.flow_id=f.id AND b.code=p.automation_code
        AND b.instagram_account_id=p.instagram_account_id AND b.media_id=p.media_id) AS linked,
      p.first_comment AS comment, COALESCE(ended.status, p.first_comment_status) AS "commentStatus",
      CASE ended.status WHEN 'failed' THEN ended.reason WHEN 'unknown' THEN 'outcome_unknown' ELSE p.first_comment_reason END AS "commentReason",
      p.created_by_user_id::text AS "makerId", maker.name AS "makerName", count(*) OVER ()::int AS total,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id', m.id, 'mediaKind', m.media_kind, 'contentType', m.content_type, 'byteSize', m.byte_size,
          'width', m.width, 'height', m.height, 'altText', m.alt_text) ORDER BY m.position)
        FROM instagram_scheduled_post_media m WHERE m.account_id=p.account_id AND m.post_id=p.id), '[]'::jsonb) AS files
    FROM instagram_scheduled_posts p
    LEFT JOIN instagram_accounts a ON a.account_id=p.account_id AND a.id=p.instagram_account_id
    LEFT JOIN flows f ON f.account_id=p.account_id AND f.id=p.automation_flow_id
    -- A first comment whose job used up its attempts would wait for ever: what its send record says, or that nothing was sent.
    LEFT JOIN LATERAL (SELECT CASE WHEN i.status='accepted' THEN 'posted' WHEN i.status IS NULL OR i.status='failed' THEN 'failed' ELSE 'unknown' END AS status,
        CASE WHEN i.status IS NULL THEN 'not_sent' ELSE 'meta_rejected' END AS reason
      FROM (SELECT 1) one LEFT JOIN outbound_intents i ON i.account_id=p.account_id AND i.idempotency_key=p.account_id::text || ':ig-first-comment:' || p.id::text
      WHERE p.first_comment_status='waiting' AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id=p.account_id
        AND j.dedupe_key='ig-first-comment:' || p.id::text AND j.status IN ('pending','running'))) ended ON true
    LEFT JOIN LATERAL (SELECT f.full_name AS name FROM profiles f WHERE f.user_id=p.created_by_user_id LIMIT 1) maker ON true
    WHERE p.account_id=${accountId}::uuid AND ${where}
    ORDER BY p.scheduled_at DESC NULLS FIRST, p.created_at DESC, p.id
    LIMIT ${pageSize} OFFSET ${page * pageSize}`);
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
      autoDm: row.code ? { flowId: row.flowId, flowName: row.flowName, code: row.code, live: row.live === true, linked: row.linked } : null,
      firstComment: row.comment ? { text: row.comment, status: row.commentStatus, reasonCode: row.commentReason } : null,
    })),
  };
}

export async function readPost(tx: TenantTransaction, accountId: string, id: string): Promise<PostView> {
  const { posts: [post] } = await readPosts(tx, accountId, Prisma.sql`p.id=${id}::uuid`);
  if (!post) throw new InstagramError('not_found');
  return post;
}

export const getPost = (actor: InstagramActor, id: string): Promise<PostView> => withTenant(actor, (tx) => readPost(tx, actor.accountId, id));

/** `from` and `to` of the list route: none, a range of at most 62 days, or 'invalid'. */
export function postRange(from: string | null, to: string | null): { from: Date; to: Date } | undefined | 'invalid' {
  if (from === null && to === null) return undefined;
  if (!Time.safeParse(from).success || !Time.safeParse(to).success) return 'invalid';
  const range = { from: new Date(from!), to: new Date(to!) };
  const length = range.to.getTime() - range.from.getTime();
  // PostgreSQL has no year 0.
  return range.from.getTime() >= 0 && length > 0 && length <= POSTS_RANGE_MAX_DAYS * DAY_MS ? range : 'invalid';
}

/** The posts of a day in the calendar are those published on it, or planned for it when they are not published. */
const POST_DAY = Prisma.sql`COALESCE(p.published_at, p.scheduled_at)`;

export async function listPosts(actor: InstagramActor, filter: { instagramAccountId: string | null; statuses: PostStatus[]; page: number; range?: { from: Date; to: Date } }) {
  const { range } = filter;
  const pageSize = range ? POSTS_RANGE_PAGE_SIZE : POSTS_PAGE_SIZE;
  const where = Prisma.sql`(${filter.instagramAccountId}::uuid IS NULL OR p.instagram_account_id=${filter.instagramAccountId}::uuid)
    AND (${filter.statuses.length === 0} OR p.status = ANY(${filter.statuses}::text[]))
    ${range ? Prisma.sql`AND ${POST_DAY} >= ${range.from} AND ${POST_DAY} < ${range.to}` : Prisma.empty}`;
  return withTenant(actor, async (tx) => {
    const found = await readPosts(tx, actor.accountId, where, filter.page, pageSize);
    // A page past the end has no row to carry the total.
    const total = found.posts.length || !filter.page ? found.total : (await readPosts(tx, actor.accountId, where)).total;
    return { posts: found.posts, total, page: filter.page, pageSize, publishingEnabled: igPublishingEnabled(actor.accountId) };
  });
}

/** A comment trigger that waits for a post of our own: its place among the flow's triggers and the account it listens on (null: all). */
interface WaitingTrigger { index: number; code: string; instagramAccountId: string | null }
interface TriggerSource { trigger_type: string; trigger_config: unknown; extra_triggers: unknown }

function waitingTriggers(source: TriggerSource): WaitingTrigger[] {
  return effectiveTriggers(source).flatMap(({ trigger_type: type, config }, index) => {
    const { post_scope: scope, caption_code: code, instagram_account_id: account } = config as Record<string, unknown>;
    return type === 'ig_comment' && scope === 'caption_code' && typeof code === 'string' && CAPTION_CODE_PATTERN.test(code)
      ? [{ index, code, instagramAccountId: typeof account === 'string' && account ? account.toLowerCase() : null }] : [];
  });
}
const listensOn = (trigger: WaitingTrigger, instagramAccountId: string) => !trigger.instagramAccountId || trigger.instagramAccountId === instagramAccountId.toLowerCase();

export interface WaitingAutomation {
  flowId: string; name: string; code: string;
  /** Turned on with this code. One that is off can be attached too. */
  live: boolean;
  /** The post it is attached to already. */
  postId: string | null;
}

/** v3.3-e: the comment automations that wait for a post and could listen on this Instagram account, newest first. */
export async function listWaitingAutomations(actor: InstagramActor, instagramAccountId: string): Promise<WaitingAutomation[]> {
  const { accountId } = actor;
  if (!igPublishingEnabled(accountId)) throw new InstagramError('instagram_not_enabled');
  return withTenant(actor, async (tx) => {
    const waits = JSON.stringify({ post_scope: 'caption_code' }), extra = JSON.stringify([{ trigger_type: 'ig_comment', config: { post_scope: 'caption_code' } }]);
    const flows = await tx.$queryRaw<(TriggerSource & { id: string; name: string; published: TriggerSource | null })[]>`
      SELECT f.id::text AS id, f.name, f.trigger_type, f.trigger_config, f.extra_triggers,
        CASE WHEN f.status='active' AND v.id IS NOT NULL THEN jsonb_build_object('trigger_type', v.trigger_type, 'trigger_config', v.trigger_config, 'extra_triggers', v.extra_triggers) END AS published
      FROM flows f LEFT JOIN flow_versions v ON v.account_id=f.account_id AND v.flow_id=f.id AND v.id=f.published_version_id
      WHERE f.account_id=${accountId}::uuid AND f.status<>'archived' AND f.channel_scope IN ('instagram','any')
        AND ((f.trigger_type='ig_comment' AND f.trigger_config @> ${waits}::jsonb) OR f.extra_triggers @> ${extra}::jsonb)
      ORDER BY f.created_at DESC, f.id LIMIT 200`;
    const ids = flows.map((f) => f.id);
    const linked = await tx.$queryRaw<{ flow_id: string; code: string }[]>`SELECT flow_id::text AS flow_id, code FROM instagram_caption_code_bindings
      WHERE account_id=${accountId}::uuid AND flow_id = ANY(${ids}::uuid[])`;
    const posts = await tx.$queryRaw<{ id: string; flow_id: string; code: string }[]>`SELECT id::text AS id, automation_flow_id::text AS flow_id, automation_code AS code
      FROM instagram_scheduled_posts WHERE account_id=${accountId}::uuid AND automation_flow_id = ANY(${ids}::uuid[]) AND status NOT IN ('cancelled','failed')`;
    return flows.flatMap((flow) => {
      const live = new Set(flow.published ? waitingTriggers(flow.published).map((t) => t.code) : []);
      return waitingTriggers(flow).filter((t) => listensOn(t, instagramAccountId) && !linked.some((l) => l.flow_id === flow.id && l.code === t.code)).map((t) => ({
        flowId: flow.id, name: flow.name, code: t.code, live: live.has(t.code), postId: posts.find((p) => p.flow_id === flow.id && p.code === t.code)?.id ?? null }));
    });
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

/** What is stored of an auto DM. */
interface AutoDm { flowId: string | null; code: string | null; index: number | null }
const NO_AUTO_DM: AutoDm = { flowId: null, code: null, index: null };

/** The automation as it may be attached to a post of this account, or why not. `postId`: the post that may already have it. */
async function requireAutoDm(tx: TenantTransaction, accountId: string, instagramAccountId: string, flowId: string, code: string, postId: string | null): Promise<AutoDm> {
  // What is turned on decides; what is being edited counts too, as it may not be turned on yet.
  const sources = await tx.$queryRaw<TriggerSource[]>`
    SELECT s.trigger_type, s.trigger_config, s.extra_triggers FROM flows f CROSS JOIN LATERAL (
      SELECT 0 AS place, v.trigger_type, v.trigger_config, v.extra_triggers FROM flow_versions v
        WHERE f.status='active' AND v.account_id=f.account_id AND v.flow_id=f.id AND v.id=f.published_version_id
      UNION ALL SELECT 1, f.trigger_type, f.trigger_config, f.extra_triggers) s
    WHERE f.account_id=${accountId}::uuid AND f.id=${flowId}::uuid AND f.status<>'archived' AND f.channel_scope IN ('instagram','any') ORDER BY s.place`;
  if (!sources.length) throw new PostError('automation_not_found');
  const trigger = sources.flatMap(waitingTriggers).find((t) => t.code === code);
  if (!trigger) throw new PostError('automation_not_waiting');
  if (!listensOn(trigger, instagramAccountId)) throw new PostError('automation_other_account');
  const taken = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM instagram_caption_code_bindings WHERE account_id=${accountId}::uuid AND flow_id=${flowId}::uuid AND code=${code}
    UNION ALL SELECT 1 FROM instagram_scheduled_posts WHERE account_id=${accountId}::uuid AND automation_flow_id=${flowId}::uuid AND automation_code=${code}
      AND status NOT IN ('cancelled','failed') AND id IS DISTINCT FROM ${postId}::uuid`;
  if (taken.length) throw new PostError('automation_taken');
  return { flowId, code, index: trigger.index };
}

/** Two posts that take one automation at the same moment: the unique index lets one through. */
const attaching = <T>(automation: unknown, run: Promise<T>): Promise<T> => run.catch((error) => {
  throw automation && isUniqueViolation(error) ? new PostError('automation_taken') : error;
});

export async function createPost(actor: InstagramActor, input: PostCreateInput): Promise<PostView> {
  requireAdmin(actor);
  const { accountId, userId } = actor;
  const caption = cleanCaption(input.kind, input.caption);
  const firstComment = cleanFirstComment(input.kind, input.first_comment);
  if (input.auto_dm && input.kind === 'story') throw new PostError('auto_dm_not_allowed');
  const at = input.mode === 'now' ? new Date() : input.scheduled_at ? checkPostTime(new Date(input.scheduled_at)) : null;
  const schedule = input.mode !== 'draft';
  return attaching(input.auto_dm, withTenant(actor, async (tx) => {
    await requireAllowed(tx, accountId, input.instagram_account_id, schedule);
    const dm = input.auto_dm ? await requireAutoDm(tx, accountId, input.instagram_account_id, input.auto_dm.flow_id, input.auto_dm.code, null) : NO_AUTO_DM;
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO instagram_scheduled_posts(account_id, instagram_account_id, kind, caption, share_to_feed, scheduled_at, status, created_by_user_id,
        automation_flow_id, automation_code, automation_trigger_index, first_comment)
      VALUES(${accountId}::uuid, ${input.instagram_account_id}::uuid, ${input.kind}, ${caption}, ${input.share_to_feed ?? true}, ${at},
        ${schedule ? 'scheduled' : 'draft'}, ${userId}::uuid, ${dm.flowId}::uuid, ${dm.code}, ${dm.index}::smallint, ${firstComment}) RETURNING id::text AS id`;
    await attachFiles(tx, accountId, row.id, input.files ?? []);
    if (schedule) await requireFilesFit(tx, accountId, row.id, input.kind);
    return readPost(tx, accountId, row.id);
  }));
}

interface LockedRow { instagram_account_id: string; kind: PostKind; caption: string | null; share_to_feed: boolean; scheduled_at: Date | null; status: PostStatus; version: number;
  automation_flow_id: string | null; automation_code: string | null; automation_trigger_index: number | null; first_comment: string | null }

/** Changes or cancels a post that has not reached 'publishing'. Cancelling works with the switch off too. */
export async function changePost(actor: InstagramActor, id: string, input: PostChangeInput): Promise<PostView> {
  requireAdmin(actor);
  const { accountId } = actor;
  return attaching('auto_dm' in input && input.auto_dm, withTenant(actor, async (tx) => {
    // The app role sees no row to lock from 'publishing' on, so what is missing here is told apart by reading it again.
    const [row] = await tx.$queryRaw<LockedRow[]>`SELECT instagram_account_id::text AS instagram_account_id, kind, caption, share_to_feed, scheduled_at, status, version,
        automation_flow_id::text AS automation_flow_id, automation_code, automation_trigger_index, first_comment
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
    const firstComment = cleanFirstComment(kind, input.first_comment === undefined ? row.first_comment : input.first_comment);
    const account = input.instagram_account_id ?? row.instagram_account_id;
    const moved = account.toLowerCase() !== row.instagram_account_id;
    const kept: AutoDm = { flowId: row.automation_flow_id, code: row.automation_code, index: row.automation_trigger_index };
    const wanted = input.auto_dm ? { flowId: input.auto_dm.flow_id, code: input.auto_dm.code } : input.auto_dm === null ? NO_AUTO_DM : kept;
    if (kind === 'story' && wanted.flowId) throw new PostError('auto_dm_not_allowed');
    let at = input.scheduled_at ? checkPostTime(new Date(input.scheduled_at)) : input.scheduled_at === null ? null : row.scheduled_at;
    if (input.mode === 'now') at = new Date();
    const schedule = input.mode ? input.mode !== 'draft' : row.status !== 'draft';
    if (schedule && !at) throw new InstagramError('invalid_request');
    // A draft's old time may have passed meanwhile.
    if (schedule && at && (input.mode === 'schedule' || row.status === 'draft')) checkPostTime(at);
    await requireAllowed(tx, accountId, account, schedule);
    // An automation that is only kept is not checked again (moving a post must not fail over it), unless the post changes its account.
    const dm = wanted.flowId && wanted.code && (input.auto_dm || moved) ? await requireAutoDm(tx, accountId, account, wanted.flowId, wanted.code, id) : input.auto_dm === null ? NO_AUTO_DM : kept;
    // The new version makes the worker throw away what it prepared of the old content.
    await tx.$executeRaw`UPDATE instagram_scheduled_posts SET instagram_account_id=${account}::uuid, kind=${kind}, caption=${caption},
      share_to_feed=${input.share_to_feed ?? row.share_to_feed}, scheduled_at=${at}, status=${schedule ? 'scheduled' : 'draft'}, version=version+1,
      automation_flow_id=${dm.flowId}::uuid, automation_code=${dm.code}, automation_trigger_index=${dm.index}::smallint, first_comment=${firstComment}
      WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
    // A carousel item's container belongs to the account it was made for (see attachFiles).
    const files = input.files ?? (moved ? await filesOf(tx, accountId, id) : null);
    if (files) await attachFiles(tx, accountId, id, files);
    if (schedule) await requireFilesFit(tx, accountId, id, kind);
    return readPost(tx, accountId, id);
  }));
}
