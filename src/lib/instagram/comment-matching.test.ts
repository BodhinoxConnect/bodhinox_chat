// Stage 2C: which ig_comment flow a comment starts (pure matching). The
// first-comment-per-post rule and the database side are covered by
// comment-flow.integration.test.ts.
import { describe, expect, it } from 'vitest';
import type { IgCommentTriggerConfig } from '@/lib/flows/types';
import {
  BACKUP_REPLY_VAR, adScopeMatch, backupReplyText, commentMatchesTrigger, isNextPost, keywordListMatches, pickPublicReply, postScopeMatch, rankCommentFlows,
} from './comment-matching';

const IG = '11111111-1111-4111-8111-111111111111';
const comment = (text: string, mediaId: string | null = '1700') => ({ instagramAccountId: IG, mediaId, text });
const cfg = (over: Partial<IgCommentTriggerConfig> = {}): IgCommentTriggerConfig => ({ post_scope: 'any', ...over });

describe('keyword modes', () => {
  it('contains matches anywhere, case- and space-insensitively', () => {
    expect(keywordListMatches('Whats the PRICE?', ['price'], 'contains')).toBe(true);
    expect(keywordListMatches('  Link please ', ['LINK'], undefined)).toBe(true);
    expect(keywordListMatches('hello', ['price'], 'contains')).toBe(false);
  });
  it('exact matches the whole comment only', () => {
    expect(keywordListMatches(' Price ', ['price'], 'exact')).toBe(true);
    expect(keywordListMatches('price?', ['price'], 'exact')).toBe(false);
  });
  it('ignores blank keywords and non-lists', () => {
    expect(keywordListMatches('anything', ['', '  '], 'contains')).toBe(false);
    expect(keywordListMatches('anything', 'price', 'contains')).toBe(false);
  });
});

describe('commentMatchesTrigger', () => {
  it('an empty include list matches any comment; the exclude list wins', () => {
    expect(commentMatchesTrigger(cfg(), comment('love it'))).toBe('yes');
    expect(commentMatchesTrigger(cfg({ include_keywords: ['price'] }), comment('love it'))).toBe('no');
    expect(commentMatchesTrigger(cfg({ include_keywords: ['price'] }), comment('price pls'))).toBe('yes');
    expect(commentMatchesTrigger(cfg({ include_keywords: ['price'], exclude_keywords: ['scam'] }), comment('price? scam'))).toBe('no');
    expect(commentMatchesTrigger(cfg({ exclude_keywords: ['spam'], exclude_mode: 'exact' }), comment('not spam'))).toBe('yes');
  });
  it('listens only on its own account when one is chosen', () => {
    expect(commentMatchesTrigger(cfg({ instagram_account_id: '22222222-2222-4222-8222-222222222222' }), comment('hi'))).toBe('no');
    expect(commentMatchesTrigger(cfg({ instagram_account_id: IG }), comment('hi'))).toBe('yes');
  });
  it('specific posts match only the listed media', () => {
    const specific = cfg({ post_scope: 'specific', media_ids: ['1700', '1800'] });
    expect(commentMatchesTrigger(specific, comment('hi', '1800'))).toBe('yes');
    expect(commentMatchesTrigger(specific, comment('hi', '1900'))).toBe('no');
    expect(commentMatchesTrigger(specific, comment('hi', null))).toBe('no');
  });
  it('next post: resolved matches only that post; unresolved needs the publish-time check', () => {
    const next = cfg({ post_scope: 'next', next_after: '2026-11-10T10:00:00Z' });
    expect(postScopeMatch(next, '1700')).toBe('check');
    expect(postScopeMatch(next, '1700', '1700')).toBe('yes');
    expect(postScopeMatch(next, '1800', '1700')).toBe('no');
    expect(postScopeMatch({ ...next, resolved_media_id: '1700' }, '1700')).toBe('yes');
    expect(postScopeMatch({ post_scope: 'next' }, '1700')).toBe('no');
    // A keyword miss is a miss whatever the post.
    expect(commentMatchesTrigger({ ...next, include_keywords: ['price'] }, comment('hi'))).toBe('no');
  });
});

