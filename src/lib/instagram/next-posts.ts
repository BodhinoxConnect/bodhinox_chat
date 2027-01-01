// Backlog 270: several automations wait in line for the account's next posts (IG_COMMENT_SELLING_ENABLED).
//
// Before, a "next post" trigger was settled by the first run its flow started, so two waiting ones both took the same post.
// With the switch on, a post goes to one of them and the row in instagram_next_post_bindings says so:
//
//   the line   the ig_comment triggers with post_scope 'next' of active flows' published versions that have no post yet, the
//              one that waits longest (next_after, or the flow's own start when that is later: a copy) at the front. Pausing or
//              deleting one closes the gap; a paused one that goes live again has its old place.
//   a post     goes to the first in line that listens on its Instagram account and was chosen, and made, before the post
//              was published. Oldest post first. Nobody's keywords count here: a post is not kept back for a comment.
//   when       before a comment job decides on a "next post" (private-reply.ts), and in the instagram.next_post_poll job,
//              at most every 2 minutes per workspace that crm_instagram_next_post_accounts() lists (30 days from the choice
//              or from the flow's last change or run, such as going live; after that only a comment settles it). A comment
//              reads only its own account's posts.
//   how far    page by page back to the choice, at most POST_PAGES per account. One whose choice is older than that takes no
//              post of that account: its real next post there was not seen. It still takes one of another account.
//
// Meta is read outside the transaction; then one workspace at a time (advisory lock) reads the line again and inserts. The
// two unique keys (a post once, a wait once) hold even without the lock. The jobs only read from Meta and send nothing.
//
// Automations settled before the switch keep their post: it is still read from their runs by the rule of then (the first comment
// run decides, whichever trigger started it), and it is not given away. Runs started with the switch on say in ig_next_after
// which wait started them, so the run of another trigger, or of a Connect flow step, settles nothing.
import { Prisma } from '@prisma/client';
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
import { getPublishedPost, isMetaThrottle, listMediaPage, MEDIA_PAGE_SIZE, onConnection } from './graph';
import { INSTAGRAM_NEXT_POST_POLL_JOB } from './jobs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCHEDULE_INTERVAL_MS = 2 * 60 * 1000;
/** Matches the table's CHECK, so a permalink that would be refused is stored as null instead. */
const PERMALINK = /^https:\/\/(www\.)?instagram\.com\//;

type NextConfig = Partial<IgCommentTriggerConfig>;
const asWorker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** How many pages of an account's posts are read at most: the newest 400 posts. */
export const POST_PAGES = 8;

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

/**
 * Which post each one in line gets, the oldest post first. `line` is in its order. `since` is, per account read, the time of the
 * oldest post read, or -Infinity when there are no older ones: who began to wait before that gets no post of that account.
 */
export function handOut(line: readonly WaitingFlow[], posts: readonly NewPost[], taken: readonly TakenPost[],
  since: ReadonlyMap<string, number> = new Map()): { waiting: WaitingFlow; post: NewPost }[] {
  const free = posts.filter((p) => !taken.some((t) => t.mediaId === p.id && (t.instagramAccountId ?? p.instagramAccountId) === p.instagramAccountId))
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const left = [...line];
  const out: { waiting: WaitingFlow; post: NewPost }[] = [];
  for (const post of free) {
    const i = left.findIndex((w) => post.at > w.from && w.from >= (since.get(post.instagramAccountId) ?? -Infinity)
      && (w.instagramAccountId ?? post.instagramAccountId) === post.instagramAccountId);
    if (i !== -1) out.push({ waiting: left.splice(i, 1)[0], post });
  }
  return out;
}

/** The place of line[index], from 1, among those that could get the same post. */
export const placeInLine = (line: readonly WaitingFlow[], index: number): number =>
  1 + line.slice(0, index).filter((w) => !w.instagramAccountId || !line[index].instagramAccountId || w.instagramAccountId === line[index].instagramAccountId).length;

// ---------------------------------------------------------------- reading it

/** The run that settled a wait before the switch. */
interface OldRun { runId: string; mediaId: string; startedAt: Date }
const OLD_RUN_TTL_MS = 10 * 60 * 1000;
/** `from`: the next look starts here: at the run found, or, when none fitted, at the last look less the time a run may need to commit. */
const oldRuns = new Map<string, { run: OldRun | null; until: number; from: Date }>();

