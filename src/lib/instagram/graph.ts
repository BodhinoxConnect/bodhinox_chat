// Instagram Graph client (Phase 11). Instagram Login accounts use
// graph.instagram.com with an Instagram User token; accounts connected through
// a Facebook Page (Stage 4) or Instagram API with Unified Login use
// graph.facebook.com with a Page or Business Integration System User token.
// Every caller runs an account's calls inside onConnection(row.connection_kind,
// ...), which picks the host (graph-routing.test.ts holds every caller to it).
// The login calls at the end of this file name their own host. Phase 10
// (Meta Ads) is never called from here.
//
// Rules (as src/lib/meta-ads/graph.ts): the token travels in the Authorization
// header, except the token-exchange and refresh calls Meta defines with query
// parameters. A failed call throws a MetaApiError whose message is only
// "Meta API error: <status>" with Meta's code, subcode and fbtrace id; Meta's
// own text is never kept, so it cannot reach logs or DTOs. Every call has a
// timeout and goes through leaseFetch (the job lease inside a job, a plain fetch
// elsewhere). Every id placed in a path is checked first. Input that breaks a
// documented limit throws InstagramGraphInputError before any request; callers
// validate first so it never reaches dispatchOnce.
import { AsyncLocalStorage } from 'node:async_hooks';
import { leaseFetch } from '@/lib/jobs/lease';
import { isStaging } from '@/lib/runtime/app-env';
import { assertStagingRecipient, assertStagingWriteAllowed } from '@/lib/runtime/staging-guard';
import { MetaApiError, readMetaError } from '@/lib/whatsapp/meta-api';
import type { InstagramConnectionKind } from '@/types';
import {
  BASIC_SCOPE, COMMENTS_SCOPE, INSIGHTS_SCOPE, MESSAGES_SCOPE, PAGE_INSIGHTS_SCOPES, PAGE_LOGIN_SCOPES, PAGE_PUBLISH_SCOPES, PUBLISH_SCOPE, REQUIRED_SCOPES,
  type InstagramConfig, type PageLoginConfig, type UnifiedLoginConfig,
} from './config';
import {
  buttonTemplateFits, genericTemplateFits, iceBreakersFit, persistentMenuFits, quickRepliesFit, validCommentReply, validInstagramText,
  type IceBreaker, type IgGenericCard, type IgTemplateButton, type PersistentMenuItem, type QuickReply,
} from './graph-limits';
import type { CollabInvitePage } from './collab-invites';

export {
  INSTAGRAM_LIMITS, buttonTemplateFits, genericTemplateFits, iceBreakersFit, persistentMenuFits, quickRepliesFit, utf8Bytes,
  validCommentReply, validInstagramText, type IceBreaker, type IgGenericCard, type IgTemplateButton, type PersistentMenuItem,
  type QuickReply,
} from './graph-limits';

/** Pinned for Instagram only (Meta's Send Messages samples, checked 2026-11-04). Not META_API_VERSION. */
export const INSTAGRAM_GRAPH_VERSION = 'v26.0';
export const INSTAGRAM_GRAPH_HOST = 'https://graph.instagram.com';
const GRAPH_BASE = `${INSTAGRAM_GRAPH_HOST}/${INSTAGRAM_GRAPH_VERSION}`;
const AUTHORIZE_URL = 'https://www.instagram.com/oauth/authorize';
const CODE_EXCHANGE_URL = 'https://api.instagram.com/oauth/access_token';
const TIMEOUT_MS = 15_000;
const IG_ID = /^\d{1,32}$/;

export class InstagramGraphInputError extends Error {
  constructor(reason = 'Invalid Instagram request') {
    super(reason);
    this.name = 'InstagramGraphInputError';
  }
}

function assertId(value: string): string {
  if (!IG_ID.test(value)) throw new InstagramGraphInputError('Invalid Instagram object id');
  return value;
}

function assertText(text: string): string {
  if (!validInstagramText(text)) throw new InstagramGraphInputError('Instagram text must be 1-1000 bytes');
  return text;
}

/** A MetaApiError without Meta's message or details. */
function sanitize(error: MetaApiError): MetaApiError {
  return new MetaApiError(`Meta API error: ${error.httpStatus}`, {
    code: error.code,
    subcode: error.subcode,
    type: error.type,
    fbtraceId: error.fbtraceId,
    httpStatus: error.httpStatus,
  });
}

async function failure(response: Response): Promise<never> {
  throw sanitize(await readMetaError(response, `Meta API error: ${response.status}`));
}

type Params = Record<string, string | number | undefined>;

function withQuery(base: string, params: Params = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, String(value));
  const qs = query.toString();
  return `${base}${qs ? `?${qs}` : ''}`;
}

/**
 * Staging only (APP_ENV): a message to a person must go to an allow-listed Instagram id, and a comment
 * reply (private reply by comment_id, or POST /{comment-id}/replies) or a comment (POST /{media-id}/comments) needs `ig:comments`. Other POSTs
 * (subscriptions, tokens, profile settings) pass. Throws before the request is made.
 */
function stagingCheck(url: string, json: unknown): void {
  const recipient = json && typeof json === 'object' ? (json as { recipient?: unknown }).recipient : undefined;
  if (recipient && typeof recipient === 'object') {
    const id = (recipient as { id?: unknown }).id;
    if (id != null) assertStagingRecipient('instagram', String(id));
    else assertStagingRecipient('instagram_comment', 'comments');
    return;
  }
  let path = url;
  try { path = new URL(url).pathname; } catch { /* not absolute */ }
  if (/\/(replies|comments)\/?$/.test(path)) assertStagingRecipient('instagram_comment', 'comments');
}

async function call<T>(method: 'GET' | 'POST' | 'DELETE', url: string, token: string | null,
  options: { json?: unknown; form?: Record<string, string>; timeoutMs?: number } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let body: string | undefined;
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.json);
  } else if (options.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(options.form).toString();
  }
  if (method === 'POST' && isStaging()) stagingCheck(url, options.json);
  const response = await leaseFetch(url, { method, headers, body, signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS) });
  if (!response.ok) await failure(response);
  return parseIds(await response.text()) as T;
}

/**
 * Instagram returns some ids as JSON numbers above 2^53 (user_id from the code
 * exchange), which JSON.parse would round. Id-valued keys are read as strings.
 */
function parseIds(text: string): unknown {
  return JSON.parse(text.replace(/"(user_id|id|recipient_id|media_id)"\s*:\s*(\d{1,32})(?=\s*[,}\]])/g, '"$1":"$2"'));
}

// Stage 4: an account connected through a Facebook Page is reached on graph.facebook.com
// (same version, the Page token as the bearer). Unified Login accounts are reached on
// graph.facebook.com too (Meta's Unified Login version, the system user token, the
// Instagram account id in the path, the same request bodies). Callers wrap the calls
// for an account in onConnection(row.connection_kind, ...); a call outside any
// onConnection keeps graph.instagram.com. The login and token-refresh calls above never
// follow it: they are Instagram Login only.
export const FACEBOOK_GRAPH_HOST = 'https://graph.facebook.com';
const FACEBOOK_BASE = `${FACEBOOK_GRAPH_HOST}/${INSTAGRAM_GRAPH_VERSION}`;
/** Pinned for Unified Login (Meta's Unified Login guides, checked 2026-12-02). */
export const UNIFIED_GRAPH_VERSION = 'v27.0';
const UNIFIED_BASE = `${FACEBOOK_GRAPH_HOST}/${UNIFIED_GRAPH_VERSION}`;
const connectionKind = new AsyncLocalStorage<InstagramConnectionKind>();

/** A stored connection_kind, read defensively (null or an unknown value is Instagram Login, the original default). */
export function connectionKindOf(value: string | null | undefined): InstagramConnectionKind {
  return value === 'facebook_page' || value === 'unified' ? value : 'instagram_login';
}

/** Run Instagram calls for an account of this connection kind (the stored column value; null or absent: Instagram Login). */
export function onConnection<T>(kind: string | null | undefined, run: () => T): T {
  return connectionKind.run(connectionKindOf(kind), run);
}

/** The Graph base the current connection kind uses. */
function base(): string {
  const kind = connectionKind.getStore();
  return kind === 'unified' ? UNIFIED_BASE : kind === 'facebook_page' ? FACEBOOK_BASE : GRAPH_BASE;
}

const graph = (path: string, params?: Params) => withQuery(`${base()}/${path}`, params);
const str = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
const igId = (value: unknown): string | null => {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === 'string' && IG_ID.test(text) ? text : null;
};
const scopeList = (value: unknown): string[] => {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return raw.filter((s): s is string => typeof s === 'string').map((s) => s.trim())
    .filter((s) => /^[a-z_]{1,64}$/.test(s)).slice(0, 50);
};
const seconds = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;

// ---------------------------------------------------------------- login and tokens

