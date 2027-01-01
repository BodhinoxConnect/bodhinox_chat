// v2.4-a: "Run on recent comments" (behind IG_COMMENT_CATCHUP_ENABLED, with INSTAGRAM_ENABLED). An admin runs an
// active ig_comment automation again on the last 7 days of comments of 1-10 posts.
//
//   previewCatchup          reads the posts' comments from Meta, picks the ones the automation would take
//        (selectCatchupComments, pure) and stores ONLY their digit ids on a 'preview' run row, with skipped counts.
//        Comment text and usernames go into the response (5 samples) and nowhere else.
//   startCatchup            moves the preview to 'queued' and queues instagram.comment_catchup (dedupe igcu:<run id>)
//        in the same transaction, so the 202 never outruns the work. One queued or running run per account.
//   listCatchupRuns         the flow's newest runs with their reply outcomes (from the comment events).
//   handleCommentCatchupJob the worker reads the comments again and sends exactly the ids frozen at preview, oldest
//        first, each through the live path (process-webhook.ts recordCatchupComment): one comment event per comment
//        (UNIQUE, ON CONFLICT DO NOTHING), the sender lock, repeat rule and blocked check, one igpr job per comment
//        and run (dedupe igpr:<event id>:catchup:<run id>, so a claimed comment's finished live job never swallows it),
//        and private-reply.ts's one DM per comment (dispatchOnce), 700/hour guard, owner limits and 7-day expiry. A
//        comment something already took (a flow, a rule, another run) is skipped; one the webhook stored while
//        nothing took it is claimed. Two runs, or a run racing the webhook, answer each comment at most once. The public reply under old comments goes only when the admin ticked it,
//        and never under a comment staff answered (a Moderate page reply) or the account itself already replied to on Instagram
//        (answered_comment_ids, read by the job).
//
// No comment text, username or token is stored or logged: run rows keep digit ids, logs keep counts.
import { hasMinRole } from '@/lib/auth/roles';
import { getEntitlements, requireFeature } from '@/lib/billing/entitlements';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { effectiveTriggers } from '@/lib/flows/flow-triggers';
import type { IgCommentTriggerConfig } from '@/lib/flows/types';
import { auditTx, enqueueJobTx } from '@/lib/payments/ledger';
import { commentMatchesTrigger, postScopeMatch } from './comment-matching';
import { igCommentCatchupEnabled, igCommentMatchV2Enabled, igCommentSellingEnabled, igPostBindingsEnabled, instagramConfig, missingScopes } from './config';
import { asWorker, isUniqueViolation, readToken, type InstagramActor } from './connection';
import { InstagramError, type InstagramErrorCode } from './errors';
import { getMediaOwner, InstagramGraphInputError, isMetaThrottle, isMetaTokenInvalid, listMediaComments, onConnection } from './graph';
import { INSTAGRAM_COMMENT_CATCHUP_JOB } from './jobs';
import { settledPost } from './next-posts';
import { isOwnComment } from './own-comment';
import { PRIVATE_REPLY_WINDOW_MS } from './private-reply';
import { recordCatchupComment } from './process-webhook';

export const CATCHUP_MAX_POSTS = 10;
export const CATCHUP_MAX_COMMENTS = 200;
/** Graph pages per preview or run (25 comments a page). */
export const CATCHUP_PAGE_BUDGET = 20;
export const CATCHUP_PAGES_PER_POST = 4;
/** Meta's private-reply window less an hour, so the reply job still has time (the 7 days are unconfirmed). */
export const CATCHUP_WINDOW_MS = PRIVATE_REPLY_WINDOW_MS - 60 * 60 * 1000;
/** The job's own check is looser than the preview's by 50 minutes: the job sends what the preview froze. */
const RUN_WINDOW_MS = PRIVATE_REPLY_WINDOW_MS - 10 * 60 * 1000;
export const PREVIEW_TTL_MS = 15 * 60 * 1000;
export const SAMPLE_SIZE = 5;
const SAMPLE_TEXT = 140;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IG_ID = /^\d{1,32}$/;

export type CatchupStatus = 'preview' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

/** A comment as Graph lists it, with its post. In memory only. */
export interface CatchupComment {
  id: string;
  mediaId: string;
  text: string | null;
  timestamp: string | null;
  fromId: string | null;
  username: string | null;
  /** Hidden on Instagram (by the business or Meta's filter): never answered. */
  hidden: boolean;
  /** The account itself already replied under it on Instagram: a ticked public reply is not posted there. */
  ownReplied?: boolean;
}

