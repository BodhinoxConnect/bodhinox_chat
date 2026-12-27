// A06 (127): the tag of a "Set tag" step and of a condition is always chosen from the list. With no tag yet it says so and never asks for an id.
import React from "react";
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ tags: [] as { id: string; name: string }[] }));
vi.mock("../flow-editor-state", async (original) => ({ ...(await original<object>()), useFlowEditor: () => ({ flow: { id: "f" }, channelScope: "whatsapp", state: { nodes: [] } }), useOptionalFlowEditor: () => null }));
vi.mock("./use-pickers", async (original) => ({ ...(await original<object>()), useUserTags: () => h.tags, stillLoading: () => false }));

import en from "../../../../messages/en.json";
import type { BuilderNode } from "../shared";
import { NodeConfigForm } from "./node-config-form";

const TAG = "00000000-0000-4000-8000-000000000001", NONE = "No tags yet. Add them in Contacts, under Tags.";
const draw = (node_type: string, config: object) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={en} onError={(error) => { throw error; }}>
    <NodeConfigForm node={{ node_key: "n1", node_type, config } as unknown as BuilderNode} allNodes={[]} showAdvanced={false} onUpdateConfig={() => {}} />
  </NextIntlClientProvider>);
/** The button of the tag list. */
const pick = (html: string) => html.match(/<button[^>]*id="[^"]*-(?:tag|key)"[^>]*>.*?<\/button>/)?.[0] ?? "";

describe.each([
  ["step", (tag_id: string) => draw("set_tag", { mode: "add", tag_id })],
  ["condition", (subject_key: string) => draw("condition", { subject: "tag", subject_key, operator: "present" })],
])("the tag of a %s", (_, form) => {
  it("without tags: a switched-off list that says where to add them, and no box for an id", () => {
    h.tags = [];
    const html = form("");
    expect(pick(html)).toContain(NONE);
    expect(pick(html)).toMatch(/ disabled=""/);
    expect(html).not.toContain("UUID");
  });

  it("shows the chosen tag by name, and never an id of one that is gone", () => {
    h.tags = [{ id: TAG, name: "VIP" }];
    expect(pick(form(TAG))).toContain("VIP");
    expect(pick(form(TAG))).not.toMatch(/ disabled=""/);
    expect(pick(form(""))).toContain("Pick a tag");
    expect(pick(form("old value"))).toContain("A tag that was deleted");
    expect(pick(form("old value"))).not.toContain("old value");
  });
});

it("a condition about something else says nothing about tags", () => {
  h.tags = [];
  const html = draw("condition", { subject: "var", subject_key: "city", operator: "equals", value: "x" });
  expect(html).not.toContain(NONE);
  expect(html).toMatch(/<input[^>]*id="n1-rule-0-key"/);
});