/** The Instagram Login authorize URL (DM scopes, plus comments when asked, plus insights and publishing while v2.4-h and v3.3-d are on). */
export function buildAuthorizeUrl(config: Pick<InstagramConfig, 'appId' | 'redirectUri'>,
  input: { state: string; comments?: boolean; insights?: boolean; publish?: boolean }): string {
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(input.state)) throw new InstagramGraphInputError('Invalid OAuth state');
  const scopes = new Set<string>([...REQUIRED_SCOPES.dm, ...(input.comments ? REQUIRED_SCOPES.comments : []),
    ...(input.insights ? [INSIGHTS_SCOPE] : []), ...(input.publish ? [PUBLISH_SCOPE] : [])]);
  return withQuery(AUTHORIZE_URL, {
    client_id: config.appId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: [...scopes].join(','),
    state: input.state,
  });
}

export interface ShortLivedToken { accessToken: string; userId: string | null; scopes: string[] }

/** OAuth code -> short-lived (1 h) Instagram User token. */
export async function exchangeCode(config: Pick<InstagramConfig, 'appId' | 'appSecret' | 'redirectUri'>,
  code: string): Promise<ShortLivedToken> {
  if (typeof code !== 'string' || !code || code.length > 2048) throw new InstagramGraphInputError('Invalid OAuth code');
  const result = await call<Record<string, unknown> & { data?: Record<string, unknown>[] }>('POST', CODE_EXCHANGE_URL, null, {
    form: {
      client_id: config.appId,
      client_secret: config.appSecret,
      grant_type: 'authorization_code',
      redirect_uri: config.redirectUri,
      code: code.replace(/#_$/, ''),
    },
  });
  // Meta has returned both a flat object and { data: [ ... ] } for this call.
  const row = Array.isArray(result.data) ? (result.data[0] ?? {}) : result;
  const accessToken = typeof row.access_token === 'string' && row.access_token ? row.access_token : null;
  if (!accessToken) throw new MetaApiError('Meta API error: code exchange', { httpStatus: 502 });
  return { accessToken, userId: igId(row.user_id), scopes: scopeList(row.permissions) };
}

export interface LongLivedToken { accessToken: string; expiresInSeconds: number | null }

/** Short-lived -> 60-day token (GET /access_token?grant_type=ig_exchange_token). */
export async function exchangeLongLived(config: Pick<InstagramConfig, 'appSecret'>, shortToken: string): Promise<LongLivedToken> {
  const result = await call<{ access_token?: unknown; expires_in?: unknown }>('GET',
    withQuery(`${INSTAGRAM_GRAPH_HOST}/access_token`, {
      grant_type: 'ig_exchange_token', client_secret: config.appSecret, access_token: shortToken,
    }), null);
  if (typeof result.access_token !== 'string' || !result.access_token)
    throw new MetaApiError('Meta API error: token exchange', { httpStatus: 502 });
  return { accessToken: result.access_token, expiresInSeconds: seconds(result.expires_in) };
}

/** Refresh a long-lived token at least 24 h old (GET /refresh_access_token?grant_type=ig_refresh_token). */
export async function refreshToken(token: string): Promise<LongLivedToken> {
  const result = await call<{ access_token?: unknown; expires_in?: unknown }>('GET',
    withQuery(`${INSTAGRAM_GRAPH_HOST}/refresh_access_token`, { grant_type: 'ig_refresh_token', access_token: token }), null);
  if (typeof result.access_token !== 'string' || !result.access_token)
    throw new MetaApiError('Meta API error: token refresh', { httpStatus: 502 });
  return { accessToken: result.access_token, expiresInSeconds: seconds(result.expires_in) };
}

export interface InstagramMe { userId: string; username: string | null; name: string | null }

/** The professional account behind a token (user_id is the id webhooks carry in entry[].id; live check confirms). */
export async function getMe(token: string): Promise<InstagramMe> {
  const row = await call<Record<string, unknown>>('GET', graph('me', { fields: 'user_id,username,name' }), token);
  const userId = igId(row.user_id);
  if (!userId) throw new MetaApiError('Meta API error: me', { httpStatus: 502 });
  return { userId, username: str(row.username, 64), name: str(row.name, 500) };
}

/**
 * Profile facts for the follow gate and segments (Stage 2). Each is null when
 * Meta did not return it. Needs live capture: the field names follow Meta's
 * Instagram user-profile docs and are not yet seen on an Instagram Login app.
 */
export interface InstagramProfileFacts {
  /** The customer follows the business account (is_user_follow_business). */
  followsBusiness: boolean | null;
  /** The business account follows the customer (is_business_follow_user). */
  businessFollows: boolean | null;
  /** is_verified_user. */
  isVerified: boolean | null;
  followerCount: number | null;
}

export interface InstagramProfile {
  name: string | null;
  username: string | null;
  /** The customer's profile photo (profile_pic): an expiring Instagram CDN link. Only with `photo: true`, and only when it is one. */
  photoUrl?: string;
  /** Meta refused a requested field, so this was read without the photo: it does not say whether there is one. */
  photoRefused?: true;
  /** Present only when asked for with `facts: true`. */
  facts?: InstagramProfileFacts;
}

export const PROFILE_FACT_FIELDS = ['is_user_follow_business', 'is_business_follow_user', 'is_verified_user', 'follower_count'] as const;

const bool = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);

/** Hosts Meta serves Instagram profile photos from. */
const PHOTO_HOSTS = ['.cdninstagram.com', '.fbcdn.net'] as const;

/**
 * A profile_pic value kept only when it is an https link on Instagram's CDN
 * (at most 2048 characters): anything else (another host, http, a data: or
 * javascript: URL, credentials in the URL) is dropped, so the browser only
 * ever loads a photo from Meta.
 */
export function instagramPhotoUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  return PHOTO_HOSTS.some((suffix) => host.endsWith(suffix)) ? url.toString() : null;
}

/** Meta does not know or allow a requested field: code 100 (invalid parameter), but not subcode 33 (no such object). */
const isFieldRefusal = (error: unknown): boolean =>
  error instanceof MetaApiError && error.httpStatus === 400 && error.code === 100 && error.subcode !== 33;

const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

/**
 * A customer's display name and username (needs their consent; a 4xx means no
 * profile). With `facts: true` it also asks for the follow and verified fields,
 * with `photo: true` for profile_pic (Meta's documented user profile; needs live
 * capture, like the facts); without them the request is exactly the Phase 11 one.
 * When Meta refuses a field (code 100) of a read with the photo, the same read is
 * made once more without it, so the photo never costs the name.
 */
export async function getProfile(igsid: string, token: string, options: { facts?: boolean; photo?: boolean } = {}): Promise<InstagramProfile> {
  const read = (photo: boolean) => call<Record<string, unknown>>('GET', graph(assertId(igsid), {
    fields: ['name', 'username', ...(photo ? ['profile_pic'] : []), ...(options.facts ? PROFILE_FACT_FIELDS : [])].join(','),
  }), token);
  let photoRefused = false;
  const row = await read(!!options.photo).catch((error: unknown) => {
    if (!options.photo || !isFieldRefusal(error)) throw error;
    photoRefused = true;
    return read(false);
  });
  const profile: InstagramProfile = { name: str(row.name, 500), username: str(row.username, 64) };
  const photo = options.photo ? instagramPhotoUrl(row.profile_pic) : null;
  if (photo) profile.photoUrl = photo;
  if (photoRefused) profile.photoRefused = true;
  if (options.facts) profile.facts = {
    followsBusiness: bool(row.is_user_follow_business),
    businessFollows: bool(row.is_business_follow_user),
    isVerified: bool(row.is_verified_user),
    followerCount: count(row.follower_count),
  };
  return profile;
}

/**
 * Webhook fields this app subscribes to. `live_comments` (Stage 3) delivers
 * comments on the account's Instagram Live broadcasts, only while live; needs
 * live capture (its payload is built against Meta's documented shape).
 */
export type SubscribedField = 'messages' | 'messaging_postbacks' | 'comments' | 'live_comments' | 'message_edit' | 'messaging_referral';

/**
 * Subscribe this app to the account's webhook fields. Meta refuses the whole list for one field it does not take, and messages
 * must arrive whatever happens to an optional one. So a refusal is answered by a try without messaging_referral (A06: it may not
 * be ticked in the Meta app), then without message_edit (A04: only in Meta's change log), then without both.
 */
