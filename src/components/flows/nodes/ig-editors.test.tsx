// Stage 2 (2D): the Instagram step and trigger editors stop offering "add"
// at Instagram's limits and say why a step cannot run where it is. Rendered
// to static markup with a key-echoing translator, so the assertions read the
// message keys.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// "key(name=value)": survives HTML escaping in the markup.
const fmt = vi.hoisted(() => (values?: Record<string, unknown>) =>
  values ? `(${Object.entries(values).map(([k, v]) => `${k}=${String(v)}`).join(",")})` : "");
vi.mock("next-intl", async (original) => ({
  ...(await original<typeof import("next-intl")>()),
  useTranslations: (ns?: string) => (key: string, values?: Record<string, unknown>) => `${ns ? `${ns}.` : ""}${key}${fmt(values)}`,
}));
vi.mock("@/lib/auth/client", () => ({ authFetch: vi.fn(async () => new Response("{}", { status: 503 })) }));
const backupSwitch = vi.hoisted(() => ({ on: false as boolean | null }));
const adSwitch = vi.hoisted(() => ({ on: false as boolean | null }));
const v33 = vi.hoisted(() => ({ match: false as boolean | null, reply: false as boolean | null, admin: true, selling: false }));
vi.mock("@/hooks/use-can", () => ({ useCan: () => v33.admin }));
vi.mock("../triggers/ig-post-picker", async (original) => ({
  ...(await original<typeof import("../triggers/ig-post-picker")>()),
  useBackupPublicReplyEnabled: () => backupSwitch.on,
  useAdCommentsEnabled: () => adSwitch.on,
  useCommentMatchV2Enabled: () => v33.match,
  usePublicReplyV2Enabled: () => v33.reply,
  useCommentSellingEnabled: () => v33.selling,
}));

import { IgCardForm } from "./ig-card-form";
import { IgCommentReplyForm } from "./ig-comment-reply-form";
import { IgLinkButtons, pickableForms, WebFormPicker, withWebForm } from "./ig-link-buttons";
import { openerPictureFits } from "./ig-opener-fields";
import { IgPrivateReplyForm } from "./ig-private-reply-form";
import { IgCommentTriggerFields } from "../triggers/ig-trigger-fields";
import type { BuilderNode } from "../shared";

const t = ((key: string, values?: Record<string, unknown>) => `form.${key}${fmt(values)}`) as never;
const noop = () => {};
const node = (node_type: BuilderNode["node_type"], config: Record<string, unknown>): BuilderNode => ({ node_key: "n1", node_type, config });
const button = (i: number) => ({ type: "postback", title: `B${i}`, reply_id: `btn_${i}`, next_node_key: "" });
const card = (buttons = 0) => ({ title: "Card", buttons: Array.from({ length: buttons }, (_, i) => button(i + 1)) });
const count = (html: string, needle: string) => html.split(needle).length - 1;

beforeEach(() => { v33.match = false; v33.reply = false; v33.admin = true; v33.selling = false; });

describe("the opening message (backlog 254)", () => {
  const html = (config: Record<string, unknown>) => renderToStaticMarkup(<IgPrivateReplyForm node={node("ig_private_reply", { text: "Hi", ...config })} allNodes={[]} onUpdateConfig={noop} t={t} />);
  const ns = "Flows.nodes.igPrivateReply.";

  it("shows nothing new while the switch is off, except what is saved", () => {
    expect(html({ opt_in_label: "Go" })).not.toContain(`${ns}opener`);
    const saved = html({ opt_in_label: "Go", skip_when_open: true });
    expect(saved).toContain(`${ns}sellingOff`);
    expect(saved).toContain(`${ns}skipOpen`);
  });

  it("takes only a picture Instagram takes: PNG or JPEG up to 8 MB", () => {
    const fits = (type: string, size: number) => openerPictureFits({ type, size });
    expect([fits("image/png", 8 * 1024 * 1024), fits("image/jpeg", 10)]).toEqual([true, true]);
    expect([fits("image/png", 8 * 1024 * 1024 + 1), fits("image/webp", 10), fits("application/pdf", 10)]).toEqual([false, false, false]);
  });

  it("offers the card with its note, and skipping only with an opening button", () => {
    v33.selling = true;
    expect(html({})).not.toContain(`${ns}skipOpen`);
    expect(html({ opt_in_label: "Go" })).toContain(`${ns}skipOpen`);
    const card = html({ opener: "card", card: { title: "" } });
    for (const part of [`${ns}cardNote`, `${ns}cardNeedsButton`, "Flows.nodes.card.titleRequired", `${ns}cardUpload`, `${ns}cardPicture`]) expect(card).toContain(part);
    expect(html({ opener: "card", card: { title: "A", image_url: "https://x.test/a.png" } })).toContain('src="https://x.test/a.png"');
  });
});