/**
 * What a comment run keeps while the switch is on, when its flow waits for a "next post": the wait that started it, or ''
 * for another trigger. A run without it is from before the switch.
 */
export function nextPostRunVars(triggers: readonly { config: unknown }[], started: unknown): { ig_next_after?: string } {
  if (!igCommentSellingEnabled() || !triggers.some((t) => chosenAt((t.config ?? {}) as NextConfig) !== null)) return {};
  const config = (started ?? {}) as NextConfig;
  return { ig_next_after: chosenAt(config) === null ? '' : config.next_after };
}

/**
 * The post a trigger was settled on before this switch, by the rule of then (comment-flows.ts boundPost): the flow's first
 * comment run since the choice, on a version with this wait. Test runs of a draft never count. It is mostly among the
 * workspace's first runs since the choice, which the index gives in order; else all runs since then are read, once: the answer
 * is kept for ten minutes, and a later look (an older worker may still run without the switch) reads only on from there.
 */
async function settledByRun(tx: TenantTransaction, accountId: string, flowId: string, nextAfter: string): Promise<OldRun | null> {
  const key = `${accountId}:${flowId}:${nextAfter}`, known = oldRuns.get(key);
  const now = Date.now(), from = known?.from ?? new Date(nextAfter);
  if (known && known.until > now) return known.run;
  const all = Prisma.sql`SELECT * FROM flow_runs WHERE account_id=${accountId}::uuid AND started_at >= ${from}`;
  const find = (runs: Prisma.Sql) => tx.$queryRaw<{ id: string; media_id: string; started_at: Date }[]>`
    SELECT r.id::text AS id, r.vars->>'ig_media_id' AS media_id, r.started_at
    FROM (${runs}) r JOIN flow_versions v ON v.account_id=r.account_id AND v.id=r.flow_version_id
    WHERE r.flow_id=${flowId}::uuid AND r.started_at >= v.published_at
      AND r.vars->>'ig_media_id' IS NOT NULL AND r.vars->>'ig_ad_id' IS NULL AND COALESCE(r.vars->>'ig_next_after', ${nextAfter}) = ${nextAfter}
      AND (v.trigger_config->>'next_after' = ${nextAfter}
        OR v.extra_triggers @> ${JSON.stringify([{ trigger_type: 'ig_comment', config: { next_after: nextAfter } }])}::jsonb)
    ORDER BY r.started_at, r.id LIMIT 1`;
  const row = (await find(Prisma.sql`${all} ORDER BY started_at, id LIMIT 2000`))[0] ?? (await find(all))[0];
  const run = row ? { runId: row.id, mediaId: row.media_id, startedAt: new Date(row.started_at) } : null;
  if (oldRuns.size >= 5000) oldRuns.clear();
  oldRuns.set(key, { run, until: now + OLD_RUN_TTL_MS, from: run?.startedAt ?? new Date(Math.max(from.getTime(), now - OLD_RUN_TTL_MS)) });
  return run;
}

/** The post a wait was settled on before the switch, with the Instagram account of that run's comment; null when either is unknown. */
export async function settledPost(tx: TenantTransaction, accountId: string, flowId: string, config: NextConfig): Promise<{ next_after: Date; instagram_account_id: string; media_id: string } | null> {
  const nextAfter = chosenAt(config), run = nextAfter === null ? null : await settledByRun(tx, accountId, flowId, config.next_after!);
  if (!run) return null;
  const [event] = await tx.$queryRaw<{ id: string }[]>`SELECT instagram_account_id::text AS id FROM instagram_comment_events
    WHERE account_id=${accountId}::uuid AND flow_run_id=${run.runId}::uuid LIMIT 1`;
  return event ? { next_after: new Date(nextAfter!), instagram_account_id: event.id, media_id: run.mediaId } : null;
}

