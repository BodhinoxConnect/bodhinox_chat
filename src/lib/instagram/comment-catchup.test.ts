// v2.4-a: which older comments a catch-up run picks (selectCatchupComments, pure), and which comment triggers can run.
import { describe, expect, it } from 'vitest';
import type { IgCommentTriggerConfig } from '@/lib/flows/types';
import { CATCHUP_MAX_COMMENTS, CATCHUP_WINDOW_MS, catchupTriggers, selectCatchupComments, withCaptionCodeBindings, type CatchupComment, type SelectInput } from './comment-catchup';

const IG = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2027-03-10T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const MIN = 60_000;
const ANY: IgCommentTriggerConfig = { post_scope: 'any' };

let seq = 100;
const comment = (over: Partial<CatchupComment> = {}): CatchupComment => {
  seq++;
  return { id: String(seq), mediaId: '900', text: 'price please', timestamp: ago(60 * MIN), fromId: String(5000 + seq), username: `user${seq}`, hidden: false, ...over };
};
const select = (comments: CatchupComment[], over: Partial<SelectInput> = {}) => selectCatchupComments({
  comments, triggers: [ANY], instagramAccountId: IG, accountIgId: '1', accountUsername: 'shop', recorded: new Set(), earlierPersons: new Set(), now: NOW, ...over,
});