export interface CatchupSkipped { window: number; handled: number; own: number; notMatching: number; overCap: number }

export interface SelectInput {
  comments: readonly CatchupComment[];
  triggers: readonly IgCommentTriggerConfig[];
  instagramAccountId: string;
  accountIgId: string;
  accountUsername: string | null;
  /** Comment ids something already took on this account (a flow, a rule, a run, a private reply): handled. */
  recorded: ReadonlySet<string>;
  /** `${mediaId}:${fromId}` of people with an earlier handled comment event on that post. */
  earlierPersons: ReadonlySet<string>;
  /** v3.3-a: IG_COMMENT_MATCH_V2_ENABLED. */
  matchV2Enabled?: boolean;
  now: Date;
}

const timeOf = (comment: CatchupComment): number => (comment.timestamp ? Date.parse(comment.timestamp) : Number.NaN);
/** Oldest first (no time sorts first), then by id: the same input always gives the same order. */
const sortKey = (comment: CatchupComment): number => { const at = timeOf(comment); return Number.isNaN(at) ? 0 : at; };
const oldestFirst = (a: CatchupComment, b: CatchupComment): number =>
  sortKey(a) - sortKey(b) || (a.id.length - b.id.length) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The comments the automation would take, oldest first, at most CATCHUP_MAX_COMMENTS, and why the others are left
 * out. Mirrors the live path: a person's repeat comment on a post (an earlier event there, or an earlier pick)
 * counts only for triggers set to every matching comment; a "next post" trigger not yet resolved never matches.
 */
export function selectCatchupComments(input: SelectInput): { selected: CatchupComment[]; skipped: CatchupSkipped } {
  const skipped: CatchupSkipped = { window: 0, handled: 0, own: 0, notMatching: 0, overCap: 0 };
  const selected: CatchupComment[] = [];
  const seen = new Set<string>();
  const ordered = [...new Map(input.comments.map((c) => [c.id, c])).values()].sort(oldestFirst);
  const now = input.now.getTime();
  for (const comment of ordered) {
    const at = timeOf(comment);
    if (Number.isNaN(at) || now - at > CATCHUP_WINDOW_MS) { skipped.window++; continue; }
    if (input.recorded.has(comment.id)) { skipped.handled++; continue; }
    // A comment hidden in the app or by Meta's filter: live automations never DM it on purpose either.
    if (comment.hidden) { skipped.notMatching++; continue; }
    if (isOwnComment({ fromIgsid: comment.fromId, fromUsername: comment.username ?? undefined }, input.accountIgId, input.accountUsername, true)) {
      skipped.own++; continue;
    }
    if (!comment.fromId) { skipped.notMatching++; continue; }
    const person = `${comment.mediaId}:${comment.fromId}`;
    const repeat = input.earlierPersons.has(person) || seen.has(person);
    const facts = { instagramAccountId: input.instagramAccountId, mediaId: comment.mediaId, text: comment.text ?? '',
      matchV2Enabled: input.matchV2Enabled };
    const matches = input.triggers.some((cfg) => (!repeat || cfg.comment_frequency === 'every_comment')
      && commentMatchesTrigger(cfg, facts) === 'yes');
    if (!matches) { skipped.notMatching++; continue; }
    if (selected.length >= CATCHUP_MAX_COMMENTS) { skipped.overCap++; continue; }
    selected.push(comment);
    seen.add(person);
  }
  return { selected, skipped };
}

// ---------------------------------------------------------------- helpers

function precheck(actor: InstagramActor): void {
  if (!instagramConfig() || !igCommentCatchupEnabled()) throw new InstagramError('instagram_not_enabled');
  if (!hasMinRole(actor.role, 'admin')) throw new InstagramError('forbidden');
}

/** Backlog 270: the post a "next post" trigger got in the line. */
export interface NextPostBound { next_after: Date; instagram_account_id: string; media_id: string }

/**
 * The ig_comment triggers that can run on a known post: an unresolved "next post" trigger is left out. One that got its post in
 * the line (`nextPosts`) runs on that post, as a 'specific' trigger on its Instagram account.
 */
