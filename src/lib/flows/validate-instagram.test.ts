// Stage 2C publish checks for the Instagram triggers and steps
// (instagram-validation.ts through validateFlowForActivation).
import { describe, expect, it } from "vitest";
import { triggersForChannel } from "./copy-to-channel";
import { validateFlowForActivation } from "./validate";
import type { CommentPublishContext } from "./instagram-validation";
import type { FlowChannelScope, FlowTriggerType } from "./types";

type N = { node_key: string; node_type: string; config: Record<string, unknown> };
const start = (next: string): N => ({ node_key: "start", node_type: "start", config: { next_node_key: next } });
const end: N = { node_key: "done", node_type: "end", config: {} };
const commentFlow = {
  name: "Comments", trigger_type: "ig_comment" as FlowTriggerType, trigger_config: { post_scope: "any" } as Record<string, unknown>,
  entry_node_id: "start", channel_scope: "instagram" as FlowChannelScope,
};
const privateReply = (over: Record<string, unknown> = {}): N =>
  ({ node_key: "pr", node_type: "ig_private_reply", config: { text: "Here is the link", opt_in_label: "Send it", next_node_key: "link", ...over } });
const link: N = { node_key: "link", node_type: "send_message", config: { text: "https://shop.example/x", next_node_key: "done" } };
const errors = (nodes: N[], f: Partial<typeof commentFlow> = {}) =>
  validateFlowForActivation({ ...commentFlow, ...f }, nodes).filter((i) => i.severity === "error");

describe("comment flows: the private reply comes first", () => {
  it("accepts tags and a public reply before the private reply, and DMs after its opening button", () => {
    const nodes: N[] = [
      start("reply"),
      { node_key: "reply", node_type: "ig_comment_reply", config: { replies: ["Check your DMs!", "Sent!"], next_node_key: "pr" } },
      privateReply(), link, end,
    ];
    expect(errors(nodes)).toEqual([]);
  });

  it("refuses a flow whose first message is not a private reply", () => {
    const issues = errors([start("link"), link, end]);
    expect(issues).toContainEqual(expect.objectContaining({ node_key: "link", field: "node_type" }));
  });

  it("refuses a question, a typing delay or a second private reply", () => {
    const ask: N = { node_key: "ask", node_type: "collect_input", config: { prompt_text: "Email?", var_key: "email", next_node_key: "pr" } };
    expect(errors([start("ask"), ask, privateReply(), link, end])).toContainEqual(expect.objectContaining({ node_key: "ask" }));
    expect(errors([start("pr"), privateReply({ delay_seconds: 3 }), link, end]))
      .toContainEqual(expect.objectContaining({ node_key: "pr", field: "delay_seconds" }));
    const second: N = { node_key: "pr2", node_type: "ig_private_reply", config: { text: "Again", next_node_key: "done" } };
    expect(errors([start("pr"), privateReply({ next_node_key: "pr2" }), second, end]))
      .toContainEqual(expect.objectContaining({ node_key: "pr2", field: "node_type" }));
  });

  it("refuses a DM after a private reply without an opening button", () => {
    const issues = errors([start("pr"), privateReply({ opt_in_label: "" }), link, end]);
    expect(issues).toContainEqual(expect.objectContaining({ node_key: "pr", field: "opt_in_label" }));
    // Tags and the end are fine without one.
    const tag: N = { node_key: "tag", node_type: "set_tag", config: { mode: "add", tag_id: "11111111-1111-4111-8111-111111111111", next_node_key: "done" } };
    expect(errors([start("pr"), privateReply({ opt_in_label: "", next_node_key: "tag" }), tag, end])).toEqual([]);
  });

  it("an opener card needs a title, a picture uploaded here and the opening button; skipping is a yes or no (backlog 254)", () => {
    const fields = (over: Record<string, unknown>) => errors([start("pr"), privateReply(over), link, end]).map((i) => i.field);
    expect(fields({ opener: "card", card: { title: "Sale", subtitle: "Today", image_url: "/api/media/object?bucket=flow-media&key=account-1%2F1-a.png" }, skip_when_open: true })).toEqual([]);
    expect(fields({ opener: "card", card: { title: "", subtitle: "x".repeat(81), image_url: "https://x.test/a.png" } })).toEqual(["card.title", "card.subtitle", "card.image_url"]);
    expect(fields({ opener: "card" })).toContain("card.title");
    expect(errors([start("pr"), privateReply({ opener: "card", card: { title: "Sale" }, opt_in_label: "", next_node_key: "end" }), end]).map((i) => i.field)).toContain("opt_in_label");
    expect(fields({ opener: "video" })).toEqual(["opener"]);
    expect(fields({ skip_when_open: "yes" })).toEqual(["skip_when_open"]);
  });

  it("checks the private reply's sizes; no next step ends the run after the tap", () => {
    const issues = errors([start("pr"), privateReply({ text: "x".repeat(1001), opt_in_label: "This label is far too long", next_node_key: "" }), end]);
    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ node_key: "pr", field: "text" }),
      expect.objectContaining({ node_key: "pr", field: "opt_in_label" }),
    ]));
    expect(issues).not.toContainEqual(expect.objectContaining({ node_key: "pr", field: "next_node_key" }));
  });

  it("keeps the comment steps out of every other flow", () => {
    const nodes: N[] = [start("pr"), privateReply({ opt_in_label: "", next_node_key: "done" }), end];
    expect(errors(nodes, { trigger_type: "keyword", trigger_config: { keywords: ["hi"] } }))
      .toContainEqual(expect.objectContaining({ node_key: "pr", field: "node_type" }));
    const reply: N = { node_key: "r", node_type: "ig_comment_reply", config: { replies: ["Hi"], next_node_key: "done" } };
    expect(errors([start("r"), reply, end], { trigger_type: "keyword", trigger_config: { keywords: ["hi"] } }))
      .toContainEqual(expect.objectContaining({ node_key: "r", field: "node_type" }));
  });
});