describe("card and gallery editors", () => {
  it("offers another button until a card has 3", () => {
    const two = renderToStaticMarkup(<IgCardForm node={node("send_card", { card: card(2) })} allNodes={[]} onUpdateConfig={noop} t={t} />);
    expect(two).toContain("Flows.nodes.card.addButton");
    const three = renderToStaticMarkup(<IgCardForm node={node("send_card", { card: card(3) })} allNodes={[]} onUpdateConfig={noop} t={t} />);
    expect(three).not.toContain("Flows.nodes.card.addButton");
    expect(three).toContain('Flows.nodes.card.maxButtons(max=3)');
  });

  it("offers another card until a gallery has 10, and never removes the last one", () => {
    const nine = renderToStaticMarkup(<IgCardForm node={node("send_gallery", { cards: Array.from({ length: 9 }, () => card()) })}
      allNodes={[]} onUpdateConfig={noop} t={t} />);
    expect(nine).toContain("Flows.nodes.gallery.addCard");
    const ten = renderToStaticMarkup(<IgCardForm node={node("send_gallery", { cards: Array.from({ length: 10 }, () => card()) })}
      allNodes={[]} onUpdateConfig={noop} t={t} />);
    expect(ten).not.toContain("Flows.nodes.gallery.addCard");
    expect(ten).toContain('Flows.nodes.gallery.maxCards(max=10)');
    const one = renderToStaticMarkup(<IgCardForm node={node("send_gallery", { cards: [card()] })} allNodes={[]} onUpdateConfig={noop} t={t} />);
    expect(one).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Flows.nodes.gallery.removeCard"/);
  });

  it("asks for a title and an https link", () => {
    const html = renderToStaticMarkup(<IgCardForm node={node("send_card", { card: { title: "", image_url: "http://x.test/a.png" } })}
      allNodes={[]} onUpdateConfig={noop} t={t} />);
    expect(html).toContain("Flows.nodes.card.titleRequired");
    expect(html).toContain("Flows.nodes.card.urlInvalid");
  });
});

describe("a web form in a link button (left-c)", () => {
  const form = (over: Record<string, unknown>) => ({ id: "f1", name: "Bridal booking request form", status: "live", url: "https://app.test/f/abcdefghijkl", ...over }) as never;
  it("offers live forms only, and nothing at all without one", () => {
    const forms = pickableForms([form({}), form({ id: "f2", status: "draft" }), form({ id: "f3", url: undefined })]);
    expect(forms.map((f) => f.id)).toEqual(["f1"]);
    expect(renderToStaticMarkup(<WebFormPicker forms={forms} onPick={noop} />)).toContain("Flows.nodes.buttons.insertWebForm");
    expect(renderToStaticMarkup(<WebFormPicker forms={[]} onPick={noop} />)).toBe("");
    // Before the forms are read (or with the switch off, or a failed read) the row is as it was.
    expect(renderToStaticMarkup(<IgLinkButtons value={[{ title: "Site", url: "https://a.test" }]} replyButtons={0} onChange={noop} removeLabel="x" />)).not.toContain("insertWebForm");
  });
  it("sets that row's address, and its title only when it has none", () => {
    const [f] = pickableForms([form({})]);
    const links = [{ title: "Site", url: "https://a.test" }, { title: " ", url: "" }];
    expect(withWebForm(links, 0, f)).toEqual([{ title: "Site", url: f.url }, links[1]]);
    expect(withWebForm(links, 1, f)).toEqual([links[0], { title: "Bridal booking reque", url: f.url }]);
  });
});

describe("link buttons on an Instagram buttons step", () => {
  it("share the 3-button limit with the reply buttons", () => {
    const room = renderToStaticMarkup(<IgLinkButtons value={[]} replyButtons={2} onChange={noop} removeLabel="x" />);
    expect(room).toContain("Flows.nodes.buttons.addLinkButton");
    const full = renderToStaticMarkup(<IgLinkButtons value={[{ title: "Site", url: "https://a.test" }]} replyButtons={2} onChange={noop} removeLabel="x" />);
    expect(full).not.toContain("Flows.nodes.buttons.addLinkButton");
    expect(full).toContain('Flows.nodes.buttons.maxButtons(max=3)');
  });
});

