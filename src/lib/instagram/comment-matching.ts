// Which ig_comment flow a comment starts (Stage 2, plan item 2). Pure: no I/O.
//
// The webhook processor (process-webhook.ts) calls these inside its tenant
// transaction, where the comment text is still in memory; the text is never
// stored or logged. It ranks the workspace's live comment flows, and only a
// person's first comment on a post is offered to them at all.
//
// Post scope:
//   any       every post
//   specific  the listed media ids
//   next      the first post published after `next_after`. It is resolved by
//             the first comment that starts the flow on it (that comment's
//             event row links the run, so later comments read the media id
//             back). Until then a comment needs the post's publish time from
//             Graph, which only the private-reply job may fetch: such a flow is
//             a 'check' candidate, decided by isNextPost.
//   ad        (v2.4-c, with any_ad: true) only comments Meta's webhook marks
//             with an ad id, and only while IG_AD_COMMENTS_ENABLED is on. A post
//             id alone never matches it, and code from before v2.4-c reads the
//             unknown scope as no match. any_ad with any other scope matches nothing.
//   caption_code  (v2.4-d) the post the worker bound by its caption code; never 'check'.
// Keywords: include (empty matches any comment) and exclude (wins over a
// match), each with its own mode, case-insensitive and trimmed.
import type { IgCommentTriggerConfig, IgKeywordMode } from '@/lib/flows/types';

export type PostMatch = 'yes' | 'no' | 'check';

export interface CommentFacts {
  instagramAccountId: string;
  mediaId: string | null;
  /** The comment text (memory only). */
  text: string;
  /** v2.4-c: Meta's media.ad_id when the comment was on an ad. Callers without it (catch-up) never match an any_ad trigger. */
  adId?: string | null;
  /** v2.4-c: IG_AD_COMMENTS_ENABLED at match time. */
  adCommentsEnabled?: boolean;
}

const MEDIA_ID = /^\d{1,32}$/;

/** Lower-cased, Unicode-normalised and trimmed, so "PRICE " and "price" are the same word. */
export function normalizeForMatch(text: string): string {
  return text.normalize('NFKC').trim().toLowerCase();
}

const words = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((k): k is string => typeof k === 'string' && k.trim().length > 0).map(normalizeForMatch) : [];

/** Whether any keyword matches: `contains` anywhere in the text, `exact` the whole text. */
export function keywordListMatches(text: string, keywords: unknown, mode: IgKeywordMode | undefined): boolean {
  const list = words(keywords);
  if (!list.length) return false;
  const haystack = normalizeForMatch(text);
  return mode === 'exact' ? list.includes(haystack) : list.some((k) => haystack.includes(k));
}

/** True when the list has at least one usable keyword. */
export const hasKeywords = (value: unknown): boolean => words(value).length > 0;

/**
 * Whether the post fits the trigger's scope. `resolvedNext` is the post a
 * `next` or caption-code trigger is bound to (for `next`, read from its linked
 * comment events; for `caption_code`, its binding row).
 */
export function postScopeMatch(cfg: IgCommentTriggerConfig, mediaId: string | null, resolvedNext: string | null = null): PostMatch {
  if (cfg.any_ad === true || cfg.post_scope === 'ad') return 'no';
  if (cfg.post_scope === 'any') return 'yes';
  if (!mediaId || !MEDIA_ID.test(mediaId)) return 'no';
  if (cfg.post_scope === 'specific') return Array.isArray(cfg.media_ids) && cfg.media_ids.includes(mediaId) ? 'yes' : 'no';
  if (cfg.post_scope === 'caption_code') return resolvedNext !== null && resolvedNext === mediaId ? 'yes' : 'no';
  if (cfg.post_scope !== 'next') return 'no';
  const resolved = (typeof cfg.resolved_media_id === 'string' && cfg.resolved_media_id) || resolvedNext;
  if (resolved) return resolved === mediaId ? 'yes' : 'no';
  return typeof cfg.next_after === 'string' && Number.isFinite(Date.parse(cfg.next_after)) ? 'check' : 'no';
}

/** v2.4-c: whether a comment fits an 'any ad' trigger: the switch is on and Meta marked the comment with an ad id. */
export function adScopeMatch(facts: Pick<CommentFacts, 'adId' | 'adCommentsEnabled'>): PostMatch {
  return facts.adCommentsEnabled === true && typeof facts.adId === 'string' && MEDIA_ID.test(facts.adId) ? 'yes' : 'no';
}