describe("Instagram triggers", () => {
  const nodes: N[] = [start("pr"), privateReply({ opt_in_label: "", next_node_key: "done" }), end];
  it("ig_comment: post scope, posts, next-post time, keywords and public replies", () => {
    const fields = (config: Record<string, unknown>) => errors(nodes, { trigger_config: config }).map((i) => i.field);
    expect(fields({ post_scope: "some" })).toContain("trigger_config.post_scope");
    expect(fields({ post_scope: "specific" })).toContain("trigger_config.media_ids");
    expect(fields({ post_scope: "specific", media_ids: ["abc"] })).toContain("trigger_config.media_ids");
    expect(fields({ post_scope: "next" })).toContain("trigger_config.next_after");
    expect(fields({ post_scope: "any", include_keywords: Array.from({ length: 51 }, (_, i) => `k${i}`) })).toContain("trigger_config.include_keywords");
    expect(fields({ post_scope: "any", exclude_keywords: ["x".repeat(101)] })).toContain("trigger_config.exclude_keywords");
    expect(fields({ post_scope: "any", public_replies: ["a", "b", "c", "d"] })).toContain("trigger_config.public_replies");
    expect(fields({ post_scope: "any", public_replies: [""] })).toContain("trigger_config.public_replies");
    expect(fields({ post_scope: "next", next_after: "2026-11-10T00:00:00Z", include_keywords: ["price"], public_replies: ["DM sent!"] })).toEqual([]);
    // v2.4-d: a caption code needs a valid code and the time it was chosen.
    expect(fields({ post_scope: "caption_code", caption_code: "bx4k2p", code_after: "2026-12-19T00:00:00Z" })).toEqual([]);
    expect(fields({ post_scope: "caption_code", code_after: "2026-12-19T00:00:00Z" })).toContain("trigger_config.caption_code");
    expect(fields({ post_scope: "caption_code", caption_code: "BX4K2P", code_after: "2026-12-19T00:00:00Z" })).toContain("trigger_config.caption_code");
    expect(fields({ post_scope: "caption_code", caption_code: "bx4k2p.*", code_after: "2026-12-19T00:00:00Z" })).toContain("trigger_config.caption_code");
    expect(fields({ post_scope: "caption_code", caption_code: "bx4k2p", code_after: "soon" })).toEqual(["trigger_config.code_after"]);
    // Only toISOString's shape (the scheduler compares it as text), and no more than a day ahead.
    expect(fields({ post_scope: "caption_code", caption_code: "bx4k2p", code_after: "Dec 19 2026" })).toEqual(["trigger_config.code_after"]);
    const later = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
    expect(fields({ post_scope: "caption_code", caption_code: "bx4k2p", code_after: later })).toEqual(["trigger_config.code_after"]);
    const soon = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    expect(fields({ post_scope: "caption_code", caption_code: "bx4k2p", code_after: soon })).toEqual([]);
  });

  describe("comment matching and wordings v2 (v3.3-a)", () => {
    const IG = "11111111-1111-4111-8111-111111111111", OTHER = "22222222-2222-4222-8222-222222222222";
    const on = { matchV2: true, replyV2: true };
    const check = (config: Record<string, unknown>, comments: CommentPublishContext | undefined, steps: N[] = nodes, extra: unknown[] = []) =>
      validateFlowForActivation({ ...commentFlow, trigger_config: { post_scope: "any", ...config }, extra_triggers: extra }, steps, { comments })
        .filter((i) => i.severity === "error").map((i) => i.field);

    it("keyword options need the switch, a known mode and the same list limits", () => {
      const options = [{ include_mode: "word" }, { exclude_mode: "starts_with" }, { include_typos: true }, { include_keywords_2: ["blue"] }];
      for (const config of options) {
        for (const off of [undefined, {}, { matchV2: false, replyV2: true }]) expect(check(config, off)).toEqual(["trigger_config.include_mode"]);
        expect(check(config, on)).toEqual([]);
      }
      expect(check({ include_mode: "regex" }, on)).toEqual(["trigger_config.include_mode"]);
      expect(check({ include_typos: "yes" }, on)).toEqual(["trigger_config.include_typos"]);
      expect(check({ include_keywords_2: Array.from({ length: 51 }, () => "k") }, on)).toEqual(["trigger_config.include_keywords_2"]);
      expect(check({ include_keywords_2: ["x".repeat(101)] }, on)).toEqual(["trigger_config.include_keywords_2"]);
      // A comment that is exactly one word can never hold a second one.
      expect(check({ include_keywords: ["a"], include_mode: "exact", include_keywords_2: ["b"] }, on)).toEqual(["trigger_config.include_keywords_2"]);
      // Story replies keep their two modes.
      expect(validateFlowForActivation({ ...commentFlow, trigger_type: "ig_story_reply", trigger_config: { match_mode: "word" } }, [start("done"), end], { comments: on })
        .map((i) => i.field)).toContain("trigger_config.match_mode");
    });

    it("5 wordings and the username need the switch", () => {
      const five = ["a", "b", "c", "d", "e"];
      expect(check({ public_replies: five }, on)).toEqual([]);
      expect(check({ public_replies: [...five, "f"] }, on)).toEqual(["trigger_config.public_replies"]);
      expect(check({ public_replies: five.slice(0, 4) }, { matchV2: true })).toEqual(["trigger_config.public_replies"]);
      expect(check({ public_replies: ["Thanks @{{username}}"] }, on)).toEqual([]);
      expect(check({ public_replies: ["Thanks @{{username}}"] }, {})).toEqual(["trigger_config.public_replies"]);
      expect(check({ public_replies: ["@{{username}}"] }, on)).toEqual(["trigger_config.public_replies"]);
      const step = (replies: string[]): N[] => [start("r"), { node_key: "r", node_type: "ig_comment_reply", config: { replies, next_node_key: "pr" } }, ...nodes.slice(1)];
      expect(check({}, on, step(five))).toEqual([]);
      expect(check({}, undefined, step(five))).toEqual(["replies"]);
      expect(check({}, {}, step(["Hi {{username}}"]))).toEqual(["replies"]);
    });

    it("asks for the account's fewest wordings, in the trigger and the step; no public reply at all is fine", () => {
      const comments = { ...on, minWordings: { [IG]: 3 } };
      const step = (replies: string[]): N[] => [start("r"), { node_key: "r", node_type: "ig_comment_reply", config: { replies, next_node_key: "pr" } }, ...nodes.slice(1)];
      expect(check({ instagram_account_id: IG, public_replies: ["a", "b"] }, comments)).toEqual(["trigger_config.public_replies"]);
      expect(check({ instagram_account_id: IG, public_replies: ["a", "b", " a "] }, comments)).toEqual(["trigger_config.public_replies"]);
      expect(check({ instagram_account_id: IG, public_replies: ["a", "b", "c"] }, comments)).toEqual([]);
      expect(check({ instagram_account_id: IG }, comments)).toEqual([]);
      expect(check({ instagram_account_id: IG, public_replies: [] }, comments)).toEqual([]);
      expect(check({ instagram_account_id: OTHER, public_replies: ["a"] }, comments)).toEqual([]);
      // Every account: the strictest one counts. Another trigger's account counts for the step.
      expect(check({ public_replies: ["a"] }, comments)).toEqual(["trigger_config.public_replies"]);
      expect(check({ instagram_account_id: OTHER }, comments, step(["a"]))).toEqual([]);
      expect(check({ instagram_account_id: OTHER }, comments, step(["a"]),
        [{ trigger_type: "ig_comment", config: { post_scope: "any", instagram_account_id: IG } }])).toEqual(["replies"]);
      expect(check({ instagram_account_id: IG }, comments, step(["a", "b", "c"]))).toEqual([]);
      // Switch off: no minimum.
      expect(check({ instagram_account_id: IG, public_replies: ["a"] }, { ...comments, replyV2: false })).toEqual([]);
    });
  });

  it("ig_comment any_ad (v2.4-c): a boolean, and only with post_scope any", () => {
    const fields = (config: Record<string, unknown>) => errors(nodes, { trigger_config: config }).map((i) => i.field);
    expect(fields({ post_scope: "any", any_ad: "yes" })).toContain("trigger_config.any_ad");
    expect(fields({ post_scope: "specific", media_ids: ["1"], any_ad: true })).toContain("trigger_config.any_ad");
    expect(fields({ post_scope: "next", next_after: "2026-11-10T00:00:00Z", any_ad: true })).toContain("trigger_config.any_ad");
    expect(fields({ post_scope: "ad", any_ad: true })).toEqual([]);
    expect(fields({ post_scope: "specific", media_ids: ["1"], any_ad: false })).toEqual([]);
  });

  it("wave 28 review: an ad-only trigger is stored as post_scope 'ad' and refused while IG_AD_COMMENTS_ENABLED is off", () => {
    const fields = (config: Record<string, unknown>, adComments?: boolean) =>
      validateFlowForActivation({ ...commentFlow, trigger_config: config }, nodes, { adComments })
        .filter((i) => i.severity === "error").map((i) => i.field);
    // 'any' with any_ad would read as "every post" in code from before v2.4-c.
    expect(fields({ post_scope: "any", any_ad: true })).toContain("trigger_config.any_ad");
    expect(fields({ post_scope: "ad" })).toContain("trigger_config.any_ad");
    expect(fields({ post_scope: "ad", any_ad: false })).toContain("trigger_config.any_ad");
    expect(fields({ post_scope: "ad", any_ad: true }, false)).toEqual(["trigger_config.any_ad"]);
    expect(fields({ post_scope: "ad", any_ad: true }, true)).toEqual([]);
    expect(fields({ post_scope: "any" }, false)).toEqual([]);
    // An extra trigger gets the same check.
    const extra = validateFlowForActivation({ ...commentFlow, extra_triggers: [{ trigger_type: "ig_comment", config: { post_scope: "ad", any_ad: true } }] },
      nodes, { adComments: false }).filter((i) => i.severity === "error").map((i) => i.field);
    expect(extra).toContain("extra_triggers.0.config.any_ad");
  });

  const dm: N[] = [start("hi"), { node_key: "hi", node_type: "send_message", config: { text: "Hi", next_node_key: "done" } }, end];
  it("ig_story_reply, ig_story_mention and default_reply", () => {
    const fields = (trigger_type: FlowTriggerType, config: Record<string, unknown>) =>
      errors(dm, { trigger_type, trigger_config: config }).map((i) => i.field);
    expect(fields("ig_story_reply", {})).toEqual([]);
    expect(fields("ig_story_reply", { story_ids: ["x"] })).toContain("trigger_config.story_ids");
    expect(fields("ig_story_mention", {})).toContain("trigger_config.frequency");
    expect(fields("ig_story_mention", { frequency: "once_per_24h" })).toEqual([]);
    expect(fields("default_reply", { frequency: "hourly" })).toContain("trigger_config.frequency");
    expect(fields("default_reply", {})).toEqual([]);
    // A story trigger cannot be published on WhatsApp.
    expect(errors(dm, { trigger_type: "ig_story_reply", trigger_config: {}, channel_scope: "whatsapp" }))
      .toContainEqual(expect.objectContaining({ field: "trigger_type" }));
  });

  it("ig_share_to_story (Stage 4): a frequency and a valid account, Instagram only", () => {
    const fields = (config: Record<string, unknown>, channel_scope: FlowChannelScope = "instagram") =>
      errors(dm, { trigger_type: "ig_share_to_story", trigger_config: config, channel_scope }).map((i) => i.field);
    expect(fields({ frequency: "every_time" })).toEqual([]);
    expect(fields({ frequency: "once_per_24h", instagram_account_id: "3f1c2a4e-9b7d-4c1a-8e2f-0a1b2c3d4e5f" })).toEqual([]);
    expect(fields({})).toContain("trigger_config.frequency");
    expect(fields({ frequency: "hourly" })).toContain("trigger_config.frequency");
    expect(fields({ frequency: "every_time", instagram_account_id: "not-a-uuid" })).toContain("trigger_config.instagram_account_id");
    // Neither WhatsApp nor a legacy both-channels flow can carry it.
    expect(fields({ frequency: "every_time" }, "whatsapp")).toContain("trigger_type");
    expect(fields({ frequency: "every_time" }, "any")).toContain("trigger_type");
  });

  it("ig_shared_post (v2.4-b): a frequency, a valid account and a whole reply delay of 0-600 seconds", () => {
    const fields = (config: Record<string, unknown>, channel_scope: FlowChannelScope = "instagram") =>
      errors(dm, { trigger_type: "ig_shared_post", trigger_config: config, channel_scope }).map((i) => i.field);
    expect(fields({ frequency: "every_time" })).toEqual([]);
    expect(fields({ frequency: "once_per_24h", instagram_account_id: "3f1c2a4e-9b7d-4c1a-8e2f-0a1b2c3d4e5f", reply_delay_seconds: 600 })).toEqual([]);
    expect(fields({ frequency: "every_time", reply_delay_seconds: 0 })).toEqual([]);
    expect(fields({ frequency: "sometimes" })).toContain("trigger_config.frequency");
    expect(fields({ frequency: "every_time", instagram_account_id: "x" })).toContain("trigger_config.instagram_account_id");
    for (const delay of [601, -1, 1.5, "60"]) expect(fields({ frequency: "every_time", reply_delay_seconds: delay })).toContain("trigger_config.reply_delay_seconds");
    expect(fields({ frequency: "every_time" }, "whatsapp")).toContain("trigger_type");
    // left-c: chosen posts are optional, 1 to 50 digit ids.
    const posts = (media_ids: unknown) => fields({ frequency: "every_time", media_ids });
    expect(posts(["179", "180"])).toEqual([]);
    for (const bad of [[], "179", ["17a"], [179], Array.from({ length: 200 }, (_, i) => String(i + 1))]) expect(posts(bad)).toContain("trigger_config.media_ids");
  });
});

