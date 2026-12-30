import { describe, expect, it } from "vitest";
import { CAPTION_CODE_PATTERN, FLOW_TRIGGER_TYPES } from "@/lib/flows/types";
import { resolveFallbackPolicy } from "@/lib/flows/fallback";
import type { BuilderState } from "../flow-editor-state";
import {
  addIds, addKeywords, addRefKeys, applyTriggerType, commentMode, commentModes, defaultTriggerConfig, newCaptionCode, offeredTriggerTypes, setAnyAd, setOptional, setPostScope, setPublicReplies, setTriggerAccount, toggleMedia,
} from "./ig-trigger-config";

const state = (patch: Partial<BuilderState> = {}): BuilderState => ({
  name: "f", description: "", trigger_type: "keyword", trigger_config: { keywords: ["hi"] }, entry_node_id: null, status: "draft",
  fallback_policy: resolveFallbackPolicy(undefined), test_numbers: [], nodes: [], ...patch,
});

describe("trigger settings", () => {
  it("gives every trigger type its starting settings", () => {
    for (const type of FLOW_TRIGGER_TYPES) expect(defaultTriggerConfig(type)).toBeTypeOf("object");
    expect(defaultTriggerConfig("ig_comment")).toEqual({
      post_scope: "any", include_keywords: [], include_mode: "contains", exclude_keywords: [], exclude_mode: "contains", public_replies: [],
    });
    expect(defaultTriggerConfig("default_reply")).toEqual({ frequency: "every_time" });
    expect(defaultTriggerConfig("ig_story_mention")).toEqual({ frequency: "every_time" });
    expect(defaultTriggerConfig("ig_story_reply")).toEqual({ keywords: [], match_mode: "contains", reactions: false });
    // Unchanged for the WhatsApp triggers.
    expect(defaultTriggerConfig("keyword")).toEqual({ keywords: [] });
    expect(defaultTriggerConfig("template_reply")).toEqual({ template_name: "", buttons: [] });
  });

  it("switching to a comment trigger adds a private reply as the first step", () => {
    const before = state({
      entry_node_id: "hello",
      nodes: [{ node_key: "hello", node_type: "send_message", config: { text: "hi", next_node_key: "" } }],
    });
    const after = applyTriggerType(before, "ig_comment");
    expect(after.trigger_type).toBe("ig_comment");
    const reply = after.nodes.find((n) => n.node_type === "ig_private_reply");
    expect(reply).toBeDefined();
    expect(after.entry_node_id).toBe(reply!.node_key);
    expect(reply!.config.next_node_key).toBe("hello");
    // Switching away and back reuses it instead of adding another.
    const again = applyTriggerType(applyTriggerType(after, "keyword"), "ig_comment");
    expect(again.nodes.filter((n) => n.node_type === "ig_private_reply")).toHaveLength(1);
  });

  it("(Stage 3) starts Live comment and ref link triggers with their settings; a Live comment flow opens with a private reply", () => {
    expect(defaultTriggerConfig("ig_live_comment")).toEqual({ keywords: [], match_mode: "contains" });
    expect(defaultTriggerConfig("ig_ref")).toEqual({ refs: [] });
    const before = state({ entry_node_id: "hello", nodes: [{ node_key: "hello", node_type: "send_message", config: { text: "hi", next_node_key: "" } }] });
    const live = applyTriggerType(before, "ig_live_comment");
    const reply = live.nodes.find((n) => n.node_type === "ig_private_reply");
    expect(live.entry_node_id).toBe(reply?.node_key);
    // A ref link opens the chat itself, so no private reply is added.
    const ref = applyTriggerType(before, "ig_ref");
    expect(ref.nodes).toBe(before.nodes);
    expect(ref.entry_node_id).toBe("hello");
  });

  it("keeps a private reply that already comes first behind a start step", () => {
    const before = state({
      entry_node_id: "start",
      nodes: [
        { node_key: "start", node_type: "start", config: { next_node_key: "pr" } },
        { node_key: "pr", node_type: "ig_private_reply", config: { text: "Here", next_node_key: "" } },
      ],
    });
    const after = applyTriggerType(before, "ig_comment");
    expect(after.entry_node_id).toBe("start");
    expect(after.nodes).toEqual(before.nodes);
  });

  it("switching to another trigger leaves the steps alone", () => {
    const before = state({ nodes: [{ node_key: "a", node_type: "send_message", config: {} }], entry_node_id: "a" });
    const after = applyTriggerType(before, "ig_story_reply");
    expect(after.nodes).toBe(before.nodes);
    expect(after.entry_node_id).toBe("a");
    expect(after.trigger_config).toEqual(defaultTriggerConfig("ig_story_reply"));
  });
});