export async function subscribe(igUserId: string, token: string, fields: readonly SubscribedField[]): Promise<void> {
  if (fields.length === 0) throw new InstagramGraphInputError('No webhook fields');
  const tries = ([[], ['messaging_referral'], ['message_edit'], ['messaging_referral', 'message_edit']] as SubscribedField[][])
    .filter((left) => left.every((field) => fields.includes(field)));
  const notDone = new MetaApiError('Meta API error: subscribe', { httpStatus: 502 });
  for (const [i, left] of tries.entries()) {
    const wanted = [...new Set(fields)].filter((field) => !left.includes(field));
    try {
      const result = await call<{ success?: unknown }>('POST', graph(`${assertId(igUserId)}/subscribed_apps`, { subscribed_fields: wanted.join(',') }), token);
      if (result.success !== true) throw notDone;
      if (left.length) console.warn(`[instagram] ${left.join(' and ')} subscription refused`);
      return;
    } catch (error) {
      if (i === tries.length - 1 || !(error instanceof MetaApiError)) throw error;
      // With which code Meta refuses a field that is not ticked is not documented, so while it is asked for any clear refusal counts.
      const clear = error === notDone || (error.httpStatus >= 400 && error.httpStatus < 500 && !isMetaTokenInvalid(error) && !isMetaThrottle(error));
      const refused = error.code === 100 || (clear && wanted.includes('messaging_referral'));
      if (!refused) throw error;
    }
  }
}

/** Remove this app's webhook subscription (best effort on disconnect). */
export async function unsubscribe(igUserId: string, token: string): Promise<void> {
  await call<unknown>('DELETE', graph(`${assertId(igUserId)}/subscribed_apps`), token);
}

/**
 * The Instagram account itself (GET /{ig-user-id}?fields=id,username), for the
 * health probe of a Unified Login account: its /me is the system user, not the
 * Instagram account. Throws on Meta errors.
 */
export async function getInstagramAccount(igUserId: string, token: string): Promise<{ id: string; username: string | null }> {
  const row = await call<Record<string, unknown>>('GET', graph(assertId(igUserId), { fields: 'id,username' }), token);
  const id = igId(row.id);
  if (!id) throw new MetaApiError('Meta API error: account', { httpStatus: 502 });
  return { id, username: str(row.username, 64) };
}

// ---------------------------------------------------------------- media

export const MEDIA_PAGE_SIZE = 50;

export interface InstagramMedia {
  id: string;
  caption: string | null;
  mediaType: 'IMAGE' | 'VIDEO' | 'CAROUSEL_ALBUM' | null;
  /** An https Instagram CDN image for the picker (the video thumbnail for a video), or null. */
  previewUrl: string | null;
  /** The post's https://www.instagram.com/... link, or null. */
  permalink: string | null;
  timestamp: string | null;
  /** A reel (media_product_type REELS) rather than a feed post. */
  isReel: boolean;
}

/** One page of media and the cursor of the next page (null on the last page). */
export interface InstagramMediaPage {
  media: InstagramMedia[];
  next: string | null;
}

/** A Graph paging cursor as Meta issues it (opaque, URL-safe base64), checked before it reaches a URL. */
export const MEDIA_CURSOR = /^[A-Za-z0-9_\-=%]{1,512}$/;

const MEDIA_TYPES = new Set(['IMAGE', 'VIDEO', 'CAROUSEL_ALBUM']);
const httpsUrl = (value: unknown, host?: RegExp): string | null => {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (!host || host.test(url.hostname)) ? url.toString() : null;
  } catch {
    return null;
  }
};

/** The account's most recent posts, newest first (GET /{ig-user-id}/media). Only checked fields come back. */
export async function listMedia(igUserId: string, token: string): Promise<InstagramMedia[]> {
  return (await listMediaPage(igUserId, token)).media;
}

/**
 * One page of the account's posts and reels, newest first, starting after
 * `after` (a cursor from an earlier page). The cursor is checked before it is
 * put in the URL; `next` is the cursor of the following page, or null.
 */
export async function listMediaPage(igUserId: string, token: string, after?: string): Promise<InstagramMediaPage> {
  if (after !== undefined && !MEDIA_CURSOR.test(after)) throw new InstagramGraphInputError('Invalid media cursor');
  const result = await call<{ data?: unknown; paging?: { cursors?: { after?: unknown }; next?: unknown } }>('GET', graph(`${assertId(igUserId)}/media`, {
    fields: 'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp', limit: MEDIA_PAGE_SIZE, after,
  }), token);
  const cursor = result.paging?.cursors?.after;
  // Meta sends a next link only when another page exists; the cursor alone is also present on the last page.
  const next = typeof result.paging?.next === 'string' && typeof cursor === 'string' && MEDIA_CURSOR.test(cursor) ? cursor : null;
  return { media: mediaRows(result.data), next };
}

function mediaRows(data: unknown): InstagramMedia[] {
  const rows = Array.isArray(data) ? data.slice(0, MEDIA_PAGE_SIZE) : [];
  const media: InstagramMedia[] = [];
  for (const raw of rows) {
    const row = (raw ?? {}) as Record<string, unknown>;
    const id = igId(row.id);
    if (!id) continue;
    const mediaType = typeof row.media_type === 'string' && MEDIA_TYPES.has(row.media_type)
      ? row.media_type as InstagramMedia['mediaType'] : null;
    media.push({
      id,
      caption: str(row.caption, 300),
      mediaType,
      previewUrl: httpsUrl(mediaType === 'VIDEO' ? row.thumbnail_url : row.media_url),
      permalink: httpsUrl(row.permalink, /^(www\.)?instagram\.com$/),
      timestamp: typeof row.timestamp === 'string' && !Number.isNaN(Date.parse(row.timestamp))
        ? new Date(row.timestamp).toISOString() : null,
      isReel: row.media_product_type === 'REELS',
    });
  }
  return media;
}

/** v2.4-d: a recent post's caption, for matching a caption code. The caption lives in memory only: never stored or logged. */
export interface CaptionMedia { id: string; caption: string | null; timestamp: string | null; permalink: string | null }

const CAPTION_PAGE_SIZE = 25;
/** Instagram's caption maximum, so a code at the end of a long caption is still seen. */
const CAPTION_MAX = 2200;

/**
 * v2.4-d: the account's newest 25 posts with their full caption, publish time and permalink (GET /{ig-user-id}/media,
 * the read the post picker already makes). Rows with a bad id are dropped; captions are kept in memory only.
 */
export async function listRecentCaptions(igUserId: string, token: string): Promise<CaptionMedia[]> {
  const result = await call<{ data?: unknown }>('GET', graph(`${assertId(igUserId)}/media`, {
    fields: 'id,caption,timestamp,permalink', limit: CAPTION_PAGE_SIZE,
  }), token);
  const rows = Array.isArray(result.data) ? result.data.slice(0, CAPTION_PAGE_SIZE) : [];
  const media: CaptionMedia[] = [];
  for (const raw of rows) {
    const row = (raw ?? {}) as Record<string, unknown>;
    const id = igId(row.id);
    if (!id) continue;
    media.push({
      id,
      caption: str(row.caption, CAPTION_MAX),
      timestamp: typeof row.timestamp === 'string' && !Number.isNaN(Date.parse(row.timestamp))
        ? new Date(row.timestamp).toISOString() : null,
      permalink: httpsUrl(row.permalink, /^(www\.)?instagram\.com$/),
    });
  }
  return media;
}

// ---------------------------------------------------------------- messaging

export interface SendOptions {
  /** Staff composer send between 24 h and 7 days, only with INSTAGRAM_HUMAN_AGENT_ENABLED (window.ts decides). */
  humanAgentTag?: boolean;
  /** Quote this earlier message of the thread (Meta's mid) as an inline reply. */
  replyToMid?: string;
}

/** A Meta message id (mid) as Instagram issues it: opaque, URL-safe text. */
const MID = /^[A-Za-z0-9_=+/.:-]{1,512}$/;
export function validMessageMid(value: unknown): value is string {
  return typeof value === 'string' && MID.test(value);
}
function assertMid(value: string): string {
  if (!validMessageMid(value)) throw new InstagramGraphInputError('Invalid Instagram message id');
  return value;
}

/** Meta's reply_to object (Send API, "Send a reply"); nothing without a target. */
function replyFields(options: SendOptions): Record<string, unknown> {
  return options.replyToMid ? { reply_to: { mid: assertMid(options.replyToMid) } } : {};
}
export interface SentMessage { messageId: string; recipientId: string | null }

