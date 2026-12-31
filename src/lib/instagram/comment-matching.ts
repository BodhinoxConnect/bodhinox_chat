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
// match), each with its own mode, case-insensitive and trimmed. v3.3-a (IG_COMMENT_MATCH_V2_ENABLED) adds the modes
// 'word' and 'starts_with', one forgiven typing mistake and a second list the comment needs a word of; while the switch
// is off a trigger that uses any of them matches nothing.
import { IG_TRIGGER_LIMITS, type IgCommentKeywordMode, type IgCommentTriggerConfig, type IgKeywordMode } from '@/lib/flows/types';
import { hasBlockedWord, normalizeMatchText } from '@/lib/moderation/text-match';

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
  /** v3.3-a: IG_COMMENT_MATCH_V2_ENABLED at match time. */
  matchV2Enabled?: boolean;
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

const isV2Mode = (mode: unknown): boolean => mode === 'word' || mode === 'starts_with';

/** v3.3-a: whether the trigger uses matching that only IG_COMMENT_MATCH_V2_ENABLED gives. Also the publish check's rule. */
export const usesCommentMatchV2 = (cfg: Partial<Record<keyof IgCommentTriggerConfig, unknown>>): boolean =>
  isV2Mode(cfg.include_mode) || isV2Mode(cfg.exclude_mode) || cfg.include_typos === true || hasKeywords(cfg.include_keywords_2);

const ONE_WORD = /^[\p{L}\p{M}]+$/u;
const COMMENT_WORDS = /[\p{L}\p{N}\p{M}_]+/gu;
/** Keywords shorter than this are never forgiven a mistake: too many short words are one letter apart. */
export const TYPO_MIN_LETTERS = 5;

/** The same word, or one letter added, missing, changed or two neighbours swapped. The first letter must be the same. */
function withinOneMistake(a: readonly string[], b: readonly string[]): boolean {
  if (a[0] !== b[0] || Math.abs(a.length - b.length) > 1) return false;
  let i = 1;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const rest = (from: number, other: number) => a.length - from === b.length - other && a.slice(from).every((letter, k) => letter === b[other + k]);
  return rest(i, i) || rest(i + 1, i + 1) || rest(i + 1, i) || rest(i, i + 1)
    || (a[i] === b[i + 1] && a[i + 1] === b[i] && rest(i + 2, i + 2));
}

/** `keywords` are normalised. Only single words of letters count, so a number is never "one digit off". */
function matchesWithTypo(text: string, keywords: readonly string[]): boolean {
  const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
  /** The letters as people see them: a Hindi letter with its vowel sign is one. */
  const lettersOf = (word: string): string[] => Array.from(segmenter.segment(word), (part) => part.segment);
  const wanted = keywords.filter((k) => ONE_WORD.test(k)).map(lettersOf).filter((letters) => letters.length >= TYPO_MIN_LETTERS);
  if (!wanted.length) return false;
  const said = (normalizeMatchText(text).match(COMMENT_WORDS) ?? []).map(lettersOf);
  return wanted.some((keyword) => said.some((word) => withinOneMistake(keyword, word)));
}

/**
 * A comment trigger's keyword list: keywordListMatches plus the v3.3-a modes. `word` keeps Indian vowel signs inside the
 * word ("दाम" is not in "दामी"); `starts_with` is the start of the comment. `typos` counts for contains and word only.
 */
export function commentKeywordsMatch(text: string, keywords: unknown, mode: IgCommentKeywordMode | undefined, typos = false): boolean {
  const list = words(keywords).map(normalizeMatchText).filter(Boolean);
  if (mode === 'starts_with') return list.some((k) => normalizeMatchText(text).startsWith(k));
  if (mode === 'word' ? hasBlockedWord(text, list) : keywordListMatches(text, keywords, mode)) return true;
  return typos && mode !== 'exact' && matchesWithTypo(text, list);
}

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
  // v3.3-a: with the switch off it starts nothing; it never falls back to a wider match.
  if (comment.matchV2Enabled !== true && usesCommentMatchV2(cfg)) return 'no';
  return cfg.any_ad === true && cfg.post_scope === 'ad' ? adScopeMatch(comment) : postScopeMatch(cfg, comment.mediaId, resolvedNext);
}