describe("comment reply step", () => {
  it("offers up to 3 variants and keeps at least one", () => {
    const one = renderToStaticMarkup(<IgCommentReplyForm node={node("ig_comment_reply", { replies: ["Thanks"] })} allNodes={[]} onUpdateConfig={noop} t={t} />);
    expect(one).toContain("Flows.nodes.igCommentReply.addReply");
    expect(one).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Flows.nodes.igCommentReply.removeReply/);
    const three = renderToStaticMarkup(<IgCommentReplyForm node={node("ig_comment_reply", { replies: ["a", "b", "c"] })}
      allNodes={[]} onUpdateConfig={noop} t={t} />);
    expect(three).not.toContain("Flows.nodes.igCommentReply.addReply");
    expect(count(three, "<textarea")).toBe(3);
  });

  it("shows why it cannot run outside a comment flow", () => {
    const html = renderToStaticMarkup(<IgCommentReplyForm node={node("ig_comment_reply", { replies: ["a"] })} allNodes={[]}
      onUpdateConfig={noop} notice="only-comment-flows" t={t} />);
    expect(html).toContain("only-comment-flows");
  });
});

describe("private reply step", () => {
  it("counts the bytes left and offers a timeout only while it waits for the opening button", () => {
    const waits = renderToStaticMarkup(<IgPrivateReplyForm node={node("ig_private_reply", { text: "é", opt_in_label: "Send" })}
      allNodes={[]} onUpdateConfig={noop} t={t} />);
    expect(waits).toContain('Flows.nodes.igPrivateReply.bytesLeft(count=998)');
    expect(waits).toContain("form.timeoutLabel");
    const plain = renderToStaticMarkup(<IgPrivateReplyForm node={node("ig_private_reply", { text: "hi", opt_in_label: "" })}
      allNodes={[]} onUpdateConfig={noop} t={t} />);
    expect(plain).not.toContain("form.timeoutLabel");
    // No typing delay: the form has no delay field.
    expect(plain).not.toContain("delayLabel");
  });
});

