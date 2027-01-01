// Backlog 270: several automations wait in line for the account's next posts (IG_COMMENT_SELLING_ENABLED).
//
// Before, a "next post" trigger was settled by the first run its flow started, so two waiting ones both took the same post.
// With the switch on, a post goes to one of them and the row in instagram_next_post_bindings says so:
//
//   the line   the ig_comment triggers with post_scope 'next' of active flows' published versions that have no post yet, the
//              one chosen first (next_after) at the front. Pausing or deleting one closes the gap; a paused one that goes live
//              again has its old place, because its next_after did not change.
//   a post     goes to the first in line that listens on its Instagram account and was chosen, and made, before the post
//              was published. Oldest post first. Nobody's keywords count here: a post is not kept back for a comment.
//   when       before a comment job decides on a "next post" (private-reply.ts), and in the instagram.next_post_poll job,
//              at most every 2 minutes per workspace that crm_instagram_next_post_accounts() lists (30 days per wait; after
//              that only a comment settles it).
//
// Meta is read outside the transaction; then one workspace at a time (advisory lock) reads the line again and inserts. The
// two unique keys (a post once, a wait once) hold even without the lock. The jobs only read from Meta and send nothing.
//
// Automations settled before the switch keep their post: it is still read from their runs, and it is not given away.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { hasMinRole } from '@/lib/auth/roles';
import { effectiveTriggers } from '@/lib/flows/flow-triggers';
import type { IgCommentTriggerConfig } from '@/lib/flows/types';
import { decrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { usesCommentMatchV2 } from './comment-matching';
import { igCommentMatchV2Enabled, igCommentSellingEnabled, instagramConfig } from './config';
import type { InstagramActor } from './connection';
import { InstagramError } from './errors';
import { listMedia, onConnection } from './graph';
import { INSTAGRAM_NEXT_POST_POLL_JOB } from './jobs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCHEDULE_INTERVAL_MS = 2 * 60 * 1000;
/** Matches the table's CHECK, so a permalink that would be refused is stored as null instead. */
const PERMALINK = /^https:\/\/(www\.)?instagram\.com\//;

type NextConfig = Partial<IgCommentTriggerConfig>;
const asWorker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** When a "next post" trigger was chosen, in milliseconds; null for every other trigger. */
function chosenAt(config: NextConfig): number | null {
  const at = config.post_scope === 'next' && typeof config.next_after === 'string' ? Date.parse(config.next_after) : NaN;
  return Number.isFinite(at) ? at : null;
}

// ---------------------------------------------------------------- the line (pure)

export interface WaitingFlow {
  flowId: string;
  nextAfter: number;
  /** Only a post published after this: the choice, or the flow's own start when it was copied with an older choice. */
  from: number;
  /** null: every connected account. */
  instagramAccountId: string | null;
}
export interface NewPost { instagramAccountId: string; id: string; at: number; permalink: string | null }
/** `instagramAccountId` null: only the post is known (an old run). */
export interface TakenPost { instagramAccountId: string | null; mediaId: string }

/** Which post each one in line gets, the oldest post first. `line` is in its order. */
export function handOut(line: readonly WaitingFlow[], posts: readonly NewPost[], taken: readonly TakenPost[]): { waiting: WaitingFlow; post: NewPost }[] {
  const free = posts.filter((p) => !taken.some((t) => t.mediaId === p.id && (t.instagramAccountId ?? p.instagramAccountId) === p.instagramAccountId))
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const left = [...line];
  const out: { waiting: WaitingFlow; post: NewPost }[] = [];
  for (const post of free) {
    const i = left.findIndex((w) => post.at > w.from && (w.instagramAccountId ?? post.instagramAccountId) === post.instagramAccountId);
    if (i !== -1) out.push({ waiting: left.splice(i, 1)[0], post });
  }
  return out;
}

/** The place of line[index], from 1, among those that could get the same post. */
export const placeInLine = (line: readonly WaitingFlow[], index: number): number =>
  1 + line.slice(0, index).filter((w) => !w.instagramAccountId || !line[index].instagramAccountId || w.instagramAccountId === line[index].instagramAccountId).length;

// ---------------------------------------------------------------- reading it

interface FirstRunRow { media_id: string; coded: boolean; trigger_type: string; trigger_config: unknown; extra_triggers: unknown }

/**
 * The post a trigger was settled on before this switch: the one of the flow's first run of this trigger. Which trigger
 * started a run is not stored, so a run counts only when its published version had this wait and none of its other triggers
 * could have started it on that post. Test runs of a draft never count.
 */
async function settledByRun(tx: TenantTransaction, accountId: string, flowId: string, nextAfter: number): Promise<string | null> {
  const rows = await tx.$queryRaw<FirstRunRow[]>`
    SELECT r.media_id, v.trigger_type, v.trigger_config, v.extra_triggers,
      EXISTS (SELECT 1 FROM instagram_caption_code_bindings b WHERE b.account_id=${accountId}::uuid AND b.flow_id=${flowId}::uuid AND b.media_id=r.media_id) AS coded
    FROM (SELECT x.vars->>'ig_media_id' AS media_id, x.flow_version_id, min(x.started_at) AS at
      FROM flow_runs x JOIN flow_versions p ON p.account_id=x.account_id AND p.id=x.flow_version_id
      WHERE x.account_id=${accountId}::uuid AND x.flow_id=${flowId}::uuid AND x.started_at >= ${new Date(nextAfter)} AND x.started_at >= p.published_at
        AND x.vars->>'ig_media_id' IS NOT NULL AND x.vars->>'ig_ad_id' IS NULL
      GROUP BY 1, 2 ORDER BY 3 LIMIT 100) r
    JOIN flow_versions v ON v.account_id=${accountId}::uuid AND v.id=r.flow_version_id
    ORDER BY r.at, r.media_id`;
  for (const row of rows) {
    const triggers = effectiveTriggers(row).map((t) => ({ type: t.trigger_type, config: t.config as unknown as NextConfig }));
    const own = triggers.findIndex((t) => t.type === 'ig_comment' && chosenAt(t.config) === nextAfter);
    const other = triggers.some(({ type, config }, i) => i !== own && (type === 'ig_live_comment' || (type === 'ig_comment'
      && (config.post_scope === 'any' || (config.post_scope === 'specific' && Array.isArray(config.media_ids) && config.media_ids.includes(row.media_id))
        || (config.post_scope === 'caption_code' && row.coded) || (config.post_scope === 'next' && (chosenAt(config) ?? Infinity) < nextAfter)))));
    if (own !== -1 && !other) return row.media_id;
  }
  return null;
}

/** The post a flow's "next post" trigger got, on whichever account; null while it waits. */
export async function nextPostOf(tx: TenantTransaction, accountId: string, flowId: string, config: IgCommentTriggerConfig): Promise<string | null> {
  const nextAfter = chosenAt(config);
  if (nextAfter === null) return null;
  const [row] = await tx.$queryRaw<{ media_id: string }[]>`SELECT media_id FROM instagram_next_post_bindings
    WHERE account_id=${accountId}::uuid AND flow_id=${flowId}::uuid AND next_after=${new Date(nextAfter)}`;
  return row?.media_id ?? settledByRun(tx, accountId, flowId, nextAfter);
}

/** The workspace's line in its order, and the posts already given away (also to paused and deleted automations). */
async function readLine(tx: TenantTransaction, accountId: string): Promise<{ line: WaitingFlow[]; taken: TakenPost[] }> {
  const flows = await tx.$queryRaw<{ id: string; status: string; created_at: Date; trigger_type: string; trigger_config: unknown; extra_triggers: unknown }[]>`
    SELECT f.id::text AS id, f.status, f.created_at, v.trigger_type, v.trigger_config, v.extra_triggers
    FROM flows f JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id AND v.flow_id=f.id
    WHERE f.account_id=${accountId}::uuid AND v.channel_scope IN ('instagram','any')
      AND ((v.trigger_type='ig_comment' AND v.trigger_config->>'post_scope'='next')
        OR v.extra_triggers @> '[{"trigger_type":"ig_comment","config":{"post_scope":"next"}}]'::jsonb)
    ORDER BY f.created_at, f.id`;
  const bindings = await tx.$queryRaw<{ flow_id: string | null; next_after: Date; instagram_account_id: string; media_id: string }[]>`
    SELECT flow_id::text AS flow_id, next_after, instagram_account_id::text AS instagram_account_id, media_id
    FROM instagram_next_post_bindings WHERE account_id=${accountId}::uuid`;
  const taken: TakenPost[] = bindings.map((b) => ({ instagramAccountId: b.instagram_account_id, mediaId: b.media_id }));
  const seen = new Set(bindings.map((b) => `${b.flow_id}:${new Date(b.next_after).getTime()}`));
  const line: WaitingFlow[] = [];
  for (const flow of flows) {
    for (const trigger of effectiveTriggers(flow)) {
      const config = trigger.config as unknown as NextConfig;
      const nextAfter = trigger.trigger_type === 'ig_comment' ? chosenAt(config) : null;
      if (nextAfter === null || seen.has(`${flow.id}:${nextAfter}`)) continue;
      seen.add(`${flow.id}:${nextAfter}`);
      const settled = config.resolved_media_id || await settledByRun(tx, accountId, flow.id, nextAfter);
      if (settled) { taken.push({ instagramAccountId: null, mediaId: settled }); continue; }
      // One that can start nothing now (the new word matching is off) must not use up a post.
      if (flow.status !== 'active' || (usesCommentMatchV2(config) && !igCommentMatchV2Enabled())) continue;
      const account = config.instagram_account_id;
      line.push({ flowId: flow.id, nextAfter, from: Math.max(nextAfter, new Date(flow.created_at).getTime()),
        instagramAccountId: typeof account === 'string' && UUID.test(account) ? account.toLowerCase() : null });
    }
  }
  // Array.sort is stable: chosen at the same moment, the older flow comes first.
  return { line: line.sort((a, b) => a.nextAfter - b.nextAfter), taken };
}

/** For the search by a post link, which writes nothing: the flows that would get this post now, from the account's newest posts. */
export async function flowsNextInLineFor(tx: TenantTransaction, owner: { accountId: string; instagramAccountId: string }, mediaId: string,
  recent: readonly { id: string; timestamp: string | null }[]): Promise<Set<string>> {
  const { line, taken } = await readLine(tx, owner.accountId);
  const posts = recent.flatMap((m) => newPost(owner.instagramAccountId, m));
  return new Set(handOut(line, posts, taken).filter((g) => g.post.id === mediaId).map((g) => g.waiting.flowId));
}

const newPost = (instagramAccountId: string, media: { id: string; timestamp: string | null; permalink?: string | null }): NewPost[] => {
  const at = media.timestamp ? Date.parse(media.timestamp) : NaN;
  return Number.isFinite(at) ? [{ instagramAccountId, id: media.id, at, permalink: media.permalink ?? null }] : [];
};

// ---------------------------------------------------------------- handing out

interface AccountRow { id: string; ig_user_id: string; access_token_enc: string | null; connection_kind: string | null }

/**
 * Gives the workspace's new posts to its line. Returns how many were given. An account Meta does not answer for waits for the
 * next look and never holds up another; only for the account a comment came to (`commentOn`) an outage retries the job.
 */
export async function assignNextPosts(accountId: string, commentOn?: string): Promise<{ waiting: number; bound: number }> {
  if (!instagramConfig() || !igCommentSellingEnabled() || !UUID.test(accountId)) return { waiting: 0, bound: 0 };
  const { line, accounts } = await asWorker(accountId, async (tx) => ({
    line: (await readLine(tx, accountId)).line,
    accounts: await tx.$queryRaw<AccountRow[]>`SELECT id::text AS id, ig_user_id, access_token_enc, connection_kind FROM instagram_accounts
      WHERE account_id=${accountId}::uuid AND status='active' ORDER BY id`,
  }));
  if (!line.length) return { waiting: 0, bound: 0 };

  // The newest posts of each account somebody waits on, outside any transaction.
  const posts: NewPost[] = [];
  for (const account of accounts) {
    if (!account.access_token_enc || !line.some((w) => !w.instagramAccountId || w.instagramAccountId === account.id)) continue;
    try {
      const token = decrypt(account.access_token_enc);
      posts.push(...(await onConnection(account.connection_kind, () => listMedia(account.ig_user_id, token))).flatMap((m) => newPost(account.id, m)));
    } catch (error) {
      if (account.id === commentOn && !(error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500)) throw error;
    }
  }
  if (!posts.length) return { waiting: line.length, bound: 0 };

  const bound = await asWorker(accountId, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ig-next-posts:${accountId}`}, 0))`;
    // Read again under the lock: another job may have given some away, or an automation was paused meanwhile.
    const now = await readLine(tx, accountId);
    let n = 0;
    for (const { waiting, post } of handOut(now.line, posts, now.taken)) {
      n += await tx.$executeRaw`INSERT INTO instagram_next_post_bindings
          (account_id, flow_id, next_after, instagram_account_id, media_id, media_published_at, permalink)
        VALUES (${accountId}::uuid, ${waiting.flowId}::uuid, ${new Date(waiting.nextAfter)}, ${post.instagramAccountId}::uuid, ${post.id},
          ${new Date(post.at)}, ${post.permalink && PERMALINK.test(post.permalink) ? post.permalink : null})
        ON CONFLICT DO NOTHING`;
    }
    return n;
  });
  if (bound) console.info('[instagram] next posts', { waiting: line.length, bound });
  return { waiting: line.length, bound };
}