describe('next-post resolution', () => {
  const media = [
    { id: '30', timestamp: '2026-11-12T00:00:00Z' },
    { id: '20', timestamp: '2026-11-11T00:00:00Z' },
    { id: '10', timestamp: '2026-11-09T00:00:00Z' },
    { id: '40', timestamp: null },
  ];
  it('is the first post published after the choice was made', () => {
    expect(isNextPost('20', media, '2026-11-10T00:00:00Z')).toBe(true);
    expect(isNextPost('30', media, '2026-11-10T00:00:00Z')).toBe(false);
    expect(isNextPost('10', media, '2026-11-10T00:00:00Z')).toBe(false);
    expect(isNextPost('40', media, '2026-11-10T00:00:00Z')).toBe(false);
    expect(isNextPost('20', media, 'not a date')).toBe(false);
    expect(isNextPost(null, media, '2026-11-10T00:00:00Z')).toBe(false);
    expect(isNextPost('20', [], '2026-11-10T00:00:00Z')).toBe(false);
  });
});

describe('caption-code posts (v2.4-d)', () => {
  const code = cfg({ post_scope: 'caption_code', caption_code: 'bx4k2p', code_after: '2026-12-19T00:00:00Z' });
  it('matches only the bound post and never asks for a check', () => {
    expect(postScopeMatch(code, '1700', '1700')).toBe('yes');
    expect(postScopeMatch(code, '1800', '1700')).toBe('no');
    expect(postScopeMatch(code, '1700')).toBe('no');
    expect(postScopeMatch(code, '1700', null)).toBe('no');
    expect(postScopeMatch(code, null, '1700')).toBe('no');
    expect(commentMatchesTrigger(code, comment('hi'), '1700')).toBe('yes');
    expect(commentMatchesTrigger(code, comment('hi'))).toBe('no');
  });
  it('ranks a caption-code flow with specific posts, ahead of next and any', () => {
    const ranked = rankCommentFlows([
      { flowId: 'a', createdAt: '2026-01-01T00:00:00Z', config: cfg() },
      { flowId: 'c', createdAt: '2026-01-02T00:00:00Z', config: cfg({ post_scope: 'next' }) },
      { flowId: 'k', createdAt: '2026-03-01T00:00:00Z', config: code },
      { flowId: 'd', createdAt: '2026-02-01T00:00:00Z', config: cfg({ post_scope: 'specific', media_ids: ['1'] }) },
    ]);
    expect(ranked.map((f) => f.flowId)).toEqual(['d', 'k', 'c', 'a']);
  });
});

describe('ranking and public replies', () => {
  it('ranks specific, then any ad (v2.4-c), then next, then any', () => {
    const ranked = rankCommentFlows([
      { flowId: 'any', createdAt: '2026-01-01T00:00:00Z', config: cfg() },
      { flowId: 'next', createdAt: '2026-01-01T00:00:00Z', config: cfg({ post_scope: 'next' }) },
      { flowId: 'ad', createdAt: '2026-03-01T00:00:00Z', config: cfg({ post_scope: 'ad', any_ad: true }) },
      { flowId: 'specific', createdAt: '2026-04-01T00:00:00Z', config: cfg({ post_scope: 'specific', media_ids: ['1'] }) },
    ]);
    expect(ranked.map((f) => f.flowId)).toEqual(['specific', 'ad', 'next', 'any']);
  });
  it('the own order (A06) decides between equal scopes only', () => {
    const flow = (flowId: string, place: number, over: Partial<IgCommentTriggerConfig> = {}) => ({ flowId, place, createdAt: `2026-01-0${flowId.length}T00:00:00Z`, config: cfg(over) });
    const ranked = rankCommentFlows([flow('a', 3), flow('bb', 0), flow('ccc', 3), flow('dddd', 2, { post_scope: 'specific', media_ids: ['1'] })]);
    expect(ranked.map((f) => f.flowId)).toEqual(['dddd', 'bb', 'a', 'ccc']);
  });
  it('ranks specific, then next, then any; oldest first within a scope', () => {
    const ranked = rankCommentFlows([
      { flowId: 'a', createdAt: '2026-01-01T00:00:00Z', config: cfg() },
      { flowId: 'b', createdAt: '2026-02-01T00:00:00Z', config: cfg({ post_scope: 'specific', media_ids: ['1'] }) },
      { flowId: 'c', createdAt: '2026-03-01T00:00:00Z', config: cfg({ post_scope: 'next' }) },
      { flowId: 'd', createdAt: '2026-01-15T00:00:00Z', config: cfg({ post_scope: 'specific', media_ids: ['1'] }) },
    ]);
    expect(ranked.map((f) => f.flowId)).toEqual(['d', 'b', 'c', 'a']);
  });
  it('picks one valid variant per comment, the same one on every retry', () => {
    const valid = (t: string) => t.trim().length > 0;
    const replies = ['One', 'Two', ' ', 'Three'];
    const first = pickPublicReply(replies, '18000000001', valid);
    expect(['One', 'Two', 'Three']).toContain(first);
    expect(pickPublicReply(replies, '18000000001', valid)).toBe(first);
    const picks = new Set(Array.from({ length: 30 }, (_, i) => pickPublicReply(replies, `1800000${i}`, valid)));
    expect(picks.size).toBeGreaterThan(1);
    expect(pickPublicReply([], '1', valid)).toBeNull();
    expect(pickPublicReply(undefined, '1', valid)).toBeNull();
  });
});

