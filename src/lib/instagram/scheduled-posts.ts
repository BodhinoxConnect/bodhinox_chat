// v3.3-d: publishes the Instagram posts of posts.ts. Worker side, plus an admin's answer to a post that needs a look.
//
//   schedule     every worker tick (30 s): one instagram.posts_due job (timers lane) per workspace with a post to prepare, publish
//                or settle; it queues one instagram.post_step (bulk lane) per post that is ready for its next step.
//   1. prepare   from 15 minutes before the time: Meta's container is made (carousel items first) and its state is asked about once a
//                minute. Nothing is public yet, so this may be repeated. ERROR, or 30 minutes without FINISHED: failed.
//   2. publish   at the time: one transaction locks the post, checks the switch, workspace, plan, account and version again, and sets
//                'publishing' with a new attempt number. Then exactly one publish call, inside dispatchOnce('ig-post:<id>:<attempt>').
//   3. settle    after an unclear answer, a refusal or a crash the container is read: PUBLISHED means published. A refusal is believed
//                a minute later, when the container still does not say so. After 5 minutes the post 'needs_look'. The call is never made a second time for the same attempt, and only a person's
//                "it is not there, try again" (resolvePost) starts a new one, unless the container says PUBLISHED.
//   4. after      v3.3-e: the transaction that stores the post's id (at once, or whenever it is found) also links the automation attached
//                to the post (bindCaptionCodeTx) and queues its first comment (first-comment.ts). Neither can undo or repeat the publish.
//   More than 60 minutes late, or not allowed at its time (account, permission, workspace, daily limit): 'needs_look' and not published.
// The post's own Instagram account and token are used throughout. Turned off later, or the workspace taken off IG_PUBLISHING_ACCOUNTS: nothing new is published, waiting posts stay, and
// a publish already started is still settled. Captions, links and tokens are never logged.
import { requireFeature, PlanLimitError } from '@/lib/billing/entitlements';
import { getWorkerPrisma } from '@/lib/db/prisma';
import type { TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { dispatchOnce, NotDispatchedError, refusedBeforeProvider } from '@/lib/jobs/dispatch';
import { enqueueJob, enqueueTenantJobs } from '@/lib/jobs/queue';
import { hasMinRole } from '@/lib/auth/roles';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { bindCaptionCodeTx } from './caption-codes';
import { igPublishingAccounts, igPublishingEnabled, instagramConfig } from './config';
import { asWorker, readToken, type InstagramActor } from './connection';
import { InstagramError } from './errors';
import {
  createCarouselItem, createContainer, findPublishedPost, getContainerState, getPublishedPost, getPublishingLimit, InstagramGraphInputError,
  isMetaThrottle, isMetaTokenInvalid, onConnection, publishContainer, type ContainerState, type PublishContainer, type PublishFile,
} from './graph';
import { INSTAGRAM_POST_STEP_JOB, INSTAGRAM_POSTS_DUE_JOB, queueFirstCommentTx } from './jobs';
import { postMediaUrl } from './post-media';
import { filesProblem, PostError, readPost, type PostKind, type PostStatus, type PostView } from './posts';
import { publishBlock, type PublishBlock } from './publish-access';

const SLOT_MS = 30_000;
const MINUTE = 60_000;
export const POST_LATE_MS = 60 * MINUTE;
const CONTAINER_WAIT_MS = 30 * MINUTE;
/** Meta keeps a container for 24 hours. */
const CONTAINER_LIFE_MS = 23 * 60 * MINUTE;
/** How long an unclear publish is asked about, once a minute, before a person is asked. */
const SETTLE_MS = 5 * MINUTE;
/** A publish call that could not start for this long is not made: a person may be about to answer by then. */
const SEND_START_MS = MINUTE;
const DUE_BATCH = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const postSendKey = (postId: string, attempt: number) => `ig-post:${postId}:${attempt}`;

// ---------------------------------------------------------------- jobs

/** Every worker tick. Also runs with only the posting switch off, so a publish already started is settled. */
export async function scheduleInstagramPosts(now: number = Date.now()): Promise<number> {
  if (!instagramConfig()) return 0;
  const accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT account_id::text AS account_id FROM crm_due_instagram_post_accounts()`;
  const found = accounts.map((a) => a.account_id);
  const slot = Math.floor(now / SLOT_MS);
  const queue = (ids: string[]) => enqueueTenantJobs(INSTAGRAM_POSTS_DUE_JOB, {}, ids.map((id) => ({ tenantId: id, dedupeKey: `ig-posts:${id}:${slot}` })), 2);
  const listed = igPublishingAccounts();
  if (!listed) return queue(found);
  // Waiting posts of the other workspaces stay due and could fill the scan, which names a limited number of workspaces: a listed one
  // it does not name is asked itself. The listed ones are queued first; the others only have started publishes to settle.
  const first: string[] = [];
  for (const id of listed) if (found.includes(id) || await hasDuePost(id)) first.push(id);
  return await queue(first) + await queue(found.filter((id) => !listed.includes(id)));
}

const hasDuePost = async (accountId: string) => (await asWorker(accountId, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM instagram_scheduled_posts
  WHERE account_id=${accountId}::uuid AND status IN ('scheduled','preparing','publishing') AND scheduled_at <= now() + interval '15 minutes' LIMIT 1`)).length > 0;