describe("cards, galleries, link buttons and profile conditions", () => {
  const flow = { trigger_type: "keyword" as FlowTriggerType, trigger_config: { keywords: ["hi"] } };
  it("accepts a gallery whose postback buttons route, and refuses a routed card that also links Next", () => {
    const gallery: N = { node_key: "g", node_type: "send_gallery", config: { cards: [
      { title: "Shoes", subtitle: "New", image_url: "https://cdn.example/a.png",
        buttons: [{ type: "web_url", title: "Shop", url: "https://shop.example" }, { type: "postback", title: "More", reply_id: "more", next_node_key: "done" }] },
    ] } };
    expect(errors([start("g"), gallery, end], flow)).toEqual([]);
    const routedWithNext = { ...gallery, config: { ...gallery.config, next_node_key: "done" } };
    expect(errors([start("g"), routedWithNext, end], flow)).toContainEqual(expect.objectContaining({ node_key: "g", field: "next_node_key" }));
  });

  it("refuses cards over Meta's limits", () => {
    const tooMany: N = { node_key: "g", node_type: "send_gallery", config: { cards: Array.from({ length: 11 }, () => ({ title: "x" })), next_node_key: "done" } };
    expect(errors([start("g"), tooMany, end], flow)).toContainEqual(expect.objectContaining({ field: "cards" }));
    const bad: N = { node_key: "c", node_type: "send_card", config: { card: { title: "x".repeat(81), image_url: "http://insecure.example/a.png",
      buttons: [{ type: "web_url", title: "Go", url: "https://a" }, { type: "web_url", title: "Go", url: "https://a" },
        { type: "web_url", title: "Go", url: "https://a" }, { type: "web_url", title: "Go", url: "https://a" }] }, next_node_key: "done" } };
    expect(errors([start("c"), bad, end], flow).map((i) => i.field)).toEqual(expect.arrayContaining(["card.title", "card.image_url", "card.buttons"]));
  });

  it("allows link buttons on Instagram only, within 3 buttons in total", () => {
    const buttons: N = { node_key: "b", node_type: "send_buttons", config: { text: "Pick",
      buttons: [{ reply_id: "y", title: "Yes", next_node_key: "done" }], link_buttons: [{ title: "Site", url: "https://shop.example" }] } };
    expect(errors([start("b"), buttons, end], { ...flow, channel_scope: "whatsapp" })).toContainEqual(expect.objectContaining({ field: "link_buttons" }));
    expect(errors([start("b"), buttons, end], { ...flow, channel_scope: "any" })).toContainEqual(expect.objectContaining({ field: "link_buttons" }));
    expect(errors([start("b"), buttons, end], { ...flow, channel_scope: "instagram" })).toEqual([]);
    const crowded = { ...buttons, config: { ...buttons.config, link_buttons: [1, 2, 3].map(() => ({ title: "Site", url: "https://shop.example" })) } };
    expect(errors([start("b"), crowded, end], { ...flow, channel_scope: "instagram" })).toContainEqual(expect.objectContaining({ field: "link_buttons" }));
  });

  it("allows the follow gate condition in Instagram flows only", () => {
    const gate: N = { node_key: "c", node_type: "condition", config: {
      rules: [{ subject: "ig_profile", subject_key: "follows_business", operator: "equals", value: "true" }], true_next: "done", false_next: "done" } };
    expect(errors([start("c"), gate, end], { ...flow, channel_scope: "instagram" })).toEqual([]);
    expect(errors([start("c"), gate, end], { ...flow, channel_scope: "whatsapp" })).toContainEqual(expect.objectContaining({ field: "rules.0.subject" }));
    const unknownFact = { ...gate, config: { ...gate.config, rules: [{ subject: "ig_profile", subject_key: "age", operator: "present" }] } };
    expect(errors([start("c"), unknownFact, end], { ...flow, channel_scope: "instagram" }))
      .toContainEqual(expect.objectContaining({ field: "rules.0.subject_key" }));
  });
});