/** Whether a comment fits an ig_comment trigger ('check': only if its post is the next post). */
export function commentMatchesTrigger(cfg: IgCommentTriggerConfig, comment: CommentFacts, resolvedNext: string | null = null): PostMatch {
  const post = triggerPostMatch(cfg, comment, resolvedNext);
  if (post === 'no') return 'no';
  const typos = cfg.include_typos === true;
  if (hasKeywords(cfg.include_keywords) && !commentKeywordsMatch(comment.text, cfg.include_keywords, cfg.include_mode, typos)) return 'no';
  // The second list: anywhere in the comment. With "starts with" only the first list is about the start.
  if (hasKeywords(cfg.include_keywords_2) && !(isV2Mode(cfg.include_mode) || cfg.include_mode === 'exact'
    ? commentKeywordsMatch(comment.text, cfg.include_keywords_2, 'word', typos && cfg.include_mode === 'word')
    : commentKeywordsMatch(comment.text, cfg.include_keywords_2, 'contains', typos))) return 'no';
  if (commentKeywordsMatch(comment.text, cfg.exclude_keywords, cfg.exclude_mode)) return 'no';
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

/** v3.3-a: the only thing filled into a public reply wording (IG_PUBLIC_REPLY_V2_ENABLED): the commenter's username. */
const USERNAME_TOKEN = /\{\{\s*username\s*\}\}/gi;
/** What Instagram allows in a username. Anything else is not put into a public reply. */
const USERNAME = /^[A-Za-z0-9._]{1,30}$/;

export const hasUsernameToken = (text: string): boolean => text.search(USERNAME_TOKEN) !== -1;

/** The wording without the username: the token, its @ and the space or comma they leave behind are removed. */
const withoutUsername = (text: string): string => text.replace(/@?\{\{\s*username\s*\}\}/gi, '')
  .replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+([,.!?;:])/g, '$1').replace(/^[\s,.;:!-]+/, '').trim();

/** The wording with the commenter's username, or without it when it is unknown, unusual or makes the reply too long. */
export function fillUsername(text: string, username: string | null, isValid: (text: string) => boolean): string {
  const filled = username !== null && USERNAME.test(username) ? text.replace(USERNAME_TOKEN, () => username) : null;
  return filled !== null && isValid(filled) ? filled : withoutUsername(text);
}

/** Whether a wording is still a reply when the commenter's username is not known. */
export const stillReplyWithoutUsername = (text: string, isValid: (text: string) => boolean): boolean =>
  !hasUsernameToken(text) || isValid(withoutUsername(text));

/**
 * The public reply wordings that may be posted, in their order. With `v2` (IG_PUBLIC_REPLY_V2_ENABLED) at most 5, and one
 * with {{username}} must still be a reply without it; else one with {{username}} is left out, as nothing would fill it in.
 */
export function usablePublicReplies(replies: unknown, isValid: (text: string) => boolean, v2: boolean): string[] {
  const usable = Array.isArray(replies) ? replies.filter((r): r is string => typeof r === 'string' && isValid(r)
    && (v2 ? stillReplyWithoutUsername(r, isValid) : !hasUsernameToken(r))) : [];
  return v2 ? usable.slice(0, IG_TRIGGER_LIMITS.publicRepliesV2) : usable;
}

/**
 * One of the public reply variants, rotated by the comment id. Deterministic,
 * so a retried job picks the same one; null when none is usable. With IG_PUBLIC_REPLY_V2_ENABLED the
 * wordings take turns per Instagram account instead (public-reply-rotation.ts).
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
 * The backup public replies of a run whose DM Instagram refused (igp-c), empty when its trigger has none. The text
 * always comes from the trigger, never from a run variable: a variable only names the trigger, which is checked again.
 */
export function backupReplies(triggers: readonly { trigger_type: string; config?: unknown }[],
  vars: Record<string, unknown> | null | undefined, isValid: (text: string) => boolean, v2: boolean): string[] {
  const index = vars?.[BACKUP_REPLY_VAR];
  const commentId = vars?.ig_comment_id;
  if (typeof index !== 'number' || !Number.isInteger(index) || typeof commentId !== 'string' || !commentId) return [];
  const trigger = triggers[index];
  if (trigger?.trigger_type !== 'ig_comment') return [];
  const config = (trigger.config ?? {}) as Partial<IgCommentTriggerConfig>;
  return config.public_reply_when === 'dm_refused' ? usablePublicReplies(config.public_replies, isValid, v2) : [];
}