describe("keyword, post and story lists", () => {
  it("adds keywords trimmed, de-duplicated case-insensitively, capped at 50 of 100 characters", () => {
    expect(addKeywords(["Price"], " price, info ,, LINK")).toEqual(["Price", "info", "LINK"]);
    expect(addKeywords([], "x".repeat(150))[0]).toHaveLength(100);
    const many = addKeywords([], Array.from({ length: 70 }, (_, i) => `k${i}`).join(","));
    expect(many).toHaveLength(50);
    expect(addKeywords(many, "one-more")).toHaveLength(50);
  });

  it("adds ref keys made link-safe, de-duplicated case-insensitively, at most 20", () => {
    expect(addRefKeys([], " Summer sale , bio, BIO, !!! ")).toEqual(["Summer-sale", "bio"]);
    expect(addRefKeys(["bio"], "Bio")).toEqual(["bio"]);
    const full = Array.from({ length: 20 }, (_, i) => `k${i}`);
    expect(addRefKeys(full, "one-more")).toEqual(full);
    expect(addRefKeys([], "x".repeat(80))[0]).toHaveLength(64);
  });

  it("adds only numeric ids, without duplicates, up to the cap", () => {
    expect(addIds(["1"], "1 2, abc 3", 50)).toEqual(["1", "2", "3"]);
    expect(addIds([], "1 2 3", 2)).toEqual(["1", "2"]);
  });

  it("picks and un-picks posts, at most 50", () => {
    const one = toggleMedia({ post_scope: "specific" }, "178");
    expect(one.media_ids).toEqual(["178"]);
    expect(toggleMedia(one, "178").media_ids).toEqual([]);
    expect(toggleMedia(one, "not-a-number")).toBe(one);
    const full = { media_ids: Array.from({ length: 50 }, (_, i) => String(i + 1)) };
    expect(toggleMedia(full, "999")).toBe(full);
  });

  it("changes post scope, keeping only what the scope uses", () => {
    const now = new Date("2026-11-10T10:00:00.000Z");
    const next = setPostScope({ post_scope: "specific", media_ids: ["1"], include_keywords: ["a"] }, "next", now);
    expect(next).toEqual({ post_scope: "next", next_after: "2026-11-10T10:00:00.000Z", include_keywords: ["a"] });
    expect(setPostScope({ ...next, resolved_media_id: "9" }, "any")).toEqual({ post_scope: "any", include_keywords: ["a"] });
    expect(setPostScope({ post_scope: "any" }, "specific")).toEqual({ post_scope: "specific", media_ids: [] });
  });

  it("v2.4-c: setAnyAd stores any post with any_ad, and off asks for posts instead of every post", () => {
    const on = setAnyAd({ post_scope: "next", next_after: "2026-11-10T10:00:00.000Z", resolved_media_id: "9", media_ids: ["1"], include_keywords: ["a"] }, true);
    expect(on).toEqual({ post_scope: "ad", any_ad: true, include_keywords: ["a"] });
    expect(setAnyAd(on, false)).toEqual({ post_scope: "specific", media_ids: [], include_keywords: ["a"] });
    expect(setAnyAd({ post_scope: "any" }, false)).toEqual({ post_scope: "any" });
    expect(setAnyAd({ post_scope: "specific", media_ids: ["1"] }, false)).toEqual({ post_scope: "specific", media_ids: ["1"] });
    // Wave 28: an ad-only trigger never keeps a caption code.
    expect(setAnyAd({ post_scope: "caption_code", caption_code: "bx4k2p", code_after: "2026-12-19T10:00:00.000Z" }, true))
      .toEqual({ post_scope: "ad", any_ad: true });
  });

  it("v2.4-d: a caption code is made, replaced, and dropped with the scope", () => {
    const now = new Date("2026-12-19T10:00:00Z");
    const coded = setPostScope({ post_scope: "specific", media_ids: ["1"], include_keywords: ["a"] }, "caption_code", now);
    expect(coded).toEqual({ post_scope: "caption_code", caption_code: expect.stringMatching(CAPTION_CODE_PATTERN),
      code_after: "2026-12-19T10:00:00.000Z", include_keywords: ["a"] });
    for (let i = 0; i < 200; i++) {
      const code = newCaptionCode();
      expect(code).toMatch(CAPTION_CODE_PATTERN);
      expect(code.slice(2)).not.toMatch(/[oli01]/);
    }
    const codes = new Set(Array.from({ length: 20 }, () => setPostScope(coded, "caption_code", now).caption_code));
    expect(codes.size).toBeGreaterThan(1);
    for (const scope of ["any", "specific", "next"] as const) {
      const other = setPostScope(coded, scope, now);
      expect(other).not.toHaveProperty("caption_code");
      expect(other).not.toHaveProperty("code_after");
    }
  });

  it("drops posts chosen on one account when the trigger moves to another", () => {
    const pinned = { post_scope: "specific", media_ids: ["1"], instagram_account_id: "a" };
    expect(setTriggerAccount(pinned, "b")).toEqual({ post_scope: "specific", media_ids: [], instagram_account_id: "b" });
    // Same account, or widening to every account, keeps them (they are still that account's posts).
    expect(setTriggerAccount(pinned, "a")).toEqual(pinned);
    expect(setTriggerAccount(pinned, null)).toEqual({ post_scope: "specific", media_ids: ["1"] });
    // Narrowing from every account keeps what was there; a story trigger has no posts to drop.
    expect(setTriggerAccount({ story_ids: ["5"] }, "a")).toEqual({ story_ids: ["5"], instagram_account_id: "a" });
  });

  it("gives a caption-code trigger a new code when its account changes (v2.4-d)", () => {
    const now = new Date("2026-12-19T10:00:00.000Z");
    const coded = { post_scope: "caption_code", caption_code: "bx4k2p", code_after: "2026-12-18T00:00:00.000Z", instagram_account_id: "a" };
    expect(setTriggerAccount(coded, "a", now)).toEqual(coded);
    for (const target of ["b", null]) {
      const moved = setTriggerAccount(coded, target, now);
      expect(moved.caption_code).toMatch(CAPTION_CODE_PATTERN);
      expect(moved.caption_code).not.toBe("bx4k2p");
      expect(moved.code_after).toBe(now.toISOString());
      expect(moved.instagram_account_id).toBe(target ?? undefined);
    }
  });

  it("keeps at most 3 public replies within the comment length", () => {
    // v3.3-a: a saved list is never cut; how many may be added is maxReplyVariants.
    expect(setPublicReplies(["a", "b", "c", "d", "e"])).toEqual(["a", "b", "c", "d", "e"]);
    expect([...setPublicReplies(["x".repeat(2500)])[0]].length).toBe(2200);
  });
});

