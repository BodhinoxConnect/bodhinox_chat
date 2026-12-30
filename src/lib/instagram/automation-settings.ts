// The automation settings of one Instagram account (Instagram › Comments):
//   - `ignore_thread_replies` (igp-a, on by default): a reply under another comment starts no flow, rule or AI draft
//     (process-webhook.ts, ai-comments.ts).
//   - the owner's sending limits (igp-b, none by default): comment DMs per hour, and automatic public replies per hour,
//     per post and to 1 in N comments (private-reply.ts).
//   - hiding comments automatically (igp-e, off by default): links, blocked words, AI spam, and
//     the hourly limit for all three (fix-d, 200 unless changed) (comment-auto-hide.ts).
//   - the fewest public reply wordings (v3.3-a, 1 by default): checked when a comment automation is set live
//     (comment-publish.ts); one that is live already keeps running.
// Each part has its own switch (INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED, INSTAGRAM_OWNER_LIMITS_ENABLED,
// INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED, IG_PUBLIC_REPLY_V2_ENABLED): a part that is off is left out of the view and a change to it is refused; with
// all of them off every call is refused.
//
// Any member reads; admins change. The app role may only read the columns, so a change is authorised as the member
// (role, plan, this workspace's account) and then written by the worker together with its audit row. These are plain,
// repeatable settings: no Meta call, no job. The audit row keeps how many blocked words there are, never the words.
import { Prisma } from '@prisma/client';
import { hasMinRole } from '@/lib/auth/roles';
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant } from '@/lib/db/tenant';
import { IG_TRIGGER_LIMITS } from '@/lib/flows/types';
import { auditTx } from '@/lib/payments/ledger';
import { normalizeBlockedWords } from '@/lib/moderation/text-match';
import { igPublicReplyV2Enabled, instagramCommentAutoHideEnabled, instagramConfig, instagramIgnoreThreadRepliesEnabled, instagramOwnerLimitsEnabled } from './config';
import { autoHideSlotTaken } from './comment-auto-hide';
import { asWorker, type InstagramActor } from './connection';
import { InstagramError } from './errors';
import { respreadWaitingReplies } from './private-reply';
import {
  AUTO_HIDE_HOURLY_RANGE, effectiveAutoHideHourlyLimit, OWNER_LIMIT_KEYS, type OwnerLimitKey, type OwnerLimits,
} from './owner-limits';

export interface AutomationSettingsView {
  instagramAccountId: string;
  /** Absent while igp-a's switch is off. */
  ignoreThreadReplies?: boolean;
  /** Absent while igp-b's switch is off. */
  ownerLimits?: OwnerLimits;
  /** What the hourly limits count: comment DMs and automatic public replies in the last hour. With `ownerLimits`. */
  usage?: { dmsLastHour: number; publicRepliesLastHour: number };
  /**
   * Absent while igp-e's switch is off. `hiddenLastDay`: comments hidden automatically, or queued to be, in 24 hours.
   * `hiddenLastHour`: what `hourlyLimit` (fix-d) counts, so a hide that failed or is unclear is in it too.
   */
  autoHide?: { links: boolean; words: string[]; aiSpam: boolean; hiddenLastDay: number; hourlyLimit: number; hiddenLastHour: number };
  /** v3.3-a, absent while its switch is off: the fewest different public reply wordings, 1 to 5 (1 = no rule). */
  publicReplyMinWordings?: number;
}

export type AutomationSettingsPatch = {
  ignoreThreadReplies?: boolean; autoHideLinks?: boolean; autoHideWords?: string[]; autoHideAiSpam?: boolean;
  autoHideHourlyLimit?: number; publicReplyMinWordings?: number;
} & Partial<OwnerLimits>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LIMIT_COLUMNS = {
  dmHourlyLimit: 'dm_hourly_limit',
  publicReplyHourlyLimit: 'public_reply_hourly_limit',
  publicReplyPostLimit: 'public_reply_post_limit',
  publicReplyEveryN: 'public_reply_every_n',
} as const satisfies Record<OwnerLimitKey, string>;