/** The post a flow's "next post" trigger got, on whichever account; null while it waits. */
export async function nextPostOf(tx: TenantTransaction, accountId: string, flowId: string, config: IgCommentTriggerConfig): Promise<string | null> {
  const nextAfter = chosenAt(config);
  if (nextAfter === null) return null;
  const [row] = await tx.$queryRaw<{ media_id: string }[]>`SELECT media_id FROM instagram_next_post_bindings
    WHERE account_id=${accountId}::uuid AND flow_id=${flowId}::uuid AND next_after=${new Date(nextAfter)}`;
  return row?.media_id ?? (await settledByRun(tx, accountId, flowId, config.next_after!))?.mediaId ?? null;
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
      const settled = config.resolved_media_id || (await settledByRun(tx, accountId, flow.id, config.next_after!))?.mediaId;
      if (settled) { taken.push({ instagramAccountId: null, mediaId: settled }); continue; }
      // One that can start nothing now (the new word matching is off) must not use up a post.
      if (flow.status !== 'active' || (usesCommentMatchV2(config) && !igCommentMatchV2Enabled())) continue;
      const account = config.instagram_account_id;
      line.push({ flowId: flow.id, nextAfter, from: Math.max(nextAfter, new Date(flow.created_at).getTime()),
        instagramAccountId: typeof account === 'string' && UUID.test(account) ? account.toLowerCase() : null });
    }
  }
  // Array.sort is stable: waiting since the same moment, the older flow comes first.
  return { line: line.sort((a, b) => a.from - b.from), taken };
}

/** For the search by a post link, which writes nothing: the flows that would get this post now, from the account's newest posts. */
export async function flowsNextInLineFor(tx: TenantTransaction, owner: { accountId: string; instagramAccountId: string }, mediaId: string,
  recent: readonly { id: string; timestamp: string | null }[]): Promise<Set<string>> {
  const { line, taken } = await readLine(tx, owner.accountId);
  const posts = recent.flatMap((m) => newPost(owner.instagramAccountId, m));
  // A full page that does not reach back to the choice does not show that flow's next post.
  const since = new Map([[owner.instagramAccountId, recent.length < MEDIA_PAGE_SIZE ? -Infinity : Math.min(...posts.map((p) => p.at))]]);
  return new Set(handOut(line, posts, taken, since).filter((g) => g.post.id === mediaId).map((g) => g.waiting.flowId));
}

const newPost = (instagramAccountId: string, media: { id: string; timestamp: string | null; permalink?: string | null }): NewPost[] => {
  const at = media.timestamp ? Date.parse(media.timestamp) : NaN;
  return Number.isFinite(at) ? [{ instagramAccountId, id: media.id, at, permalink: media.permalink ?? null }] : [];
};

// ---------------------------------------------------------------- handing out

interface AccountRow { id: string; ig_user_id: string; access_token_enc: string | null; connection_kind: string | null }

/** Waits that began more than POST_PAGES pages of an account's posts ago, so that they do not cost those reads at every look. */
const tooFarBack = new Set<string>();
const farKey = (instagramAccountId: string, w: WaitingFlow) => `${instagramAccountId}:${w.flowId}:${w.nextAfter}`;

/**
 * Gives the workspace's new posts to its line. Returns how many were given. An account Meta does not answer for waits for the
 * next look and never holds up another. For a comment only its own account (`commentOn`) is read, and an outage or Meta's limit
 * there retries the job.
 */