export function catchupTriggers(version: { trigger_type: string; trigger_config: unknown; extra_triggers: unknown }, nextPosts: readonly NextPostBound[] = []): IgCommentTriggerConfig[] {
  return effectiveTriggers(version).flatMap((t) => {
    if (t.trigger_type !== 'ig_comment') return [];
    const cfg = t.config as unknown as IgCommentTriggerConfig;
    if (cfg.post_scope === 'next' && !(typeof cfg.resolved_media_id === 'string' && cfg.resolved_media_id)) {
      const bound = nextPosts.find((b) => new Date(b.next_after).getTime() === Date.parse(cfg.next_after ?? '')
        && (!cfg.instagram_account_id || cfg.instagram_account_id === b.instagram_account_id));
      return bound ? [{ ...cfg, post_scope: 'specific' as const, media_ids: [bound.media_id], instagram_account_id: bound.instagram_account_id }] : [];
    }
    // v2.4-c: an "any ad" trigger listens to live ad comments only, never to a post's older comments.
    if (cfg.any_ad === true || cfg.post_scope === 'ad') return [];
    return [cfg];
  });
}

/** v2.4-d: a caption-code binding, as withCaptionCodeBindings needs it. */
export interface CaptionCodeBound { code: string; instagram_account_id: string; media_id: string }

/**
 * v2.4-d: a caption-code trigger catches up on the post the worker bound it to, as a 'specific' trigger on that post's
 * Instagram account (its keywords and other settings kept). One still waiting for its post, or any while
 * igPostBindingsEnabled is false, is left out, as the webhook would never match it either.
 */
export function withCaptionCodeBindings(triggers: readonly IgCommentTriggerConfig[], bindings: readonly CaptionCodeBound[],
  enabled: boolean): IgCommentTriggerConfig[] {
  return triggers.flatMap((cfg) => {
    if (cfg.post_scope !== 'caption_code') return [cfg];
    const bound = enabled ? bindings.find((b) => b.code === cfg.caption_code
      && (!cfg.instagram_account_id || cfg.instagram_account_id === b.instagram_account_id)) : undefined;
    return bound ? [{ ...cfg, post_scope: 'specific' as const, media_ids: [bound.media_id], instagram_account_id: bound.instagram_account_id }] : [];
  });
}

interface FlowVersion { status: string; published_version_id: string | null; trigger_type: string | null; trigger_config: unknown;
  extra_triggers: unknown; channel_scope: string | null }

async function readFlow(tx: TenantTransaction, accountId: string, flowId: string): Promise<FlowVersion | null> {
  const [row] = await tx.$queryRaw<FlowVersion[]>`
    SELECT f.status, f.published_version_id::text AS published_version_id, v.trigger_type, v.trigger_config, v.extra_triggers, v.channel_scope
    FROM flows f LEFT JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id AND v.flow_id=f.id
    WHERE f.account_id=${accountId}::uuid AND f.id=${flowId}::uuid`;
  return row ?? null;
}

/** The active flow's published version and its usable comment triggers; not_found or flow_not_eligible otherwise. */
async function loadFlowTriggers(actor: InstagramActor, flowId: string): Promise<{ versionId: string; triggers: IgCommentTriggerConfig[] }> {
  return withTenant(actor, async (tx) => {
    await requireFeature(tx, actor.accountId, 'instagram');
    const flow = await readFlow(tx, actor.accountId, flowId);
    if (!flow) throw new InstagramError('not_found');
    if (flow.status !== 'active' || !flow.published_version_id || !flow.trigger_type
      || !['instagram', 'any'].includes(flow.channel_scope ?? '')) throw new InstagramError('flow_not_eligible');
    const nextPosts = igCommentSellingEnabled() ? await tx.$queryRaw<NextPostBound[]>`
      SELECT next_after, instagram_account_id::text AS instagram_account_id, media_id FROM instagram_next_post_bindings
      WHERE account_id=${actor.accountId}::uuid AND flow_id=${flowId}::uuid` : [];
    // One settled before the line existed: its post is known from the runs (next-posts.ts).
    if (igCommentSellingEnabled()) for (const t of effectiveTriggers({ trigger_type: flow.trigger_type, trigger_config: flow.trigger_config, extra_triggers: flow.extra_triggers })) {
      const old = t.trigger_type === 'ig_comment' ? await settledPost(tx, actor.accountId, flowId, t.config as unknown as IgCommentTriggerConfig) : null;
      if (old) nextPosts.push(old);
    }
    let triggers = catchupTriggers({ trigger_type: flow.trigger_type, trigger_config: flow.trigger_config, extra_triggers: flow.extra_triggers }, nextPosts);
    if (triggers.some((t) => t.post_scope === 'caption_code')) {
      const enabled = igPostBindingsEnabled(actor.accountId);
      const bindings = enabled ? await tx.$queryRaw<CaptionCodeBound[]>`
        SELECT code, instagram_account_id::text AS instagram_account_id, media_id FROM instagram_caption_code_bindings
        WHERE account_id=${actor.accountId}::uuid AND flow_id=${flowId}::uuid` : [];
      triggers = withCaptionCodeBindings(triggers, bindings, enabled);
    }
    if (!triggers.length) throw new InstagramError('flow_not_eligible');
    return { versionId: flow.published_version_id, triggers };
  });
}