function tagFields(options: SendOptions): Record<string, string> {
  // (unconfirmed) exact tag field; the live check confirms it.
  return options.humanAgentTag ? { messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' } : {};
}

async function postMessage(igUserId: string, token: string, body: Record<string, unknown>): Promise<SentMessage> {
  const result = await call<{ message_id?: unknown; recipient_id?: unknown }>('POST',
    graph(`${assertId(igUserId)}/messages`), token, { json: body });
  // Accepted without an id: the outcome is ambiguous, so it is a 5xx (dispatchOnce records 'unknown').
  if (typeof result.message_id !== 'string' || !result.message_id || result.message_id.length > 512)
    throw new MetaApiError('Meta API error: send', { httpStatus: 502 });
  return { messageId: result.message_id, recipientId: igId(result.recipient_id) };
}

export async function sendText(igUserId: string, token: string, igsid: string, text: string,
  options: SendOptions = {}): Promise<SentMessage> {
  return postMessage(igUserId, token, {
    recipient: { id: assertId(igsid) }, ...tagFields(options), ...replyFields(options), message: { text: assertText(text) },
  });
}

/**
 * React to a message with a heart, or remove the business's reaction
 * (sender_action react / unreact). Instagram accepts only the "love" reaction.
 * Meta answers with the recipient only; a non-2xx throws a sanitized MetaApiError.
 */
export async function sendReaction(igUserId: string, token: string, igsid: string, mid: string, react: boolean): Promise<void> {
  await call<unknown>('POST', graph(`${assertId(igUserId)}/messages`), token, {
    json: {
      recipient: { id: assertId(igsid) },
      sender_action: react ? 'react' : 'unreact',
      payload: react ? { message_id: assertMid(mid), reaction: 'love' } : { message_id: assertMid(mid) },
    },
  });
}

/** Short: the typing indicator is a courtesy and must never hold up the reply. */
export const TYPING_TIMEOUT_MS = 3_000;

/** Show "typing..." to the customer (sender_action typing_on). No message is created. */
export async function sendTypingOn(igUserId: string, token: string, igsid: string): Promise<void> {
  await call<unknown>('POST', graph(`${assertId(igUserId)}/messages`), token, {
    json: { recipient: { id: assertId(igsid) }, sender_action: 'typing_on' },
    timeoutMs: TYPING_TIMEOUT_MS,
  });
}

export type InstagramAttachmentType = 'image' | 'audio' | 'video' | 'file';

export async function sendAttachment(igUserId: string, token: string, igsid: string,
  attachment: { type: InstagramAttachmentType; url: string }, options: SendOptions = {}): Promise<SentMessage> {
  if (!['image', 'audio', 'video', 'file'].includes(attachment.type)) throw new InstagramGraphInputError('Unsupported attachment');
  let parsed: URL;
  try { parsed = new URL(attachment.url); } catch { throw new InstagramGraphInputError('Invalid attachment URL'); }
  if (parsed.protocol !== 'https:' || attachment.url.length > 2048) throw new InstagramGraphInputError('Invalid attachment URL');
  return postMessage(igUserId, token, {
    recipient: { id: assertId(igsid) }, ...tagFields(options), ...replyFields(options),
    message: { attachment: { type: attachment.type, payload: { url: attachment.url } } },
  });
}

export async function sendQuickReplies(igUserId: string, token: string, igsid: string, text: string,
  replies: readonly QuickReply[], options: SendOptions = {}): Promise<SentMessage> {
  if (!quickRepliesFit(replies)) throw new InstagramGraphInputError('Quick replies do not fit');
  return postMessage(igUserId, token, {
    recipient: { id: assertId(igsid) }, ...tagFields(options),
    message: {
      text: assertText(text),
      quick_replies: replies.map((r) => ({ content_type: 'text', title: r.title.trim(), payload: r.payload })),
    },
  });
}

/**
 * One private reply to a comment (recipient: { comment_id }). With
 * `quickReplies` (the "Opening DM" button) the message carries them; a tap
 * opens the 24-hour window. Needs live capture: a private reply carrying a
 * quick reply is built against Meta's documented message shape, not yet seen
 * on an Instagram Login app (callers keep it behind INSTAGRAM_ENABLED).
 */
export async function sendPrivateReply(igUserId: string, token: string, commentId: string, text: string,
  quickReplies?: readonly QuickReply[]): Promise<SentMessage> {
  if (quickReplies !== undefined && !quickRepliesFit(quickReplies)) throw new InstagramGraphInputError('Quick replies do not fit');
  return postMessage(igUserId, token, {
    recipient: { comment_id: assertId(commentId) },
    message: {
      text: assertText(text),
      ...(quickReplies ? { quick_replies: quickReplies.map((r) => ({ content_type: 'text', title: r.title.trim(), payload: r.payload })) } : {}),
    },
  });
}

const templateButton = (button: IgTemplateButton) => button.type === 'web_url'
  ? { type: 'web_url', url: button.url, title: button.title.trim() }
  : { type: 'postback', title: button.title.trim(), payload: button.payload };

/**
 * A generic template: one card, or a gallery of up to 10 (image, title,
 * subtitle, link, up to 3 buttons each). Built against Meta's documented
 * generic-template shape for Instagram.
 */
export async function sendGenericTemplate(igUserId: string, token: string, igsid: string, cards: readonly IgGenericCard[],
  options: SendOptions = {}): Promise<SentMessage> {
  if (!genericTemplateFits(cards)) throw new InstagramGraphInputError('Cards do not fit');
  return postMessage(igUserId, token, {
    recipient: { id: assertId(igsid) }, ...tagFields(options),
    message: {
      attachment: {
        type: 'template',
        payload: {
          template_type: 'generic',
          elements: cards.map((card) => ({
            title: card.title.trim(),
            ...(card.subtitle ? { subtitle: card.subtitle.trim() } : {}),
            ...(card.imageUrl ? { image_url: card.imageUrl } : {}),
            ...(card.defaultUrl ? { default_action: { type: 'web_url', url: card.defaultUrl } } : {}),
            ...(card.buttons?.length ? { buttons: card.buttons.map(templateButton) } : {}),
          })),
        },
      },
    },
  });
}

/** A button template: text plus 1-3 real buttons (link or postback), not quick replies. */
export async function sendButtonTemplate(igUserId: string, token: string, igsid: string, text: string,
  buttons: readonly IgTemplateButton[], options: SendOptions = {}): Promise<SentMessage> {
  if (!buttonTemplateFits(text, buttons)) throw new InstagramGraphInputError('Buttons do not fit');
  return postMessage(igUserId, token, {
    recipient: { id: assertId(igsid) }, ...tagFields(options),
    message: { attachment: { type: 'template', payload: { template_type: 'button', text: text.trim(), buttons: buttons.map(templateButton) } } },
  });
}

export interface CommentReply { replyId: string }

/**
 * A public reply under a comment (POST /{comment-id}/replies). Callers send it
 * once per comment through dispatchOnce with the key `ig-comment-reply:{commentId}`.
 */
export async function replyToComment(commentId: string, token: string, text: string): Promise<CommentReply> {
  if (!validCommentReply(text)) throw new InstagramGraphInputError('Comment reply must be 1-2200 characters');
  const result = await call<{ id?: unknown }>('POST', graph(`${assertId(commentId)}/replies`), token, { json: { message: text.trim() } });
  const replyId = igId(result.id);
  // Accepted without an id: ambiguous, so a 5xx (dispatchOnce records 'unknown').
  if (!replyId) throw new MetaApiError('Meta API error: comment reply', { httpStatus: 502 });
  return { replyId };
}

/**
 * v3.3-e: a comment by the account itself under its own post (POST /{media-id}/comments). The worker posts it once per post, through
 * dispatchOnce with the key `ig-first-comment:{post id}`.
 */
export async function commentOnMedia(mediaId: string, token: string, text: string): Promise<{ commentId: string }> {
  if (!validCommentReply(text)) throw new InstagramGraphInputError('Comment must be 1-2200 characters');
  const result = await call<{ id?: unknown }>('POST', graph(`${assertId(mediaId)}/comments`), token, { json: { message: text.trim() } });
  const commentId = igId(result.id);
  // Accepted without an id: ambiguous, so a 5xx (dispatchOnce records 'unknown').
  if (!commentId) throw new MetaApiError('Meta API error: comment', { httpStatus: 502 });
  return { commentId };
}

/**
 * A comment as Meta has it now (GET /{comment-id}), for the AI comment
 * approval queue (Stage 3): Bodhinox stores no comment text, so the queue
 * reads it live, and a hidden or deleted comment (a 4xx) is never answered.
 * `text` is customer content: callers show it to staff and never log it.
 */
export interface InstagramComment {
  id: string;
  text: string | null;
  /** Hidden by the account (null when Meta did not say). */
  hidden: boolean | null;
  username: string | null;
  mediaId: string | null;
  timestamp: string | null;
}

export async function getComment(commentId: string, token: string): Promise<InstagramComment> {
  const row = await call<Record<string, unknown>>('GET',
    graph(assertId(commentId), { fields: 'id,text,hidden,timestamp,username,media' }), token);
  const id = igId(row.id);
  if (!id) throw new MetaApiError('Meta API error: comment', { httpStatus: 502 });
  const media = (row.media ?? {}) as Record<string, unknown>;
  return {
    id,
    text: typeof row.text === 'string' ? row.text.slice(0, 2200) : null,
    hidden: bool(row.hidden),
    username: str(row.username, 64),
    mediaId: igId(media.id),
    timestamp: typeof row.timestamp === 'string' && !Number.isNaN(Date.parse(row.timestamp))
      ? new Date(row.timestamp).toISOString() : null,
  };
}

// ---------------------------------------------------------------- comment moderation (igp-d)

export const MODERATION_PAGE_SIZE = 25;
export const MODERATION_REPLIES_MAX = 25;

/** A comment or reply as Meta has it now. `text` is customer content: shown to admins, never stored or logged. */
export interface ModerationReply {
  id: string;
  text: string | null;
  username: string | null;
  fromId: string | null;
  hidden: boolean | null;
  timestamp: string | null;
}
export interface ModerationComment extends ModerationReply { likeCount: number | null; replies: ModerationReply[] }
export interface ModerationCommentPage { comments: ModerationComment[]; next: string | null }

function moderationReply(raw: unknown): ModerationReply | null {
  const row = (raw ?? {}) as Record<string, unknown>;
  const id = igId(row.id);
  if (!id) return null;
  return {
    id,
    text: typeof row.text === 'string' ? row.text.slice(0, 2200) : null,
    username: str(row.username, 64),
    fromId: igId((row.from as { id?: unknown } | null | undefined)?.id),
    hidden: bool(row.hidden),
    timestamp: typeof row.timestamp === 'string' && !Number.isNaN(Date.parse(row.timestamp))
      ? new Date(row.timestamp).toISOString() : null,
  };
}

/** One page of a post's top-level comments with their first replies (GET /{ig-media-id}/comments). */
export async function listMediaComments(mediaId: string, token: string, after?: string): Promise<ModerationCommentPage> {
  if (after !== undefined && !MEDIA_CURSOR.test(after)) throw new InstagramGraphInputError('Invalid comment cursor');
  const result = await call<{ data?: unknown; paging?: { cursors?: { after?: unknown }; next?: unknown } }>('GET', graph(`${assertId(mediaId)}/comments`, {
    fields: 'id,text,timestamp,username,hidden,like_count,from,replies{id,text,timestamp,username,hidden,from}', limit: MODERATION_PAGE_SIZE, after,
  }), token);
  const comments: ModerationComment[] = [];
  for (const raw of Array.isArray(result.data) ? result.data.slice(0, MODERATION_PAGE_SIZE) : []) {
    const comment = moderationReply(raw);
    if (!comment) continue;
    const { like_count: likes, replies } = raw as { like_count?: unknown; replies?: { data?: unknown } | null };
    comments.push({
      ...comment,
      likeCount: count(likes),
      replies: (Array.isArray(replies?.data) ? replies.data.slice(0, MODERATION_REPLIES_MAX) : [])
        .map(moderationReply).filter((r): r is ModerationReply => r !== null),
    });
  }
  const cursor = result.paging?.cursors?.after;
  const next = typeof result.paging?.next === 'string' && typeof cursor === 'string' && MEDIA_CURSOR.test(cursor) ? cursor : null;
  return { comments, next };
}

/** Staging may touch comments only with `ig:comments`, like a comment reply. */
const assertStagingComments = () => { if (isStaging()) assertStagingRecipient('instagram_comment', 'comments'); };

/** Meta answers { success: true }; anything else is ambiguous, so a 5xx (dispatchOnce records 'unknown'). */
function assertModerated(result: { success?: unknown } | null): void {
  if (result?.success !== true) throw new MetaApiError('Meta API error: comment moderation', { httpStatus: 502 });
}

/** Hide or show a comment (POST /{ig-comment-id}?hide=). Meta keeps showing the account's own comments whatever is asked. */
export async function setCommentHidden(commentId: string, token: string, hide: boolean): Promise<void> {
  assertStagingComments();
  assertModerated(await call('POST', graph(assertId(commentId), { hide: String(hide) }), token));
}

/** Delete a comment under the account's own post (DELETE /{ig-comment-id}); it cannot be brought back. */
export async function deleteComment(commentId: string, token: string): Promise<void> {
  assertStagingComments();
  assertModerated(await call('DELETE', graph(assertId(commentId)), token));
}

/** Turn the comments of a post off or on (POST /{ig-media-id}?comment_enabled=, on both hosts; Meta refuses live videos). */
export async function setMediaCommentsEnabled(mediaId: string, token: string, enabled: boolean): Promise<void> {
  assertStagingComments();
  assertModerated(await call('POST', graph(assertId(mediaId), { comment_enabled: String(enabled) }), token));
}

/**
 * Who published a post (GET /{ig-media-id}?fields=owner,username), for v2.4-a's check that a post an admin named belongs
 * to the chosen account. Meta returns `owner` only to the account that published the media, else just `username`.
 */
export async function getMediaOwner(mediaId: string, token: string): Promise<{ ownerId: string | null; username: string | null }> {
  const row = await call<Record<string, unknown>>('GET', graph(assertId(mediaId), { fields: 'id,owner,username' }), token);
  return { ownerId: igId((row.owner as { id?: unknown } | null | undefined)?.id), username: str(row.username, 64) };
}

/** Whether a post takes comments, or null when Meta does not say (it leaves the field out for album children). */
export async function getMediaCommentsEnabled(mediaId: string, token: string): Promise<boolean | null> {
  const row = await call<Record<string, unknown>>('GET', graph(assertId(mediaId), { fields: 'id,is_comment_enabled' }), token);
  return bool(row.is_comment_enabled);
}

// ---------------------------------------------------------------- messenger profile

/**
 * Replace the account's ice breakers (conversation starters, at most 4); an
 * empty list removes them. Needs live capture: built against Meta's documented
 * messenger_profile shape for Instagram ({ platform: 'instagram', ice_breakers:
 * [{ call_to_actions, locale }] }), not yet seen on an Instagram Login app.
 * Callers keep it behind INSTAGRAM_ENABLED.
 */
export async function setIceBreakers(igUserId: string, token: string, items: readonly IceBreaker[]): Promise<void> {
  if (!iceBreakersFit(items)) throw new InstagramGraphInputError('Ice breakers do not fit');
  const url = graph(`${assertId(igUserId)}/messenger_profile`);
  const result = items.length === 0
    ? await call<{ result?: unknown }>('DELETE', url, token, { json: { platform: 'instagram', fields: ['ice_breakers'] } })
    : await call<{ result?: unknown }>('POST', url, token, {
      json: {
        platform: 'instagram',
        ice_breakers: [{ locale: 'default', call_to_actions: items.map((i) => ({ question: i.question.trim(), payload: i.payload })) }],
      },
    });
  if (result.result !== 'success') throw new MetaApiError('Meta API error: messenger profile', { httpStatus: 502 });
}

/**
 * Replace the account's persistent menu (Stage 3, at most 20 items: links and
 * postbacks); an empty list removes it. Postback payloads are our own codes
 * (`menu:<flow id>`, postback-payloads.ts). Needs live capture: built against
 * Meta's documented messenger_profile shape ({ platform: 'instagram',
 * persistent_menu: [{ locale, call_to_actions }] }), not yet seen on an
 * Instagram Login app. Callers keep it behind INSTAGRAM_ENABLED.
 */
export async function setPersistentMenu(igUserId: string, token: string, items: readonly PersistentMenuItem[]): Promise<void> {
  if (!persistentMenuFits(items)) throw new InstagramGraphInputError('Menu does not fit');
  const url = graph(`${assertId(igUserId)}/messenger_profile`);
  const result = items.length === 0
    ? await call<{ result?: unknown }>('DELETE', url, token, { json: { platform: 'instagram', fields: ['persistent_menu'] } })
    : await call<{ result?: unknown }>('POST', url, token, {
      json: {
        platform: 'instagram',
        persistent_menu: [{
          locale: 'default',
          call_to_actions: items.map((item) => item.type === 'web_url'
            ? { type: 'web_url', title: item.title.trim(), url: item.url, webview_height_ratio: 'full' }
            : { type: 'postback', title: item.title.trim(), payload: item.payload }),
        }],
      },
    });
  if (result.result !== 'success') throw new MetaApiError('Meta API error: messenger profile', { httpStatus: 502 });
}

// ---------------------------------------------------------------- Facebook Page login (Stage 4)
//
// The optional second way to connect (agencies, ads, Conversions API). Needs live
// capture: built against Meta's documented Facebook Login / Page endpoints, not yet
// seen with this app; callers keep it behind INSTAGRAM_PAGE_LOGIN_ENABLED. Tokens
// here are secrets: the user token and every Page token travel in the Authorization
// header (the code and long-lived exchanges use the query parameters Meta defines),
// are stored only encrypted by the caller, and never reach a browser API or a log.

/** The Facebook Login dialog (Page permissions; the Instagram account is chosen from the Pages afterwards). */
export function buildFacebookLoginUrl(config: Pick<PageLoginConfig, 'appId' | 'redirectUri'>,
  input: { state: string; insights?: boolean; publish?: boolean }): string {
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(input.state)) throw new InstagramGraphInputError('Invalid OAuth state');
  return withQuery(`https://www.facebook.com/${INSTAGRAM_GRAPH_VERSION}/dialog/oauth`, {
    client_id: config.appId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: [...new Set<string>([...PAGE_LOGIN_SCOPES, ...(input.insights ? PAGE_INSIGHTS_SCOPES : []), ...(input.publish ? PAGE_PUBLISH_SCOPES : [])])].join(','),
    state: input.state,
  });
}

