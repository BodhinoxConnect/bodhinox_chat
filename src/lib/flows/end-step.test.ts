import { describe, expect, it } from "vitest";
import { validateFlowForActivation } from "./validate";
import { IMPLEMENTED_NODE_TYPES } from "./node-registry";

// P3 row 5: the End step. The engine fails a run with `missing_next_node` when
// it is handed an empty next step mid-run (engine.ts, advanceFromNodeKey). A
// published flow never reaches that path: every step either has a next port the
// publish validator requires, or the engine itself ends the run as completed
// (end_node) when its optional port is empty. This file checks that for every
// step type, so a new type has to pick one of the two.

const flow = { name: "End check", trigger_type: "manual" as const, trigger_config: {}, entry_node_id: "start" };

type Case = { config: Record<string, unknown>; field: string };

/** Step types whose empty next is refused at publish: the port named in `field` is required. */
const REQUIRED: Record<string, Case[]> = {
  send_message: [{ config: { text: "Hi" }, field: "next_node_key" }],
  send_media: [{ config: { media_type: "image", media_url: "https://example.test/a.png" }, field: "next_node_key" }],
  send_buttons: [{ config: { text: "Pick", buttons: [{ reply_id: "a", title: "A" }] }, field: "buttons.0.next_node_key" }],
  send_list: [{ config: { text: "Pick", button_label: "View", sections: [{ title: "S", rows: [{ reply_id: "a", title: "A" }] }] }, field: "sections.0.rows.0.next_node_key" }],
  collect_input: [{ config: { prompt_text: "Name?", var_key: "name" }, field: "next_node_key" }],
  ask_media: [{ config: { prompt_text: "Photo?", var_key: "photo" }, field: "next_node_key" }],
  ask_location: [{ config: { prompt_text: "Where?", var_key: "place" }, field: "next_node_key" }],
  ask_address: [{ config: { prompt_text: "Address?", var_key: "addr" }, field: "next_node_key" }],
  set_attribute: [{ config: { target: "var", key: "x", value: "1" }, field: "next_node_key" }],
  condition: [
    { config: { subject: "var", subject_key: "x", operator: "equals", value: "1", false_next: "done" }, field: "true_next" },
    { config: { subject: "var", subject_key: "x", operator: "equals", value: "1", true_next: "done" }, field: "false_next" },
  ],
  send_template: [
    { config: { template_name: "promo", language: "en" }, field: "next_node_key" },
    { config: { template_name: "promo", language: "en", buttons: [{ reply_id: "yes" }] }, field: "buttons.0.next_node_key" },
  ],
  api_request: [
    { config: { method: "GET", url: "https://example.test/x" }, field: "fallback_next" },
    { config: { method: "GET", url: "https://example.test/x", fallback_next: "done", routes: [{ status: "200" }] }, field: "routes.0.next_node_key" },
  ],
  assign_agent: [{ config: { mode: "round_robin" }, field: "next_node_key" }],
  set_tag: [{ config: { mode: "add", tag_id: "00000000-0000-4000-8000-000000000001" }, field: "next_node_key" }],
  send_product: [{ config: { product_retailer_id: "sku-1", body_text: "Look" }, field: "next_node_key" }],
  send_product_list: [{ config: { header_text: "H", body_text: "B", sections: [{ product_retailer_ids: ["sku-1"] }] }, field: "next_node_key" }],
  send_catalog: [{ config: { body_text: "Browse" }, field: "next_node_key" }],
  send_form: [{ config: { form_id: "00000000-0000-4000-8000-000000000002", var_key: "f" }, field: "next_node_key" }],
  payment_link: [{ config: { amount: "100", currency: "INR", message: "Pay" }, field: "paid_next" }],
  book_appointment: [{ config: { service_ids: ["00000000-0000-4000-8000-000000000003"] }, field: "success_next" }],
  ai_reply: [
    { config: { handoff_next: "done" }, field: "next_node_key" },
    { config: { next_node_key: "done" }, field: "handoff_next" },
  ],
  conversion_event: [{ config: { event_name: "Lead" }, field: "next_node_key" }],
  send_storefront_link: [{ config: { message: "Shop", purpose: "shop" }, field: "next_node_key" }],
  randomizer: [{ config: { paths: [{ id: "a", weight: 50, next_node_key: "done" }, { id: "b", weight: 50 }] }, field: "paths.1.next_node_key" }],
  smart_delay: [{ config: { mode: "for", amount: 1, unit: "hours" }, field: "next_node_key" }],
  google_sheets: [{ config: { op: "insert_row", spreadsheet_id: "abc", sheet: "S", columns: [{ column: "A", value: "1" }] }, field: "next_node_key" }],
  // A private reply that waits for the "open DM" tap must say where the run goes next.
  ig_private_reply: [{ config: { text: "Hi", opt_in_label: "Open" }, field: "next_node_key" }],
};

/**
 * Step types whose next port may be empty at publish. The engine ends the run
 * as completed / end_node there (engine.ts and engine/send.ts), never as
 * failed / missing_next_node.
 */
const OPTIONAL_END: Record<string, Record<string, unknown>> = {
  actions: { actions: [{ type: "set_workspace_field", key: "orders", mode: "increment", value: "1" }] },
  ig_comment_reply: { replies: ["Thanks"] },
  ig_private_reply: { text: "Hi" },
  send_card: { card: { title: "Card" } },
  send_gallery: { cards: [{ title: "Card" }] },
};

/** Steps that end the run, or hand it to another flow, by themselves. */
const TERMINAL = ["end", "handoff", "connect_flow"];
/** The entry step, checked on its own below. */
const ENTRY = ["start"];

function issuesFor(nodeType: string, config: Record<string, unknown>) {
  return validateFlowForActivation(flow, [
    { node_key: "start", node_type: "start", config: { next_node_key: "x" } },
    { node_key: "x", node_type: nodeType, config },
    { node_key: "done", node_type: "end", config: {} },
  ]);
}

describe("End step: an empty next is refused at publish or ends the run cleanly", () => {
  it("covers every step type", () => {
    const classified = new Set([...Object.keys(REQUIRED), ...Object.keys(OPTIONAL_END), ...TERMINAL, ...ENTRY]);
    expect(IMPLEMENTED_NODE_TYPES.filter((type) => !classified.has(type))).toEqual([]);
  });

  for (const [type, cases] of Object.entries(REQUIRED)) {
    for (const { config, field } of cases) {
      it(`${type}: an empty ${field} is refused at publish`, () => {
        expect(issuesFor(type, config)).toContainEqual(expect.objectContaining({ severity: "error", node_key: "x", field }));
      });
    }
  }

  for (const [type, config] of Object.entries(OPTIONAL_END)) {
    it(`${type}: an empty next passes publish (the engine ends the run as completed)`, () => {
      const portErrors = issuesFor(type, config).filter((i) => i.node_key === "x" && i.field === "next_node_key");
      expect(portErrors).toEqual([]);
    });
  }

  it("the entry step must point somewhere", () => {
    const issues = validateFlowForActivation(flow, [
      { node_key: "start", node_type: "start", config: {} },
      { node_key: "done", node_type: "end", config: {} },
    ]);
    expect(issues).toContainEqual(expect.objectContaining({ severity: "error", node_key: "start", field: "next_node_key" }));
  });

  it("an End step needs no next and publishes", () => {
    expect(validateFlowForActivation(flow, [
      { node_key: "start", node_type: "start", config: { next_node_key: "done" } },
      { node_key: "done", node_type: "end", config: {} },
    ]).filter((i) => i.severity === "error")).toEqual([]);
  });
});