describe("default reply and follow gate options (v3.3-b)", () => {
  type Context = Parameters<typeof validateFlowForActivation>[2];
  const found = (flow: Record<string, unknown>, nodes: N[], context?: Context) =>
    validateFlowForActivation({ name: "x", trigger_type: "keyword", trigger_config: { keywords: ["hi"] }, entry_node_id: "start", channel_scope: "instagram", ...flow } as Parameters<typeof validateFlowForActivation>[0], nodes, context)
      .filter((i) => /every_days|skip_story|follow_/.test(i.field ?? "")).map((i) => `${i.severity} ${i.field}`);
  const reply = (config: Record<string, unknown>, channel_scope: FlowChannelScope = "instagram", context?: Context) =>
    found({ trigger_type: "default_reply", trigger_config: { frequency: "once_per_24h", ...config }, channel_scope }, [start("done"), end], context);

  it("takes 1 to 90 whole days beside once per 24 hours, on every channel that has a default reply", () => {
    for (const scope of ["instagram", "whatsapp", "messenger"] as const) for (const days of [1, 90]) expect(reply({ every_days: days }, scope)).toEqual([]);
    for (const days of [0, 91, 1.5, "7", null]) expect(reply({ every_days: days })).toEqual(["error trigger_config.every_days"]);
    // Older code reads "every time" and would answer every message.
    expect(reply({ every_days: 7, frequency: "every_time" })).toEqual(["error trigger_config.every_days"]);
    expect(reply({ every_days: 7, frequency: undefined })).toEqual(["error trigger_config.every_days"]);
  });

  it("leaves story replies out on Instagram only", () => {
    for (const scope of ["instagram", "any"] as const) expect(reply({ skip_story_replies: true }, scope)).toEqual([]);
    for (const scope of ["whatsapp", "messenger"] as const) expect(reply({ skip_story_replies: true }, scope)).toEqual(["error trigger_config.skip_story_replies"]);
    expect(reply({ skip_story_replies: false }, "messenger")).toEqual([]);
    expect(reply({ skip_story_replies: "yes" })).toEqual(["error trigger_config.skip_story_replies"]);
  });

  it("a copy for WhatsApp keeps the days and drops the story option", () => {
    const copy = triggersForChannel({ trigger_type: "default_reply", trigger_config: { frequency: "once_per_24h", every_days: 7, skip_story_replies: true, instagram_account_id: "a" }, extra_triggers: [] }, "whatsapp");
    expect(copy.trigger_config).toEqual({ frequency: "once_per_24h", every_days: 7 });
    expect(reply(copy.trigger_config, "whatsapp")).toEqual([]);
  });

  const follows = { subject: "ig_profile", subject_key: "follows_business", operator: "equals", value: "true" };
  const gate = (config: Record<string, unknown>, channel_scope: FlowChannelScope = "instagram", context?: Context) =>
    found({ channel_scope }, [start("c"), { node_key: "c", node_type: "condition", config: { true_next: "done", false_next: "done", ...config } }, end], context);
  const options = { follow_remember: true, follow_max_tries: 2 };

  it("remembers and counts tries only on a step whose one rule is 'follows you'", () => {
    expect(gate({ ...follows, ...options })).toEqual([]);
    expect(gate({ rules: [follows], ...options })).toEqual([]);
    const both = ["error follow_remember", "error follow_max_tries"];
    for (const other of [{ rules: [follows, follows] }, { ...follows, value: "false" }, { ...follows, subject_key: "is_verified" }, { ...follows, operator: "not_equals" },
      { subject: "var", subject_key: "x", operator: "present" }]) expect(gate({ ...other, ...options })).toEqual(both);
    for (const tries of [0, 6, 1.5, "2", null]) expect(gate({ ...follows, follow_max_tries: tries })).toEqual(["error follow_max_tries"]);
    expect(gate({ ...follows, follow_remember: "yes" })).toEqual(["error follow_remember"]);
    expect(gate({ subject: "var", subject_key: "x", operator: "present", follow_remember: false })).toEqual([]);
  });

  it("refuses the gate itself on Messenger and WhatsApp", () => {
    for (const channel_scope of ["messenger", "whatsapp"] as const) expect(errors([start("c"), { node_key: "c", node_type: "condition", config: { ...follows, ...options, true_next: "done", false_next: "done" } }, end],
      { trigger_type: "keyword" as FlowTriggerType, trigger_config: { keywords: ["hi"] }, channel_scope })).toContainEqual(expect.objectContaining({ node_key: "c", field: "subject" }));
  });

  it("warns, and never blocks, while a switch is off", () => {
    const off: Context = { comments: { defaultReplyV2: false, followGateV2: false } }, on: Context = { comments: { defaultReplyV2: true, followGateV2: true } };
    expect(reply({ every_days: 7, skip_story_replies: true }, "instagram", off)).toEqual(["warning trigger_config.every_days", "warning trigger_config.skip_story_replies"]);
    expect(gate({ ...follows, ...options }, "instagram", off)).toEqual(["warning follow_remember", "warning follow_max_tries"]);
    expect([reply({ every_days: 7, skip_story_replies: true }, "instagram", on), gate({ ...follows, ...options }, "instagram", on), reply({}, "instagram", off), gate(follows, "instagram", off)]).toEqual([[], [], [], []]);
  });

  it("takes the time and link checks of a question", () => {
    for (const [validation, count] of [["time", 0], ["url", 0], ["colour", 1]] as const) expect(errors([start("q"),
      { node_key: "q", node_type: "collect_input", config: { prompt_text: "?", var_key: "v", validation, next_node_key: "done" } }, end],
    { trigger_type: "keyword" as FlowTriggerType, trigger_config: { keywords: ["hi"] } }).filter((i) => i.field === "validation")).toHaveLength(count);
  });
});

