// Stage 2C: the story and default-reply trigger rules (pure).
import { describe, expect, it } from "vitest";
import { byPrecedence, defaultReplyApplies, defaultReplyForAccount, instagramFactsFrom, sharedPostMatches, shareToStoryMatches, storyReplyMatches } from "./triggers";
import { defaultReplyDays } from "./types";

const text = (t: string) => ({ kind: "text" as const, text: t, meta_message_id: "m" });

describe("instagramFactsFrom", () => {
  it("reads only the fixed keys process-webhook writes", () => {
    expect(instagramFactsFrom({ ig: { story: true, story_id: "18011", url: "https://cdn.example/s" } }))
      .toEqual({ storyReply: { storyId: "18011", reaction: false } });
    expect(instagramFactsFrom({ ig: { story: true, story_id: "x'; drop", reaction: true } }))
      .toEqual({ storyReply: { storyId: null, reaction: true } });
    expect(instagramFactsFrom({ ig: { story_mention: true } })).toEqual({ storyMention: true });
    expect(instagramFactsFrom({ ig: { quick_reply: true } })).toEqual({});
    expect(instagramFactsFrom(null)).toEqual({});
    expect(instagramFactsFrom({ ig: "story" })).toEqual({});
  });
});

describe("storyReplyMatches", () => {
  const reply = { storyReply: { storyId: "18011", reaction: false } };
  const reaction = { storyReply: { storyId: "18011", reaction: true } };
  it("any story and any reply by default; keywords narrow text replies", () => {
    expect(storyReplyMatches(reply, "nice", {})).toBe(true);
    expect(storyReplyMatches(reply, "nice", { keywords: ["price"] })).toBe(false);
    expect(storyReplyMatches(reply, "PRICE?", { keywords: ["price"] })).toBe(true);
    expect(storyReplyMatches(reply, "price?", { keywords: ["price"], match_mode: "exact" })).toBe(false);
    expect(storyReplyMatches({}, "nice", {})).toBe(false);
  });
  it("reactions only when switched on; story ids must match", () => {
    expect(storyReplyMatches(reaction, "x", {})).toBe(false);
    expect(storyReplyMatches(reaction, "x", { reactions: true })).toBe(true);
    expect(storyReplyMatches(reply, "nice", { story_ids: ["1"] })).toBe(false);
    expect(storyReplyMatches({ storyReply: { storyId: null, reaction: false } }, "nice", { story_ids: ["18011"] })).toBe(false);
  });
});

describe("default reply", () => {
  it("leaves replies and reactions to a story alone only when asked to (v3.3-b)", () => {
    const story = (reaction: boolean) => ({ storyReply: { storyId: "18011", reaction } });
    for (const facts of [story(false), story(true)]) {
      expect(defaultReplyApplies(text("nice"), facts, false)).toBe(true);
      expect(defaultReplyApplies(text("nice"), facts, false, true)).toBe(false);
    }
    expect(defaultReplyApplies(text("hi"), {}, false, true)).toBe(true);
    expect(defaultReplyApplies(text("hi"), { sharedPost: true }, false, true)).toBe(true);
  });
  it("takes 1 to 90 whole days, and nothing else (v3.3-b)", () => {
    for (const days of [1, 30, 90]) expect(defaultReplyDays({ every_days: days })).toBe(days);
    for (const days of [0, 91, -1, 1.5, "7", null, undefined, NaN]) expect(defaultReplyDays({ every_days: days })).toBeNull();
    expect(defaultReplyDays(null)).toBeNull();
  });
  it("never answers forms, carts, story mentions or our own postback codes", () => {
    expect(defaultReplyApplies(text("hi"), {}, false)).toBe(true);
    expect(defaultReplyApplies(text("hi"), { storyMention: true }, false)).toBe(false);
    expect(defaultReplyApplies(text("hi"), {}, true)).toBe(false);
    expect(defaultReplyApplies({ kind: "order", summary: "", vars: {}, meta_message_id: "m" }, {}, false)).toBe(false);
  });
  it("is the lowest tier; story triggers rank above keywords", () => {
    const flow = (trigger_type: string, created_at = "2026-01-01") => ({ trigger_type, created_at, status: "active" }) as never;
    const order = byPrecedence([flow("default_reply", "2020-01-01"), flow("keyword"), flow("first_inbound_message"), flow("ig_story_reply")])
      .map((f: { trigger_type: string }) => f.trigger_type);
    expect(order).toEqual(["ig_story_reply", "keyword", "first_inbound_message", "default_reply"]);
  });
});