export interface FacebookUserToken { accessToken: string; expiresInSeconds: number | null }

const facebookToken = (row: { access_token?: unknown; expires_in?: unknown }, what: string): FacebookUserToken => {
  if (typeof row.access_token !== 'string' || !row.access_token) throw new MetaApiError(`Meta API error: ${what}`, { httpStatus: 502 });
  return { accessToken: row.access_token, expiresInSeconds: seconds(row.expires_in) };
};

/** OAuth code -> Facebook user token (GET /oauth/access_token). */
export async function exchangeFacebookCode(config: PageLoginConfig, code: string): Promise<FacebookUserToken> {
  if (typeof code !== 'string' || !code || code.length > 2048) throw new InstagramGraphInputError('Invalid OAuth code');
  return facebookToken(await call<{ access_token?: unknown; expires_in?: unknown }>('GET',
    withQuery(`${FACEBOOK_BASE}/oauth/access_token`, {
      client_id: config.appId, client_secret: config.appSecret, redirect_uri: config.redirectUri, code,
    }), null), 'facebook code exchange');
}

/** Short-lived -> long-lived user token (a Page token read with it does not expire). */
export async function exchangeFacebookLongLived(config: Pick<PageLoginConfig, 'appId' | 'appSecret'>, shortToken: string): Promise<FacebookUserToken> {
  return facebookToken(await call<{ access_token?: unknown; expires_in?: unknown }>('GET',
    withQuery(`${FACEBOOK_BASE}/oauth/access_token`, {
      grant_type: 'fb_exchange_token', client_id: config.appId, client_secret: config.appSecret, fb_exchange_token: shortToken,
    }), null), 'facebook token exchange');
}

