// v3.3-d: what the Instagram > Posts screens know of the server (routes /api/instagram/posts): the shapes, the limits it will
// check again, and the calls. No React and no texts: every refusal is a fixed code the screens translate (post-texts.ts).
import { authFetch, authUpload } from '@/lib/auth/client';

export const POST_KINDS = ['picture', 'carousel', 'reel', 'story'] as const;
export type PostKind = (typeof POST_KINDS)[number];
export type PostStatus = 'draft' | 'scheduled' | 'preparing' | 'publishing' | 'published' | 'failed' | 'needs_look' | 'cancelled';
export type FileKind = 'picture' | 'video';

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
  reasonCode: string | null;
  createdBy: { id: string; name: string | null } | null;
  createdAt: string;
  updatedAt: string;
  /** In order; empty once the files of a finished post were deleted. */
  files: { id: string; mediaKind: FileKind; contentType: string; byteSize: number; width: number | null; height: number | null; altText: string | null }[];
  autoDm: AutoDm | null;
  /** Its status stays 'none' until the post is published. */
  firstComment: { text: string; status: 'none' | 'waiting' | 'posted' | 'failed' | 'unknown'; reasonCode: string | null } | null;
}
/** The comment automation of a post (v3.3-e). `flowId` null: it was deleted. `live`: turned on with this code. `linked`: it listens to this post. */
export interface AutoDm { flowId: string | null; flowName: string | null; code: string; live: boolean; linked: boolean }
/** An automation that waits for a post; `postId`: the post that has it already. */
export interface WaitingAutomation { flowId: string; name: string; code: string; live: boolean; postId: string | null }
export interface PostList { posts: PostView[]; total: number; page: number; pageSize: number; publishingEnabled: boolean }
export interface UploadedFile { id: string; mediaKind: FileKind; width: number | null; height: number | null }

// ---------------------------------------------------------------- limits (the server checks them again)

export const POST_LIMITS = {
  caption: 2200, firstComment: 2200, hashtags: 30, mentions: 20, altText: 1000, carouselMin: 2, carouselMax: 10, daysAhead: 90,
  pictureBytes: 16 * 1024 * 1024, videoBytes: 100_000_000,
} as const;
export const POST_ACCEPT = 'image/jpeg,image/png,image/webp,video/mp4,video/quicktime,.mov';
const TYPES: Record<string, FileKind> = {
  'image/jpeg': 'picture', 'image/png': 'picture', 'image/webp': 'picture', 'video/mp4': 'video', 'video/quicktime': 'video',
};
const EXTENSIONS: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp4: 'video/mp4', mov: 'video/quicktime',
};

/** A file's type, from its name where the device does not say it (a MOV on Windows). */
export const fileType = (file: Pick<File, 'type' | 'name'>): string =>
  file.type || EXTENSIONS[file.name.split('.').pop()?.toLowerCase() ?? ''] || '';
export const fileKindOf = (type: string): FileKind | null => (Object.hasOwn(TYPES, type) ? TYPES[type] : null);

/** Whether a kind takes this file at all; a carousel and a story take both. */
export const kindTakes = (kind: PostKind, file: FileKind): boolean =>
  !((kind === 'picture' && file === 'video') || (kind === 'reel' && file === 'picture'));

/** Why a file is refused before it is uploaded (null: it may go). */
export function uploadProblem(kind: PostKind, file: Pick<File, 'type' | 'name' | 'size'>): string | null {
  const fileKind = fileKindOf(fileType(file));
  if (!fileKind) return 'unsupported_type';
  if (!kindTakes(kind, fileKind)) return 'file_kind';
  if (!file.size) return 'unreadable';
  return file.size > (fileKind === 'picture' ? POST_LIMITS.pictureBytes : POST_LIMITS.videoBytes) ? 'too_large' : null;
}

