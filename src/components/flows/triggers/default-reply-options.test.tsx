// v3.3-b: the settings of a default reply, "Ask to follow" and the two answer checks, with the real English texts. The
// fields are replaced by ones that keep their handlers, so a change can be made without a browser.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTranslator, NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../../messages/en.json";

type Handlers = Record<string, unknown> & { onCheckedChange?: (on: boolean) => void; onValueChange?: (v: string) => void; onChange?: (e: { target: { value: string } }) => void };
const h = vi.hoisted(() => ({
  reply: null as boolean | null, follow: null as boolean | null, scope: "instagram" as string, seen: [] as Handlers[],
}));
vi.mock("@/lib/auth/client", async (original) => ({ ...(await original<typeof import("@/lib/auth/client")>()), authFetch: vi.fn(() => new Promise(() => {})) }));
vi.mock("./ig-post-picker", async (original) => ({
  ...(await original<typeof import("./ig-post-picker")>()),
  useInstagramAccounts: () => [], useDefaultReplyV2Enabled: () => h.reply, useFollowGateV2Enabled: () => h.follow,
}));
vi.mock("../flow-editor-state", async (original) => ({
  ...(await original<typeof import("../flow-editor-state")>()), useOptionalFlowEditor: () => ({ channelScope: h.scope, nodeTypes: [] }),
}));
vi.mock("@/components/ui/checkbox", () => ({ Checkbox: (props: Handlers) => { h.seen.push(props); return <input type="checkbox" readOnly checked={props.checked === true} aria-describedby={props["aria-describedby"] as string} />; } }));
vi.mock("@/components/ui/input", () => ({ Input: (props: Handlers) => { h.seen.push(props); return <input {...props} />; } }));
vi.mock("@/components/ui/select", () => {
  const Show = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Select: (props: Handlers & { children?: React.ReactNode }) => { h.seen.push(props); return <div data-value={props.value as string}>{props.children}</div>; },
    SelectTrigger: Show, SelectContent: Show, SelectItem: Show, SelectGroup: Show, SelectLabel: Show, SelectValue: () => null };
});

import { FollowGateOptions } from "../forms/follow-gate-options";
import { ConditionForm, QuestionForm } from "../forms/question-forms";
import type { BuilderNode } from "../shared";
import { DefaultReplyTriggerFields } from "./ig-trigger-fields";

const reply = en.Flows.triggers.defaultReply, follow = en.Flows.nodes.igProfile;
const t = createTranslator({ locale: "en", messages: en, namespace: "Flows.builder.form" }) as never;
const render = (element: React.ReactElement) => {
  h.seen = [];
  // Texts compare without the escapes of the markup.
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{element}</NextIntlClientProvider>).replaceAll("&#x27;", "'");
};
const select = (value: string) => h.seen.find((p) => p.onValueChange && p.value === value)!;
const box = (at: number) => h.seen.filter((p) => p.onCheckedChange)[at];
const number = () => h.seen.find((p) => p.type === "number")!;

beforeEach(() => { h.reply = true; h.follow = true; h.scope = "instagram"; });

describe("default reply", () => {
  let saved: Record<string, unknown> | undefined;
  const form = (config: Record<string, unknown>) => { saved = undefined; return render(<DefaultReplyTriggerFields config={config} onChange={(c) => { saved = c; }} instagram={h.scope === "instagram"} />); };

  it("stores the days beside once per 24 hours, and either old choice takes them away", () => {
    expect(form({ frequency: "every_time", instagram_account_id: "a" })).not.toContain(reply.days);
    select("every_time").onValueChange!("every_days");
    expect(saved).toEqual({ frequency: "once_per_24h", every_days: 7, instagram_account_id: "a" });
    expect(form(saved!)).toContain("From 1 to 90.");
    number().onChange!({ target: { value: "30" } });
    expect(saved).toEqual({ frequency: "once_per_24h", every_days: 30, instagram_account_id: "a" });
    select("every_days").onValueChange!("every_time");
    expect(saved).toEqual({ frequency: "every_time", instagram_account_id: "a" });
    select("every_days").onValueChange!("once_per_24h");
    expect(saved).toEqual({ frequency: "once_per_24h", instagram_account_id: "a" });
  });

  it("keeps the choice and says what to enter when the box is emptied or wrong", () => {
    form({ frequency: "once_per_24h", every_days: 7 });
    number().onChange!({ target: { value: "" } });
    expect(saved).toEqual({ frequency: "once_per_24h", every_days: 0 });
    for (const every_days of [0, 91, 2.5]) expect(form({ frequency: "once_per_24h", every_days })).toContain("Enter a whole number of days from 1 to 90.");
    expect(form({ frequency: "once_per_24h", every_days: 90 })).not.toContain("Enter a whole number");
  });

  it("offers story replies only where Instagram is, and the days everywhere but on a website chat", () => {
    for (const [scope, stories, days] of [["instagram", true, true], ["any", true, true], ["whatsapp", false, true], ["messenger", false, true], ["webchat", false, false]] as const) {
      h.scope = scope;
      const html = form({ frequency: "every_time" });
      expect([scope, html.includes(reply.skipStory), html.includes(reply.everyDays)]).toEqual([scope, stories, days]);
    }
    h.scope = "instagram";
    form({ frequency: "every_time" });
    box(0).onCheckedChange!(true);
    expect(saved).toEqual({ frequency: "every_time", skip_story_replies: true });
    form(saved!);
    box(0).onCheckedChange!(false);
    expect(saved).toEqual({ frequency: "every_time" });
    h.scope = "whatsapp";
    expect(form({ frequency: "every_time", skip_story_replies: true })).toContain(reply.skipStoryOnlyInstagram);
  });

  it("switch off: hidden when unused, saved ones stay with a line; nothing is said while it is not known", () => {
    const config = { frequency: "once_per_24h", every_days: 14, skip_story_replies: true };
    h.reply = false;
    expect(form({ frequency: "every_time" })).not.toMatch(new RegExp(`${reply.everyDays}|${reply.skipStory}`));
    let html = form(config);
    expect(html).toContain('value="14"');
    expect(html).toContain(reply.everyDaysOff);
    expect(html).toContain(reply.skipStoryOff);
    h.reply = null;
    html = form(config);
    expect(html).toContain('value="14"');
    expect(html).not.toContain("not turned on");
  });
});