/** A Page the person manages that has an Instagram professional account linked. `pageToken` is a secret. */
export interface FacebookPageLink {
  pageId: string;
  pageName: string | null;
  pageToken: string;
  instagramUserId: string;
  instagramUsername: string | null;
}

/** The Pages the user manages with a linked Instagram account (GET /me/accounts); Pages without one are left out. */
export async function listPagesWithInstagram(userToken: string): Promise<FacebookPageLink[]> {
  const result = await call<{ data?: unknown }>('GET', withQuery(`${FACEBOOK_BASE}/me/accounts`, {
    fields: 'id,name,access_token,instagram_business_account{id,username}', limit: 100,
  }), userToken);
  const rows = Array.isArray(result.data) ? result.data.slice(0, 100) : [];
  const links: FacebookPageLink[] = [];
  for (const raw of rows) {
    const row = (raw ?? {}) as Record<string, unknown>;
    const ig = (row.instagram_business_account ?? {}) as Record<string, unknown>;
    const pageId = igId(row.id), instagramUserId = igId(ig.id);
    const pageToken = typeof row.access_token === 'string' && row.access_token ? row.access_token : null;
    if (!pageId || !instagramUserId || !pageToken) continue;
    links.push({ pageId, pageName: str(row.name, 500), pageToken, instagramUserId, instagramUsername: str(ig.username, 64) });
  }
  return links;
}

// The three calls below have one caller, src/lib/meta/page-subscription.ts: a Page can also carry the Meta Ads lead
// field, so nobody else may write or remove its subscription.
const PAGE_FIELD = /^[a-z_]{1,64}$/;

/** Subscribe this app to the Page's webhook fields (POST /{page-id}/subscribed_apps) with the Page token. */
export async function subscribePage(pageId: string, pageToken: string, fields: readonly string[]): Promise<void> {
  if (fields.length === 0 || !fields.every((f) => PAGE_FIELD.test(f))) throw new InstagramGraphInputError('No webhook fields');
  const result = await call<{ success?: unknown }>('POST',
    withQuery(`${FACEBOOK_BASE}/${assertId(pageId)}/subscribed_apps`, { subscribed_fields: [...new Set(fields)].join(',') }), pageToken);
  if (result.success !== true) throw new MetaApiError('Meta API error: page subscribe', { httpStatus: 502 });
}

/**
 * The webhook fields this Page sends our app (GET /{page-id}/subscribed_apps; the list can name other apps too).
 * Empty when our app is not on the Page; null when the answer does not tell.
 */
export async function pageSubscribedFields(pageId: string, pageToken: string): Promise<string[] | null> {
  const appId = process.env.META_APP_ID?.trim() || process.env.NEXT_PUBLIC_META_APP_ID?.trim();
  const result = await call<{ data?: unknown }>('GET', withQuery(`${FACEBOOK_BASE}/${assertId(pageId)}/subscribed_apps`, { fields: 'id,subscribed_fields', limit: 100 }), pageToken);
  if (!appId || !Array.isArray(result.data)) return null;
  const app = (result.data as ({ id?: unknown; subscribed_fields?: unknown } | null)[]).find((row) => String(row?.id) === appId);
  if (!app) return [];
  const fields = Array.isArray(app.subscribed_fields)
    ? app.subscribed_fields.filter((f): f is string => typeof f === 'string' && PAGE_FIELD.test(f)) : [];
  return fields.length ? fields : null;
}

/**
 * The Facebook Page linked to this Instagram account, when the login shared it (pages_show_list): Meta delivers
 * the account's DMs only once the app is subscribed to that Page. Null when no shared Page is linked to it; a
 * token without pages_show_list sees no Page (Meta answers with an empty list or a permission error).
 */
export async function linkedPage(token: string, instagramUserId: string): Promise<FacebookPageLink | null> {
  let links: FacebookPageLink[];
  try {
    links = await listPagesWithInstagram(token);
  } catch (error) {
    if (error instanceof MetaApiError && /^(10|100|200)(:|$)/.test(metaErrorCode(error) ?? '')) return null;
    throw error;
  }
  return links.find((link) => link.instagramUserId === instagramUserId) ?? null;
}

/** Remove this app from the Page, with every field it was subscribed to. */
export async function unsubscribePage(pageId: string, pageToken: string): Promise<void> {
  await call<unknown>('DELETE', `${FACEBOOK_BASE}/${assertId(pageId)}/subscribed_apps`, pageToken);
}

// ---------------------------------------------------------------- Unified Login
//
// Instagram API with Unified Login: a Facebook Login for Business configuration
// (config_id) on the Meta app. The person logs in with Instagram or Facebook,
// picks a business portfolio and the Instagram accounts to share; the code
// exchange gives a Business Integration System User token (SUAT) of that
// business. /me is the system user; the shared accounts come from
// /me/assigned_instagram_accounts. Built against Meta's documentation (read
// 2026-12-02); the live check before App Review confirms the shapes. Tokens are
// secrets: stored only encrypted by the caller, never in a browser API or a log.

/** The Facebook Login for Business dialog for a Unified Login configuration. */
export function buildUnifiedLoginUrl(config: Pick<UnifiedLoginConfig, 'appId' | 'redirectUri'>,
  input: { state: string; configId: string }): string {
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(input.state)) throw new InstagramGraphInputError('Invalid OAuth state');
  if (!/^\d{1,32}$/.test(input.configId)) throw new InstagramGraphInputError('Invalid configuration id');
  return withQuery('https://www.facebook.com/dialog/oauth', {
    client_id: config.appId,
    config_id: input.configId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    prompt: 'login',
    state: input.state,
  });
}