/** Whether an ig_comment trigger listens on this account and post, whatever the comment says ('check': only if it is the next post). */
export function triggerPostMatch(cfg: IgCommentTriggerConfig, comment: Omit<CommentFacts, 'text'>, resolvedNext: string | null = null): PostMatch {
  if (cfg.instagram_account_id && cfg.instagram_account_id !== comment.instagramAccountId) return 'no';
  return cfg.any_ad === true && cfg.post_scope === 'ad' ? adScopeMatch(comment) : postScopeMatch(cfg, comment.mediaId, resolvedNext);
}

/** Whether a comment fits an ig_comment trigger ('check': only if its post is the next post). */
export function commentMatchesTrigger(cfg: IgCommentTriggerConfig, comment: CommentFacts, resolvedNext: string | null = null): PostMatch {
  const post = triggerPostMatch(cfg, comment, resolvedNext);
  if (post === 'no') return 'no';
  if (hasKeywords(cfg.include_keywords) && !keywordListMatches(comment.text, cfg.include_keywords, cfg.include_mode)) return 'no';
  if (keywordListMatches(comment.text, cfg.exclude_keywords, cfg.exclude_mode)) return 'no';
  return post;
}

export interface CommentFlowCandidate {
  flowId: string;
  createdAt: string;
  config: IgCommentTriggerConfig;
  /** A06: the flow's place in the workspace's own order (flows/settings.ts); the same for all without one. */
  place?: number;
}

const SCOPE_RANK: Record<string, number> = { specific: 0, caption_code: 0, next: 2, any: 3 };

/** Rank of a trigger's scope: specific posts and caption code 0, any ad 1, the next post 2, any post 3, unknown 9. */
export function scopeRank(cfg: IgCommentTriggerConfig): number {
  if (cfg.any_ad === true) return 1;
  return SCOPE_RANK[cfg.post_scope] ?? 9;
}

/** Specific posts (and caption-code posts) first, then any ad, then the next post, then any post; within each the workspace's own order, then the oldest flow. */
export function rankCommentFlows<T extends CommentFlowCandidate>(flows: readonly T[]): T[] {
  return [...flows].sort((a, b) =>
    scopeRank(a.config) - scopeRank(b.config) || (a.place ?? 0) - (b.place ?? 0)
    || a.createdAt.localeCompare(b.createdAt) || a.flowId.localeCompare(b.flowId));
}

export interface MediaTime { id: string; timestamp: string | null }

/**
 * Whether `mediaId` is the first post published after `nextAfter`, among the
 * account's recent posts (newest 50 from Graph). Unknown times never match.
 */
export function isNextPost(mediaId: string | null, media: readonly MediaTime[], nextAfter: string | undefined): boolean {
  const after = typeof nextAfter === 'string' ? Date.parse(nextAfter) : NaN;
  if (!mediaId || !Number.isFinite(after)) return false;
  let first: { id: string; at: number } | null = null;
  for (const item of media) {
    const at = item.timestamp ? Date.parse(item.timestamp) : NaN;
    if (!Number.isFinite(at) || at <= after) continue;
    if (!first || at < first.at || (at === first.at && item.id < first.id)) first = { id: item.id, at };
  }
  return first?.id === mediaId;
}

/**
 * One of the public reply variants, rotated by the comment id. Deterministic,
 * so a retried job picks the same one; null when none is usable.
 */
export function pickPublicReply(replies: unknown, commentId: string, isValid: (text: string) => boolean): string | null {
  const usable = Array.isArray(replies) ? replies.filter((r): r is string => typeof r === 'string' && isValid(r)) : [];
  if (!usable.length) return null;
  let hash = 0;
  for (const ch of commentId) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return usable[hash % usable.length];
}

/** The run variable that names the comment trigger (its effectiveTriggers index) whose public replies are a backup. */
export const BACKUP_REPLY_VAR = 'ig_backup_reply';

/**
 * The backup public reply of a run whose DM Instagram refused (igp-c), or null when its trigger has none. The text
 * always comes from the trigger, never from a run variable: a variable only names the trigger, which is checked again.
 */
export function backupReplyText(triggers: readonly { trigger_type: string; config?: unknown }[],
  vars: Record<string, unknown> | null | undefined, isValid: (text: string) => boolean): string | null {
  const index = vars?.[BACKUP_REPLY_VAR];
  const commentId = vars?.ig_comment_id;
  if (typeof index !== 'number' || !Number.isInteger(index) || typeof commentId !== 'string' || !commentId) return null;
  const trigger = triggers[index];
  if (trigger?.trigger_type !== 'ig_comment') return null;
  const config = (trigger.config ?? {}) as Partial<IgCommentTriggerConfig>;
  return config.public_reply_when === 'dm_refused' ? pickPublicReply(config.public_replies, commentId, isValid) : null;
}