export async function assignNextPosts(accountId: string, commentOn?: string): Promise<{ waiting: number; bound: number }> {
  if (!instagramConfig() || !igCommentSellingEnabled() || !UUID.test(accountId)) return { waiting: 0, bound: 0 };
  const { line, accounts } = await asWorker(accountId, async (tx) => ({
    line: (await readLine(tx, accountId)).line,
    accounts: await tx.$queryRaw<AccountRow[]>`SELECT id::text AS id, ig_user_id, access_token_enc, connection_kind FROM instagram_accounts
      WHERE account_id=${accountId}::uuid AND status='active' AND id=COALESCE(${commentOn ?? null}::uuid, id) ORDER BY id`,
  }));
  if (!line.length) return { waiting: 0, bound: 0 };

  // The posts of each account somebody waits on, back to the first choice, outside any transaction.
  const posts: NewPost[] = [];
  const since = new Map<string, number>();
  for (const account of accounts) {
    const waits = line.filter((w) => (w.instagramAccountId ?? account.id) === account.id && !tooFarBack.has(farKey(account.id, w)));
    if (!account.access_token_enc || !waits.length) continue;
    try {
      const token = decrypt(account.access_token_enc);
      const read: NewPost[] = [];
      let after: string | undefined, oldest = Infinity;
      for (let page = 0; page < POST_PAGES; page++) {
        const { media, next } = await onConnection(account.connection_kind, () => listMediaPage(account.ig_user_id, token, after));
        const found = media.flatMap((m) => newPost(account.id, m));
        read.push(...found);
        oldest = next ? Math.min(oldest, ...found.map((p) => p.at)) : -Infinity;
        if (!next || waits.every((w) => w.from >= oldest)) break;
        after = next;
      }
      posts.push(...read);
      since.set(account.id, oldest);
      for (const w of waits) if (w.from < oldest) tooFarBack.add(farKey(account.id, w));
    } catch (error) {
      if (commentOn && (!(error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) || isMetaThrottle(error))) throw error;
    }
  }
  if (!posts.length) return { waiting: line.length, bound: 0 };

  const bound = await asWorker(accountId, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ig-next-posts:${accountId}`}, 0))`;
    // Read again under the lock: another job may have given some away, or an automation was paused meanwhile.
    const now = await readLine(tx, accountId);
    let n = 0;
    for (const { waiting, post } of handOut(now.line, posts, now.taken, since)) {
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
export function resetNextPostScheduleForTests(): void {
  lastSchedule = Number.NEGATIVE_INFINITY;
  oldRuns.clear();
  tooFarBack.clear();
}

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
  /** The post it got. The date is unknown for one settled before the line existed; its link is asked from Instagram. */
  post: { boundAt: string | null; permalink: string | null; mediaId: string; instagramAccountId: string | null } | null;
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
  const waits = new Map(effectiveTriggers({ ...flow, trigger_type: flow.trigger_type }).flatMap((t) => {
    const config = t.config as unknown as NextConfig, at = t.trigger_type === 'ig_comment' ? chosenAt(config) : null;
    return at === null ? [] : [[at, config] as const];
  }));
  if (!waits.size) return [];
  // As the worker, like the engine: an older post is known only from the runs. No id of a run or a person leaves here.
  const views = await asWorker(accountId, async (tx) => {
    const { line } = await readLine(tx, accountId);
    const bindings = await tx.$queryRaw<{ next_after: Date; permalink: string | null; bound_at: Date; instagram_account_id: string; media_id: string }[]>`SELECT next_after, permalink, bound_at,
        instagram_account_id::text AS instagram_account_id, media_id
      FROM instagram_next_post_bindings WHERE account_id=${accountId}::uuid AND flow_id=${flowId}::uuid`;
    const out: NextPostView[] = [];
    for (const [wait, config] of waits) {
      const index = line.findIndex((w) => w.flowId === flowId.toLowerCase() && w.nextAfter === wait);
      const binding = bindings.find((b) => new Date(b.next_after).getTime() === wait);
      const old = binding || index !== -1 ? null : await nextPostOf(tx, accountId, flowId, config as IgCommentTriggerConfig);
      const settled = old ? await settledPost(tx, accountId, flowId, config) : null;
      out.push({ nextAfter: new Date(wait).toISOString(), place: index === -1 ? null : placeInLine(line, index),
        post: binding ? { boundAt: new Date(binding.bound_at).toISOString(), permalink: binding.permalink, mediaId: binding.media_id, instagramAccountId: binding.instagram_account_id }
          : old ? { boundAt: null, permalink: null, mediaId: old, instagramAccountId: settled?.instagram_account_id ?? null } : null });
    }
    return out;
  });
  for (const { post } of views) if (post && !post.boundAt && post.instagramAccountId) post.permalink = await permalinkOf(accountId, post.instagramAccountId, post.mediaId);
  return views;
}

/** The instagram.com address of one of the account's posts, from Instagram; null when it does not say. */
async function permalinkOf(accountId: string, instagramAccountId: string, mediaId: string): Promise<string | null> {
  const [account] = await asWorker(accountId, (tx) => tx.$queryRaw<AccountRow[]>`SELECT id::text AS id, ig_user_id, access_token_enc, connection_kind
    FROM instagram_accounts WHERE account_id=${accountId}::uuid AND id=${instagramAccountId}::uuid AND status='active'`);
  if (!account?.access_token_enc) return null;
  try {
    const token = decrypt(account.access_token_enc);
    return (await onConnection(account.connection_kind, () => getPublishedPost(mediaId, token))).permalink;
  } catch {
    return null;
  }
}