interface AccountSecret { ig_user_id: string; username: string | null; access_token_enc: string | null; status: string;
  scopes: string[] | null; connection_kind: string | null }

/** Worker role: the account and its token (callers checked the workspace). The comments permission is required. */
export async function loadToken(accountId: string, instagramAccountId: string): Promise<{ secret: AccountSecret; token: string } | InstagramErrorCode> {
  const [secret] = await asWorker(accountId, (tx) => tx.$queryRaw<AccountSecret[]>`
    SELECT ig_user_id, username, access_token_enc, status, scopes, connection_kind FROM instagram_accounts
    WHERE account_id=${accountId}::uuid AND id=${instagramAccountId}::uuid`);
  if (!secret || secret.status === 'disconnected') return 'instagram_account_disconnected';
  if (missingScopes(secret.scopes ?? [], 'comments').length) return 'instagram_permission_missing';
  const token = readToken(secret);
  return token ? { secret, token } : 'instagram_token_invalid';
}

export function graphErrorCode(error: unknown): InstagramErrorCode {
  if (isMetaTokenInvalid(error)) return 'instagram_token_invalid';
  if (isMetaThrottle(error)) return 'rate_limited';
  if (error instanceof InstagramGraphInputError) return 'invalid_request';
  return 'meta_error';
}

/** Whether the post is this account's own: by the owner's id, else by username (Meta gives the id only to the account that published it). */
export async function isAccountPost(secret: AccountSecret, token: string, mediaId: string): Promise<boolean> {
  const media = await onConnection(secret.connection_kind, () => getMediaOwner(mediaId, token));
  return media.ownerId ? media.ownerId === secret.ig_user_id
    : Boolean(media.username && secret.username && media.username.toLowerCase() === secret.username.toLowerCase());
}

/** The posts' top-level comments, within the page budget; a post stops at a page wholly outside the window. */
async function fetchComments(secret: AccountSecret, token: string, mediaIds: readonly string[], now: Date): Promise<CatchupComment[]> {
  const kind = secret.connection_kind;
  const out: CatchupComment[] = [];
  let budget = CATCHUP_PAGE_BUDGET;
  for (const mediaId of mediaIds) {
    let after: string | undefined;
    for (let page = 0; page < CATCHUP_PAGES_PER_POST && budget > 0; page++) {
      budget--;
      const result = await onConnection(kind, () => listMediaComments(mediaId, token, after));
      for (const c of result.comments) {
        const ownReplied = c.replies.some((r) => isOwnComment({ fromIgsid: r.fromId, fromUsername: r.username ?? undefined }, secret.ig_user_id, secret.username, true));
        out.push({ id: c.id, mediaId, text: c.text, timestamp: c.timestamp, fromId: c.fromId, username: c.username, hidden: c.hidden === true, ownReplied });
      }
      const allOld = result.comments.length > 0 && result.comments.every((c) => c.timestamp !== null
        && now.getTime() - Date.parse(c.timestamp) > CATCHUP_WINDOW_MS);
      if (allOld || !result.next) break;
      after = result.next;
    }
  }
  return out;
}

/**
 * A queued or running run whose job is gone (out of attempts) would block the account for good. Runs send nothing
 * themselves (every DM goes through its own igpr job and intent), so it is settled failed / outcome_unknown.
 */