describe('backup public reply (igp-c)', () => {
  const valid = (t: string) => t.trim().length > 0;
  const backup = { trigger_type: 'ig_comment', config: cfg({ public_replies: ['One', 'Two'], public_reply_when: 'dm_refused' }) };
  const triggers = [
    { trigger_type: 'keyword', config: backup.config }, backup,
    { trigger_type: 'ig_comment', config: cfg({ public_replies: ['No'] }) },
    { trigger_type: 'ig_comment', config: cfg({ public_replies: ['No'], public_reply_when: 'always' }) },
    { trigger_type: 'ig_comment', config: cfg({ public_replies: [' '], public_reply_when: 'dm_refused' }) },
    { trigger_type: 'ig_comment' },
  ];
  const text = (index: unknown, vars: Record<string, unknown> = { ig_comment_id: '1800' }) =>
    backupReplyText(triggers, { ...vars, [BACKUP_REPLY_VAR]: index }, valid);

  it('is the named comment trigger’s own text, the same one for the same comment', () => {
    expect(['One', 'Two']).toContain(text(1));
    expect(text(1)).toBe(text(1));
  });
  it('is nothing for another trigger, another mode, no usable reply, no comment or a variable that names no trigger', () => {
    for (const index of [0, 2, 3, 4, 5, 6, -1, 1.5, NaN, '1', 'Customer text', ['One'], null, undefined]) expect(text(index), String(index)).toBeNull();
    for (const id of [undefined, '', 18]) expect(text(1, { ig_comment_id: id })).toBeNull();
    for (const vars of [null, undefined, { ig_comment_id: '1800' }]) expect(backupReplyText(triggers, vars, valid)).toBeNull();
  });
});