// ---------------------------------------------------------------- scheduling

let lastSchedule = Number.NEGATIVE_INFINITY;

/** Test hook. */
export function resetNextPostScheduleForTests(): void { lastSchedule = Number.NEGATIVE_INFINITY; }

/** Every worker tick (handlers.ts scheduleWork), at most every 2 minutes per process: one poll job per workspace with a line. */
export async function scheduleNextPostPolls(now: number = Date.now()): Promise<number> {
  if (!igCommentSellingEnabled() || now - lastSchedule < SCHEDULE_INTERVAL_MS) return 0;
  lastSchedule = now;
  const accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT account_id::text AS account_id FROM crm_instagram_next_post_accounts()`;
  const bucket = Math.floor(now / SCHEDULE_INTERVAL_MS);
  for (const { account_id } of accounts) {
    await getWorkerPrisma().$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${INSTAGRAM_NEXT_POST_POLL_JOB},${account_id}::uuid,'{}'::jsonb,${`ignp:${account_id}:${bucket}`},3)
      ON CONFLICT(dedupe_key) DO NOTHING`;
  }
  return accounts.length;
}

// ---------------------------------------------------------------- the editor's read

export interface NextPostView {
  nextAfter: string;
  /** The place in line, from 1; null when it has its post or is not live. */
  place: number | null;
  /** The post it got. The date and link are unknown for one settled before the line existed. */
  post: { boundAt: string | null; permalink: string | null } | null;
}