// Stage 4B: Share-to-Story (documented fixture; needs live capture, dark behind INSTAGRAM_SHARE_TO_STORY_ENABLED).
describe("share to story", () => {
  it("reads the fixed flag only, and ranks between story mentions and story replies", () => {
    expect(instagramFactsFrom({ ig: { share_to_story: true, url: "https://cdn.example/p" } })).toEqual({ shareToStory: true });
    expect(instagramFactsFrom({ ig: { share_to_story: "true" } })).toEqual({});
    const flow = (trigger_type: string) => ({ trigger_type, created_at: "2026-01-01", status: "active" }) as never;
    const order = byPrecedence([flow("keyword"), flow("ig_story_reply"), flow("ig_share_to_story"), flow("ig_story_mention")])
      .map((f: { trigger_type: string }) => f.trigger_type);
    expect(order).toEqual(["ig_story_mention", "ig_share_to_story", "ig_story_reply", "keyword"]);
  });
  it("matches only a share, on the trigger's account (or any), and the default reply ignores it", () => {
    const every = "every_time" as const;
    expect(shareToStoryMatches({ shareToStory: true }, { frequency: every }, "acct-1")).toBe(true);
    expect(shareToStoryMatches({ shareToStory: true }, { frequency: every, instagram_account_id: "acct-2" }, "acct-1")).toBe(false);
    expect(shareToStoryMatches({ shareToStory: true }, { frequency: every, instagram_account_id: "acct-1" }, "acct-1")).toBe(true);
    expect(shareToStoryMatches({ storyMention: true }, { frequency: every }, "acct-1")).toBe(false);
    expect(defaultReplyApplies(text("hi"), { shareToStory: true }, false)).toBe(false);
  });
});

describe("shared post in a DM (v2.4-b)", () => {
  it("reads the fixed flag only, keeps a referral, and ranks after share to story, before story replies and keywords", () => {
    expect(instagramFactsFrom({ ig: { shared_post: true, url: "https://cdn.example/p" } })).toEqual({ sharedPost: true });
    expect(instagramFactsFrom({ ig: { shared_post: "yes" } })).toEqual({});
    expect(instagramFactsFrom({ ig: { shared_post: true, referral: { ref: "promo" } } }))
      .toEqual({ sharedPost: true, referral: { ref: "promo", fromAd: false, adId: null, adTitle: null } });
    const flow = (trigger_type: string) => ({ trigger_type, created_at: "2026-01-01", status: "active" }) as never;
    const order = byPrecedence([flow("keyword"), flow("ig_story_reply"), flow("ig_shared_post"), flow("ig_share_to_story")])
      .map((f: { trigger_type: string }) => f.trigger_type);
    expect(order).toEqual(["ig_share_to_story", "ig_shared_post", "ig_story_reply", "keyword"]);
  });
  it("left-c: with chosen posts only one of them matches; a missing or unusable id never does", () => {
    const facts = (id: unknown) => instagramFactsFrom({ ig: { shared_post: true, shared_media_id: id } });
    expect(facts("179")).toEqual({ sharedPost: true, sharedMediaId: "179" });
    for (const bad of [undefined, 179, "17a", "1".repeat(33), ""]) expect(facts(bad)).toEqual({ sharedPost: true });
    const chosen = { frequency: "every_time" as const, media_ids: ["178", "179"] };
    expect(sharedPostMatches(facts("179"), chosen, "acct-1")).toBe(true);
    expect(sharedPostMatches(facts("180"), chosen, "acct-1")).toBe(false);
    expect(sharedPostMatches(facts(undefined), chosen, "acct-1")).toBe(false);
    expect(sharedPostMatches(facts("179"), { ...chosen, instagram_account_id: "acct-2" }, "acct-1")).toBe(false);
    expect(sharedPostMatches(facts("180"), { frequency: "every_time" }, "acct-1")).toBe(true);
  });
  it("matches only a shared post, on the trigger's account (or any); the default reply still answers it", () => {
    const every = "every_time" as const;
    expect(sharedPostMatches({ sharedPost: true }, { frequency: every }, "acct-1")).toBe(true);
    expect(sharedPostMatches({ sharedPost: true }, null, "acct-1")).toBe(true);
    expect(sharedPostMatches({ sharedPost: true }, { frequency: every, instagram_account_id: "acct-2" }, "acct-1")).toBe(false);
    expect(sharedPostMatches({ sharedPost: true }, { frequency: every, instagram_account_id: "acct-1" }, "acct-1")).toBe(true);
    expect(sharedPostMatches({}, { frequency: every }, "acct-1")).toBe(false);
    expect(sharedPostMatches({ shareToStory: true }, { frequency: every }, "acct-1")).toBe(false);
    expect(defaultReplyApplies(text("hi"), { sharedPost: true }, false)).toBe(true);
  });
});

describe("defaultReplyForAccount (per-account default reply)", () => {
  const SHOP = "11111111-1111-4111-8111-111111111111";
  const STUDIO = "22222222-2222-4222-8222-222222222222";
  it("answers with the account's own reply, never another account's", () => {
    expect(defaultReplyForAccount({ instagram_account_id: SHOP }, SHOP, true)).toBe(true);
    expect(defaultReplyForAccount({ instagram_account_id: STUDIO }, SHOP, true)).toBe(false);
    expect(defaultReplyForAccount({ instagram_account_id: SHOP }, null, false)).toBe(false);
  });

  it("keeps the workspace-wide reply as the fallback for an account with no own reply", () => {
    expect(defaultReplyForAccount({ frequency: "every_time" }, SHOP, false)).toBe(true);
    expect(defaultReplyForAccount({}, SHOP, true)).toBe(false);
    expect(defaultReplyForAccount(null, null, false)).toBe(true);
  });
});