type LimitColumn = (typeof LIMIT_COLUMNS)[OwnerLimitKey];

/** Whether any part of these settings is on (with Instagram itself). */
export const automationSettingsOn = (): boolean => instagramConfig() !== null && (instagramIgnoreThreadRepliesEnabled()
  || instagramOwnerLimitsEnabled() || instagramCommentAutoHideEnabled() || igPublicReplyV2Enabled());

/** Any member. Another workspace's account is not_found. */
export async function getAutomationSettings(actor: InstagramActor, instagramAccountId: string): Promise<AutomationSettingsView> {
  const threadReplies = instagramIgnoreThreadRepliesEnabled(), limits = instagramOwnerLimitsEnabled(), autoHide = instagramCommentAutoHideEnabled();
  if (!automationSettingsOn()) throw new InstagramError('instagram_not_enabled');
  if (!UUID.test(instagramAccountId)) throw new InstagramError('not_found');
  return withTenant(actor, async (tx) => {
    await requireFeature(tx, actor.accountId, 'instagram');
    const [account] = await tx.$queryRaw<({ status: string; ignore_thread_replies: boolean; auto_hide_links: boolean; auto_hide_words: string[];
      auto_hide_ai_spam: boolean; auto_hide_hourly_limit: number; public_reply_min_wordings: number } & Record<LimitColumn, number | null>)[]>`
      SELECT status, ignore_thread_replies, dm_hourly_limit, public_reply_hourly_limit, public_reply_post_limit, public_reply_every_n,
        auto_hide_links, auto_hide_words, auto_hide_ai_spam, auto_hide_hourly_limit, public_reply_min_wordings
      FROM instagram_accounts WHERE account_id=${actor.accountId}::uuid AND id=${instagramAccountId}::uuid`;
    if (!account) throw new InstagramError('not_found');
    if (account.status === 'disconnected') throw new InstagramError('instagram_account_disconnected');
    const view: AutomationSettingsView = { instagramAccountId, ...(threadReplies ? { ignoreThreadReplies: account.ignore_thread_replies } : {}),
      ...(igPublicReplyV2Enabled() ? { publicReplyMinWordings: account.public_reply_min_wordings } : {}) };
    if (autoHide) {
      const [hidden] = await tx.$queryRaw<{ day: number; hour: number }[]>`
        SELECT (count(*) FILTER (WHERE status IN ('queued','done')))::int AS day, (count(*) FILTER (WHERE ${autoHideSlotTaken}))::int AS hour
        FROM instagram_comment_actions WHERE account_id=${actor.accountId}::uuid AND instagram_account_id=${instagramAccountId}::uuid
          AND source='auto' AND created_at > now() - interval '24 hours'`;
      view.autoHide = {
        links: account.auto_hide_links, words: account.auto_hide_words, aiSpam: account.auto_hide_ai_spam, hiddenLastDay: hidden.day,
        hourlyLimit: effectiveAutoHideHourlyLimit(account.auto_hide_hourly_limit), hiddenLastHour: hidden.hour,
      };
    }
    if (!limits) return view;
    // The same counts private-reply.ts makes; each has its own partial index.
    const [usage] = await tx.$queryRaw<{ dms: number; replies: number }[]>`SELECT
      (SELECT count(*)::int FROM instagram_comment_events WHERE account_id=${actor.accountId}::uuid AND instagram_account_id=${instagramAccountId}::uuid
        AND private_reply_status IN ('sent','unknown') AND private_reply_at > now() - interval '1 hour') AS dms,
      (SELECT count(*)::int FROM instagram_comment_events WHERE account_id=${actor.accountId}::uuid AND instagram_account_id=${instagramAccountId}::uuid
        AND public_reply_at > now() - interval '1 hour') AS replies`;
    return {
      ...view,
      ownerLimits: Object.fromEntries(OWNER_LIMIT_KEYS.map((key) => [key, account[LIMIT_COLUMNS[key]]])) as OwnerLimits,
      usage: { dmsLastHour: usage.dms, publicRepliesLastHour: usage.replies },
    };
  });
}

