// Backlog 357: the recommended product and its link are on offer as variables only while the flow editor says so, each once.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ editor: null as Record<string, unknown> | null }));
vi.mock("next-intl", async (original) => ({
  ...(await original<typeof import("next-intl")>()),
  useTranslations: (ns?: string) => (key: string) => `${ns}.${key}`,
}));
vi.mock("@/components/flows/flow-editor-state", async (original) => ({
  ...(await original<typeof import("@/components/flows/flow-editor-state")>()),
  useOptionalFlowEditor: () => h.editor,
}));
// The list as if it were open.
vi.mock("@/components/ui/popover", () => {
  const Show = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Popover: Show, PopoverTrigger: Show, PopoverContent: Show };
});

import { VariablePicker } from "./variable-picker";

it("offers the recommended product and its link only while they are on", () => {
  const list = () => renderToStaticMarkup(<VariablePicker onInsert={() => {}} nodes={[]} />);
  for (const editor of [null, { productPicks: false }]) {
    h.editor = editor;
    expect(list()).toContain("{{contact.name}}");
    expect(list()).not.toContain("contact.product");
    expect(list()).not.toContain("productPickHelp");
  }
  h.editor = { productPicks: true };
  for (const token of ["{{contact.productpick}}", "{{contact.productlink}}"]) expect(list().split(token)).toHaveLength(2);
  expect(list()).toContain("Flows.variables.productPickHelp");
});