/** instagram.posts_due: one step job per post that is ready, the longest waiting first. */
export async function runPostsDue(accountId: string, now: number = Date.now()): Promise<number> {
  if (!instagramConfig()) return 0;
  const statuses: PostStatus[] = igPublishingEnabled(accountId) ? ['scheduled', 'preparing', 'publishing'] : ['publishing'];
  // claimed_at is the last step: once a minute, and at once when the time has come since.
  const posts = await asWorker(accountId, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM instagram_scheduled_posts
    WHERE account_id=${accountId}::uuid AND status = ANY(${statuses}::text[]) AND scheduled_at <= now() + interval '15 minutes'
      AND (claimed_at IS NULL OR claimed_at < now() - interval '55 seconds' OR (scheduled_at <= now() AND claimed_at < scheduled_at))
    ORDER BY claimed_at NULLS FIRST, scheduled_at LIMIT ${DUE_BATCH}`);
  const slot = Math.floor(now / SLOT_MS);
  for (const { id } of posts) await enqueueJob(INSTAGRAM_POST_STEP_JOB, { postId: id }, { tenantId: accountId, dedupeKey: `ig-post-step:${id}:${slot}`, maxAttempts: 2 });
  return posts.length;
}

// ---------------------------------------------------------------- one post

interface Post {
  id: string; accountId: string; instagram_account_id: string; kind: PostKind; caption: string | null; share_to_feed: boolean; scheduled_at: Date;
  /** An auto DM or a first comment waits for the id Instagram gives the post. */
  needs_id: boolean;
  status: PostStatus; version: number; publish_attempt: number; container_id: string | null; container_created_at: Date | null;
  publish_started_at: Date | null; reason_code: string | null; created_by_user_id: string | null; now: Date;
  /** The account the post belongs to. */
  igUserId: string; username: string | null; connectionKind: string | null; token: string | null;
  files: { id: string; media_kind: 'picture' | 'video'; width: number | null; height: number | null; alt_text: string | null; container_id: string | null; container_created_at: Date | null }[];
}

async function loadPost(tx: TenantTransaction, accountId: string, id: string): Promise<Post | null> {
  const [row] = await tx.$queryRaw<(Omit<Post, 'accountId' | 'files' | 'token'> & { access_token_enc: string | null })[]>`
    SELECT p.id::text AS id, p.instagram_account_id::text AS instagram_account_id, p.kind, p.caption, p.share_to_feed, p.scheduled_at, p.status, p.version,
      p.publish_attempt, p.container_id, p.container_created_at, p.publish_started_at, p.reason_code, p.created_by_user_id::text AS created_by_user_id,
      (p.automation_flow_id IS NOT NULL OR p.first_comment IS NOT NULL) AS needs_id, now() AS now, a.ig_user_id AS "igUserId", a.username, a.connection_kind AS "connectionKind", a.access_token_enc
    FROM instagram_scheduled_posts p JOIN instagram_accounts a ON a.account_id=p.account_id AND a.id=p.instagram_account_id
    WHERE p.account_id=${accountId}::uuid AND p.id=${id}::uuid`;
  if (!row) return null;
  const files = await tx.$queryRaw<Post['files']>`SELECT id::text AS id, media_kind, width, height, alt_text, container_id, container_created_at
    FROM instagram_scheduled_post_media WHERE account_id=${accountId}::uuid AND post_id=${id}::uuid ORDER BY position`;
  const { access_token_enc, ...post } = row;
  return { ...post, accountId, files, token: readToken({ access_token_enc }) };
}

/** The token of the post's own account. Read inside the async call it is for, so a missing one is that call's error. */
const tokenOf = (post: Post): string => {
  if (!post.token) throw new MetaApiError('No token', { httpStatus: 401 });
  return post.token;
};
const age = (post: Post, since: Date | null) => (since ? post.now.getTime() - since.getTime() : 0);
const isDue = (post: Post) => post.scheduled_at <= post.now;

/** A container Meta does not know (any more). */
const CONTAINER_GONE = 24;
/** Meta's own trouble, which also comes as a 400 (its error table): 1, 2, -1 and -2 "try again", a container not there or not ready yet. */
const TRY_LATER = new Set([1, 2, -1, -2, CONTAINER_GONE, 9007]);

/** What an error of Meta says about the post (or its first comment); the code goes into reason_code. */
export function verdict(error: unknown): { is: 'blocked' | 'refused' | 'unclear'; code: string } {
  if (isMetaTokenInvalid(error)) return { is: 'blocked', code: 'token_invalid' };
  if (error instanceof InstagramGraphInputError) return { is: 'refused', code: 'meta_rejected' };
  if (!(error instanceof MetaApiError)) return { is: 'unclear', code: 'meta_unreachable' };
  // Meta's daily limit of posts.
  if (error.code === 9 || error.subcode === 2207042) return { is: 'blocked', code: 'limit_reached' };
  // Without a code it is not Meta's own answer.
  if (isMetaThrottle(error) || error.httpStatus >= 500 || error.code === null || TRY_LATER.has(error.code)) return { is: 'unclear', code: 'meta_unreachable' };
  if (error.code === 10 || (error.code >= 200 && error.code < 300)) return { is: 'blocked', code: 'permission_missing' };
  return { is: 'refused', code: 'meta_rejected' };
}

/** The end of a post nobody published. Only when nothing changed it meanwhile; tells its maker and the admins once. */
async function end(post: Post, status: 'failed' | 'needs_look', reason: string): Promise<void> {
  await asWorker(post.accountId, async (tx) => {
    const changed = await tx.$executeRaw`UPDATE instagram_scheduled_posts SET status=${status}, reason_code=${reason}
      WHERE account_id=${post.accountId}::uuid AND id=${post.id}::uuid AND status=${post.status} AND version=${post.version} AND publish_attempt=${post.publish_attempt}`;
    if (!changed) return;
    const t = getT('Settings.instagram.notifications');
    const name = post.username ? `@${post.username}` : 'Instagram';
    const text = status === 'failed' ? 'postFailed' : reason === 'outcome_unknown' ? 'postUnclear' : 'postNotPublished';
    await tx.$executeRaw`INSERT INTO notifications(account_id,user_id,type,instagram_account_id,title,body,link)
      SELECT ${post.accountId}::uuid, m.user_id, 'instagram_post_failed', ${post.instagram_account_id}::uuid, ${t(`${text}Title`, { name }).slice(0, 200)},
        ${t(`${text}Body`, { name }).slice(0, 1000)}, ${`/instagram/posts?post=${post.id}`}
      FROM account_memberships m WHERE m.account_id=${post.accountId}::uuid AND (m.role IN ('owner','admin') OR m.user_id=${post.created_by_user_id}::uuid)`;
  });
  console.info('[instagram] post not published', { accountId: post.accountId, postId: post.id, status, reason });
}

/** Stays waiting; the reason is shown on the post. */
const wait = (post: Post, reason: string) => asWorker(post.accountId, (tx) => tx.$executeRaw`UPDATE instagram_scheduled_posts SET reason_code=${reason}
  WHERE account_id=${post.accountId}::uuid AND id=${post.id}::uuid AND status=${post.status} AND version=${post.version}`);

/** Not allowed now: before its time that may still change, at its time a person decides (the files and the text are kept). */
const blocked = async (post: Post, reason: string) => { if (isDue(post)) await end(post, 'needs_look', reason); else await wait(post, reason); };

/** Runs `write` when the post is still being prepared with this content; false when it was changed or cancelled meanwhile. */
const whilePreparing = (post: Post, write: (tx: TenantTransaction) => Promise<unknown>): Promise<boolean> => asWorker(post.accountId, async (tx) => {
  const rows = await tx.$queryRaw<unknown[]>`SELECT 1 FROM instagram_scheduled_posts
    WHERE account_id=${post.accountId}::uuid AND id=${post.id}::uuid AND status='preparing' AND version=${post.version} FOR UPDATE`;
  if (!rows.length) return false;
  await write(tx);
  return true;
});

/** Everything that must hold for this post to be published now, in the caller's transaction (null: it may). */
async function postBlock(tx: TenantTransaction, post: Post): Promise<PublishBlock | null> {
  const block = await publishBlock(tx, post.accountId, post.instagram_account_id);
  if (block) return block;
  try {
    await requireFeature(tx, post.accountId, 'instagram');
  } catch (error) {
    if (error instanceof PlanLimitError) return 'workspace_blocked';
    throw error;
  }
  return post.token ? null : 'token_invalid';
}

/** instagram.post_step: the next step of one post. */
export async function runPostStep(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const id = payload.postId;
  if (!instagramConfig() || typeof id !== 'string' || !UUID.test(id)) return;
  const post = await asWorker(accountId, async (tx) => {
    // One worker takes a step; the conditions are those of runPostsDue. A post that needs a look only has the review list's job.
    const claimed = await tx.$executeRaw`UPDATE instagram_scheduled_posts SET claimed_at=now() WHERE account_id=${accountId}::uuid AND id=${id}::uuid
      AND (status='needs_look' OR (status IN ('scheduled','preparing','publishing')
        AND (claimed_at IS NULL OR claimed_at < now() - interval '55 seconds' OR (scheduled_at <= now() AND claimed_at < scheduled_at))))`;
    return claimed ? loadPost(tx, accountId, id) : null;
  });
  if (!post) return;
  if (post.status === 'publishing' || post.status === 'needs_look') return settle(post, { mayStart: post.status === 'publishing' });
  if (!igPublishingEnabled(accountId)) return;
  if (age(post, post.scheduled_at) > POST_LATE_MS) return end(post, 'needs_look', post.reason_code ?? 'missed_time');
  const block = await asWorker(accountId, (tx) => postBlock(tx, post));
  if (block) return blocked(post, block);
  if (filesProblem(post.kind, post.files)) return end(post, 'failed', 'file_missing');
  try {
    await prepare(post);
  } catch (error) {
    const { is, code } = verdict(error);
    if (is === 'unclear' && !(error instanceof MetaApiError) && !isNetworkError(error)) throw error;
    if (is === 'refused') return end(post, 'failed', 'container_error');
    await (is === 'blocked' ? blocked(post, code) : wait(post, code));
  }
}

/** fetch() throws a TypeError without a connection and a DOMException on a timeout; anything else is ours and must be seen. */
const isNetworkError = (error: unknown) => error instanceof TypeError || (error instanceof Error && ['TimeoutError', 'AbortError', 'SyntaxError'].includes(error.name));

async function prepare(post: Post): Promise<void> {
  if (post.status === 'scheduled') {
    const taken = await asWorker(post.accountId, (tx) => tx.$executeRaw`UPDATE instagram_scheduled_posts SET status='preparing', reason_code=NULL
      WHERE account_id=${post.accountId}::uuid AND id=${post.id}::uuid AND status='scheduled' AND version=${post.version}`);
    if (!taken) return;
    post.status = 'preparing';
    post.reason_code = null;
  }
  if (!post.container_id || age(post, post.container_created_at) > CONTAINER_LIFE_MS) {
    const container = await makeContainer(post);
    if (!container) return;
    const stored = await whilePreparing(post, (tx) => tx.$executeRaw`UPDATE instagram_scheduled_posts SET container_id=${container}, container_created_at=now(), claimed_at=now(), reason_code=NULL
      WHERE account_id=${post.accountId}::uuid AND id=${post.id}::uuid`);
    if (!stored) return;
    post.container_id = container;
    post.container_created_at = post.now;
  }
  const container = post.container_id;
  const { state } = await onConnection(post.connectionKind, async () => getContainerState(container, tokenOf(post)));
  switch (state) {
    case 'FINISHED': return isDue(post) ? publish(post) : undefined;
    case 'ERROR': return end(post, 'failed', 'container_error');
    case 'IN_PROGRESS': return age(post, post.container_created_at) > CONTAINER_WAIT_MS ? end(post, 'failed', 'container_timeout') : undefined;
    // Made again at the next step.
    case 'EXPIRED': return void (await whilePreparing(post, (tx) => tx.$executeRaw`UPDATE instagram_scheduled_posts SET container_id=NULL, container_created_at=NULL
      WHERE account_id=${post.accountId}::uuid AND id=${post.id}::uuid`));
    // Not by us: never publish it again, ask a person.
    case 'PUBLISHED': return end(post, 'needs_look', 'outcome_unknown');
  }
}

/** The post's container, or null while the items of a carousel are not ready, or when the post was changed meanwhile. */
async function makeContainer(post: Post): Promise<string | null> {
  const fileOf = async (file: Post['files'][number]): Promise<PublishFile> => {
    const url = await postMediaUrl(post.accountId, file.id);
    return file.media_kind === 'picture' ? { type: 'picture', url, altText: file.alt_text } : { type: 'video', url };
  };
  const { igUserId, caption } = post;
  if (post.kind !== 'carousel') {
    const file = await fileOf(post.files[0]);
    const content: PublishContainer = post.kind === 'story' ? { kind: 'story', file }
      : file.type === 'video' ? { kind: 'reel', file, caption, shareToFeed: post.share_to_feed } : { kind: 'picture', file, caption };
    return onConnection(post.connectionKind, async () => createContainer(igUserId, tokenOf(post), content));
  }
  const children: string[] = [];
  let ready = true;
  for (const file of post.files) {
    let id = age(post, file.container_created_at) > CONTAINER_LIFE_MS ? null : file.container_id;
    if (!id) {
      const link = await fileOf(file);
      const made = await onConnection(post.connectionKind, async () => createCarouselItem(igUserId, tokenOf(post), link));
      const stored = await whilePreparing(post, async (tx) => {
        await tx.$executeRaw`UPDATE instagram_scheduled_post_media SET container_id=${made}, container_created_at=now()
          WHERE account_id=${post.accountId}::uuid AND id=${file.id}::uuid AND post_id=${post.id}::uuid`;
        await tx.$executeRaw`UPDATE instagram_scheduled_posts SET claimed_at=now() WHERE account_id=${post.accountId}::uuid AND id=${post.id}::uuid`;
      });
      if (!stored) return null;
      id = made;
    }
    children.push(id);
    // Only a video takes time.
    if (file.media_kind === 'picture') continue;
    const item = id;
    const { state } = await onConnection(post.connectionKind, async () => getContainerState(item, tokenOf(post)));
    if (state === 'FINISHED') continue;
    if (state !== 'IN_PROGRESS' || age(post, file.container_created_at) > CONTAINER_WAIT_MS) {
      await end(post, 'failed', state === 'IN_PROGRESS' ? 'container_timeout' : 'container_error');
      return null;
    }
    ready = false;
  }
  return ready ? onConnection(post.connectionKind, async () => createContainer(igUserId, tokenOf(post), { kind: 'carousel', children, caption })) : null;
}

// ---------------------------------------------------------------- publishing

async function publish(post: Post): Promise<void> {
  // Meta does not always tell; then its own refusal decides.
  const limit = await onConnection(post.connectionKind, async () => getPublishingLimit(post.igUserId, tokenOf(post))).catch(() => null);
  if (limit && limit.used >= limit.total) return void (await wait(post, 'limit_reached'));
  const outcome = await asWorker(post.accountId, async (tx): Promise<{ started: Date } | { block: PublishBlock | 'missed_time' } | null> => {
    // The lock a change or a cancel takes too: either it came first (another version or status), or it is refused from here on.
    const [row] = await tx.$queryRaw<{ late: boolean }[]>`SELECT scheduled_at < now() - interval '60 minutes' AS late FROM instagram_scheduled_posts
      WHERE account_id=${post.accountId}::uuid AND id=${post.id}::uuid AND status='preparing' AND version=${post.version}
        AND container_id=${post.container_id} AND publish_attempt=${post.publish_attempt} AND scheduled_at <= now() FOR UPDATE`;
    if (!row) return null;
    // Held until 'publishing' is stored, so a disconnect comes before or after it.
    await tx.$queryRaw`SELECT 1 FROM instagram_accounts WHERE account_id=${post.accountId}::uuid AND id=${post.instagram_account_id}::uuid FOR SHARE`;
    const block = row.late ? 'missed_time' : await postBlock(tx, post);
    if (block) return { block };
    const [started] = await tx.$queryRaw<{ started: Date }[]>`UPDATE instagram_scheduled_posts SET status='publishing', publish_attempt=publish_attempt+1,
        publish_started_at=now(), claimed_at=now(), reason_code=NULL
      WHERE account_id=${post.accountId}::uuid AND id=${post.id}::uuid RETURNING publish_started_at AS started`;
    return started;
  });
  if (!outcome) return;
  if ('block' in outcome) return outcome.block === 'publishing_off' ? undefined : blocked(post, outcome.block);
  post.status = 'publishing';
  post.publish_attempt += 1;
  post.publish_started_at = outcome.started;
  return send(post);
}

/** The one call that makes the post public. Whatever goes wrong, settle() finds out; it never calls this again for a started send. */
async function send(post: Post): Promise<void> {
  const container = post.container_id;
  if (!container) return settle(post);
  const asked = Date.now();
  try {
    const { mediaId } = await dispatchOnce(post.accountId, postSendKey(post.id, post.publish_attempt), async () => {
      if (Date.now() - asked > SEND_START_MS) throw new NotDispatchedError('Too late to publish');
      return onConnection(post.connectionKind, async () => publishContainer(post.igUserId, tokenOf(post), container));
    });
    await finish(post, mediaId ?? null);
  } catch (error) {
    await settle(post, { error });
  }
}

type Intent = { status: 'dispatching' | 'accepted' | 'failed' | 'unknown'; result: { mediaId?: string } | null };
const intentKey = (post: Post) => `${post.accountId}:${postSendKey(post.id, post.publish_attempt)}`;
const readIntent = async (post: Post): Promise<Intent | null> => (await asWorker(post.accountId, (tx) => tx.$queryRaw<Intent[]>`
  SELECT status, result FROM outbound_intents WHERE account_id=${post.accountId}::uuid AND idempotency_key=${intentKey(post)}`))[0] ?? null;

/** Finds out what became of a started publish. Reads only, except for a send that provably never started (`mayStart`). */
async function settle(post: Post, { mayStart = false, error }: { mayStart?: boolean; error?: unknown } = {}): Promise<void> {
  const intent = await readIntent(post);
  if (intent?.status === 'accepted') return void (await finish(post, intent.result?.mediaId ?? null));
  // The review list's job, whose answer is no longer there.
  if (post.status === 'needs_look') return;
  const waited = age({ ...post, now: new Date() }, post.publish_started_at);
  if (!intent) {
    // The worker stopped between the transaction and the call.
    if (mayStart && waited < SETTLE_MS && igPublishingEnabled(post.accountId)) return send(post);
    if (waited < SETTLE_MS) return;
    // The key is taken first, so a worker that wakes up later cannot send either.
    const taken = await asWorker(post.accountId, (tx) => tx.$executeRaw`INSERT INTO outbound_intents(account_id,idempotency_key,status,last_error)
      VALUES(${post.accountId}::uuid,${intentKey(post)},'failed','Not sent') ON CONFLICT(idempotency_key) DO NOTHING`);
    return taken ? end(post, 'needs_look', 'missed_time') : undefined;
  }
  const state = await containerState(post);
  // Its id is asked for again while there is time: a new post can be missing from the list for a moment, or the list cannot be read.
  if (state === 'PUBLISHED') return void (await finish(post, null, post.needs_id && waited < SETTLE_MS ? 'id' : undefined));
  if (intent.status === 'failed') {
    // Stopped here: Meta was never asked.
    if (refusedBeforeProvider(error)) {
      const { is, code } = verdict(error);
      return is === 'refused' ? end(post, 'failed', code) : end(post, 'needs_look', code);
    }
    // Meta can answer with an error and publish all the same. Its answer is kept and looked at again at the next step.
    if (error instanceof MetaApiError) return void (await wait(post, verdict(error).code));
    // Still not published. Not because of the post itself: an admin may try it again. A post without a code (the worker stopped
    // before it was stored) or with Meta's own trouble stays unclear.
    const code = post.reason_code;
    if (state && code && code !== 'meta_unreachable') return end(post, code === 'meta_rejected' ? 'failed' : 'needs_look', code);
  }
  if (waited >= SETTLE_MS) await end(post, 'needs_look', 'outcome_unknown');
}

/** Meta's state of the post's container, or null when it cannot be read now. */
async function containerState(post: Post): Promise<ContainerState | null> {
  const id = post.container_id;
  if (!id) return null;
  return onConnection(post.connectionKind, async () => getContainerState(id, tokenOf(post))).then((r) => r.state, () => null);
}

/**
 * Stores a published post with its link and time; its id may stay unknown. `need`: 'id' stores nothing without the id, 'answer' refuses
 * when Instagram cannot be asked for it now (check_failed).
 * False when nothing was stored, also because somebody settled it another way meanwhile.
 */
async function finish(post: Post, mediaId: string | null, need?: 'id' | 'answer'): Promise<boolean> {
  const since = post.publish_started_at ?? post.scheduled_at;
  const found = await (mediaId
    ? onConnection(post.connectionKind, async () => ({ mediaId, ...(await getPublishedPost(mediaId, tokenOf(post))) }))
    : onConnection(post.connectionKind, async () => findPublishedPost(post.igUserId, tokenOf(post), { kind: post.kind, caption: post.caption, since }))).catch((error) => {
    if (need === 'answer' && verdict(error).is === 'unclear') throw new PostError('check_failed');
    return null;
  });
  const media = mediaId ?? found?.mediaId ?? null;
  if (need === 'id' && !media) return false;
  const at = found?.publishedAt ? new Date(found.publishedAt) : mediaId ? new Date() : since;
  const stored = await asWorker(post.accountId, async (tx) => {
    // The automation before the post, the order in which deleting an automation takes them.
    await tx.$queryRaw`SELECT 1 FROM flows WHERE account_id=${post.accountId}::uuid AND id=(SELECT automation_flow_id FROM instagram_scheduled_posts
      WHERE account_id=${post.accountId}::uuid AND id=${post.id}::uuid) FOR KEY SHARE`;
    // Another post of ours may already hold the id we found by its caption: then it stays unknown.
    const [published] = await tx.$queryRaw<PublishedRow[]>`UPDATE instagram_scheduled_posts p SET status='published', reason_code=NULL, published_at=COALESCE(p.published_at, ${at}),
        permalink=COALESCE(p.permalink, ${found?.permalink ?? null}),
        media_id=COALESCE(p.media_id, CASE WHEN NOT EXISTS (SELECT 1 FROM instagram_scheduled_posts o WHERE o.account_id=p.account_id AND o.media_id=${media} AND o.id<>p.id) THEN ${media} END)
      WHERE p.account_id=${post.accountId}::uuid AND p.id=${post.id}::uuid AND p.publish_attempt=${post.publish_attempt}
        AND p.status IN ('publishing','needs_look','published')
      RETURNING media_id, permalink, published_at, automation_flow_id::text AS flow_id, automation_code AS code, automation_trigger_index AS trigger_index`;
    if (!published) return false;
    await closeIntent(tx, post, 'accepted');
    await afterPublishTx(tx, post, published);
    return true;
  });
  if (stored) console.info('[instagram] post published', { accountId: post.accountId, postId: post.id });
  return stored;
}

interface PublishedRow { media_id: string | null; permalink: string | null; published_at: Date; flow_id: string | null; code: string | null; trigger_index: number | null }

/** The auto DM and the first comment of a published post, each once however often a post is settled. Without its id both have to wait. */
async function afterPublishTx(tx: TenantTransaction, post: Post, { media_id: mediaId, flow_id: flowId, code, trigger_index: triggerIndex, ...row }: PublishedRow): Promise<void> {
  if (mediaId && flowId && code && triggerIndex !== null)
    await bindCaptionCodeTx(tx, post.accountId, { flowId, code, triggerIndex, instagramAccountId: post.instagram_account_id, mediaId, publishedAt: row.published_at, permalink: row.permalink });
  const [comment] = await tx.$queryRaw<{ status: string }[]>`UPDATE instagram_scheduled_posts
    SET first_comment_status=CASE WHEN media_id IS NULL THEN 'failed' ELSE 'waiting' END, first_comment_reason=CASE WHEN media_id IS NULL THEN 'post_unknown' END
    WHERE account_id=${post.accountId}::uuid AND id=${post.id}::uuid AND first_comment IS NOT NULL
      AND (first_comment_status='none' OR (first_comment_status='failed' AND first_comment_reason='post_unknown' AND media_id IS NOT NULL))
    RETURNING first_comment_status AS status`;
  if (comment?.status === 'waiting') await queueFirstCommentTx(tx, post.accountId, post.id);
}

/** Ends an open send record, so it no longer counts as unclear. Its key stays taken for good. */
const closeIntent = (tx: TenantTransaction, post: Post, status: 'accepted' | 'failed') => tx.$executeRaw`UPDATE outbound_intents
  SET status=${status}, result=CASE WHEN ${status}='accepted' THEN COALESCE(result,'{}'::jsonb) ELSE result END, updated_at=now()
  WHERE account_id=${post.accountId}::uuid AND idempotency_key=${intentKey(post)} AND status IN ('unknown','dispatching')`;

// ---------------------------------------------------------------- "needs a look"

export type PostOutcome = 'published' | 'try_again' | 'drop';

/**
 * An admin's answer. 'try_again' starts a new attempt at `at`, and is refused when Instagram says the post is published (it is then
 * stored as published) or cannot be asked. The admin check comes first; the worker role writes, as only it may leave needs_look.
 */
export async function resolvePost(actor: InstagramActor, id: string, outcome: PostOutcome, at: Date = new Date()): Promise<PostView> {
  if (!hasMinRole(actor.role, 'admin')) throw new InstagramError('forbidden');
  const { accountId, userId } = actor;
  if (outcome === 'try_again' && !igPublishingEnabled(accountId)) throw new InstagramError('instagram_not_enabled');
  const view = () => asWorker(accountId, (tx) => readPost(tx, accountId, id));
  const post = await asWorker(accountId, (tx) => loadPost(tx, accountId, id));
  if (!post) throw new InstagramError('not_found');
  if (post.status !== 'needs_look') throw new PostError('not_open', await view());

  if (outcome === 'published') {
    if (!(await finish(post, null, post.needs_id ? 'answer' : undefined))) throw new PostError('not_open', await view());
  } else if (outcome === 'try_again') {
    const block = await asWorker(accountId, (tx) => postBlock(tx, post));
    if (block) throw new PostError(block);
    if (await isPublished(post)) {
      await finish(post, null);
      throw new PostError('already_published', await view());
    }
  }
  const stored = await asWorker(accountId, async (tx) => {
    if (outcome !== 'published') {
      const changed = outcome === 'drop'
        ? await tx.$executeRaw`UPDATE instagram_scheduled_posts SET status='cancelled'
            WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='needs_look' AND version=${post.version} AND publish_attempt=${post.publish_attempt}`
        : await tx.$executeRaw`UPDATE instagram_scheduled_posts SET status='scheduled', scheduled_at=${at}, version=version+1, reason_code=NULL, claimed_at=NULL, publish_started_at=NULL
            WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='needs_look' AND version=${post.version} AND publish_attempt=${post.publish_attempt}`;
      if (!changed) return false;
      // The old containers may be used up.
      await tx.$executeRaw`UPDATE instagram_scheduled_post_media SET container_id=NULL, container_created_at=NULL WHERE account_id=${accountId}::uuid AND post_id=${id}::uuid`;
      await closeIntent(tx, post, 'failed');
      // "It was sent" in the review list, while Instagram was being asked: undo this, the next answer finds it published.
      const [sent] = outcome === 'try_again' ? await tx.$queryRaw<unknown[]>`SELECT 1 FROM outbound_intents
        WHERE account_id=${accountId}::uuid AND idempotency_key=${intentKey(post)} AND status='accepted'` : [];
      if (sent) throw new PostError('not_open', await readPost(tx, accountId, id));
    }
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${accountId}::uuid, ${userId}::uuid, 'instagram_post.resolved', ${id}, ${JSON.stringify({ outcome })}::jsonb)`;
    return true;
  });
  if (!stored) throw new PostError('not_open', await view());
  return view();
}

/** Whether Instagram already has the post of the last attempt. Throws check_failed when that cannot be known now. */
async function isPublished(post: Post): Promise<boolean> {
  if ((await readIntent(post))?.status === 'accepted') return true;
  const id = post.container_id;
  if (!id) return false;
  try {
    return (await onConnection(post.connectionKind, async () => getContainerState(id, tokenOf(post)))).state === 'PUBLISHED';
  } catch (error) {
    // Meta forgets a container after a day; then the newest posts and the person who looked decide.
    const gone = verdict(error).is === 'refused' || (error instanceof MetaApiError && error.code === CONTAINER_GONE);
    if (!gone || age(post, post.container_created_at) < CONTAINER_LIFE_MS) throw new PostError('check_failed');
    const like = { kind: post.kind, caption: post.caption, since: post.publish_started_at ?? post.scheduled_at };
    return !!(await onConnection(post.connectionKind, async () => findPublishedPost(post.igUserId, tokenOf(post), like)).catch(() => { throw new PostError('check_failed'); }));
  }
}
