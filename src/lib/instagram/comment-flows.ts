// Which flows listen on an account's comments, and on which post. Shared by the webhook processor, which starts them
// (process-webhook.ts), and the search by a post link, which only names them (media-picker.ts), so both always agree.
import type { TenantTransaction } from '@/lib/db/tenant';
import { effectiveTriggers } from '@/lib/flows/flow-triggers';
import { flowOrderOf, placeIn } from '@/lib/flows/settings';
import type { FlowRow, IgCommentTriggerConfig } from '@/lib/flows/types';
import { captionCodeBinding } from './caption-codes';
import { isNextPost, triggerPostMatch, type MediaTime } from './comment-matching';
import { igAdCommentsEnabled, igCommentMatchV2Enabled, igCommentSellingEnabled, igPostBindingsEnabled } from './config';
import { flowsNextInLineFor, nextPostOf } from './next-posts';

/** The workspace and its Instagram account. */
interface Owner { accountId: string; instagramAccountId: string }

/** A flow that may take a comment: the active flows' published triggers, and drafts tested by this commenter (Stage 5). */
export interface CommentFlowRow {
  id: string;
  created_at: Date;
  status: FlowRow['status'];
  trigger_type: string;
  trigger_config: unknown;
  extra_triggers: unknown;
  /** A06: its place in the workspace's own order. */
  place: number;
}

/**
 * The flows that listen on `triggerType`: each active flow on its published
 * version (primary trigger or one of its extra triggers, Stage 5), plus the
 * drafts whose test usernames include this commenter's stored username on
 * this account (drafts first, as for messages), in the workspace's own order (A06), then oldest first. At most 120, cut
 * off after sorting, so a flow the workspace put first is always among them. This workspace only.
 * `withStopped` (the search, never the engine) adds stopped flows after the active ones, on their last published version.
 */
export async function commentFlowRows(tx: TenantTransaction, owner: Owner, triggerType: 'ig_comment' | 'ig_live_comment',
  scopes: readonly string[], igsid: string, withStopped = false): Promise<CommentFlowRow[]> {
  const extra = JSON.stringify([{ trigger_type: triggerType }]);
  const order = await flowOrderOf(tx, owner.accountId);
  const rows = await tx.$queryRaw<Omit<CommentFlowRow, 'place'>[]>`
    SELECT c.id::text AS id, c.created_at, c.status, c.trigger_type, c.trigger_config, c.extra_triggers FROM (
      SELECT f.id, f.created_at, f.status, v.trigger_type, v.trigger_config, v.extra_triggers
      FROM flows f JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id AND v.flow_id=f.id
      WHERE f.account_id=${owner.accountId}::uuid AND f.status = ANY(${withStopped ? ['active', 'paused'] : ['active']}::text[])
        AND (v.trigger_type=${triggerType} OR v.extra_triggers @> ${extra}::jsonb)
        AND v.channel_scope = ANY(${[...scopes]}::text[])
      UNION ALL
      SELECT f.id, f.created_at, f.status, f.trigger_type, f.trigger_config, f.extra_triggers
      FROM flows f JOIN contact_channel_identities i ON i.account_id=f.account_id
        AND i.instagram_account_id=${owner.instagramAccountId}::uuid AND i.external_id=${igsid}
      WHERE f.account_id=${owner.accountId}::uuid AND f.status='draft' AND f.channel_scope='instagram'
        AND cardinality(f.test_usernames)>0 AND ltrim(lower(btrim(i.username)), '@') = ANY(f.test_usernames)
        AND (f.trigger_type=${triggerType} OR f.extra_triggers @> ${extra}::jsonb)
    ) c
    -- A tester's draft first, a stopped flow last; flows without a place (null) after those with one.
    ORDER BY c.status='draft' DESC, c.status='active' DESC, array_position(${[...order]}::uuid[], c.id) NULLS LAST, c.created_at, c.id LIMIT 120`;
  const place = placeIn(order);
  return rows.map((row) => ({ ...row, place: place(row.id) }));
}