async function settleAbandonedRuns(accountId: string, instagramAccountId: string): Promise<void> {
  await asWorker(accountId, (tx) => tx.$executeRaw`UPDATE instagram_comment_catchup_runs r
    SET status='failed', error_code='outcome_unknown', finished_at=now()
    WHERE r.account_id=${accountId}::uuid AND r.instagram_account_id=${instagramAccountId}::uuid AND r.status IN ('queued','running')
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id=r.account_id AND j.dedupe_key='igcu:' || r.id::text
        AND j.status IN ('pending','running'))`);
}

// ---------------------------------------------------------------- preview

export interface CatchupPreviewInput { instagram_account_id?: string; media_ids?: string[]; public_reply?: boolean }
export interface CatchupPreview {
  runId: string;
  total: number;
  publicReply: boolean;
  /** The newest picks, for the admin's eyes only (never stored). */
  sample: { username: string | null; text: string; timestamp: string | null }[];
  skipped: CatchupSkipped;
  expiresAt: string;
}

export async function previewCatchup(actor: InstagramActor, flowId: string, body: CatchupPreviewInput): Promise<CatchupPreview> {
  precheck(actor);
  if (!UUID.test(flowId)) throw new InstagramError('not_found');
  const { versionId, triggers } = await loadFlowTriggers(actor, flowId);

  // The account: the triggers' one account, else the one asked for, which a trigger must listen on.
  const named = [...new Set(triggers.map((t) => t.instagram_account_id ?? null))];
  let instagramAccountId: string | null = named.length === 1 && named[0] ? named[0] : null;
  if (body.instagram_account_id !== undefined) {
    if (!UUID.test(body.instagram_account_id) || (instagramAccountId && instagramAccountId !== body.instagram_account_id)
      || !triggers.some((t) => !t.instagram_account_id || t.instagram_account_id === body.instagram_account_id)) {
      throw new InstagramError('invalid_request');
    }
    instagramAccountId = body.instagram_account_id;
  }
  if (!instagramAccountId) throw new InstagramError('invalid_request');
  const listening = triggers.filter((t) => !t.instagram_account_id || t.instagram_account_id === instagramAccountId);

  // The posts: the ones asked for (each must fit a trigger), else the triggers' own posts.
  const triggerPosts = new Set(listening.flatMap((t) => [
    ...(t.post_scope === 'specific' && Array.isArray(t.media_ids) ? t.media_ids : []),
    ...(t.post_scope === 'next' && t.resolved_media_id ? [t.resolved_media_id] : []),
  ]));
  let mediaIds: string[];
  if (body.media_ids !== undefined) {
    mediaIds = [...new Set(body.media_ids)];
    if (!mediaIds.length || mediaIds.length > CATCHUP_MAX_POSTS || !mediaIds.every((id) => IG_ID.test(id)
      && listening.some((t) => postScopeMatch(t, id) === 'yes'))) throw new InstagramError('invalid_request');
  } else {
    mediaIds = [...triggerPosts].filter((id) => IG_ID.test(id)).slice(0, CATCHUP_MAX_POSTS);
    if (!mediaIds.length) throw new InstagramError('invalid_request');
  }

  await withTenant(actor, async (tx) => {
    const [account] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM instagram_accounts WHERE account_id=${actor.accountId}::uuid AND id=${instagramAccountId}::uuid`;
    if (!account) throw new InstagramError('not_found');
    if (account.status === 'disconnected') throw new InstagramError('instagram_account_disconnected');
  });
  await settleAbandonedRuns(actor.accountId, instagramAccountId);
  const loaded = await loadToken(actor.accountId, instagramAccountId);
  if (typeof loaded === 'string') throw new InstagramError(loaded);

  const now = new Date();
  let comments: CatchupComment[];
  try {
    // Every post must be this account's own: an "any post" trigger accepts any id, and a trigger with no account may
    // name another connected account's post, so a token that reads several accounts' media would otherwise DM
    // another account's commenters from this one.
    for (const mediaId of mediaIds) {
      if (!(await isAccountPost(loaded.secret, loaded.token, mediaId))) throw new InstagramGraphInputError('Post of another account');
    }
    comments = await fetchComments(loaded.secret, loaded.token, mediaIds, now);
  } catch (error) {
    throw new InstagramError(graphErrorCode(error));
  }
  const ids = [...new Set(comments.map((c) => c.id))];
  const accountId = actor.accountId;
  return withTenant(actor, async (tx) => {
    // Handled: something took the comment. One the webhook stored while nothing took it (no_rule, no run, no
    // private-reply intent) is still open: the run claims it (process-webhook.ts recordCatchupEvent).
    const recorded = await tx.$queryRaw<{ comment_id: string }[]>`SELECT e.comment_id FROM instagram_comment_events e
      WHERE e.account_id=${accountId}::uuid AND e.instagram_account_id=${instagramAccountId}::uuid AND e.comment_id = ANY(${ids}::text[])
        AND (e.private_reply_status <> 'no_rule' OR e.flow_run_id IS NOT NULL OR e.rule_id IS NOT NULL OR e.catchup_run_id IS NOT NULL
          OR EXISTS (SELECT 1 FROM outbound_intents o WHERE o.account_id=e.account_id
            AND o.idempotency_key=${`${accountId}:ig_private_reply:`} || e.comment_id))`;
    // As the run's repeat rule: only a comment something took makes a later one a repeat (an ignored thread reply or
    // an automatically hidden comment, 'none', never does).
    const earlier = await tx.$queryRaw<{ media_id: string; from_igsid: string }[]>`SELECT DISTINCT media_id, from_igsid
      FROM instagram_comment_events WHERE account_id=${accountId}::uuid AND instagram_account_id=${instagramAccountId}::uuid
        AND media_id = ANY(${mediaIds}::text[]) AND from_igsid IS NOT NULL
        AND (flow_run_id IS NOT NULL OR catchup_run_id IS NOT NULL OR private_reply_status NOT IN ('no_rule','none'))`;
    const { selected, skipped } = selectCatchupComments({
      comments, triggers: listening, matchV2Enabled: igCommentMatchV2Enabled(), instagramAccountId, accountIgId: loaded.secret.ig_user_id, accountUsername: loaded.secret.username,
      recorded: new Set(recorded.map((r) => r.comment_id)), earlierPersons: new Set(earlier.map((r) => `${r.media_id}:${r.from_igsid}`)), now,
    });
    const publicReply = body.public_reply === true;
    const [run] = await tx.$queryRaw<{ id: string; created_at: Date }[]>`
      INSERT INTO instagram_comment_catchup_runs(account_id, instagram_account_id, flow_id, flow_version_id, media_ids, comment_ids, public_reply,
        skipped_window, skipped_handled, skipped_own, skipped_not_matching, skipped_over_cap, requested_by)
      VALUES(${accountId}::uuid, ${instagramAccountId}::uuid, ${flowId}::uuid, ${versionId}::uuid, ${mediaIds}::text[],
        ${selected.map((c) => c.id)}::text[], ${publicReply}, ${skipped.window}, ${skipped.handled}, ${skipped.own},
        ${skipped.notMatching}, ${skipped.overCap}, ${actor.userId}::uuid)
      RETURNING id::text AS id, created_at`;
    const sample = selected.slice(-SAMPLE_SIZE).reverse().map((c) => ({
      username: c.username, text: (c.text ?? '').slice(0, SAMPLE_TEXT), timestamp: c.timestamp,
    }));
    return {
      runId: run.id, total: selected.length, publicReply, sample, skipped,
      expiresAt: new Date(new Date(run.created_at).getTime() + PREVIEW_TTL_MS).toISOString(),
    };
  });
}

// ---------------------------------------------------------------- start

export async function startCatchup(actor: InstagramActor, flowId: string, runId: string): Promise<{ id: string; status: 'queued' }> {
  precheck(actor);
  if (!UUID.test(flowId) || !UUID.test(runId)) throw new InstagramError('not_found');
  const [owner] = await withTenant(actor, (tx) => tx.$queryRaw<{ instagram_account_id: string }[]>`
    SELECT instagram_account_id::text AS instagram_account_id FROM instagram_comment_catchup_runs
    WHERE account_id=${actor.accountId}::uuid AND id=${runId}::uuid AND flow_id=${flowId}::uuid`);
  if (!owner) throw new InstagramError('not_found');
  await settleAbandonedRuns(actor.accountId, owner.instagram_account_id);
  try {
    return await withTenant(actor, async (tx) => {
      const [run] = await tx.$queryRaw<{ status: string; expired: boolean; comments: number; posts: number }[]>`
        SELECT status, created_at < now() - make_interval(secs => ${PREVIEW_TTL_MS / 1000}::int) AS expired,
          cardinality(comment_ids) AS comments, cardinality(media_ids) AS posts
        FROM instagram_comment_catchup_runs
        WHERE account_id=${actor.accountId}::uuid AND id=${runId}::uuid AND flow_id=${flowId}::uuid FOR UPDATE`;
      if (!run || run.status !== 'preview') throw new InstagramError('not_found');
      if (run.expired) throw new InstagramError('catchup_expired');
      if (Number(run.comments) === 0) throw new InstagramError('invalid_request');
      await tx.$executeRaw`UPDATE instagram_comment_catchup_runs SET status='queued'
        WHERE account_id=${actor.accountId}::uuid AND id=${runId}::uuid`;
      await enqueueJobTx(tx, actor.accountId, INSTAGRAM_COMMENT_CATCHUP_JOB, { accountId: actor.accountId, runId }, `igcu:${runId}`);
      await auditTx(tx, actor.accountId, actor.userId, 'instagram.comment_catchup_started', runId,
        { flow_id: flowId, comments: Number(run.comments), posts: Number(run.posts) });
      return { id: runId, status: 'queued' as const };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new InstagramError('catchup_in_progress');
    throw error;
  }
}

// ---------------------------------------------------------------- list

export interface CatchupRunView {
  id: string; status: CatchupStatus; createdAt: string; finishedAt: string | null; total: number; publicReply: boolean;
  queuedCount: number; skippedAtRun: number; errorCode: string | null;
  /** The recorded comments' private reply status right now ('queued', 'sent', 'expired', 'rejected', 'unknown', ...). */
  replies: Record<string, number>;
}

export async function listCatchupRuns(actor: InstagramActor, flowId: string): Promise<CatchupRunView[]> {
  precheck(actor);
  if (!UUID.test(flowId)) throw new InstagramError('not_found');
  return withTenant(actor, async (tx) => {
    const [flow] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM flows
      WHERE account_id=${actor.accountId}::uuid AND id=${flowId}::uuid`;
    if (!flow) throw new InstagramError('not_found');
    const runs = await tx.$queryRaw<{ id: string; status: CatchupStatus; created_at: Date; finished_at: Date | null; total: number;
      public_reply: boolean; queued_count: number; skipped_at_run: number; error_code: string | null }[]>`
      SELECT id::text AS id, status, created_at, finished_at, cardinality(comment_ids) AS total, public_reply, queued_count,
        skipped_at_run, error_code
      FROM instagram_comment_catchup_runs WHERE account_id=${actor.accountId}::uuid AND flow_id=${flowId}::uuid
      ORDER BY created_at DESC, id DESC LIMIT 5`;
    const runIds = runs.map((r) => r.id);
    const counts = runIds.length ? await tx.$queryRaw<{ run: string; status: string; n: number }[]>`
      SELECT catchup_run_id::text AS run, private_reply_status AS status, count(*)::int AS n FROM instagram_comment_events
      WHERE account_id=${actor.accountId}::uuid AND catchup_run_id = ANY(${runIds}::uuid[]) GROUP BY 1, 2` : [];
    return runs.map((r) => ({
      id: r.id, status: r.status, createdAt: new Date(r.created_at).toISOString(),
      finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null, total: Number(r.total), publicReply: r.public_reply,
      queuedCount: r.queued_count, skippedAtRun: r.skipped_at_run, errorCode: r.error_code,
      replies: Object.fromEntries(counts.filter((c) => c.run === r.id).map((c) => [c.status, Number(c.n)])),
    }));
  });
}