describe("ask to follow", () => {
  const gate = (config: Record<string, unknown> = {}, value = "true"): BuilderNode => ({ node_key: "n1", node_type: "condition",
    config: { rules: [{ subject: "ig_profile", subject_key: "follows_business", operator: "equals", value }], ...config } });
  let patch: Record<string, unknown> | undefined;
  const form = (node: BuilderNode) => { patch = undefined; return render(<ConditionForm node={node} allNodes={[node]} onUpdateConfig={(p) => { patch = p; }} t={t} scope="instagram" />); };

  it("offers both only when the one rule is that the person follows, two tries at first", () => {
    const html = form(gate());
    expect(html).toContain(follow.remember);
    expect(html).toContain(follow.rememberHelp);
    expect(html).not.toContain(follow.tries + "<");
    box(0).onCheckedChange!(true);
    expect(patch).toEqual({ follow_remember: true });
    box(1).onCheckedChange!(true);
    expect(patch).toEqual({ follow_max_tries: 2 });
    expect(form(gate({ follow_max_tries: 2 }))).toContain("From 1 to 5.");
    number().onChange!({ target: { value: "" } });
    expect(patch).toEqual({ follow_max_tries: 0 });
    expect(form(gate({ follow_max_tries: 0 }))).toContain("Enter a whole number of tries from 1 to 5.");
    box(1).onCheckedChange!(false);
    expect(patch).toStrictEqual({ follow_max_tries: undefined });
    expect(form(gate({}, "false"))).not.toContain(follow.remember);
  });

  it("takes both off when the step asks something else", () => {
    form(gate({ follow_remember: true, follow_max_tries: 3 }));
    select("follows_business").onValueChange!("is_verified");
    expect(patch).toHaveProperty("follow_remember", undefined);
    expect(patch).toHaveProperty("follow_max_tries", undefined);
    select("follows_business").onValueChange!("follows_business");
    expect(patch).not.toHaveProperty("follow_remember");
  });

  it("switch off: hidden when unused, saved ones stay and can be taken off", () => {
    const options = (remember: boolean, tries?: number) => render(<FollowGateOptions remember={remember} tries={tries} onRemember={() => {}} onTries={() => {}} />);
    h.follow = false;
    expect(options(false)).toBe("");
    expect(options(true)).toContain(follow.followOptionsOff);
    expect(options(true)).not.toContain(follow.sendAnyway);
    expect(options(false, 4)).toContain('value="4"');
    h.follow = null;
    expect(options(true)).toContain(follow.remember);
    expect(options(true)).not.toContain(follow.followOptionsOff);
  });
});

it("a question can check for a time of day and a web link, and says how a time is read", () => {
  const form = (validation: string) => render(<QuestionForm node={{ node_key: "q", node_type: "collect_input", config: { validation } }} allNodes={[]} onUpdateConfig={() => {}} t={t} />);
  expect(form("any")).toMatch(/Time of day[\s\S]*Web link/);
  expect(form("time")).toContain("5:30 without am or pm counts as the morning");
  expect(form("url")).toContain("saved, not opened");
});