describe("Live comment flows (ig_live_comment, Stage 3)", () => {
  const live = { name: "Live", trigger_type: "ig_live_comment" as FlowTriggerType, trigger_config: { keywords: ["link"] } as Record<string, unknown>,
    entry_node_id: "start", channel_scope: "instagram" as FlowChannelScope };

  it("takes the same private-reply shape as a post comment flow", () => {
    expect(errors([start("pr"), privateReply(), link, end], live)).toEqual([]);
    expect(errors([start("link"), link, end], live)).toContainEqual(expect.objectContaining({ node_key: "link", field: "node_type" }));
    expect(errors([start("pr"), privateReply({ opt_in_label: "" }), link, end], live))
      .toContainEqual(expect.objectContaining({ node_key: "pr", field: "opt_in_label" }));
  });

  it("refuses the public comment reply step: a Live comment gets none", () => {
    const reply: N = { node_key: "reply", node_type: "ig_comment_reply", config: { replies: ["Check your DMs!"], next_node_key: "pr" } };
    expect(errors([start("reply"), reply, privateReply(), link, end], live))
      .toContainEqual(expect.objectContaining({ node_key: "reply", field: "node_type" }));
  });

  it("checks the keywords, the match mode and the account, and refuses WhatsApp", () => {
    const tooMany = { keywords: Array.from({ length: 51 }, (_, i) => `w${i}`) };
    expect(errors([start("pr"), privateReply(), link, end], { ...live, trigger_config: tooMany }))
      .toContainEqual(expect.objectContaining({ field: "trigger_config.keywords" }));
    expect(errors([start("pr"), privateReply(), link, end], { ...live, trigger_config: { match_mode: "regex" } }))
      .toContainEqual(expect.objectContaining({ field: "trigger_config.match_mode" }));
    expect(errors([start("pr"), privateReply(), link, end], { ...live, trigger_config: { instagram_account_id: "nope" } }))
      .toContainEqual(expect.objectContaining({ field: "trigger_config.instagram_account_id" }));
    expect(errors([start("pr"), privateReply(), link, end], { ...live, trigger_config: {} })).toEqual([]);
    expect(errors([start("pr"), privateReply(), link, end], { ...live, channel_scope: "whatsapp" }).length).toBeGreaterThan(0);
  });
});

