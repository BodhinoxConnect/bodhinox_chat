// v2.4-d: set up a comment automation before the post exists (IG_CAPTION_CODE_ENABLED).
//
// An ig_comment trigger with post_scope 'caption_code' carries a code (#bx4k2p) and code_after (when it was chosen).
// The owner publishes the automation as usual; it listens on no post until it is bound:
//
//   schedule  every worker tick, at most every 2 minutes per process: one instagram.caption_code_poll job per
//             workspace that crm_instagram_caption_code_accounts() lists (an active flow with an unbound code and a
//             live Instagram account), deduped per 2-minute bucket.
//   poll      reads the newest 25 posts of each needed Instagram account and binds each waiting trigger to the OLDEST
//             post published at or after code_after (less CODE_AFTER_GRACE_MS, for a fast browser clock) whose caption
//             has '#'+code as a whole token. One insert per trigger, ON CONFLICT DO NOTHING: a code binds once per flow,
//             and a retried or parallel job binds nothing new. A binding is keyed by (flow, code), never by the trigger's
//             position: the code is random per trigger, and positions move when an earlier extra trigger is removed.
//   publish   v3.3-e: a post made here with this automation attached binds it with its own media id when it is published
//             (scheduled-posts.ts), without the code in the caption. Same row, same rule (bindCaptionCodeTx); works with only
//             IG_PUBLISHING_ENABLED on, and then the bindings are read too (igPostBindingsEnabled).
//   webhook   process-webhook.ts commentFlowChoices reads the binding (captionCodeBinding) and postScopeMatch answers
//             'yes' only for that post. No Graph call per comment.
//
// The job only reads from Meta and makes one idempotent insert: it sends nothing, so it needs no outbound intent and
// is safe to retry. A Meta 4xx skips that Instagram account (the token sweep owns its health); a throttle or a 5xx
// rethrows so the job retries. Captions live in memory only: never stored, never logged (logs carry counts only).
// A code is polled for CAPTION_CODE_WAIT_DAYS after it was chosen. With the switch off nothing is scheduled, the job
// returns before any query and the webhook never reads a binding (bindings are kept for when it is turned on again).
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { hasMinRole } from '@/lib/auth/roles';
import { decrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { effectiveTriggers } from '@/lib/flows/flow-triggers';
import { CAPTION_CODE_PATTERN, CAPTION_CODE_WAIT_DAYS, type IgCommentTriggerConfig } from '@/lib/flows/types';
import { igCaptionCodeEnabled, igPostBindingsEnabled, igPublishingEnabled } from './config';
import type { InstagramActor } from './connection';
import { InstagramError } from './errors';
import { isMetaThrottle, listRecentCaptions, onConnection, type CaptionMedia } from './graph';
import { INSTAGRAM_CAPTION_CODE_POLL_JOB } from './jobs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 24 * 60 * 60 * 1000;
const SCHEDULE_INTERVAL_MS = 2 * 60 * 1000;
/** Matches the binding table's CHECK, so a permalink that would be refused is stored as null instead. */
const PERMALINK = /^https:\/\/(www\.)?instagram\.com\//;
/**
 * code_after is stamped by the author's browser clock and compared with Instagram's publish time: a post up to 10
 * minutes "before" it still binds. The code is random and new, so an older post carrying it is very unlikely.
 */
export const CODE_AFTER_GRACE_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------- matching (pure)

/**
 * Whether the caption has '#'+code as a whole token: case-insensitive, NFKC-normalised, with no letter, digit or _
 * directly before the '#' or after the code. An invalid code is never put in a regular expression.
 */
export function captionHasCode(caption: string | null, code: string): boolean {
  if (typeof caption !== 'string' || !caption || typeof code !== 'string' || !CAPTION_CODE_PATTERN.test(code)) return false;
  const text = caption.normalize('NFKC').toLowerCase();
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_])#${code}(?![\\p{L}\\p{N}_])`, 'u').test(text);
}