// ---------------------------------------------------------------- worker

interface RunRow { id: string; instagram_account_id: string; flow_id: string; flow_version_id: string; media_ids: string[]; comment_ids: string[] }

/** The instagram.comment_catchup job: { accountId, runId }. */
export async function handleCommentCatchupJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const runId = payload.runId;
  if (typeof runId !== 'string' || !UUID.test(runId)) return;
  const end = (status: 'cancelled' | 'failed', errorCode: string) => asWorker(accountId, (tx) => tx.$executeRaw`
    UPDATE instagram_comment_catchup_runs SET status=${status}, error_code=${errorCode}, finished_at=now()
    WHERE account_id=${accountId}::uuid AND id=${runId}::uuid AND status IN ('queued','running')`);

  // Turned off after the click: nothing is recorded or sent.
  if (!instagramConfig() || !igCommentCatchupEnabled()) return void await end('cancelled', 'disabled');
  // A retry of the job finds the run 'running' and carries on: recorded comments are skipped below.
  const [run] = await asWorker(accountId, (tx) => tx.$queryRaw<RunRow[]>`
    UPDATE instagram_comment_catchup_runs SET status='running', started_at=COALESCE(started_at, now())
    WHERE account_id=${accountId}::uuid AND id=${runId}::uuid AND status IN ('queued','running')
    RETURNING id::text AS id, instagram_account_id::text AS instagram_account_id, flow_id::text AS flow_id,
      flow_version_id::text AS flow_version_id, media_ids, comment_ids`);
  if (!run) return;

  const check = await asWorker(accountId, async (tx): Promise<IgCommentTriggerConfig[] | 'plan' | 'flow_changed'> => {
    if ((await getEntitlements(tx, accountId)).features.instagram !== true) return 'plan';
    const flow = await readFlow(tx, accountId, run.flow_id);
    if (!flow || flow.status !== 'active' || flow.published_version_id !== run.flow_version_id || !flow.trigger_type) return 'flow_changed';
    return catchupTriggers({ trigger_type: flow.trigger_type, trigger_config: flow.trigger_config, extra_triggers: flow.extra_triggers });
  });
  if (typeof check === 'string') return void await end('cancelled', check);

  const loaded = await loadToken(accountId, run.instagram_account_id);
  if (typeof loaded === 'string') return void await end('failed', loaded);
  let comments: CatchupComment[];
  try {
    comments = await fetchComments(loaded.secret, loaded.token, run.media_ids, new Date());
  } catch (error) {
    // Nothing was recorded or sent: the admin can run it again.
    return void await end('failed', graphErrorCode(error));
  }
  const wanted = new Set(run.comment_ids);
  const found = [...new Map(comments.filter((c) => wanted.has(c.id)).map((c) => [c.id, c])).values()].sort(oldestFirst);
  const owner = { accountId, instagramAccountId: run.instagram_account_id };
  // The comments the account itself already replied to: postCommentPublicReply posts no ticked public reply there.
  const answered = found.filter((c) => c.ownReplied).map((c) => c.id);
  await asWorker(accountId, (tx) => tx.$executeRaw`UPDATE instagram_comment_catchup_runs SET answered_comment_ids=${answered}::text[]
    WHERE account_id=${accountId}::uuid AND id=${run.id}::uuid AND status='running'`);
  let queued = 0;
  for (const comment of found) {
    const at = timeOf(comment);
    if (Number.isNaN(at) || Date.now() - at > RUN_WINDOW_MS || !comment.fromId || comment.hidden
      || isOwnComment({ fromIgsid: comment.fromId, fromUsername: comment.username ?? undefined }, loaded.secret.ig_user_id, loaded.secret.username, true)) continue;
    const outcome = await recordCatchupComment(owner, {
      commentId: comment.id, mediaId: comment.mediaId, fromIgsid: comment.fromId, text: comment.text ?? '',
      parentCommentId: null, fromUsername: comment.username ?? undefined,
    }, { flowId: run.flow_id, runId: run.id, commentedAt: new Date(at) });
    if (outcome === 'queued') queued++;
  }
  // Counted from what is recorded, so a retried or parallel job reports the same numbers: a comment of this run
  // whose private reply job was queued. Everything else the preview counted was skipped at run time.
  await asWorker(accountId, (tx) => tx.$executeRaw`UPDATE instagram_comment_catchup_runs r
    SET status='done', finished_at=now(),
      queued_count=q.n, skipped_at_run=GREATEST(cardinality(r.comment_ids) - q.n, 0)
    FROM (SELECT count(*)::int AS n FROM instagram_comment_events e WHERE e.account_id=${accountId}::uuid
      AND e.catchup_run_id=${run.id}::uuid AND EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key='igpr:' || e.id::text || ':catchup:' || ${run.id}::text)) q
    WHERE r.account_id=${accountId}::uuid AND r.id=${run.id}::uuid AND r.status='running'`);
  console.info('[instagram] comment catch-up done', { comments: run.comment_ids.length, found: found.length, queued });
}