describe("ref link flows (ig_ref, Stage 3)", () => {
  const ref = { name: "Ref", trigger_type: "ig_ref" as FlowTriggerType, trigger_config: { refs: ["summer-sale"] } as Record<string, unknown>,
    entry_node_id: "start", channel_scope: "instagram" as FlowChannelScope };
  const hello: N = { node_key: "hello", node_type: "send_message", config: { text: "Welcome!", next_node_key: "done" } };

  it("accepts a flow with valid keys and ordinary steps", () => {
    expect(errors([start("hello"), hello, end], ref)).toEqual([]);
  });

  it("needs at least one key, at most 20, each URL-safe and unique without case", () => {
    const refsError = (refs: unknown) => errors([start("hello"), hello, end], { ...ref, trigger_config: { refs } })
      .filter((i) => i.field === "trigger_config.refs");
    expect(refsError([])).toHaveLength(1);
    expect(refsError(undefined)).toHaveLength(1);
    expect(refsError(Array.from({ length: 21 }, (_, i) => `k${i}`))).toHaveLength(1);
    expect(refsError(["has space"])).toHaveLength(1);
    expect(refsError(["x".repeat(65)])).toHaveLength(1);
    expect(refsError(["Sale", "sale"])).toHaveLength(1);
    expect(refsError(["a", "b_2", "C-3"])).toHaveLength(0);
  });

  it("refuses the comment steps and a bad account, and WhatsApp", () => {
    expect(errors([start("pr"), privateReply({ opt_in_label: "", next_node_key: "done" }), end], ref))
      .toContainEqual(expect.objectContaining({ node_key: "pr", field: "node_type" }));
    expect(errors([start("hello"), hello, end], { ...ref, trigger_config: { refs: ["a"], instagram_account_id: "x" } }))
      .toContainEqual(expect.objectContaining({ field: "trigger_config.instagram_account_id" }));
    expect(errors([start("hello"), hello, end], { ...ref, channel_scope: "whatsapp" }).length).toBeGreaterThan(0);
  });
});