describe('selectCatchupComments', () => {
  it('keeps comments inside the window only; no time counts as outside', () => {
    const inside = comment({ timestamp: ago(CATCHUP_WINDOW_MS - MIN) });
    const outside = comment({ timestamp: ago(CATCHUP_WINDOW_MS + MIN) });
    const none = comment({ timestamp: null });
    const { selected, skipped } = select([inside, outside, none]);
    expect(selected.map((c) => c.id)).toEqual([inside.id]);
    expect(skipped.window).toBe(2);
  });

  it('skips recorded, own (by id or username, any case) and sender-less comments', () => {
    const recorded = comment();
    const byId = comment({ fromId: '1' });
    const byName = comment({ username: '@SHOP' });
    const anonymous = comment({ fromId: null });
    const ok = comment();
    const { selected, skipped } = select([recorded, byId, byName, anonymous, ok], { recorded: new Set([recorded.id]) });
    expect(selected.map((c) => c.id)).toEqual([ok.id]);
    expect(skipped).toMatchObject({ handled: 1, own: 2, notMatching: 1 });
  });

  it('skips a comment hidden on Instagram (by the business or Meta\'s filter)', () => {
    const hidden = comment({ hidden: true });
    const ok = comment();
    const { selected, skipped } = select([hidden, ok]);
    expect(selected.map((c) => c.id)).toEqual([ok.id]);
    expect(skipped.notMatching).toBe(1);
  });

  it('applies include and exclude keywords and the post scope', () => {
    const triggers: IgCommentTriggerConfig[] = [{ post_scope: 'specific', media_ids: ['900'], include_keywords: ['price'], exclude_keywords: ['spam'] }];
    const hit = comment();
    const excluded = comment({ text: 'price spam' });
    const noKeyword = comment({ text: 'hello' });
    const otherPost = comment({ mediaId: '901' });
    const { selected, skipped } = select([hit, excluded, noKeyword, otherPost], { triggers });
    expect(selected.map((c) => c.id)).toEqual([hit.id]);
    expect(skipped.notMatching).toBe(3);
  });

  it('v2.4-c: catchupTriggers drops an "any ad" trigger', () => {
    const anyAd: IgCommentTriggerConfig = { post_scope: 'ad', any_ad: true };
    expect(catchupTriggers({ trigger_type: 'ig_comment', trigger_config: anyAd, extra_triggers: [] })).toEqual([]);
    // Wave 28 review: the 'ad' scope alone is never treated as a post scope.
    expect(catchupTriggers({ trigger_type: 'ig_comment', trigger_config: { post_scope: 'ad' }, extra_triggers: [] })).toEqual([]);
    const anyPost: IgCommentTriggerConfig = { post_scope: 'any' };
    expect(catchupTriggers({ trigger_type: 'ig_comment', trigger_config: anyAd, extra_triggers: [{ trigger_type: 'ig_comment', config: anyPost }] }))
      .toEqual([anyPost]);
  });

  it('never matches an unresolved "next post" trigger, and catchupTriggers drops it', () => {
    const next: IgCommentTriggerConfig = { post_scope: 'next', next_after: '2027-03-01T00:00:00.000Z' };
    expect(select([comment()], { triggers: [next] }).selected).toEqual([]);
    expect(catchupTriggers({ trigger_type: 'ig_comment', trigger_config: next, extra_triggers: [] })).toEqual([]);
    const resolved = { ...next, resolved_media_id: '900' };
    expect(catchupTriggers({ trigger_type: 'ig_comment', trigger_config: resolved, extra_triggers: [{ trigger_type: 'keyword', config: { keywords: ['hi'] } }] }))
      .toEqual([resolved]);
    expect(select([comment()], { triggers: [resolved] }).selected).toHaveLength(1);
  });

  it('catches up a caption-code trigger on its bound post only, and leaves out one still waiting (v2.4-d)', () => {
    const code: IgCommentTriggerConfig = { post_scope: 'caption_code', caption_code: 'bx4k2p', code_after: '2027-03-01T00:00:00.000Z' };
    const waiting: IgCommentTriggerConfig = { ...code, caption_code: 'bx9999' };
    const bindings = [{ code: 'bx4k2p', instagram_account_id: IG, media_id: '900' }];
    const triggers = withCaptionCodeBindings([code, waiting], bindings, true);
    expect(triggers).toEqual([{ ...code, post_scope: 'specific', media_ids: ['900'], instagram_account_id: IG }]);
    expect(select([comment(), comment({ mediaId: '901' })], { triggers }).selected).toHaveLength(1);
    // Another account's binding, or the switch off: nothing to catch up.
    expect(withCaptionCodeBindings([{ ...code, instagram_account_id: '00000000-0000-4000-8000-0000000000b2' }], bindings, true)).toEqual([]);
    expect(withCaptionCodeBindings([code], bindings, false)).toEqual([]);
    expect(select([comment()], { triggers: [code] }).selected).toEqual([]);
  });

  it('first_per_post: one comment per person per post, none for a person with an earlier event there', () => {
    const first = comment({ fromId: '77', timestamp: ago(90 * MIN) });
    const second = comment({ fromId: '77', timestamp: ago(30 * MIN) });
    const otherPost = comment({ fromId: '77', mediaId: '901' });
    const earlier = comment({ fromId: '88' });
    const { selected, skipped } = select([second, first, otherPost, earlier], { earlierPersons: new Set(['900:88']) });
    expect(selected.map((c) => c.id)).toEqual([first.id, otherPost.id]);
    expect(skipped.notMatching).toBe(2);
  });

  it('every_comment keeps all of a person\'s comments', () => {
    const a = comment({ fromId: '77', timestamp: ago(90 * MIN) });
    const b = comment({ fromId: '77', timestamp: ago(30 * MIN) });
    const { selected } = select([a, b], { triggers: [{ post_scope: 'any', comment_frequency: 'every_comment' }], earlierPersons: new Set(['900:77']) });
    expect(selected.map((c) => c.id)).toEqual([a.id, b.id]);
  });

  it('caps at 200, oldest first, and gives the same answer for the same input', () => {
    const many = Array.from({ length: CATCHUP_MAX_COMMENTS + 1 }, (_, i) => comment({ timestamp: ago((300 - i) * MIN) }));
    const shuffled = [...many].reverse();
    const one = select(shuffled);
    expect(one.selected).toHaveLength(CATCHUP_MAX_COMMENTS);
    expect(one.skipped.overCap).toBe(1);
    expect(one.selected[0].id).toBe(many[0].id);
    expect(one.selected.map((c) => c.id)).toEqual(many.slice(0, CATCHUP_MAX_COMMENTS).map((c) => c.id));
    expect(select(many)).toEqual(one);
  });
});