describe('any ad (v2.4-c)', () => {
  const ad = (text: string, over: { adId?: string | null; adCommentsEnabled?: boolean } = {}) =>
    ({ ...comment(text), adId: '120200000000001', adCommentsEnabled: true, ...over });
  const anyAd = cfg({ post_scope: 'ad', any_ad: true });

  it('matches only a comment with a valid ad id while the switch is on', () => {
    expect(commentMatchesTrigger(anyAd, ad('hi'))).toBe('yes');
    expect(commentMatchesTrigger(anyAd, ad('hi', { adId: null }))).toBe('no');
    expect(commentMatchesTrigger(anyAd, ad('hi', { adId: 'abc' }))).toBe('no');
    expect(commentMatchesTrigger(anyAd, ad('hi', { adId: '1'.repeat(33) }))).toBe('no');
    expect(commentMatchesTrigger(anyAd, comment('hi'))).toBe('no');
  });
  it('switch off: matches nothing and never falls back to any post', () => {
    expect(commentMatchesTrigger(anyAd, ad('hi', { adCommentsEnabled: false }))).toBe('no');
    expect(commentMatchesTrigger(anyAd, { ...comment('hi'), adId: '120200000000001' })).toBe('no');
    expect(adScopeMatch({ adId: '1' })).toBe('no');
    expect(adScopeMatch({ adId: '1', adCommentsEnabled: true })).toBe('yes');
  });
  it('postScopeMatch never matches an any-ad trigger by post id', () => {
    for (const id of ['1700', '1', null]) expect(postScopeMatch(anyAd, id)).toBe('no');
  });
  it('wave 28 review: fails closed on the scope alone, and on any_ad with another scope', () => {
    // Code that ignores any_ad (before v2.4-c) still sees the 'ad' scope, which matches no post.
    for (const id of ['1700', '1', null]) expect(postScopeMatch(cfg({ post_scope: 'ad' }), id)).toBe('no');
    expect(commentMatchesTrigger(cfg({ post_scope: 'ad' }), ad('hi'))).toBe('no');
    // The pre-review shape (any post with any_ad) never answers every comment, nor ad comments.
    const old = cfg({ post_scope: 'any', any_ad: true });
    expect(commentMatchesTrigger(old, ad('hi'))).toBe('no');
    expect(commentMatchesTrigger(old, comment('hi'))).toBe('no');
  });
  it('keywords and the account filter still apply to ad matches', () => {
    const kw = cfg({ post_scope: 'ad', any_ad: true, include_keywords: ['price'], exclude_keywords: ['spam'] });
    expect(commentMatchesTrigger(kw, ad('Price?'))).toBe('yes');
    expect(commentMatchesTrigger(kw, ad('hello'))).toBe('no');
    expect(commentMatchesTrigger(kw, ad('price spam'))).toBe('no');
    expect(commentMatchesTrigger(cfg({ post_scope: 'ad', any_ad: true, instagram_account_id: '22222222-2222-4222-8222-222222222222' }), ad('hi'))).toBe('no');
  });
  it('existing scopes give the same answer with or without an ad id', () => {
    const configs = [cfg(), cfg({ post_scope: 'specific', media_ids: ['1700'] }), cfg({ post_scope: 'specific', media_ids: ['9'] }),
      cfg({ post_scope: 'next', next_after: '2026-01-01T00:00:00Z' }), cfg({ post_scope: 'next', resolved_media_id: '1700' })];
    for (const c of configs) {
      expect(commentMatchesTrigger(c, ad('hi'))).toBe(commentMatchesTrigger(c, comment('hi')));
      expect(commentMatchesTrigger(c, ad('hi', { adCommentsEnabled: false }))).toBe(commentMatchesTrigger(c, comment('hi')));
    }
  });
});

describe('ad comment on a caption-code post (wave 28: v2.4-c with v2.4-d)', () => {
  const bound = '1700';
  const code = cfg({ post_scope: 'caption_code', caption_code: 'bx4k2p', code_after: '2026-12-19T00:00:00Z' });
  const anyAd = cfg({ post_scope: 'ad', any_ad: true });
  const adComment = (over: { adCommentsEnabled?: boolean } = {}) =>
    ({ ...comment('hi', bound), adId: '120200000000001', adCommentsEnabled: true, ...over });

  it('the caption-code trigger still matches its bound post when the comment arrives through an ad', () => {
    expect(commentMatchesTrigger(code, adComment(), bound)).toBe('yes');
    expect(commentMatchesTrigger(code, adComment({ adCommentsEnabled: false }), bound)).toBe('yes');
    // Not bound yet (or IG_CAPTION_CODE_ENABLED off, so no binding is read): the ad id alone never matches it.
    expect(commentMatchesTrigger(code, adComment(), null)).toBe('no');
  });
  it('the caption-code flow ranks ahead of an any-ad flow that also matches', () => {
    expect(commentMatchesTrigger(anyAd, adComment())).toBe('yes');
    const ranked = rankCommentFlows([
      { flowId: 'ad', createdAt: '2026-01-01T00:00:00Z', config: anyAd },
      { flowId: 'code', createdAt: '2026-12-19T00:00:00Z', config: code },
    ]);
    expect(ranked.map((f) => f.flowId)).toEqual(['code', 'ad']);
  });
  it('with the caption code unbound, the any-ad flow answers the ad comment alone', () => {
    const offers = [{ flowId: 'ad', config: anyAd }, { flowId: 'code', config: code }]
      .filter((f) => commentMatchesTrigger(f.config, adComment(), null) !== 'no');
    expect(offers.map((f) => f.flowId)).toEqual(['ad']);
  });
});