describe("ad_click on Instagram (Stage 3)", () => {
  it("publishes on Instagram, still checks the ad ids, and stays valid on WhatsApp", () => {
    const hello: N = { node_key: "hello", node_type: "send_message", config: { text: "Thanks for clicking", next_node_key: "done" } };
    const ad = { name: "Ad", trigger_type: "ad_click" as FlowTriggerType, trigger_config: { ad_ids: ["123"] } as Record<string, unknown>,
      entry_node_id: "start", channel_scope: "instagram" as FlowChannelScope };
    expect(errors([start("hello"), hello, end], ad)).toEqual([]);
    expect(errors([start("hello"), hello, end], { ...ad, trigger_config: { ad_ids: ["not-digits"] } }).length).toBeGreaterThan(0);
    expect(errors([start("hello"), hello, end], { ...ad, channel_scope: "whatsapp" })).toEqual([]);
  });
});

describe("v2.4-i: extra wordings of the private reply", () => {
  it("refuses an empty wording and accepts valid ones", () => {
    const nodes = (alt_texts: unknown) => [start("pr"), privateReply({ alt_texts }), link, end];
    expect(errors(nodes(["Here you go", "Check your DMs"]))).toEqual([]);
    expect(errors(nodes(["Here you go", "  "]))).toContainEqual(expect.objectContaining({ node_key: "pr", field: "alt_texts.1" }));
    expect(errors(nodes(["ह".repeat(334)]))).toContainEqual(expect.objectContaining({ node_key: "pr", field: "alt_texts.0" }));
  });
});

