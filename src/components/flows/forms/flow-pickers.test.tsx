// left-e: the "Start another automation" pickers (the connect_flow step and the start_flow action) list only flows that
// can start from this flow's channel. Selects are drawn open, so the choices are in the markup.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ scope: "whatsapp" }));
vi.mock("next-intl", async (original) => ({
  ...(await original<typeof import("next-intl")>()),
  useTranslations: () => (key: string) => key,
}));
vi.mock("@/components/ui/select", () => {
  const Open = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return { Select: Open, SelectContent: Open, SelectItem: Open, SelectTrigger: Open, SelectValue: () => null };
});
vi.mock("../flow-editor-state", async (original) => ({
  ...(await original<typeof import("../flow-editor-state")>()),
  useFlowEditor: () => ({ channelScope: h.scope, flow: { id: "self" }, state: { nodes: [] } }),
}));
vi.mock("./use-pickers", async (original) => ({
  ...(await original<typeof import("./use-pickers")>()),
  useFlowList: () => [
    { id: "wa", name: "WA flow", status: "active", channel_scope: "whatsapp" },
    { id: "ig", name: "IG flow", status: "active", channel_scope: "instagram" },
    { id: "any", name: "Both flow", status: "active", channel_scope: "any" },
    { id: "old", name: "Old flow", status: "active" },
    { id: "web", name: "Web flow", status: "active", channel_scope: "webchat" },
    { id: "ms", name: "Page flow", status: "active", channel_scope: "messenger" },
  ],
}));

import type { BuilderNode } from "../shared";
import { ActionsForm } from "./actions-form";
import { ConnectFlowForm } from "./integration-forms";

const noop = () => {};
const forms: Array<[string, (flowId: string) => React.ReactElement]> = [
  ["connect_flow step", (flow_id) => (
    <ConnectFlowForm node={{ node_key: "n1", node_type: "connect_flow", config: { flow_id } } as BuilderNode} allNodes={[]} onUpdateConfig={noop} t={((key: string) => key) as never} />
  )],
  ["start_flow action", (flow_id) => (
    <ActionsForm node={{ node_key: "n1", node_type: "actions", config: { actions: [{ type: "start_flow", flow_id }] } } as BuilderNode} allNodes={[]} onUpdateConfig={noop} />
  )],
];
const listed = (form: React.ReactElement) => renderToStaticMarkup(form).match(/(?:WA|IG|Both|Old|Web|Page) flow/g) ?? [];

describe.each(forms)("%s", (_name, form) => {
  it.each(["whatsapp", "instagram", "any"])("leaves website chat and Messenger flows out of a %s flow", (scope) => {
    h.scope = scope;
    expect(listed(form(""))).toEqual(["WA flow", "IG flow", "Both flow", "Old flow"]);
  });

  it("lists only website chat flows in a website chat flow", () => {
    h.scope = "webchat";
    expect(listed(form(""))).toEqual(["Web flow"]);
  });

  it("lists only Messenger flows in a Messenger flow", () => {
    h.scope = "messenger";
    expect(listed(form(""))).toEqual(["Page flow"]);
  });

  it("still names a target saved earlier", () => {
    h.scope = "whatsapp";
    expect(listed(form("web"))).toContain("Web flow");
    h.scope = "webchat";
    expect(listed(form("wa"))).toEqual(["WA flow", "Web flow"]);
  });
});