/** The oldest post published at or after `after` (less the grace) whose caption has the code; null when none does. */
export function pickCodePost(media: readonly CaptionMedia[], code: string, after: Date): CaptionMedia | null {
  const from = after.getTime() - CODE_AFTER_GRACE_MS;
  let best: { item: CaptionMedia; at: number } | null = null;
  for (const item of media) {
    const at = item.timestamp ? Date.parse(item.timestamp) : NaN;
    if (!Number.isFinite(at) || at < from || !captionHasCode(item.caption, code)) continue;
    if (!best || at < best.at || (at === best.at && item.id < best.item.id)) best = { item, at };
  }
  return best?.item ?? null;
}

export interface CaptionTriggerSource { flow_id: string; trigger_type: string; trigger_config: unknown; extra_triggers: unknown }
export interface WaitingCaptionTrigger { flowId: string; index: number; code: string; after: Date; instagramAccountId: string | null }

/** The key of a binding in the `bound` set of waitingCaptionTriggers: (flow, code), never the trigger's position. */
export const bindingKey = (flowId: string, code: string) => `${flowId}:${code}`;

/**
 * The caption-code triggers still waiting for their post: ig_comment triggers (primary or extra, by their
 * effectiveTriggers index) with a valid code and a code_after within CAPTION_CODE_WAIT_DAYS of now, minus those bound.
 */
export function waitingCaptionTriggers(rows: readonly CaptionTriggerSource[], bound: ReadonlySet<string>, now: Date): WaitingCaptionTrigger[] {
  const out: WaitingCaptionTrigger[] = [];
  const oldest = now.getTime() - CAPTION_CODE_WAIT_DAYS * DAY_MS;
  for (const row of rows) {
    effectiveTriggers({ trigger_type: row.trigger_type, trigger_config: row.trigger_config, extra_triggers: row.extra_triggers })
      .forEach((trigger, index) => {
        if (trigger.trigger_type !== 'ig_comment') return;
        const config = trigger.config as unknown as Partial<IgCommentTriggerConfig>;
        if (config.post_scope !== 'caption_code') return;
        const code = config.caption_code;
        if (typeof code !== 'string' || !CAPTION_CODE_PATTERN.test(code)) return;
        const at = typeof config.code_after === 'string' ? Date.parse(config.code_after) : NaN;
        if (!Number.isFinite(at) || at < oldest) return;
        if (bound.has(bindingKey(row.flow_id, code))) return;
        const account = typeof config.instagram_account_id === 'string' && UUID.test(config.instagram_account_id)
          ? config.instagram_account_id : null;
        out.push({ flowId: row.flow_id, index, code, after: new Date(at), instagramAccountId: account });
      });
  }
  return out;
}

// ---------------------------------------------------------------- binding

/** Links a waiting trigger to its post, in the caller's worker transaction. A code binds once per flow, whoever comes first: 1, or 0 when it was linked before. */
export function bindCaptionCodeTx(tx: TenantTransaction, accountId: string, link: {
  flowId: string; triggerIndex: number; code: string; instagramAccountId: string; mediaId: string; publishedAt: Date | null; permalink: string | null;
}): Promise<number> {
  const permalink = link.permalink && PERMALINK.test(link.permalink) ? link.permalink : null;
  return tx.$executeRaw`INSERT INTO instagram_caption_code_bindings
      (account_id, flow_id, trigger_index, code, instagram_account_id, media_id, media_published_at, permalink)
    VALUES (${accountId}::uuid, ${link.flowId}::uuid, ${link.triggerIndex}, ${link.code}, ${link.instagramAccountId}::uuid, ${link.mediaId},
      ${link.publishedAt}, ${permalink})
    ON CONFLICT (account_id, flow_id, code) DO NOTHING`;
}

// ---------------------------------------------------------------- the webhook's read

/** The post a caption-code trigger is bound to on this Instagram account, or null while it waits. Keyed by (flow, code). */
export async function captionCodeBinding(tx: TenantTransaction, accountId: string, flowId: string, code: string,
  instagramAccountId: string): Promise<string | null> {
  if (!CAPTION_CODE_PATTERN.test(code)) return null;
  const [row] = await tx.$queryRaw<{ media_id: string }[]>`SELECT media_id FROM instagram_caption_code_bindings
    WHERE account_id=${accountId}::uuid AND flow_id=${flowId}::uuid
      AND code=${code} AND instagram_account_id=${instagramAccountId}::uuid
    LIMIT 1`;
  return row?.media_id ?? null;
}