describe("comment trigger editor", () => {
  it("stops taking keywords at 50 and asks for an account before picking posts", () => {
    const keywords = Array.from({ length: 50 }, (_, i) => `k${i}`);
    const html = renderToStaticMarkup(<IgCommentTriggerFields config={{ post_scope: "specific", include_keywords: keywords }} onChange={noop} />);
    expect(html).toContain('Flows.triggers.igComment.tooManyKeywords(max=50)');
    expect(html).toContain("Flows.triggers.igComment.chooseAccountFirst");
    expect(html).toContain("Flows.triggers.needsMessageAccess");
  });

  it("offers public replies until there are 3", () => {
    const html = renderToStaticMarkup(<IgCommentTriggerFields config={{ post_scope: "any", public_replies: ["a", "b", "c"] }} onChange={noop} />);
    expect(html).not.toContain("Flows.triggers.igComment.addPublicReply");
    expect(renderToStaticMarkup(<IgCommentTriggerFields config={{ post_scope: "any" }} onChange={noop} />))
      .toContain("Flows.triggers.igComment.addPublicReply");
  });

  it("offers the backup reply choice only with the switch on, or on a trigger that already has it (igp-c)", () => {
    const html = (config: Record<string, unknown>) =>
      renderToStaticMarkup(<IgCommentTriggerFields config={{ post_scope: "any", ...config }} onChange={noop} />);
    const picker = 'id="trigger-public-reply-when"';
    expect(html({})).not.toContain(picker);
    expect(html({})).toContain("igComment.publicRepliesHelp");
    expect(html({})).not.toContain("igComment.backupInactive");
    const backup = { public_reply_when: "dm_refused", public_replies: ["a"] };
    backupSwitch.on = true;
    try {
      expect(html({})).toContain(picker);
      expect(html({})).not.toContain("igComment.backupReplies");
      expect(html(backup)).not.toContain("igComment.backupInactive");
      backupSwitch.on = null; // Still loading, or the status call failed: nothing is claimed.
      expect(html(backup)).not.toContain("igComment.backupInactive");
    } finally {
      backupSwitch.on = false;
    }
    const set = html(backup);
    expect(set).toContain("igComment.backupInactive");
    expect(set).toContain(picker);
    expect(set).toContain("igComment.backupReplies");
    expect(set).toContain("igComment.backupRepliesHelp(max=3)");
    expect(set).not.toContain("igComment.publicRepliesHelp");
  });

  it("v2.4-c: shows the any-ad toggle with the switch on, or as inactive on a trigger that already has it", () => {
    const html = (config: Record<string, unknown>) =>
      renderToStaticMarkup(<IgCommentTriggerFields config={{ post_scope: "any", ...config }} onChange={noop} />);
    expect(html({})).not.toContain("igComment.anyAd");
    const off = html({ post_scope: "ad", any_ad: true });
    expect(off).toContain("igComment.anyAdHelp");
    expect(off).toContain("igComment.anyAdInactive");
    adSwitch.on = true;
    try {
      expect(html({})).toContain("igComment.anyAdHelp");
      expect(html({})).not.toContain("igComment.anyAdInactive");
      const on = html({ post_scope: "ad", any_ad: true });
      expect(on).not.toContain("igComment.anyAdInactive");
      // Ticked: the post choice is disabled and no post picker shows.
      const scopeTrigger = (markup: string) => /<button[^>]*id="trigger-post-scope"[^>]*>/.exec(markup)?.[0] ?? "";
      expect(scopeTrigger(on)).toContain('disabled=""');
      expect(scopeTrigger(html({}))).toContain('id="trigger-post-scope"');
      expect(scopeTrigger(html({}))).not.toContain('disabled=""');
      expect(html({ post_scope: "specific", any_ad: true })).not.toContain("igComment.choosePosts");
      expect(html({ post_scope: "specific" })).toContain("igComment.choosePosts");
      adSwitch.on = null;
      expect(html({ post_scope: "ad", any_ad: true })).not.toContain("igComment.anyAdInactive");
    } finally {
      adSwitch.on = false;
    }
  });

  describe("v3.3-a: new ways to match", () => {
    const html = (config: Record<string, unknown> = {}) =>
      renderToStaticMarkup(<IgCommentTriggerFields config={{ post_scope: "any", ...config }} onChange={noop} />);
    /** The offered modes and the picked one, of the include list and the exclude list. */
    const modes = (markup: string) => [...markup.matchAll(/role="radiogroup".*?<\/div>/g)]
      .map((group) => [...group[0].matchAll(/aria-checked="(true|false)"[^>]*data-mode="(\w+)"/g)].map((m) => (m[1] === "true" ? `*${m[2]}` : m[2])));
    const saved = { include_keywords: ["price"], include_mode: "word", include_typos: true, include_keywords_2: ["blue"], exclude_mode: "starts_with" };

    it("shows nothing new while the switch is off or not known", () => {
      for (const off of [false, null]) {
        v33.match = off;
        const markup = html({ include_keywords: ["price"] });
        expect(modes(markup)).toEqual([["exact", "*contains"], ["exact", "*contains"]]);
        for (const key of ["typos", "secondList", "suggest", "matchInactive"]) expect(markup).not.toContain(`igComment.${key}`);
      }
    });

    it("keeps saved settings on screen with the switch off, and says the trigger starts nothing", () => {
      const markup = html(saved);
      expect(modes(markup)).toEqual([["exact", "contains", "*word"], ["exact", "contains", "*starts_with"]]);
      for (const key of ["typosHelp", "secondListHelp", "matchInactive"]) expect(markup).toContain(`igComment.${key}`);
      expect(markup).toContain("blue");
      expect(markup).not.toContain("igComment.suggest");
      v33.match = null; // Not known: nothing is claimed, and nothing is hidden.
      expect(html(saved)).not.toContain("igComment.matchInactive");
      expect(modes(html(saved))[0]).toEqual(["exact", "contains", "*word"]);
    });

    it("offers the four modes, the typing mistake and the second list with the switch on", () => {
      v33.match = true;
      const markup = html({ include_keywords: ["price"] });
      expect(modes(markup)).toEqual([["exact", "*contains", "word", "starts_with"], ["exact", "*contains", "word", "starts_with"]]);
      expect(markup).toContain("igComment.typosHelp");
      expect(markup).toContain("igComment.secondListHelp");
      expect(html(saved)).not.toContain("igComment.matchInactive");
      expect(html(saved)).toContain("igComment.wordHelp");
      expect(html(saved)).toContain("igComment.startsWithHelp");
      // No first word yet: a second list has nothing to add to.
      expect(html()).not.toContain("igComment.secondList");
    });

    it("says where a typing mistake and a second list do not count", () => {
      v33.match = true;
      const box = (markup: string) => /<[a-z]+[^>]*role="checkbox"[^>]*aria-describedby="trigger-typos-help"[^>]*>|<[a-z]+[^>]*aria-describedby="trigger-typos-help"[^>]*role="checkbox"[^>]*>/.exec(markup)?.[0] ?? "";
      const start = html({ include_keywords: ["price"], include_mode: "starts_with" });
      expect(start).toContain("igComment.typosNotUsed");
      expect(box(start)).toContain("data-disabled");
      // Already saved: it can still be taken out.
      expect(box(html({ ...saved, include_mode: "exact" }))).not.toContain("data-disabled");
      expect(html({ ...saved, include_mode: "exact" })).toContain("igComment.secondListExact");
      expect(html({ include_keywords: ["price"], include_mode: "exact" })).not.toContain("igComment.secondList");
    });

    it("suggests keywords to admins, for one chosen post", () => {
      v33.match = true;
      const button = (markup: string) => /<button[^>]*aria-describedby="trigger-suggest-help"[^>]*>/.exec(markup)?.[0] ?? "";
      expect(html()).toContain("igComment.suggestPickPost");
      expect(button(html())).toContain('disabled=""');
      const post = { post_scope: "specific", instagram_account_id: "acc", media_ids: ["1"] };
      expect(html(post)).toContain("igComment.suggestHelp");
      expect(button(html(post))).not.toContain('disabled=""');
      expect(html({ ...post, media_ids: ["1", "2"] })).toContain("igComment.suggestLastPost");
      v33.admin = false;
      expect(html(post)).not.toContain("igComment.suggest");
    });
  });

  describe("v3.3-a: public reply wordings", () => {
    const html = (public_replies: string[]) =>
      renderToStaticMarkup(<IgCommentTriggerFields config={{ post_scope: "any", public_replies }} onChange={noop} />);
    const step = (replies: string[]) =>
      renderToStaticMarkup(<IgCommentReplyForm node={node("ig_comment_reply", { replies })} allNodes={[]} onUpdateConfig={noop} t={t} />);

    it("takes 5 with the switch on, in the trigger and the step", () => {
      v33.reply = true;
      expect(html(["a", "b", "c", "d"])).toContain("igComment.addPublicReply");
      expect(html(["a", "b", "c", "d", "e"])).not.toContain("igComment.addPublicReply");
      expect(html(["a"])).toContain("igComment.publicRepliesTurnsHelp(max=5)");
      expect(step(["a", "b", "c", "d"])).toContain("igCommentReply.addReply");
      expect(step(["a"])).toContain("igCommentReply.maxReplies(max=5)");
    });

    it("keeps all 5 saved wordings with the switch off, and says how many may be set live", () => {
      for (const markup of [html(["a", "b", "c", "d", "e"]), step(["a", "b", "c", "d", "e"])]) {
        expect(count(markup, "<textarea")).toBe(5);
        expect(markup).toContain("igComment.tooManyPublicReplies(max=3)");
      }
      v33.reply = null;
      expect(html(["a", "b", "c", "d", "e"])).not.toContain("igComment.tooManyPublicReplies");
    });

    it("offers @username with the switch on; off, it marks exactly the wording that is skipped", () => {
      const list = ["Thanks", "Hi @{{username}}"];
      for (const markup of [html(list), step(list)]) {
        expect(markup).not.toContain("igComment.addUsername");
        expect(count(markup, "igComment.usernameSkipped")).toBe(1);
        const skipped = /<p id="([^"]+)"[^>]*>[^<]*usernameSkipped/.exec(markup)?.[1];
        expect(skipped).toMatch(/-1-username$/);
        expect(count(markup, `aria-describedby="${skipped}"`)).toBe(1);
      }
      v33.reply = true;
      expect(count(html(list), 'aria-label="Flows.triggers.igComment.addUsername')).toBe(1);
      expect(html(list)).toContain("igComment.usernameHelp");
      expect(html(list)).not.toContain("igComment.usernameSkipped");
      // Any capitals, as the worker reads it.
      v33.reply = false;
      expect(count(html(["Hi {{Username}}"]), "igComment.usernameSkipped")).toBe(1);
      v33.reply = null;
      expect(html(list)).not.toContain("igComment.username");
    });
  });

  it("explains the next-post choice", () => {
    expect(renderToStaticMarkup(<IgCommentTriggerFields config={{ post_scope: "next" }} onChange={noop} />))
      .toContain("Flows.triggers.igComment.postNextHelp");
  });
});