/** Admin: changes the given settings (null clears a limit); the others stay as they are. */
export async function updateAutomationSettings(actor: InstagramActor, instagramAccountId: string,
  patch: AutomationSettingsPatch): Promise<AutomationSettingsView> {
  if (!hasMinRole(actor.role, 'admin')) throw new InstagramError('forbidden');
  const changed: Partial<Record<'ignore_thread_replies' | 'auto_hide_links' | 'auto_hide_ai_spam' | 'auto_hide_hourly_limit' | 'public_reply_min_wordings' | LimitColumn, boolean | number | null>> = {};
  if (patch.ignoreThreadReplies !== undefined) {
    if (!instagramIgnoreThreadRepliesEnabled()) throw new InstagramError('instagram_not_enabled');
    changed.ignore_thread_replies = patch.ignoreThreadReplies;
  }
  for (const key of OWNER_LIMIT_KEYS) {
    const value = patch[key];
    if (value === undefined) continue;
    if (!instagramOwnerLimitsEnabled()) throw new InstagramError('instagram_not_enabled');
    changed[LIMIT_COLUMNS[key]] = value;
  }
  if (patch.publicReplyMinWordings !== undefined) {
    if (!igPublicReplyV2Enabled()) throw new InstagramError('instagram_not_enabled');
    const value = patch.publicReplyMinWordings;
    if (!Number.isInteger(value) || value < 1 || value > IG_TRIGGER_LIMITS.publicRepliesV2) throw new InstagramError('invalid_request');
    changed.public_reply_min_wordings = value;
  }
  let words: string[] | null = null;
  if (patch.autoHideLinks !== undefined || patch.autoHideWords !== undefined || patch.autoHideAiSpam !== undefined
    || patch.autoHideHourlyLimit !== undefined) {
    if (!instagramCommentAutoHideEnabled()) throw new InstagramError('instagram_not_enabled');
    if (patch.autoHideLinks !== undefined) changed.auto_hide_links = patch.autoHideLinks;
    if (patch.autoHideAiSpam !== undefined) changed.auto_hide_ai_spam = patch.autoHideAiSpam;
    if (patch.autoHideHourlyLimit !== undefined) {
      const value = patch.autoHideHourlyLimit;
      if (!Number.isInteger(value) || value < AUTO_HIDE_HOURLY_RANGE[0] || value > AUTO_HIDE_HOURLY_RANGE[1]) throw new InstagramError('invalid_request');
      changed.auto_hide_hourly_limit = value;
    }
    if (patch.autoHideWords !== undefined) {
      words = normalizeBlockedWords(patch.autoHideWords);
      if (!words) throw new InstagramError('invalid_request');
    }
  }
  // Authorises: switch, plan, and a connected account of this workspace.
  const current = await getAutomationSettings(actor, instagramAccountId);
  const entries = Object.entries(changed);
  if (!entries.length && !words) return current;
  // The column names are the fixed ones above, never input.
  const sets = Prisma.join([
    ...entries.map(([column, value]) => Prisma.sql`${Prisma.raw(column)}=${value}`),
    ...(words ? [Prisma.sql`auto_hide_words=${words}::text[]`] : []),
  ]);
  await asWorker(actor.accountId, async (tx) => {
    const stored = await tx.$executeRaw`UPDATE instagram_accounts SET ${sets}
      WHERE account_id=${actor.accountId}::uuid AND id=${instagramAccountId}::uuid AND status<>'disconnected'`;
    if (!stored) throw new InstagramError('instagram_account_disconnected');
    await auditTx(tx, actor.accountId, actor.userId, 'instagram.automation_settings.update', instagramAccountId,
      { ...changed, ...(words ? { auto_hide_words_count: words.length } : {}) });
    if (patch.dmHourlyLimit !== undefined) await respreadWaitingReplies(tx, actor.accountId, instagramAccountId, patch.dmHourlyLimit);
  });
  return getAutomationSettings(actor, instagramAccountId);
}