// ---------------------------------------------------------------- scheduling

let lastSchedule = Number.NEGATIVE_INFINITY;
let missingFunctionLogged = false;

/** Test hook. */
export function resetCaptionCodeScheduleForTests(): void {
  lastSchedule = Number.NEGATIVE_INFINITY;
  missingFunctionLogged = false;
}

/**
 * Every worker tick (handlers.ts scheduleWork), at most every 2 minutes per process: one poll job per workspace with a
 * waiting code. Returns how many were queued (0, with no query, while the switch is off).
 */
export async function scheduleCaptionCodePolls(now: number = Date.now(), force = false): Promise<number> {
  if (!igCaptionCodeEnabled()) return 0;
  if (!force && now - lastSchedule < SCHEDULE_INTERVAL_MS) return 0;
  lastSchedule = now;
  let accounts: { account_id: string }[];
  try {
    accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`
      SELECT account_id::text AS account_id FROM crm_instagram_caption_code_accounts()`;
  } catch (error) {
    if (/crm_instagram_caption_code_accounts|42883/.test(error instanceof Error ? error.message : '')) {
      if (!missingFunctionLogged) console.error('[instagram] caption code function missing');
      missingFunctionLogged = true;
      return 0;
    }
    throw error;
  }
  const bucket = Math.floor(now / SCHEDULE_INTERVAL_MS);
  for (const { account_id } of accounts) {
    await getWorkerPrisma().$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${INSTAGRAM_CAPTION_CODE_POLL_JOB},${account_id}::uuid,'{}'::jsonb,${`igcc:${account_id}:${bucket}`},3)
      ON CONFLICT(dedupe_key) DO NOTHING`;
  }
  return accounts.length;
}

// ---------------------------------------------------------------- the job

const worker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

interface AccountRow { id: string; ig_user_id: string; access_token_enc: string | null; connection_kind: string | null }

/** One poll for one workspace: binds its waiting caption-code triggers. Returns how many were bound. */
export async function runCaptionCodePoll(accountId: string, now: Date = new Date()): Promise<{ bound: number }> {
  if (!igCaptionCodeEnabled() || !UUID.test(accountId)) return { bound: 0 };
  const state = await worker(accountId, async (tx) => {
    const flows = await tx.$queryRaw<CaptionTriggerSource[]>`
      SELECT f.id::text AS flow_id, v.trigger_type, v.trigger_config, v.extra_triggers
      FROM flows f JOIN flow_versions v ON v.account_id=f.account_id AND v.id=f.published_version_id AND v.flow_id=f.id
      WHERE f.account_id=${accountId}::uuid AND f.status='active'`;
    const bindings = await tx.$queryRaw<{ flow_id: string; code: string }[]>`
      SELECT flow_id::text AS flow_id, code FROM instagram_caption_code_bindings WHERE account_id=${accountId}::uuid`;
    const accounts = await tx.$queryRaw<AccountRow[]>`
      SELECT id::text AS id, ig_user_id, access_token_enc, connection_kind FROM instagram_accounts
      WHERE account_id=${accountId}::uuid AND status='active'`;
    return { flows, bindings, accounts };
  });
  const bound = new Set(state.bindings.map((b) => bindingKey(b.flow_id, b.code)));
  const waiting = waitingCaptionTriggers(state.flows, bound, now);
  if (!waiting.length) return { bound: 0 };

  // Each needed account's newest posts, read once, outside any transaction.
  const media = new Map<string, CaptionMedia[]>();
  const recent = async (account: AccountRow): Promise<CaptionMedia[]> => {
    const cached = media.get(account.id);
    if (cached) return cached;
    let rows: CaptionMedia[] = [];
    if (account.access_token_enc) {
      try {
        const token = decrypt(account.access_token_enc);
        rows = await onConnection(account.connection_kind, () => listRecentCaptions(account.ig_user_id, token));
      } catch (error) {
        // Refused by Meta: skip this account (the token sweep owns its health). A throttle or anything else retries.
        if (!(error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) || isMetaThrottle(error)) throw error;
      }
    }
    media.set(account.id, rows);
    return rows;
  };

  let count = 0;
  for (const trigger of waiting) {
    const accounts = trigger.instagramAccountId
      ? state.accounts.filter((a) => a.id === trigger.instagramAccountId) : state.accounts;
    let pick: { account: AccountRow; post: CaptionMedia; at: number } | null = null;
    for (const account of accounts) {
      const post = pickCodePost(await recent(account), trigger.code, trigger.after);
      const at = post?.timestamp ? Date.parse(post.timestamp) : NaN;
      if (post && (!pick || at < pick.at)) pick = { account, post, at };
    }
    if (!pick) continue;
    const { account, post } = pick;
    count += await worker(accountId, (tx) => bindCaptionCodeTx(tx, accountId, { flowId: trigger.flowId, triggerIndex: trigger.index, code: trigger.code,
      instagramAccountId: account.id, mediaId: post.id, publishedAt: post.timestamp ? new Date(post.timestamp) : null, permalink: post.permalink }));
  }
  console.info('[instagram] caption codes', { waiting: waiting.length, bound: count });
  return { bound: count };
}

// ---------------------------------------------------------------- the editor's read

export interface CaptionCodeBindingView { triggerIndex: number; code: string; mediaId: string; permalink: string | null; boundAt: string }

/** v3.3-e: a post made here that a trigger of the flow waits for (or was made for), by the trigger's code. */
export interface WaitingPostView { code: string; postId: string; status: string; scheduledAt: string | null }

/** The posts this flow is attached to, newest first; empty while the workspace may not post. */
export async function listFlowPosts(actor: InstagramActor, flowId: string): Promise<WaitingPostView[]> {
  if (!igPublishingEnabled(actor.accountId)) return [];
  const rows = await withTenant(actor, (tx) => tx.$queryRaw<{ code: string; id: string; status: string; at: Date | null }[]>`
    SELECT automation_code AS code, id::text AS id, status, scheduled_at AS at FROM instagram_scheduled_posts
    WHERE account_id=${actor.accountId}::uuid AND automation_flow_id=${flowId}::uuid AND status NOT IN ('cancelled','failed')
    ORDER BY scheduled_at DESC NULLS FIRST, id LIMIT 50`);
  return rows.map((r) => ({ code: r.code, postId: r.id, status: r.status, scheduledAt: r.at ? new Date(r.at).toISOString() : null }));
}

/** A flow's bindings, for the trigger form's status line. Any member who can view flows; never a token or a caption. */
export async function listCaptionCodeBindings(actor: InstagramActor, flowId: string): Promise<CaptionCodeBindingView[]> {
  if (!igPostBindingsEnabled(actor.accountId)) throw new InstagramError('instagram_not_enabled');
  if (!hasMinRole(actor.role, 'viewer')) throw new InstagramError('forbidden');
  if (!UUID.test(flowId)) throw new InstagramError('not_found');
  return withTenant(actor, async (tx) => {
    const [flow] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM flows
      WHERE account_id=${actor.accountId}::uuid AND id=${flowId}::uuid`;
    if (!flow) throw new InstagramError('not_found');
    const rows = await tx.$queryRaw<{ trigger_index: number; code: string; media_id: string; permalink: string | null; bound_at: Date }[]>`
      SELECT trigger_index, code, media_id, permalink, bound_at FROM instagram_caption_code_bindings
      WHERE account_id=${actor.accountId}::uuid AND flow_id=${flowId}::uuid
      ORDER BY trigger_index, bound_at DESC LIMIT 50`;
    return rows.map((r) => ({ triggerIndex: r.trigger_index, code: r.code, mediaId: r.media_id, permalink: r.permalink,
      boundAt: new Date(r.bound_at).toISOString() }));
  });
}