describe("comment keyword settings (v3.3-a)", () => {
  it("keeps every stored mode, and reads anything else as contains", () => {
    for (const mode of ["exact", "contains", "word", "starts_with"]) expect(commentMode(mode)).toBe(mode);
    expect(commentMode("regex")).toBe("contains");
    expect(commentMode(undefined)).toBe("contains");
  });
  it("offers the new modes with the switch on; off or not known, only a saved one stays", () => {
    expect(commentModes(true, "contains")).toEqual(["exact", "contains", "word", "starts_with"]);
    for (const off of [false, null]) {
      expect(commentModes(off, "contains")).toEqual(["exact", "contains"]);
      expect(commentModes(off, "word")).toEqual(["exact", "contains", "word"]);
    }
  });
  it("leaves out the settings that are not used and keeps the rest", () => {
    const config = { include_keywords: ["price"], include_mode: "word" };
    expect(setOptional(config, "include_typos", true)).toEqual({ ...config, include_typos: true });
    expect(setOptional({ ...config, include_typos: true }, "include_typos", null)).toEqual(config);
    expect(setOptional(config, "include_keywords_2", ["blue"])).toEqual({ ...config, include_keywords_2: ["blue"] });
    expect(setOptional({ ...config, include_keywords_2: ["blue"] }, "include_keywords_2", [])).toEqual(config);
  });
});

describe("offered trigger types", () => {
  const all = ["new_message", "ig_share_to_story", "ig_shared_post"] as const;
  const none = () => false;
  it("hides the shared post trigger while its switch is off", () => {
    expect(offeredTriggerTypes(all, { shareToStoryOn: true, sharedPostOn: false }, none)).toEqual(["new_message", "ig_share_to_story"]);
  });
  it("offers the shared post trigger while its switch is on", () => {
    expect(offeredTriggerTypes(all, { shareToStoryOn: true, sharedPostOn: true }, none)).toEqual([...all]);
  });
  it("keeps a trigger the flow already uses while its switch is off", () => {
    expect(offeredTriggerTypes(all, { shareToStoryOn: false, sharedPostOn: false }, (t) => t === "ig_shared_post"))
      .toEqual(["new_message", "ig_shared_post"]);
    expect(offeredTriggerTypes(all, { shareToStoryOn: false, sharedPostOn: false }, (t) => t === "ig_share_to_story"))
      .toEqual(["new_message", "ig_share_to_story"]);
  });
  it("leaves Share-to-Story on its own switch", () => {
    expect(offeredTriggerTypes(all, { shareToStoryOn: false, sharedPostOn: true }, none)).toEqual(["new_message", "ig_shared_post"]);
  });
});