describe("reply buttons on Instagram (quick replies)", () => {
  const buttons = (n: number, channel_scope: FlowChannelScope = "instagram", over: Record<string, unknown> = {}) => errors([start("ask"), end,
    { node_key: "ask", node_type: "send_buttons", config: { text: "Pick", buttons: Array.from({ length: n }, (_, i) => ({ reply_id: `b${i}`, title: `B ${i}`, next_node_key: "done" })), ...over } },
  ], { trigger_type: "keyword", trigger_config: { keywords: ["hi"] }, channel_scope }).map((i) => i.field);

  it("publishes 13 and refuses 14", () => {
    expect(buttons(13)).toEqual([]);
    expect(buttons(13, "instagram", { link_buttons: [] })).toEqual([]);
    expect(buttons(14)).toEqual(["buttons"]);
  });

  it("keeps 3 beside a link button, and 3 wherever the flow also runs on WhatsApp or Messenger", () => {
    const link_buttons = [{ title: "Web", url: "https://shop.example" }];
    expect(buttons(2, "instagram", { link_buttons })).toEqual([]);
    expect(buttons(3, "instagram", { link_buttons })).toEqual(["link_buttons"]);
    for (const scope of ["whatsapp", "any", "messenger"] as const) {
      expect(buttons(3, scope), scope).toEqual([]);
      expect(buttons(4, scope), scope).toEqual(["buttons"]);
    }
  });
});