/** The flow's published "next post" triggers: their place in line, or the post they got. Any member who can view flows. */
export async function nextPostStatus(actor: InstagramActor, flowId: string): Promise<NextPostView[]> {
  if (!instagramConfig() || !igCommentSellingEnabled()) throw new InstagramError('instagram_not_enabled');
  if (!hasMinRole(actor.role, 'viewer')) throw new InstagramError('forbidden');
  if (!UUID.test(flowId)) throw new InstagramError('not_found');
  const { accountId } = actor;
  const flow = await withTenant(actor, async (tx) => (await tx.$queryRaw<{ trigger_type: string | null; trigger_config: unknown; extra_triggers: unknown }[]>`
    SELECT v.trigger_type, v.trigger_config, v.extra_triggers
    FROM flows f LEFT JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id AND v.flow_id=f.id
    WHERE f.account_id=${accountId}::uuid AND f.id=${flowId}::uuid`)[0]);
  if (!flow) throw new InstagramError('not_found');
  if (!flow.trigger_type) return [];
  const waits = [...new Set(effectiveTriggers({ ...flow, trigger_type: flow.trigger_type }).flatMap((t) =>
    (t.trigger_type === 'ig_comment' ? chosenAt(t.config as unknown as NextConfig) ?? [] : [])))];
  if (!waits.length) return [];
  // As the worker, like the engine: an older post is known only from the runs. No id of a run or a person leaves here.
  return asWorker(accountId, async (tx) => {
    const { line } = await readLine(tx, accountId);
    const bindings = await tx.$queryRaw<{ next_after: Date; permalink: string | null; bound_at: Date }[]>`SELECT next_after, permalink, bound_at
      FROM instagram_next_post_bindings WHERE account_id=${accountId}::uuid AND flow_id=${flowId}::uuid`;
    const out: NextPostView[] = [];
    for (const wait of waits) {
      const index = line.findIndex((w) => w.flowId === flowId.toLowerCase() && w.nextAfter === wait);
      const binding = bindings.find((b) => new Date(b.next_after).getTime() === wait);
      const settled = binding || index !== -1 ? null : await settledByRun(tx, accountId, flowId, wait);
      out.push({ nextAfter: new Date(wait).toISOString(), place: index === -1 ? null : placeInLine(line, index),
        post: binding ? { boundAt: new Date(binding.bound_at).toISOString(), permalink: binding.permalink } : settled ? { boundAt: null, permalink: null } : null });
    }
    return out;
  });
}
