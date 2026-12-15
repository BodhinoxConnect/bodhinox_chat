import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeTables } from "./fake-db.test-helper";

// A payment step set to "pay in chat" (v2.1-c): asks inside the WhatsApp chat first, and uses the payment
// link only when nothing was sent there. The three exits are the same as the link's.

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  order: null as Record<string, unknown> | null,
  create: vi.fn(),
  ask: vi.fn(),
  findLink: vi.fn(),
  findRequest: vi.fn(),
}));

vi.mock("@/lib/whatsapp/bot-pause", () => ({ botRepliesPaused: async () => false, automatedSendStopReason: async () => null }));
vi.mock("@/lib/jobs/dispatch", () => ({
  dispatchOnce: async (_a: string, _key: string, send: () => Promise<unknown>) => send(),
  UncertainDispatchError: class extends Error {},
}));
vi.mock("@/lib/jobs/queue", () => ({ enqueueJob: async () => "job" }));
vi.mock("./admin-client", async () => {
  const { createFakeDb } = await import("./fake-db.test-helper");
  return { databaseAdmin: () => createFakeDb(h.tables as FakeTables) };
});
vi.mock("./meta-send", () => ({
  engineSendText: vi.fn(async () => ({ whatsapp_message_id: "wamid.text" })),
  engineSendMedia: vi.fn(), engineSendInteractiveButtons: vi.fn(), engineSendInteractiveList: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({ getWorkerPrisma: () => ({}) }));
vi.mock("@/lib/db/tenant", () => ({
  withTenant: (_ctx: unknown, work: (tx: unknown) => unknown) => work({
    $queryRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      if (sql.includes("FROM orders")) return h.order ? [h.order] : [];
      if (sql.includes("FROM order_items")) return [{ name: "Ashwagandha", unit_price_minor: BigInt(30_000), quantity: 2 }];
      if (sql.includes("FROM contacts")) return [{ name: "Meera" }];
      return [];
    },
  }),
}));
vi.mock("@/lib/payments/links", async (original) => ({
  ...(await original<typeof import("@/lib/payments/links")>()),
  createPaymentLinkRecord: h.create, findLinkByReference: h.findLink,
}));
vi.mock("@/lib/payments/whatsapp-pay/system", async (original) => ({
  ...(await original<typeof import("@/lib/payments/whatsapp-pay/system")>()),
  requestPayInChat: h.ask, findPayRequestByReference: h.findRequest,
}));

import { dispatchInboundToFlows, resumePaymentLinkRun } from "./engine";
import { engineSendText } from "./meta-send";
import { flowPaymentReference } from "@/lib/payments/links";
import { flowPayInChatReference } from "@/lib/payments/whatsapp-pay/system";

const ORDER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function setup(pay: Record<string, unknown> = {}, channel = "whatsapp") {
  h.tables = {
    flows: [{ id: "f1", status: "active", created_at: "2026-01-01T00:00:00Z", account_id: "acct-1", user_id: "u-1", channel,
      fallback_policy: {}, entry_node_id: "start", test_numbers: [], trigger_type: "keyword", trigger_config: { keywords: ["pay"] } }],
    flow_nodes: [
      { flow_id: "f1", node_key: "start", node_type: "start", config: { next_node_key: "ask" } },
      { flow_id: "f1", node_key: "ask", node_type: "collect_input", config: { prompt_text: "Order number?", var_key: "order_id", next_node_key: "pay" } },
      { flow_id: "f1", node_key: "pay", node_type: "payment_link", config: { method: "pay_in_chat", amount: "499", currency: "INR", message: "Pay here",
        expire_minutes: 60, paid_next: "done", expired_next: "late", failed_next: "sorry", ...pay } },
      ...["done", "late", "sorry"].map((node_key) => ({ flow_id: "f1", node_key, node_type: "end", config: {} })),
    ],
    flow_runs: [], flow_run_events: [], messages: [],
    contacts: [{ id: "ct-1", account_id: "acct-1", phone: "15551234567" }],
    conversations: [{ id: "cv-1", account_id: "acct-1", contact_id: "ct-1", channel }],
  };
}

let seq = 0;
const say = (text: string) => dispatchInboundToFlows({
  accountId: "acct-1", userId: "u-1", contactId: "ct-1", conversationId: "cv-1",
  ...(h.tables.flows[0].channel === "instagram" ? { channel: "instagram" as const } : {}),
  message: { kind: "text", text, meta_message_id: `wamid.in.${++seq}` }, isFirstInboundMessage: false,
});
const start = async () => { await say("pay"); await say(ORDER); };
const run = () => h.tables.flow_runs[0] as { id: string; status: string; current_node_key: string; transition_seq: number; vars: Record<string, unknown> };
const events = (type: string) => h.tables.flow_run_events.filter((e) => e.event_type === type) as { node_key: string; payload?: Record<string, unknown> }[];
const resume = (outcome: "paid" | "expired" | "failed", referenceId = flowPayInChatReference(run().id, "pay", run().transition_seq)) =>
  resumePaymentLinkRun({ accountId: "acct-1", runId: run().id, nodeKey: "pay", referenceId, outcome, status: outcome });

beforeEach(() => {
  setup();
  h.order = null;
  vi.mocked(engineSendText).mockClear();
  h.findLink.mockReset().mockResolvedValue(null);
  h.findRequest.mockReset().mockResolvedValue(null);
  h.create.mockReset().mockResolvedValue({ link: { id: "pl-1", status: "created", short_url: "https://rzp.io/l/x", expires_at: null } });
  h.ask.mockReset().mockResolvedValue({ kind: "sent", request: { id: "wp-1", status: "sent", expires_at: new Date(Date.now() + 3_600_000).toISOString() } });
});

describe("payment step, pay in chat", () => {
  it("asks in the chat, makes no link and waits", async () => {
    await start();
    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(h.ask.mock.calls[0][0]).toMatchObject({ accountId: "acct-1", conversationId: "cv-1", nodeKey: "pay", currency: "INR", message: "Pay here",
      bill: { amountMinor: 49_900 }, orderId: null, beneficiary: null });
    expect(h.create).not.toHaveBeenCalled();
    expect(run()).toMatchObject({ status: "active", current_node_key: "pay", vars: { payment_method: "pay_in_chat", payment_request_id: "wp-1" } });
    expect(events("payment_link_sent")[0].payload).toMatchObject({ whatsapp_pay_request_id: "wp-1", method: "pay_in_chat" });
  });

  it.each([["paid", "done"], ["expired", "late"], ["failed", "sorry"]] as const)("resumes the %s exit once", async (outcome, node) => {
    await start();
    expect(await resume(outcome)).toBe("resumed");
    expect(run()).toMatchObject({ status: "completed", current_node_key: node });
    expect(await resume(outcome)).not.toBe("resumed");
    expect(events("completed")).toHaveLength(1);
  });

  it("treats another transition's reference as stale", async () => {
    await start();
    expect(await resume("paid", flowPayInChatReference(run().id, "pay", 99))).toBe("stale");
    expect(run()).toMatchObject({ status: "active", current_node_key: "pay" });
  });

  it("uses the link when pay in chat cannot be used or was refused, saying why", async () => {
    h.ask.mockResolvedValue({ kind: "use_link", reason: "meta_rejected" });
    await start();
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(events("payment_link_sent")).toHaveLength(1);
    expect(events("payment_link_sent")[0].payload).toMatchObject({ payment_link_id: "pl-1", fallback_from: "pay_in_chat", fallback_reason: "meta_rejected" });
    expect(run().vars).toMatchObject({ payment_method: "link", payment_link_id: "pl-1" });
  });

  it("waits on an unclear send and never makes a link beside it", async () => {
    h.ask.mockResolvedValue({ kind: "uncertain", request: { id: "wp-1", status: "unknown", expires_at: null } });
    await start();
    expect(h.create).not.toHaveBeenCalled();
    expect(run()).toMatchObject({ status: "active", current_node_key: "pay" });
    expect(events("error")[0].payload).toMatchObject({ reason: "pay_in_chat_send_uncertain" });
  });

  it("takes the exit at once when a replay finds the request already settled", async () => {
    h.ask.mockResolvedValue({ kind: "settled", request: { id: "wp-1", status: "paid", expires_at: null }, outcome: "paid", status: "paid" });
    await start();
    expect(run().status).toBe("completed");
    expect(events("node_entered").map((e) => e.node_key)).toContain("done");
    expect(h.create).not.toHaveBeenCalled();
  });

  it("stays on the link a replay already made", async () => {
    h.findLink.mockResolvedValue({ id: "pl-1", status: "created", short_url: "https://rzp.io/l/x", expires_at: null });
    await start();
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it("always uses the link on Instagram, and when the step does not ask for pay in chat", async () => {
    setup({}, "instagram");
    await start();
    expect(h.ask).not.toHaveBeenCalled();
    setup({ method: undefined });
    await start();
    expect(h.ask).not.toHaveBeenCalled();
    expect(run().vars).not.toHaveProperty("payment_method");
    expect(events("payment_link_sent")[0].payload).not.toHaveProperty("fallback_from");
  });

  it("sends nothing more when the customer writes while it waits", async () => {
    await start();
    const sends = vi.mocked(engineSendText).mock.calls.length;
    await say("hello?");
    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(h.create).not.toHaveBeenCalled();
    expect(vi.mocked(engineSendText).mock.calls.length).toBe(sends);
  });

  it("never re-sends an earlier step's link beside the open request (two payment steps)", async () => {
    setup({ paid_next: "pay2" });
    h.tables.flow_nodes.push({ flow_id: "f1", node_key: "pay2", node_type: "payment_link", config: { method: "pay_in_chat", amount: "99", currency: "INR",
      message: "And this", paid_next: "done", expired_next: "late", failed_next: "sorry" } });
    h.tables.flows[0].fallback_policy = { on_unknown_reply: "reprompt", max_reprompts: 3, on_exhaust: "end" };
    h.ask.mockResolvedValueOnce({ kind: "use_link", reason: "meta_rejected" });
    await start();
    // The first step fell back to a link, and repeats it when the customer writes.
    const before = vi.mocked(engineSendText).mock.calls.length;
    await say("hello?");
    expect(vi.mocked(engineSendText).mock.calls.length).toBe(before + 1);
    await resumePaymentLinkRun({ accountId: "acct-1", runId: run().id, nodeKey: "pay", referenceId: flowPaymentReference(run().id, "pay", run().transition_seq), outcome: "paid", status: "paid" });
    expect(run()).toMatchObject({ current_node_key: "pay2", vars: { payment_method: "pay_in_chat", payment_link_url: "", payment_link_id: "" } });
    const sends = vi.mocked(engineSendText).mock.calls.length;
    await say("hello again?");
    expect(events("fallback_fired")).toHaveLength(2);
    expect(vi.mocked(engineSendText).mock.calls.length).toBe(sends);
  });

  it("bills the run's order with its lines, for exactly what is due", async () => {
    setup({ link_order: true });
    h.order = { status: "awaiting_payment", currency: "INR", subtotal_minor: BigInt(60_000), total_minor: BigInt(62_000), amount_paid_minor: BigInt(10_000),
      priced_at: new Date(), payment_method: "online", tax_minor: BigInt(0), shipping_minor: BigInt(5_000), cod_fee_minor: BigInt(0), tax_inclusive: true,
      shipping_address: { line1: "12 MG Road", city: "Bengaluru", state: "Karnataka", postal_code: "560001" } };
    await start();
    expect(h.ask.mock.calls[0][0]).toMatchObject({ orderId: ORDER, beneficiary: { name: "Meera" }, bill: {
      amountMinor: 52_000, items: [{ name: "Ashwagandha", amountMinor: 30_000, quantity: 2 }], taxMinor: 0, shippingMinor: 5_000, discountMinor: 13_000 } });
  });
});