/** The flow's triggers of one kind, with their index in effectiveTriggers order. */
export function triggersOfType<T>(flow: CommentFlowRow, triggerType: string): Array<{ index: number; config: T }> {
  return effectiveTriggers(flow).flatMap((trigger, index) => (trigger.trigger_type === triggerType
    ? [{ index, config: trigger.config as unknown as T }] : []));
}

/**
 * The post a "next post" or caption-code trigger is bound to on this account; null while it waits, and for every other scope.
 * `draft`: a draft tested by its commenter, which never stands in the line for the next posts (backlog 270).
 */
export async function boundPost(tx: TenantTransaction, owner: Owner, flowId: string, config: IgCommentTriggerConfig, draft = false): Promise<string | null> {
  if (config.post_scope === 'next' && !config.resolved_media_id && typeof config.next_after === 'string'
    && Number.isFinite(Date.parse(config.next_after))) {
    if (igCommentSellingEnabled() && !draft) return nextPostOf(tx, owner.accountId, flowId, config);
    // The next post is the one the flow's first comment run started on (that run carries the media id).
    const [first] = await tx.$queryRaw<{ media_id: string | null }[]>`SELECT vars->>'ig_media_id' AS media_id
      FROM flow_runs WHERE account_id=${owner.accountId}::uuid AND flow_id=${flowId}::uuid
        AND started_at >= ${new Date(config.next_after)} AND vars->>'ig_media_id' IS NOT NULL
        AND vars->>'ig_ad_id' IS NULL
      ORDER BY started_at, id LIMIT 1`;
    return first?.media_id ?? null;
  }
  // v2.4-d: a caption-code trigger matches only the post the worker bound it to (never while the switches are off).
  if (config.post_scope === 'caption_code' && igPostBindingsEnabled(owner.accountId) && typeof config.caption_code === 'string') {
    return captionCodeBinding(tx, owner.accountId, flowId, config.caption_code, owner.instagramAccountId);
  }
  return null;
}

/** `chosen`: the trigger names this post (picked, next post or caption code); `every`: it listens on every post. */
export interface PostFlow { id: string; fit: 'chosen' | 'every' }

/**
 * A06 (130): the live and stopped flows whose published version listens on comments under this post, whatever the comment
 * says. `recent`: the account's newest posts, which decide a "next post" that no comment has settled yet, as in private-reply.ts.
 * Backlog 270: with the line, only the flow whose turn it is gets such a post; a stopped one is not in the line.
 */
export async function flowsForPost(tx: TenantTransaction, owner: Owner, mediaId: string, recent: readonly MediaTime[]): Promise<PostFlow[]> {
  const facts = { instagramAccountId: owner.instagramAccountId, mediaId, adId: null, adCommentsEnabled: igAdCommentsEnabled(), matchV2Enabled: igCommentMatchV2Enabled() };
  const found: PostFlow[] = [];
  let inLine: Set<string> | null = null;
  for (const flow of await commentFlowRows(tx, owner, 'ig_comment', ['instagram', 'any'], '', true)) {
    let fit: PostFlow['fit'] | null = null;
    for (const { config } of triggersOfType<IgCommentTriggerConfig>(flow, 'ig_comment')) {
      const match = triggerPostMatch(config, facts, await boundPost(tx, owner, flow.id, config));
      if (match === 'no') continue;
      if (match === 'check' && !(igCommentSellingEnabled() ? (inLine ??= await flowsNextInLineFor(tx, owner, mediaId, recent)).has(flow.id)
        : isNextPost(mediaId, recent, config.next_after))) continue;
      fit = config.post_scope === 'any' ? fit ?? 'every' : 'chosen';
    }
    if (fit) found.push({ id: flow.id, fit });
  }
  return found;
}