/** OAuth code -> system user token (no long-lived step: Meta issues it for the business). */
export async function exchangeUnifiedCode(config: Pick<UnifiedLoginConfig, 'appId' | 'appSecret' | 'redirectUri'>,
  code: string): Promise<FacebookUserToken> {
  if (typeof code !== 'string' || !code || code.length > 2048) throw new InstagramGraphInputError('Invalid OAuth code');
  return facebookToken(await call<{ access_token?: unknown; expires_in?: unknown }>('GET',
    withQuery(`${UNIFIED_BASE}/oauth/access_token`, {
      client_id: config.appId, client_secret: config.appSecret, redirect_uri: config.redirectUri, code: code.replace(/#_$/, ''),
    }), null), 'unified code exchange');
}

/** The client's business portfolio the system user belongs to (GET /me?fields=client_business_id), or null. */
export async function getClientBusinessId(token: string): Promise<string | null> {
  const row = await call<Record<string, unknown>>('GET', withQuery(`${UNIFIED_BASE}/me`, { fields: 'client_business_id' }), token);
  return igId(row.client_business_id);
}

/** An Instagram account the client shared with the app. */
export interface AssignedInstagramAccount { id: string; username: string | null }

/** The Instagram accounts shared through the login (GET /me/assigned_instagram_accounts), at most 50. */
export async function listAssignedInstagramAccounts(token: string): Promise<AssignedInstagramAccount[]> {
  const result = await call<{ data?: unknown }>('GET',
    withQuery(`${UNIFIED_BASE}/me/assigned_instagram_accounts`, { fields: 'id,username', limit: 50 }), token);
  const rows = Array.isArray(result.data) ? result.data.slice(0, 50) : [];
  const accounts: AssignedInstagramAccount[] = [];
  for (const raw of rows) {
    const row = (raw ?? {}) as Record<string, unknown>;
    const id = igId(row.id);
    if (id && !accounts.some((a) => a.id === id)) accounts.push({ id, username: str(row.username, 64) });
  }
  return accounts;
}

/** What debug_token says about a Unified Login token. */
export interface UnifiedTokenFacts {
  /** Meta's permission names the token carries. */
  permissions: string[];
  /** When the token expires, or null when it never does (expires_at 0 or absent). */
  expiresAt: Date | null;
}

/**
 * The permissions and expiry of a system user token (GET /debug_token with the
 * app token as the bearer; the inspected token is the query parameter Meta defines).
 */
export async function inspectUnifiedToken(config: Pick<UnifiedLoginConfig, 'appId' | 'appSecret'>, token: string): Promise<UnifiedTokenFacts> {
  const result = await call<{ data?: Record<string, unknown> }>('GET',
    withQuery(`${UNIFIED_BASE}/debug_token`, { input_token: token }), `${config.appId}|${config.appSecret}`);
  const data = result.data ?? {};
  if (data.is_valid === false) throw new MetaApiError('Meta API error: token invalid', { code: 190, httpStatus: 400 });
  const expires = typeof data.expires_at === 'number' && Number.isFinite(data.expires_at) && data.expires_at > 0
    ? new Date(data.expires_at * 1000) : null;
  return { permissions: scopeList(data.scopes), expiresAt: expires };
}

/**
 * The Instagram-Login-style scopes a Unified Login grant is recorded as, so every
 * feature gate (missingScopes) reads one vocabulary: instagram_basic plus
 * instagram_manage_messages give the DM scopes, instagram_manage_comments adds
 * comments and instagram_content_publish publishing. Empty when the DM permissions are not both granted.
 */
export function scopesFromUnifiedPermissions(granted: readonly string[]): string[] {
  const have = new Set(granted);
  const has = (facebook: string, instagram: string) => have.has(facebook) || have.has(instagram);
  if (!has('instagram_basic', BASIC_SCOPE) || !has('instagram_manage_messages', MESSAGES_SCOPE)) return [];
  return [BASIC_SCOPE, MESSAGES_SCOPE, ...(has('instagram_manage_comments', COMMENTS_SCOPE) ? [COMMENTS_SCOPE] : []),
    ...(has('instagram_content_publish', PUBLISH_SCOPE) ? [PUBLISH_SCOPE] : [])];
}

// Error classification shared with Phase 10 (same MetaApiError shape).
import { isMetaDmRefusal, isMetaThrottle as isMetaThrottleCode, isMetaTokenInvalid, metaErrorCode } from '@/lib/meta-ads/graph';
import { instagramAccountLimit } from './account-limit';
export { isMetaDmRefusal, isMetaTokenInvalid, metaErrorCode };
/** Retry later: the shared codes and Instagram's own rate limits (account-limit.ts). A temporary block (368) is not one: it needs a longer wait. */
export const isMetaThrottle = (error: unknown): boolean => isMetaThrottleCode(error) || instagramAccountLimit(error) === 'rate';

// ---------------------------------------------------------------- collaboration invites (A06 112)
// GET and POST /{ig-user-id}/collaboration_invites (Meta's IG User Collaboration reference, checked 2026-12-27): on
// graph.facebook.com only, with instagram_basic. Meta allows 300 reads and 50 answers per account in 24 hours.
const COLLAB_PAGE_SIZE = 25;

/** One page of the open invites. An answer without a list throws: "no invites" must never be a guess. */
async function collabInvitesPage(igUserId: string, token: string, after?: string): Promise<CollabInvitePage & { after: string | null }> {
  const result = await call<{ data?: unknown; paging?: { next?: unknown; cursors?: { after?: unknown } } } | null>('GET',
    graph(`${assertId(igUserId)}/collaboration_invites`, { limit: COLLAB_PAGE_SIZE, after }), token);
  if (!Array.isArray(result?.data)) throw new MetaApiError('Meta API error: collaboration invites', { httpStatus: 502 });
  const invites = result.data.slice(0, COLLAB_PAGE_SIZE).flatMap((raw: unknown) => {
    const row = (raw ?? {}) as Record<string, unknown>;
    const mediaId = igId(row.media_id);
    const picture = instagramPhotoUrl(row.media_url);
    return mediaId ? [{
      media_id: mediaId,
      owner: str(row.media_owner_username, 64),
      caption: str(row.caption, CAPTION_MAX),
      // Meta sends the video itself for a reel; that is no picture.
      picture_url: picture && !/\.(mp4|mov|m4v)$/i.test(new URL(picture).pathname) ? picture : null,
    }] : [];
  });
  return {
    invites, more: typeof result.paging?.next === 'string' || result.data.length >= COLLAB_PAGE_SIZE,
    after: str(result.paging?.cursors?.after, 1024),
  };
}

/** The open invites: Meta's first page and, when there is one, the next. A second page that fails leaves the first, with `more`. */
export async function listCollabInvites(igUserId: string, token: string): Promise<CollabInvitePage> {
  const first = await collabInvitesPage(igUserId, token);
  const second = first.more && first.after ? await collabInvitesPage(igUserId, token, first.after).catch(() => null) : null;
  if (!second) return { invites: first.invites, more: first.more };
  const seen = new Set(first.invites.map((invite) => invite.media_id));
  return { invites: [...first.invites, ...second.invites.filter((invite) => !seen.has(invite.media_id))], more: second.more };
}

/** Accept or decline one invite. True only when Meta says it is done; anything else is no clear answer. */
export async function answerCollabInvite(igUserId: string, token: string, mediaId: string, accept: boolean): Promise<boolean> {
  const result = await call<{ success?: unknown } | null>('POST',
    graph(`${assertId(igUserId)}/collaboration_invites`, { media_id: assertId(mediaId), accept: String(accept) }), token);
  return result?.success === true;
}

/** Meta refused a message because the person's messaging window is closed ("outside of allowed window"). */
export const isMetaWindowRefusal = (error: unknown): boolean => error instanceof MetaApiError && error.code === 10 && error.subcode === 2534022;

// ---------------------------------------------------------------- account insights (v2.4-h)
// GET /{ig-user-id}/insights (Meta's Instagram User Insights reference, checked 2026-12-18). Read-only; callers run it
// inside onConnection and keep it behind IG_INSIGHTS_ENABLED. The response's data array is returned unparsed: the
// parsers in account-insights.ts read it defensively (missing data is an empty set, not 0).
const INSIGHT_METRICS = new Set(['reach', 'follower_count', 'follower_demographics']);

export interface InsightsQuery {
  metrics: string[];
  period: 'day' | 'lifetime';
  metricType?: 'time_series' | 'total_value';
  breakdown?: 'age' | 'gender' | 'city';
  timeframe?: 'this_month';
  /** Unix seconds. */
  since?: number;
  until?: number;
}

const unixSeconds = (value: number | undefined): number | undefined => {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new InstagramGraphInputError('Invalid insights range');
  return value;
};

/** Account insights: the `data` array of /{id}/insights, or null when Meta sends none. */
export async function getAccountInsights(igUserId: string, token: string, q: InsightsQuery): Promise<unknown> {
  if (q.metrics.length === 0 || q.metrics.some((metric) => !INSIGHT_METRICS.has(metric))) {
    throw new InstagramGraphInputError('Unsupported insights metric');
  }
  const since = unixSeconds(q.since);
  const until = unixSeconds(q.until);
  const result = await call<{ data?: unknown }>('GET', graph(`${assertId(igUserId)}/insights`, {
    metric: q.metrics.join(','), period: q.period, metric_type: q.metricType, breakdown: q.breakdown, timeframe: q.timeframe,
    since, until,
  }), token);
  return result && typeof result === 'object' ? result.data ?? null : null;
}

/** The account's total followers (node field followers_count), or null when absent or not a count. */
export async function getFollowersCount(igUserId: string, token: string): Promise<number | null> {
  const row = await call<Record<string, unknown>>('GET', graph(assertId(igUserId), { fields: 'followers_count' }), token);
  return row && typeof row === 'object' ? count(row.followers_count) : null;
}

// ---------------------------------------------------------------- publishing (v3.3-d)
// Meta's Content Publishing guide and references (read 2026-12-26): a container is made from a link Meta downloads itself, then
// published once it is FINISHED. Callers run these inside onConnection and keep them behind IG_PUBLISHING_ENABLED. The links are
// signed and secret, so they travel in the JSON body, never in an address; nothing here is logged. Only publishContainer makes
// something public, and only dispatchOnce may call it.

/** One file of a post; `url` is a signed link that must work without signing in while Meta downloads it. */
export type PublishFile =
  | { type: 'picture'; url: string; altText?: string | null }
  | { type: 'video'; url: string };

export type PublishContainer =
  | { kind: 'picture'; file: Extract<PublishFile, { type: 'picture' }>; caption?: string | null }
  | { kind: 'reel'; file: Extract<PublishFile, { type: 'video' }>; caption?: string | null; shareToFeed: boolean }
  | { kind: 'story'; file: PublishFile }
  /** `children` are the container ids createCarouselItem returned, in the order to show. */
  | { kind: 'carousel'; children: readonly string[]; caption?: string | null };

export const PUBLISH_LIMITS = { captionChars: 2200, hashtags: 30, mentions: 20, altTextChars: 1000, carouselMin: 2, carouselMax: 10 } as const;

/** Meta reads the link of a picture before it answers, so a container may take longer than other calls. */
const CONTAINER_TIMEOUT_MS = 30_000;
const PUBLISH_TIMEOUT_MS = 60_000;

function fileFields(file: PublishFile): Record<string, string> {
  if (!httpsUrl(file.url)) throw new InstagramGraphInputError('Invalid media link');
  if (file.type === 'video') return { video_url: file.url };
  const altText = file.altText?.trim();
  if (altText && altText.length > PUBLISH_LIMITS.altTextChars) throw new InstagramGraphInputError('Alt text is too long');
  return { image_url: file.url, ...(altText ? { alt_text: altText } : {}) };
}

function captionField(caption: string | null | undefined): Record<string, string> {
  if (!caption?.trim()) return {};
  if ([...caption].length > PUBLISH_LIMITS.captionChars) throw new InstagramGraphInputError('Caption is too long');
  return { caption };
}

async function postContainer(igUserId: string, token: string, json: Record<string, unknown>): Promise<string> {
  const id = igId((await call<{ id?: unknown }>('POST', graph(`${assertId(igUserId)}/media`), token, { json, timeoutMs: CONTAINER_TIMEOUT_MS })).id);
  if (!id) throw new MetaApiError('Meta API error: container', { httpStatus: 502 });
  return id;
}

/** One item of a carousel: a container that cannot be published by itself. Nothing is public. */
export async function createCarouselItem(igUserId: string, token: string, file: PublishFile): Promise<string> {
  return postContainer(igUserId, token, { ...fileFields(file), ...(file.type === 'video' ? { media_type: 'VIDEO' } : {}), is_carousel_item: true });
}

/** The container of a whole post (POST /{ig-user-id}/media). Nothing is public yet, so it may be made again. */
export async function createContainer(igUserId: string, token: string, post: PublishContainer): Promise<string> {
  switch (post.kind) {
    case 'picture': return postContainer(igUserId, token, { ...fileFields(post.file), ...captionField(post.caption) });
    case 'reel': return postContainer(igUserId, token, {
      media_type: 'REELS', ...fileFields(post.file), ...captionField(post.caption), share_to_feed: post.shareToFeed,
    });
    // Alt text is for feed pictures only.
    case 'story': return postContainer(igUserId, token, {
      media_type: 'STORIES', ...fileFields(post.file.type === 'picture' ? { type: 'picture', url: post.file.url } : post.file),
    });
    case 'carousel': {
      if (post.children.length < PUBLISH_LIMITS.carouselMin || post.children.length > PUBLISH_LIMITS.carouselMax)
        throw new InstagramGraphInputError('A carousel has 2 to 10 items');
      return postContainer(igUserId, token, { media_type: 'CAROUSEL', children: post.children.map(assertId).join(','), ...captionField(post.caption) });
    }
  }
}

const CONTAINER_STATES = ['IN_PROGRESS', 'FINISHED', 'PUBLISHED', 'ERROR', 'EXPIRED'] as const;
export type ContainerState = (typeof CONTAINER_STATES)[number];

/**
 * Meta's state of a container (ask at most once a minute). `errorCode` is the number Meta names in its text for an ERROR
 * (2207026: the video's format), never the text. A state we do not know throws a 502.
 */
export async function getContainerState(containerId: string, token: string): Promise<{ state: ContainerState; errorCode: string | null }> {
  const row = await call<{ status_code?: unknown; status?: unknown }>('GET', graph(assertId(containerId), { fields: 'status_code,status' }), token);
  const state = CONTAINER_STATES.find((known) => known === row.status_code);
  if (!state) throw new MetaApiError('Meta API error: container state', { httpStatus: 502 });
  const errorCode = state === 'ERROR' && typeof row.status === 'string' ? /\b2207\d{3}\b/.exec(row.status)?.[0] ?? null : null;
  return { state, errorCode };
}

/**
 * Publishes a FINISHED container (POST /{ig-user-id}/media_publish): the post is public from here on. Accepted without an id
 * is unclear, so a 5xx (dispatchOnce records 'unknown'). Staging refuses it before Meta is called.
 */
export async function publishContainer(igUserId: string, token: string, containerId: string): Promise<{ mediaId: string }> {
  assertStagingWriteAllowed('instagram_post');
  const result = await call<{ id?: unknown }>('POST', graph(`${assertId(igUserId)}/media_publish`), token,
    { json: { creation_id: assertId(containerId) }, timeoutMs: PUBLISH_TIMEOUT_MS });
  const mediaId = igId(result.id);
  if (!mediaId) throw new MetaApiError('Meta API error: publish', { httpStatus: 502 });
  return { mediaId };
}

/** The account's own daily limit and what is used of it (GET /{ig-user-id}/content_publishing_limit); null when Meta does not tell. */
export async function getPublishingLimit(igUserId: string, token: string): Promise<{ used: number; total: number } | null> {
  const result = await call<{ data?: unknown }>('GET', graph(`${assertId(igUserId)}/content_publishing_limit`, { fields: 'config,quota_usage' }), token);
  const row = (Array.isArray(result.data) ? result.data[0] : null) as { quota_usage?: unknown; config?: { quota_total?: unknown } } | null;
  const used = count(row?.quota_usage), total = count(row?.config?.quota_total);
  return used === null || total === null ? null : { used, total };
}

export interface PublishedPost { mediaId: string; permalink: string | null; publishedAt: string }

/** The link and time of a post we know the id of. */
export async function getPublishedPost(mediaId: string, token: string): Promise<{ permalink: string | null; publishedAt: string | null }> {
  const row = await call<Record<string, unknown>>('GET', graph(assertId(mediaId), { fields: 'id,permalink,timestamp' }), token);
  return { permalink: httpsUrl(row.permalink, /^(www\.)?instagram\.com$/), publishedAt: isoTime(row.timestamp) };
}

const isoTime = (value: unknown): string | null =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null;
const sameCaption = (value: unknown): string => (typeof value === 'string' ? value : '').normalize('NFC').replace(/\r\n?/g, '\n').trim();

/**
 * After an unclear publish whose container says PUBLISHED: the post it became, or null when none or more than one of the
 * newest 25 posts (stories: of the live stories) has the same kind and caption and a time from `since` on. A post found with
 * null is still published; only its id stays unknown.
 */
export async function findPublishedPost(igUserId: string, token: string,
  post: { kind: PublishContainer['kind']; caption: string | null; since: Date }): Promise<PublishedPost | null> {
  const story = post.kind === 'story';
  const result = await call<{ data?: unknown }>('GET', graph(`${assertId(igUserId)}/${story ? 'stories' : 'media'}`, {
    fields: 'id,caption,media_type,media_product_type,permalink,timestamp', limit: CAPTION_PAGE_SIZE,
  }), token);
  const wanted = { picture: 'IMAGE', carousel: 'CAROUSEL_ALBUM', reel: 'VIDEO', story: null }[post.kind];
  // Meta's times have whole seconds.
  const since = Math.floor(post.since.getTime() / 1000) * 1000;
  const found: PublishedPost[] = [];
  for (const raw of Array.isArray(result.data) ? result.data.slice(0, CAPTION_PAGE_SIZE) : []) {
    const row = (raw ?? {}) as Record<string, unknown>;
    const mediaId = igId(row.id), publishedAt = isoTime(row.timestamp);
    if (!mediaId || !publishedAt || Date.parse(publishedAt) < since) continue;
    if (wanted && row.media_type !== wanted) continue;
    if (!story && sameCaption(row.caption) !== sameCaption(post.caption)) continue;
    found.push({ mediaId, permalink: httpsUrl(row.permalink, /^(www\.)?instagram\.com$/), publishedAt });
  }
  return found.length === 1 ? found[0] : null;
}