// As the server counts them (src/lib/instagram/posts.ts), so the counters agree with what it refuses.
const HASHTAG = /[#＃][\p{L}\p{M}\p{N}_]+/gu;
const MENTION = /(?<![\p{L}\p{N}_.])@[A-Za-z0-9_][A-Za-z0-9_.]*/gu;
export const captionCounts = (caption: string) => ({
  characters: [...caption].length,
  hashtags: caption.match(HASHTAG)?.length ?? 0,
  mentions: caption.match(MENTION)?.length ?? 0,
});

/** As the server counts a first comment. */
export const commentLength = (text: string): number => [...text.trim()].length;

export type PostFileState = Pick<UploadedFile, 'mediaKind' | 'width' | 'height'> & { altText: string };
export interface PostContent { kind: PostKind; caption: string; files: readonly PostFileState[]; firstComment?: string }

/** Whether a picture has a shape the feed takes (4:5 to 1.91:1, with one pixel of rounding). */
const feedShapeFits = (width: number, height: number) => (width + 1) / height >= 4 / 5 && (width - 1) / height <= 1.91;

/** Why this cannot be saved as a draft, or (not a draft) published. The time is checked by timeProblem. */
export function contentProblem({ kind, caption, files, firstComment = '' }: PostContent, draft: boolean): string | null {
  const counts = captionCounts(caption);
  if (kind !== 'story' && caption.trim()) {
    if (counts.characters > POST_LIMITS.caption) return 'caption_too_long';
    if (counts.hashtags > POST_LIMITS.hashtags) return 'too_many_hashtags';
    if (counts.mentions > POST_LIMITS.mentions) return 'too_many_mentions';
  }
  if (kind !== 'story' && commentLength(firstComment) > POST_LIMITS.firstComment) return 'first_comment_too_long';
  if (kind !== 'story' && files.some((file) => file.mediaKind === 'picture' && file.altText.trim().length > POST_LIMITS.altText)) return 'alt_text_too_long';
  if (draft) return null;
  if (kind === 'carousel' ? files.length < POST_LIMITS.carouselMin || files.length > POST_LIMITS.carouselMax : files.length !== 1) return 'file_count';
  if (files.some((file) => !kindTakes(kind, file.mediaKind))) return 'file_kind';
  if ((kind === 'picture' || kind === 'carousel') && files.some((file) => file.width && file.height && !feedShapeFits(file.width, file.height))) return 'file_shape';
  return null;
}

export function timeProblem(at: Date, now: Date): 'time_past' | 'time_too_far' | null {
  if (at.getTime() < now.getTime()) return 'time_past';
  return at.getTime() - now.getTime() > POST_LIMITS.daysAhead * 86_400_000 ? 'time_too_far' : null;
}

// ---------------------------------------------------------------- states

export const isChangeable = (post: Pick<PostView, 'status'>): boolean => ['draft', 'scheduled', 'preparing'].includes(post.status);

/** The state in words: 'preparing' is the server's own step, shown as scheduled until its time, then as publishing. */
export function shownStatus(post: Pick<PostView, 'status' | 'scheduledAt'>, now: Date): Exclude<PostStatus, 'preparing'> {
  if (post.status !== 'preparing') return post.status;
  return post.scheduledAt && new Date(post.scheduledAt) <= now ? 'publishing' : 'scheduled';
}

/** Whether the server is about to change it by itself, so the screen looks again. */
export const isMoving = (post: Pick<PostView, 'status' | 'scheduledAt'>, now: Date): boolean =>
  post.status === 'publishing' || ((post.status === 'scheduled' || post.status === 'preparing') && !!post.scheduledAt && new Date(post.scheduledAt) <= now);

/** How often a screen looks again while a post is on its way. */
export const REFRESH_MS = 20_000;
export const isWaiting = (post: Pick<PostView, 'status' | 'scheduledAt'>): boolean => ['scheduled', 'preparing', 'publishing'].includes(post.status);

const NOT_PUBLISHED = ['missed_time', 'limit_reached', 'account_not_found', 'account_disconnected', 'token_invalid', 'permission_missing', 'workspace_blocked', 'publishing_off', 'meta_unreachable'];
/** A post that needs a look and may be on Instagram already: a person looks there first. With any other reason it is known not to be. */
export const maybePublished = (post: Pick<PostView, 'status' | 'reasonCode'>): boolean =>
  post.status === 'needs_look' && !NOT_PUBLISHED.includes(post.reasonCode ?? '');

// ---------------------------------------------------------------- calls

const POSTS = '/api/instagram/posts';
export const postFileUrl = (fileId: string): string => `${POSTS}/media/${encodeURIComponent(fileId)}`;

/** `range`: the calendar's days, `to` not included (62 days at most). */
export function postsUrl({ account, status, page, range }: { account: string | null; status: string; page: number; range?: { from: string; to: string } }): string {
  const query = new URLSearchParams();
  if (account) query.set('instagram_account_id', account);
  if (status) query.set('status', status);
  if (range) { query.set('from', range.from); query.set('to', range.to); }
  if (page) query.set('page', String(page));
  return query.size ? `${POSTS}?${query}` : POSTS;
}

export type Answer<T> = { ok: true; data: T } | { ok: false; code: string; post?: PostView };

/** The fixed code of a refusal. Some shared answers (sign-in, rate limit) carry a sentence instead: their status says enough. */
function codeOf(status: number, json: Record<string, unknown>): string {
  if (typeof json.error === 'string' && /^[a-z_]+$/.test(json.error)) return json.error;
  return status === 0 ? 'network' : status === 429 ? 'rate_limited' : status === 403 ? 'forbidden' : status === 404 ? 'not_found' : status === 402 ? 'plan' : 'generic';
}

async function call<T>(url: string, method = 'GET', body?: unknown): Promise<Answer<T>> {
  try {
    const res = await authFetch(url, {
      method, cache: 'no-store',
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const json = (await res.json()) as Record<string, unknown>;
    return res.ok ? { ok: true, data: json as T } : { ok: false, code: codeOf(res.status, json), post: json.post as PostView | undefined };
  } catch {
    // No answer, or one that is not ours: whether the server did it is not known.
    return { ok: false, code: 'network' };
  }
}

export interface PostBody {
  instagram_account_id: string;
  kind: PostKind;
  caption: string | null;
  share_to_feed: boolean;
  files: { id: string; alt_text: string | null }[];
  mode: 'now' | 'schedule' | 'draft';
  /** Null takes the time off a draft. */
  scheduled_at?: string | null;
  /** Both: null takes it off, left out keeps it. An automation is checked again whenever it is sent. */
  auto_dm?: { flow_id: string; code: string } | null;
  first_comment?: string | null;
}
type OnePost = { post: PostView };
const onePost = (id: string) => `${POSTS}/${encodeURIComponent(id)}`;

export const readPosts = (url: string) => call<PostList>(url);
/** Every page of a range. A post that changed its place between two pages is there once. */
export async function readAllPosts(url: string): Promise<Answer<PostList>> {
  const found = new Map<string, PostView>();
  for (let page = 0; ; page++) {
    const answer = await readPosts(page ? `${url}&page=${page}` : url);
    if (!answer.ok) return answer;
    const { posts, total, pageSize } = answer.data;
    for (const post of posts) found.set(post.id, post);
    if (!posts.length || (page + 1) * pageSize >= total) return { ok: true, data: { ...answer.data, page: 0, total: found.size, posts: [...found.values()] } };
  }
}
export const readAutomations = (account: string) =>
  call<{ automations: WaitingAutomation[] }>(`${POSTS}/automations?instagram_account_id=${encodeURIComponent(account)}`);
export const readPost = (id: string) => call<OnePost>(onePost(id));
export const createPost = (body: PostBody) => call<OnePost>(POSTS, 'POST', body);
export const changePost = (post: Pick<PostView, 'id' | 'version'>, body: PostBody) => call<OnePost>(onePost(post.id), 'PATCH', { version: post.version, ...body });
export const cancelPost = (post: Pick<PostView, 'id' | 'version'>) => call<OnePost>(onePost(post.id), 'PATCH', { version: post.version, status: 'cancelled' });
/** Only the time; everything else of the post stays. */
export const movePost = (post: Pick<PostView, 'id' | 'version'>, scheduledAt: string) => call<OnePost>(onePost(post.id), 'PATCH', { version: post.version, scheduled_at: scheduledAt });
export type Outcome = 'published' | 'try_again' | 'drop';
/** `scheduledAt`: only with try_again; without it the post goes out now. */
export const resolvePost = (id: string, outcome: Outcome, scheduledAt?: string) =>
  call<OnePost>(`${onePost(id)}/resolve`, 'POST', { outcome, ...(scheduledAt ? { scheduled_at: scheduledAt } : {}) });

export const copyFromLibrary = (libraryMediaId: string) => call<{ media: UploadedFile }>(`${POSTS}/media`, 'POST', { library_media_id: libraryMediaId });

export async function uploadPostFile(file: File, options: { signal: AbortSignal; onProgress: (share: number) => void }): Promise<Answer<{ media: UploadedFile }>> {
  const answer = await authUpload(`${POSTS}/media`, file, { contentType: fileType(file), ...options }).catch(() => ({ status: 0, json: {} as Record<string, unknown> }));
  return answer.status === 201 && answer.json.media
    ? { ok: true, data: { media: answer.json.media as UploadedFile } }
    : { ok: false, code: codeOf(answer.status, answer.json) };
}
