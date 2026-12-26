// A06 (100): the QR downloads, the data field, the trigger form and the picker's variables, with the switch on and off, as
// static markup with a key-echoing translator. Clicks are for the browser test.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ editor: null as Record<string, unknown> | null }));
vi.mock("next-intl", async (original) => ({
  ...(await original<typeof import("next-intl")>()),
  useTranslations: (ns?: string) => (key: string) => `${ns ? `${ns}.` : ""}${key}`,
}));
vi.mock("@/components/flows/flow-editor-state", async (original) => ({
  ...(await original<typeof import("@/components/flows/flow-editor-state")>()),
  useOptionalFlowEditor: () => h.editor,
}));
vi.mock("@/components/flows/triggers/ig-post-picker", async (original) => ({
  ...(await original<typeof import("@/components/flows/triggers/ig-post-picker")>()),
  useInstagramAccounts: () => [{ id: "a1", username: "shop" }],
}));

import { refLinkVariables } from "@/components/flows/forms/variable-picker";
import { IgRefTriggerFields } from "@/components/flows/triggers/ig-trigger-fields";
import { RefDataField, refDataOk, RefQrButtons } from "./ref-link-extras";

beforeEach(() => { h.editor = null; });

describe("extra data", () => {
  it("accepts nothing or letters, digits, hyphens and underscores up to 64", () => {
    for (const ok of ["", "partner42", "a-b_C", "x".repeat(64)]) expect(refDataOk(ok), ok).toBe(true);
    for (const bad of ["a b", "a=b", "é", "x".repeat(65), "<b>"]) expect(refDataOk(bad), bad).toBe(false);
  });

  it("names the field, and says what is wrong so a screen reader hears it", () => {
    const field = (value: string) => renderToStaticMarkup(<RefDataField value={value} onChange={() => {}} />);
    expect(field("ok")).toContain('for="ref-link-data"');
    expect(field("ok")).not.toContain('aria-invalid="true"');
    expect(field("ok")).not.toContain('role="alert"');
    expect(field("a=b")).toContain('aria-invalid="true"');
    expect(field("a=b")).toMatch(/id="ref-link-data-bad" role="alert"/);
  });
});

describe("QR code", () => {
  it("offers both files, each named after its link", () => {
    const html = renderToStaticMarkup(<RefQrButtons link="https://ig.me/m/shop?ref=summer" name="summer" />);
    expect(html).toContain('aria-label="Instagram.refLinks.qrPng: summer"');
    expect(html).toContain('aria-label="Instagram.refLinks.qrSvg: summer"');
  });

  it("shows in the trigger form only while the switch is on", () => {
    const form = () => renderToStaticMarkup(<IgRefTriggerFields config={{ refs: ["summer"] }} onChange={() => {}} />);
    for (const editor of [null, { refExtras: false }]) {
      h.editor = editor;
      expect(form()).toContain("https://ig.me/m/shop?ref=summer");
      expect(form()).not.toContain("qrPng");
      expect(form()).not.toContain("ig_ref_data");
    }
    h.editor = { refExtras: true };
    expect(form()).toContain("qrPng: summer");
    expect(form()).toContain("{{vars.ig_ref_data}}");
  });
});

describe("the picker's link variables", () => {
  it("are offered to flows that start from a ref link, also by a further trigger", () => {
    expect(refLinkVariables({ trigger_type: "ig_ref" }).map((v) => v.key)).toEqual(["ig_ref", "ig_ref_data"]);
    expect(refLinkVariables({ trigger_type: "keyword", extra_triggers: [{ trigger_type: "ig_ref" }] })).toHaveLength(2);
    expect(refLinkVariables({ trigger_type: "keyword", extra_triggers: [] })).toEqual([]);
  });
});
